import { credentialSecrets, mergedSecrets } from "../../agent/known-secrets.ts";
import { ExecutionBudget } from "./budget.ts";
import { SensitiveRule } from "../../agent/sensitive-text.ts";
import assert from "node:assert/strict";
import {
  declareAffected,
  implementFixture,
  nextExecution,
  task,
  unusedHostTools,
} from "./test-support.ts";
import { taskWork } from "./steps-implement.ts";
import { nodeWork } from "./base-refresh.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { addAbortListener } from "node:events";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { background, CancellationContext } from "../../kernel/context.ts";
import { Diagnostic } from "../../kernel/errors.ts";
import { createIdentity } from "../../kernel/identity.ts";
import { stopAfter, temporary } from "../../kernel/test-support.ts";
import { openNativeAgent, promptStop } from "./native-agent.ts";
import { AgentStopCode, type SessionOpener } from "./agent-open.ts";
import {
  type AgentRun,
  FailureClass,
  InternalFailure,
  RunEnd,
} from "../../agent/agent-contract.ts";
import type { NativeTrace } from "./native-agent.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import { BudgetLimit, EnvironmentFailure } from "../../scheduler/contract.ts";
import { CodedError } from "../../kernel/errors.ts";
import { ExecutionIntent } from "../contract.ts";
import type { ExecutionSetup, HostTools } from "../contract.ts";
import { renderWorkPrompt } from "../../agent/prompt-composer.ts";
import { PromptTemplate } from "../../agent/contract.ts";
import {
  anthropicAgent,
  anthropicSetup,
  committedWorktree,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  scriptedModelRuntime,
  scriptedProvider,
  SETUP_PROMPT,
  TEST_SSH_HOST_KEY,
  TEST_SSH_PUBLIC_KEY,
  testSessions,
  workspaceRequest,
} from "./test-support.ts";
import { SHIPPED_TEMPLATES } from "../../agent/prompt-templates.ts";
import {
  RecordKind,
  SpanStatus,
  type TelemetryRecord,
} from "../../tracking/contract.ts";
import { SpanOperation, SpanRecorder } from "./telemetry.ts";
import { PINNED_CONTEXT_TYPE } from "./session-entries.ts";
import { readSessionFileEntry } from "./session-store.ts";
import { SessionReadOutcome } from "../contract.ts";

const SECRET = "test_native-scripted-key";
const NODE = "node_01ARZ3NDEKTSV4RRFFQ69G5FAA";
const PROVIDER_CALL_COUNT = 3;
const TRANSCRIPT_LENGTH_BEFORE = 3;
const SINGLE_TURN_BUDGET = 1;
const SINGLE_CALL_COUNT = 1;
const INTERNAL_REASON = "the session prompt threw";
const CUSTOM_REFUSED =
  "the custom entry kanthord.pinned_context contains possible sensitive data: llm_credential";
const WALL_LIMIT_MS = 1500;
const CONTENT = "written";
const USER_ROLE = "user";
const HOME_TEXT = "home file text";
const TOOL_RESULT = "toolResult";
const START_POLL_MS = 10;
const JUDGED = "judged";
const TRANSCRIPT_MESSAGES = 5;
const HEADER_LINES = 1;
const EMPTY_LINE = "";
const MESSAGE_ENTRY = "message";
const CUSTOM_ENTRY = "custom";
const TOOL_CALL_PART = "toolCall";
const NO_ENTRIES = 0;
const WORK = renderWorkPrompt(SHIPPED_TEMPLATES, {
  node_id: NODE,
  revision: 1,
  content: {
    name: "work",
    requirement: "write files",
    criterion: "files exist",
    verifications: [],
  },
});
const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

async function fixture(
  t: TestContext,
  script: Parameters<typeof scriptedProvider>[0],
  overrides: Partial<ExecutionSetup> = {},
  hostTools: HostTools = unusedHostTools,
  options: {
    prepare?: (workspace: string, hostHome: string) => void;
    intent?: ExecutionIntent;
    sessionRoot?: false | string;
  } = {},
) {
  const setup = anthropicSetup(overrides);
  const workspace = realpathSync(temporary(t));
  const hostHome = temporary(t);
  options.prepare?.(workspace, hostHome);
  await committedWorktree(workspace);
  const provider = scriptedProvider(script);
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("anthropic", async () => ({
    type: "api_key",
    key: SECRET,
  }));
  const context = new CancellationContext(background);
  stopAfter(t, () => context.cancel());
  const records: TelemetryRecord[] = [];
  const spans = new SpanRecorder(
    {
      execution_id: setup.execution_id,
      node_id: NODE,
      attempt: 1,
      trace_id: "a".repeat(32),
      root_span_id: "1".repeat(16),
    },
    "coder@1",
    { write: (batch) => records.push(...batch), flush: async () => {} },
  );
  const sessionRoot =
    options.sessionRoot === false
      ? undefined
      : (options.sessionRoot ?? temporary(t));
  const knownSecrets = credentialSecrets(credentials, "anthropic");
  const budget = new ExecutionBudget({
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    resource_budget: setup.resource_budget,
  });
  const agent = await openNativeAgent({
    sessions: testSessions({
      credential: {
        credential_id: setup.agents[0]!.credential_id,
        provider_id: "anthropic",
        store: credentials,
      },
      modelRuntimeFactory: scriptedModelRuntime(provider),
      knownSecrets,
      budget,
      scratchDirectory: temporary(t),
      hostTools,
      spans,
      sessionRoot,
    }),
    request: workspaceRequest(setup, setup, workspace),
    budget,
    context,
  });
  stopAfter(t, () => agent.close());
  return {
    agent,
    provider,
    workspace,
    context,
    records,
    sessionRoot,
    executionId: setup.execution_id,
    setupAgent: setup.agents[0]!,
  };
}

type Harness = Awaited<ReturnType<typeof fixture>>;

function sessionFiles(h: Harness): string[] {
  assert.ok(h.sessionRoot);
  const directory = join(h.sessionRoot, h.executionId);
  return readdirSync(directory).map((name) => join(directory, name));
}

function sessionLines(h: Harness): Record<string, unknown>[] {
  const [file] = sessionFiles(h);
  assert.ok(file);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== EMPTY_LINE)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function sessionMessages(h: Harness): unknown[] {
  return sessionLines(h)
    .slice(HEADER_LINES)
    .filter((entry) => entry.type === MESSAGE_ENTRY)
    .map((entry) => entry.message);
}

function sessionSpans(h: Harness) {
  return h.records.flatMap((record) =>
    record.kind === RecordKind.Span &&
    record.operation === SpanOperation.Session
      ? [record]
      : [],
  );
}

function sessionEnds(h: Harness) {
  return sessionSpans(h).filter((record) => record.end_time);
}

test("native software agent writes and runs bounded bash with execution credentials", async (t) => {
  const h = await fixture(t, [
    tool("write", { path: "written.txt", content: CONTENT }),
    tool("bash", { command: "printf shell > shell.txt" }),
    fauxAssistantMessage("done"),
  ]);
  await h.agent.prompt(WORK);
  assert.equal(readFileSync(join(h.workspace, "written.txt"), "utf8"), CONTENT);
  assert.ok(existsSync(join(h.workspace, "shell.txt")));
  assert.equal(h.provider.calls.length, PROVIDER_CALL_COUNT);
  assert.ok(h.provider.calls.every(({ apiKey }) => apiKey === SECRET));
  assert.ok(
    h.provider.calls.every(({ systemPrompt }) =>
      systemPrompt?.includes(SETUP_PROMPT),
    ),
  );
});

test("dispose ends the agent.session span once with the entry count", async (t) => {
  const h = await fixture(t, [fauxAssistantMessage("done")]);
  await h.agent.prompt(WORK);
  await h.agent.close();
  const [end] = sessionEnds(h);
  assert.equal(sessionEnds(h).length, SINGLE_CALL_COUNT);
  assert.equal(end?.status, SpanStatus.Ok);
  assert.ok(
    Number(end?.attributes?.["kanthord.session.entry_count"]) > NO_ENTRIES,
  );
  await h.agent.close();
  assert.equal(sessionEnds(h).length, SINGLE_CALL_COUNT);
});

test("closeTrace ends the agent.session span with its status and dispose writes nothing more", async (t) => {
  const h = await fixture(t, [fauxAssistantMessage("done")]);
  await h.agent.prompt(WORK);
  h.agent.closeTrace(SpanStatus.Error);
  h.agent.closeTrace(SpanStatus.Ok);
  await h.agent.close();
  assert.equal(sessionEnds(h).length, SINGLE_CALL_COUNT);
  assert.equal(sessionEnds(h)[0]?.status, SpanStatus.Error);
});

function repositoryOf() {
  return {
    binding_id: createIdentity("binding"),
    name: "repo",
    address: "git@github.com:owner/repo.git",
    ssh_host_key: TEST_SSH_HOST_KEY,
    resource_identity: "github:kanthorlabs/engine",
    ssh_public_key: TEST_SSH_PUBLIC_KEY,
    strategy: { base_branch: "main" },
    environment: null,
  };
}

const WORKSPACE_FILES = [
  ["AGENTS.md", "agents text"],
  ["AGENTS.local.md", "agents local text"],
  ["CLAUDE.md", "claude text"],
  ["CLAUDE.local.md", "claude local text"],
] as const;

function writeFiles(workspace: string, hostHome: string) {
  for (const [name, text] of WORKSPACE_FILES)
    writeFileSync(join(workspace, name), text);
  mkdirSync(join(hostHome, ".agents"));
  writeFileSync(join(hostHome, ".agents/AGENTS.md"), HOME_TEXT);
}

const callText = (h: Awaited<ReturnType<typeof fixture>>) =>
  JSON.stringify(h.provider.calls.map(({ messages }) => messages));

test("the worker pins only the work prompt and reads no instruction file for every intent", async (t) => {
  for (const intent of Object.values(ExecutionIntent)) {
    const h = await fixture(
      t,
      [fauxAssistantMessage("done")],
      { repositories: [repositoryOf()] },
      unusedHostTools,
      { intent, prepare: writeFiles },
    );
    await h.agent.prompt(WORK);
    const work = JSON.stringify(WORK.text).slice(1, -1);
    for (const call of h.provider.calls) {
      assert.equal(call.systemPrompt?.includes(HOME_TEXT), false);
      assert.deepEqual(
        call.messages.flatMap((message) =>
          message.role === USER_ROLE ? [JSON.stringify(message.content)] : [],
        ),
        [JSON.stringify([{ type: "text", text: WORK.text }])],
      );
    }
    const text = callText(h);
    assert.ok(text.includes(work));
    for (const [, content] of WORKSPACE_FILES)
      assert.equal(text.includes(content), false);
    assert.equal(text.includes(HOME_TEXT), false);
  }
});

function sessionEntries(h: Harness) {
  return h.records.flatMap((record) =>
    record.kind === RecordKind.SessionEntry ? [record] : [],
  );
}

test("a prompt writes every pi entry as a session_entry record with the pinned context first", async (t) => {
  const h = await fixture(
    t,
    [fauxAssistantMessage("done")],
    { repositories: [repositoryOf()] },
    unusedHostTools,
    { prepare: writeFiles },
  );
  await h.agent.prompt(WORK);
  h.agent.closeTrace(SpanStatus.Ok);
  const [start] = sessionSpans(h);
  const entries = sessionEntries(h);
  assert.deepEqual(
    entries.map(({ sequence }) => sequence),
    entries.map((_, index) => index + 1),
  );
  assert.ok(entries.every(({ session_id }) => session_id === start?.span_id));
  assert.deepEqual(
    entries.slice(0, 2).map(({ entry_type }) => entry_type),
    ["model_change", "thinking_level_change"],
  );
  const customs = entries.filter(
    ({ entry_type }) => entry_type === CUSTOM_ENTRY,
  );
  assert.equal(entries[2], customs[0]);
  assert.ok(
    customs.every(({ entry }) => entry.customType === PINNED_CONTEXT_TYPE),
  );
  assert.deepEqual(
    customs.map(({ entry }) => entry.data),
    [{ part: "system_prompt" }],
  );
  assert.ok(
    customs.every(({ entry }) => !JSON.stringify(entry).includes(SETUP_PROMPT)),
  );
  assert.equal(
    new Set(entries.map(({ entry_id }) => entry_id)).size,
    entries.length,
  );
});

const LARGE_WRITE_LENGTH = 70000;
const THINKING_TEXT = "plan the write";

test("a rebuild from the session file answers each pi entry that the tracer sent, the cut write call in full", async (t) => {
  const sessionsRoot = temporary(t);
  const large = "w".repeat(LARGE_WRITE_LENGTH);
  const h = await fixture(
    t,
    [
      fauxAssistantMessage(
        [
          fauxThinking(THINKING_TEXT),
          fauxToolCall("write", { path: "large.txt", content: large }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxThinking(THINKING_TEXT), fauxText("done")]),
    ],
    {},
    unusedHostTools,
    { sessionRoot: join(sessionsRoot, "execution") },
  );
  await h.agent.prompt(WORK);
  h.agent.closeTrace(SpanStatus.Ok);
  const entries = sessionEntries(h);
  const types = new Set(entries.map(({ entry_type }) => entry_type));
  for (const type of ["model_change", "thinking_level_change", CUSTOM_ENTRY])
    assert.ok(types.has(type), type);
  assert.ok(
    entries.some(({ entry }) => entry.customType === PINNED_CONTEXT_TYPE),
  );
  assert.ok(
    entries.some(
      ({ entry }) =>
        (entry.message as { role?: string } | undefined)?.role === TOOL_RESULT,
    ),
  );
  const cut = entries.filter(({ truncated }) => truncated);
  assert.equal(cut.length, SINGLE_CALL_COUNT);
  const signal = new AbortController().signal;
  for (const record of entries) {
    const result = await readSessionFileEntry(
      sessionsRoot,
      {
        execution_id: h.executionId,
        session_id: record.session_id,
        entry_id: record.entry_id,
        entry_type: record.entry_type,
      },
      signal,
    );
    assert.equal(result.outcome, SessionReadOutcome.Resolved, record.entry_id);
    assert.ok(result.outcome === SessionReadOutcome.Resolved);
    if (!record.truncated) {
      assert.deepEqual(result.entry, record.entry);
      continue;
    }
    assert.notDeepEqual(result.entry, record.entry);
    const content = (
      result.entry.message as { content: Record<string, unknown>[] }
    ).content;
    assert.deepEqual(
      content.map(({ type }) => type),
      ["thinking", TOOL_CALL_PART],
    );
    assert.equal(content[0]!.thinking, THINKING_TEXT);
    assert.equal((content[1]!.arguments as { content: string }).content, large);
  }
});

const KEY_FILE = "key.txt";
const ASSISTANT_ROLE = "assistant";
const ONE_WARNING = 1;

test("a session entry record never holds the credential secret of an input entry, and a reply with it gives the rotate warning", async (t) => {
  const h = await fixture(
    t,
    [tool("read", { path: KEY_FILE }), fauxAssistantMessage(`key ${SECRET}`)],
    {},
    unusedHostTools,
    {
      prepare: (workspace) =>
        writeFileSync(join(workspace, KEY_FILE), `value ${SECRET}`),
    },
  );
  await h.agent.prompt(WORK);
  h.agent.closeTrace(SpanStatus.Ok);
  const entries = sessionEntries(h);
  const inputs = entries.filter(
    ({ entry }) =>
      (entry.message as { role?: string } | undefined)?.role !== ASSISTANT_ROLE,
  );
  assert.ok(inputs.length > NO_ENTRIES);
  assert.ok(!JSON.stringify(inputs).includes(SECRET));
  assert.ok(!callText(h).includes(SECRET));
  assert.ok(JSON.stringify(entries).includes(`key ${SECRET}`));
  assert.equal(h.agent.lastText(), `key ${SECRET}`);
  const [end] = sessionEnds(h);
  assert.equal(
    end?.attributes?.[
      `kanthord.session.secret_warning.${SensitiveRule.LlmCredential}`
    ],
    ONE_WARNING,
  );
});

const FAKE_KEY = ["AKIA", "KANTHORDCANARY01"].join("");
const REDACTION_ATTRIBUTES = [
  "kanthord.session.redaction_count",
  "kanthord.session.redaction_rules",
  "kanthord.session.redaction_failed",
  "kanthord.session.unkept",
  "kanthord.session.restore_blocked",
  "kanthord.session.compaction_residual",
  "kanthord.session.thinking_kept",
];

test("L6-U2: a fake key of the system prompt refuses the open with agent.secret_refused, and the detail names the rule and never the value", async (t) => {
  await assert.rejects(
    fixture(t, [fauxAssistantMessage("done")], {
      agents: [
        anthropicAgent({
          prompt: { final: `${SETUP_PROMPT} ${FAKE_KEY}`, sources: [] },
        }),
      ],
    }),
    (error) => {
      assert.ok(error instanceof ExecutionStop);
      assert.equal(error.reason, EndReason.OperationFailed);
      assert.equal(error.code, AgentStopCode.SecretRefused);
      assert.ok(error.detail?.includes(SensitiveRule.AwsAccessKeyId));
      assert.ok(!error.detail?.includes(FAKE_KEY));
      return true;
    },
  );
});

test("L6-U2: a fake key of the work refuses the send with agent.secret_refused, sends no request and records no redaction count", async (t) => {
  const work = renderWorkPrompt(SHIPPED_TEMPLATES, {
    node_id: NODE,
    revision: 1,
    content: {
      name: `work ${FAKE_KEY}`,
      requirement: "write files",
      criterion: "files exist",
      verifications: [],
    },
  });
  const h = await fixture(t, [fauxAssistantMessage("done")]);
  await assert.rejects(h.agent.prompt(work), (error) => {
    assert.ok(error instanceof ExecutionStop);
    assert.equal(error.reason, EndReason.OperationFailed);
    assert.equal(error.code, AgentStopCode.SecretRefused);
    assert.ok(!error.detail?.includes(FAKE_KEY));
    return true;
  });
  await assert.rejects(
    h.agent.instruct(WORK, `judge ${FAKE_KEY}`, PromptTemplate.Evaluation),
    { code: AgentStopCode.SecretRefused },
  );
  h.agent.closeTrace(SpanStatus.Ok);
  assert.equal(h.provider.calls.length, NO_ENTRIES);
  for (const file of sessionFiles(h))
    assert.ok(!readFileSync(file, "utf8").includes(FAKE_KEY));
  const [end] = sessionEnds(h);
  for (const name of REDACTION_ATTRIBUTES)
    assert.equal(end?.attributes && name in end.attributes, false, name);
});

const AFFECTED_COMMAND = "pnpm --silent run test:affected";
const AFFECTED_SECTION = "## Affected tests";
const BLANK_COMMAND = " ";

test("the node work and the task work name the affected command of a declaring checkout", async (t) => {
  const current = task("affected", "true");
  const first = await implementFixture(t, [current], [], undefined, [
    "api",
    "web",
  ]);
  assert.deepEqual(first.affectedTests, []);
  await declareAffected(first, t, AFFECTED_COMMAND);
  const h = await nextExecution(t, first, []);
  assert.deepEqual(h.affectedTests, [
    { name: "api", command: AFFECTED_COMMAND, gate_files: [] },
  ]);
  const section = `${AFFECTED_SECTION}\n\nRepository api: affected tests \`${AFFECTED_COMMAND}\`\nKanthorD runs each command`;
  assert.ok(taskWork(h, current).text.includes(section));
  assert.ok(nodeWork(h).text.includes(section));
  assert.ok(!first.affectedTests.length);
  assert.ok(!taskWork(first, current).text.includes(AFFECTED_SECTION));
});

test("an invalid affected declaration at the base stops the prepare of the next execution with environment_failed affected_invalid", async (t) => {
  const first = await implementFixture(t, [task("invalid", "true")], []);
  await declareAffected(first, t, BLANK_COMMAND);
  await assert.rejects(nextExecution(t, first, []), {
    reason: EndReason.EnvironmentFailed,
    code: EnvironmentFailure.AffectedInvalid,
  });
});

test("native reviewer refuses a scripted write tool", async (t) => {
  const h = await fixture(
    t,
    [
      tool("write", { path: "forbidden.txt", content: CONTENT }),
      fauxAssistantMessage("done"),
    ],
    {
      worker_name: "reviewer@1",
      agents: [anthropicAgent({ agent_name: "re@1" })],
    },
  );
  await h.agent.prompt(WORK);
  assert.equal(existsSync(join(h.workspace, "forbidden.txt")), false);
  assert.ok(
    h.provider.calls.some(({ messages }) =>
      messages.some(
        (message) => message.role === TOOL_RESULT && message.isError,
      ),
    ),
  );
});

test("host upload is declared only for the software agent and validates arguments", async (t) => {
  const result = {
    evidence_id: "evidence_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    asset_id: "evidence_asset_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    uri: "s3://test-bucket/a.txt",
  };
  const paths: string[] = [];
  const hostTools: HostTools = {
    ...unusedHostTools,
    evidenceUpload: async (path) => {
      paths.push(path);
      return result;
    },
  };
  const h = await fixture(
    t,
    [
      tool("evidence-upload", { path: "a.txt" }),
      tool("evidence-upload", { path: "b.txt", extra: true }),
      fauxAssistantMessage("done"),
    ],
    {},
    hostTools,
  );
  await h.agent.prompt(WORK);
  assert.deepEqual(paths, ["a.txt"]);
  const messages = sessionMessages(h) as {
    role: string;
    isError?: boolean;
    details?: unknown;
  }[];
  assert.ok(
    messages.some(
      (message) =>
        message.role === TOOL_RESULT &&
        !message.isError &&
        JSON.stringify(message.details) === JSON.stringify(result),
    ),
  );
  assert.ok(
    messages.some((message) => message.role === TOOL_RESULT && message.isError),
  );
  const reviewer = await fixture(
    t,
    [tool("evidence-upload", { path: "c.txt" }), fauxAssistantMessage("done")],
    {
      worker_name: "reviewer@1",
      agents: [anthropicAgent({ agent_name: "re@1" })],
    },
    hostTools,
  );
  await reviewer.agent.prompt(WORK);
  assert.deepEqual(paths, ["a.txt"]);
});

test("host upload rejection becomes a tool error without error details", async (t) => {
  const message = "test_upload_refused";
  const h = await fixture(
    t,
    [tool("evidence-upload", { path: "a.txt" }), fauxAssistantMessage("done")],
    {},
    {
      ...unusedHostTools,
      evidenceUpload: async () => {
        throw Object.assign(
          new Diagnostic("worker.evidence_upload.path_refused", message),
          {
            details: { putUrl: "test_private_url" },
          },
        );
      },
    },
  );
  await h.agent.prompt(WORK);
  const records = JSON.stringify(sessionMessages(h));
  assert.ok(records.includes(message));
  assert.ok(!records.includes("test_private_url"));
  assert.ok(records.includes('"isError":true'));
});

test("L6-U2: a refusal of appendCustom for the pinned context maps to operation_failed with agent.secret_refused, and closes the run", async () => {
  const setup = anthropicSetup();
  const context = new CancellationContext(background);
  let closed = 0;
  const run = {
    appendCustom: async () => ({
      rule: SensitiveRule.LlmCredential,
      reason: CUSTOM_REFUSED,
    }),
    close: async () => {
      closed += 1;
    },
  } as unknown as AgentRun;
  const sessions: SessionOpener<NativeTrace> = {
    open: async () => ({
      agent: setup.agents[0]!,
      run,
      context,
      scratch: { home: "/scratch/home", tmp: "/scratch/tmp" },
      trace: null,
    }),
  };
  await assert.rejects(
    openNativeAgent({
      sessions,
      request: workspaceRequest(setup, setup, "/workspace"),
      budget: new ExecutionBudget({
        created_at: Date.now(),
        expired_at: Date.now() + 60000,
        resource_budget: setup.resource_budget,
      }),
      context: background,
    }),
    (error) => {
      assert.ok(error instanceof ExecutionStop);
      assert.equal(error.reason, EndReason.OperationFailed);
      assert.equal(error.code, AgentStopCode.SecretRefused);
      assert.equal(error.detail, CUSTOM_REFUSED);
      return true;
    },
  );
  assert.equal(closed, SINGLE_CALL_COUNT);
  assert.equal(context.signal.aborted, true);
});

test("a send that ends failed with the failure internal stops with operation_failed and agent.internal", async () => {
  const setup = anthropicSetup();
  const run = {
    appendCustom: async () => null,
    send: async () => ({
      end: RunEnd.Failed,
      budgetReached: null,
      failure: {
        kind: InternalFailure.Internal,
        class: FailureClass.Terminal,
        reason: INTERNAL_REASON,
      },
      refusal: null,
      text: null,
      complete: false,
      warnings: [],
    }),
    close: async () => {},
  } as unknown as AgentRun;
  const agent = await openNativeAgent({
    sessions: {
      open: async () => ({
        agent: setup.agents[0]!,
        run,
        context: new CancellationContext(background),
        scratch: { home: "/scratch/home", tmp: "/scratch/tmp" },
        trace: null,
      }),
    },
    request: workspaceRequest(setup, setup, "/workspace"),
    budget: new ExecutionBudget({
      created_at: Date.now(),
      expired_at: Date.now() + 60000,
      resource_budget: setup.resource_budget,
    }),
    context: background,
  });
  await assert.rejects(agent.prompt(WORK), (error) => {
    assert.ok(error instanceof ExecutionStop);
    assert.equal(error.reason, EndReason.OperationFailed);
    assert.equal(error.code, AgentStopCode.Internal);
    assert.equal(error.detail, INTERNAL_REASON);
    return true;
  });
  await agent.close();
});

const answerAtAbort: Parameters<typeof scriptedProvider>[0][number] = (
  _context,
  options,
) =>
  new Promise((resolve) => {
    assert.ok(options?.signal);
    addAbortListener(options.signal, () =>
      resolve(fauxAssistantMessage("", { stopReason: "aborted" })),
    );
  });

test("L6-U13: after a TurnEnd of budget_end with budgetReached wall, budget.exhausted() gives true when prompt returns", async (t) => {
  const h = await fixture(t, [answerAtAbort], {
    resource_budget: { wall_time_ms: WALL_LIMIT_MS },
  });
  const { budget } = h.agent;
  let marked = 0;
  const mark = budget.wallDeadlineReached.bind(budget);
  budget.wallDeadlineReached = () => {
    marked += 1;
    mark();
  };
  await h.agent.prompt(WORK);
  assert.equal(marked, SINGLE_CALL_COUNT);
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.limit(), BudgetLimit.WallTime);
  assert.equal(h.provider.calls.length, SINGLE_CALL_COUNT);
});

test("native turn budget aborts after the first tool turn", async (t) => {
  const h = await fixture(
    t,
    [
      tool("write", { path: "one.txt", content: CONTENT }),
      tool("write", { path: "two.txt", content: CONTENT }),
      fauxAssistantMessage("done"),
    ],
    { resource_budget: { turns: SINGLE_TURN_BUDGET, wall_time_ms: 60000 } },
  );
  await h.agent.prompt(WORK);
  assert.equal(h.provider.calls.length, SINGLE_CALL_COUNT);
  assert.equal(h.agent.budget.exhausted(), true);
  assert.equal(existsSync(join(h.workspace, "two.txt")), false);
});

test("native parent cancellation aborts an active tool and disposal refuses reuse", async (t) => {
  const h = await fixture(t, [
    tool("bash", { command: "touch started; sleep 30" }),
    fauxAssistantMessage("unexpected"),
  ]);
  const pending = h.agent.prompt(WORK);
  while (!existsSync(join(h.workspace, "started")))
    await setTimeout(START_POLL_MS, undefined, { signal: t.signal });
  assert.ok(existsSync(join(h.workspace, "started")));
  h.context.cancel();
  await pending;
  assert.equal(h.provider.calls.length, SINGLE_CALL_COUNT);
  await h.agent.close();
  await assert.rejects(h.agent.prompt(WORK));
  await assert.rejects(
    h.agent.instruct(WORK, "judge", PromptTemplate.Evaluation),
  );
});

test("the last text keeps a pattern value as the model gave it, as the session does", async (t) => {
  const value = "Q7xR2mK9vL4pW8nZ";
  const line = ["pass", 'word = "', value, '"'].join("");
  const h = await fixture(t, [fauxAssistantMessage(line)]);
  await h.agent.prompt(WORK);
  assert.equal(h.agent.lastText(), line);
  assert.ok(JSON.stringify(sessionMessages(h)).includes(value));
});

test("native instructions preserve pinned work and persist the session and last text", async (t) => {
  const h = await fixture(t, [
    fauxAssistantMessage("work done"),
    fauxAssistantMessage(JUDGED),
  ]);
  assert.equal(h.agent.lastText(), undefined);
  await h.agent.prompt(WORK);
  const before = sessionMessages(h);
  await h.agent.instruct(WORK, "judge", PromptTemplate.Evaluation);
  const call = h.provider.calls.at(-1)!;
  const messages = JSON.stringify(call.messages);
  assert.equal(
    messages.split(JSON.stringify(WORK.text).slice(1, -1)).length - 1,
    SINGLE_CALL_COUNT,
  );
  assert.deepEqual(call.messages.at(-1)?.content, [
    { type: "text", text: "judge" },
  ]);
  assert.equal(h.agent.lastText(), JUDGED);
  assert.equal(before.length, TRANSCRIPT_LENGTH_BEFORE);
  assert.equal(sessionMessages(h).length, TRANSCRIPT_MESSAGES);
  assert.deepEqual(
    sessionMessages(h).map((message) => (message as { role: string }).role),
    ["system", "user", "assistant", "user", "assistant"],
  );
});

const AUTH_FAILED = "llm.auth.failed";
const REFRESHED_DETAIL =
  "Error: Authentication failed [redacted] [redacted] [redacted]";
const AUTH_FAILED_DETAIL = "Error: Authentication failed [redacted] [redacted]";

test("a thrown prompt error stops the run with its cause text and the OAuth tokens removed", async () => {
  const access = "short_access_1";
  const refresh = "short_refresh_1";
  const store = new InMemoryCredentialStore();
  await store.modify("anthropic", async () => ({
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + 60000,
  }));
  const stopped = await promptStop(
    new CodedError(AUTH_FAILED, `Authentication failed ${access} ${refresh}`),
    credentialSecrets(store, "anthropic"),
  );
  assert.ok(stopped instanceof ExecutionStop);
  assert.equal(stopped.reason, EndReason.OperationFailed);
  assert.equal(stopped.code, AUTH_FAILED);
  assert.equal(stopped.detail, AUTH_FAILED_DETAIL);
  const earlier = new ExecutionStop(EndReason.Revoked, null);
  assert.equal(
    await promptStop(earlier, credentialSecrets(store, "anthropic")),
    earlier,
  );
});

test("the stop detail removes the OAuth tokens from before and after a refresh", async () => {
  const store = new InMemoryCredentialStore();
  const tokens = (access: string, refresh: string) => async () => ({
    type: "oauth" as const,
    access,
    refresh,
    expires: Date.now() + 60000,
  });
  await store.modify("anthropic", tokens("old_access_1", "old_refresh_1"));
  const secrets = mergedSecrets([credentialSecrets(store, "anthropic")]);
  await secrets();
  await store.modify("anthropic", tokens("new_access_1", "new_refresh_1"));
  const stopped = await promptStop(
    new CodedError(
      AUTH_FAILED,
      "Authentication failed old_access_1 new_access_1 new_refresh_1",
    ),
    secrets,
  );
  assert.ok(stopped instanceof ExecutionStop);
  assert.equal(stopped.detail, REFRESHED_DETAIL);
});
