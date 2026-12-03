import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionRuntime,
  CreateAgentSessionRuntimeFactory,
  ExtensionError,
  InlineExtension,
  ModelRuntime,
  ResourceLoader,
  SessionManager,
  SettingsManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  CancellationContext,
  cancelled,
  type Context,
} from "../kernel/context.ts";
import { loadPi, piAgentDirectory, type PiCodingAgent } from "./pi.ts";
import { homeRelativeCwd } from "./hooks/home-relative-cwd.ts";
import { markerRestore } from "./hooks/marker-restore.ts";
import { inputRedaction } from "./hooks/input-redaction.ts";
import { assistantRedaction } from "./hooks/assistant-redaction.ts";
import { createRedaction, type SessionRedaction } from "./redaction.ts";
import type { KnownSecrets } from "./secret-scan.ts";

export const RUNTIME_SETUP_DEADLINE_MS = 30000;

export async function withDeadline<T>(
  promise: Promise<T>,
  parent: Context,
  disposeLate?: (value: T) => void,
): Promise<T> {
  assert.ok(promise);
  assert.ok(parent);
  const context = new CancellationContext(
    parent,
    Date.now() + RUNTIME_SETUP_DEADLINE_MS,
  );
  let abandoned = false;
  const pending = promise.then((value) => {
    if (abandoned || context.signal.aborted) {
      disposeLate?.(value);
      throw context.signal.reason;
    }
    return value;
  });
  try {
    return await Promise.race([
      pending,
      cancelled(context.signal).then(() => {
        throw context.signal.reason;
      }),
    ]);
  } finally {
    abandoned = true;
    context.cancel();
  }
}

export interface OpenSessionInput {
  cwd: string;
  modelRuntime: ModelRuntime;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  systemPrompt: string;
  allowlist: string[];
  customTools: ToolDefinition[];
  hostHome: string;
  hooks: InlineExtension[];
  context: Context;
  sessionManager?: SessionManager;
}

export type SessionPartsInput = Omit<OpenSessionInput, "hooks">;

export type GuardList = (redaction: SessionRedaction) => InlineExtension[];

export type ExtensionErrorListener = (error: ExtensionError) => void;

interface RuntimeBindings {
  onError?: ExtensionErrorListener;
}

export interface FreshRedaction {
  knownSecrets: KnownSecrets;
}

export interface ReusedRedaction {
  redaction: SessionRedaction;
}

export type SessionRedactionInput = FreshRedaction | ReusedRedaction;

interface SessionParts {
  pi: PiCodingAgent;
  settingsManager: SettingsManager;
  sessionManager: SessionManager;
  redaction: SessionRedaction;
  systemPrompt: string;
  resourceLoader: ResourceLoader;
}

type RuntimeParts = Pick<
  SessionParts,
  "pi" | "settingsManager" | "sessionManager" | "resourceLoader"
>;

function openPathGuards(input: OpenSessionInput): GuardList {
  return (redaction) => [
    homeRelativeCwd(input.hostHome),
    markerRestore(redaction),
    ...input.hooks,
    inputRedaction(redaction),
    assistantRedaction(redaction),
  ];
}

async function sessionParts(
  input: SessionPartsInput & SessionRedactionInput,
  guards: GuardList,
): Promise<SessionParts> {
  assert.ok(input.cwd);
  assert.ok(input.hostHome);
  assert.ok(input.systemPrompt);
  input.context.signal.throwIfAborted();
  const pi = await withDeadline(loadPi(), input.context);
  const settingsManager = pi.SettingsManager.inMemory({
    enableInstallTelemetry: false,
    enableAnalytics: false,
  });
  const sessionManager =
    input.sessionManager ?? pi.SessionManager.inMemory(input.cwd);
  const redaction =
    "redaction" in input
      ? input.redaction
      : createRedaction(input.knownSecrets, sessionManager.getSessionId());
  const systemPrompt = await withDeadline(
    redaction.text(input.systemPrompt),
    input.context,
  );
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: piAgentDirectory(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt,
    extensionFactories: guards(redaction),
  });
  await withDeadline(resourceLoader.reload(), input.context);
  return {
    pi,
    settingsManager,
    sessionManager,
    redaction,
    systemPrompt,
    resourceLoader,
  };
}

export async function openSession(
  input: OpenSessionInput & SessionRedactionInput,
): Promise<{
  session: AgentSession;
  redaction: SessionRedaction;
  systemPrompt: string;
}> {
  const parts = await sessionParts(input, openPathGuards(input));
  const { session } = await withDeadline(
    parts.pi.createAgentSession({
      cwd: input.cwd,
      agentDir: piAgentDirectory(),
      modelRuntime: input.modelRuntime,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      tools: input.allowlist,
      customTools: input.customTools,
      resourceLoader: parts.resourceLoader,
      sessionManager: parts.sessionManager,
      settingsManager: parts.settingsManager,
    }),
    input.context,
    ({ session }) => session.dispose(),
  );
  return {
    session,
    redaction: parts.redaction,
    systemPrompt: parts.systemPrompt,
  };
}

export interface OpenedRuntime {
  runtime: AgentSessionRuntime;
  redaction: SessionRedaction;
  systemPrompt: string;
}

function runtimeFactory(
  input: SessionPartsInput,
  parts: RuntimeParts,
): CreateAgentSessionRuntimeFactory {
  return async (options) => {
    const services = {
      cwd: options.cwd,
      agentDir: options.agentDir,
      modelRuntime: input.modelRuntime,
      settingsManager: parts.settingsManager,
      resourceLoader: parts.resourceLoader,
      diagnostics: [],
    };
    const created = await parts.pi.createAgentSessionFromServices({
      services,
      sessionManager: options.sessionManager,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      tools: input.allowlist,
      customTools: input.customTools,
    });
    return { ...created, services, diagnostics: [] };
  };
}

export async function closeRuntime(
  runtime: AgentSessionRuntime,
  cleanup: CancellationContext,
): Promise<void> {
  const ended = runtime.session
    .abort()
    .then(() => runtime.dispose())
    .then(
      () => true,
      () => false,
    );
  try {
    const disposed = await Promise.race([
      ended,
      cancelled(cleanup.signal).then(() => false),
    ]);
    if (!disposed) runtime.session.dispose();
  } finally {
    cleanup.cancel();
  }
}

function setupCleanup(parent: Context): CancellationContext {
  return new CancellationContext(
    parent,
    Date.now() + RUNTIME_SETUP_DEADLINE_MS,
  );
}

export async function openSessionRuntime(
  input: OpenSessionInput & SessionRedactionInput,
): Promise<OpenedRuntime> {
  return guardedRuntime(input, openPathGuards(input), {});
}

async function contractParts(
  input: SessionPartsInput,
  extensions: InlineExtension[],
): Promise<RuntimeParts> {
  assert.ok(input.cwd);
  assert.ok(input.systemPrompt);
  input.context.signal.throwIfAborted();
  const pi = await withDeadline(loadPi(), input.context);
  const settingsManager = pi.SettingsManager.inMemory({
    enableInstallTelemetry: false,
    enableAnalytics: false,
  });
  const sessionManager =
    input.sessionManager ?? pi.SessionManager.inMemory(input.cwd);
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: piAgentDirectory(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: input.systemPrompt,
    extensionFactories: extensions,
  });
  await withDeadline(resourceLoader.reload(), input.context);
  const [loadError] = resourceLoader.getExtensions().errors;
  if (loadError !== undefined)
    throw new Error(
      `the extension ${loadError.path} failed to load: ${loadError.error}`,
    );
  return { pi, settingsManager, sessionManager, resourceLoader };
}

export async function openContractRuntime(
  input: SessionPartsInput,
  extensions: InlineExtension[],
  onError: ExtensionErrorListener,
): Promise<AgentSessionRuntime> {
  const parts = await contractParts(input, extensions);
  const runtime = await withDeadline(
    parts.pi.createAgentSessionRuntime(runtimeFactory(input, parts), {
      cwd: input.cwd,
      agentDir: piAgentDirectory(),
      sessionManager: parts.sessionManager,
    }),
    input.context,
    (late) => void closeRuntime(late, setupCleanup(input.context)),
  );
  try {
    await withDeadline(
      runtime.session.bindExtensions({ onError }),
      input.context,
    );
  } catch (error) {
    await closeRuntime(runtime, setupCleanup(input.context));
    throw error;
  }
  return runtime;
}

async function guardedRuntime(
  input: SessionPartsInput & SessionRedactionInput,
  guards: GuardList,
  bindings: RuntimeBindings,
): Promise<OpenedRuntime> {
  const parts = await sessionParts(input, guards);
  const runtime = await withDeadline(
    parts.pi.createAgentSessionRuntime(runtimeFactory(input, parts), {
      cwd: input.cwd,
      agentDir: piAgentDirectory(),
      sessionManager: parts.sessionManager,
    }),
    input.context,
    (late) => void closeRuntime(late, setupCleanup(input.context)),
  );
  try {
    await withDeadline(runtime.session.bindExtensions(bindings), input.context);
  } catch (error) {
    await closeRuntime(runtime, setupCleanup(input.context));
    throw error;
  }
  return {
    runtime,
    redaction: parts.redaction,
    systemPrompt: parts.systemPrompt,
  };
}
