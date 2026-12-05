import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../../kernel/context.ts";
import type { ExecutionBudget } from "./budget.ts";
import { digest, type WorkPrompt } from "../../agent/prompt-composer.ts";
import { PromptTemplate } from "../../agent/contract.ts";
import {
  type AgentEvent,
  BudgetLimit,
  InternalFailure,
  type KnownSecrets,
  RunEnd,
  type RunFailure,
  type SecretWarning,
  type TurnEnd,
} from "../../agent/agent-contract.ts";
import {
  AgentStopCode,
  type ObservedTrace,
  type OpenedAgent,
  type SessionOpener,
  type SessionOpenRequest,
  type SessionTraceFactory,
  type SessionTraceStart,
} from "./agent-open.ts";
import type { ExecutionSetup } from "../contract.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import { REASON_MAX_LENGTH, thrownReason } from "../../kernel/probe.ts";
import { CodedError } from "../../kernel/errors.ts";
import { type Attributes, SpanStatus } from "../../tracking/contract.ts";
import { traceAgent } from "./agent-telemetry.ts";
import type { NativeAgent } from "./native-agent-session.ts";
import {
  SessionFormat,
  SpanOperation,
  type SpanRecorder,
} from "./telemetry.ts";
import { PINNED_CONTEXT_TYPE, PinnedContextPart } from "./session-entries.ts";

const REASONING_EFFORT_ATTRIBUTE = "kanthord.agent.reasoning_effort";
const SECRET_WARNING_ATTRIBUTE = "kanthord.session.secret_warning";
const PART_FILE_MODE = 0o600;
const PART_FILE_SUFFIX = ".txt";

export interface NativeOpenRequest extends SessionOpenRequest {
  setup: Pick<ExecutionSetup, "agents" | "execution_id" | "templates">;
}

export interface NativeAgentInput {
  sessions: SessionOpener<NativeTrace>;
  request: NativeOpenRequest;
  budget: ExecutionBudget;
  context: Context;
}
export interface TurnPrompt {
  template: PromptTemplate;
  template_digest: string;
  work_digest: string;
}

export async function promptStop(
  error: unknown,
  secrets: KnownSecrets,
): Promise<unknown> {
  if (error instanceof ExecutionStop) return error;
  return new ExecutionStop(
    EndReason.OperationFailed,
    error instanceof CodedError ? error.code : null,
    { detail: thrownReason(error, await secrets()) },
  );
}

export interface NativeTrace extends ObservedTrace {
  prompted(prompt: TurnPrompt): void;
  warned(warnings: readonly SecretWarning[]): void;
}

function warningAttributes(warnings: ReadonlyMap<string, number>): Attributes {
  return Object.fromEntries(
    [...warnings].map(([rule, count]) => [
      `${SECRET_WARNING_ATTRIBUTE}.${rule}`,
      count,
    ]),
  );
}

function sessionAttributes(
  start: SessionTraceStart,
  sessionId: string,
): Attributes {
  const { agent } = start;
  return {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.conversation.id": sessionId,
    "gen_ai.agent.name": agent.agent_name,
    "kanthord.agent.name": agent.agent_name,
    "kanthord.agent.chain_position": agent.position,
    "kanthord.agent.chain_level": agent.level,
    "gen_ai.request.model": agent.effective_configuration.model_identifier,
    [REASONING_EFFORT_ATTRIBUTE]:
      agent.effective_configuration.reasoning_effort,
    "kanthord.session.format": SessionFormat.Pi,
    "kanthord.session.format_version": start.formatVersion,
  };
}

export function nativeSessionTrace(
  spans: SpanRecorder | undefined,
): SessionTraceFactory<NativeTrace> {
  return (start) => {
    if (!spans) return null;
    const key = spans.key("session");
    const sessionId = spans.spanIdOf(key);
    spans.start({
      key,
      operation: SpanOperation.Session,
      attributes: sessionAttributes(start, sessionId),
    });
    let sent: TurnPrompt | null = null;
    const warnings = new Map<string, number>();
    const tracer = traceAgent(spans, start.agent, {
      sessionId,
      promptOf: () => sent,
    });
    let open = true;
    return {
      sessionId,
      observe: (event: AgentEvent) => tracer.observe(event),
      prompted(prompt) {
        sent = prompt;
      },
      warned(found) {
        for (const warning of found)
          warnings.set(
            warning.rule,
            (warnings.get(warning.rule) ?? 0) + warning.count,
          );
      },
      end(status) {
        if (!open) return;
        open = false;
        spans.end(sessionId, {
          status,
          attributes: {
            "kanthord.session.entry_count": tracer.stop(),
            ...warningAttributes(warnings),
          },
        });
      },
    };
  };
}

function failedStop(failure: RunFailure): ExecutionStop {
  const detail = failure.reason.slice(0, REASON_MAX_LENGTH) || null;
  if (failure.kind === InternalFailure.Internal)
    return new ExecutionStop(
      EndReason.OperationFailed,
      AgentStopCode.Internal,
      {
        detail,
      },
    );
  return new ExecutionStop(EndReason.ProviderFailed, failure.kind, { detail });
}

function endStop(end: TurnEnd, budget: ExecutionBudget): ExecutionStop | null {
  if (end.end === RunEnd.BudgetEnd && end.budgetReached === BudgetLimit.Wall)
    budget.wallDeadlineReached();
  if (end.end === RunEnd.Refused) {
    assert.ok(end.refusal);
    return new ExecutionStop(
      EndReason.OperationFailed,
      AgentStopCode.SecretRefused,
      { detail: end.refusal.reason },
    );
  }
  if (end.end !== RunEnd.Failed) return null;
  assert.ok(end.failure);
  return failedStop(end.failure);
}

export function writePartFile(directory: string, part: string): string {
  const path = join(directory, `${randomUUID()}${PART_FILE_SUFFIX}`);
  writeFileSync(path, part, { mode: PART_FILE_MODE, flag: "wx" });
  return path;
}

function nativeAgent(
  opened: OpenedAgent<NativeTrace>,
  input: NativeAgentInput,
): NativeAgent {
  const { budget } = input;
  const { context, run, scratch, trace } = opened;
  const { templates } = input.request.setup;
  let closed = false;
  let last: TurnEnd | null = null;
  const send = async (
    work: WorkPrompt,
    text: string,
    template: PromptTemplate,
  ) => {
    assert.ok(!closed);
    context.signal.throwIfAborted();
    trace?.prompted({
      template,
      template_digest: digest(templates[template]),
      work_digest: work.digest,
    });
    const end = await run.send(text, { work: work.text });
    last = end;
    trace?.warned(end.warnings);
    const stop = endStop(end, budget);
    if (stop) throw stop;
  };
  return {
    budget,
    prompt: (work) => send(work, work.text, PromptTemplate.Work),
    instruct: (work, text, template) => send(work, text, template),
    async abort() {
      context.cancel();
    },
    lastText() {
      return last?.text ?? undefined;
    },
    completeReply() {
      return last?.complete ?? false;
    },
    partFile(part) {
      return writePartFile(scratch.tmp, part);
    },
    closeTrace(status) {
      if (!closed) trace?.end(status);
    },
    async close() {
      if (closed) return;
      closed = true;
      trace?.end(SpanStatus.Ok);
      try {
        await run.close();
      } finally {
        context.cancel();
      }
    },
  };
}

export async function openNativeAgent(
  input: NativeAgentInput,
): Promise<NativeAgent> {
  const { request } = input;
  assert.equal(request.claim.execution_id, request.setup.execution_id);
  const opened = await input.sessions.open(request, input.context);
  try {
    const refusal = await opened.run.appendCustom(PINNED_CONTEXT_TYPE, {
      part: PinnedContextPart.SystemPrompt,
    });
    if (refusal)
      throw new ExecutionStop(
        EndReason.OperationFailed,
        AgentStopCode.SecretRefused,
        { detail: refusal.reason },
      );
    return nativeAgent(opened, input);
  } catch (error) {
    opened.trace?.end(SpanStatus.Error);
    try {
      await opened.run.close();
    } finally {
      opened.context.cancel();
    }
    throw error;
  }
}
