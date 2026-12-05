import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Diagnostic } from "../../kernel/errors.ts";
import { temporary } from "../../kernel/test-support.ts";
import { ExitCode } from "./constants.ts";
import { parseWait, resultLine } from "./run-worker.ts";
import { type CliResult, runInProcess } from "./test-support.ts";

const TOKEN_CODE = "cli.run.worker.token";
const CONFIG_CODE = "cli.run.worker.config";
const OPTION_INVALID_CODE = "cli.run.worker.option_invalid";
const DUPLICATE_CODE = "cli.option.duplicate";
const UNREACHABLE_ENDPOINT = "http://127.0.0.1:1";
const HELP_OPTIONS = ["--instance", "--endpoint", "--wait"];
const SECOND_MS = 1000;
const DAY_MS = 86400000;
const NO_WAIT_MS = 0;
const NO_OUTPUT = "";
const OPTION_ROW = "option";
const WAIT_OPTION = "--wait";

function run(t: TestContext, args: string[]): Promise<CliResult> {
  return runInProcess(args, {
    XDG_CONFIG_HOME: temporary(t),
    XDG_DATA_HOME: temporary(t),
    XDG_STATE_HOME: temporary(t),
  });
}

function runWorker(t: TestContext, args: string[]): Promise<CliResult> {
  return run(t, ["run", "worker", "--endpoint", UNREACHABLE_ENDPOINT, ...args]);
}

function firstLine(result: CliResult): string {
  return result.stderr.split("\n")[0]!;
}

test("U12: kanthord run --help lists agent and worker", async (t) => {
  const result = await run(t, ["run", "--help"]);
  assert.equal(result.code, ExitCode.Success);
  assert.match(result.stdout, /^\s+agent\b/m);
  assert.match(result.stdout, /^\s+worker\b/m);
});

test("U16: run worker refuses --token before each other check and before a request", async (t) => {
  const result = await runWorker(t, ["--token", "value", "--wait", "25h"]);
  assert.equal(result.code, ExitCode.Failure);
  assert.ok(firstLine(result).startsWith(`${TOKEN_CODE}:`));
  assert.match(result.stderr, /^option: --token$/m);
  assert.equal(result.stdout, NO_OUTPUT);
});

test("L5-U1: run worker refuses --config", async (t) => {
  const result = await runWorker(t, ["--config", "kanthord.yaml"]);
  assert.equal(result.code, ExitCode.Failure);
  assert.ok(firstLine(result).startsWith(`${CONFIG_CODE}:`));
  assert.match(result.stderr, /^option: --config$/m);
  assert.equal(result.stdout, NO_OUTPUT);
});

test("L5-U2: --wait accepts 0 and a duration up to 24h", () => {
  assert.equal(parseWait(undefined), NO_WAIT_MS);
  assert.equal(parseWait("0"), NO_WAIT_MS);
  assert.equal(parseWait("1s"), SECOND_MS);
  assert.equal(parseWait("24h"), DAY_MS);
  assert.equal(parseWait("1440m"), DAY_MS);
  assert.equal(parseWait("86400s"), DAY_MS);
});

test("L5-U2: --wait refuses each other value with cli.run.worker.option_invalid", async (t) => {
  for (const value of ["25h", "86401s", "0s", "-1s", "1.5h", "10", "1d", ""])
    assert.throws(
      () => parseWait(value),
      (error: unknown) =>
        error instanceof Diagnostic &&
        error.code === OPTION_INVALID_CODE &&
        error.fields.some(
          ([name, field]) => name === OPTION_ROW && field === WAIT_OPTION,
        ),
      value,
    );
  const result = await runWorker(t, ["--wait", "25h"]);
  assert.equal(result.code, ExitCode.Failure);
  assert.ok(firstLine(result).startsWith(`${OPTION_INVALID_CODE}:`));
  assert.match(result.stderr, /^option: --wait$/m);
});

test("run worker refuses a repeated single-value option", async (t) => {
  const result = await runWorker(t, ["--wait", "0", "--wait", "0"]);
  assert.equal(result.code, ExitCode.Failure);
  assert.ok(firstLine(result).startsWith(`${DUPLICATE_CODE}:`));
  assert.match(result.stderr, /^option: --wait$/m);
});

test("run worker help lists each option and no --token or --config", async (t) => {
  const result = await run(t, ["run", "worker", "--help"]);
  assert.equal(result.code, ExitCode.Success);
  for (const option of HELP_OPTIONS) assert.ok(result.stdout.includes(option));
  assert.ok(!result.stdout.includes("--token"));
  assert.ok(!result.stdout.includes("--config"));
});

test("the result line holds the result fields in order and no failure or exit", () => {
  const line = resultLine({
    end: "no_work",
    instance: "laptop",
    worker: "coder@1",
    execution_id: null,
    reason: null,
    code: null,
    deregistered: true,
    duration_ms: 12,
    failure: new Diagnostic("worker.stop.test_failure", "test failure"),
    exit: 6,
  });
  assert.ok(line.endsWith("\n"));
  assert.deepEqual(Object.keys(JSON.parse(line)), [
    "end",
    "instance",
    "worker",
    "execution_id",
    "reason",
    "code",
    "deregistered",
    "duration_ms",
  ]);
});
