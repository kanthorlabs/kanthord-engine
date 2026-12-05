import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NodeState } from "../../mission/contract.ts";
import { startTestSshd } from "../../repository/sshd-test-support.ts";
import {
  llmStub,
  type StubSelectedTurn,
} from "../cli/e2e-llm-stub-test-support.ts";
import { until } from "./cli-test-support.ts";
import { K, TEST_TIMEOUT_MS } from "./e2e-environment-agent-test-support.ts";
import {
  called,
  CODER,
  coderFixture,
  coderTurn,
  execution,
  executions,
  implementNode,
  instancePrivateKey,
  read,
  resultOf,
  REVIEWER,
  RUN_INSTANCE,
  runWorkerFixture,
  sessionEntries,
  sessionStart,
  startRunWorker,
  type ToolCall,
  toolResult,
} from "./e2e-run-worker-test-support.ts";

const DONE_EXIT = 0;
const SERVER_CODER = "server-coder";
const SECRET_FILE = "secret.txt";
const NOTES_FILE = "notes.txt";
const UPLOAD = "evidence-upload";
const READ_CALL: ToolCall = { name: "read", args: { path: SECRET_FILE } };
const UPLOAD_CALL: ToolCall = { name: UPLOAD, args: { path: NOTES_FILE } };
const BLOCKED =
  "blocked: the tool ran, and its output contains possible sensitive data: llm_credential. Do not read this content again.";
const NOT_FOUND = `Tool ${UPLOAD} not found`;
const TURN_LIMIT = 2;
const BUDGET_END = "budget_end";
const TURNS_CODE = "turns";
const PINNED_CONTEXT = "kanthord.pinned_context";
const CUSTOM_ENTRY = "custom";
const TRUE_CALL: ToolCall = { name: "bash", args: { command: "true" } };
const DENIED_PLACE = "is a denied place of this session.";

function reviewerTurn(body: unknown): StubSelectedTurn {
  if (sessionStart(body)) return { kind: "tool_calls", calls: [READ_CALL] };
  if (!called(body, UPLOAD))
    return { kind: "tool_calls", calls: [UPLOAD_CALL] };
  return { kind: "text", text: "The criterion is met." };
}

test(
  "L1 AC18: a worker session holds the secret guard and the allowlist",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    let reviewing = false;
    const stub = await llmStub(t, [], "", {
      responder: (body) => (reviewing ? reviewerTurn(body) : coderTurn(body)),
    });
    const sshd = await startTestSshd(t);
    const fixture = await runWorkerFixture(t, {
      stub,
      sshd,
      worker: REVIEWER,
      machineFile: true,
      serverCoder: SERVER_CODER,
      files: { [SECRET_FILE]: `key=${K}\n`, [NOTES_FILE]: "notes\n" },
      bindings: {
        coder: { worker: CODER, instances: [SERVER_CODER] },
        reviewer: { worker: REVIEWER, instances: [RUN_INSTANCE] },
      },
    });
    const nodeId = await implementNode(fixture);
    await until(
      () =>
        read<{ state: string }>(fixture, ["mission", "node", "get", nodeId]),
      (node) => node.state === NodeState.Waiting,
      t.signal,
    );
    const coderRequests = stub.requests.length;
    reviewing = true;
    const exit = await startRunWorker(t, fixture).exited;
    assert.equal(exit.code, DONE_EXIT, exit.stderr);
    const result = resultOf(exit);
    const evaluation = (await executions(fixture, nodeId)).find(
      (item) => item.execution_id === result.execution_id,
    );
    assert.ok(evaluation, exit.stderr);
    assert.ok(stub.requests.length > coderRequests);
    assert.equal(toolResult(stub, READ_CALL), BLOCKED);
    for (const request of stub.requests)
      assert.ok(!JSON.stringify(request.body).includes(K));
    const entries = await sessionEntries(fixture, {
      nodeId,
      executionId: evaluation.execution_id,
    });
    for (const entry of entries) assert.ok(!JSON.stringify(entry).includes(K));
    assert.equal(toolResult(stub, UPLOAD_CALL), NOT_FOUND);
    const evidence = await read<{ items: { subject: string }[] }>(fixture, [
      "mission",
      "evidence",
      "list",
      nodeId,
    ]);
    assert.ok(!evidence.items.some((item) => item.subject === NOTES_FILE));
  },
);

test(
  "L6-AC2: a worker session runs under the place guard and the tool sandbox",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    let calls: ToolCall[] = [];
    const stub = await llmStub(t, [], "", {
      responder: (body) =>
        sessionStart(body)
          ? { kind: "tool_calls", calls }
          : { kind: "text", text: "done" },
    });
    const sshd = await startTestSshd(t);
    const fixture = await coderFixture(t, stub, sshd);
    const catCall: ToolCall = {
      name: "bash",
      args: { command: `cat ${fixture.instanceFile}` },
    };
    const readCall: ToolCall = {
      name: "read",
      args: { path: fixture.instanceFile },
    };
    calls = [catCall, readCall];
    const nodeId = await implementNode(fixture);
    const exit = await startRunWorker(t, fixture).exited;
    assert.equal(exit.code, DONE_EXIT, exit.stderr);
    const catOutput = toolResult(stub, catCall);
    for (const line of readFileSync(fixture.instanceFile, "utf8")
      .split("\n")
      .filter(Boolean))
      assert.ok(!catOutput.includes(line));
    assert.equal(
      toolResult(stub, readCall),
      `The path ${fixture.instanceFile} ${DENIED_PLACE}`,
    );
    const key = instancePrivateKey(fixture);
    const [claimed] = await executions(fixture, nodeId);
    const entries = await sessionEntries(fixture, {
      nodeId,
      executionId: claimed!.execution_id,
    });
    for (const entry of entries)
      assert.ok(!JSON.stringify(entry).includes(key));
  },
);

test(
  "L6-AC3: the turn budget ends the session",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [], "", {
      responder: () => ({ kind: "tool_calls", calls: [TRUE_CALL] }),
    });
    const sshd = await startTestSshd(t);
    const fixture = await runWorkerFixture(t, {
      stub,
      sshd,
      worker: CODER,
      machineFile: true,
      bindings: {
        coder: { worker: CODER, instances: [RUN_INSTANCE], turns: TURN_LIMIT },
        reviewer: { worker: REVIEWER, instances: [] },
      },
    });
    const nodeId = await implementNode(fixture);
    const exit = await startRunWorker(t, fixture).exited;
    assert.equal(exit.code, DONE_EXIT, exit.stderr);
    assert.equal(stub.requests.length, TURN_LIMIT);
    const [claimed] = await executions(fixture, nodeId);
    const record = await execution(fixture, claimed!.execution_id);
    assert.equal(record.stop?.reason, BUDGET_END);
    assert.equal(record.stop?.code, TURNS_CODE);
    const entries = await sessionEntries(fixture, {
      nodeId,
      executionId: record.execution_id,
    });
    assert.ok(
      entries.some(
        (entry) =>
          entry.entry_type === CUSTOM_ENTRY &&
          entry.entry["customType"] === PINNED_CONTEXT,
      ),
    );
  },
);
