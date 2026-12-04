import assert from "node:assert/strict";
import { addAbortListener } from "node:events";
import { lstatSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
  type Api,
  type AssistantMessage,
  getSupportedThinkingLevels,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import type {
  AgentSessionEvent,
  AgentSessionRuntime,
  InlineExtension,
  ModelRuntime,
  SessionEntry,
  SessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentMessage,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  background,
  CancellationContext,
  type Context,
} from "../kernel/context.ts";
import { isObject, isString } from "../kernel/values.ts";
import {
  BuiltinTool,
  getProfile,
  type Profile,
  type ProfileName,
} from "./catalog.ts";
import {
  checkPreconditions,
  type StartRefusal,
} from "./start-preconditions.ts";
import { homeRelativeCwd } from "./hooks/home-relative-cwd.ts";
import { toolAllowlist } from "./hooks/tool-allowlist.ts";
import { checkoutConfinement } from "./hooks/checkout-confinement.ts";
import { deniedPlaces, type ToolPlaces } from "./hooks/denied-places.ts";
import { pinnedLayers } from "./pinned-layers.ts";
import {
  type BlockedRule,
  blockedRule,
  FAILURE_REASON_BLOCKED,
  secretGuard,
  type SecretGuardState,
} from "./hooks/secret-guard.ts";
import {
  type KnownSecrets,
  type SecretWarning,
  sessionSecrets,
} from "./secret-scan.ts";
import { loadPi, piAgentDirectory, type PiCodingAgent } from "./pi.ts";
import { sessionTools, ToolProcesses } from "./tool-table.ts";
import type { ShellConfig } from "./bash-process.ts";
import {
  type SandboxCheck,
  sandboxedShell,
  sandboxProgram,
} from "./tool-sandbox.ts";
import {
  closeRuntime,
  openContractRuntime,
  RUNTIME_SETUP_DEADLINE_MS,
  withDeadline,
} from "./agent-session.ts";
import { type RunBudget, UsdTracker, WallTimer } from "./run-budget.ts";
import {
  addMessageTotals,
  BudgetLimit,
  buildTurnEnd,
  type MessageRefusal,
  providerFailureClass,
  RunEnd,
  type RunFailure,
  type RunTotals,
  type TurnEnd,
  zeroTotals,
} from "./run-outcome.ts";
import { systemPromptDigest } from "./prompt-chain.ts";
import { SCAN_FAILED } from "./sensitive-text.ts";
import { providerFailureOf } from "../scheduler/contract.ts";

export type { RunBudget } from "./run-budget.ts";
export type {
  TurnEnd,
  MessageRefusal,
  RunFailure,
  RunTotals,
  TokenUsage,
} from "./run-outcome.ts";
export {
  RunEnd,
  BudgetLimit,
  FailureClass,
  InternalFailure,
} from "./run-outcome.ts";
export type { KnownSecrets, SecretWarning } from "./secret-scan.ts";
export { getProfile } from "./catalog.ts";
export { realPlace } from "./path-resolution.ts";
export type { ProfileName } from "./catalog.ts";
export { composeSystemPrompt, profilePrompt } from "./prompt-chain.ts";

export interface ModelSelection {
  runtime: ModelRuntime;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
}

export interface Workspace {
  cwd: string;
  roots: readonly string[];
}

export const SessionKind = {
  NewFile: "new_file",
  Memory: "memory",
  Directory: "directory",
} as const;

export interface NewFileSession {
  kind: typeof SessionKind.NewFile;
  path: string;
}

export interface MemorySession {
  kind: typeof SessionKind.Memory;
}

export interface DirectorySession {
  kind: typeof SessionKind.Directory;
  directory: string;
  id: string;
}

export type SessionRecord = NewFileSession | MemorySession | DirectorySession;

export const AgentEventType = {
  Session: "session",
  Entry: "entry",
  TurnStart: "turn_start",
  TurnEnd: "turn_end",
  MessageEnd: "message_end",
  ToolStart: "tool_start",
  ToolEnd: "tool_end",
} as const;
export type AgentEventType =
  (typeof AgentEventType)[keyof typeof AgentEventType];

export const AgentMessageRole = {
  User: "user",
  Assistant: "assistant",
  ToolResult: "toolResult",
} as const;
export type AgentMessageRole =
  (typeof AgentMessageRole)[keyof typeof AgentMessageRole];

export interface SessionEvent {
  type: typeof AgentEventType.Session;
  id: string;
  file: string | null;
  formatVersion: number;
}

export interface EntryEvent {
  type: typeof AgentEventType.Entry;
  entry: SessionEntry;
}

export interface TurnStartEvent {
  type: typeof AgentEventType.TurnStart;
  turn: number;
}

export interface TurnEndEvent {
  type: typeof AgentEventType.TurnEnd;
  turn: number;
  usage: Usage;
  stopReason: string;
}

export interface MessageEndEvent {
  type: typeof AgentEventType.MessageEnd;
  role: AgentMessageRole;
  entryId: string;
}

export interface ToolStartEvent {
  type: typeof AgentEventType.ToolStart;
  toolCallId: string;
  name: string;
  entryId: string;
}

export interface ToolEndEvent {
  type: typeof AgentEventType.ToolEnd;
  toolCallId: string;
  name: string;
  isError: boolean;
}

export type AgentEvent =
  | SessionEvent
  | EntryEvent
  | TurnStartEvent
  | TurnEndEvent
  | MessageEndEvent
  | ToolStartEvent
  | ToolEndEvent;

export interface AgentInput {
  profile: ProfileName;
  model: ModelSelection;
  systemPrompt: string;
  workspace: Workspace;
  budget: RunBudget;
  session: SessionRecord;
  knownSecrets: KnownSecrets;
  childEnvironment: Readonly<Record<string, string>>;
  hostHome: string;
  consumerTools: readonly ToolDefinition[];
  extensions?: readonly InlineExtension[];
  observe?: (event: AgentEvent) => void;
  toolSandbox: ToolSandbox;
  signal: AbortSignal;
}

export interface ToolSandbox {
  credentialPlaces: readonly string[];
  addedPlaces: readonly string[];
}

export const AgentOpenKind = {
  Refused: "refused",
  Opened: "opened",
} as const;

export type { StartRefusal } from "./start-preconditions.ts";

export interface AgentRefused {
  kind: typeof AgentOpenKind.Refused;
  refusal: StartRefusal;
}

export interface AgentOpened {
  kind: typeof AgentOpenKind.Opened;
  run: AgentRun;
}

export type AgentOpen = AgentRefused | AgentOpened;

export interface SendOptions {
  work: string | null;
}

export interface AgentRun {
  readonly systemPromptDigest: string;
  send(text: string, options: SendOptions): Promise<TurnEnd>;
  endAfterTurn(): void;
  forceStop(): TurnEnd;
  close(): Promise<void>;
  appendCustom(
    customType: string,
    data: unknown,
  ): Promise<MessageRefusal | null>;
}

export class AgentOpenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "AgentOpenError";
  }
}

const OPEN_CODE_TOOL = "agent.tool_undeclared";
const OPEN_CODE_LEVEL = "agent.level_unsupported";
const OPEN_CODE_FAILED = "agent.open_failed";
const ABORTED = "aborted";
const PROVIDER_ERROR = "error";
const ASSISTANT_ROLE = "assistant";
const MESSAGE_END = "message_end";
const TURN_START = "turn_start";
const TURN_END = "turn_end";
const TOOL_EXECUTION_START = "tool_execution_start";
const TOOL_EXECUTION_END = "tool_execution_end";
const MESSAGE_ENTRY = "message";
const FORWARDED_ROLES: readonly string[] = Object.values(AgentMessageRole);
const COMPLETE_STOP = "stop";
const TOOL_CALL_PART = "toolCall";
const TEXT_PART = "text";
const NO_TEXT = "";
const NO_TIME_LEFT_MS = 0;
const MESSAGE_REFUSED = "the message contains possible sensitive data";
const CUSTOM_ENTRY_REFUSED = (customType: string, rule: BlockedRule): string =>
  `the custom entry ${customType} contains possible sensitive data: ${rule}`;
const CUSTOM_TYPE_REFUSED = (rule: BlockedRule): string =>
  `the custom entry type contains possible sensitive data: ${rule}`;
const HOME_CREDENTIAL_PLACES: readonly (readonly string[])[] = [
  [".config", "kanthord"],
  [".pi", "agent"],
  [".ssh"],
  [".gnupg"],
  [".aws"],
  [".azure"],
  [".config", "gcloud"],
];
const OPEN_ENVIRONMENT_NAMES: readonly string[] = ["HOME", "TMPDIR"];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ExtensionFailure {
  reason: string | null;
}

function sessionManagerOf(
  pi: PiCodingAgent,
  record: SessionRecord,
  cwd: string,
): SessionManager {
  if (record.kind === SessionKind.NewFile) {
    assert.ok(record.path);
    const stat = lstatSync(record.path, { throwIfNoEntry: false });
    assert.equal(stat, undefined, "session file already exists");
    return pi.SessionManager.open(record.path, dirname(record.path), cwd);
  }
  if (record.kind === SessionKind.Directory) {
    assert.ok(record.directory);
    return pi.SessionManager.create(cwd, record.directory, { id: record.id });
  }
  return pi.SessionManager.inMemory(cwd);
}

function lastAssistantOf(
  messages: readonly AgentMessage[],
): AssistantMessage | undefined {
  return messages.findLast(
    (m): m is AssistantMessage =>
      (m as AssistantMessage).role === ASSISTANT_ROLE,
  );
}

function completeReply(last: AssistantMessage | undefined): boolean {
  if (last === undefined || last.stopReason !== COMPLETE_STOP) return false;
  if (last.content.some((part) => part.type === TOOL_CALL_PART)) return false;
  return last.content.some(
    (part) => part.type === TEXT_PART && part.text.trim() !== NO_TEXT,
  );
}

function failureOf(
  last: AssistantMessage | undefined,
  model: Model<Api>,
  guardState: SecretGuardState,
): RunFailure | null {
  if (!last || last.stopReason !== PROVIDER_ERROR) return null;
  const reason = last.errorMessage ?? "";
  const guarded = guardState.failure;
  if (guarded !== null && guarded.message === last)
    return { kind: guarded.kind, class: guarded.class, reason };
  return {
    kind: providerFailureOf(reason),
    class: providerFailureClass(last, model.contextWindow),
    reason,
  };
}

async function scannedReason(
  reason: string,
  secrets: KnownSecrets,
): Promise<string> {
  const rule = await blockedRule(reason, secrets);
  return rule === null ? reason : FAILURE_REASON_BLOCKED(rule);
}

async function messageRefusal(
  text: string,
  options: SendOptions,
  secrets: KnownSecrets,
): Promise<MessageRefusal | null> {
  const scanned = options.work === null ? [text] : [text, options.work];
  const rule = await blockedRule(scanned, secrets);
  return rule === null ? null : { rule, reason: `${MESSAGE_REFUSED}: ${rule}` };
}

function jsonStrings(value: unknown): string[] {
  if (isString(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => [
    key,
    ...jsonStrings(item),
  ]);
}

function isForwardedRole(role: string): role is AgentMessageRole {
  return FORWARDED_ROLES.includes(role);
}

function messageRoleOf(entry: SessionEntry): AgentMessageRole | null {
  if (entry.type !== MESSAGE_ENTRY) return null;
  const role: string = entry.message.role;
  return isForwardedRole(role) ? role : null;
}

interface EventState {
  turn: number;
  assistantEntryId: string | null;
}

function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function turnEndEvent(message: AgentMessage, turn: number): TurnEndEvent {
  const reply = message as AssistantMessage;
  return {
    type: AgentEventType.TurnEnd,
    turn,
    usage: jsonCopy(reply.usage),
    stopReason: reply.stopReason,
  };
}

function contractEvent(
  event: AgentSessionEvent,
  state: EventState,
): AgentEvent | null {
  if (event.type === TURN_START)
    return { type: AgentEventType.TurnStart, turn: state.turn + 1 };
  if (event.type === TURN_END) return turnEndEvent(event.message, state.turn);
  if (event.type === TOOL_EXECUTION_START && state.assistantEntryId !== null)
    return {
      type: AgentEventType.ToolStart,
      toolCallId: event.toolCallId,
      name: event.toolName,
      entryId: state.assistantEntryId,
    };
  if (event.type === TOOL_EXECUTION_END)
    return {
      type: AgentEventType.ToolEnd,
      toolCallId: event.toolCallId,
      name: event.toolName,
      isError: event.isError,
    };
  return null;
}

interface JsonData {
  copy: unknown;
  strings: string[];
}

function jsonData(data: unknown): JsonData | null {
  try {
    const copy = JSON.parse(JSON.stringify(data)) as unknown;
    return { copy, strings: jsonStrings(copy) };
  } catch {
    return null;
  }
}

interface CustomScan {
  refusal: MessageRefusal | null;
  data: unknown;
}

async function scannedCustom(
  customType: string,
  data: unknown,
  secrets: KnownSecrets,
): Promise<CustomScan> {
  const json = jsonData(data);
  const dataRule =
    json === null ? SCAN_FAILED : await blockedRule(json.strings, secrets);
  const typeRule = await blockedRule(customType, secrets);
  if (typeRule !== null)
    return {
      refusal: { rule: typeRule, reason: CUSTOM_TYPE_REFUSED(typeRule) },
      data: null,
    };
  if (json === null || dataRule !== null) {
    const rule = dataRule ?? SCAN_FAILED;
    return {
      refusal: { rule, reason: CUSTOM_ENTRY_REFUSED(customType, rule) },
      data: null,
    };
  }
  return { refusal: null, data: json.copy };
}

interface RunContext {
  runtime: AgentSessionRuntime;
  secrets: KnownSecrets;
  guardState: SecretGuardState;
  pins: ReturnType<typeof pinnedLayers>;
  processes: ToolProcesses;
  timer: WallTimer;
  usdTracker: UsdTracker;
  turnLimit: number | undefined;
  observe: ((event: AgentEvent) => void) | undefined;
  formatVersion: number;
  model: Model<Api>;
  promptDigest: string;
  inputSignal: AbortSignal;
  extensionFailure: ExtensionFailure;
  cleanupCtx: () => CancellationContext;
}

function buildRun(ctx: RunContext): AgentRun {
  const {
    runtime,
    secrets,
    guardState,
    pins,
    processes,
    timer,
    usdTracker,
    turnLimit,
    observe,
    formatVersion,
    model,
    promptDigest,
    inputSignal,
    extensionFailure,
    cleanupCtx,
  } = ctx;
  const session = runtime.session;
  let totals: RunTotals = zeroTotals();
  let budgetReached: BudgetLimit | null = null;
  let turnCount = 0;
  let sentEntries = 0;
  let assistantEntryId: string | null = null;
  let observeFailure: string | null = null;
  let failedBeforeLimit = false;
  let failedBeforeStop = false;
  let assistantBeforeSend: AssistantMessage | undefined;
  let sendReply: AssistantMessage | undefined;
  let endAfterTurnFlag = false;
  let sending = false;
  let closed = false;
  let activeCleanup: CancellationContext | null = null;

  let forceResolve: ((result: TurnEnd) => void) | null = null;
  const forceRace = (): Promise<TurnEnd> =>
    new Promise<TurnEnd>((resolve) => {
      forceResolve = resolve;
    });

  const originalFinishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    reachTurnsAt(turnCount + 1);
    if (endAfterTurnFlag || budgetReached !== null || inputSignal.aborted)
      return { action: "end" };
    return (await originalFinishTurn?.(turn, signal)) ?? undefined;
  };

  function failedInSend(): boolean {
    const last = lastAssistantOf(session.messages);
    return (
      last !== assistantBeforeSend &&
      failureOf(last, model, guardState) !== null
    );
  }

  function reach(limit: BudgetLimit): void {
    if (budgetReached !== null) return;
    budgetReached = limit;
    failedBeforeLimit = failedInSend();
    if (sending) void session.abort();
  }

  function reachTurnsAt(count: number): void {
    if (turnLimit === undefined || count < turnLimit) return;
    if (budgetReached !== null || inputSignal.aborted) return;
    budgetReached = BudgetLimit.Turns;
    if (sending) void session.abort();
  }

  function countTurn(): void {
    turnCount += 1;
    reachTurnsAt(turnCount);
  }

  const unsubscribeTurns = session.subscribe((event) => {
    if (event.type === TURN_END) countTurn();
  });

  function recordObserveFailure(error: unknown): void {
    observeFailure ??= errorText(error);
  }

  function emit(build: () => AgentEvent | null): void {
    if (observe === undefined) return;
    try {
      const event = build();
      if (event === null) return;
      const returned: unknown = observe(event);
      if (returned instanceof Promise)
        void returned.catch(recordObserveFailure);
    } catch (error) {
      recordObserveFailure(error);
    }
  }

  function emitEntries(): void {
    const count = session.sessionManager.getEntryCount();
    if (observe === undefined || count <= sentEntries) return;
    const entries = session.sessionManager.getEntries().slice(sentEntries);
    sentEntries = count;
    for (const entry of entries) {
      emit(() => ({ type: AgentEventType.Entry, entry: jsonCopy(entry) }));
      const role = messageRoleOf(entry);
      if (role === null) continue;
      if (role === AgentMessageRole.Assistant) assistantEntryId = entry.id;
      emit(() => ({
        type: AgentEventType.MessageEnd,
        role,
        entryId: entry.id,
      }));
    }
  }

  const unsubscribeEvents = session.subscribe((event) => {
    emitEntries();
    emit(() => contractEvent(event, { turn: turnCount, assistantEntryId }));
  });

  const unsubscribeMessage = session.subscribe((event) => {
    if (event.type !== MESSAGE_END) return;
    if (event.message.role !== ASSISTANT_ROLE) return;
    sendReply = event.message;
    totals = addMessageTotals(totals, event.message);
    usdTracker.check(totals.listPriceUsd, () => reach(BudgetLimit.Usd));
  });

  const unsubscribeSignal = addAbortListener(inputSignal, () => {
    if (!sending) return;
    failedBeforeStop = failedInSend();
    void session.abort();
  });

  timer.start(() => reach(BudgetLimit.Wall));

  emit(() => ({
    type: AgentEventType.Session,
    id: session.sessionManager.getSessionId(),
    file: session.sessionManager.getSessionFile() ?? null,
    formatVersion,
  }));

  function release(): void {
    closed = true;
    unsubscribeMessage();
    unsubscribeEvents();
    unsubscribeTurns();
    unsubscribeSignal[Symbol.dispose]();
    timer.dispose();
    processes.killAll();
  }

  function currentText(): string | null {
    return session.getLastAssistantText() ?? null;
  }

  function takeWarnings(): SecretWarning[] {
    return guardState.warnings.splice(0);
  }

  async function internalEnd(reason: string): Promise<TurnEnd> {
    return buildTurnEnd({
      budgetReached: null,
      stopped: false,
      failure: { internal: true, reason: await scannedReason(reason, secrets) },
      refusal: null,
      text: currentText(),
      complete: completeReply(sendReply),
      totals,
      warnings: takeWarnings(),
    });
  }

  function takeInternalReason(): string | null {
    const reason = extensionFailure.reason ?? observeFailure;
    observeFailure = null;
    return reason;
  }

  async function loopEnd(): Promise<TurnEnd> {
    const internalReason = takeInternalReason();
    if (internalReason !== null) return internalEnd(internalReason);
    const failure = failureOf(
      lastAssistantOf(session.messages),
      model,
      guardState,
    );
    if (
      failure !== null &&
      (budgetReached === null || failedBeforeLimit) &&
      (!inputSignal.aborted || failedBeforeStop)
    ) {
      return {
        end: RunEnd.Failed,
        budgetReached: null,
        failure: {
          ...failure,
          reason: await scannedReason(failure.reason, secrets),
        },
        refusal: null,
        text: currentText(),
        complete: completeReply(sendReply),
        totals,
        warnings: takeWarnings(),
      };
    }
    return buildTurnEnd({
      budgetReached,
      stopped: inputSignal.aborted && budgetReached === null,
      failure: null,
      refusal: null,
      text: currentText(),
      complete: completeReply(sendReply),
      totals,
      warnings: takeWarnings(),
    });
  }

  function refusedEnd(refusal: MessageRefusal): TurnEnd {
    return buildTurnEnd({
      budgetReached: null,
      stopped: false,
      failure: null,
      refusal,
      text: currentText(),
      complete: completeReply(sendReply),
      totals,
      warnings: takeWarnings(),
    });
  }

  function snapshot(): TurnEnd {
    return buildTurnEnd({
      budgetReached,
      stopped: budgetReached === null,
      failure: null,
      refusal: null,
      text: currentText(),
      complete: completeReply(sendReply),
      totals,
      warnings: takeWarnings(),
    });
  }

  return {
    get systemPromptDigest() {
      return promptDigest;
    },

    async send(text: string, options: SendOptions): Promise<TurnEnd> {
      assert.ok(!sending, "send called while a send is in progress");
      sending = true;
      endAfterTurnFlag = false;
      failedBeforeLimit = false;
      failedBeforeStop = false;
      assistantBeforeSend = lastAssistantOf(session.messages);
      sendReply = undefined;
      extensionFailure.reason = null;

      try {
        const refusal = await messageRefusal(text, options, secrets);
        if (refusal !== null) return refusedEnd(refusal);
        pins.setWork(options.work === null ? null : { text: options.work });
        if (timer.remainingMs() === NO_TIME_LEFT_MS) reach(BudgetLimit.Wall);
        if (
          observeFailure !== null ||
          budgetReached !== null ||
          inputSignal.aborted
        )
          return await loopEnd();

        let forcedResult: TurnEnd | null = null;
        try {
          await Promise.race([
            session
              .prompt(text, { expandPromptTemplates: false })
              .then(() => session.waitForIdle()),
            forceRace().then((r) => {
              forcedResult = r;
            }),
          ]);
        } catch (error) {
          processes.killAll();
          return await internalEnd(errorText(error));
        }

        if (forcedResult !== null) return forcedResult;
        processes.killAll();
        return await loopEnd();
      } finally {
        sending = false;
      }
    },

    endAfterTurn(): void {
      endAfterTurnFlag = true;
    },

    forceStop(): TurnEnd {
      if (closed) {
        activeCleanup?.cancel();
        forceResolve?.(snapshot());
        forceResolve = null;
        return snapshot();
      }
      release();
      const result = snapshot();
      forceResolve?.(result);
      forceResolve = null;
      session.dispose();
      return result;
    },

    async close(): Promise<void> {
      if (closed) return;
      release();
      const ctx = cleanupCtx();
      activeCleanup = ctx;
      await closeRuntime(runtime, ctx);
      activeCleanup = null;
    },

    async appendCustom(
      customType: string,
      data: unknown,
    ): Promise<MessageRefusal | null> {
      const scanned = await scannedCustom(customType, data, secrets);
      if (scanned.refusal !== null) return scanned.refusal;
      session.sessionManager.appendCustomEntry(customType, scanned.data);
      emitEntries();
      return null;
    },
  };
}

function validateInput(input: AgentInput): Profile {
  const profile = getProfile(input.profile);
  assert.ok(profile, "unknown profile");
  const declaredConsumer: readonly string[] = [
    ...profile.tools.host,
    ...profile.tools.environment,
  ];
  for (const tool of input.consumerTools) {
    if (!declaredConsumer.includes(tool.name)) {
      throw new AgentOpenError(
        OPEN_CODE_TOOL,
        `consumer tool not declared for profile ${input.profile}: ${tool.name}`,
      );
    }
  }
  const supported: readonly string[] = getSupportedThinkingLevels(
    input.model.model,
  );
  if (!supported.includes(input.model.thinkingLevel)) {
    throw new AgentOpenError(
      OPEN_CODE_LEVEL,
      `thinking level not supported: ${String(input.model.thinkingLevel)}`,
    );
  }
  return profile;
}

function declaredNamesOf(profile: Profile): string[] {
  return [
    ...profile.tools.builtin,
    ...profile.tools.host,
    ...profile.tools.environment,
  ];
}

function runtimeCredentialPlaces(): string[] {
  const home = userInfo().homedir;
  return [
    ...HOME_CREDENTIAL_PLACES.map((parts) => join(home, ...parts)),
    piAgentDirectory(),
  ];
}

function sessionPlaces(input: AgentInput): ToolPlaces {
  const environment = input.childEnvironment;
  return {
    credentialPlaces: [
      ...runtimeCredentialPlaces(),
      ...input.toolSandbox.credentialPlaces,
    ],
    addedPlaces: input.toolSandbox.addedPlaces,
    openPlaces: [
      ...input.workspace.roots,
      input.workspace.cwd,
      ...OPEN_ENVIRONMENT_NAMES.flatMap((name) => {
        const value = environment[name];
        return value === undefined ? [] : [value];
      }),
    ],
  };
}

export interface GuardParts {
  pinHook: InlineExtension;
  places: ToolPlaces;
  secrets: KnownSecrets;
  guardState: SecretGuardState;
}

export function contractGuards(
  input: AgentInput,
  profile: Profile,
  parts: GuardParts,
): InlineExtension[] {
  return [
    homeRelativeCwd(input.hostHome),
    toolAllowlist(declaredNamesOf(profile)),
    ...(profile.confined
      ? [
          checkoutConfinement({
            cwd: input.workspace.cwd,
            roots: input.workspace.roots,
          }),
        ]
      : []),
    deniedPlaces({ cwd: input.workspace.cwd, ...parts.places }),
    parts.pinHook,
    ...(input.extensions ?? []),
    secretGuard(parts.secrets, parts.guardState),
  ];
}

function toolShell(
  sandbox: SandboxCheck,
  places: ToolPlaces,
  shell: ShellConfig,
): ShellConfig {
  if (!sandbox.bash) return shell;
  assert.ok(sandbox.program, "the OS sandbox is absent");
  return sandboxedShell(
    sandbox.program,
    { ...places, piDirectory: sandbox.piDirectory },
    shell,
  );
}

async function openSteps(
  input: AgentInput,
  secrets: KnownSecrets,
): Promise<AgentOpen> {
  const profile = validateInput(input);
  const places = sessionPlaces(input);
  const sandbox: SandboxCheck = {
    bash: profile.tools.builtin.includes(BuiltinTool.Bash),
    program: sandboxProgram(process.platform),
    piDirectory: piAgentDirectory(),
  };
  const refusal = await checkPreconditions({
    preconditions: profile.preconditions,
    cwd: input.workspace.cwd,
    roots: input.workspace.roots,
    inputEnv: input.childEnvironment,
    places,
    sandbox,
    systemPrompt: input.systemPrompt,
    secrets,
  });
  if (refusal !== null) return { kind: AgentOpenKind.Refused, refusal };
  const promptDigest = systemPromptDigest(input.systemPrompt);
  const inputContext: Context = {
    signal: input.signal,
    deadline: null,
  };
  const pi = await withDeadline(loadPi(), inputContext);
  const processes = new ToolProcesses(
    toolShell(sandbox, places, pi.getShellConfig()),
  );
  const pins = pinnedLayers();
  const { customTools } = sessionTools(pi, input.profile, {
    cwd: input.workspace.cwd,
    budget: new WallTimer(input.budget.deadline),
    env: { ...input.childEnvironment },
    processes,
  });
  const extensionFailure: ExtensionFailure = { reason: null };
  const guardState: SecretGuardState = { warnings: [], failure: null };
  const runtime = await openContractRuntime(
    {
      cwd: input.workspace.cwd,
      modelRuntime: input.model.runtime,
      model: input.model.model,
      thinkingLevel: input.model.thinkingLevel,
      systemPrompt: input.systemPrompt,
      allowlist: declaredNamesOf(profile),
      customTools: [...customTools, ...input.consumerTools],
      hostHome: input.hostHome,
      context: inputContext,
      sessionManager: sessionManagerOf(pi, input.session, input.workspace.cwd),
    },
    contractGuards(input, profile, {
      pinHook: pins.hook,
      places,
      secrets,
      guardState,
    }),
    (error) => {
      extensionFailure.reason = error.error;
    },
  );
  pins.pinInference(runtime.session, input.systemPrompt);
  const run = buildRun({
    runtime,
    secrets,
    guardState,
    pins,
    processes,
    timer: new WallTimer(input.budget.deadline),
    usdTracker: new UsdTracker(input.budget.usd),
    turnLimit: input.budget.turns,
    observe: input.observe,
    formatVersion: pi.CURRENT_SESSION_VERSION,
    model: input.model.model,
    promptDigest,
    inputSignal: input.signal,
    extensionFailure,
    cleanupCtx: () =>
      new CancellationContext(
        background,
        Date.now() + RUNTIME_SETUP_DEADLINE_MS,
      ),
  });
  return { kind: AgentOpenKind.Opened, run };
}

interface OpenErrorScope {
  signal: AbortSignal;
  secrets: KnownSecrets;
}

async function openError(
  error: unknown,
  scope: OpenErrorScope,
): Promise<AgentOpenError> {
  if (error instanceof AgentOpenError)
    return new AgentOpenError(
      error.code,
      await scannedReason(error.message, scope.secrets),
    );
  const message = scope.signal.aborted ? ABORTED : errorText(error);
  return new AgentOpenError(
    OPEN_CODE_FAILED,
    await scannedReason(message, scope.secrets),
  );
}

export async function openAgent(input: AgentInput): Promise<AgentOpen> {
  const secrets = sessionSecrets(input.knownSecrets);
  try {
    return await openSteps(input, secrets);
  } catch (error) {
    throw await openError(error, { signal: input.signal, secrets });
  }
}
