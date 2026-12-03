import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxToolCall,
  InMemoryCredentialStore,
  Type,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  overrideEnvironment,
  stopAfter,
  temporary,
} from "../../kernel/test-support.ts";
import { ProviderFailure } from "../../scheduler/contract.ts";
import { loadPi, piAgentDirectory } from "../pi.ts";
import { FailureClass } from "../run-outcome.ts";
import {
  findSecret,
  type KnownSecrets,
  sessionSecrets,
} from "../secret-scan.ts";
import {
  SCAN_FAILED,
  SENSITIVE_SCAN_MAX_CHARACTERS,
  SensitiveRule,
} from "../sensitive-text.ts";
import { scriptedProvider } from "../test-support.ts";
import {
  type BlockedRule,
  FAILURE_REASON_BLOCKED,
  secretGuard,
  type SecretGuardState,
  TOOL_INPUT_BLOCKED,
  TOOL_RESULT_BLOCKED,
} from "./secret-guard.ts";

const j = (...parts: string[]) => parts.join("");
const K = j("Zq8vN3xK", "7pL2mW9rT4yB6cHd");
const ROTATED = j("Hb5tR8wQ", "2nM6vX9kL3pJ7sZf");
const AWS_KEY_ID = j("AKIA", "Q3ZT7N2K5W8R4M6P");
const SCRIPTED_KEY = "scripted";
const CONTEXT_WINDOW = 200000;
const ROTATE_FINDINGS = 4;
const MODEL_CALLS = 3;
const ONE_WARNING = 1;
const TOOL_RESULT_ROLE = "toolResult";
const ASSISTANT_ROLE = "assistant";
const MESSAGE_ENTRY = "message";
const LOOKUP_TOOL = "lookup";
const TOOL_END = "tool_execution_end";
const ONE_TOOL_END = 1;
const STRUCTURED_CONTENT = "structuredContent";

type Handler = (event: unknown, context: unknown) => unknown;
type Message = Record<string, unknown>;

interface Entry {
  type: string;
  message?: Message;
}

interface Source {
  secrets: string[];
  fail: boolean;
}

interface GuardedSessionInput {
  script: FauxResponseStep[];
  secrets: KnownSecrets;
  customTools?: ToolDefinition[];
}

function sourceOf(secrets: string[]) {
  const current: Source = { secrets, fail: false };
  const read: KnownSecrets = async () => {
    if (current.fail) throw new Error("holder unavailable");
    return current.secrets;
  };
  return { current, read };
}

function freshState(): SecretGuardState {
  return { warnings: [], failure: null };
}

function handlersOf(
  extension: InlineExtension,
  context: unknown = { model: { contextWindow: CONTEXT_WINDOW } },
) {
  const handlers = new Map<string, Handler>();
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as ExtensionAPI;
  (extension as (pi: ExtensionAPI) => void)(api);
  return (name: string, event: unknown) => handlers.get(name)!(event, context);
}

function lookupTool(execute: () => Message): ToolDefinition {
  return {
    name: LOOKUP_TOOL,
    label: LOOKUP_TOOL,
    description: LOOKUP_TOOL,
    parameters: Type.Object({ key: Type.String() }),
    execute: async () =>
      execute() as unknown as Awaited<ReturnType<ToolDefinition["execute"]>>,
  };
}

async function guardedSession(t: TestContext, input: GuardedSessionInput) {
  const home = temporary(t);
  overrideEnvironment(t, { HOME: home, XDG_STATE_HOME: join(home, "state") });
  const cwd = join(home, "workspace");
  const sessions = join(home, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const pi = await loadPi();
  const scripted = scriptedProvider(input.script);
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("anthropic", async () => ({
    type: "api_key",
    key: SCRIPTED_KEY,
  }));
  const modelRuntime = await pi.ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
    signal: new AbortController().signal,
  });
  modelRuntime.registerNativeProvider(scripted.provider);
  const state = freshState();
  const settingsManager = pi.SettingsManager.inMemory({
    enableInstallTelemetry: false,
    enableAnalytics: false,
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir: piAgentDirectory(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "owned system",
    extensionFactories: [secretGuard(input.secrets, state)],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const customTools = input.customTools ?? [];
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir: piAgentDirectory(),
    modelRuntime,
    model: modelRuntime.getModel("anthropic", "claude-sonnet-4-5")!,
    thinkingLevel: "off",
    tools: ["read", "write", "bash", ...customTools.map((tool) => tool.name)],
    customTools,
    resourceLoader,
    sessionManager: pi.SessionManager.create(cwd, sessions),
    settingsManager,
  });
  stopAfter(t, () => session.dispose());
  const entries = (): Entry[] =>
    readdirSync(sessions, { recursive: true })
      .filter((name) => String(name).endsWith(".jsonl"))
      .flatMap((name) =>
        readFileSync(join(sessions, String(name)), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Entry),
      );
  return { cwd, session, scripted, state, entries };
}

function resultTexts(entries: readonly Entry[]): string[] {
  return entries
    .filter(
      (entry) =>
        entry.type === MESSAGE_ENTRY &&
        entry.message?.role === TOOL_RESULT_ROLE,
    )
    .map((entry) => {
      const message = entry.message!;
      assert.equal(message.isError, true);
      return (message.content as { text: string }[])
        .map((part) => part.text)
        .join("");
    });
}

function inputEntries(entries: readonly Entry[]): string {
  return JSON.stringify(
    entries.filter(
      (entry) =>
        entry.type === MESSAGE_ENTRY && entry.message?.role !== ASSISTANT_ROLE,
    ),
  );
}

test("L3-U18: the guard blocks K in a tool input and replaces a tool result and an error message with K", async (t) => {
  const { read } = sourceOf([K]);
  let received: unknown;
  const { cwd, session, scripted, state, entries } = await guardedSession(t, {
    secrets: read,
    customTools: [
      lookupTool(() => {
        received = true;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      }),
    ],
    script: [
      fauxAssistantMessage([
        fauxToolCall("bash", { command: j("echo ", K) }, { id: "c1" }),
        fauxToolCall("write", { path: "out.txt", content: K }, { id: "c2" }),
        fauxToolCall("read", { path: j(K, ".txt") }, { id: "c3" }),
        fauxToolCall(LOOKUP_TOOL, { key: K }, { id: "c4" }),
      ]),
      fauxAssistantMessage([
        fauxToolCall("read", { path: "config.txt" }, { id: "c5" }),
        fauxToolCall(LOOKUP_TOOL, { key: [K] }, { id: "c6" }),
      ]),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: j("429 rate limit reached for key ", K),
      }),
    ],
  });
  writeFileSync(join(cwd, "config.txt"), j("key=", K, "\n"));
  await session.prompt("work");
  const inputBlocked = TOOL_INPUT_BLOCKED(SensitiveRule.LlmCredential);
  const resultBlocked = TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential);
  assert.deepEqual(resultTexts(entries()), [
    inputBlocked,
    inputBlocked,
    inputBlocked,
    inputBlocked,
    resultBlocked,
    resultBlocked,
  ]);
  assert.equal(received, undefined);
  assert.equal(existsSync(join(cwd, "out.txt")), false);
  const last = session.state.messages.at(-1) as Message;
  assert.equal(
    last.errorMessage,
    FAILURE_REASON_BLOCKED(SensitiveRule.LlmCredential),
  );
  assert.equal(state.failure?.message, last);
  assert.equal(state.failure?.kind, ProviderFailure.RateLimited);
  assert.equal(state.failure?.class, FailureClass.Retryable);
  assert.equal(scripted.calls.length, MODEL_CALLS);
  const sent = scripted.calls.flatMap((call) =>
    call.messages.filter((message) => message.role === TOOL_RESULT_ROLE),
  );
  assert.ok(!JSON.stringify(sent).includes(K));
  assert.ok(!inputEntries(entries()).includes(K));
  const errorEntry = entries().findLast(
    (entry) => entry.message?.role === ASSISTANT_ROLE,
  );
  assert.ok(!JSON.stringify(errorEntry).includes(K));

  const failed = sourceOf([K]);
  failed.current.fail = true;
  const fire = handlersOf(secretGuard(failed.read, freshState()));
  assert.deepEqual(
    await fire("tool_call", { toolName: "bash", input: { command: "ls" } }),
    { block: true, reason: TOOL_INPUT_BLOCKED(SCAN_FAILED) },
  );
  assert.deepEqual(
    await fire("tool_result", { content: [{ type: "text", text: "ok" }] }),
    {
      content: [{ type: "text", text: TOOL_RESULT_BLOCKED(SCAN_FAILED) }],
      details: {},
      isError: true,
    },
  );
  const result = {
    role: TOOL_RESULT_ROLE,
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text: "ok" }],
    details: { path: "a.txt" },
    isError: false,
    timestamp: 1,
  };
  assert.deepEqual(await fire("message_end", { message: result }), {
    message: {
      ...result,
      content: [{ type: "text", text: TOOL_RESULT_BLOCKED(SCAN_FAILED) }],
      details: {},
      isError: true,
    },
  });
  const error = {
    role: ASSISTANT_ROLE,
    content: [],
    stopReason: "error",
    errorMessage: "503 unavailable",
    timestamp: 1,
  };
  assert.deepEqual(await fire("message_end", { message: error }), {
    message: { ...error, errorMessage: FAILURE_REASON_BLOCKED(SCAN_FAILED) },
  });
});

test("L1 U19: the guard blocks a tool result with K or a pattern finding and fails closed", async (t) => {
  const { current, read } = sourceOf([K]);
  const { cwd, session, scripted, entries } = await guardedSession(t, {
    secrets: read,
    customTools: [
      lookupTool(() => {
        current.fail = true;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      }),
    ],
    script: [
      fauxAssistantMessage([
        fauxToolCall("read", { path: "k.txt" }, { id: "c1" }),
        fauxToolCall("read", { path: "aws.txt" }, { id: "c2" }),
        fauxToolCall("read", { path: "plain.txt" }, { id: "c3" }),
      ]),
      fauxAssistantMessage(
        fauxToolCall(LOOKUP_TOOL, { key: "a" }, { id: "c4" }),
      ),
      fauxAssistantMessage("done"),
    ],
  });
  writeFileSync(join(cwd, "k.txt"), j("value ", K, "\n"));
  writeFileSync(join(cwd, "aws.txt"), j("key ", AWS_KEY_ID, "\n"));
  writeFileSync(join(cwd, "plain.txt"), "no secret\n");
  await session.prompt("work");
  const results = entries().filter(
    (entry) => entry.message?.role === TOOL_RESULT_ROLE,
  );
  assert.deepEqual(
    results.map((entry) => [
      (entry.message!.content as { text: string }[])[0]!.text,
      entry.message!.isError,
    ]),
    [
      [TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential), true],
      [TOOL_RESULT_BLOCKED(SensitiveRule.AwsAccessKeyId), true],
      ["no secret\n", false],
      [TOOL_RESULT_BLOCKED(SCAN_FAILED), true],
    ],
  );
  assert.deepEqual(results[0]!.message!.details, {});
  const sent = JSON.stringify(scripted.calls);
  assert.ok(!sent.includes(K));
  assert.ok(!sent.includes(AWS_KEY_ID));
  assert.ok(!inputEntries(entries()).includes(K));
  assert.ok(!inputEntries(entries()).includes(AWS_KEY_ID));

  const fire = handlersOf(secretGuard(sourceOf([K]).read, freshState()));
  const blocked = (rule: BlockedRule) => ({
    content: [{ type: "text", text: TOOL_RESULT_BLOCKED(rule) }],
    details: {},
    isError: true,
  });
  assert.deepEqual(
    await fire("tool_result", {
      toolCallId: "c1/1",
      parentToolCallId: "c1",
      content: [{ type: "text", text: "ok" }],
      details: { diff: j("+key=", K) },
      structuredContent: { value: "ok" },
      isError: false,
    }),
    blocked(SensitiveRule.LlmCredential),
  );
  assert.deepEqual(
    await fire("tool_result", {
      toolCallId: "c2",
      content: [{ type: "text", text: "ok" }],
      details: {},
      structuredContent: { value: j("key ", AWS_KEY_ID) },
      isError: false,
    }),
    blocked(SensitiveRule.AwsAccessKeyId),
  );
  assert.deepEqual(
    await fire("tool_result", {
      toolCallId: "c3",
      content: [
        { type: "text", text: "a".repeat(SENSITIVE_SCAN_MAX_CHARACTERS + 1) },
      ],
      details: {},
      isError: false,
    }),
    blocked(SCAN_FAILED),
  );
});

test("L1 U19: the guard blocks a tool result with a value that the source no longer gives", async (t) => {
  const { current, read } = sourceOf([K]);
  const { cwd, session, entries } = await guardedSession(t, {
    secrets: sessionSecrets(read),
    script: [
      fauxAssistantMessage(
        fauxToolCall("read", { path: "plain.txt" }, { id: "c1" }),
      ),
      () => {
        current.secrets = [ROTATED];
        return fauxAssistantMessage(
          fauxToolCall("read", { path: "k.txt" }, { id: "c2" }),
        );
      },
      fauxAssistantMessage("done"),
    ],
  });
  writeFileSync(join(cwd, "plain.txt"), "no secret\n");
  writeFileSync(join(cwd, "k.txt"), j("value ", K, "\n"));
  await session.prompt("work");
  assert.equal(await findSecret(K, read), null);
  const results = entries().filter(
    (entry) => entry.message?.role === TOOL_RESULT_ROLE,
  );
  assert.deepEqual(
    results.map(
      (entry) => (entry.message!.content as { text: string }[])[0]!.text,
    ),
    ["no secret\n", TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential)],
  );
  assert.ok(!inputEntries(entries()).includes(K));
});

test("L1 U10: the guard gives one rotate warning with the count and changes no message", async () => {
  const state = freshState();
  const fire = handlersOf(secretGuard(sourceOf([K]).read, state));
  const line = j("key ", K);
  const message = {
    role: ASSISTANT_ROLE,
    content: [
      { type: "text", text: line },
      { type: "thinking", thinking: line, thinkingSignature: K },
      {
        type: "toolCall",
        id: "c1",
        name: "bash",
        arguments: { command: line },
      },
    ],
    api: "anthropic-messages",
    stopReason: "toolUse",
    timestamp: 1,
  };
  const before = JSON.stringify(message);
  assert.equal(await fire("message_end", { message }), undefined);
  assert.equal(JSON.stringify(message), before);
  assert.deepEqual(state.warnings, [
    { rule: SensitiveRule.LlmCredential, count: ROTATE_FINDINGS },
  ]);
  const quiet = [
    {
      role: ASSISTANT_ROLE,
      content: [{ type: "text", text: "no secret" }],
      stopReason: "stop",
      timestamp: 1,
    },
    {
      role: ASSISTANT_ROLE,
      content: [],
      stopReason: "error",
      errorMessage: j("401 bad key ", K),
      timestamp: 1,
    },
    {
      role: TOOL_RESULT_ROLE,
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: line }],
      details: {},
      isError: false,
      timestamp: 1,
    },
  ];
  for (const other of quiet) await fire("message_end", { message: other });
  assert.equal(state.warnings.length, ONE_WARNING);
});

test("regression: the guard drops the diagnostics of a provider error with a finding", async () => {
  const state = freshState();
  const fire = handlersOf(secretGuard(sourceOf([K]).read, state));
  const bare = (errorMessage: string) => ({
    role: ASSISTANT_ROLE,
    content: [],
    stopReason: "error",
    errorMessage,
    timestamp: 1,
  });
  const error = (errorMessage: string, message: string) => ({
    ...bare(errorMessage),
    diagnostics: [
      {
        type: "provider_transport_failure",
        timestamp: 1,
        error: { name: "Error", message },
      },
    ],
  });
  assert.deepEqual(
    await fire("message_end", {
      message: error(
        j("429 rate limit reached for key ", K),
        j("request with key ", K),
      ),
    }),
    {
      message: bare(FAILURE_REASON_BLOCKED(SensitiveRule.LlmCredential)),
    },
  );
  assert.equal(state.failure?.kind, ProviderFailure.RateLimited);
  assert.equal(state.failure?.class, FailureClass.Retryable);

  state.failure = null;
  for (const message of [
    j("request with key ", K),
    j("request with key ", AWS_KEY_ID),
  ])
    assert.deepEqual(
      await fire("message_end", { message: error("503 unavailable", message) }),
      { message: bare("503 unavailable") },
    );
  assert.equal(state.failure, null);
  assert.equal(
    await fire("message_end", {
      message: error("503 unavailable", "connection reset"),
    }),
    undefined,
  );
  for (const errorMessage of [{ text: K }, [K], { text: "503" }])
    assert.deepEqual(
      await fire("message_end", {
        message: { ...error("", "connection reset"), errorMessage },
      }),
      { message: bare(FAILURE_REASON_BLOCKED(SCAN_FAILED)) },
    );
  assert.equal(state.failure, null);
});

test("regression: the guard drops the nested calls and the structured content of a blocked tool result", async () => {
  const fire = handlersOf(secretGuard(sourceOf([K]).read, freshState()));
  const usage = { input: 1, output: 1 };
  const result = {
    role: TOOL_RESULT_ROLE,
    toolCallId: "c1",
    toolName: LOOKUP_TOOL,
    content: [{ type: "text", text: j("value ", K) }],
    details: { path: "a.txt" },
    structuredContent: { value: j("value ", K) },
    nestedCalls: {
      calls: [
        { id: "c1/1", name: "read", arguments: { path: K }, status: "ok" },
      ],
      complete: true,
    },
    usage,
    isError: false,
    timestamp: 1,
    durationMs: 2,
  };
  assert.deepEqual(await fire("message_end", { message: result }), {
    message: {
      role: TOOL_RESULT_ROLE,
      toolCallId: "c1",
      toolName: LOOKUP_TOOL,
      content: [
        {
          type: "text",
          text: TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential),
        },
      ],
      details: {},
      usage,
      isError: true,
      timestamp: 1,
      durationMs: 2,
    },
  });
  const blocked = await fire("message_end", {
    message: { ...result, usage: { ...usage, note: K } },
  });
  assert.equal(JSON.stringify(blocked).includes(K), false);
  assert.equal("usage" in (blocked as { message: object }).message, false);
});

test("L1 U19: the guard fails closed when the message_end scan throws", async () => {
  const context = {
    get model(): never {
      throw new Error("model unavailable");
    },
  };
  const state = freshState();
  const fire = handlersOf(secretGuard(sourceOf([K]).read, state), context);
  const result = {
    role: TOOL_RESULT_ROLE,
    toolCallId: "c1",
    toolName: LOOKUP_TOOL,
    content: [{ type: "text", text: "ok" }],
    details: { path: "a.txt" },
    structuredContent: { value: "ok" },
    nestedCalls: { calls: [], complete: true },
    isError: false,
    timestamp: 1,
  };
  assert.deepEqual(await fire("message_end", { message: result }), {
    message: {
      role: TOOL_RESULT_ROLE,
      toolCallId: "c1",
      toolName: LOOKUP_TOOL,
      content: [{ type: "text", text: TOOL_RESULT_BLOCKED(SCAN_FAILED) }],
      details: {},
      isError: true,
      timestamp: 1,
    },
  });
  const bare = {
    role: ASSISTANT_ROLE,
    content: [],
    stopReason: "error",
    timestamp: 1,
  };
  const diagnostics = [
    {
      type: "provider_transport_failure",
      timestamp: 1,
      error: { name: "Error", message: "connection reset" },
    },
  ];
  assert.deepEqual(
    await fire("message_end", {
      message: { ...bare, errorMessage: "503 unavailable", diagnostics },
    }),
    {
      message: { ...bare, errorMessage: FAILURE_REASON_BLOCKED(SCAN_FAILED) },
    },
  );
  assert.deepEqual(
    await fire("message_end", { message: { ...bare, diagnostics } }),
    { message: bare },
  );
  assert.equal(
    await fire("message_end", {
      message: {
        ...bare,
        stopReason: "stop",
        content: [{ type: "text", text: "done" }],
      },
    }),
    undefined,
  );
  assert.equal(state.failure, null);
});

test("L1 U19: the guard blocks a tool result with K only in its structured content", async (t) => {
  const { read } = sourceOf([K]);
  const { session, scripted, entries } = await guardedSession(t, {
    secrets: read,
    customTools: [
      lookupTool(() => ({
        content: [{ type: "text", text: "ok" }],
        details: {},
        structuredContent: { value: j("value ", K) },
      })),
    ],
    script: [
      fauxAssistantMessage(
        fauxToolCall(LOOKUP_TOOL, { key: "a" }, { id: "c1" }),
      ),
      fauxAssistantMessage("done"),
    ],
  });
  const ends: Message[] = [];
  session.subscribe((event) => {
    if (event.type === TOOL_END) ends.push(event as unknown as Message);
  });
  await session.prompt("work");
  assert.equal(ends.length, ONE_TOOL_END);
  const result = ends[0]!.result as Message;
  assert.equal(STRUCTURED_CONTENT in result, false);
  assert.deepEqual(resultTexts(entries()), [
    TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential),
  ]);
  assert.ok(!JSON.stringify(ends).includes(K));
  assert.ok(!JSON.stringify(entries()).includes(K));
  assert.ok(!JSON.stringify(scripted.calls).includes(K));
});
