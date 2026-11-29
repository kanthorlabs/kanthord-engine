import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Api, CredentialStore, Model } from "@earendil-works/pi-ai";
import type { Logger } from "pino";
import type {
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { credentialSecrets } from "../agent/known-secrets.ts";
import type { ServiceIdentity } from "../kernel/caller.ts";
import { CancellationContext, type Context } from "../kernel/context.ts";
import type { Environment, EnvironmentSource } from "../kernel/devcontainer.ts";
import { FacilityError } from "../kernel/errors.ts";
import { createIdentity } from "../kernel/identity.ts";
import { piProviderId } from "../kernel/pi-provider.ts";
import type { Store, Transaction } from "../kernel/store.ts";
import { withDeadline } from "../agent/agent-session.ts";
import {
  AgentOpenKind,
  type AgentRedactionSummary,
  type AgentRun,
  openAgent,
  RunEnd,
  SessionKind,
} from "../agent/agent-contract.ts";
import {
  REDACTION_LOG_MESSAGE,
  redactionObserved,
} from "../agent/redaction.ts";
import { loadPi } from "../agent/pi.ts";
import type {
  AgentView,
  InstructionFileReader,
  PromptPartAnswer,
  PromptTemplates,
} from "../agent/contract.ts";
import {
  bindingParts,
  finalPrompt,
  framingPartFromTemplates,
  PromptConsumer,
} from "../agent/prompt-render.ts";
import { pinnedInstructionFiles } from "../agent/instruction-files.ts";
import {
  connectModel,
  type ModelConnectorInput,
} from "../llm/model-connector.ts";
import type { ReasoningLevel } from "../llm/platforms.ts";
import type {
  CredentialMetadataFn,
  ServerAgentCredentialsInput,
} from "../custody/contract.ts";
import type { EnvironmentTarget, RepositoryPolicy } from "./contract.ts";
import { ENVIRONMENT_DIRECTORY, type ProofFile } from "./environment-state.ts";

export const ENV_AGENT_NAME = "env@1";

export const EnvironmentSessionEnd = {
  NotEnabled: "not_enabled",
  Ended: "ended",
  Aborted: "aborted",
} as const;
export type EnvironmentSessionEnd =
  (typeof EnvironmentSessionEnd)[keyof typeof EnvironmentSessionEnd];
export const environmentSessionEndSchema = z.enum(EnvironmentSessionEnd);

export type EnvironmentModelRuntimeFactory = (
  input: ModelConnectorInput,
) => Promise<{ runtime: ModelRuntime; model: Model<Api> }>;

const defaultModelRuntimeFactory: EnvironmentModelRuntimeFactory = async (
  input,
) => connectModel(await loadPi(), input);

export interface EnvironmentAgentDependencies {
  store: Store;
  logger: Logger;
  stateDirectory: string;
  hostHome: string;
  credentialPlaces: readonly string[];
  identity: ServiceIdentity;
  agentView(tx: Transaction, agentName: string): AgentView | null;
  serverAgentCredentials(input: ServerAgentCredentialsInput): CredentialStore;
  composePrompt(
    agentName: string,
    context: Context,
  ): Promise<PromptPartAnswer[]>;
  repositoryPromptsOf(
    tx: Transaction,
    bindingId: string,
  ): Pick<RepositoryPolicy, "binding_id" | "name" | "prompts"> | null;
  instructionFileOf: InstructionFileReader;
  templates(context: Context): Promise<PromptTemplates>;
  exportRepository(
    bindingId: string,
    commit: string,
    directory: string,
    context: Context,
  ): Promise<void>;
  credentialMetadata?: CredentialMetadataFn;
  modelRuntimeFactory?: EnvironmentModelRuntimeFactory;
}

export interface EnvironmentSessionHandle {
  session_id: string;
  checkout: string;
  end(): void;
}

export interface EnvironmentSessionInput {
  project_id: string;
  binding_id: string;
  binding_name: string;
  resource_identity: string;
  commit: string;
  target: EnvironmentTarget;
  source: EnvironmentSource;
  document: Environment | null;
  failure: ProofFile;
  context: Context;
  tools(handle: EnvironmentSessionHandle): ToolDefinition[];
}

const SESSION_PREFIX = "env_session";
const RUN_DIRECTORY_PREFIX = "run-";
const CHECKOUT_DIRECTORY = "checkout";
const PRIVATE_DIRECTORY_MODE = 0o700;

type UsableView = AgentView & {
  effective: NonNullable<AgentView["effective"]>;
};

interface RunReference {
  run: AgentRun | null;
}

function usable(view: AgentView | null): view is UsableView {
  return view !== null && view.valid && view.effective !== null;
}

export class EnvironmentAgent {
  private readonly dependencies: EnvironmentAgentDependencies;

  constructor(dependencies: EnvironmentAgentDependencies) {
    this.dependencies = dependencies;
  }

  enabled(): boolean {
    return usable(this.view());
  }

  async run(input: EnvironmentSessionInput): Promise<EnvironmentSessionEnd> {
    const view = this.view();
    if (!usable(view)) return EnvironmentSessionEnd.NotEnabled;
    const sessionId = createIdentity(SESSION_PREFIX);
    const directory = join(
      this.dependencies.stateDirectory,
      ENVIRONMENT_DIRECTORY,
      `${RUN_DIRECTORY_PREFIX}${sessionId}`,
    );
    const checkout = join(directory, CHECKOUT_DIRECTORY);
    mkdirSync(checkout, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    const lifetime = new CancellationContext(input.context);
    let run: AgentRun | null = null;
    try {
      await this.dependencies.exportRepository(
        input.binding_id,
        input.commit,
        checkout,
        input.context,
      );
      run = await this.open(input, view, sessionId, checkout, lifetime);
      await this.drive(run, input);
    } catch (error) {
      if (!input.context.signal.aborted) throw error;
    } finally {
      try {
        if (run) {
          this.logRedaction(sessionId, run.redactionSummary());
          await run.close();
        }
      } finally {
        lifetime.cancel();
        rmSync(directory, { recursive: true, force: true });
      }
    }
    return input.context.signal.aborted
      ? EnvironmentSessionEnd.Aborted
      : EnvironmentSessionEnd.Ended;
  }

  private logRedaction(
    sessionId: string,
    summary: AgentRedactionSummary,
  ): void {
    if (redactionObserved(summary))
      this.dependencies.logger.info(
        { session_id: sessionId, ...summary },
        REDACTION_LOG_MESSAGE,
      );
  }

  private view(): AgentView | null {
    return this.dependencies.store.transaction((tx) =>
      this.dependencies.agentView(tx, ENV_AGENT_NAME),
    );
  }

  private async open(
    input: EnvironmentSessionInput,
    view: UsableView,
    sessionId: string,
    checkout: string,
    lifetime: CancellationContext,
  ): Promise<AgentRun> {
    const { effective } = view;
    const credentials = this.dependencies.serverAgentCredentials({
      session_id: sessionId,
      platform: effective.provider,
      requester: () => this.dependencies.identity,
      authorize: (tx) => {
        const current = this.dependencies.agentView(tx, ENV_AGENT_NAME);
        if (!usable(current)) throw new FacilityError();
        return {
          credential: current.effective.credential,
          platform: current.effective.provider,
        };
      },
    });
    const stored = this.dependencies.credentialMetadata
      ? this.dependencies.store.transaction((tx) =>
          this.dependencies.credentialMetadata!(tx, effective.credential),
        )
      : null;
    const credentialId = stored?.id ?? effective.credential;
    const { runtime, model } = await withDeadline(
      (this.dependencies.modelRuntimeFactory ?? defaultModelRuntimeFactory)({
        credentials,
        handoverItem: {
          credential_id: credentialId,
          provider_id: piProviderId(effective.provider),
        },
        credentialId,
        configuration: {
          agent_provider: effective.agent_provider,
          provider: effective.provider,
          model_identifier: effective.model_identifier,
          reasoning_effort: effective.reasoning_effort as ReasoningLevel,
        },
        metadata: stored?.metadata ?? null,
        signal: lifetime.signal,
      }),
      input.context,
    );
    const envPrompt = await this.systemPrompt(input);
    const holder: RunReference = { run: null };
    const consumerTools = input.tools({
      session_id: sessionId,
      checkout,
      end: () => {
        assert.ok(holder.run);
        holder.run.endAfterTurn();
      },
    });
    const opened = await openAgent({
      profile: ENV_AGENT_NAME,
      model: {
        runtime,
        model,
        thinkingLevel: effective.reasoning_effort as ReasoningLevel,
      },
      systemPrompt: envPrompt,
      workspace: { cwd: checkout, roots: [checkout] },
      budget: { deadline: null, usd: null },
      session: { kind: SessionKind.Memory },
      knownSecrets: credentialSecrets(
        credentials,
        piProviderId(effective.provider),
      ),
      childEnvironment: {},
      hostHome: this.dependencies.hostHome,
      consumerTools,
      toolSandbox: {
        credentialPlaces: this.dependencies.credentialPlaces,
        addedPlaces: [],
      },
      signal: input.context.signal,
    });
    if (opened.kind === AgentOpenKind.Refused)
      throw new Error(opened.refusal.reason);
    holder.run = opened.run;
    return opened.run;
  }

  private async systemPrompt(input: EnvironmentSessionInput): Promise<string> {
    const parts = await this.dependencies.composePrompt(
      ENV_AGENT_NAME,
      input.context,
    );
    const templates = await this.dependencies.templates(input.context);
    const repository = this.dependencies.store.transaction((tx) =>
      this.dependencies.repositoryPromptsOf(tx, input.binding_id),
    );
    const files =
      repository?.prompts.instruction_file === undefined
        ? new Map()
        : await pinnedInstructionFiles(
            [
              {
                binding_id: repository.binding_id,
                name: repository.name,
                commit: input.commit,
              },
            ],
            this.dependencies.instructionFileOf,
            input.context,
          );
    const envPromptParts = [
      ...parts,
      ...bindingParts(repository ? [repository] : [], ENV_AGENT_NAME, files),
      framingPartFromTemplates(templates, PromptConsumer.Worker),
    ];
    const envPrompt = finalPrompt(envPromptParts);
    assert.ok(envPrompt !== null);
    return envPrompt;
  }

  private async drive(
    run: AgentRun,
    input: EnvironmentSessionInput,
  ): Promise<void> {
    const end = await run.send(firstMessage(input), { work: null });
    if (end.end === RunEnd.Failed) {
      assert.ok(end.failure);
      throw new Error(end.failure.reason);
    }
  }
}

function firstMessage(input: EnvironmentSessionInput): string {
  const { failure } = input;
  return JSON.stringify({
    binding_name: input.binding_name,
    target: input.target,
    source: input.source,
    document: input.document,
    class: failure.class,
    command: failure.command,
    exit_code: failure.exit_code,
    tail: failure.tail,
    checks: failure.checks,
  });
}
