import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { simpleGit } from "simple-git";
import { background } from "../../kernel/context.ts";
import { hostEnvironment, temporary } from "../../kernel/test-support.ts";
import { createIdentity } from "../../kernel/identity.ts";
import { digest } from "../../kernel/json.ts";
import { EnvironmentSource } from "../../kernel/devcontainer.ts";
import {
  EnvironmentFailure,
  STOP_DETAIL_MAX_LENGTH,
} from "../../scheduler/contract.ts";
import type { ExecutionEnvironment } from "../contract.ts";
import { EndReason, ExecutionStop } from "./execution-run.ts";
import {
  BaseHead,
  runSetup,
  type SetupCheckout,
  SetupEnd,
  setupEntries,
  setUpHeads,
  type SetupInput,
  setupStop,
} from "./environment-setup.ts";
import { commitOf, headCommit } from "./local-git.ts";
import { validRoots } from "./setup-record.ts";
import { VerificationClass } from "./verification.ts";
import {
  bashSandbox,
  packageCacheEnvironment,
} from "../../agent/bash-sandbox.ts";
import { spawnedPids, survivingProcesses } from "../../agent/test-support.ts";
import { BASE_DIRECTORY, WorkspaceRoot } from "./workspace.ts";
import { PoolClass, repoKeyOf } from "./tree-pool.ts";

const env = hostEnvironment();
const IDENTITY = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.invalid",
];
const SETUP_MARKER = "setup-ran";
const FAILED_EXIT = 1;
const COMMAND_ABSENT_EXIT = 127;
const SETUP_OUTPUT = "update\ncreate\n";
const ONE_RUN = "run\n";
const UPDATE_ONLY = "update\n";
const NO_WRAPS = 0;
const PASS_EXIT = 0;
const TWO_RUNS = "run\nrun\n";
const MAGIC_PATH = ":lock";
const MAGIC_TEXT = "{}";
const ONE_CHILD = 1;
const LONG_OUTPUT_LINES = 500;
const CHANGED_FILE_COUNT = 120;
const SHORT_TOKEN_LENGTH = 31;
const PNPM_OK_EXIT = 0;
const NO_LENGTH = 0;
const DIGEST = "d".repeat(64);

async function commit(directory: string, path: string, content: string) {
  writeFileSync(join(directory, path), content);
  await simpleGit(directory).add(path);
  await simpleGit(directory).raw([...IDENTITY, "commit", "-m", path]);
}

async function repository(t: TestContext, files: Record<string, string>) {
  const root = temporary(t);
  const origin = join(root, "origin");
  mkdirSync(origin);
  await simpleGit(origin).raw(["init", "-b", "main"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(origin, path, ".."), { recursive: true });
    await commit(origin, path, content);
  }
  const checkout = join(root, "checkout");
  await simpleGit(root).clone(origin, checkout);
  await simpleGit(checkout).raw(["checkout", "-b", "kanthord/node"]);
  return { root, origin, checkout };
}

function setupCheckout(
  directory: string,
  environment: ExecutionEnvironment,
): SetupCheckout {
  return {
    directory,
    repository: {
      binding_id: createIdentity("binding"),
      name: "repo",
      strategy: { base_branch: "main" },
      environment,
    },
  };
}

function stored(document: Record<string, unknown>): ExecutionEnvironment {
  return { source: EnvironmentSource.Stored, document, digest: DIGEST };
}

const DISK_FREE_RATIO = 0.1;
const DISK_TOTAL_BYTES = 1000;

function device(freeBytes: number) {
  return async () => ({
    free_bytes: freeBytes,
    total_bytes: DISK_TOTAL_BYTES,
  });
}

function input(overrides: Partial<SetupInput> = {}): SetupInput {
  return {
    env,
    context: background,
    deadline: Date.now() + 30000,
    spans: null,
    diskFreeRatio: DISK_FREE_RATIO,
    freeDisk: device(DISK_TOTAL_BYTES),
    ...overrides,
  };
}

async function prepared(checkout: SetupCheckout, root: string) {
  const entries = await setupEntries(input(), [checkout]);
  const base = new BaseHead(
    input(),
    { directory: join(root, "base"), sandbox: null },
    entries,
  );
  const head = await headCommit(env, checkout.directory, background, 10000);
  return { entries, base, head };
}

function setupRecordPath(checkout: string): string {
  return join(checkout, ".git", "kanthord-setup.json");
}

function setupRecordText(checkout: string): string | null {
  const path = setupRecordPath(checkout);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function setupRecord(checkout: string): unknown {
  const text = setupRecordText(checkout);
  return text === null ? null : JSON.parse(text);
}

async function setUp(checkout: string, document: Record<string, unknown>) {
  return await runSetup(
    input(),
    await setupEntries(input(), [setupCheckout(checkout, stored(document))]),
  );
}

test("a clone with free disk above the limit runs its setup commands", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const entries = await setupEntries(input(), [
    setupCheckout(
      checkout,
      stored({ postCreateCommand: `touch ${SETUP_MARKER}` }),
    ),
  ]);
  const free = DISK_TOTAL_BYTES * DISK_FREE_RATIO + 1;
  assert.deepEqual(await runSetup(input({ freeDisk: device(free) }), entries), {
    end: SetupEnd.Pass,
  });
  assert.equal(existsSync(join(checkout, SETUP_MARKER)), true);
});

test("a clone with free disk equal to the limit runs its setup commands", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const entries = await setupEntries(input(), [
    setupCheckout(
      checkout,
      stored({ postCreateCommand: `touch ${SETUP_MARKER}` }),
    ),
  ]);
  const free = DISK_TOTAL_BYTES * DISK_FREE_RATIO;
  assert.deepEqual(await runSetup(input({ freeDisk: device(free) }), entries), {
    end: SetupEnd.Pass,
  });
  assert.equal(existsSync(join(checkout, SETUP_MARKER)), true);
});

test("a clone with free disk below the limit stops with disk_low before any setup command", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const entries = await setupEntries(input(), [
    setupCheckout(
      checkout,
      stored({ postCreateCommand: `touch ${SETUP_MARKER}` }),
    ),
  ]);
  const free = DISK_TOTAL_BYTES * DISK_FREE_RATIO - 1;
  await assert.rejects(
    runSetup(input({ freeDisk: device(free) }), entries),
    (error) => {
      assert.ok(error instanceof ExecutionStop);
      assert.equal(error.reason, EndReason.EnvironmentFailed);
      assert.equal(error.code, EnvironmentFailure.DiskLow);
      assert.deepEqual(JSON.parse(error.detail ?? ""), {
        free_bytes: free,
        total_bytes: DISK_TOTAL_BYTES,
        disk_free_ratio: DISK_FREE_RATIO,
        directory: checkout,
      });
      return true;
    },
  );
  assert.equal(existsSync(join(checkout, SETUP_MARKER)), false);
});

const ROOTS_SETUP = {
  postCreateCommand: "mkdir -p deps && echo x > deps/a && echo y > out.txt",
};
const KEPT_SETUP = {
  postCreateCommand: "test -e deps || (mkdir deps && echo x > deps/a)",
};
const NO_DEPS_SETUP = { postCreateCommand: "test ! -e deps" };
const NO_COMMAND_SETUP = {};
const PLAIN_SETUP = { postCreateCommand: "true" };
const TRACKED_TEXT = "tracked";

test("a passing setup records the paths that it creates as setup roots", async (t) => {
  const { checkout } = await repository(t, { ".gitignore": "*.log\n" });
  writeFileSync(join(checkout, "earlier.log"), "x");
  assert.deepEqual(await setUp(checkout, ROOTS_SETUP), {
    end: SetupEnd.Pass,
  });
  assert.deepEqual(setupRecord(checkout), {
    digest: digest(ROOTS_SETUP),
    roots: ["deps/", "out.txt"],
  });
});

test("a second setup keeps a recorded root that it does not create again", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  assert.deepEqual(await setUp(checkout, KEPT_SETUP), { end: SetupEnd.Pass });
  assert.deepEqual(await setUp(checkout, KEPT_SETUP), { end: SetupEnd.Pass });
  assert.deepEqual(setupRecord(checkout), {
    digest: digest(KEPT_SETUP),
    roots: ["deps/"],
  });
});

test("a setup on a changed environment removes the recorded roots before its commands", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  assert.deepEqual(await setUp(checkout, ROOTS_SETUP), { end: SetupEnd.Pass });
  assert.deepEqual(await setUp(checkout, NO_DEPS_SETUP), {
    end: SetupEnd.Pass,
  });
  assert.equal(existsSync(join(checkout, "out.txt")), false);
  assert.deepEqual(setupRecord(checkout), {
    digest: digest(NO_DEPS_SETUP),
    roots: [],
  });
});

test("a record with a root outside the checkout removes nothing outside the checkout", async (t) => {
  const { root, checkout } = await repository(t, { ".gitignore": "deps/\n" });
  const outside = join(root, "outside");
  writeFileSync(outside, "x");
  mkdirSync(join(checkout, "deps"));
  writeFileSync(join(checkout, "deps", "a"), "x");
  writeFileSync(
    setupRecordPath(checkout),
    JSON.stringify({ digest: "earlier", roots: ["../outside", "deps/"] }),
  );
  assert.deepEqual(await setUp(checkout, NO_COMMAND_SETUP), {
    end: SetupEnd.Pass,
  });
  assert.equal(existsSync(outside), true);
  assert.equal(existsSync(join(checkout, "deps")), false);
  assert.equal(setupRecord(checkout), null);
});

test("a changed environment keeps a recorded root that holds a tracked path", async (t) => {
  const { checkout } = await repository(t, { "deps/tracked": TRACKED_TEXT });
  writeFileSync(
    setupRecordPath(checkout),
    JSON.stringify({ digest: "earlier", roots: ["deps/"] }),
  );
  assert.deepEqual(await setUp(checkout, PLAIN_SETUP), { end: SetupEnd.Pass });
  assert.equal(
    readFileSync(join(checkout, "deps", "tracked"), "utf8"),
    TRACKED_TEXT,
  );
});

test("a changed environment keeps a recorded root under a symlink to a directory outside the checkout", async (t) => {
  const { root, checkout } = await repository(t, { ".gitignore": "link\n" });
  const outside = join(root, "outside");
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "sub", "a"), TRACKED_TEXT);
  symlinkSync(outside, join(checkout, "link"));
  writeFileSync(
    setupRecordPath(checkout),
    JSON.stringify({ digest: "earlier", roots: ["link/sub", "link/"] }),
  );
  assert.deepEqual(await setUp(checkout, PLAIN_SETUP), { end: SetupEnd.Pass });
  assert.equal(readFileSync(join(outside, "sub", "a"), "utf8"), TRACKED_TEXT);
  assert.deepEqual(setupRecord(checkout), {
    digest: digest(PLAIN_SETUP),
    roots: [],
  });
});

test("a recorded root under a .git segment in any letter case is not valid", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  assert.deepEqual(
    await validRoots(
      { env, directory: checkout, context: background, deadlineMs: 10000 },
      [".GIT/objects", ".Git/", "deps/"],
    ),
    ["deps/"],
  );
});

test("a failed setup keeps the earlier record", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const guarded = {
    postCreateCommand:
      "mkdir -p deps && test ! -e stop && if test -e touch; then echo changed > file; fi",
  };
  assert.deepEqual(await setUp(checkout, guarded), { end: SetupEnd.Pass });
  const earlier = setupRecordText(checkout);
  writeFileSync(join(checkout, "stop"), "x");
  assert.equal((await setUp(checkout, guarded)).end, SetupEnd.Failed);
  assert.equal(setupRecordText(checkout), earlier);
  rmSync(join(checkout, "stop"));
  writeFileSync(join(checkout, "touch"), "x");
  assert.equal((await setUp(checkout, guarded)).end, SetupEnd.Failed);
  assert.equal(setupRecordText(checkout), earlier);
});

test("setup runs the commands of a stored environment in the checkout", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const result = await runSetup(
    input(),
    await setupEntries(input(), [
      setupCheckout(
        checkout,
        stored({
          updateContentCommand: `echo update > ${SETUP_MARKER}`,
          postCreateCommand: ["sh", "-c", `echo create >> ${SETUP_MARKER}`],
        }),
      ),
    ]),
  );
  assert.deepEqual(result, { end: SetupEnd.Pass });
  assert.equal(
    readFileSync(join(checkout, SETUP_MARKER), "utf8"),
    SETUP_OUTPUT,
  );
});

test("a setup script of a binding environment runs without the wrap and a base run with a sandbox scope runs wrapped", async (t) => {
  const wrap = t.mock.method(
    bashSandbox,
    "wrap",
    async (...call: Parameters<typeof bashSandbox.wrap>) => call[0],
  );
  const { root, checkout } = await repository(t, { file: "base" });
  const entry = setupCheckout(
    checkout,
    stored({ updateContentCommand: `echo update > ${SETUP_MARKER}` }),
  );
  const entries = await setupEntries(input(), [entry]);
  assert.deepEqual(await runSetup(input(), entries), { end: SetupEnd.Pass });
  assert.equal(readFileSync(join(checkout, SETUP_MARKER), "utf8"), UPDATE_ONLY);
  assert.equal(wrap.mock.callCount(), NO_WRAPS);
  const sandbox = { denyRead: ["/denied/credentials"] };
  const base = new BaseHead(
    input(),
    { directory: join(root, "base"), sandbox },
    entries,
  );
  assert.equal((await base.runOf("true"))?.exit_code, PASS_EXIT);
  assert.deepEqual(wrap.mock.calls[0]?.arguments.slice(0, 1), ["true"]);
  assert.deepEqual(wrap.mock.calls[0]?.arguments[2].denyRead, sandbox.denyRead);
});

const LOCKFILE = "pnpm-lock.yaml";
const PNPM_OFFLINE_INSTALL = "pnpm install --offline";
const PNPM_TIMEOUT_MS = 60000;

function packageOf(name: string, dependencies: readonly string[]): string {
  return JSON.stringify({
    name,
    version: "1.0.0",
    dependencies: Object.fromEntries(
      dependencies.map((dependency) => [dependency, `file:./${dependency}`]),
    ),
  });
}

function pnpm(env: NodeJS.ProcessEnv, directory: string, command: string) {
  const result = spawnSync(command, {
    cwd: directory,
    env,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: PNPM_TIMEOUT_MS,
  });
  assert.equal(
    result.status,
    PNPM_OK_EXIT,
    `${command}: ${result.stdout}${result.stderr}`,
  );
}

test("a setup over a kept node_modules passes after a lockfile change with no TTY and keeps the worker store", async (t) => {
  const { checkout } = await repository(t, {
    "package.json": packageOf("host", ["first"]),
    "first/package.json": packageOf("first", []),
    "second/package.json": packageOf("second", []),
  });
  const worker = temporary(t);
  const workerEnv: NodeJS.ProcessEnv = {
    ...env,
    CI: undefined,
    TMPDIR: worker,
    ...packageCacheEnvironment(worker),
  };
  pnpm(workerEnv, checkout, PNPM_OFFLINE_INSTALL);
  await commit(
    checkout,
    "package.json",
    packageOf("host", ["first", "second"]),
  );
  pnpm(workerEnv, checkout, `${PNPM_OFFLINE_INSTALL} --lockfile-only`);
  await commit(
    checkout,
    LOCKFILE,
    readFileSync(join(checkout, LOCKFILE), "utf8"),
  );
  const result = await runSetup(
    input({ env: workerEnv }),
    await setupEntries(input({ env: workerEnv }), [
      setupCheckout(
        checkout,
        stored({
          updateContentCommand: `${PNPM_OFFLINE_INSTALL} --frozen-lockfile`,
        }),
      ),
    ]),
  );
  assert.deepEqual(result, { end: SetupEnd.Pass });
  const modules = readFileSync(
    join(checkout, "node_modules", ".modules.yaml"),
    "utf8",
  );
  assert.ok(modules.includes(join(worker, "pnpm-store")));
  assert.ok(existsSync(join(checkout, "node_modules", "second")));
});

test("setup reads the devcontainer file of the base head for a repository source", async (t) => {
  const { checkout } = await repository(t, {
    ".devcontainer/devcontainer.json": `{
      // repository environment
      "postCreateCommand": "touch ${SETUP_MARKER}",
    }`,
  });
  const source = setupCheckout(checkout, {
    source: EnvironmentSource.Repository,
    digest: DIGEST,
  });
  const [entry] = await setupEntries(input(), [source]);
  assert.deepEqual(entry?.environment, {
    postCreateCommand: `touch ${SETUP_MARKER}`,
  });
  assert.deepEqual(await runSetup(input(), [entry!]), {
    end: SetupEnd.Pass,
  });
  assert.equal(existsSync(join(checkout, SETUP_MARKER)), true);
  const none = await repository(t, { file: "base" });
  const [absent] = await setupEntries(input(), [
    setupCheckout(none.checkout, {
      source: EnvironmentSource.Repository,
      digest: DIGEST,
    }),
  ]);
  assert.equal(absent?.environment, null);
  assert.equal(
    (await setupEntries(input(), [setupCheckout(none.checkout, null)]))[0]
      ?.environment,
    null,
  );
});

test("a setup failure on the base head is an environment failure", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  const { entries, base, head } = await prepared(
    setupCheckout(checkout, stored({ postCreateCommand: "exit 3" })),
    root,
  );
  await assert.rejects(
    setUpHeads(input(), entries, base, [head]),
    (error) =>
      error instanceof ExecutionStop &&
      error.reason === EndReason.EnvironmentFailed &&
      error.code === EnvironmentFailure.SetupFailed,
  );
});

test("a setup failure on the node head that passes on the base head is a code failure", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  await commit(checkout, "broken", "node");
  const { entries, base, head } = await prepared(
    setupCheckout(checkout, stored({ postCreateCommand: "test ! -e broken" })),
    root,
  );
  const result = await setUpHeads(input(), entries, base, [head]);
  assert.equal(result.end, SetupEnd.Failed);
  assert.ok(result.end === SetupEnd.Failed);
  assert.equal(result.run.verification.results[0]?.exit_code, FAILED_EXIT);
  await base.giveBack();
  assert.equal(existsSync(join(root, "base")), false);
});

test("the base rerun runs on the base head after its setup and is cached within one execution only", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  await commit(checkout, "node", "node");
  const counter = join(root, "runs");
  const environment = stored({ postCreateCommand: `touch ${SETUP_MARKER}` });
  const { base } = await prepared(setupCheckout(checkout, environment), root);
  const command = `echo run >> ${counter}; test -e ${SETUP_MARKER} && test ! -e node && command-absent-x`;
  assert.equal((await base.runOf(command))?.exit_code, COMMAND_ABSENT_EXIT);
  assert.equal((await base.runOf(command))?.exit_code, COMMAND_ABSENT_EXIT);
  assert.equal(readFileSync(counter, "utf8"), ONE_RUN);
  const next = await prepared(
    setupCheckout(checkout, environment),
    join(root, "next"),
  );
  assert.equal(
    (await next.base.runOf(command))?.exit_code,
    COMMAND_ABSENT_EXIT,
  );
  assert.equal(readFileSync(counter, "utf8"), TWO_RUNS);
});

test("the base run answers the exit code, the timeout flag and the last line and a second call reads the cache", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  await commit(checkout, "node", "node");
  const counter = join(root, "runs");
  const { base } = await prepared(
    setupCheckout(checkout, stored({ postCreateCommand: "true" })),
    root,
  );
  const command = `echo run >> ${counter}; echo "download failed: 504"; echo; exit ${FAILED_EXIT}`;
  const expected = {
    exit_code: FAILED_EXIT,
    timed_out: false,
    last_line: "download failed: 504",
  };
  assert.deepEqual(await base.runOf(command), expected);
  assert.deepEqual(await base.runOf(command), expected);
  assert.equal(readFileSync(counter, "utf8"), ONE_RUN);
});

test("a run in the base head runs in the named clone at the base commit with the variables and runs again on a second call", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  await commit(checkout, "node", "node");
  const counter = join(root, "runs");
  const entry = setupCheckout(checkout, stored({}));
  const { base } = await prepared(entry, root);
  const baseCommit = await commitOf(
    env,
    checkout,
    "origin/main",
    background,
    10000,
  );
  const command = `echo run >> ${counter}; test ! -e node && test "$(git rev-parse HEAD)" = "$BASE_COMMIT" && test "$VARIABLE" = value`;
  const input = {
    command,
    variables: { BASE_COMMIT: baseCommit, VARIABLE: "value" },
    commandLimitMs: 10000,
  };
  const first = await base.runIn("repo", input);
  assert.equal(first?.outcome, VerificationClass.Pass);
  assert.deepEqual(first.verification.tested_input, {
    kind: "repository",
    binding_id: entry.repository.binding_id,
    commit: baseCommit,
  });
  assert.equal(
    (await base.runIn("repo", input))?.outcome,
    VerificationClass.Pass,
  );
  assert.equal(readFileSync(counter, "utf8"), TWO_RUNS);
  assert.equal(await base.commitOf("repo"), baseCommit);
});

test("a run in the base head stops with setup_failed when the base setup fails", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  const { base } = await prepared(
    setupCheckout(checkout, stored({ postCreateCommand: "exit 6" })),
    root,
  );
  await assert.rejects(
    base.runIn("repo", {
      command: "true",
      variables: {},
      commandLimitMs: 1000,
    }),
    (error) =>
      error instanceof ExecutionStop &&
      error.code === EnvironmentFailure.SetupFailed,
  );
});

test("the base rerun answers no exit when the budget ends in the base setup", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  const entry = setupCheckout(checkout, stored({ postCreateCommand: "true" }));
  const exhausted = { ...input(), exhausted: () => true };
  const entries = await setupEntries(exhausted, [entry]);
  const base = new BaseHead(
    exhausted,
    { directory: join(root, "base"), sandbox: null },
    entries,
  );
  assert.equal(await base.runOf("command-absent-x"), null);
});

test("a setup that changes a tracked file only on the node head is a code failure that names the path", async (t) => {
  const { root, checkout } = await repository(t, { "package-lock.json": "{}" });
  await commit(checkout, "dependency", "node");
  const { entries, base, head } = await prepared(
    setupCheckout(
      checkout,
      stored({
        postCreateCommand:
          "if test -e dependency; then echo changed > package-lock.json; fi",
      }),
    ),
    root,
  );
  const result = await setUpHeads(input(), entries, base, [head]);
  assert.ok(result.end === SetupEnd.Failed);
  assert.deepEqual(result.changed, ["package-lock.json"]);
  assert.equal(result.run.verification.results.at(-1)?.exit_code, FAILED_EXIT);
  assert.equal(result.commands.length, result.run.verification.results.length);
});

async function failedSetupDetail(
  t: TestContext,
  command: string,
): Promise<string> {
  const { checkout } = await repository(t, { file: "base" });
  const result = await setUp(checkout, { postCreateCommand: command });
  assert.ok(result.end === SetupEnd.Failed);
  const stop = setupStop(result);
  assert.equal(stop.code, EnvironmentFailure.SetupFailed);
  assert.ok(stop.detail);
  return stop.detail;
}

test("a failed setup command stop detail holds the output tail with the printed line", async (t) => {
  const detail = await failedSetupDetail(
    t,
    `echo "download failed: 504"; exit ${FAILED_EXIT}`,
  );
  const parsed = JSON.parse(detail);
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.equal(parsed.exit_code, FAILED_EXIT);
  assert.ok(parsed.output_tail.includes("download failed: 504"));
});

test("a failed setup command keeps an ERR_ code in the output tail", async (t) => {
  const detail = await failedSetupDetail(
    t,
    `echo "[ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY]"; exit ${FAILED_EXIT}`,
  );
  assert.ok(
    JSON.parse(detail).output_tail.includes(
      "[ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY]",
    ),
  );
});

test("a failed setup command with a long output keeps a detail within the limit that ends with the last output characters", async (t) => {
  const detail = await failedSetupDetail(
    t,
    `i=0; while [ $i -lt ${LONG_OUTPUT_LINES} ]; do printf 'abcdefghi\\n'; i=$((i+1)); done; echo END-OF-OUTPUT; exit ${FAILED_EXIT}`,
  );
  const parsed = JSON.parse(detail);
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.ok(parsed.output_tail.length > NO_LENGTH);
  assert.ok(parsed.output_tail.trimEnd().endsWith("END-OF-OUTPUT"));
});

test("(security) a failed setup command stop detail holds no token text of the output", async (t) => {
  const token = "A".repeat(40);
  const detail = await failedSetupDetail(
    t,
    `echo "Bearer ${token}"; echo "key ${token}"; exit ${FAILED_EXIT}`,
  );
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.ok(!detail.includes(token));
  assert.ok(JSON.parse(detail).output_tail.includes("[redacted]"));
});

test("a failed setup output with a newline before a short jwt keeps a parseable detail without the token", async (t) => {
  const token = ["eyJhbGciOi", "abcdefghij", "klmnopqrs"].join(".");
  assert.equal(token.length, SHORT_TOKEN_LENGTH);
  const detail = await failedSetupDetail(
    t,
    `printf 'line\\n${token}\\n'; exit ${FAILED_EXIT}`,
  );
  const parsed = JSON.parse(detail);
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.ok(parsed.output_tail.includes("line"));
  assert.ok(!detail.includes(token));
});

test("a failed setup command that ends with a bearer header keeps a parseable detail without the secret", async (t) => {
  const detail = await failedSetupDetail(
    t,
    "false -H 'Authorization: Bearer abc'",
  );
  const parsed = JSON.parse(detail);
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.equal(parsed.exit_code, FAILED_EXIT);
  assert.ok(!detail.includes("abc"));
});

test("a failed setup with many changed tracked files keeps a detail within the limit that counts the omitted files", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const result = await setUp(checkout, { postCreateCommand: "exit 1" });
  assert.ok(result.end === SetupEnd.Failed);
  const changed = Array.from(
    { length: CHANGED_FILE_COUNT },
    (_, index) => `packages/service/src/module-${index}/deeply/nested/file.ts`,
  );
  const detail = setupStop({ ...result, changed }).detail;
  assert.ok(detail);
  const parsed = JSON.parse(detail);
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.deepEqual(
    parsed.changed_tracked_files,
    changed.slice(0, parsed.changed_tracked_files.length),
  );
  assert.equal(
    parsed.changed_tracked_files.length + parsed.changed_tracked_files_omitted,
    CHANGED_FILE_COUNT,
  );
  assert.ok(parsed.changed_tracked_files_omitted > NO_LENGTH);
});

test("a failed setup with no command result keeps a parseable detail within the limit", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  const result = await setUp(checkout, { postCreateCommand: "exit 1" });
  assert.ok(result.end === SetupEnd.Failed);
  const commands = Array.from(
    { length: CHANGED_FILE_COUNT },
    (_, index) => `npm run long-setup-command-number-${index} --verbose`,
  );
  const detail = setupStop({
    ...result,
    commands,
    run: {
      ...result.run,
      verification: { ...result.run.verification, results: [] },
    },
  }).detail;
  assert.ok(detail);
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  assert.ok(JSON.parse(detail).commands.startsWith("npm run long-setup"));
});

async function stagedAfterSetup(checkout: string): Promise<string[]> {
  await simpleGit(checkout).raw(["add", "--all"]);
  return (await simpleGit(checkout).raw(["diff", "--cached", "--name-only"]))
    .split("\n")
    .filter(Boolean);
}

test("a failed setup leaves its untracked output out of the next task commit", async (t) => {
  const { checkout } = await repository(t, { "package-lock.json": "{}" });
  for (const command of [
    "mkdir -p build && touch build/out && exit 3",
    "mkdir -p build && touch build/out && echo changed > package-lock.json",
  ]) {
    const result = await runSetup(
      input(),
      await setupEntries(input(), [
        setupCheckout(checkout, stored({ postCreateCommand: command })),
      ]),
    );
    assert.equal(result.end, SetupEnd.Failed);
    assert.deepEqual(await stagedAfterSetup(checkout), []);
  }
});

test("a tracked change restores a path that reads as pathspec magic", async (t) => {
  const { checkout } = await repository(t, { file: "base" });
  writeFileSync(join(checkout, MAGIC_PATH), MAGIC_TEXT);
  await simpleGit(checkout).raw(["--literal-pathspecs", "add", MAGIC_PATH]);
  await simpleGit(checkout).raw([...IDENTITY, "commit", "-m", MAGIC_PATH]);
  const result = await runSetup(
    input(),
    await setupEntries(input(), [
      setupCheckout(checkout, stored({ postCreateCommand: "echo x > :lock" })),
    ]),
  );
  assert.ok(result.end === SetupEnd.Failed);
  assert.deepEqual(result.changed, [MAGIC_PATH]);
  assert.equal(readFileSync(join(checkout, MAGIC_PATH), "utf8"), MAGIC_TEXT);
});

test("a background child of a setup command is dead before the first verification", async (t) => {
  const { root, checkout } = await repository(t, { file: "base" });
  const childFile = join(root, "setup-child");
  const entries = await setupEntries(input(), [
    setupCheckout(
      checkout,
      stored({
        postCreateCommand: `sleep 30 >/dev/null 2>&1 & echo $! > ${childFile}`,
      }),
    ),
  ]);
  assert.deepEqual(await runSetup(input(), entries), { end: SetupEnd.Pass });
  const spawned = spawnedPids(t, [
    { type: "text", text: readFileSync(childFile, "utf8") },
  ]);
  assert.equal(spawned.length, ONE_CHILD);
  assert.deepEqual(await survivingProcesses(spawned), []);
});

const TREE_DELETED = "tree deleted";
const INVALID_PERMISSIONS = "system.files.invalid_permissions";
const OPEN_MODE = 0o755;
const NODE_TRACKING_REF = "refs/remotes/origin/kanthord/node";
const NO_REF = "";
const POLL_MS = 20;
const WAIT_MS = 300;
const ROOT_USER = 0;
const ONE_TREE = 1;
const READ_ONLY_MODE = 0o500;
const STRAY_FILE = "stray.txt";
const BASE_PURPOSE = "base";

interface LogRecord {
  msg: string;
  fields: Record<string, unknown>;
}

async function poolFixture(t: TestContext) {
  const { root, origin, checkout } = await repository(t, { file: "base" });
  const workspaces = WorkspaceRoot.open(temporary(t));
  const logs: LogRecord[] = [];
  const entry = setupCheckout(checkout, stored(KEPT_SETUP));
  const baseHead = async (nodeId: string, environment = entry) =>
    new BaseHead(
      input(),
      {
        directory: join(workspaces.nodeKey(nodeId), BASE_DIRECTORY),
        sandbox: null,
        trees: {
          workspaces,
          nodeId,
          addresses: new Map([[environment.repository.name, origin]]),
          log: (msg, fields) => logs.push({ msg, fields }),
        },
      },
      await setupEntries(input(), [environment]),
    );
  const tree = (nodeId: string) =>
    join(workspaces.nodeKey(nodeId), BASE_DIRECTORY, entry.repository.name);
  const commandTrees = () =>
    workspaces.pool
      .trees()
      .map(({ path }) => path)
      .filter(
        (path) =>
          basename(dirname(path)) === PoolClass.Command &&
          basename(dirname(dirname(path))) === repoKeyOf(origin),
      );
  const prepared = () =>
    logs
      .filter(({ fields }) => fields.purpose === BASE_PURPOSE)
      .map(({ msg, fields }) => [msg, fields.source]);
  return {
    root,
    origin,
    checkout,
    workspaces,
    logs,
    entry,
    baseHead,
    tree,
    commandTrees,
    prepared,
  };
}

function objectInodes(directory: string): Set<number> {
  const inodes = new Set<number>();
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const entry = join(path, name);
      const stats = lstatSync(entry);
      if (stats.isDirectory()) walk(entry);
      else inodes.add(stats.ino);
    }
  };
  walk(join(directory, ".git", "objects"));
  return inodes;
}

test("a second base head of the same repository reuses the tree and keeps each file of a setup root", async (t) => {
  const h = await poolFixture(t);
  const first = createIdentity("node");
  const base = await h.baseHead(first);
  assert.deepEqual(await base.setup(), { end: SetupEnd.Pass });
  const marker = statSync(join(h.tree(first), "deps", "a"));
  writeFileSync(join(h.tree(first), STRAY_FILE), "x");
  await base.giveBack();
  const second = createIdentity("node");
  const next = await h.baseHead(second);
  assert.deepEqual(await next.setup(), { end: SetupEnd.Pass });
  const kept = statSync(join(h.tree(second), "deps", "a"));
  assert.equal(kept.ino, marker.ino);
  assert.equal(kept.mtimeMs, marker.mtimeMs);
  assert.equal(existsSync(join(h.tree(second), STRAY_FILE)), false);
  assert.equal(
    (await headCommit(env, h.tree(second), background, 10000)).trim(),
    await commitOf(env, h.checkout, "origin/main", background, 10000),
  );
  assert.deepEqual(h.prepared(), [
    ["tree prepared", "clone"],
    ["tree prepared", "pool"],
  ]);
  await next.giveBack();
});

test("a fresh base head tree shares no object file with the agent checkout", async (t) => {
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  const base = await h.baseHead(nodeId);
  assert.deepEqual(await base.setup(), { end: SetupEnd.Pass });
  const checkout = objectInodes(h.checkout);
  assert.deepEqual(
    [...objectInodes(h.tree(nodeId))].filter((ino) => checkout.has(ino)),
    [],
  );
  await base.giveBack();
});

test("a base head gives back nothing when its setup never ran", async (t) => {
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  mkdirSync(dirname(h.tree(nodeId)), { recursive: true });
  await simpleGit().raw([
    "clone",
    "--no-local",
    "--",
    h.origin,
    h.tree(nodeId),
  ]);
  const base = await h.baseHead(nodeId);
  await base.giveBack();
  assert.deepEqual(h.commandTrees(), []);
  assert.equal(existsSync(join(h.tree(nodeId), ".git")), true);
});

test("a base head preparation gives a crash leftover back and takes it", async (t) => {
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  mkdirSync(dirname(h.tree(nodeId)), { recursive: true });
  await simpleGit().raw([
    "clone",
    "--no-local",
    "--",
    h.origin,
    h.tree(nodeId),
  ]);
  const leftover = statSync(join(h.tree(nodeId), ".git")).ino;
  const base = await h.baseHead(nodeId);
  assert.deepEqual(await base.setup(), { end: SetupEnd.Pass });
  assert.equal(statSync(join(h.tree(nodeId), ".git")).ino, leftover);
  assert.deepEqual(h.prepared(), [["tree prepared", "pool"]]);
  await base.giveBack();
});

test("a base head does not follow a symbolic link that replaces the base directory", async (t) => {
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  const outside = join(h.root, "outside");
  const outsideTree = join(outside, h.entry.repository.name);
  mkdirSync(outside);
  await simpleGit().raw(["clone", "--no-local", "--", h.origin, outsideTree]);
  const directory = dirname(h.tree(nodeId));
  mkdirSync(dirname(directory), { recursive: true });
  symlinkSync(outside, directory);
  const base = await h.baseHead(nodeId);
  assert.deepEqual(await base.setup(), { end: SetupEnd.Pass });
  assert.equal(lstatSync(directory).isDirectory(), true);
  assert.equal(existsSync(join(outsideTree, ".git")), true);
  rmSync(directory, { recursive: true, force: true });
  symlinkSync(outside, directory);
  await base.giveBack();
  assert.equal(existsSync(join(outsideTree, ".git")), true);
  assert.equal(existsSync(directory), false);
  assert.deepEqual(h.commandTrees(), []);
});

test("a base head tree that the give cannot keep is deleted and logs tree deleted", async (t) => {
  if (process.getuid?.() === ROOT_USER)
    return t.skip("root bypasses the mode check");
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  const base = await h.baseHead(nodeId);
  assert.deepEqual(await base.setup(), { end: SetupEnd.Pass });
  chmodSync(join(h.tree(nodeId), ".git"), OPEN_MODE);
  await base.giveBack();
  assert.deepEqual(h.commandTrees(), []);
  assert.equal(existsSync(h.tree(nodeId)), false);
  assert.deepEqual(
    h.logs
      .filter(({ msg }) => msg === TREE_DELETED)
      .map(({ fields }) => [fields.path, fields.code]),
    [[h.tree(nodeId), INVALID_PERMISSIONS]],
  );
});

test("a base head give-back that cannot remove the base directory logs tree deleted and does not throw", async (t) => {
  if (process.getuid?.() === ROOT_USER)
    return t.skip("root bypasses the mode check");
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  const base = await h.baseHead(nodeId);
  assert.deepEqual(await base.setup(), { end: SetupEnd.Pass });
  const directory = dirname(h.tree(nodeId));
  const locked = join(directory, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "file"), "x");
  chmodSync(locked, READ_ONLY_MODE);
  try {
    await base.giveBack();
  } finally {
    chmodSync(locked, OPEN_MODE);
  }
  assert.equal(h.commandTrees().length, ONE_TREE);
  assert.deepEqual(
    h.logs
      .filter(({ msg }) => msg === TREE_DELETED)
      .map(({ fields }) => fields.path),
    [directory],
  );
});

test("a base head whose preparation fails gives back without a throw", async (t) => {
  const h = await poolFixture(t);
  const nodeId = createIdentity("node");
  const base = await h.baseHead(nodeId);
  rmSync(h.checkout, { recursive: true, force: true });
  await assert.rejects(base.setup());
  await base.giveBack();
  assert.deepEqual(h.commandTrees(), []);
});

async function refState(directory: string) {
  const git = simpleGit(directory);
  return {
    refs: await git.raw([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(symref)",
    ]),
    originHead: (
      await git
        .raw(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
        .catch(() => "")
    ).trim(),
    url: (await git.raw(["config", "--get", "remote.origin.url"])).trim(),
    head: (await git.raw(["rev-parse", "HEAD"])).trim(),
    config: readFileSync(join(directory, ".git", "config"), "utf8"),
    attached: (
      await git.raw(["symbolic-ref", "-q", "HEAD"]).catch(() => "")
    ).trim(),
  };
}

test("a fresh and a reused base tree of one checkout hold the same refs, origin/HEAD and origin URL", async (t) => {
  const h = await poolFixture(t);
  const first = createIdentity("node");
  const fresh = await h.baseHead(first);
  assert.deepEqual(await fresh.setup(), { end: SetupEnd.Pass });
  const freshState = await refState(h.tree(first));
  await fresh.giveBack();
  const second = createIdentity("node");
  const reused = await h.baseHead(second);
  assert.deepEqual(await reused.setup(), { end: SetupEnd.Pass });
  assert.deepEqual(await refState(h.tree(second)), freshState);
  assert.deepEqual(h.prepared(), [
    ["tree prepared", "clone"],
    ["tree prepared", "pool"],
  ]);
  assert.equal(freshState.url, h.origin);
  assert.equal(freshState.originHead, NODE_TRACKING_REF);
  assert.equal(freshState.attached, NO_REF);
  assert.equal(
    freshState.head,
    await commitOf(env, h.checkout, "origin/main", background, 10000),
  );
  assert.equal(/^refs\/heads\//m.test(freshState.refs), false);
  await reused.giveBack();
});

test("a base head give-back waits for a running preparation and then gives the tree to the command class", async (t) => {
  const h = await poolFixture(t);
  const started = join(h.root, "started");
  const proceed = join(h.root, "proceed");
  const nodeId = createIdentity("node");
  const base = await h.baseHead(
    nodeId,
    setupCheckout(
      h.checkout,
      stored({
        postCreateCommand: `touch ${started}; while test ! -e ${proceed}; do sleep 0.05; done`,
      }),
    ),
  );
  const setup = base.setup();
  while (!existsSync(started)) await delay(POLL_MS);
  let given = false;
  const giving = base.giveBack().then(() => {
    given = true;
  });
  await delay(WAIT_MS);
  assert.equal(given, false);
  writeFileSync(proceed, "x");
  assert.deepEqual(await setup, { end: SetupEnd.Pass });
  await giving;
  assert.equal(h.commandTrees().length, ONE_TREE);
  assert.equal(existsSync(dirname(h.tree(nodeId))), false);
  assert.equal(
    existsSync(join(h.commandTrees()[0]!, ".git", "kanthord-setup.json")),
    true,
  );
});
