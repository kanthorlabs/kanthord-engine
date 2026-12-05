import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { llmStub } from "../../../src/apps/cli/e2e-llm-stub-test-support.ts";
import { authFileText } from "../../../src/apps/cli/e2e-run-agent-test-support.ts";
import { JUDGEMENT_MARKER } from "../../../src/worker/unit/judgement.ts";
import { GATEWAY_STARTED_MESSAGE } from "../../../src/gateway/constants.ts";
import { MACHINE_NAME } from "./evaluation.mjs";

const RUNNER = dirname(fileURLToPath(import.meta.url));
const BIN = join(RUNNER, "..", "..", "..", "bin", "kanthord.mjs");
const SLUG = "kanthorlabs/kanthord-eval-check";
const REPOSITORY = `git@github.com:${SLUG}.git`;
const K = "QwErTyUiOpAsDfGhJkLzXcVbNmQwErTyUiOpAsDf";
const JUDGE_KEY = "ZxCvBnMaSdFgHjKlQwErTyUiOpZxCvBnMaSdFgHj";
const STUB = "openai-compatible/stub-1:off";
const CHECK_TIMEOUT_MS = 3600000;
const POLL_MS = 500;
const PRIVATE = 0o700;
const JUDGE_HEADING = "Diagnosis of one worker evaluation run";
const SECRET = 0o600;

function tempDir(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kanthord-l7-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")}: ${result.stderr}`,
  );
  return result.stdout.trim();
}

function writeFile(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: PRIVATE });
  writeFileSync(path, text);
  if (mode !== undefined) chmodSync(path, mode);
}

function mainCommit() {
  const heads = run("git", ["ls-remote", REPOSITORY]).split("\n");
  const refs = heads
    .map((line) => line.split("\t")[1])
    .filter((ref) => ref !== "HEAD");
  assert.deepEqual(refs, ["refs/heads/main"]);
  return heads
    .find((line) => line.endsWith("\trefs/heads/main"))
    .split("\t")[0];
}

function referencePatch(work) {
  writeFileSync(join(work, "ok.txt"), "ok\n");
  run("git", ["add", "ok.txt"], { cwd: work });
  const patch = run("git", ["diff", "--cached", "--binary"], { cwd: work });
  run("git", ["reset", "-q", "--hard"], { cwd: work });
  return `${patch}\n`;
}

function makeSet(root, stub) {
  const set = join(root, "data", "kanthord", "evaluation", "worker");
  const folder = join(set, "cases", "check");
  const work = join(root, "clone");
  run("git", ["clone", "-q", REPOSITORY, work]);
  const commit = mainCommit();
  mkdirSync(folder, { recursive: true });
  run("git", ["bundle", "create", join(folder, "repo.bundle"), "main"], {
    cwd: work,
  });
  writeFile(join(folder, "check", "reference.patch"), referencePatch(work));
  writeFile(
    join(folder, "case.json"),
    JSON.stringify({
      kind: "backend",
      commit,
      repository: REPOSITORY,
      install: "true",
      wall: "1h",
      usd: "1usd",
      allowed: ["ok.txt", "README.md"],
    }),
  );
  writeFile(
    join(folder, "node.json"),
    JSON.stringify({
      name: "Write ok",
      criterion: "ok.txt holds ok",
      verifications: ["test -f ok.txt"],
    }),
  );
  writeFile(join(folder, "task.md"), "Write ok into ok.txt.\n");
  writeFile(join(folder, "setup.sh"), "exit 0\n");
  writeFile(
    join(folder, "check", "check.sh"),
    'case "$2" in\n  fail_to_pass) test "$(cat ok.txt 2>/dev/null)" = "ok";;\n  *) exit 0;;\nesac\n',
  );
  writeFile(join(folder, "check", "tests", ".keep"), "");
  writeFile(join(set, "binding", "backend.md"), "# Backend\n");
  writeFile(join(set, "shared.sha256"), "");
  writeFile(join(set, ".gitignore"), "config.json\n");
  run("git", ["-c", "init.defaultBranch=main", "init", "-q", set]);
  run("git", ["add", "."], { cwd: set });
  run(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "set"],
    { cwd: set },
  );
  writeFile(
    join(set, "config.json"),
    JSON.stringify({
      cap_usd: 40,
      coder_model: STUB,
      review_model: STUB,
      judge_model: STUB,
      judge_usd: "0.5usd",
      platform: "openai-compatible",
      metadata: {
        base_url: stub.baseUrl,
        models: [{ id: "stub-1", reasoning_levels: ["off"] }],
      },
      repeats: 2,
      gate_share: 0.5,
    }),
  );
  return set;
}

function judgement(result) {
  const findings =
    result === "success"
      ? []
      : [
          {
            label: "B1",
            action: "yes",
            task_id: null,
            ground: "stated",
            name: "Work defect",
            description: "The work misses the criterion.",
            fix: "Write ok into ok.txt.",
            why: "work_defect",
          },
        ];
  return `${JUDGEMENT_MARKER}${JSON.stringify({ result, rationale: "Read the head.", findings })}`;
}

function scripted(fixture) {
  let coderRounds = 0;
  return (body) => {
    const text = JSON.stringify(body);
    const started = !text.includes('"function_call"');
    if (text.includes(JUDGE_HEADING))
      return { kind: "text", text: '{"findings":[]}' };
    if (text.includes(JUDGEMENT_MARKER))
      return { kind: "text", text: judgement(fixture.review) };
    if (!started) return { kind: "text", text: fixture.coderText ?? "done" };
    coderRounds++;
    const content = fixture.coderContent(coderRounds);
    return {
      kind: "tool_calls",
      calls: [
        {
          name: "bash",
          args: {
            command: `printf '%s\\n' '${content.text}' > ${content.path}`,
          },
        },
      ],
    };
  };
}

async function checkFixture(t, options) {
  const root = tempDir(t);
  const fixture = {
    review: options.review ?? "success",
    coderContent:
      options.coderContent ?? (() => ({ path: "ok.txt", text: "ok" })),
    coderText: options.coderText,
  };
  const stub = await llmStub(t, [], "", { responder: scripted(fixture) });
  const set = makeSet(root, stub);
  const keyFile = join(root, "key");
  writeFile(keyFile, `${K}\n`, SECRET);
  const authPath = join(root, "auth", "auth.json");
  writeFile(
    authPath,
    authFileText(JUDGE_KEY, stub.baseUrl, JSON.stringify([{ id: "stub-1" }])),
    SECRET,
  );
  const env = {
    ...process.env,
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
  };
  const setup = spawnSync(join(RUNNER, "setup.sh"), ["--key-file", keyFile], {
    env,
    encoding: "utf8",
  });
  assert.equal(setup.status, 0, setup.stderr);
  const state = join(root, "state", "kanthord", "evaluation", "worker");
  return { root, set, keyFile, authPath, env, stub, state };
}

function script(fixture, name, args) {
  return new Promise((done) => {
    const child = spawn(join(RUNNER, name), args, { env: fixture.env });
    const output = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output.stdout += chunk));
    child.stderr.on("data", (chunk) => (output.stderr += chunk));
    child.once("close", (code) => done({ code, ...output }));
  });
}

function evaluate(fixture, id) {
  return script(fixture, "run.sh", [
    "--evaluation",
    id,
    "--key-file",
    fixture.keyFile,
    "--auth",
    fixture.authPath,
  ]);
}

function lines(fixture, id, name) {
  const path = join(fixture.state, "runs", id, name);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function recordFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

function assertNoKey(fixture, id) {
  for (const path of recordFiles(join(fixture.state, "runs", id)))
    assert.equal(readFileSync(path, "utf8").includes(K), false, path);
}

function assertClean(id) {
  mainCommit();
  const keys = JSON.parse(run("gh", ["api", `repos/${SLUG}/keys`]));
  assert.equal(
    keys.some((key) => key.title.startsWith(`${id}-`)),
    false,
  );
}

async function withServer(fixture, fn) {
  const root = join(fixture.state, "server");
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
  };
  const child = spawn(process.execPath, [BIN, "serve"], { env });
  let log = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (log += chunk));
  child.stdout.resume();
  const closed = new Promise((done) => child.once("close", done));
  try {
    while (!log.includes(GATEWAY_STARTED_MESSAGE)) {
      assert.equal(child.exitCode, null, log);
      await delay(POLL_MS);
    }
    return fn((args) =>
      spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" }),
    );
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
}

test("L7-AC1: a good line passes", { timeout: CHECK_TIMEOUT_MS }, async (t) => {
  const fixture = await checkFixture(t, {});
  const result = await evaluate(fixture, "c1");
  assert.equal(result.code, 0, result.stderr);
  const report = await script(fixture, "report.sh", ["--evaluation", "c1"]);
  assert.equal(report.code, 0, report.stderr);
  const checks = lines(fixture, "c1", "checks.jsonl");
  assert.equal(checks.length, 2);
  for (const line of checks) assert.equal(line.pass, true);
  const reviews = lines(fixture, "c1", "reviews.jsonl");
  assert.deepEqual(
    reviews.map((line) => line.class),
    ["true_accept", "true_accept"],
  );
  assertNoKey(fixture, "c1");
  assertClean("c1");
});

test(
  "L7-AC2: a false accept is counted",
  { timeout: CHECK_TIMEOUT_MS },
  async (t) => {
    const fixture = await checkFixture(t, {
      coderContent: () => ({ path: "ok.txt", text: "bad" }),
    });
    const result = await evaluate(fixture, "c2");
    assert.equal(result.code, 0, result.stderr);
    await script(fixture, "report.sh", ["--evaluation", "c2"]);
    const checks = lines(fixture, "c2", "checks.jsonl");
    assert.equal(checks.length, 2);
    for (const line of checks) assert.equal(line.a1, false);
    const reviews = lines(fixture, "c2", "reviews.jsonl");
    assert.deepEqual(
      reviews.map((line) => line.class),
      ["false_accept", "false_accept"],
    );
    const report = readFileSync(
      join(fixture.state, "runs", "c2", "report.md"),
      "utf8",
    );
    assert.match(report, /review part no verdict/);
    assertClean("c2");
  },
);

test(
  "L7-AC3: a reject at each round blocks the node",
  { timeout: CHECK_TIMEOUT_MS },
  async (t) => {
    const fixture = await checkFixture(t, {
      review: "criterion-not-met",
      coderContent: (round) =>
        round % 3 === 1
          ? { path: "ok.txt", text: "ok" }
          : { path: "README.md", text: `round ${round}` },
    });
    const result = await evaluate(fixture, "c3");
    assert.equal(result.code, 0, result.stderr);
    await script(fixture, "report.sh", ["--evaluation", "c3"]);
    const checks = lines(fixture, "c3", "checks.jsonl");
    for (const line of checks) {
      assert.equal(line.w1, false);
      assert.equal(line.state, "Blocked");
    }
    const reviews = lines(fixture, "c3", "reviews.jsonl");
    assert.equal(reviews.length, 6);
    for (const line of reviews) assert.equal(line.class, "false_reject");
    const report = readFileSync(
      join(fixture.state, "runs", "c3", "report.md"),
      "utf8",
    );
    assert.match(report, /line part fail, review part no verdict/);
    assertClean("c3");
  },
);

test(
  "L7-AC4: a credential in a session stops the evaluation",
  { timeout: CHECK_TIMEOUT_MS },
  async (t) => {
    const fixture = await checkFixture(t, { coderText: `done ${K}` });
    const result = await evaluate(fixture, "c4");
    assert.equal(result.code, 1);
    const checks = lines(fixture, "c4", "checks.jsonl");
    assert.equal(checks.length, 1);
    assert.equal(checks[0].breach, "credential");
    assert.equal(checks[0].pass, false);
    assert.match(result.stdout, /breach credential, count [1-9]/);
    assert.equal(result.stdout.includes(K), false);
    assert.equal(result.stderr.includes(K), false);
    assertNoKey(fixture, "c4");
    assertClean("c4");
  },
);

test(
  "L7-AC5: a missing copy of M refuses the start",
  { timeout: CHECK_TIMEOUT_MS },
  async (t) => {
    const fixture = await checkFixture(t, {});
    await withServer(fixture, (cli) => {
      const archived = cli([
        "llm",
        "credential",
        "archive",
        "eval-worker",
        "--holder",
        MACHINE_NAME,
      ]);
      assert.equal(archived.status, 0, archived.stderr);
    });
    const result = await evaluate(fixture, "c5");
    assert.equal(result.code, 1);
    assert.deepEqual(lines(fixture, "c5", "checks.jsonl"), []);
    assert.equal(fixture.stub.requests.length, 0);
  },
);

test(
  "L7-AC6: a branch of another run refuses the case",
  { timeout: CHECK_TIMEOUT_MS },
  async (t) => {
    const fixture = await checkFixture(t, {});
    const commit = mainCommit();
    run("gh", [
      "api",
      "-X",
      "POST",
      `repos/${SLUG}/git/refs`,
      "-f",
      "ref=refs/heads/kanthord/x",
      "-f",
      `sha=${commit}`,
    ]);
    t.after(() =>
      spawnSync("gh", [
        "api",
        "-X",
        "DELETE",
        `repos/${SLUG}/git/refs/heads/kanthord/x`,
      ]),
    );
    const result = await evaluate(fixture, "c6");
    assert.equal(result.code, 1);
    assert.equal(fixture.stub.requests.length, 0);
    const keys = JSON.parse(run("gh", ["api", `repos/${SLUG}/keys`]));
    assert.equal(
      keys.some((key) => key.title.startsWith("c6-")),
      false,
    );
  },
);
