import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  AgentEventType,
  AgentMessageRole,
} from "../../agent/agent-contract.ts";
import {
  RecordKind,
  SpanStatus,
  type TelemetryRecord,
} from "../../tracking/contract.ts";
import {
  mintRunKey,
  SpanOperation,
  SpanRecorder,
  type TelemetrySink,
} from "./telemetry.ts";
import { AgentErrorType, traceAgent } from "./agent-telemetry.ts";
import type { TurnPrompt } from "./native-agent.ts";
import {
  environmentDigestsOf,
  taskEnd,
  taskFailure,
  taskSpan,
  VerificationContext,
  VerificationKind,
  verificationObserver,
  type VerificationScope,
} from "./method-telemetry.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import { noProgressDetail, NoProgressRule } from "./progress-rule.ts";
import { COMMAND_LIMIT_MS } from "./budget.ts";
import type { TaskContent } from "../../mission/contract.ts";
import {
  CommandEnd,
  type CommandRun,
  VerificationClass,
} from "./verification.ts";
import { EnvironmentSource } from "../../kernel/devcontainer.ts";
import { ChainLevel, PromptTemplate } from "../../agent/contract.ts";

const CLAIM = {
  execution_id: "execution_01JZ8R2B3C4D5E6F7G8H9J0K1M",
  node_id: "node_01JZ8Q0K4M6N8P0R2S4T6V8W0X",
  attempt: 1,
  trace_id: "a".repeat(32),
  root_span_id: "1".repeat(16),
};
const WORKER = "coder@1";
const SPAN_ID = /^[0-9a-f]{16}$/;
const TWO_PARTS = 2;
const FAILED = "failed";
const INPUT_TOKENS = 10;
const SPLIT_BEFORE_PAIR = 14999;
const ONE_FAULT = 1;
const NO_PROGRESS_COUNT = 2;
const FAILED_EXIT = 1;
const TWO_COMMANDS = 2;
const LAST_INDEX = 1;
const LAST_COMMAND = "npm test";
const NO_SENT = 0;
const ONE_ENTRY = 1;
const TWO_ENTRIES = 2;
const TOOL_CALL = "call_1";
const NO_TOOL_SPANS = 0;
const SESSION_ID = "2".repeat(16);
const TRACING = {
  sessionId: SESSION_ID,
  promptOf: (): TurnPrompt | null => null,
};
const MODEL = "glm-test-model";
const OUTCOME_OK = "ok";
const RATE_LIMITED = "rate_limited";
const EFFECTIVE_CONFIGURATION = {
  agent_provider: "zai",
  provider: "zai",
  credential: "credential_01JZ8R2B3C4D5E6F7G8H9J0K1M",
  model_identifier: MODEL,
  reasoning_effort: "off",
} as const;
const ENABLEMENT_ID = "agent_enablement_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WORKER_BINDING_ID = "binding_01ARZ3NDEKTSV4RRFFQ69G5FAB";
const TRACED_AGENT = {
  agent_name: "swe@1",
  enablement_id: ENABLEMENT_ID,
  worker_binding_id: WORKER_BINDING_ID,
  position: 0,
  level: ChainLevel.Enablement,
  effective_configuration: EFFECTIVE_CONFIGURATION,
} as const;
const CACHE_READ = 30;
const CACHE_WRITE = 5;
const OUTPUT_TOKENS = 2;
const COST_USD = 0.25;
const MESSAGE_DURATION_MS = 1234;
const TOOL_END_ATTRIBUTES = [
  "kanthord.tool.duration_ms",
  "kanthord.tool.outcome",
];
function assistantMessage(fields: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-completions",
    provider: "zai",
    model: MODEL,
    stopReason: "stop",
    usage: {
      input: INPUT_TOKENS,
      output: OUTPUT_TOKENS,
      cacheRead: CACHE_READ,
      cacheWrite: CACHE_WRITE,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: COST_USD,
      },
    },
    timestamp: 1,
    ...fields,
  };
}

function textRecordsOf(records: TelemetryRecord[]) {
  return records.filter((record) => record.kind === RecordKind.Text);
}

function endOf(records: TelemetryRecord[], operation: SpanOperation) {
  return spanRecords(records).find(
    (record) => record.operation === operation && record.end_time,
  );
}

function startOf(records: TelemetryRecord[], operation: SpanOperation) {
  return spanRecords(records).find(
    (record) => record.operation === operation && record.start_time,
  );
}

const IDENTITY_NAMES = [
  "kanthord.execution.id",
  "kanthord.node.id",
  "kanthord.attempt",
  "kanthord.worker.name",
];

function identityOf(attributes: Record<string, unknown> | undefined) {
  return Object.fromEntries(
    IDENTITY_NAMES.map((name) => [name, attributes?.[name]]),
  );
}

function names(attributes: object | undefined): string[] {
  return Object.keys(attributes ?? {}).sort();
}

function recorder() {
  const records: TelemetryRecord[] = [];
  const sink: TelemetrySink = {
    write: (batch) => records.push(...batch),
    flush: async () => {},
  };
  return { records, spans: new SpanRecorder(CLAIM, WORKER, sink) };
}

function entryIdOf(index: number): string {
  return index.toString(16).padStart(8, "0");
}

function scriptedTrace(tracing: typeof TRACING = TRACING) {
  const { records, spans } = recorder();
  const trace = traceAgent(spans, TRACED_AGENT, tracing);
  let count = 0;
  return {
    records,
    spans,
    stop: () => trace.stop(),
    emit: (event: AgentEvent) => trace.observe(event),
    append: (fields: Record<string, unknown> = {}) => {
      count += 1;
      const id = entryIdOf(count);
      trace.observe({
        type: AgentEventType.Entry,
        entry: {
          type: "custom",
          customType: "x",
          id,
          parentId: count === ONE_ENTRY ? null : entryIdOf(count - ONE_ENTRY),
          timestamp: "2026-01-02T03:04:05.000Z",
          ...fields,
        } as SessionEntry,
      });
      return id;
    },
  };
}

function reply(
  scripted: ReturnType<typeof scriptedTrace>,
  message: Record<string, unknown>,
): string {
  const entryId = scripted.append({ type: "message", message });
  scripted.emit({
    type: AgentEventType.MessageEnd,
    role: AgentMessageRole.Assistant,
    entryId,
  });
  return entryId;
}

function turnEnd(stopReason: string): AgentEvent {
  return {
    type: AgentEventType.TurnEnd,
    turn: 1,
    usage: assistantMessage().usage as never,
    stopReason,
  };
}

function entryRecords(records: TelemetryRecord[]) {
  return records.flatMap((record) =>
    record.kind === RecordKind.SessionEntry ? [record] : [],
  );
}

function spanRecords(records: TelemetryRecord[]) {
  return records.flatMap((record) =>
    record.kind === RecordKind.Span ? [record] : [],
  );
}

const RUN_KEY = "0a1b2c3d";
const OTHER_RUN_KEY = "4e5f6a7b";
const QUIET_SINK: TelemetrySink = { write: () => {}, flush: async () => {} };

test("one recorder gives one identity to one key every time", () => {
  const { spans } = recorder();
  const first = spans.spanIdOf("phase:start");
  assert.match(first, SPAN_ID);
  assert.equal(first, spans.spanIdOf("phase:start"));
  assert.notEqual(first, spans.spanIdOf("phase:tasks"));
});

test("two recorders with two run keys give two identities to one key", () => {
  const first = new SpanRecorder(CLAIM, WORKER, QUIET_SINK, RUN_KEY);
  const second = new SpanRecorder(CLAIM, WORKER, QUIET_SINK, OTHER_RUN_KEY);
  assert.notEqual(
    first.spanIdOf("phase:start"),
    second.spanIdOf("phase:start"),
  );
});

test("a minted run key holds 8 lower-case hexadecimal characters", () => {
  assert.match(mintRunKey(), /^[0-9a-f]{8}$/);
  assert.throws(() => new SpanRecorder(CLAIM, WORKER, QUIET_SINK, "NOT-A-KEY"));
});

test("a nested span names the enclosing span as its parent", async () => {
  const { records, spans } = recorder();
  const outer = await spans.within(
    { key: "phase:tasks", operation: SpanOperation.Phase },
    async (outerId) => {
      await spans.within(
        { key: "task:1", operation: SpanOperation.Task },
        async () => {},
      );
      return outerId;
    },
  );
  const written = spanRecords(records);
  const inner = written.find(
    (record) => record.operation === SpanOperation.Task,
  );
  assert.equal(inner?.parent_span_id, outer);
  assert.equal(written[0]?.parent_span_id, CLAIM.root_span_id);
  assert.equal(written[0]?.attributes?.["kanthord.worker.name"], WORKER);
  assert.equal(spans.current(), CLAIM.root_span_id);
});

test("a span of one concurrent branch never becomes the parent of a span of another branch", async () => {
  const { records, spans } = recorder();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const inner = (name: string) =>
    spans.within(
      { key: `inner:${name}`, operation: SpanOperation.Git },
      async () => {},
    );
  const outer = await spans.within(
    { key: "phase:prepare", operation: SpanOperation.Phase },
    async (outerId) => {
      await Promise.all([
        spans.within(
          { key: "branch:a", operation: SpanOperation.Phase },
          async () => {
            await Promise.resolve();
            await inner("a");
            release();
          },
        ),
        spans.within(
          { key: "branch:b", operation: SpanOperation.Phase },
          async () => {
            await held;
            await inner("b");
          },
        ),
      ]);
      return outerId;
    },
  );
  const parentOf = (key: string) =>
    spanRecords(records).find(
      (record) => record.span_id === spans.spanIdOf(key),
    )?.parent_span_id;
  assert.equal(parentOf("branch:a"), outer);
  assert.equal(parentOf("branch:b"), outer);
  assert.equal(parentOf("inner:a"), spans.spanIdOf("branch:a"));
  assert.equal(parentOf("inner:b"), spans.spanIdOf("branch:b"));
  assert.equal(spans.current(), CLAIM.root_span_id);
});

test("a failed operation ends its span with Error and keeps the error", async () => {
  const { records, spans } = recorder();
  await assert.rejects(
    spans.within(
      { key: "phase:start", operation: SpanOperation.Phase },
      async () => {
        throw new Error(FAILED);
      },
    ),
    new RegExp(FAILED),
  );
  const end = spanRecords(records).find((record) => record.end_time);
  assert.equal(end?.status, SpanStatus.Error);
  assert.equal(spans.current(), CLAIM.root_span_id);
});

const NO_REVISIONS = 0;
const REVISION_COUNT_ATTRIBUTE = "kanthord.task.revision_count";

async function stoppedTaskEnd(stop: ExecutionStop) {
  const { records, spans } = recorder();
  await assert.rejects(
    spans.within(
      taskSpan(spans, { id: CLAIM.node_id } as TaskContent),
      async () => {
        throw stop;
      },
      (ended) => taskEnd(ended, NO_REVISIONS),
      (error) => taskFailure(error, NO_REVISIONS),
    ),
    stop,
  );
  return spanRecords(records).find((record) => record.end_time);
}

test("a no_progress stop ends the task span with the rule, the counts and the verification state", async () => {
  const end = await stoppedTaskEnd(
    new ExecutionStop(EndReason.NoProgress, null, {
      detail: noProgressDetail({
        rule: NoProgressRule.UnchangedRevision,
        count: NO_PROGRESS_COUNT,
        limit: NO_PROGRESS_COUNT,
        verification: {
          passed: false,
          ran: TWO_COMMANDS,
          index: LAST_INDEX,
          command: LAST_COMMAND,
          limit_ms: COMMAND_LIMIT_MS,
          exit_code: FAILED_EXIT,
          timed_out: false,
        },
        unit_id: CLAIM.node_id,
        template: PromptTemplate.TaskRevision,
      }),
    }),
  );
  assert.equal(end?.status, SpanStatus.Error);
  assert.deepEqual(end?.attributes, {
    "kanthord.stop.reason": EndReason.NoProgress,
    "kanthord.stop.rule": NoProgressRule.UnchangedRevision,
    "kanthord.stop.count": NO_PROGRESS_COUNT,
    "kanthord.stop.limit": NO_PROGRESS_COUNT,
    "kanthord.stop.verification.passed": false,
    "kanthord.stop.verification.timed_out": false,
    "kanthord.stop.verification.index": LAST_INDEX,
    "kanthord.stop.verification.exit_code": FAILED_EXIT,
    [REVISION_COUNT_ATTRIBUTE]: NO_REVISIONS,
  });
});

const FIRST_DIGEST = "a".repeat(64);
const SECOND_DIGEST = "b".repeat(64);
const DIGEST_ATTRIBUTE = "environment.digest";
const PASSED_COMMAND: CommandRun = {
  result: { command: "true", exit_code: 0, signal: null, timed_out: false },
  output: "",
  end: CommandEnd.Exit,
};

async function verificationStart(digests: readonly string[]) {
  const { records, spans } = recorder();
  await verificationObserver(
    spans,
    null,
    digests,
    TASK_SCOPE,
  )(
    { command: "true", index: 0, run: 1, flaky_check: false },
    async () => PASSED_COMMAND,
  );
  return startOf(records, SpanOperation.Verification);
}

const CONTEXT_ATTRIBUTE = "kanthord.verification.context";
const OWNER_ATTRIBUTE = "kanthord.verification.owner_id";
const KIND_ATTRIBUTE = "kanthord.verification.kind";
const CLASS_ATTRIBUTE = "kanthord.verification.class";
const FLAKY_ATTRIBUTE = "kanthord.verification.flaky";
const TASK_OWNER = "task_owner";

const TASK_SCOPE = {
  context: VerificationContext.Task,
  ownerOf: () => TASK_OWNER,
};

async function observedVerification(
  scope: VerificationScope,
  flakyCheck: boolean,
  ran: CommandRun,
) {
  const { records, spans } = recorder();
  await verificationObserver(
    spans,
    null,
    [],
    scope,
  )(
    { command: "x", index: 0, run: 1, flaky_check: flakyCheck },
    async () => ran,
  );
  return {
    start: startOf(records, SpanOperation.Verification),
    end: endOf(records, SpanOperation.Verification),
  };
}

test("a verification span records its context, its owner and the class of the run", async () => {
  const { start, end } = await observedVerification(
    TASK_SCOPE,
    false,
    PASSED_COMMAND,
  );
  assert.equal(
    start?.attributes?.[CONTEXT_ATTRIBUTE],
    VerificationContext.Task,
  );
  assert.equal(start?.attributes?.[OWNER_ATTRIBUTE], TASK_OWNER);
  assert.equal(start?.attributes?.[KIND_ATTRIBUTE], VerificationKind.Listed);
  assert.equal(end?.attributes?.[CLASS_ATTRIBUTE], VerificationClass.Pass);
  assert.equal(FLAKY_ATTRIBUTE in (end?.attributes ?? {}), false);
});

test("a verification span joins the digests of two repositories with a comma in binding order", async () => {
  const start = await verificationStart([FIRST_DIGEST, SECOND_DIGEST]);
  assert.equal(
    start?.attributes?.[DIGEST_ATTRIBUTE],
    `${FIRST_DIGEST},${SECOND_DIGEST}`,
  );
});

test("the digests of the repositories skip a repository with no environment", () => {
  assert.deepEqual(
    environmentDigestsOf([
      {
        environment: {
          source: EnvironmentSource.Repository,
          digest: FIRST_DIGEST,
        },
      },
      { environment: null },
      {
        environment: {
          source: EnvironmentSource.Stored,
          document: {},
          digest: SECOND_DIGEST,
        },
      },
    ]),
    [FIRST_DIGEST, SECOND_DIGEST],
  );
});

test("the agent tracer writes a turn and its tool call without a text", () => {
  const scripted = scriptedTrace();
  const { records } = scripted;
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  const entryId = reply(
    scripted,
    assistantMessage({
      responseModel: "glm-served",
      durationMs: MESSAGE_DURATION_MS,
    }),
  );
  scripted.emit({
    type: AgentEventType.ToolStart,
    toolCallId: TOOL_CALL,
    name: "bash",
    entryId,
  });
  scripted.emit({
    type: AgentEventType.ToolEnd,
    toolCallId: TOOL_CALL,
    name: "bash",
    isError: false,
  });
  scripted.emit(turnEnd("stop"));
  const turnStart = startOf(records, SpanOperation.Turn);
  const turnEndRecord = endOf(records, SpanOperation.Turn);
  const toolStart = startOf(records, SpanOperation.Tool);
  const toolEnd = endOf(records, SpanOperation.Tool);
  assert.equal(toolStart?.parent_span_id, turnEndRecord?.span_id);
  assert.deepEqual(turnStart?.attributes, {
    "kanthord.agent.name": TRACED_AGENT.agent_name,
    "kanthord.agent.chain_position": 0,
    "kanthord.agent.chain_level": ChainLevel.Enablement,
    "kanthord.turn.index": 1,
    "gen_ai.operation.name": "chat",
    "gen_ai.conversation.id": SESSION_ID,
    "gen_ai.request.model": MODEL,
    "kanthord.worker_binding.id": WORKER_BINDING_ID,
    "kanthord.agent_enablement.id": ENABLEMENT_ID,
    ...identityOf(turnStart?.attributes),
  });
  assert.equal(turnEndRecord?.status, SpanStatus.Ok);
  assert.deepEqual(turnEndRecord?.attributes, {
    "gen_ai.response.model": "glm-served",
    "gen_ai.provider.name": "zai",
    "gen_ai.usage.input_tokens": INPUT_TOKENS + CACHE_READ + CACHE_WRITE,
    "gen_ai.usage.output_tokens": OUTPUT_TOKENS,
    "gen_ai.usage.cache_read.input_tokens": CACHE_READ,
    "gen_ai.usage.cache_creation.input_tokens": CACHE_WRITE,
    "kanthord.usage.cost_usd": COST_USD,
    "gen_ai.response.finish_reasons": ["stop"],
    "kanthord.session.entry_id": entryId,
    "kanthord.turn.model_duration_ms": MESSAGE_DURATION_MS,
  });
  assert.deepEqual(toolStart?.attributes, {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.conversation.id": SESSION_ID,
    "gen_ai.tool.name": "bash",
    "gen_ai.tool.call.id": TOOL_CALL,
    "kanthord.session.entry_id": entryId,
    ...identityOf(toolStart?.attributes),
  });
  assert.deepEqual(names(toolEnd?.attributes), TOOL_END_ATTRIBUTES);
  assert.equal(toolEnd?.attributes?.["kanthord.tool.outcome"], OUTCOME_OK);
  assert.equal(toolEnd?.status, SpanStatus.Ok);
  assert.deepEqual(textRecordsOf(records), []);
  for (const span of spanRecords(records))
    assert.deepEqual(span.text_ids ?? [], []);
});

test("a reply with no duration of its own ends the turn with no model duration", () => {
  const scripted = scriptedTrace();
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  reply(scripted, assistantMessage());
  scripted.emit(turnEnd("stop"));
  const end = endOf(scripted.records, SpanOperation.Turn);
  assert.equal(end?.status, SpanStatus.Ok);
  assert.equal(
    end?.attributes !== undefined &&
      "kanthord.turn.model_duration_ms" in end.attributes,
    false,
  );
});

const TURN_PROMPT: TurnPrompt = {
  template: PromptTemplate.Repair,
  template_digest: "a".repeat(64),
  work_digest: "b".repeat(64),
};

test("a turn start holds the prompt facts that promptOf answers", () => {
  const scripted = scriptedTrace({ ...TRACING, promptOf: () => TURN_PROMPT });
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  const attributes = startOf(scripted.records, SpanOperation.Turn)?.attributes;
  assert.equal(attributes?.["kanthord.prompt.template"], TURN_PROMPT.template);
  assert.equal(
    attributes?.["kanthord.prompt.template.digest"],
    TURN_PROMPT.template_digest,
  );
  assert.equal(
    attributes?.["kanthord.prompt.work.digest"],
    TURN_PROMPT.work_digest,
  );
});

test("a turn error ends with the provider failure code and no text", () => {
  const scripted = scriptedTrace();
  const { records } = scripted;
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  reply(
    scripted,
    assistantMessage({ stopReason: "error", errorMessage: "429 rate limit" }),
  );
  scripted.emit(turnEnd("error"));
  const end = endOf(records, SpanOperation.Turn);
  assert.equal(end?.status, SpanStatus.Error);
  assert.equal(end?.attributes?.["error.type"], RATE_LIMITED);
  assert.deepEqual(end?.attributes?.["gen_ai.response.finish_reasons"], [
    "error",
  ]);
  assert.deepEqual(textRecordsOf(records), []);
});

test("a text split never cuts a surrogate pair", () => {
  const { records, spans } = recorder();
  spans.start({
    key: "verification:2",
    operation: SpanOperation.Verification,
    texts: { output: `${"x".repeat(SPLIT_BEFORE_PAIR)}😀${"y".repeat(10)}` },
  });
  const parts = records.flatMap((record) =>
    record.kind === RecordKind.Text ? [record.text] : [],
  );
  assert.equal(parts.length, TWO_PARTS);
  assert.ok(parts.every((part) => part.isWellFormed()));
});

test("a tracer fault is counted and never thrown", () => {
  const scripted = scriptedTrace();
  const { records, spans } = scripted;
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  scripted.emit({
    type: AgentEventType.ToolStart,
    toolCallId: "",
    name: "bash",
    entryId: entryIdOf(1),
  });
  reply(scripted, { role: "assistant", content: [] });
  assert.doesNotThrow(() => scripted.emit(turnEnd("stop")));
  assert.equal(spans.faultCount(), ONE_FAULT);
  assert.equal(
    spanRecords(records).filter(
      (record) => record.operation === SpanOperation.Tool,
    ).length,
    NO_TOOL_SPANS,
  );
});

test("the tracer sends each entry once, in order, from sequence 1", () => {
  const scripted = scriptedTrace();
  const { records, spans } = scripted;
  scripted.append();
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  scripted.append();
  scripted.append();
  const sent = entryRecords(records);
  assert.deepEqual(
    sent.map((record) => record.sequence),
    [1, 2, 3],
  );
  assert.deepEqual(
    sent.map((record) => record.entry_id),
    ["00000001", "00000002", "00000003"],
  );
  assert.equal(sent[0]?.session_id, SESSION_ID);
  assert.equal(sent[0]?.trace_id, CLAIM.trace_id);
  assert.equal(spans.faultCount(), NO_SENT);
});

test("the returned function answers the count of the sent entries and sends no entry after it", () => {
  const scripted = scriptedTrace();
  const { records } = scripted;
  scripted.append();
  scripted.append();
  assert.equal(entryRecords(records).length, TWO_ENTRIES);
  assert.equal(scripted.stop(), TWO_ENTRIES);
  scripted.append();
  assert.equal(entryRecords(records).length, TWO_ENTRIES);
  assert.equal(scripted.stop(), TWO_ENTRIES);
});

test("the returned function ends the open tool and turn with Error and stopped, once", () => {
  const scripted = scriptedTrace();
  const { records } = scripted;
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  scripted.emit({
    type: AgentEventType.ToolStart,
    toolCallId: "call_1",
    name: "bash",
    entryId: entryIdOf(1),
  });
  assert.equal(scripted.stop(), NO_SENT);
  const ends = spanRecords(records).filter((record) => record.end_time);
  assert.deepEqual(
    ends.map((record) => record.operation),
    [SpanOperation.Tool, SpanOperation.Turn],
  );
  for (const end of ends) {
    assert.equal(end.status, SpanStatus.Error);
    assert.equal(end.attributes?.["error.type"], AgentErrorType.Stopped);
  }
  const written = records.length;
  scripted.append();
  assert.equal(scripted.stop(), NO_SENT);
  assert.equal(records.length, written);
});

test("a stop during a tool call ends the turn with stopped and the usage of its finished reply", () => {
  const scripted = scriptedTrace();
  const { records } = scripted;
  scripted.emit({ type: AgentEventType.TurnStart, turn: 1 });
  const entryId = reply(scripted, assistantMessage({ stopReason: "toolUse" }));
  scripted.emit({
    type: AgentEventType.ToolStart,
    toolCallId: TOOL_CALL,
    name: "bash",
    entryId,
  });
  scripted.stop();
  const tool = endOf(records, SpanOperation.Tool);
  assert.equal(tool?.status, SpanStatus.Error);
  assert.deepEqual(tool?.attributes, { "error.type": AgentErrorType.Stopped });
  const turn = endOf(records, SpanOperation.Turn);
  assert.equal(turn?.status, SpanStatus.Error);
  assert.equal(turn?.attributes?.["error.type"], AgentErrorType.Stopped);
  assert.equal(
    turn?.attributes?.["gen_ai.usage.input_tokens"],
    INPUT_TOKENS + CACHE_READ + CACHE_WRITE,
  );
  assert.equal(turn?.attributes?.["gen_ai.usage.output_tokens"], OUTPUT_TOKENS);
  assert.equal(
    turn?.attributes?.["gen_ai.usage.cache_read.input_tokens"],
    CACHE_READ,
  );
  assert.equal(
    turn?.attributes?.["gen_ai.usage.cache_creation.input_tokens"],
    CACHE_WRITE,
  );
  assert.equal(turn?.attributes?.["kanthord.usage.cost_usd"], COST_USD);
});

test("an entry with an invalid identity is skipped and counted as a fault", () => {
  const scripted = scriptedTrace();
  const { records, spans } = scripted;
  scripted.append({ id: "BAD ID" });
  scripted.append({ parentId: null });
  assert.deepEqual(
    entryRecords(records).map((record) => record.sequence),
    [2],
  );
  assert.equal(spans.faultCount(), ONE_FAULT);
});
