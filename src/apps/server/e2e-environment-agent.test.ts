import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { REDACTION_LOG_MESSAGE } from "../../agent/redaction.ts";
import { startTestSshd } from "../../repository/sshd-test-support.ts";
import {
  type LlmStub,
  llmStub,
  type StubTurn,
} from "../cli/e2e-llm-stub-test-support.ts";
import {
  type AgentServer,
  K,
  podmanLines,
  PROBE_NAME_PREFIX,
  runSessionDirectories,
  settledSession,
  startAgentServer,
  TEST_TIMEOUT_MS,
} from "./e2e-environment-agent-test-support.ts";

const SESSION_FAILED = "project.onboarding.session_failed";
const SESSION_PREFIX = "env_session";
const PROBE_TOOL = "probe";
const BAD_REQUEST = 400;
const SINGLE = 1;
const PAIR = 2;
const FUNCTION_CALL = "function_call";
const FUNCTION_CALL_OUTPUT = "function_call_output";
const BAD_REQUEST_MARKER = "400";

interface InputItem {
  type?: string;
  name?: string;
  call_id?: string;
}

interface Variant {
  server: AgentServer;
  stub: LlmStub;
}
const SUCCESS_EXIT = 0;

async function runVariant(
  t: TestContext,
  turns: StubTurn[],
  fixedStatus?: { status: number; body: string },
): Promise<Variant> {
  const stub = await llmStub(
    t,
    turns,
    "",
    fixedStatus === undefined ? {} : { fixedStatus },
  );
  const server = await startAgentServer(t, stub, await startTestSshd(t));
  const item = await settledSession(t, server, stub);
  const shown = await server.cli([
    "project",
    "environment",
    "show",
    server.projectId,
    item.binding_id,
  ]);
  assert.equal(shown.code, SUCCESS_EXIT, shown.stderr);
  assert.ok(!server.serverOutput().includes(K));
  for (const output of server.cliOutputs) assert.ok(!output.includes(K));
  assert.deepEqual(runSessionDirectories(server), []);
  return { server, stub };
}

function inputItems(stub: LlmStub, index: number): InputItem[] {
  return (stub.requests[index]!.body as { input: InputItem[] }).input;
}

function linesWith(server: AgentServer, message: string) {
  return server.serverLines().filter((line) => line.msg === message);
}

test(
  "L1 AC20 variant 1: an env@1 assistant text that holds K reaches no server output, and the server logs one redaction line",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const { server, stub } = await runVariant(t, [
      { kind: "text", text: `The key is ${K}` },
    ]);
    assert.equal(stub.requests.length, SINGLE);
    const redacted = linesWith(server, REDACTION_LOG_MESSAGE);
    assert.equal(redacted.length, SINGLE);
    assert.ok(String(redacted[0]!.session_id).startsWith(SESSION_PREFIX));
  },
);

test(
  "L1 AC20 variant 2: a provider error that holds K reaches no server output, and the session failure text holds no K",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const { server, stub } = await runVariant(t, [], {
      status: BAD_REQUEST,
      body: JSON.stringify({ error: { message: `invalid key ${K}` } }),
    });
    const failed = linesWith(server, SESSION_FAILED);
    assert.equal(stub.requests.length, SINGLE);
    assert.equal(failed.length, SINGLE);
    const err = JSON.stringify(failed[0]!.err ?? "");
    assert.ok(err.includes(BAD_REQUEST_MARKER), err);
    assert.ok(!err.includes(K));
  },
);

test(
  "L1 AC20 variant 3: a probe input that holds K runs no probe command and reaches no container runtime argument",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const { server, stub } = await runVariant(t, [
      {
        kind: "tool_calls",
        calls: [{ name: PROBE_TOOL, args: { command: `command -v ${K}` } }],
      },
      { kind: "text", text: "done" },
    ]);
    assert.equal(stub.requests.length, PAIR);
    const items = inputItems(stub, SINGLE);
    const call = items.find(
      (item) => item.type === FUNCTION_CALL && item.name === PROBE_TOOL,
    );
    assert.ok(call?.call_id);
    assert.ok(
      items.some(
        (item) =>
          item.type === FUNCTION_CALL_OUTPUT && item.call_id === call.call_id,
      ),
    );
    const lines = podmanLines(server);
    assert.ok(lines.length);
    assert.ok(!lines.some((line) => line.includes(K)));
    assert.ok(!lines.some((line) => line.includes(PROBE_NAME_PREFIX)));
  },
);
