import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  InlineExtension,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { CancellationContext, type Context } from "../../kernel/context.ts";
import { SpanStatus } from "../../tracking/contract.ts";
import { REASON_MAX_LENGTH } from "../../kernel/probe.ts";
import type { AgentSetup, ExecutionSetup } from "../contract.ts";
import {
  type AgentEvent,
  AgentEventType,
  AgentOpenError,
  AgentOpenKind,
  type AgentRun,
  getProfile,
  type KnownSecrets,
  openAgent,
  SessionKind,
  type SessionRecord,
  type StartRefusal,
  type ToolSandbox,
} from "../../agent/agent-contract.ts";
import { withDeadline } from "../../agent/agent-session.ts";
import {
  type Profile,
  StartPrecondition,
  type WorkerTool,
} from "../../agent/catalog.ts";
import {
  scratchChildEnvironment,
  type ScratchDirectories,
} from "../../agent/environment.ts";
import { loadPi } from "../../agent/pi.ts";
import type { ExecutionBudget, TurnCount } from "./budget.ts";
import type { ExecutionRun } from "./execution-run.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import {
  type PortBudgetEnd,
  type PortFailure,
  PortResultKind,
} from "./foundry-ports.ts";
import { type ReviewRoots, reviewRootsOf } from "./review-roots.ts";
import {
  executionSessionDirectory,
  sessionScratch,
} from "./session-directory.ts";

const WORKING_AGENT = 0;
const SINGLE_CHECKOUT = 1;

export const AgentStopCode = {
  StartRefused: "agent.start_refused",
  SecretRefused: "agent.secret_refused",
  Internal: "agent.internal",
} as const;

export interface SessionModelRequest {
  agent: AgentSetup;
  signal: AbortSignal;
}

export interface SessionModel {
  runtime: ModelRuntime;
  model: Model<Api>;
}

export type SessionModelFactory = (
  request: SessionModelRequest,
) => Promise<SessionModel>;

export interface SessionTrace {
  sessionId: string;
  end(status: SpanStatus): void;
}

export interface ObservedTrace extends SessionTrace {
  observe(event: AgentEvent): void;
}

export interface SessionTraceStart {
  agent: AgentSetup;
  formatVersion: number;
}

export type SessionTraceFactory<T extends SessionTrace> = (
  start: SessionTraceStart,
) => T | null;

export interface SessionClaim {
  execution_id: string;
}

export interface SessionCheckout {
  directory: string;
}

export interface SessionOpenRequest {
  claim: SessionClaim;
  setup: Pick<ExecutionSetup, "agents">;
  checkouts: readonly SessionCheckout[];
  reviewWorkspace: ReviewRoots | null;
}

export type WorkerCapabilities = Readonly<Record<WorkerTool, InlineExtension>>;

export interface AgentOpenInput<T extends ObservedTrace> {
  capabilities: WorkerCapabilities;
  modelRuntimeFactory: SessionModelFactory;
  knownSecrets: KnownSecrets;
  trace: SessionTraceFactory<T>;
  sessionRoot: string | null;
  budget: ExecutionBudget;
  env: NodeJS.ProcessEnv;
  toolSandbox: ToolSandbox;
  scratchDirectory: string;
}

export interface OpenedAgent<T extends ObservedTrace> {
  agent: AgentSetup;
  run: AgentRun;
  context: CancellationContext;
  scratch: ScratchDirectories;
  trace: T | null;
}

export interface SessionOpener<T extends ObservedTrace> {
  open(request: SessionOpenRequest, parent: Context): Promise<OpenedAgent<T>>;
}

interface SessionPlan {
  agent: AgentSetup;
  cwd: string;
  roots: readonly string[] | null;
}

export function checkoutsRootOf(
  checkouts: SessionOpenRequest["checkouts"],
): string {
  const [first] = checkouts;
  assert.ok(first);
  return checkouts.length > SINGLE_CHECKOUT
    ? dirname(first.directory)
    : first.directory;
}

export function planOf(request: SessionOpenRequest): SessionPlan {
  const agent = request.setup.agents[WORKING_AGENT];
  assert.ok(agent);
  const review = request.reviewWorkspace;
  const cwd = review?.directory ?? checkoutsRootOf(request.checkouts);
  if (!getProfile(agent.agent_name)?.confined)
    return { agent, cwd, roots: null };
  return { agent, cwd, roots: review === null ? [cwd] : reviewRootsOf(review) };
}

function profileOf(agent: AgentSetup): Profile {
  const profile = getProfile(agent.agent_name);
  assert.ok(profile, "unknown profile");
  return profile;
}

function refusedStop(refusal: StartRefusal): ExecutionStop {
  const code =
    refusal.precondition === StartPrecondition.SecretFreeText
      ? AgentStopCode.SecretRefused
      : AgentStopCode.StartRefused;
  return new ExecutionStop(EndReason.OperationFailed, code, {
    detail: refusal.reason,
  });
}

interface SessionPlace {
  sessionRoot: string | null;
  executionId: string;
  sessionId: string;
}

function sessionRecordOf(place: SessionPlace): SessionRecord {
  if (place.sessionRoot === null) return { kind: SessionKind.Memory };
  return {
    kind: SessionKind.Directory,
    directory: executionSessionDirectory(place.sessionRoot, place.executionId),
    id: place.sessionId,
  };
}

function observerOf<T extends ObservedTrace>(
  count: TurnCount,
  trace: T | null,
): (event: AgentEvent) => void {
  return (event) => {
    if (event.type === AgentEventType.TurnEnd) count(event.turn);
    trace?.observe(event);
  };
}

export function agentOpen<T extends ObservedTrace>(
  input: AgentOpenInput<T>,
): SessionOpener<T> {
  return {
    async open(request, parent) {
      const plan = planOf(request);
      const { agent, cwd } = plan;
      const profile = profileOf(agent);
      const context = new CancellationContext(parent);
      let trace: T | null = null;
      try {
        const model = await withDeadline(
          input.modelRuntimeFactory({ agent, signal: context.signal }),
          context,
        );
        const pi = await withDeadline(loadPi(), context);
        trace = input.trace({
          agent,
          formatVersion: pi.CURRENT_SESSION_VERSION,
        });
        const sessionId = trace?.sessionId ?? randomUUID();
        const scratch = sessionScratch(input.scratchDirectory, sessionId);
        const opened = await openAgent({
          profile: profile.name,
          model: {
            ...model,
            thinkingLevel: agent.effective_configuration.reasoning_effort,
          },
          systemPrompt: agent.prompt.final,
          workspace: {
            cwd,
            roots:
              plan.roots ??
              request.checkouts.map((checkout) => checkout.directory),
          },
          budget: {
            deadline: input.budget.wallDeadline(),
            usd: null,
            turns: input.budget.remainingTurns(),
          },
          session: sessionRecordOf({
            sessionRoot: input.sessionRoot,
            executionId: request.claim.execution_id,
            sessionId,
          }),
          knownSecrets: input.knownSecrets,
          childEnvironment: scratchChildEnvironment(input.env, scratch),
          hostHome: scratch.home,
          consumerTools: [],
          extensions: profile.tools.host.map(
            (tool) => input.capabilities[tool],
          ),
          observe: observerOf(input.budget.turnCount(), trace),
          toolSandbox: input.toolSandbox,
          signal: context.signal,
        });
        if (opened.kind === AgentOpenKind.Refused)
          throw refusedStop(opened.refusal);
        return { agent, run: opened.run, context, scratch, trace };
      } catch (error) {
        trace?.end(SpanStatus.Error);
        context.cancel();
        throw error;
      }
    },
  };
}

export interface OpenFailureHost {
  run: Pick<ExecutionRun, "failureOf" | "operationContext">;
  budget: ExecutionBudget;
}

export function openBudgetEnded(budget: ExecutionBudget): boolean {
  if (Date.now() >= budget.wallDeadline()) budget.wallDeadlineReached();
  return budget.exhausted();
}

export async function openFailureOf(
  host: OpenFailureHost,
  error: unknown,
): Promise<PortFailure | PortBudgetEnd> {
  const { run, budget } = host;
  if (!(error instanceof AgentOpenError) || run.operationContext.signal.aborted)
    return run.failureOf(error);
  if (openBudgetEnded(budget)) return { kind: PortResultKind.BudgetEnd };
  return run.failureOf(
    new ExecutionStop(EndReason.OperationFailed, error.code, {
      detail: error.message.slice(0, REASON_MAX_LENGTH) || null,
    }),
  );
}
