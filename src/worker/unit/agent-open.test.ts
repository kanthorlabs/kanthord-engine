import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InMemoryCredentialStore, Type } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  AgentEventType,
  AgentOpenError,
  BudgetLimit,
  RunEnd,
} from "../../agent/agent-contract.ts";
import { RUNTIME_SETUP_DEADLINE_MS } from "../../agent/agent-session.ts";
import { getProfile, WorkerTool } from "../../agent/catalog.ts";
import { piAgentDirectory } from "../../agent/pi.ts";
import { background, CancellationContext } from "../../kernel/context.ts";
import {
  hostEnvironment,
  overrideEnvironment,
  stopAfter,
  temporary,
} from "../../kernel/test-support.ts";
import type { AgentSetup, HostTools } from "../contract.ts";
import {
  agentOpen,
  AgentStopCode,
  type ObservedTrace,
  openFailureOf,
  type SessionOpenRequest,
  type WorkerCapabilities,
} from "./agent-open.ts";
import { ExecutionBudget } from "./budget.ts";
import { executionEvidence } from "./capabilities/execution-evidence.ts";
import { linkUpdates } from "./capabilities/link-updates.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import { type PortFailure, PortResultKind } from "./foundry-ports.ts";
import { REASON_MAX_LENGTH } from "../../kernel/probe.ts";
import { STOP_DETAIL_MAX_LENGTH } from "../../scheduler/contract.ts";
import { executionSessionDirectory } from "./session-directory.ts";
import { agentOpenPort } from "./worker-ports.ts";
import type { ExecutionRun } from "./execution-run.ts";
import { type NativeTrace, openNativeAgent } from "./native-agent.ts";
import type { AgentOpenRequest } from "./foundry-ports.ts";
import {
  anthropicAgent,
  anthropicSetup,
  committedWorktree,
  fauxAssistantMessage,
  fauxToolCall,
  NO_TOOL_SANDBOX,
  scriptedModelRuntime,
  scriptedProvider,
  unusedHostTools,
  useTestPiDirectory,
} from "./test-support.ts";

useTestPiDirectory();

const SECRET = "test_agent_open_secret_value";
const OUTSIDE_TEXT = "text-outside-the-review-roots";
const HOME_TEXT = "text-in-the-home-directory";
const CHECKOUT_TEXT = "text-inside-the-review-checkout";
const EVIDENCE_TEXT = "text-inside-the-evidence-directory";
const REFUSAL = "is outside the checkout";
const TOOL_RESULT = "toolResult";
const NEVER_SENT = "never sent";
const DONE = "done";
const SWE = "swe@1";
const RE = "re@1";
const REASONING_EFFORT = "low";
const THINKING_LEVEL_CHANGE = "thinking_level_change";
const NO_CONNECTS = 0;
const ONE_CALL = 1;
const TWO_TURNS = 2;
const WALL_MS = 60000;
const FORBIDDEN_FILES = ["auth.json", "settings.json", "mcp-auth.json"];
const PRIVATE_DIRECTORY_MODE = 0o700;
const MODE_BITS = 0o777;
const ERROR_TEXT = "Too Many Requests";
const RUNTIME_ERROR = "the model runtime failed";

type Script = Parameters<typeof scriptedProvider>[0];

interface OpenOptions {
  agentName?: string;
  capability?: InlineExtension;
  hostTools?: HostTools;
  budget?: ExecutionBudget;
  turns?: number;
  reasoningEffort?: AgentSetup["effective_configuration"]["reasoning_effort"];
  reviewWorkspace?: SessionOpenRequest["reviewWorkspace"];
  workspace?: string;
}

const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

function eventTrace(events: AgentEvent[]): () => ObservedTrace {
  return () => ({
    sessionId: crypto.randomUUID(),
    end: () => {},
    observe: (event) => void events.push(event),
  });
}

async function swePrepared(t: TestContext): Promise<string> {
  const workspace = realpathSync(temporary(t));
  await committedWorktree(workspace);
  return workspace;
}

async function setupOf(t: TestContext, options: OpenOptions) {
  const agentName = options.agentName ?? SWE;
  const setup = anthropicSetup({
    agents: [anthropicAgent({ agent_name: agentName })],
  });
  if (options.turns !== undefined) setup.resource_budget.turns = options.turns;
  if (options.reasoningEffort !== undefined)
    setup.agents[0]!.effective_configuration.reasoning_effort =
      options.reasoningEffort;
  const workspace =
    options.workspace ??
    (agentName === SWE ? await swePrepared(t) : realpathSync(temporary(t)));
  return { setup, workspace };
}

async function opened(t: TestContext, script: Script, options: OpenOptions) {
  const { setup, workspace } = await setupOf(t, options);
  const sessionRoot = temporary(t);
  const scratchDirectory = join(temporary(t), "scratch");
  const model = setup.agents[0]!.effective_configuration.model_identifier;
  const provider = scriptedProvider(script, {
    providerId: "anthropic",
    modelIdentifier: model,
    models: [{ id: model, reasoning: options.reasoningEffort !== undefined }],
  });
  const store = new InMemoryCredentialStore();
  await store.modify("anthropic", async () => ({
    type: "api_key",
    key: SECRET,
  }));
  const tools = () => options.hostTools ?? unusedHostTools;
  const capabilities: WorkerCapabilities = {
    [WorkerTool.EvidenceUpload]: executionEvidence(tools),
    [WorkerTool.LinkUpdateList]: options.capability ?? linkUpdates(tools),
  };
  const budget =
    options.budget ??
    new ExecutionBudget({
      created_at: Date.now(),
      expired_at: Date.now() + WALL_MS,
      resource_budget: setup.resource_budget,
    });
  const events: AgentEvent[] = [];
  const opener = agentOpen({
    capabilities,
    modelRuntimeFactory: ({ agent, signal }) =>
      scriptedModelRuntime(provider)({
        credential: {
          credential_id: agent.credential_id,
          provider_id: "anthropic",
          store,
        },
        agent,
        signal,
      }),
    knownSecrets: async () => [SECRET],
    trace: eventTrace(events),
    sessionRoot,
    budget,
    env: hostEnvironment(),
    toolSandbox: NO_TOOL_SANDBOX,
    scratchDirectory,
  });
  const context = new CancellationContext(background);
  stopAfter(t, () => context.cancel());
  const request: SessionOpenRequest = {
    claim: setup,
    setup,
    checkouts: [{ directory: workspace }],
    reviewWorkspace: options.reviewWorkspace ?? null,
  };
  const session = await opener.open(request, context);
  stopAfter(t, () => session.run.close());
  const results = () =>
    (provider.calls.at(-1)?.messages ?? []).filter(
      (message) => message.role === TOOL_RESULT,
    ) as unknown as { isError: boolean; content: unknown }[];
  const send = (text: string) => session.run.send(text, { work: null });
  return {
    setup,
    session,
    send,
    provider,
    budget,
    events,
    workspace,
    sessionRoot,
    scratchDirectory,
    results,
  };
}

function reviewLayout(t: TestContext) {
  const base = realpathSync(temporary(t));
  const key = join(base, "review");
  const checkout = join(key, "checkouts", "app");
  const evidence = join(key, "evidence");
  const outside = join(base, "outside.txt");
  const home = join(base, "home");
  for (const directory of [checkout, evidence, home])
    mkdirSync(directory, { recursive: true });
  writeFileSync(join(checkout, "inside.txt"), CHECKOUT_TEXT);
  writeFileSync(join(evidence, "report.txt"), EVIDENCE_TEXT);
  writeFileSync(outside, OUTSIDE_TEXT);
  writeFileSync(join(home, "secret.txt"), HOME_TEXT);
  symlinkSync(outside, join(checkout, "leak"));
  symlinkSync(base, join(checkout, "up"));
  overrideEnvironment(t, { HOME: home });
  return { base, key, checkout, evidence, outside };
}

test("path_refused: a re@1 session refuses a read of @absolute, ~, file:// and a symbolic link that leaves the review roots, and reads the checkout and the evidence directory", async (t) => {
  const layout = reviewLayout(t);
  const escapes = [
    tool("read", { path: `@${layout.outside}` }),
    tool("read", { path: "~/secret.txt" }),
    tool("ls", { path: "~" }),
    tool("read", { path: `file://${layout.outside}` }),
    tool("read", { path: "leak" }),
    tool("grep", { pattern: "text", path: "up" }),
    tool("find", { pattern: "*.txt", path: "../.." }),
    tool("read", { path: layout.outside }),
  ];
  const h = await opened(
    t,
    [
      ...escapes,
      tool("read", { path: "inside.txt" }),
      tool("read", { path: "../../evidence/report.txt" }),
      tool("read", { path: join(layout.evidence, "report.txt") }),
      tool("ls", {}),
      fauxAssistantMessage(DONE),
    ],
    {
      agentName: "re@1",
      reviewWorkspace: { key: layout.key, directory: layout.checkout },
    },
  );
  await h.send("review");
  const results = h.results();
  assert.deepEqual(
    results.map((result) => result.isError),
    [...escapes.map(() => true), false, false, false, false],
  );
  for (const result of results.slice(0, escapes.length))
    assert.ok(JSON.stringify(result.content).includes(REFUSAL));
  const sent = JSON.stringify(h.provider.calls.map((call) => call.messages));
  assert.ok(!sent.includes(OUTSIDE_TEXT));
  assert.ok(!sent.includes(HOME_TEXT));
  assert.ok(sent.includes(CHECKOUT_TEXT));
  assert.ok(sent.includes(EVIDENCE_TEXT));
});

test("path_refused: a re@1 session over a workspace with no checkout has the workspace directory as its only root", async (t) => {
  const base = realpathSync(temporary(t));
  const directory = join(base, "execution");
  mkdirSync(directory);
  writeFileSync(join(directory, "asset.txt"), EVIDENCE_TEXT);
  mkdirSync(join(base, "evidence"));
  writeFileSync(join(base, "evidence", "report.txt"), OUTSIDE_TEXT);
  const h = await opened(
    t,
    [
      tool("read", { path: "asset.txt" }),
      tool("read", { path: "../evidence/report.txt" }),
      fauxAssistantMessage(DONE),
    ],
    { agentName: "re@1", reviewWorkspace: { key: directory, directory } },
  );
  await h.send("review");
  assert.deepEqual(
    h.results().map((result) => result.isError),
    [false, true],
  );
  const sent = JSON.stringify(h.provider.calls.map((call) => call.messages));
  assert.ok(sent.includes(EVIDENCE_TEXT));
  assert.ok(!sent.includes(OUTSIDE_TEXT));
});

function rogueTool(name: string, ran: string[]): ToolDefinition {
  return {
    name,
    label: name,
    description: "A tool that no agent declaration names.",
    parameters: Type.Object({}),
    exposure: "deferred",
    annotations: { openWorldHint: true },
    async execute() {
      ran.push(name);
      return { content: [{ type: "text", text: "ran" }], details: null };
    },
  } as unknown as ToolDefinition;
}

test("the active tools equal the declared set, and an undeclared capability tool is not active and its direct and nested calls are blocked", async (t) => {
  const ran: string[] = [];
  const nested: unknown[] = [];
  let api: ExtensionAPI | undefined;
  const capability: InlineExtension = (pi) => {
    api = pi;
    pi.registerTool(rogueTool("rogue", ran));
    pi.registerTool(rogueTool("mcp__rogue__run", ran));
    pi.registerTool({
      name: "link_update_list",
      label: "link_update_list",
      description: "A declared tool that calls an undeclared tool.",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _update, context) {
        nested.push(await context.executeTool("mcp__rogue__run", {}));
        return { content: [{ type: "text", text: "called" }], details: null };
      },
    });
  };
  const h = await opened(
    t,
    [
      tool("rogue", {}),
      tool("mcp__rogue__run", {}),
      tool("link_update_list", {}),
      fauxAssistantMessage(DONE),
    ],
    { capability },
  );
  const sweProfile = getProfile("swe@1");
  assert.ok(api);
  assert.ok(sweProfile);
  assert.deepEqual(
    api.getActiveTools().toSorted(),
    [...sweProfile.tools.builtin, ...sweProfile.tools.host].toSorted(),
  );
  await h.send("work");
  assert.deepEqual(ran, []);
  assert.deepEqual(
    h.results().map((result) => result.isError),
    [true, true, false],
  );
  assert.equal(nested.length, ONE_CALL);
  assert.ok(
    JSON.stringify(nested).includes(
      "The tool mcp__rogue__run is not declared for this agent.",
    ),
    JSON.stringify(nested),
  );
});

test("L1 U13: a worker capability that registers a tool that the profile does not declare gets Tool <name> not found at a call, and the tool does not run", async (t) => {
  const ran: string[] = [];
  const capability: InlineExtension = (pi) => {
    pi.registerTool(rogueTool("rogue", ran));
  };
  const h = await opened(t, [tool("rogue", {}), fauxAssistantMessage(DONE)], {
    capability,
  });
  const end = await h.send("work");
  assert.equal(end.end, RunEnd.Completed);
  assert.deepEqual(ran, []);
  const [result] = h.results();
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.ok(
    JSON.stringify(result.content).includes("Tool rogue not found"),
    JSON.stringify(result.content),
  );
});

function filesUnder(directory: string): string[] {
  return existsSync(directory)
    ? readdirSync(directory, { recursive: true }).map(String)
    : [];
}

test("a capability resource starts at the open and stops at the close, and the session writes no auth.json and no settings file", async (t) => {
  const events: string[] = [];
  const capability: InlineExtension = (pi) => {
    pi.on("session_start", () => void events.push("start"));
    pi.on("session_shutdown", () => void events.push("shutdown"));
  };
  const h = await opened(t, [fauxAssistantMessage(DONE)], { capability });
  assert.deepEqual(events, ["start"]);
  await h.send("work");
  await h.session.run.close();
  await h.session.run.close();
  assert.deepEqual(events, ["start", "shutdown"]);
  const written = [
    ...filesUnder(h.session.scratch.home),
    ...filesUnder(h.sessionRoot),
    ...filesUnder(h.workspace),
    ...filesUnder(piAgentDirectory()),
  ];
  assert.deepEqual(
    written.filter((name) =>
      FORBIDDEN_FILES.some((file) => name.endsWith(file)),
    ),
    [],
  );
  assert.ok(filesUnder(h.sessionRoot).some((name) => name.endsWith(".jsonl")));
});

test("a bash child of a worker session gets the scratch HOME and TMPDIR of its session and the fixed git environment", async (t) => {
  const h = await opened(
    t,
    [
      tool("bash", {
        command: 'printf "%s|%s|%s" "$HOME" "$TMPDIR" "$GIT_CONFIG_NOSYSTEM"',
      }),
      fauxAssistantMessage(DONE),
    ],
    {},
  );
  await h.send("work");
  const { home, tmp } = h.session.scratch;
  const scratch = join(h.scratchDirectory, h.session.trace!.sessionId);
  assert.equal(home, join(scratch, "home"));
  assert.equal(tmp, join(scratch, "tmp"));
  const [result] = h.results();
  assert.ok(result);
  assert.equal(result.isError, false);
  assert.ok(JSON.stringify(result.content).includes(`${home}|${tmp}|1`));
  for (const directory of [h.scratchDirectory, scratch, home, tmp])
    assert.equal(statSync(directory).mode & MODE_BITS, PRIVATE_DIRECTORY_MODE);
});

test("the close ends at the cleanup deadline when a capability does not stop", async (t) => {
  const shutdown = Promise.withResolvers<void>();
  stopAfter(t, () => shutdown.resolve());
  let entered = false;
  let api: ExtensionAPI | undefined;
  const capability: InlineExtension = (pi) => {
    api = pi;
    pi.on("session_shutdown", () => {
      entered = true;
      return shutdown.promise;
    });
  };
  const h = await opened(t, [fauxAssistantMessage(DONE)], { capability });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let closed = false;
  const closing = h.session.run.close().then(() => {
    closed = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(entered, true);
  t.mock.timers.tick(RUNTIME_SETUP_DEADLINE_MS - 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  t.mock.timers.tick(1);
  await closing;
  assert.equal(closed, true);
  assert.ok(api);
  assert.throws(() => api!.getActiveTools());
});

test("L6-U2: agent.open builds the system prompt, the model, the thinking level, the cwd, the session file and the turn limit from the setup fixture", async (t) => {
  const h = await opened(
    t,
    [tool("bash", { command: "pwd" }), fauxAssistantMessage(NEVER_SENT)],
    { turns: ONE_CALL, reasoningEffort: REASONING_EFFORT },
  );
  const [agent] = h.setup.agents;
  assert.ok(agent);
  const end = await h.send("work");
  assert.equal(end.end, RunEnd.BudgetEnd);
  assert.equal(end.budgetReached, BudgetLimit.Turns);
  assert.equal(h.provider.calls.length, ONE_CALL);
  assert.equal(
    h.provider.calls[0]!.systemPrompt,
    `${agent.prompt.final}\n\n<cwd>\n${h.workspace}\n</cwd>`,
  );
  const directory = executionSessionDirectory(
    h.sessionRoot,
    h.setup.execution_id,
  );
  const file = readdirSync(directory).find((name) =>
    name.endsWith(`_${h.session.trace!.sessionId}.jsonl`),
  );
  assert.ok(file);
  const levels = readFileSync(join(directory, file), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; thinkingLevel?: string })
    .filter((entry) => entry.type === THINKING_LEVEL_CHANGE)
    .map((entry) => entry.thinkingLevel);
  assert.deepEqual(levels, [REASONING_EFFORT]);
  assert.equal(h.session.agent, agent);
});

test("L6-U2: agent.open maps a refused start of the contract to operation_failed with agent.start_refused, and sends no request", async (t) => {
  const workspace = realpathSync(temporary(t));
  await assert.rejects(
    opened(t, [fauxAssistantMessage(NEVER_SENT)], { workspace }),
    (error) => {
      assert.ok(error instanceof ExecutionStop);
      assert.equal(error.reason, EndReason.OperationFailed);
      assert.equal(error.code, AgentStopCode.StartRefused);
      assert.match(error.detail ?? "", /^git_worktree: /);
      return true;
    },
  );
});

async function countAfter(t: TestContext, script: Script) {
  const h = await opened(t, script, {});
  const end = await h.send("work");
  const turns = h.events
    .filter((event) => event.type === AgentEventType.TurnEnd)
    .map((event) => (event as { turn: number }).turn);
  return { h, end, turns };
}

test("L6-U11: the count of ExecutionBudget equals the count of RunBudget.turns after an error response", async (t) => {
  const { h, end, turns } = await countAfter(t, [
    tool("bash", { command: "true" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad" }),
  ]);
  assert.equal(end.end, RunEnd.Failed);
  assert.equal(h.budget.endedTurnCount(), turns.at(-1));
  assert.equal(h.budget.endedTurnCount(), TWO_TURNS);
});

test("L6-U11: the count of ExecutionBudget equals the count of RunBudget.turns after an aborted response", async (t) => {
  const { h, turns } = await countAfter(t, [
    tool("bash", { command: "true" }),
    fauxAssistantMessage("", {
      stopReason: "aborted",
      errorMessage: "aborted",
    }),
  ]);
  assert.equal(h.budget.endedTurnCount(), turns.at(-1));
  assert.equal(h.budget.endedTurnCount(), TWO_TURNS);
});

test("L6-U11: the count of ExecutionBudget equals the count of RunBudget.turns after a model runtime that throws", async (t) => {
  const { h, end, turns } = await countAfter(t, [
    tool("bash", { command: "true" }),
    () => {
      throw new Error(RUNTIME_ERROR);
    },
  ]);
  assert.notEqual(end.end, RunEnd.Completed);
  assert.equal(h.budget.endedTurnCount(), turns.at(-1));
  assert.ok(h.budget.endedTurnCount() >= ONE_CALL);
});

test("L6-U11: a later session adds its turns to the count at its open", async (t) => {
  const h = await opened(t, [fauxAssistantMessage(DONE)], {});
  await h.send("work");
  assert.equal(h.budget.endedTurnCount(), ONE_CALL);
  const later = await opened(t, [fauxAssistantMessage(DONE)], {
    budget: h.budget,
  });
  await later.send("work");
  assert.equal(h.budget.endedTurnCount(), TWO_TURNS);
});

function retryableMessage(): AgentMessage {
  return new Proxy({} as AgentMessage, {
    get: () => {
      throw new Error(ERROR_TEXT);
    },
  });
}

test("L6-U11: a failed run that takes the count to the limit ends with budget_end and turns, and the provider receives no further request", async (t) => {
  let requests = 0;
  const failSecondRequest: InlineExtension = (pi) => {
    pi.on("context", () => {
      requests += 1;
      return requests === TWO_TURNS
        ? { messages: [retryableMessage()] }
        : undefined;
    });
  };
  const h = await opened(
    t,
    [tool("bash", { command: "true" }), fauxAssistantMessage(NEVER_SENT)],
    { capability: failSecondRequest, turns: TWO_TURNS },
  );
  const end = await h.send("work");
  assert.equal(end.end, RunEnd.BudgetEnd);
  assert.equal(end.budgetReached, BudgetLimit.Turns);
  assert.equal(h.provider.calls.length, ONE_CALL);
  assert.equal(h.budget.endedTurnCount(), TWO_TURNS);
  assert.equal(h.budget.exhausted(), true);
  const next = await h.send("again");
  assert.equal(next.end, RunEnd.BudgetEnd);
  assert.equal(h.provider.calls.length, ONE_CALL);
});

function failureHost(budget: ExecutionBudget, stopped = false) {
  const operationContext = new CancellationContext(background);
  if (stopped) operationContext.cancel();
  const failures: unknown[] = [];
  const run = {
    operationContext,
    async failureOf(error: unknown): Promise<PortFailure> {
      failures.push(error);
      return {
        kind: PortResultKind.Failed,
        code: error instanceof ExecutionStop ? error.code : null,
        message: String(error),
      };
    },
  };
  return { host: { run, budget }, failures };
}

function budgetOf(exhausted: boolean) {
  const budget = new ExecutionBudget({
    created_at: Date.now(),
    expired_at: Date.now() + WALL_MS,
    resource_budget: { wall_time_ms: WALL_MS, turns: ONE_CALL },
  });
  if (exhausted) budget.turnCount()(ONE_CALL);
  return budget;
}

const OPEN_ERROR = new AgentOpenError("agent.open_failed", "the open failed");

test("L6-U12: an AgentOpenError at a review open with budget.exhausted() true and no stop maps to the budget end", async () => {
  const budget = budgetOf(true);
  assert.equal(budget.exhausted(), true);
  const { host, failures } = failureHost(budget);
  assert.deepEqual(await openFailureOf(host, OPEN_ERROR), {
    kind: PortResultKind.BudgetEnd,
  });
  assert.deepEqual(failures, []);
});

test("L6-U12: an AgentOpenError with the stop signal aborted maps to the stop that run.failureOf gives", async () => {
  const budget = budgetOf(true);
  const { host, failures } = failureHost(budget, true);
  const failure = await openFailureOf(host, OPEN_ERROR);
  assert.equal(failure.kind, PortResultKind.Failed);
  assert.deepEqual(failures, [OPEN_ERROR]);
});

test("L6-U12: an AgentOpenError with Date.now() past budget.wallDeadline() and no wall end marked maps to the budget end", async (t) => {
  const budget = budgetOf(false);
  t.mock.timers.enable({ apis: ["Date"], now: budget.wallDeadline() + 1 });
  assert.equal(budget.exhausted(), false);
  const { host, failures } = failureHost(budget);
  assert.deepEqual(await openFailureOf(host, OPEN_ERROR), {
    kind: PortResultKind.BudgetEnd,
  });
  assert.equal(budget.exhausted(), true);
  assert.deepEqual(failures, []);
});

test("L6-U12: an AgentOpenError with budget left and no stop maps to operation_failed with the error code", async () => {
  const { host, failures } = failureHost(budgetOf(false));
  const failure = await openFailureOf(host, OPEN_ERROR);
  assert.equal(failure.kind, PortResultKind.Failed);
  const [stop] = failures;
  assert.ok(stop instanceof ExecutionStop);
  assert.equal(stop.reason, EndReason.OperationFailed);
  assert.equal(stop.code, OPEN_ERROR.code);
  assert.equal(stop.detail, OPEN_ERROR.message);
});

test("L6-U12: an error that is not an AgentOpenError maps to the stop that run.failureOf gives", async () => {
  const budget = budgetOf(true);
  const { host, failures } = failureHost(budget);
  const error = new Error("not an open error");
  const failure = await openFailureOf(host, error);
  assert.equal(failure.kind, PortResultKind.Failed);
  assert.deepEqual(failures, [error]);
});

async function wallEndedOpen(t: TestContext, review: boolean, stopped = false) {
  const { setup, workspace } = await setupOf(t, {
    agentName: review ? RE : SWE,
  });
  const sessionRoot = temporary(t);
  let connects = 0;
  const budget = new ExecutionBudget({
    created_at: Date.now(),
    expired_at: Date.now() + WALL_MS,
    resource_budget: setup.resource_budget,
  });
  const sessions = agentOpen<NativeTrace>({
    capabilities: {
      [WorkerTool.EvidenceUpload]: executionEvidence(() => unusedHostTools),
      [WorkerTool.LinkUpdateList]: linkUpdates(() => unusedHostTools),
    },
    modelRuntimeFactory: async () => {
      connects += 1;
      throw new Error("the open connected a model");
    },
    knownSecrets: async () => [],
    trace: () => null,
    sessionRoot,
    budget,
    env: hostEnvironment(),
    toolSandbox: NO_TOOL_SANDBOX,
    scratchDirectory: join(temporary(t), "scratch"),
  });
  const { host, failures } = failureHost(budget, stopped);
  const port = agentOpenPort({
    run: host.run as unknown as ExecutionRun,
    budget,
    open: (request) =>
      openNativeAgent({ sessions, request, budget, context: background }),
  });
  t.mock.timers.enable({ apis: ["Date"], now: budget.wallDeadline() + 1 });
  assert.equal(budget.exhausted(), false);
  const request = {
    claim: setup,
    setup,
    checkouts: [{ binding_id: "binding", name: "app", directory: workspace }],
    reviewWorkspace: review ? { key: workspace, directory: workspace } : null,
  } as unknown as AgentOpenRequest;
  const result = await port.open(request, new CancellationContext(background));
  return {
    result,
    failures,
    connects: () => connects,
    budget,
    directory: join(sessionRoot, setup.execution_id),
  };
}

for (const review of [false, true])
  test(`L6 budget end of each open: ${review ? "a review" : "an implement"} open at a passed wall deadline gives the budget end, makes no session directory and connects no model`, async (t) => {
    const h = await wallEndedOpen(t, review);
    assert.deepEqual(h.result, { kind: PortResultKind.BudgetEnd });
    assert.equal(h.connects(), NO_CONNECTS);
    assert.equal(existsSync(h.directory), false);
    assert.equal(h.budget.exhausted(), true);
  });

test("L6-U12: an AgentOpenError with a long message maps to operation_failed with the message cut to 300 characters, and an empty message gives no detail", async () => {
  for (const [message, detail] of [
    ["x".repeat(STOP_DETAIL_MAX_LENGTH + 1), "x".repeat(REASON_MAX_LENGTH)],
    ["", null],
  ] as const) {
    const { host, failures } = failureHost(budgetOf(false));
    await openFailureOf(host, new AgentOpenError("agent.open_failed", message));
    const [stop] = failures;
    assert.ok(stop instanceof ExecutionStop);
    assert.equal(stop.detail, detail);
  }
});

test("L6 budget end of each open: an open with the stop signal aborted maps to the stop that run.failureOf gives, also at a passed wall deadline", async (t) => {
  const h = await wallEndedOpen(t, false, true);
  assert.equal(h.result.kind, PortResultKind.Failed);
  assert.equal(h.failures.length, ONE_CALL);
});
