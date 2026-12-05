import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writePrivate } from "../../kernel/files.ts";
import { temporary } from "../../kernel/test-support.ts";
import { Intent } from "../../mission/contract.ts";
import { startTestSshd } from "../../repository/sshd-test-support.ts";
import { ClaimState, type ExecutionRecord } from "../../scheduler/contract.ts";
import type { SessionEntry, Span } from "../../tracking/contract.ts";
import { InstancePlacement } from "../../worker/contract.ts";
import {
  llmStub,
  type StubSelectedTurn,
} from "../cli/e2e-llm-stub-test-support.ts";
import { until } from "./cli-test-support.ts";
import {
  startStubServer,
  type StubServer,
  TEST_TIMEOUT_MS,
} from "./e2e-environment-agent-test-support.ts";
import { repositoryFixture } from "./e2e-repository-fixture-test-support.ts";

const SUCCESS_EXIT = 0;
const FIRST_REVISION = 1;
const SCRIPTED_WORD = "done ";
const SCRIPTED_TEXT_BYTES = 70000;
const SCRIPTED_TEXT = SCRIPTED_WORD.repeat(
  SCRIPTED_TEXT_BYTES / SCRIPTED_WORD.length,
);
const FIRST_REQUEST = 0;
const SESSION_SPAN = "agent.session";
const MESSAGE_ENTRY = "message";
const SESSION_FILE_SUFFIX = ".jsonl";
const HELLO_COMMAND = "printf hello > hello.txt";

interface Page<T> {
  items: T[];
}

async function read<T>(server: StubServer, args: string[]): Promise<T> {
  const result = await server.cli(args);
  assert.equal(
    result.code,
    SUCCESS_EXIT,
    `${args.join(" ")}: ${result.stderr}`,
  );
  return JSON.parse(result.stdout) as T;
}

function scriptedTurns(): (body: unknown) => StubSelectedTurn {
  let request = FIRST_REQUEST;
  return () =>
    request++ === FIRST_REQUEST
      ? {
          kind: "tool_calls",
          calls: [{ name: "bash", args: { command: HELLO_COMMAND } }],
        }
      : { kind: "text", text: SCRIPTED_TEXT };
}

async function implementNode(
  t: TestContext,
  server: StubServer,
): Promise<string> {
  const mission = await read<{ id: string }>(server, [
    "mission",
    "get",
    server.projectId,
  ]);
  const file = join(temporary(t), "implement.json");
  writePrivate(
    file,
    JSON.stringify({
      filename: "implement-1.md",
      content: {
        name: "Greetings",
        requirement: "Write hello.txt",
        criterion: "hello.txt exists",
        verifications: ["test -f hello.txt"],
        bindings: [server.repositoryBindingId],
        intent: Intent.Implement,
      },
      tasks: [],
      reason: "plan",
      expected_mission_version: FIRST_REVISION,
    }),
  );
  const created = await read<{ revisions: { node_id: string }[] }>(server, [
    "mission",
    "node",
    "create",
    mission.id,
    "--file",
    file,
  ]);
  return created.revisions[0]!.node_id;
}

async function finishedExecution(
  t: TestContext,
  server: StubServer,
  nodeId: string,
): Promise<ExecutionRecord> {
  const page = await until(
    () =>
      read<Page<ExecutionRecord>>(server, [
        "scheduler",
        "execution",
        "list",
        server.projectId,
        "--node",
        nodeId,
      ]),
    (listed) =>
      listed.items.some((item) => item.claim_state === ClaimState.Finished),
    t.signal,
  );
  return page.items.find((item) => item.claim_state === ClaimState.Finished)!;
}

async function cutEntry(
  t: TestContext,
  server: StubServer,
  traceId: string,
  sessionId: string,
): Promise<SessionEntry> {
  const page = await until(
    () =>
      read<Page<SessionEntry>>(server, [
        "tracking",
        "session",
        "entry",
        "list",
        traceId,
        sessionId,
      ]),
    (listed) =>
      listed.items.some(
        (item) => item.entry_type === MESSAGE_ENTRY && item.truncated,
      ),
    t.signal,
  );
  return page.items.find(
    (item) => item.entry_type === MESSAGE_ENTRY && item.truncated,
  )!;
}

function sessionFileLine(
  server: StubServer,
  execution: ExecutionRecord,
  entry: SessionEntry,
): unknown {
  const name = readdirSync(server.stateDirectory, { recursive: true })
    .map(String)
    .find(
      (path) =>
        path.includes(execution.execution_id) &&
        path.endsWith(`_${entry.session_id}${SESSION_FILE_SUFFIX}`),
    );
  assert.ok(name);
  const lines = readFileSync(join(server.stateDirectory, name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id?: string });
  return lines.find((line) => line.id === entry.entry_id);
}

test(
  "L6-AC1: the full-entry read gives the entry of the pi session file",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [], "", { responder: scriptedTurns() });
    const sshd = await startTestSshd(t);
    const root = temporary(t);
    await repositoryFixture(t, sshd, root);
    const server = await startStubServer(t, root, {
      stub,
      sshd,
      placement: InstancePlacement.Server,
    });
    const nodeId = await implementNode(t, server);
    const execution = await finishedExecution(t, server, nodeId);
    const spans = await read<Page<Span>>(server, [
      "tracking",
      "span",
      "list",
      execution.trace_id,
    ]);
    const session = spans.items.find((span) => span.operation === SESSION_SPAN);
    assert.ok(session);
    const cut = await cutEntry(t, server, execution.trace_id, session.span_id);
    assert.ok(!JSON.stringify(cut.entry).includes(SCRIPTED_TEXT));
    const full = await read<SessionEntry>(server, [
      "tracking",
      "session",
      "entry",
      "get",
      execution.trace_id,
      session.span_id,
      cut.entry_id,
      "--full",
    ]);
    assert.equal(full.truncated, false);
    assert.ok(JSON.stringify(full.entry).includes(SCRIPTED_TEXT));
    assert.deepEqual(full.entry, sessionFileLine(server, execution, cut));
  },
);
