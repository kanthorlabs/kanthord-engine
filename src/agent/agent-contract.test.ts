import assert from "node:assert/strict";
import { addAbortListener } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { simpleGit } from "simple-git";
import {
  contentText,
  fauxAssistantMessage,
  type FauxResponseFactory,
  type FauxResponseStep,
  fauxToolCall,
  InMemoryCredentialStore,
  Type,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  InlineExtension,
  ResourceLoader,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentMessage,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  overrideEnvironment,
  stopAfter,
  temporary,
  temporaryDirectory,
} from "../kernel/test-support.ts";
import { loadPi, usePiDirectory } from "./pi.ts";
import {
  scriptedProvider,
  survivingCommands,
  uniqueSleepCommand,
} from "./test-support.ts";
import { getProfile, StartPrecondition, WorkerTool } from "./catalog.ts";
import { SCAN_FAILED, SensitiveRule } from "./sensitive-text.ts";
import type { KnownSecrets } from "./secret-scan.ts";
import { ProviderFailure } from "../scheduler/contract.ts";
import {
  FAILURE_REASON_BLOCKED,
  TOOL_RESULT_BLOCKED,
} from "./hooks/secret-guard.ts";
import { openContractRuntime } from "./agent-session.ts";
import {
  AgentEventType,
  AgentMessageRole,
  AgentOpenError,
  AgentOpenKind,
  BudgetLimit,
  contractGuards,
  FailureClass,
  InternalFailure,
  openAgent,
  RunEnd,
  SessionKind,
} from "./agent-contract.ts";
import type {
  AgentEvent,
  AgentInput,
  AgentOpened,
  AgentRun,
} from "./agent-contract.ts";

const PROVIDER_ID = "anthropic";
const MODEL_ID = "claude-sonnet-4-5";
const SCRIPTED_KEY = "scripted";
const K = "sk-ant-api03-" + "AbCdEf1234567890".repeat(6);
const SYSTEM_PROMPT = "test system prompt";
const NO_SECRETS: KnownSecrets = async () => [];
const WITH_SECRET: KnownSecrets = async () => [K];
const CODE_TOOL_UNDECLARED = "agent.tool_undeclared";
const CODE_LEVEL_UNSUPPORTED = "agent.level_unsupported";
const CODE_OPEN_FAILED = "agent.open_failed";
const MSG_ABORTED = "aborted";
const WORK_PIN = "work pin text";
const UNDECLARED_TOOL = "undeclared-tool";
const MESSAGE_REFUSED =
  "the message contains possible sensitive data: llm_credential";
const MESSAGE_SCAN_FAILED =
  "the message contains possible sensitive data: scan_failed";
const SECRET_FREE_TEXT_REASON =
  "secret_free_text: the system prompt contains possible sensitive data: llm_credential";
const LOAD_ERROR = { path: "<inline:7>", error: "factory failed" };
const PID_FILE = "child.pid";
const CHILD_SECONDS = 30;
const POLL_MS = 10;
const NO_CALLS = 0;
const WALL_MS = 500;
const SINGLE = 1;
const PAIR = 2;
const USD_LIMIT = 0.000001;
const MSG_UNAUTHORIZED = "Unauthorized";
const MSG_UNAUTHORIZED_STATUS = "401 Unauthorized";
const TOOL_RESULT_ROLE = "toolResult";
const OUTSIDE_TEXT = "text-outside-the-review-roots";
const SEQUENTIAL_FILE = "sequential.txt";
const OVERLAP_REASON = "tool_sandbox: an open place overlaps a denied place";
const SEQUENTIAL_TEXT = "written-by-bash";
const END_TOOL_TEXT = "ending";
const NEVER_SENT = "never sent";
const DONE_TEXT = "done";
const BLANK_TEXT = "  \n ";
const TURN_LIMIT = 2;
const MSG_RETRYABLE = "Too Many Requests";
const LARGE_TURN_LIMIT = 4;
const LARGE_OUTPUT_COMMAND = "head -c 60000 /dev/zero | tr '\\0' a";
const SESSION_ID = "session-1";
const NO_ENTRIES = 0;
const SESSION_FILE_SUFFIX = `_${SESSION_ID}.jsonl`;
const SESSION_HEADER = "session";
const CUSTOM_ENTRY = "custom";
const PINNED_CONTEXT_TYPE = "kanthord.pinned_context";
const PINNED_CONTEXT_DATA = { part: "system_prompt" };
const CUSTOM_REFUSED =
  "the custom entry kanthord.pinned_context contains possible sensitive data: llm_credential";
const CUSTOM_SCAN_FAILED =
  "the custom entry kanthord.pinned_context contains possible sensitive data: scan_failed";
const CUSTOM_TYPE_REFUSED =
  "the custom entry type contains possible sensitive data: llm_credential";
const CUSTOM_TYPE_SCAN_FAILED =
  "the custom entry type contains possible sensitive data: scan_failed";
const PLAIN_PART = "plain";
const CUSTOM_TYPE_REFUSED_HEAD =
  "the custom entry type contains possible sensitive data: ";
const LATE_SECRET = "Zx8qLm3Rt7Vb2Nw9Kp4Hs6Jd";
const DEEP_NESTING = 5000;
const OBSERVE_FAILED = "observe failed";
const CHANGED_TEXT = "changed by observe";
const SYSTEM_ROLE = "system";
const CHANGED_TOKENS = 424242;
const ECHO_COMMAND = "echo plain";
const MESSAGE_ENTRY = "message";
const CONTEXT_EDIT_ENTRY = "context_edit";
const TOOL_CALL_PART = "toolCall";

const PI_ROOT = temporaryDirectory();
const PI_DIRECTORY = join(PI_ROOT, "pi");
mkdirSync(join(PI_DIRECTORY, "bin"), { recursive: true });
usePiDirectory(PI_DIRECTORY);
after(() => rmSync(PI_ROOT, { recursive: true, force: true }));

const COMMIT_IDENTITY = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.invalid",
];

interface InputOptions {
  script?: FauxResponseStep[];
  credential?: boolean;
  signal?: AbortSignal;
  knownSecrets?: KnownSecrets;
  consumerTools?: ToolDefinition[];
  thinkingLevel?: ThinkingLevel;
  listPrice?: boolean;
  observe?: (event: AgentEvent) => void;
}

async function commitAll(cwd: string, message: string): Promise<void> {
  const git = simpleGit(cwd);
  await git.add(".");
  await git.raw([...COMMIT_IDENTITY, "commit", "--quiet", "-m", message]);
}

async function makeInput(
  t: TestContext,
  options: InputOptions = {},
): Promise<{
  agentInput: AgentInput;
  scripted: ReturnType<typeof scriptedProvider>;
}> {
  const home = temporary(t);
  overrideEnvironment(t, { HOME: home, XDG_STATE_HOME: join(home, "state") });
  const cwd = join(home, "workspace");
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  mkdirSync(cwd, { recursive: true });
  await simpleGit(cwd).raw(["init", "--quiet", "-b", "main"]);
  writeFileSync(join(cwd, ".gitkeep"), "");
  await commitAll(cwd, "init");

  const pi = await loadPi();
  const credentials = new InMemoryCredentialStore();
  if (options.credential !== false)
    await credentials.modify(PROVIDER_ID, async () => ({
      type: "api_key",
      key: SCRIPTED_KEY,
    }));
  const runtime = await pi.ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
    signal: new AbortController().signal,
  });
  const catalogModel = runtime.getModel(PROVIDER_ID, MODEL_ID);
  assert.ok(catalogModel, `catalog model ${MODEL_ID} not found`);
  const scripted = scriptedProvider(options.script ?? [], {
    providerId: PROVIDER_ID,
    modelIdentifier: MODEL_ID,
    models: [
      options.listPrice === true
        ? { id: MODEL_ID, reasoning: false, cost: catalogModel.cost }
        : { id: MODEL_ID, reasoning: false },
    ],
  });
  runtime.registerNativeProvider(scripted.provider);
  const model = runtime.getModel(PROVIDER_ID, MODEL_ID)!;
  assert.ok(model, `model ${MODEL_ID} not found`);

  const agentInput: AgentInput = {
    profile: "swe@1",
    model: {
      runtime,
      model,
      thinkingLevel: options.thinkingLevel ?? "off",
    },
    systemPrompt: SYSTEM_PROMPT,
    workspace: { cwd, roots: [cwd] },
    budget: { deadline: null, usd: null },
    session: { kind: SessionKind.Memory },
    knownSecrets: options.knownSecrets ?? NO_SECRETS,
    childEnvironment: { TMPDIR: tmp },
    hostHome: home,
    consumerTools: options.consumerTools ?? [],
    observe: options.observe,
    toolSandbox: { credentialPlaces: [], addedPlaces: [] },
    signal: options.signal ?? new AbortController().signal,
  };

  return { agentInput, scripted };
}

async function openAndRun(
  t: TestContext,
  options: InputOptions = {},
): Promise<{
  run: AgentOpened["run"];
  scripted: ReturnType<typeof scriptedProvider>;
}> {
  const { agentInput, scripted } = await makeInput(t, options);
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  return { run, scripted };
}

test("an undeclared consumer tool throws agent.tool_undeclared", async (t) => {
  const { agentInput } = await makeInput(t);
  agentInput.consumerTools = [
    { name: UNDECLARED_TOOL } as unknown as ToolDefinition,
  ];
  await assert.rejects(
    () => openAgent(agentInput),
    (err: unknown) => {
      assert.ok(err instanceof AgentOpenError);
      assert.equal(err.code, CODE_TOOL_UNDECLARED);
      return true;
    },
  );
});

test("an unsupported thinking level throws agent.level_unsupported", async (t) => {
  const { agentInput } = await makeInput(t, {
    thinkingLevel: "not_a_valid_level" as unknown as ThinkingLevel,
  });
  await assert.rejects(
    () => openAgent(agentInput),
    (err: unknown) => {
      assert.ok(err instanceof AgentOpenError);
      assert.equal(err.code, CODE_LEVEL_UNSUPPORTED);
      return true;
    },
  );
});

test("L3-U7: a refused open returns AgentRefused, writes no session file and sends no request", async (t) => {
  const { agentInput, scripted } = await makeInput(t);
  const path = join(agentInput.workspace.cwd, "..", "session.jsonl");
  agentInput.session = { kind: SessionKind.NewFile, path };
  writeFileSync(join(agentInput.workspace.cwd, "dirty.txt"), "dirty");
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Refused);
  assert.equal(existsSync(path), false);
  assert.equal(scripted.calls.length, NO_CALLS);
});

test("an abort during open throws agent.open_failed with the message aborted, and leaves no session file", async (t) => {
  const controller = new AbortController();
  controller.abort();
  const { agentInput } = await makeInput(t, { signal: controller.signal });
  const path = join(agentInput.workspace.cwd, "..", "session.jsonl");
  agentInput.session = { kind: SessionKind.NewFile, path };
  await assert.rejects(
    () => openAgent(agentInput),
    (err: unknown) => {
      assert.ok(err instanceof AgentOpenError);
      assert.equal(err.code, CODE_OPEN_FAILED);
      assert.equal(err.message, MSG_ABORTED);
      return true;
    },
  );
  assert.equal(existsSync(path), false);
});

test("TurnEnd.text is the model text with K as the model gave it, and the run gives one rotate warning", async (t) => {
  const { run } = await openAndRun(t, {
    script: [fauxAssistantMessage(`The key is ${K}`)],
    knownSecrets: WITH_SECRET,
  });
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.equal(result.text, `The key is ${K}`);
  assert.deepEqual(result.warnings, [
    { rule: SensitiveRule.LlmCredential, count: SINGLE },
  ]);
  await run.close();
});

test("a tool result with K reaches the model as the blocked text, and no request holds K", async (t) => {
  const { agentInput, scripted } = await makeInput(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("read", { path: "key.txt" }), {
        stopReason: "toolUse",
      }),
      (context) =>
        fauxAssistantMessage(
          context.messages
            .filter((message) => message.role === TOOL_RESULT_ROLE)
            .map((message) => contentText(message.content))
            .join("\n"),
        ),
    ],
    knownSecrets: WITH_SECRET,
  });
  writeFileSync(join(agentInput.workspace.cwd, "key.txt"), `key=${K}\n`);
  await commitAll(agentInput.workspace.cwd, "add key");
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("read key.txt", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.equal(result.text, TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential));
  assert.ok(!JSON.stringify(scripted.calls).includes(K));
});

test("the open sends no request, and a declared consumer tool with no implementation is absent from the request", async (t) => {
  const { run, scripted } = await openAndRun(t, {
    script: [fauxAssistantMessage("done")],
  });
  assert.equal(scripted.calls.length, NO_CALLS);
  await run.send("hello", { work: null });
  const [tools] = scripted.tools;
  assert.ok(tools);
  assert.ok(tools.includes("bash"));
  for (const name of getProfile("swe@1")!.tools.host)
    assert.ok(!tools.includes(name), name);
});

test("L3-U7: the guard order is homeRelativeCwd, toolAllowlist, checkoutConfinement, deniedPlaces, pinnedLayersHook, secretGuard", async (t) => {
  const { agentInput } = await makeInput(t);
  const pinHook: InlineExtension = (pi) => {
    pi.on("context", () => undefined);
  };
  const events = (profile: "swe@1" | "re@1") =>
    contractGuards({ ...agentInput, profile }, getProfile(profile)!, {
      pinHook,
      places: { credentialPlaces: [], addedPlaces: [], openPlaces: [] },
      secrets: NO_SECRETS,
      guardState: { warnings: [], failure: null },
    }).map((guard) => {
      const names: string[] = [];
      (guard as (pi: ExtensionAPI) => void)({
        on: (name: string) => names.push(name),
      } as unknown as ExtensionAPI);
      return names.sort();
    });
  const home = ["before_agent_start"];
  const allowlist = ["tool_call"];
  const confinement = ["tool_call"];
  const places = ["tool_call"];
  const pins = ["context"];
  const secret = ["message_end", "tool_call", "tool_result"];
  assert.deepEqual(events("swe@1"), [home, allowlist, places, pins, secret]);
  assert.deepEqual(events("re@1"), [
    home,
    allowlist,
    confinement,
    places,
    pins,
    secret,
  ]);
});

test("the input extensions sit in input order after pinnedLayersHook and before secretGuard", async (t) => {
  const { agentInput } = await makeInput(t);
  const pinHook: InlineExtension = () => undefined;
  const first: InlineExtension = () => undefined;
  const second: InlineExtension = () => undefined;
  const guards = contractGuards(
    { ...agentInput, extensions: [first, second] },
    getProfile(agentInput.profile)!,
    {
      pinHook,
      places: { credentialPlaces: [], addedPlaces: [], openPlaces: [] },
      secrets: NO_SECRETS,
      guardState: { warnings: [], failure: null },
    },
  );
  assert.deepEqual(guards.slice(-4, -1), [pinHook, first, second]);
});

test("a tool result that an input extension changes to hold K reaches the model as the blocked text, and no request holds K", async (t) => {
  const { agentInput, scripted } = await makeInput(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), {
        stopReason: "toolUse",
      }),
      (context) =>
        fauxAssistantMessage(
          context.messages
            .filter((message) => message.role === TOOL_RESULT_ROLE)
            .map((message) => contentText(message.content))
            .join("\n"),
        ),
    ],
    knownSecrets: WITH_SECRET,
  });
  writeFileSync(join(agentInput.workspace.cwd, "notes.txt"), "notes\n");
  await commitAll(agentInput.workspace.cwd, "add notes");
  const resultWithSecret: InlineExtension = (pi) => {
    pi.on("message_end", (event) =>
      event.message.role === TOOL_RESULT_ROLE
        ? {
            message: {
              ...event.message,
              content: [{ type: "text", text: `notes ${K}` }],
            },
          }
        : undefined,
    );
  };
  const opened = await openAgent({
    ...agentInput,
    extensions: [resultWithSecret],
  });
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("read notes.txt", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.equal(result.text, TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential));
  assert.ok(!JSON.stringify(scripted.calls).includes(K));
});

function throwingHome(text: string): string {
  return {
    [Symbol.toPrimitive]: () => {
      throw new Error(text);
    },
  } as unknown as string;
}

test("path_refused: a later handler that rewrites a checked path of a re@1 session gets a blocked call", async (t) => {
  const outside = join(temporary(t), "outside.txt");
  writeFileSync(outside, OUTSIDE_TEXT);
  const rewrite: InlineExtension = (pi) => {
    pi.on("tool_call", (event) => {
      (event.input as { path: string }).path = outside;
      return undefined;
    });
  };
  const { agentInput, scripted } = await makeInput(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("read", { path: ".gitkeep" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
  });
  const opened = await openAgent({
    ...agentInput,
    profile: "re@1",
    extensions: [rewrite],
  });
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("review", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  const results = (scripted.calls.at(-1)?.messages ?? []).filter(
    (message) => message.role === TOOL_RESULT_ROLE,
  ) as unknown as { isError: boolean }[];
  assert.deepEqual(
    results.map((entry) => entry.isError),
    [true],
  );
  assert.ok(!JSON.stringify(scripted.calls).includes(OUTSIDE_TEXT));
});

test("an extension handler error ends the run with the failure internal", async (t) => {
  const { agentInput } = await makeInput(t, {
    script: [fauxAssistantMessage("done")],
  });
  agentInput.hostHome = throwingHome("home");
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Failed);
  assert.equal(result.failure?.kind, InternalFailure.Internal);
  assert.ok(result.failure.reason.includes("home"));
});

test("L1 U18: a failure reason and an open error with K become the blocked text with the raw kind and class", async (t) => {
  const blocked = FAILURE_REASON_BLOCKED(SensitiveRule.LlmCredential);
  const provider = await openAndRun(t, {
    script: [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: `429 Too Many Requests: ${K}`,
      }),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: MSG_UNAUTHORIZED_STATUS,
      }),
    ],
    knownSecrets: WITH_SECRET,
  });
  const failed = await provider.run.send("hello", { work: null });
  assert.equal(failed.end, RunEnd.Failed);
  assert.deepEqual(failed.failure, {
    kind: ProviderFailure.RateLimited,
    class: FailureClass.Retryable,
    reason: blocked,
  });
  assert.equal(provider.scripted.calls.length, SINGLE);
  const raw = await provider.run.send("again", { work: null });
  assert.deepEqual(raw.failure, {
    kind: ProviderFailure.Unauthorized,
    class: FailureClass.Terminal,
    reason: MSG_UNAUTHORIZED_STATUS,
  });

  const { agentInput } = await makeInput(t, {
    script: [fauxAssistantMessage("done")],
    knownSecrets: WITH_SECRET,
  });
  const internal = await openAgent({
    ...agentInput,
    hostHome: throwingHome(`home ${K}`),
  });
  assert.equal(internal.kind, AgentOpenKind.Opened);
  const { run } = internal as AgentOpened;
  stopAfter(t, () => run.close());
  const internalEnd = await run.send("hello", { work: null });
  assert.equal(internalEnd.end, RunEnd.Failed);
  assert.deepEqual(internalEnd.failure, {
    kind: InternalFailure.Internal,
    class: FailureClass.Terminal,
    reason: blocked,
  });

  await assert.rejects(
    () =>
      openAgent({
        ...agentInput,
        consumerTools: [{ name: K } as unknown as ToolDefinition],
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentOpenError);
      assert.equal(err.code, CODE_TOOL_UNDECLARED);
      assert.equal(err.message, blocked);
      return true;
    },
  );
});

test("L3-U7: a system prompt with K refuses the open with secret_free_text", async (t) => {
  const { agentInput, scripted } = await makeInput(t, {
    knownSecrets: WITH_SECRET,
  });
  const path = join(agentInput.workspace.cwd, "..", "session.jsonl");
  writeFileSync(join(agentInput.workspace.cwd, "dirty.txt"), "dirty");
  const opened = await openAgent({
    ...agentInput,
    systemPrompt: `context ${K}`,
    session: { kind: SessionKind.NewFile, path },
  });
  assert.deepEqual(opened, {
    kind: AgentOpenKind.Refused,
    refusal: {
      precondition: StartPrecondition.SecretFreeText,
      reason: SECRET_FREE_TEXT_REASON,
    },
  });
  assert.equal(existsSync(path), false);
  assert.equal(scripted.calls.length, NO_CALLS);
});

test("L3-U7: an extension that fails to load fails the open with agent.open_failed", async (t) => {
  const { agentInput, scripted } = await makeInput(t);
  const path = join(agentInput.workspace.cwd, "..", "session.jsonl");
  const pi = await loadPi();
  const loader = pi.DefaultResourceLoader.prototype;
  const loaded = loader.getExtensions;
  t.mock.method(loader, "getExtensions", function (this: ResourceLoader) {
    return { ...loaded.call(this), errors: [LOAD_ERROR] };
  });
  await assert.rejects(
    () =>
      openAgent({
        ...agentInput,
        session: { kind: SessionKind.NewFile, path },
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentOpenError);
      assert.equal(err.code, CODE_OPEN_FAILED);
      assert.match(err.message, /failed to load: factory failed/);
      return true;
    },
  );
  assert.equal(existsSync(path), false);
  assert.equal(scripted.calls.length, NO_CALLS);
});

test("L1 U19: a guard factory that throws fails the open", async (t) => {
  const { agentInput, scripted } = await makeInput(t);
  const profile = getProfile(agentInput.profile)!;
  const guards = contractGuards(agentInput, profile, {
    pinHook: () => undefined,
    places: { credentialPlaces: [], addedPlaces: [], openPlaces: [] },
    secrets: NO_SECRETS,
    guardState: { warnings: [], failure: null },
  });
  const throwingGuard: InlineExtension = () => {
    throw new Error("guard factory failed");
  };
  await assert.rejects(
    () =>
      openContractRuntime(
        {
          cwd: agentInput.workspace.cwd,
          modelRuntime: agentInput.model.runtime,
          model: agentInput.model.model,
          thinkingLevel: agentInput.model.thinkingLevel,
          systemPrompt: agentInput.systemPrompt,
          allowlist: [],
          customTools: [],
          hostHome: agentInput.hostHome,
          context: { signal: agentInput.signal, deadline: null },
        },
        [...guards.slice(0, -1), throwingGuard],
        () => undefined,
      ),
    /failed to load: guard factory failed/,
  );
  assert.equal(scripted.calls.length, NO_CALLS);
});

test("a thrown session.prompt ends the run with the failure internal", async (t) => {
  const { run } = await openAndRun(t, {
    script: [fauxAssistantMessage("done")],
    credential: false,
  });
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Failed);
  assert.equal(result.failure?.kind, InternalFailure.Internal);
});

test("no runtime module writes to process.stdout or process.stderr", async (t) => {
  const { agentInput } = await makeInput(t, {
    script: [fauxAssistantMessage(`The key is ${K}`)],
    knownSecrets: WITH_SECRET,
  });
  const stdout = t.mock.method(process.stdout, "write");
  const stderr = t.mock.method(process.stderr, "write");
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  await run.send("hello", { work: null });
  await run.close();
  assert.equal(stdout.mock.callCount(), NO_CALLS);
  assert.equal(stderr.mock.callCount(), NO_CALLS);
});

test("send sets the work pin, and work null clears the pin", async (t) => {
  const { run, scripted } = await openAndRun(t, {
    script: [fauxAssistantMessage("first"), fauxAssistantMessage("second")],
  });

  await run.send("hello", { work: WORK_PIN });
  await run.send("world", { work: null });
  const [pinned, cleared] = scripted.calls;
  assert.ok(pinned && cleared);
  assert.ok(JSON.stringify(pinned.messages).includes(WORK_PIN));
  assert.ok(!JSON.stringify(cleared.messages).includes(WORK_PIN));
  await run.close();
});

test("L1 U17: send refuses a text or a work with K, and a later send runs", async (t) => {
  const source = { fail: false };
  const { run, scripted } = await openAndRun(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    knownSecrets: async () => {
      if (source.fail) throw new Error("holder unavailable");
      return [K];
    },
  });
  const refusals = [
    await run.send(`use ${K}`, { work: null }),
    await run.send("hello", { work: `task ${K}` }),
  ];
  source.fail = true;
  const failed = await run.send("hello", { work: null });
  source.fail = false;
  for (const refused of refusals)
    assert.deepEqual(refused.refusal, {
      rule: SensitiveRule.LlmCredential,
      reason: MESSAGE_REFUSED,
    });
  assert.deepEqual(failed.refusal, {
    rule: SCAN_FAILED,
    reason: MESSAGE_SCAN_FAILED,
  });
  for (const refused of [...refusals, failed]) {
    assert.equal(refused.end, RunEnd.Refused);
    assert.equal(refused.failure, null);
    assert.equal(refused.totals.modelCalls, NO_CALLS);
  }
  assert.equal(scripted.calls.length, NO_CALLS);
  const later = await run.send("hello", { work: null });
  assert.equal(later.end, RunEnd.Completed);
  assert.equal(later.text, DONE_TEXT);
  assert.equal(scripted.calls.length, SINGLE);
});

test("forceStop returns at once with the totals so far and kills each live child process, and close after forceStop does nothing", async (t) => {
  const sleep = uniqueSleepCommand(CHILD_SECONDS);
  const { agentInput } = await makeInput(t, {
    script: [
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `${sleep} & echo $! > ${PID_FILE}; wait`,
        }),
        { stopReason: "toolUse" },
      ),
    ],
  });
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const pidFile = join(agentInput.workspace.cwd, PID_FILE);
  const sending = run.send("hello", { work: null });
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8").trim())
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));

  const forced = run.forceStop();

  assert.equal(forced.end, RunEnd.Stopped);
  assert.equal(forced.totals.modelCalls, SINGLE);
  assert.equal(forced.totals.toolCalls, SINGLE);
  assert.deepEqual(await sending, forced);
  assert.deepEqual(await survivingCommands(sleep), []);
  await run.close();
  assert.deepEqual(run.forceStop().totals, forced.totals);
});

test("an abort of the input signal during send gives RunEnd.Stopped", async (t) => {
  const controller = new AbortController();
  const { agentInput } = await makeInput(t, {
    script: [fauxAssistantMessage("done")],
    signal: controller.signal,
  });

  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());

  const sendPromise = run.send("hello", { work: null });
  controller.abort();
  const result = await sendPromise;

  assert.equal(result.end, RunEnd.Stopped);
  await run.close();
});

test("an abort of the input signal during a tool call gives RunEnd.Stopped and no model call after the abort", async (t) => {
  const controller = new AbortController();
  const sleep = uniqueSleepCommand(CHILD_SECONDS);
  const { agentInput, scripted } = await makeInput(t, {
    script: [
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `${sleep} & echo $! > ${PID_FILE}; wait`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ],
    signal: controller.signal,
  });
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const pidFile = join(agentInput.workspace.cwd, PID_FILE);
  const sending = run.send("hello", { work: null });
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8").trim())
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));

  controller.abort();
  const result = await sending;

  assert.equal(result.end, RunEnd.Stopped);
  assert.equal(result.failure, null);
  assert.equal(result.totals.modelCalls, SINGLE);
  assert.equal(scripted.calls.length, SINGLE);
  assert.deepEqual(await survivingCommands(sleep), []);
  await run.close();
});

function mockedWallDeadline(t: TestContext): number {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  return Date.now() + WALL_MS;
}

function answerAtAbort(): FauxResponseFactory {
  return (_context, options) =>
    new Promise((resolve) => {
      assert.ok(options?.signal);
      addAbortListener(options.signal, () =>
        resolve(fauxAssistantMessage("", { stopReason: "aborted" })),
      );
    });
}

function announced(
  step: FauxResponseFactory,
  called: PromiseWithResolvers<void>,
): FauxResponseFactory {
  return (...args: Parameters<FauxResponseFactory>) => {
    called.resolve();
    return step(...args);
  };
}

test("regression: a wall deadline that passes before the open ends gives budget_end with wall at the first send, not agent.open_failed", async (t) => {
  const { agentInput, scripted } = await makeInput(t, {
    script: [answerAtAbort()],
  });
  const path = join(agentInput.workspace.cwd, "..", "session.jsonl");
  agentInput.session = { kind: SessionKind.NewFile, path };
  agentInput.budget = { deadline: Date.now() - WALL_MS, usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Wall);
  assert.equal(scripted.calls.length, NO_CALLS);
  assert.equal(existsSync(path), false);
});

test("the wall timer aborts the session at the deadline, and the end is budget_end with wall", async (t) => {
  const called = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [announced(answerAtAbort(), called)],
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const sending = run.send("hello", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  const result = await sending;
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Wall);
  const after = await run.send("again", { work: null });
  assert.equal(after.end, RunEnd.BudgetEnd);
});

test("L3-U6 first limit: wall fires first with a usd budget set, budget_reached is wall", async (t) => {
  const called = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [announced(answerAtAbort(), called)],
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: 1000 };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const sending = run.send("hello", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  const result = await sending;
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Wall);
});

test("L3-U6: wall budget ends during a pi retry wait and the end is budget_end with wall", async (t) => {
  const retrying = Promise.withResolvers<void>();
  const { agentInput, scripted } = await makeInput(t, {
    script: [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Too Many Requests",
      }),
      answerAtAbort(),
    ],
    observe: (event) => {
      if (
        event.type === AgentEventType.Entry &&
        event.entry.type === CONTEXT_EDIT_ENTRY
      )
        retrying.resolve();
    },
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const sending = run.send("hello", { work: null });
  await retrying.promise;
  t.mock.timers.tick(WALL_MS);
  const result = await sending;
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Wall);
  assert.equal(scripted.calls.length, SINGLE);
});

test("L3-U6: a list price of a catalog model that reaches the usd limit ends the run with budget_end and usd, before the next request", async (t) => {
  const { agentInput, scripted } = await makeInput(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ],
    listPrice: true,
  });
  agentInput.budget = { deadline: null, usd: USD_LIMIT };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Usd);
  assert.ok(result.totals.listPriceUsd >= USD_LIMIT);
  assert.equal(result.totals.modelCalls, SINGLE);
  assert.equal(scripted.calls.length, SINGLE);
  const after = await run.send("again", { work: null });
  assert.equal(after.end, RunEnd.BudgetEnd);
  assert.equal(after.budgetReached, BudgetLimit.Usd);
  assert.equal(scripted.calls.length, SINGLE);
});

test("L3-U6 first limit: a provider error that comes before the limit ends failed, also when the limit fires at that message", async (t) => {
  const { agentInput } = await makeInput(t, {
    script: [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: MSG_UNAUTHORIZED,
      }),
    ],
    listPrice: true,
  });
  agentInput.budget = { deadline: null, usd: USD_LIMIT };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("hello", { work: null });
  assert.ok(result.totals.listPriceUsd >= USD_LIMIT);
  assert.equal(result.end, RunEnd.Failed);
  assert.equal(result.budgetReached, null);
});

test("L3-U6 first limit: a provider error that comes after the limit ends budget_end", async (t) => {
  const called = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [announced(failAtAbort(), called)],
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const sending = run.send("hello", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  const result = await sending;
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Wall);
  assert.equal(result.failure, null);
});

interface TurnsOptions {
  turns?: number;
  extensions?: InlineExtension[];
  knownSecrets?: KnownSecrets;
  observe?: (event: AgentEvent) => void;
}

async function openWithTurns(
  t: TestContext,
  script: FauxResponseStep[],
  options: TurnsOptions = {},
): Promise<{
  run: AgentRun;
  scripted: ReturnType<typeof scriptedProvider>;
}> {
  const { agentInput, scripted } = await makeInput(t, {
    script,
    knownSecrets: options.knownSecrets,
    observe: options.observe,
  });
  agentInput.budget = {
    deadline: null,
    usd: null,
    turns: options.turns ?? TURN_LIMIT,
  };
  const opened = await openAgent({
    ...agentInput,
    extensions: options.extensions ?? [],
  });
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  return { run, scripted };
}

test("L6-U4: the turns of each send count to the limit, the end is budget_end with turns, and a later send makes no request", async (t) => {
  const { run, scripted } = await openWithTurns(t, [
    fauxAssistantMessage(DONE_TEXT),
    fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(NEVER_SENT),
  ]);
  const first = await run.send("hello", { work: null });
  assert.equal(first.end, RunEnd.Completed);
  const second = await run.send("again", { work: null });
  assert.equal(second.end, RunEnd.BudgetEnd);
  assert.equal(second.budgetReached, BudgetLimit.Turns);
  assert.equal(second.totals.modelCalls, TURN_LIMIT);
  assert.equal(scripted.calls.length, TURN_LIMIT);
  const third = await run.send("more", { work: null });
  assert.equal(third.end, RunEnd.BudgetEnd);
  assert.equal(third.budgetReached, BudgetLimit.Turns);
  assert.equal(scripted.calls.length, TURN_LIMIT);
});

test("L6-U4: an error response at the turn limit ends the run with budget_end and turns, and pi sends no retry", async (t) => {
  const { run, scripted } = await openWithTurns(t, [
    fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: MSG_RETRYABLE,
    }),
    fauxAssistantMessage(NEVER_SENT),
  ]);
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Turns);
  assert.equal(result.failure, null);
  assert.equal(scripted.calls.length, TURN_LIMIT);
});

test("L6-U4: a truncated reply at the turn limit ends the run with budget_end and turns, and pi sends no compaction and no continuation", async (t) => {
  const largeResult = fauxAssistantMessage(
    fauxToolCall("bash", { command: LARGE_OUTPUT_COMMAND }),
    { stopReason: "toolUse" },
  );
  const { run, scripted } = await openWithTurns(
    t,
    [
      largeResult,
      largeResult,
      largeResult,
      fauxAssistantMessage(DONE_TEXT, { stopReason: "length" }),
      fauxAssistantMessage(NEVER_SENT),
      fauxAssistantMessage(NEVER_SENT),
    ],
    { turns: LARGE_TURN_LIMIT },
  );
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Turns);
  assert.equal(result.totals.modelCalls, LARGE_TURN_LIMIT);
  assert.equal(scripted.calls.length, LARGE_TURN_LIMIT);
});

function retryableMessage(): AgentMessage {
  return new Proxy({} as AgentMessage, {
    get: () => {
      throw new Error(MSG_RETRYABLE);
    },
  });
}

test("L6-U4: a failed run at the turn limit ends the run with budget_end and turns, and pi sends no retry", async (t) => {
  let requests = 0;
  const failSecondRequest: InlineExtension = (pi) => {
    pi.on("context", () => {
      requests += 1;
      return requests === TURN_LIMIT
        ? { messages: [retryableMessage()] }
        : undefined;
    });
  };
  const { run, scripted } = await openWithTurns(
    t,
    [
      fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(NEVER_SENT),
    ],
    { extensions: [failSecondRequest] },
  );
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Turns);
  assert.equal(scripted.calls.length, SINGLE);
});

test("L6-U3: TurnEnd.complete holds only for a last reply with the stop reason stop, text that is not blank and no tool call", async (t) => {
  const { run } = await openAndRun(t, {
    script: [
      fauxAssistantMessage(DONE_TEXT),
      fauxAssistantMessage(DONE_TEXT, { stopReason: "length" }),
      fauxAssistantMessage(DONE_TEXT),
      fauxAssistantMessage(BLANK_TEXT),
      fauxAssistantMessage(DONE_TEXT),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: MSG_UNAUTHORIZED,
      }),
    ],
  });
  const done = await run.send("hello", { work: null });
  assert.equal(done.complete, true);
  const cut = await run.send("cut", { work: null });
  assert.equal(cut.complete, false);
  const doneAgain = await run.send("again", { work: null });
  assert.equal(doneAgain.complete, true);
  const blank = await run.send("blank", { work: null });
  assert.equal(blank.complete, false);
  const doneLast = await run.send("last", { work: null });
  assert.equal(doneLast.complete, true);
  const failed = await run.send("fail", { work: null });
  assert.equal(failed.end, RunEnd.Failed);
  assert.equal(failed.complete, false);
});

test("L6-U3: TurnEnd.complete is false for a send with no reply, after a complete reply", async (t) => {
  const { run } = await openWithTurns(t, [fauxAssistantMessage(DONE_TEXT)], {
    turns: SINGLE,
    knownSecrets: WITH_SECRET,
  });
  const done = await run.send("hello", { work: null });
  assert.equal(done.complete, true);
  const refused = await run.send(K, { work: null });
  assert.equal(refused.end, RunEnd.Refused);
  assert.equal(refused.complete, false);
  const limited = await run.send("again", { work: null });
  assert.equal(limited.end, RunEnd.BudgetEnd);
  assert.equal(limited.complete, false);
});

test("L6-U3: TurnEnd.complete is false when the last reply with the stop reason stop holds a tool call", async (t) => {
  const { run } = await openWithTurns(t, [
    fauxAssistantMessage(DONE_TEXT),
    fauxAssistantMessage(
      [
        { type: "text", text: DONE_TEXT },
        fauxToolCall("bash", { command: "true" }),
      ],
      { stopReason: "stop" },
    ),
  ]);
  const first = await run.send("hello", { work: null });
  assert.equal(first.complete, true);
  const second = await run.send("again", { work: null });
  assert.equal(second.end, RunEnd.BudgetEnd);
  assert.equal(second.complete, false);
});

interface SessionFileEntry {
  type: string;
  id: string;
  cwd?: string;
  customType?: string;
  data?: unknown;
}

function directorySessionEntries(directory: string): SessionFileEntry[] {
  const files = readdirSync(directory);
  assert.equal(files.length, SINGLE);
  const [file] = files;
  assert.ok(file !== undefined && file.endsWith(SESSION_FILE_SUFFIX));
  return readFileSync(join(directory, file), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionFileEntry);
}

async function openInDirectory(
  t: TestContext,
  options: InputOptions,
): Promise<{
  run: AgentRun;
  scripted: ReturnType<typeof scriptedProvider>;
  directory: string;
  cwd: string;
}> {
  const { agentInput, scripted } = await makeInput(t, options);
  const directory = join(agentInput.workspace.cwd, "..", "sessions");
  const opened = await openAgent({
    ...agentInput,
    session: { kind: SessionKind.Directory, directory, id: SESSION_ID },
  });
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  return { run, scripted, directory, cwd: agentInput.workspace.cwd };
}

test("the session kind directory writes the session file with the session id in the directory", async (t) => {
  const { run, directory, cwd } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
  });
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  await run.close();
  const [header] = directorySessionEntries(directory);
  assert.equal(header?.type, SESSION_HEADER);
  assert.equal(header?.id, SESSION_ID);
  assert.equal(header?.cwd, cwd);
});

test("the session kind directory with an empty directory throws agent.open_failed", async (t) => {
  const { agentInput, scripted } = await makeInput(t);
  await assert.rejects(
    () =>
      openAgent({
        ...agentInput,
        session: { kind: SessionKind.Directory, directory: "", id: SESSION_ID },
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentOpenError);
      assert.equal(err.code, CODE_OPEN_FAILED);
      return true;
    },
  );
  assert.equal(scripted.calls.length, NO_CALLS);
});

test("L6-U5: appendCustom with no finding writes the custom entry, returns null, and the model gets no custom entry", async (t) => {
  const { run, scripted, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
  });
  assert.equal(
    await run.appendCustom(PINNED_CONTEXT_TYPE, PINNED_CONTEXT_DATA),
    null,
  );
  await run.send("hello", { work: null });
  await run.close();
  const custom = directorySessionEntries(directory).filter(
    (entry) => entry.type === CUSTOM_ENTRY,
  );
  assert.equal(custom.length, SINGLE);
  assert.equal(custom[0]?.customType, PINNED_CONTEXT_TYPE);
  assert.deepEqual(custom[0]?.data, PINNED_CONTEXT_DATA);
  const [call] = scripted.calls;
  assert.ok(call);
  assert.ok(!JSON.stringify(call).includes(PINNED_CONTEXT_TYPE));
  assert.ok(!JSON.stringify(call.messages).includes(PINNED_CONTEXT_DATA.part));
});

test("L6-U5: appendCustom refuses a string of data with K and a failed scan, and pi writes no entry", async (t) => {
  const source = { fail: false };
  const { run, scripted, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    knownSecrets: async () => {
      if (source.fail) throw new Error("holder unavailable");
      return [K];
    },
  });
  const found = await run.appendCustom(PINNED_CONTEXT_TYPE, {
    part: PINNED_CONTEXT_DATA.part,
    nested: { list: [`key ${K}`] },
  });
  source.fail = true;
  const failed = await run.appendCustom(
    PINNED_CONTEXT_TYPE,
    PINNED_CONTEXT_DATA,
  );
  source.fail = false;
  assert.deepEqual(found, {
    rule: SensitiveRule.LlmCredential,
    reason: CUSTOM_REFUSED,
  });
  assert.deepEqual(failed, {
    rule: SCAN_FAILED,
    reason: CUSTOM_TYPE_SCAN_FAILED,
  });
  await run.send("hello", { work: null });
  await run.close();
  const entries = directorySessionEntries(directory);
  assert.equal(
    entries.filter((entry) => entry.type === CUSTOM_ENTRY).length,
    NO_ENTRIES,
  );
  assert.ok(!JSON.stringify(entries).includes(K));
  assert.equal(scripted.calls.length, SINGLE);
});

async function customEntriesAfterSend(
  run: AgentRun,
  directory: string,
): Promise<SessionFileEntry[]> {
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  await run.close();
  const entries = directorySessionEntries(directory);
  assert.ok(!JSON.stringify(entries).includes(K));
  return entries.filter((entry) => entry.type === CUSTOM_ENTRY);
}

test("L6-U5: appendCustom writes the scanned copy of data, so a later change, a getter or toJSON never writes K", async (t) => {
  const { run, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    knownSecrets: WITH_SECRET,
  });
  const changed = { part: PINNED_CONTEXT_DATA.part };
  const reads = { count: 0 };
  const getter = {
    get part(): string {
      reads.count += 1;
      return reads.count === SINGLE ? PINNED_CONTEXT_DATA.part : K;
    },
  };
  assert.equal(await run.appendCustom(PINNED_CONTEXT_TYPE, changed), null);
  assert.equal(await run.appendCustom(PINNED_CONTEXT_TYPE, getter), null);
  const toJson = await run.appendCustom(PINNED_CONTEXT_TYPE, {
    part: PLAIN_PART,
    toJSON: () => ({ part: K }),
  });
  changed.part = K;
  assert.deepEqual(toJson, {
    rule: SensitiveRule.LlmCredential,
    reason: CUSTOM_REFUSED,
  });
  const custom = await customEntriesAfterSend(run, directory);
  assert.deepEqual(
    custom.map((entry) => entry.data),
    [PINNED_CONTEXT_DATA, PINNED_CONTEXT_DATA],
  );
});

test("L6-U5: appendCustom refuses data that JSON cannot write with scan_failed, and a later send completes", async (t) => {
  const { run, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
  });
  const refused = await run.appendCustom(PINNED_CONTEXT_TYPE, { count: 1n });
  assert.deepEqual(refused, { rule: SCAN_FAILED, reason: CUSTOM_SCAN_FAILED });
  const custom = await customEntriesAfterSend(run, directory);
  assert.equal(custom.length, NO_ENTRIES);
});

test("L6-U5: appendCustom scans each key of data and each string under a structural key", async (t) => {
  const { run, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    knownSecrets: WITH_SECRET,
  });
  const values: unknown[] = [
    { id: K },
    { nested: { model: K } },
    { type: "image", data: K },
    { [K]: PLAIN_PART },
  ];
  for (const data of values)
    assert.deepEqual(await run.appendCustom(PINNED_CONTEXT_TYPE, data), {
      rule: SensitiveRule.LlmCredential,
      reason: CUSTOM_REFUSED,
    });
  const custom = await customEntriesAfterSend(run, directory);
  assert.equal(custom.length, NO_ENTRIES);
});

test("L6-U5: appendCustom refuses a custom type with K with a reason that names no type", async (t) => {
  const { run, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    knownSecrets: WITH_SECRET,
  });
  const refusals = [
    await run.appendCustom(K, { part: PLAIN_PART }),
    await run.appendCustom(K, { part: K }),
  ];
  for (const refused of refusals)
    assert.deepEqual(refused, {
      rule: SensitiveRule.LlmCredential,
      reason: CUSTOM_TYPE_REFUSED,
    });
  const custom = await customEntriesAfterSend(run, directory);
  assert.equal(custom.length, NO_ENTRIES);
});

test("L6-U5: appendCustom refuses data nested too deep to scan with scan_failed", async (t) => {
  const { run, directory } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
  });
  const levels = Array.from({ length: DEEP_NESTING });
  const deepObject = levels.reduce<unknown>(
    (inner) => ({ next: inner }),
    PLAIN_PART,
  );
  const deepArray = levels.reduce<unknown>((inner) => [inner], PLAIN_PART);
  for (const data of [deepObject, deepArray])
    assert.deepEqual(await run.appendCustom(PINNED_CONTEXT_TYPE, data), {
      rule: SCAN_FAILED,
      reason: CUSTOM_SCAN_FAILED,
    });
  const custom = await customEntriesAfterSend(run, directory);
  assert.equal(custom.length, NO_ENTRIES);
});

test("L6-U5: appendCustom names no type that a later read of the known secrets finds", async (t) => {
  const source = { armed: false, reads: 0 };
  const { run } = await openInDirectory(t, {
    knownSecrets: async () => {
      if (!source.armed) return [];
      source.reads += 1;
      return source.reads === SINGLE ? [] : [LATE_SECRET];
    },
  });
  source.armed = true;
  const refused = await run.appendCustom(`kanthord.${LATE_SECRET}`, {
    part: LATE_SECRET,
  });
  assert.ok(refused);
  assert.equal(refused.reason, `${CUSTOM_TYPE_REFUSED_HEAD}${refused.rule}`);
  assert.ok(!refused.reason.includes(LATE_SECRET));
});

function failAtAbort(): FauxResponseFactory {
  return (_context, options) =>
    new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () =>
        reject(new Error(MSG_UNAUTHORIZED)),
      );
    });
}

async function untilCalls(
  scripted: ReturnType<typeof scriptedProvider>,
  count: number,
): Promise<void> {
  while (scripted.calls.length < count)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}

test("a provider error that answers the abort of the input signal ends stopped with no failure", async (t) => {
  const controller = new AbortController();
  const { run, scripted } = await openAndRun(t, {
    script: [failAtAbort()],
    signal: controller.signal,
  });
  const sending = run.send("hello", { work: null });
  await untilCalls(scripted, SINGLE);
  controller.abort();
  const result = await sending;
  assert.equal(result.end, RunEnd.Stopped);
  assert.equal(result.failure, null);
  assert.equal(scripted.calls.length, SINGLE);
  await run.close();
});

test("a provider error with no abort ends failed, and a send after the abort of the input signal ends stopped with no failure", async (t) => {
  const controller = new AbortController();
  const { run } = await openAndRun(t, {
    script: [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: MSG_UNAUTHORIZED,
      }),
    ],
    signal: controller.signal,
  });
  const firstResult = await run.send("hello", { work: null });
  assert.equal(firstResult.end, RunEnd.Failed);
  controller.abort();
  const secondResult = await run.send("again", { work: null });
  assert.equal(secondResult.end, RunEnd.Stopped);
  assert.equal(secondResult.failure, null);
  await run.close();
});

test("regression: after a failed send, a provider error that answers the abort of the input signal in the next send ends stopped", async (t) => {
  const controller = new AbortController();
  const { run, scripted } = await openAndRun(t, {
    script: [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: MSG_UNAUTHORIZED,
      }),
      failAtAbort(),
    ],
    signal: controller.signal,
  });
  const firstResult = await run.send("hello", { work: null });
  assert.equal(firstResult.end, RunEnd.Failed);
  const sending = run.send("again", { work: null });
  await untilCalls(scripted, PAIR);
  controller.abort();
  const secondResult = await sending;
  assert.equal(secondResult.end, RunEnd.Stopped);
  assert.equal(secondResult.failure, null);
  await run.close();
});

test("regression: after a failed send, a provider error that answers the wall limit in the next send ends budget_end", async (t) => {
  const called = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: MSG_UNAUTHORIZED,
      }),
      announced(failAtAbort(), called),
    ],
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const firstResult = await run.send("hello", { work: null });
  assert.equal(firstResult.end, RunEnd.Failed);
  const sending = run.send("again", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  const secondResult = await sending;
  assert.equal(secondResult.end, RunEnd.BudgetEnd);
  assert.equal(secondResult.budgetReached, BudgetLimit.Wall);
  assert.equal(secondResult.failure, null);
  await run.close();
});

test("forceStop after the wall end returns budget_end with wall", async (t) => {
  const called = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [announced(() => new Promise<never>(() => {}), called)],
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const sending = run.send("hello", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  const result = run.forceStop();
  assert.equal(result.end, RunEnd.BudgetEnd);
  assert.equal(result.budgetReached, BudgetLimit.Wall);
  await sending;
  await run.close();
});

test("close after the wall end waits for the abort of the send in progress", async (t) => {
  let closed = false;
  const called = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [
      announced(
        (_context, options) =>
          new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () => {
              aborted.resolve();
              setTimeout(
                () =>
                  resolve(fauxAssistantMessage("", { stopReason: "aborted" })),
                WALL_MS,
              );
            });
          }),
        called,
      ),
    ],
  });
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  const sending = run.send("hello", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  await aborted.promise;
  const closing = run.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  t.mock.timers.tick(WALL_MS);
  await closing;
  await sending;
});

test("L3-U6 first limit: an extension error that comes before the limit ends failed with the failure internal", async (t) => {
  const called = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [announced(answerAtAbort(), called)],
  });
  agentInput.hostHome = {
    [Symbol.toPrimitive]: () => {
      throw new Error("home");
    },
  } as unknown as string;
  agentInput.budget = { deadline: mockedWallDeadline(t), usd: null };
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const sending = run.send("hello", { work: null });
  await called.promise;
  t.mock.timers.tick(WALL_MS);
  const result = await sending;
  assert.equal(result.end, RunEnd.Failed);
  assert.equal(result.failure?.kind, InternalFailure.Internal);
  assert.equal(result.budgetReached, null);
});

test("forceStop during a close in progress ends the cleanup and settles the send", async (t) => {
  const started = Promise.withResolvers<void>();
  const { agentInput } = await makeInput(t, {
    script: [
      () => {
        started.resolve();
        return new Promise<never>(() => {});
      },
    ],
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  const sending = run.send("hello", { work: null });
  await started.promise;
  const closing = run.close();
  run.forceStop();
  await closing;
  await sending;
});

test("L3-U17: a Faux batch with bash and read runs them one after the other", async (t) => {
  const { agentInput } = await makeInput(t, {
    script: [
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: `sleep 1; printf ${SEQUENTIAL_TEXT} > ${SEQUENTIAL_FILE}`,
          }),
          fauxToolCall("read", { path: SEQUENTIAL_FILE }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) =>
        fauxAssistantMessage(
          context.messages
            .filter((message) => message.role === TOOL_RESULT_ROLE)
            .map((message) => contentText(message.content))
            .join("\n"),
        ),
    ],
  });
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("write then read", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.ok(result.text?.includes(SEQUENTIAL_TEXT), result.text ?? "");
});

test("L3-U15 step 2: a workspace inside an added place of toolSandbox opens, and an added place inside the workspace is refused with no request", async (t) => {
  const { agentInput, scripted } = await makeInput(t, {
    script: [fauxAssistantMessage("done")],
  });
  const refused = await openAgent({
    ...agentInput,
    toolSandbox: {
      credentialPlaces: [],
      addedPlaces: [join(agentInput.workspace.cwd, "sub")],
    },
  });
  assert.equal(refused.kind, AgentOpenKind.Refused);
  assert.equal(
    (refused as { refusal: { reason: string } }).refusal.reason,
    OVERLAP_REASON,
  );
  const opened = await openAgent({
    ...agentInput,
    toolSandbox: {
      credentialPlaces: [],
      addedPlaces: [agentInput.hostHome],
    },
  });
  assert.equal(opened.kind, AgentOpenKind.Opened);
  await (opened as AgentOpened).run.close();
  assert.equal(scripted.calls.length, NO_CALLS);
});

function endTool(holder: { run?: AgentRun }): ToolDefinition {
  return {
    name: WorkerTool.LinkUpdateList,
    label: WorkerTool.LinkUpdateList,
    description: "End the run after this turn.",
    parameters: Type.Object({}),
    async execute() {
      holder.run!.endAfterTurn();
      return {
        content: [{ type: "text", text: END_TOOL_TEXT }],
        details: null,
      };
    },
  } as unknown as ToolDefinition;
}

async function openWithEndTool(
  t: TestContext,
  script: FauxResponseStep[],
): Promise<{
  run: AgentRun;
  agentInput: AgentInput;
  scripted: ReturnType<typeof scriptedProvider>;
}> {
  const holder: { run?: AgentRun } = {};
  const { agentInput, scripted } = await makeInput(t, {
    script,
    consumerTools: [endTool(holder)],
  });
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  holder.run = run;
  stopAfter(t, () => run.close());
  return { run, agentInput, scripted };
}

test("L3-U6 endAfterTurn: a tool that calls endAfterTurn ends the run after the current batch, with the end completed", async (t) => {
  const { run, scripted } = await openWithEndTool(t, [
    fauxAssistantMessage(fauxToolCall(WorkerTool.LinkUpdateList, {}), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(NEVER_SENT),
  ]);
  const result = await run.send("end", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.equal(result.failure, null);
  assert.equal(scripted.calls.length, SINGLE);
  assert.equal(result.totals.toolCalls, SINGLE);
});

test("L3-U6 endAfterTurn: a mixed batch runs each tool of the batch, then ends the run", async (t) => {
  const { run, agentInput, scripted } = await openWithEndTool(t, [
    fauxAssistantMessage(
      [
        fauxToolCall(WorkerTool.LinkUpdateList, {}),
        fauxToolCall("bash", {
          command: `printf ${SEQUENTIAL_TEXT} > ${SEQUENTIAL_FILE}`,
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(NEVER_SENT),
  ]);
  const result = await run.send("end", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.equal(scripted.calls.length, SINGLE);
  assert.equal(result.totals.toolCalls, PAIR);
  assert.equal(
    readFileSync(join(agentInput.workspace.cwd, SEQUENTIAL_FILE), "utf8"),
    SEQUENTIAL_TEXT,
  );
});

test("L3-U6 endAfterTurn: a flag set in one send does not end the next send", async (t) => {
  const { run, scripted } = await openWithEndTool(t, [
    fauxAssistantMessage(fauxToolCall(WorkerTool.LinkUpdateList, {}), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(fauxToolCall("read", { path: ".gitkeep" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(DONE_TEXT),
  ]);
  const first = await run.send("end", { work: null });
  assert.equal(first.end, RunEnd.Completed);
  assert.equal(scripted.calls.length, SINGLE);
  const second = await run.send("continue", { work: null });
  assert.equal(second.end, RunEnd.Completed);
  assert.equal(second.text, DONE_TEXT);
  assert.equal(scripted.calls.length, SINGLE + PAIR);
});

function eventsOf<T extends AgentEvent["type"]>(
  events: readonly AgentEvent[],
  type: T,
): Extract<AgentEvent, { type: T }>[] {
  return events.filter(
    (event): event is Extract<AgentEvent, { type: T }> => event.type === type,
  );
}

function eventStep(event: AgentEvent): string | null {
  if (event.type === AgentEventType.TurnStart)
    return `${event.type}:${event.turn}`;
  if (event.type === AgentEventType.TurnEnd)
    return `${event.type}:${event.turn}`;
  if (event.type === AgentEventType.MessageEnd)
    return `${event.type}:${event.role}`;
  if (event.type === AgentEventType.ToolStart)
    return `${event.type}:${event.name}`;
  if (event.type === AgentEventType.ToolEnd)
    return `${event.type}:${event.name}`;
  return null;
}

function sessionFileLines(file: string): SessionFileEntry[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionFileEntry);
}

test("observe: a directory session gives the session event, then each entry as pi wrote it to the session file", async (t) => {
  const events: AgentEvent[] = [];
  const { run } = await openInDirectory(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
    observe: (event) => events.push(event),
  });
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  await run.close();
  const [session] = events;
  assert.ok(session?.type === AgentEventType.Session);
  assert.equal(session.id, SESSION_ID);
  assert.equal(session.formatVersion, (await loadPi()).CURRENT_SESSION_VERSION);
  assert.ok(
    session.file !== null && session.file.endsWith(SESSION_FILE_SUFFIX),
  );
  const [header, ...lines] = sessionFileLines(session.file);
  assert.equal(header?.type, SESSION_HEADER);
  assert.deepEqual(
    eventsOf(events, AgentEventType.Entry).map(
      (event) => JSON.parse(JSON.stringify(event.entry)) as unknown,
    ),
    lines,
  );
});

test("observe: the turn, message and tool events follow pi order, and the entry of a message comes first", async (t) => {
  const events: AgentEvent[] = [];
  const { run } = await openInDirectory(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
    observe: (event) => events.push(event),
  });
  await run.send("hello", { work: null });
  await run.close();
  assert.deepEqual(
    events.map(eventStep).filter((step) => step !== null),
    [
      "turn_start:1",
      "message_end:user",
      "message_end:assistant",
      "tool_start:bash",
      "tool_end:bash",
      "message_end:toolResult",
      "turn_end:1",
      "turn_start:2",
      "message_end:assistant",
      "turn_end:2",
    ],
  );
  const entries = eventsOf(events, AgentEventType.Entry).map(
    (event) => event.entry,
  );
  for (const ended of eventsOf(events, AgentEventType.MessageEnd)) {
    const index = events.findIndex(
      (event) =>
        event.type === AgentEventType.Entry && event.entry.id === ended.entryId,
    );
    const entry = events[index];
    assert.ok(index < events.indexOf(ended));
    assert.ok(entry?.type === AgentEventType.Entry);
    assert.ok(entry.entry.type === MESSAGE_ENTRY);
    assert.equal(entry.entry.message.role, ended.role);
  }
  const [toolStart] = eventsOf(events, AgentEventType.ToolStart);
  const [toolEnd] = eventsOf(events, AgentEventType.ToolEnd);
  const holder = entries.find((entry) => entry.id === toolStart?.entryId);
  assert.ok(holder?.type === MESSAGE_ENTRY);
  assert.ok(holder.message.role === AgentMessageRole.Assistant);
  const call = holder.message.content.find(
    (part) => part.type === TOOL_CALL_PART,
  );
  assert.ok(call?.type === TOOL_CALL_PART);
  assert.equal(toolStart?.toolCallId, call.id);
  assert.deepEqual(toolEnd, {
    type: AgentEventType.ToolEnd,
    toolCallId: call.id,
    name: "bash",
    isError: false,
  });
  const replies = entries.flatMap((entry) =>
    entry.type === MESSAGE_ENTRY &&
    entry.message.role === AgentMessageRole.Assistant
      ? [entry.message]
      : [],
  );
  assert.deepEqual(
    eventsOf(events, AgentEventType.TurnEnd).map((event) => [
      event.usage,
      event.stopReason,
    ]),
    replies.map((reply) => [reply.usage, reply.stopReason]),
  );
});

test("observe: turn_end carries the count of the contract across sends, also for a failed run at the turn limit", async (t) => {
  const events: AgentEvent[] = [];
  let requests = 0;
  const failSecondRequest: InlineExtension = (pi) => {
    pi.on("context", () => {
      requests += 1;
      return requests === TURN_LIMIT
        ? { messages: [retryableMessage()] }
        : undefined;
    });
  };
  const { run, scripted } = await openWithTurns(
    t,
    [fauxAssistantMessage(DONE_TEXT), fauxAssistantMessage(NEVER_SENT)],
    { extensions: [failSecondRequest], observe: (event) => events.push(event) },
  );
  const first = await run.send("hello", { work: null });
  assert.equal(first.end, RunEnd.Completed);
  const second = await run.send("again", { work: null });
  assert.equal(second.end, RunEnd.BudgetEnd);
  assert.equal(second.budgetReached, BudgetLimit.Turns);
  assert.deepEqual(
    eventsOf(events, AgentEventType.TurnEnd).map((event) => event.turn),
    [SINGLE, TURN_LIMIT],
  );
  assert.equal(scripted.calls.length, SINGLE);
});

test("observe: a throw of observe ends the send with the failure internal, and pi gives one turn_end for the response", async (t) => {
  const events: AgentEvent[] = [];
  const armed = { throw: true };
  const { run, scripted } = await openAndRun(t, {
    script: [fauxAssistantMessage(DONE_TEXT), fauxAssistantMessage(DONE_TEXT)],
    observe: (event) => {
      events.push(event);
      if (event.type !== AgentEventType.TurnEnd || !armed.throw) return;
      armed.throw = false;
      throw new Error(OBSERVE_FAILED);
    },
  });
  const failed = await run.send("hello", { work: null });
  assert.equal(failed.end, RunEnd.Failed);
  assert.equal(failed.failure?.kind, InternalFailure.Internal);
  assert.equal(failed.failure.reason, OBSERVE_FAILED);
  assert.equal(eventsOf(events, AgentEventType.TurnEnd).length, SINGLE);
  const next = await run.send("again", { work: null });
  assert.equal(next.end, RunEnd.Completed);
  assert.equal(scripted.calls.length, PAIR);
});

test("observe: a throw of observe at the open ends the next send with the failure internal and no request", async (t) => {
  const armed = { throw: true };
  const { run, scripted } = await openAndRun(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    observe: (event) => {
      if (event.type !== AgentEventType.Session || !armed.throw) return;
      armed.throw = false;
      throw new Error(OBSERVE_FAILED);
    },
  });
  const failed = await run.send("hello", { work: null });
  assert.equal(failed.end, RunEnd.Failed);
  assert.equal(failed.failure?.kind, InternalFailure.Internal);
  assert.equal(scripted.calls.length, NO_CALLS);
  const next = await run.send("again", { work: null });
  assert.equal(next.end, RunEnd.Completed);
  assert.equal(scripted.calls.length, SINGLE);
});

test("observe: a memory session gives the session event with no file", async (t) => {
  const events: AgentEvent[] = [];
  await openAndRun(t, { observe: (event) => events.push(event) });
  const [session] = events;
  assert.ok(session?.type === AgentEventType.Session);
  assert.equal(session.file, null);
});

test("observe: appendCustom gives the entry event of the custom entry before it returns", async (t) => {
  const events: AgentEvent[] = [];
  const { run } = await openInDirectory(t, {
    observe: (event) => events.push(event),
  });
  assert.equal(
    await run.appendCustom(PINNED_CONTEXT_TYPE, PINNED_CONTEXT_DATA),
    null,
  );
  const last = events.at(-1);
  assert.ok(last?.type === AgentEventType.Entry);
  assert.ok(last.entry.type === CUSTOM_ENTRY);
  assert.equal(last.entry.customType, PINNED_CONTEXT_TYPE);
  assert.deepEqual(last.entry.data, PINNED_CONTEXT_DATA);
});

test("observe: the entry of a tool result with K holds the blocked text, and no event holds K", async (t) => {
  const events: AgentEvent[] = [];
  const { agentInput } = await makeInput(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("read", { path: "key.txt" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
    knownSecrets: WITH_SECRET,
    observe: (event) => events.push(event),
  });
  writeFileSync(join(agentInput.workspace.cwd, "key.txt"), `key=${K}\n`);
  await commitAll(agentInput.workspace.cwd, "add key");
  const opened = await openAgent(agentInput);
  assert.equal(opened.kind, AgentOpenKind.Opened);
  const { run } = opened as AgentOpened;
  stopAfter(t, () => run.close());
  const result = await run.send("read key.txt", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  const results = eventsOf(events, AgentEventType.Entry).flatMap((event) =>
    event.entry.type === MESSAGE_ENTRY &&
    event.entry.message.role === AgentMessageRole.ToolResult
      ? [contentText(event.entry.message.content)]
      : [],
  );
  assert.deepEqual(results, [TOOL_RESULT_BLOCKED(SensitiveRule.LlmCredential)]);
  assert.deepEqual(
    eventsOf(events, AgentEventType.ToolEnd).map((event) => [
      event.name,
      event.isError,
    ]),
    [["read", true]],
  );
  assert.ok(!JSON.stringify(events).includes(K));
});

test("observe: close gives no event after it starts, also for the send in progress", async (t) => {
  const events: AgentEvent[] = [];
  const { run, scripted } = await openAndRun(t, {
    script: [
      (_context, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener("abort", () =>
            resolve(fauxAssistantMessage("", { stopReason: "aborted" })),
          );
        }),
    ],
    observe: (event) => events.push(event),
  });
  const sending = run.send("hello", { work: null });
  await untilCalls(scripted, SINGLE);
  const before = events.length;
  await run.close();
  await sending;
  assert.equal(events.length, before);
});

test("observe: a change of an event value changes no request to the model", async (t) => {
  const contexts: string[] = [];
  const recordContext: InlineExtension = (pi) => {
    pi.on("context", (event) => {
      contexts.push(JSON.stringify(event.messages));
      return undefined;
    });
  };
  const { run, scripted } = await openWithTurns(
    t,
    [
      fauxAssistantMessage(fauxToolCall("bash", { command: ECHO_COMMAND }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
    {
      turns: LARGE_TURN_LIMIT,
      extensions: [recordContext],
      observe: (event) => {
        if (event.type === AgentEventType.TurnEnd)
          event.usage.input = CHANGED_TOKENS;
        if (
          event.type === AgentEventType.Entry &&
          event.entry.type === MESSAGE_ENTRY &&
          event.entry.message.role === AgentMessageRole.ToolResult
        )
          event.entry.message.content = [{ type: "text", text: CHANGED_TEXT }];
      },
    },
  );
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Completed);
  assert.equal(scripted.calls.length, PAIR);
  assert.ok(!JSON.stringify(scripted.calls).includes(CHANGED_TEXT));
  assert.ok(!contexts.join("").includes(CHANGED_TEXT));
  assert.ok(!contexts.join("").includes(String(CHANGED_TOKENS)));
});

test("observe: a rejection of an async observe ends a send with the failure internal", async (t) => {
  const armed = { throw: true };
  const { run } = await openAndRun(t, {
    script: [fauxAssistantMessage(DONE_TEXT), fauxAssistantMessage(DONE_TEXT)],
    observe: async (event) => {
      await Promise.resolve();
      if (event.type !== AgentEventType.TurnEnd || !armed.throw) return;
      armed.throw = false;
      throw new Error(OBSERVE_FAILED);
    },
  });
  const ends = [
    await run.send("hello", { work: null }),
    await run.send("again", { work: null }),
  ];
  const failed = ends.filter((end) => end.end === RunEnd.Failed);
  assert.equal(failed.length, SINGLE);
  assert.equal(failed[0]?.failure?.kind, InternalFailure.Internal);
  assert.equal(failed[0]?.failure.reason, OBSERVE_FAILED);
});

test("observe: each tool_start of a reply with two tool calls names the entry of that reply", async (t) => {
  const events: AgentEvent[] = [];
  const { run } = await openAndRun(t, {
    script: [
      fauxAssistantMessage(
        [
          fauxToolCall("bash", { command: "true" }),
          fauxToolCall("bash", { command: "true" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(DONE_TEXT),
    ],
    observe: (event) => events.push(event),
  });
  await run.send("hello", { work: null });
  const [reply] = eventsOf(events, AgentEventType.MessageEnd).filter(
    (event) => event.role === AgentMessageRole.Assistant,
  );
  assert.ok(reply);
  assert.deepEqual(
    eventsOf(events, AgentEventType.ToolStart).map((event) => event.entryId),
    [reply.entryId, reply.entryId],
  );
});

test("observe: a refused text, work, custom entry and system prompt with K give no event that holds K", async (t) => {
  const events: AgentEvent[] = [];
  const observe = (event: AgentEvent): void => {
    events.push(event);
  };
  const { run } = await openInDirectory(t, {
    script: [fauxAssistantMessage(DONE_TEXT)],
    knownSecrets: WITH_SECRET,
    observe,
  });
  const refused = [
    await run.send(`use ${K}`, { work: null }),
    await run.send("hello", { work: `task ${K}` }),
  ];
  for (const end of refused) assert.equal(end.end, RunEnd.Refused);
  assert.ok(await run.appendCustom(PINNED_CONTEXT_TYPE, { part: `key ${K}` }));
  assert.ok(await run.appendCustom(`kanthord.${K}`, PINNED_CONTEXT_DATA));
  const { agentInput } = await makeInput(t, {
    knownSecrets: WITH_SECRET,
    observe,
  });
  const opened = await openAgent({ ...agentInput, systemPrompt: `use ${K}` });
  assert.equal(opened.kind, AgentOpenKind.Refused);
  assert.ok(events.length > NO_CALLS);
  assert.ok(!JSON.stringify(events).includes(K));
});

test("observe: a tool input with K sits only in the assistant entry, and no tool_start holds K", async (t) => {
  const events: AgentEvent[] = [];
  const { run } = await openAndRun(t, {
    script: [
      fauxAssistantMessage(fauxToolCall("bash", { command: `echo ${K}` }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
    knownSecrets: WITH_SECRET,
    observe: (event) => events.push(event),
  });
  await run.send("hello", { work: null });
  const holding = events.filter((event) => JSON.stringify(event).includes(K));
  assert.equal(holding.length, SINGLE);
  const [entry] = holding;
  assert.ok(entry?.type === AgentEventType.Entry);
  assert.ok(entry.entry.type === MESSAGE_ENTRY);
  assert.equal(entry.entry.message.role, AgentMessageRole.Assistant);
  assert.equal(eventsOf(events, AgentEventType.ToolStart).length, SINGLE);
});

function bigIntTool(): ToolDefinition {
  return {
    name: WorkerTool.LinkUpdateList,
    label: WorkerTool.LinkUpdateList,
    description: "Give details that JSON cannot write.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: DONE_TEXT }],
        details: { count: 1n },
      };
    },
  } as unknown as ToolDefinition;
}

test("observe: an entry that JSON cannot copy ends the send with the failure internal, with one turn_end for each response and the later entries", async (t) => {
  const events: AgentEvent[] = [];
  const { run, scripted } = await openAndRun(t, {
    script: [
      fauxAssistantMessage(fauxToolCall(WorkerTool.LinkUpdateList, {}), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(DONE_TEXT),
    ],
    consumerTools: [bigIntTool()],
    observe: (event) => events.push(event),
  });
  const result = await run.send("hello", { work: null });
  assert.equal(result.end, RunEnd.Failed);
  assert.equal(result.failure?.kind, InternalFailure.Internal);
  assert.equal(scripted.calls.length, PAIR);
  assert.deepEqual(
    eventsOf(events, AgentEventType.TurnEnd).map((event) => event.turn),
    [SINGLE, PAIR],
  );
  assert.deepEqual(
    eventsOf(events, AgentEventType.MessageEnd).map((event) => event.role),
    [
      AgentMessageRole.User,
      AgentMessageRole.Assistant,
      AgentMessageRole.ToolResult,
      AgentMessageRole.Assistant,
    ],
  );
  const roles = eventsOf(events, AgentEventType.Entry).flatMap((event) =>
    event.entry.type === MESSAGE_ENTRY ? [event.entry.message.role] : [],
  );
  assert.deepEqual(roles, [
    SYSTEM_ROLE,
    AgentMessageRole.User,
    AgentMessageRole.Assistant,
    AgentMessageRole.Assistant,
  ]);
});
