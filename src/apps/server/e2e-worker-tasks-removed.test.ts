import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { errorSchema } from "../../kernel/errors.ts";
import { HttpStatus } from "../../kernel/http.ts";
import { temporary } from "../../kernel/test-support.ts";
import {
  BIN_PATH,
  DIST_MAIN,
  freePort,
  kanthordProcess,
  LOOPBACK,
  PRIVATE_MODE,
  serverConfigFile,
  serveSlot,
  startServe,
  TEST_TIMEOUT_MS,
  untilStarted,
} from "./e2e-environment-agent-test-support.ts";

const STDIN_TEXT = "K";
const SHELL = "/bin/sh";
const STDIN_REST_DESCRIPTOR = 3;
const RELAY_SCRIPT = '"$@"; code=$?; cat >&3; exit $code';
const FAILURE_EXIT = 1;
const SUCCESS_EXIT = 0;
const UNKNOWN_TASKS_LINE = "error: unknown command 'tasks'";
const EXECUTION_ID = "exe_1";
const SEED_ROUTE = `/api/worker/execution/${EXECUTION_ID}/seed`;
const NOT_FOUND_CODE = "gateway.routing.not_found";
const CATALOG_ROUTE = "/api/worker/catalog";
const CLIENT_FILE = "cli.yaml";
const NO_OUTPUT = "";
const FIRST_LINE = 0;
const LINE_BREAK = "\n";

interface TasksCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  stdinRest: string;
}

function assertBuilt(): void {
  assert.ok(
    existsSync(DIST_MAIN),
    "dist/main.js is absent; run pnpm run build",
  );
}

function runTasksCommand(
  directory: string,
  args: string[],
): Promise<TasksCommandResult> {
  const child = spawn(
    SHELL,
    ["-c", RELAY_SCRIPT, SHELL, process.execPath, BIN_PATH, ...args],
    {
      cwd: directory,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: directory,
        NODE_COMPILE_CACHE: undefined,
        KANTHORD_CONFIG: undefined,
        KANTHORD_ENDPOINT: undefined,
        KANTHORD_TOKEN: undefined,
      },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    },
  );
  const result = { stdout: NO_OUTPUT, stderr: NO_OUTPUT, stdinRest: NO_OUTPUT };
  const collect = (
    stream: NodeJS.ReadableStream,
    key: keyof typeof result,
  ): void => {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      result[key] += chunk;
    });
  };
  collect(child.stdout, "stdout");
  collect(child.stderr, "stderr");
  collect(
    child.stdio[STDIN_REST_DESCRIPTOR] as NodeJS.ReadableStream,
    "stdinRest",
  );
  child.stdin.end(STDIN_TEXT);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, ...result }));
  });
}

test("L1 AC28: the built kanthord refuses worker tasks run, seed and compare as an unknown command and reads no byte of standard input", async (t) => {
  assertBuilt();
  const directory = temporary(t);
  const seedFolder = temporary(t);
  const commands = [
    [
      "worker",
      "tasks",
      "run",
      seedFolder,
      "--credential-stdin",
      "--tree",
      `a=${directory}`,
    ],
    [
      "worker",
      "tasks",
      "seed",
      EXECUTION_ID,
      "--output",
      join(directory, "out"),
    ],
    ["worker", "tasks", "compare", join(directory, "a"), join(directory, "b")],
  ];
  for (const args of commands) {
    const result = await runTasksCommand(directory, args);
    const label = args.join(" ");
    assert.equal(result.code, FAILURE_EXIT, label);
    assert.equal(
      result.stderr.split(LINE_BREAK)[FIRST_LINE],
      UNKNOWN_TASKS_LINE,
      label,
    );
    assert.equal(result.stdout, NO_OUTPUT, label);
    assert.equal(result.stdinRest, STDIN_TEXT, label);
    assert.deepEqual(readdirSync(directory), [], label);
    assert.deepEqual(readdirSync(seedFolder), [], label);
  }
});

async function humanToken(
  root: string,
  configPath: string,
  endpoint: string,
): Promise<string> {
  const clientFile = join(root, "files", CLIENT_FILE);
  const generated = await kanthordProcess(
    [
      "auth",
      "jwt",
      "generate",
      "--config",
      configPath,
      "--output",
      clientFile,
      "--endpoint",
      endpoint,
    ],
    {
      ...process.env,
      XDG_CONFIG_HOME: join(root, "client"),
      KANTHORD_CONFIG: undefined,
      KANTHORD_ENDPOINT: undefined,
      KANTHORD_TOKEN: undefined,
    },
  );
  assert.equal(generated.code, SUCCESS_EXIT, generated.stderr);
  const { token } = parse(readFileSync(clientFile, "utf8")) as {
    token: string;
  };
  assert.ok(token);
  return token;
}

test(
  "L1 AC29: kanthord serve answers the seed route of an execution with 404 gateway.routing.not_found for a human token that the catalog route accepts",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    assertBuilt();
    const slot = serveSlot(t);
    const root = temporary(t);
    for (const directory of [
      "files",
      "client",
      "config/kanthord",
      "data/kanthord",
      "state/kanthord",
      "cache",
      "home",
    ])
      mkdirSync(join(root, directory), { recursive: true, mode: PRIVATE_MODE });
    const port = await freePort();
    const configPath = join(root, "kanthord.yaml");
    serverConfigFile(configPath, port);
    const { child, output } = startServe(slot, {
      ...process.env,
      KANTHORD_CONFIG: configPath,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_CACHE_HOME: join(root, "cache"),
      HOME: join(root, "home"),
      KANTHORD_ENDPOINT: undefined,
      KANTHORD_TOKEN: undefined,
    });
    await untilStarted(t, child, output);
    const endpoint = `http://${LOOPBACK}:${port}`;
    const token = await humanToken(root, configPath, endpoint);
    const headers = { Authorization: `Bearer ${token}` };
    const control = await fetch(`${endpoint}${CATALOG_ROUTE}`, {
      headers,
      signal: t.signal,
    });
    assert.equal(control.status, HttpStatus.OK, await control.text());
    const response = await fetch(`${endpoint}${SEED_ROUTE}`, {
      headers,
      signal: t.signal,
    });
    assert.equal(response.status, HttpStatus.NotFound);
    assert.equal(
      errorSchema.parse(await response.json()).error.code,
      NOT_FOUND_CODE,
    );
  },
);
