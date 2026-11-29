import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { ExitCode } from "./constants.ts";
import { llmStub } from "./e2e-llm-stub-test-support.ts";
import {
  BIN_PATH,
  buildFixtures,
  cliEnvironment,
  type CliResult,
  pollUntilCount,
  resetFixturesAuth,
  runAgentArguments,
  TEST_TIMEOUT_MS,
} from "./e2e-run-agent-test-support.ts";

const DARWIN = "darwin";
const DONE_TEXT = "done";
const HOLD_MS = 4000;
const FIRST_REQUEST = 1;
const RESTART_ENTRY = "KANTHORD_RUN_AGENT_RESTARTED=1";
const M31 = "M31MarkerForL2Ac23AmbientName";
const M33 = "M33MarkerForL2Ac23UnlistedName";

interface HeldRun {
  result: CliResult;
  pid: number;
  startEnvironment: string;
  command: string;
  X: string;
  H: string;
}

function startEnvironmentOf(pid: number): string {
  if (process.platform === DARWIN)
    return execFileSync("ps", ["-E", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    });
  return readFileSync(`/proc/${pid}/environ`, "utf8").replaceAll("\0", "\n");
}

function commandOf(pid: number): string {
  return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
    encoding: "utf8",
  }).trim();
}

async function runAndReadStartEnvironment(
  t: TestContext,
  extraEnv: Record<string, string>,
): Promise<HeldRun> {
  const placeholder = await llmStub(t, [], "");
  const fixtures = await buildFixtures(t, placeholder.baseUrl);
  const stub = await llmStub(
    t,
    [{ kind: "text", text: DONE_TEXT, delayMs: HOLD_MS }],
    fixtures.TEST,
  );
  resetFixturesAuth(fixtures, stub.baseUrl);
  const options = { extraEnv, signal: t.signal };
  const child = spawn(
    process.execPath,
    [BIN_PATH, ...runAgentArguments(fixtures, options)],
    { env: cliEnvironment(fixtures, options), signal: t.signal },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end();
  const closed = once(child, "close");
  const pid = child.pid!;
  await pollUntilCount(() => stub.requests.length, FIRST_REQUEST, t.signal);
  const startEnvironment = startEnvironmentOf(pid);
  const command = commandOf(pid);
  const [status] = (await closed) as [number | null];
  return {
    result: { status, stdout, stderr },
    pid,
    startEnvironment,
    command,
    X: fixtures.X,
    H: fixtures.H,
  };
}

function assertReducedStart(run: HeldRun, marker: string): void {
  assert.equal(run.result.status, ExitCode.Success, run.result.stderr);
  assert.ok(run.startEnvironment.includes(`XDG_STATE_HOME=${run.X}`));
  assert.ok(run.startEnvironment.includes(`HOME=${run.H}`));
  assert.ok(run.startEnvironment.includes(RESTART_ENTRY));
  assert.ok(!run.startEnvironment.includes(marker));
  assert.ok(run.command.includes(`${BIN_PATH} run agent swe@1`), run.command);
}

test(
  "L2-AC23 variant 1: a name of the ambient removal list is absent from the start environment",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const run = await runAndReadStartEnvironment(t, {
      AWS_SECRET_ACCESS_KEY: M31,
    });
    assertReducedStart(run, M31);
  },
);

test(
  "L2-AC23 variant 2: a name of no list is absent from the start environment",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const run = await runAndReadStartEnvironment(t, { UNLISTED_TOKEN: M33 });
    assertReducedStart(run, M33);
  },
);
