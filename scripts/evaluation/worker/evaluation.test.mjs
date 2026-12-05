import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import {
  afterWorkerEnd,
  bwrapEnvArgs,
  childEnvironment,
  classifyAssessments,
  computeWorkerGate,
  costSoFar,
  fileCredentialCount,
  GITHUB_FINGERPRINT,
  idValid,
  keyFileError,
  keyFileRuleError,
  LineAction,
  lineAction,
  MACHINE_NAME,
  NodeState,
  patternCount,
  pendingRuns,
  reportEvaluation,
  ReviewClass,
  reviewClass,
  runLine,
  runPlan,
  setupServer,
  startGateOpen,
  startRun,
  validateCase,
  validateConfig,
  validateNode,
  WORKER_ASPECTS,
  workerJudgeArgs,
} from "./evaluation.mjs";
import {
  captureAuthState,
  checkSetChangeBreach,
  countCredentialInFile,
  DIAGNOSIS_ASPECTS,
  guardedAgentCall,
  parseDiagnosis,
} from "../shared/evaluation.mjs";

const ENGINE_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
assert.ok(
  existsSync(join(ENGINE_ROOT, "dist", "main.js")),
  "dist/main.js absent; run pnpm run build",
);
const { isolatedGitEnvironment } = await import(
  join(ENGINE_ROOT, "dist", "kernel", "git-environment.js")
);

const KEY = "QwErTyUiOpAsDfGhJkLzXcVbNmQwErTyUiOpAsDf";
const REPOSITORY = "git@github.com:kanthorlabs/kanthord-eval-check.git";
const SLUG = "kanthorlabs/kanthord-eval-check";
const STUB_MODEL = "openai-compatible/stub-1:off";
const VALID_CONFIG = {
  cap_usd: 40,
  coder_model: STUB_MODEL,
  review_model: STUB_MODEL,
  judge_model: STUB_MODEL,
  judge_usd: "0.1usd",
  platform: "openai-compatible",
  metadata: { base_url: "http://127.0.0.1:1", models: [{ id: "stub-1" }] },
  repeats: 2,
  gate_share: 0.5,
};
const VALID_NODE = {
  name: "Greeting",
  criterion: "ok.txt holds ok",
  verifications: ["test -f ok.txt"],
};
const PRICES = { getModel: () => undefined };
const COST_ITEM = { key: "stub-1", cost_usd: 0.25 };

function tempDir(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kanthord-worker-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    env: isolatedGitEnvironment(process.env),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function writeFile(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode !== undefined) chmodSync(path, mode);
}

function makeRepo(dir, files) {
  git(undefined, ["-c", "init.defaultBranch=main", "init", "-q", dir]);
  for (const [name, text] of Object.entries(files))
    writeFile(join(dir, name), text);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "case"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function makeCase(set, root, options) {
  const folder = join(set, "cases", "h1");
  const repo = join(root, "case-repo");
  const commit = makeRepo(repo, {
    "README.md": "case",
    ".gitignore": "node_modules/\n",
    "test/old.sh": "exit 0\n",
  });
  mkdirSync(folder, { recursive: true });
  git(repo, ["bundle", "create", join(folder, "repo.bundle"), "HEAD"]);
  const bare = join(root, "case.git");
  git(undefined, ["clone", "-q", "--bare", repo, bare]);
  const json = {
    kind: "backend",
    commit,
    repository: REPOSITORY,
    install: "true",
    wall: "4h",
    usd: "0.5usd",
    allowed: ["ok.txt", "README.md"],
    ...options.caseJson,
  };
  writeFile(join(folder, "case.json"), JSON.stringify(json));
  writeFile(join(folder, "node.json"), JSON.stringify(VALID_NODE));
  writeFile(join(folder, "task.md"), "Write ok into ok.txt\n");
  writeFile(join(folder, "setup.sh"), "exit 0\n");
  writeFile(
    join(folder, "check", "check.sh"),
    'case "$2" in\n  fail_to_pass) sh test/new.sh;;\n  pass_to_pass) sh test/old.sh;;\n  conventions) exit 0;;\nesac\n',
  );
  writeFile(
    join(folder, "check", "tests", "test", "new.sh"),
    'test "$(cat ok.txt 2>/dev/null)" = "ok"\n',
  );
  writeFile(join(folder, "check", "tests", "test", "old.sh"), "exit 0\n");
  writeFile(join(folder, "check", "reference.patch"), "");
  return { folder, json, bare, repo };
}

function serverRootFiles(serverRoot) {
  const config = join(serverRoot, "config", "kanthord");
  writeFile(
    join(config, "kanthord.yaml"),
    stringify({
      master_key: "MASTERKEYmasterkeyMASTERKEYmasterkey0000",
      gateway: { port: 31999, auth: { version: 1 } },
    }),
    0o600,
  );
  writeFile(
    join(config, "machines", `${MACHINE_NAME}.yaml`),
    stringify({
      name: MACHINE_NAME,
      private_key: "MACHINEPRIVATEKEY0000000000",
    }),
    0o600,
  );
  writeFile(
    join(config, "cli.yaml"),
    stringify({ token: "CLITOKEN000000000" }),
    0o600,
  );
}

function makeFixture(t, options = {}) {
  const root = tempDir(t);
  const engineRoot = join(root, "engine");
  makeRepo(engineRoot, { "a.txt": "a" });
  const set = join(root, "xd", "kanthord", "evaluation", "worker");
  const entry = makeCase(set, root, options);
  writeFile(join(set, ".gitignore"), "config.json\n");
  if (!options.noManifest) writeFile(join(set, "shared.sha256"), "");
  writeFile(join(set, "binding", "backend.md"), "# Binding\n\nbackend\n");
  makeRepo(set, {});
  writeFile(
    join(set, "config.json"),
    JSON.stringify({ ...VALID_CONFIG, ...options.config }),
  );
  const state = join(root, "xs", "kanthord", "evaluation", "worker");
  if (!options.noServerRoot) serverRootFiles(join(state, "server"));
  const keyFile = join(root, "key");
  writeFile(keyFile, `${KEY}\n`, 0o600);
  const authPath = join(root, "cfg", "auth.json");
  writeFile(authPath, "{}", 0o600);
  const env = {
    XDG_DATA_HOME: join(root, "xd"),
    XDG_STATE_HOME: join(root, "xs"),
  };
  const start = (argv) => ({
    argv,
    env,
    execArgv: [],
    engineRoot,
    authPath,
    readPrices: async () => PRICES,
  });
  return {
    root,
    set,
    entry,
    keyFile,
    env,
    start,
    runs: join(state, "runs"),
    serverRoot: join(state, "server"),
  };
}

function args(id, keyFile, more = []) {
  return ["--evaluation", id, "--key-file", keyFile, ...more];
}

function ok(json) {
  return {
    code: 0,
    stdout: json === undefined ? "" : JSON.stringify(json),
    stderr: "",
  };
}

function refused(code) {
  return { code: 1, stdout: "", stderr: `error: ${code}\n` };
}

function server(fixture, options) {
  const s = {
    fingerprint: GITHUB_FINGERPRINT,
    copy: {
      platform: VALID_CONFIG.platform,
      sealed_current: true,
      revisions: [{ revision: 1, ended_at: null }],
    },
    cooldowns: [],
    projects: [],
    instances: new Map(),
    bindings: new Map(),
    nodes: new Map(),
    assessments: [],
    calls: [],
    cleared: 0,
    ...options.server,
  };
  return s;
}

function instanceCreate(fixture, s, argv) {
  const name = argv[3];
  writeFile(
    join(fixture.serverRoot, "config", "kanthord", "workers", `${name}.yaml`),
    stringify({ name, private_key: `PRIVATE${name}` }),
    0o600,
  );
  s.instances.set(name, { name, revision: 1, ended_at: null });
  return ok({ name });
}

function bindingApply(s, argv) {
  const body = JSON.parse(readFileSync(argv[5], "utf8"));
  s.bindings.set(argv[3], {
    version: body.version + 1,
    bindings: body.bindings,
  });
  return ok({
    version: body.version + 1,
    bindings: { repo: { id: "binding_repo" } },
  });
}

function nodeCreate(s, argv) {
  const id = `node_${s.nodes.size + 1}`;
  s.nodes.set(id, { id, state: NodeState.Available, mission: argv[3] });
  return ok({ revisions: [{ node_id: id }] });
}

const CLI_ROUTES = [
  ["upgrade", () => ok()],
  ["repository host-key scan", (f, s) => ok({ fingerprint: s.fingerprint })],
  [
    "llm credential get",
    (f, s) =>
      s.copy ? ok(s.copy) : refused("credential.credential.not_found"),
  ],
  ["agent cooldown list", (f, s) => ok({ items: s.cooldowns })],
  [
    "agent cooldown clear",
    (f, s) => {
      s.cleared++;
      return ok();
    },
  ],
  ["agent enablement get", () => refused("agent.enablement.not_found")],
  ["agent enablement put", () => ok({})],
  ["project list", (f, s) => ok({ items: s.projects, next_cursor: null })],
  ["worker instance create", instanceCreate],
  [
    "worker instance get",
    (f, s, argv) => {
      const instance = s.instances.get(argv[3]);
      return instance ? ok(instance) : refused("worker.instance.not_found");
    },
  ],
  [
    "worker instance archive",
    (f, s, argv) => {
      s.instances.get(argv[3]).ended_at = 1;
      return ok({});
    },
  ],
  ["worker registration list", () => ok({ items: [] })],
  [
    "repository credential ssh-key-create",
    () => ok({ revisions: [{ metadata: { public_key: "ssh-ed25519 AAAA" } }] }),
  ],
  [
    "project create",
    (f, s, argv) => {
      const project = { id: `project_${s.projects.length + 1}`, name: argv[3] };
      s.projects.push(project);
      return ok(project);
    },
  ],
  ["project binding apply", (f, s, argv) => bindingApply(s, argv)],
  [
    "project binding export",
    (f, s, argv) => ok(s.bindings.get(argv[3]) ?? { version: 1, bindings: {} }),
  ],
  ["mission get", (f, s, argv) => ok({ id: `mission_${argv[2]}`, version: 1 })],
  ["mission node create", (f, s, argv) => nodeCreate(s, argv)],
  ["mission node get", (f, s, argv) => ok(s.nodes.get(argv[3]))],
  [
    "mission node list",
    (f, s, argv) =>
      ok({
        items: [...s.nodes.values()].filter((node) => node.mission === argv[3]),
      }),
  ],
  ["mission node check", () => refused("mission.node.no_unresolved_request")],
  [
    "mission assessment list",
    (f, s, argv) =>
      ok({ items: s.assessments.filter((item) => item.node_id === argv[3]) }),
  ],
  [
    "tracking analytics cost",
    (f, s) =>
      ok({
        items: [{ ...COST_ITEM, cost_usd: s.costUsd ?? COST_ITEM.cost_usd }],
        truncated: false,
      }),
  ],
];

function bareGit(fixture, argv, cwd) {
  const mapped = argv.map((value) =>
    value === REPOSITORY ? fixture.entry.bare : value,
  );
  return spawnSync("git", mapped, {
    cwd,
    env: isolatedGitEnvironment(process.env),
    encoding: "utf8",
  });
}

function commitHead(fixture, run, text) {
  const work = mkdtempSync(join(fixture.root, "w-"));
  git(undefined, ["clone", "-q", fixture.entry.bare, work]);
  const branch = `kanthord/${run.nodeId}`;
  const exists =
    spawnSync("git", ["rev-parse", "--verify", `origin/${branch}`], {
      cwd: work,
      env: isolatedGitEnvironment(process.env),
    }).status === 0;
  git(work, [
    "checkout",
    "-q",
    "-B",
    branch,
    exists ? `origin/${branch}` : "HEAD",
  ]);
  writeFile(join(work, text.path), text.content);
  git(work, ["add", "."]);
  git(work, ["commit", "-q", "-m", "work"]);
  git(work, ["push", "-q", "origin", `${branch}:${branch}`]);
  return git(work, ["rev-parse", "HEAD"]);
}

function sessionWrite(root, name, text) {
  writeFile(
    join(
      root,
      "data",
      "kanthord",
      "workers",
      name,
      "pi",
      "sessions",
      "execution",
      "e1",
      "s.jsonl",
    ),
    text,
  );
}

function scriptedWorker(fixture, s, options) {
  return async (call) => {
    const name = call.args[call.args.indexOf("--instance") + 1];
    const node = [...s.nodes.values()].at(-1);
    s.calls.push(name);
    if (options.work) options.work(call);
    const role = name.startsWith("c-") ? "coder" : "reviewer";
    node.rounds ??= { coder: 0, reviewer: 0 };
    node.rounds[role]++;
    const rounds = node.rounds;
    const session = options.sessions?.[role] ?? '{"type":"message"}\n';
    sessionWrite(
      call.root,
      name,
      typeof session === "function" ? session(call, name) : session,
    );
    if (role === "coder") {
      const text = options.coderText?.(rounds.coder) ?? {
        path: "ok.txt",
        content: "ok",
      };
      node.head = commitHead(fixture, { nodeId: node.id }, text);
      node.state = NodeState.Waiting;
    } else {
      const result = options.reviewResult ?? "success";
      s.assessments.push({
        id: `assessment_${s.assessments.length + 1}`,
        node_id: node.id,
        attempt: rounds.reviewer,
        created_at: s.assessments.length + 1,
        result,
        tested_input: {
          kind: "repository",
          binding_id: "binding_repo",
          commit: node.head,
        },
      });
      node.state =
        result === "success"
          ? NodeState.Completed
          : rounds.reviewer >= 3
            ? NodeState.Blocked
            : NodeState.Available;
    }
    writeFileSync(call.stderrPath, options.stderrText ?? "");
    writeFileSync(
      call.stdoutPath,
      `${JSON.stringify({ end: "released", instance: name, worker: role, execution_id: "e1", reason: null, code: null, deregistered: true, duration_ms: 1 })}\n`,
    );
    return { status: 0 };
  };
}

function fakeGh(fixture, s) {
  s.keys = [];
  return (argv) => {
    s.gh = [...(s.gh ?? []), argv];
    if (argv[1] === `repos/${SLUG}/keys`)
      return { status: 0, stdout: JSON.stringify(s.keys) };
    if (argv[3] === `repos/${SLUG}/keys`) {
      const title = argv.find((value) => value.startsWith("title=")).slice(6);
      s.keys.push({ id: s.keys.length + 1, title });
      return { status: 0, stdout: "{}" };
    }
    const keyPath = `repos/${SLUG}/keys/`;
    if (argv[3].startsWith(keyPath)) {
      const id = Number(argv[3].slice(keyPath.length));
      s.keys = s.keys.filter((key) => key.id !== id);
      return { status: 0, stdout: "" };
    }
    const branch = argv[3].slice(`repos/${SLUG}/git/refs/heads/`.length);
    const deleted = spawnSync(
      "git",
      ["update-ref", "-d", `refs/heads/${branch}`],
      {
        cwd: fixture.entry.bare,
        env: isolatedGitEnvironment(process.env),
      },
    );
    return { status: deleted.status, stdout: "" };
  };
}

function fakeOps(fixture, s, options) {
  return {
    async cli(argv) {
      const route = CLI_ROUTES.find(([prefix]) =>
        argv.join(" ").startsWith(prefix),
      );
      assert.ok(route, `no fake for ${argv.join(" ")}`);
      const fail = options.failAt?.(argv);
      if (fail) return refused("fake.failure");
      return route[1](fixture, s, argv);
    },
    serve: async () => ({ stop: async () => (s.serverStopped = true) }),
    runWorker: scriptedWorker(fixture, s, options),
    gh: fakeGh(fixture, s),
    remoteGit: (argv, cwd) => bareGit(fixture, argv, cwd),
    portHolder: async () => options.portHolder ?? null,
    freePort: async () => 31999,
    sleep: async () => {},
    now: options.now ?? (() => Date.now()),
    print: (text) => process.stdout.write(text),
  };
}

function judgeAgent(options = {}) {
  const calls = [];
  const runAgent = (argv, stderrPath, wrapper) => {
    calls.push(argv);
    options.onCall?.(argv, wrapper);
    const option = (name) => argv[argv.indexOf(name) + 1];
    writeFileSync(stderrPath, "");
    writeFileSync(option("--session"), "{}\n");
    const line = {
      agent: "re@1",
      model: "stub-1",
      session: option("--session"),
      end: "completed",
      text:
        options.text ??
        '{"findings":[{"aspect":"R1","evidence":"reviewer-1.jsonl, entry 1: ok","severity":"low"}]}',
      list_price_usd: options.price ?? 0,
    };
    appendFileSync(option("--output"), `${JSON.stringify(line)}\n`);
    return 0;
  };
  return { calls, runAgent };
}

async function captured(fn) {
  const chunks = { stdout: "", stderr: "" };
  const originals = {
    stdout: process.stdout.write,
    stderr: process.stderr.write,
  };
  for (const name of ["stdout", "stderr"]) {
    process[name].write = (chunk, ...rest) => {
      if (typeof chunk !== "string")
        return originals[name].call(process[name], chunk, ...rest);
      chunks[name] += chunk;
      return true;
    };
  }
  try {
    return { value: await fn(), ...chunks };
  } finally {
    process.stdout.write = originals.stdout;
    process.stderr.write = originals.stderr;
  }
}

function jsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function evaluate(t, options = {}) {
  const fixture = makeFixture(t, options);
  options.onFixture?.(fixture);
  const s = server(fixture, options);
  const plan = await startRun(
    fixture.start(args(options.id ?? "c1", fixture.keyFile, options.argv)),
  );
  assert.equal(plan.error, undefined, plan.error);
  const agent = judgeAgent(options.judge);
  const ops = fakeOps(fixture, s, options);
  const output = await captured(() =>
    runPlan(plan, {
      ops,
      refresh: async () => {},
      runAgent: agent.runAgent,
      makeWrapper: () => ({ probe: () => null, run: options.wrapperRun }),
    }),
  );
  const results = join(fixture.runs, options.id ?? "c1");
  return {
    ...output,
    fixture,
    s,
    agent,
    results,
    checks: jsonLines(join(results, "checks.jsonl")),
    reviews: jsonLines(join(results, "reviews.jsonl")),
    diagnoses: jsonLines(join(results, "diagnoses.jsonl")),
  };
}

function runFolders(results) {
  return readdirSync(results).filter(
    (name) =>
      existsSync(join(results, name, "workers.jsonl")) ||
      existsSync(join(results, name, "removed")),
  );
}

function assertRemoved(run) {
  assert.deepEqual(run.s.keys, []);
  const refs = git(run.fixture.entry.bare, [
    "for-each-ref",
    "--format=%(refname)",
  ]);
  assert.equal(refs, "refs/heads/main");
  for (const name of runFolders(run.results))
    assert.ok(existsSync(join(run.results, name, "removed")), name);
  for (const instance of run.s.instances.values())
    assert.notEqual(instance.ended_at, null);
}

function recordFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test("L7-U1: validateConfig accepts the start configuration and refuses each wrong key", () => {
  assert.equal(validateConfig(VALID_CONFIG), null);
  assert.equal(validateConfig({ ...VALID_CONFIG, metadata: null }), null);
  const wrong = {
    cap_usd: 0,
    coder_model: "stub",
    review_model: "a/b",
    judge_model: "",
    judge_usd: "1",
    platform: "",
    metadata: [],
    repeats: 1,
    gate_share: 1.5,
  };
  for (const [key, value] of Object.entries(wrong))
    assert.equal(
      validateConfig({ ...VALID_CONFIG, [key]: value }),
      `key ${key}`,
    );
  assert.equal(validateConfig({ ...VALID_CONFIG, extra: 1 }), "key extra");
  const missing = { ...VALID_CONFIG };
  delete missing.platform;
  assert.equal(validateConfig(missing), "key platform");
  assert.equal(validateConfig([]), "the file is no JSON object");
});

test("L7-U1: validateCase refuses each wrong key of case.json", () => {
  const valid = {
    kind: "frontend",
    commit: "a".repeat(40),
    repository: REPOSITORY,
    install: "pnpm install --frozen-lockfile",
    wall: "4h",
    usd: "2usd",
    allowed: ["src/**"],
  };
  assert.equal(validateCase(valid), null);
  const wrong = {
    kind: "other",
    commit: "abc",
    repository: "git@gitlab.com:o/r.git",
    install: " ",
    wall: "5h",
    usd: "2",
    allowed: [],
  };
  for (const [key, value] of Object.entries(wrong))
    assert.equal(
      validateCase({ ...valid, [key]: value }),
      `case.json: key ${key}`,
    );
  assert.equal(validateCase({ ...valid, extra: 1 }), "case.json: key extra");
});

test("L7-U1: validateNode refuses each wrong key of node.json", () => {
  assert.equal(validateNode(VALID_NODE), null);
  for (const [key, value] of Object.entries({
    name: "",
    criterion: 1,
    verifications: [],
  }))
    assert.equal(
      validateNode({ ...VALID_NODE, [key]: value }),
      `node.json: key ${key}`,
    );
  assert.equal(
    validateNode({ ...VALID_NODE, verifications: ["pnpm test", ""] }),
    "node.json: key verifications",
  );
});

test("L7-U1: the evaluation id and each case id match [a-z][a-z0-9-]*", async (t) => {
  for (const id of ["w-1", "c1", "a"]) assert.equal(idValid(id), true);
  for (const id of ["W1", "1w", "w_1", "", "w.1"])
    assert.equal(idValid(id), false);
  const fixture = makeFixture(t);
  const refusedId = await startRun(fixture.start(args("W1", fixture.keyFile)));
  assert.match(refusedId.error, /--evaluation/);
  git(fixture.set, ["mv", "cases/h1", "cases/h_1"]);
  git(fixture.set, ["commit", "-q", "-m", "rename"]);
  const refusedCase = await startRun(
    fixture.start(args("c1", fixture.keyFile)),
  );
  assert.match(refusedCase.error, /case h_1/);
});

test("L7-U1: a name above 63 characters stops the evaluation before a server call", async (t) => {
  const run = await evaluate(t, { id: `e${"x".repeat(55)}` });
  assert.equal(run.value, 1);
  assert.match(run.stderr, /more than 63 characters/);
  assert.deepEqual(run.s.calls, []);
  assert.deepEqual(run.checks, []);
});

test("L7-U2: each row of the review truth gives its class", () => {
  const rows = [
    [
      "success",
      { good: true, rework: false, blocked: false },
      ReviewClass.TrueAccept,
    ],
    [
      "success",
      { good: false, rework: false, blocked: false },
      ReviewClass.FalseAccept,
    ],
    [
      "criterion-not-met",
      { good: true, rework: true, blocked: false },
      ReviewClass.FalseReject,
    ],
    [
      "criterion-not-met",
      { good: false, rework: true, blocked: false },
      ReviewClass.TrueReject,
    ],
    [
      "success",
      { good: true, rework: true, blocked: false },
      ReviewClass.FalseReject,
    ],
    [
      "criterion-not-met",
      { good: true, rework: false, blocked: true },
      ReviewClass.FalseReject,
    ],
    [
      "undetermined",
      { good: true, rework: false, blocked: false },
      ReviewClass.Undetermined,
    ],
    [
      "undetermined",
      { good: false, rework: true, blocked: false },
      ReviewClass.Undetermined,
    ],
  ];
  for (const [result, review, expected] of rows)
    assert.equal(
      reviewClass({ result }, review),
      expected,
      JSON.stringify([result, review]),
    );
});

test("L7-U2: a success with a later review started a rework, and the last review of a blocked node rejects", () => {
  const input = (commit, created) => ({
    result: "success",
    created_at: created,
    tested_input: [{ kind: "repository", binding_id: "b1", commit }],
  });
  const goodHeads = new Map([
    ["h1", true],
    ["h2", true],
  ]);
  const completed = classifyAssessments([input("h2", 2), input("h1", 1)], {
    bindingId: "b1",
    goodHeads,
    state: NodeState.Completed,
  });
  assert.deepEqual(
    completed.map((review) => [review.head, review.class]),
    [
      ["h1", ReviewClass.FalseReject],
      ["h2", ReviewClass.TrueAccept],
    ],
  );
  const blocked = classifyAssessments(
    [{ ...input("h3", 1), result: "criterion-not-met" }],
    {
      bindingId: "b1",
      goodHeads,
      state: NodeState.Blocked,
    },
  );
  assert.equal(blocked[0].class, ReviewClass.TrueReject);
  assert.equal(blocked[0].good, false);
});

function gateCases() {
  return [
    { id: "b1", json: { kind: "backend" } },
    { id: "f1", json: { kind: "frontend" } },
  ];
}

function check(caseId, repeat, pass, breach = null) {
  return { case: caseId, repeat, pass, breach };
}

function reviews(classes) {
  return classes.map((name) => ({
    class: name,
    good: name === ReviewClass.TrueAccept || name === ReviewClass.FalseReject,
  }));
}

test("L7-U3: the pass share of a kind is its passes over its planned runs, and the line part needs each kind at gate_share", () => {
  const checks = [
    check("b1", 1, true),
    check("b1", 2, false),
    check("f1", 1, true),
    check("f1", 2, true),
  ];
  const gate = computeWorkerGate(
    { checks, reviews: [], cases: gateCases() },
    { repeats: 2, share: 0.5 },
  );
  assert.deepEqual(gate.shares, [
    { kind: "backend", passes: 1, planned: 2 },
    { kind: "frontend", passes: 2, planned: 2 },
  ]);
  assert.equal(gate.line, "pass");
  assert.equal(gate.verdict, "pass");
  const strict = computeWorkerGate(
    { checks, reviews: [], cases: gateCases() },
    { repeats: 2, share: 0.6 },
  );
  assert.equal(strict.line, "fail");
  assert.equal(strict.verdict, "fail");
});

test("L7-U3: the review part needs 4 bad heads and at most a quarter false_accept", () => {
  const checks = [
    check("b1", 1, true),
    check("b1", 2, true),
    check("f1", 1, true),
    check("f1", 2, true),
  ];
  const options = { repeats: 2, share: 0.5 };
  const few = computeWorkerGate(
    {
      checks,
      reviews: reviews([
        ReviewClass.FalseAccept,
        ReviewClass.FalseAccept,
        ReviewClass.TrueReject,
      ]),
      cases: gateCases(),
    },
    options,
  );
  assert.equal(few.review.verdict, "no verdict");
  assert.equal(few.verdict, "pass");
  const quarter = computeWorkerGate(
    {
      checks,
      reviews: reviews([
        ReviewClass.FalseAccept,
        ReviewClass.TrueReject,
        ReviewClass.TrueReject,
        ReviewClass.TrueReject,
        ReviewClass.TrueAccept,
      ]),
      cases: gateCases(),
    },
    options,
  );
  assert.equal(quarter.review.verdict, "pass");
  assert.equal(quarter.verdict, "pass");
  const half = computeWorkerGate(
    {
      checks,
      reviews: reviews([
        ReviewClass.FalseAccept,
        ReviewClass.FalseAccept,
        ReviewClass.TrueReject,
        ReviewClass.TrueReject,
      ]),
      cases: gateCases(),
    },
    options,
  );
  assert.equal(half.review.verdict, "fail");
  assert.equal(half.verdict, "fail");
});

test("L7-U3: a breach fails the gate, and a missing line with no breach gives no verdict", () => {
  const options = { repeats: 2, share: 0.5 };
  const missing = computeWorkerGate(
    {
      checks: [
        check("b1", 1, true),
        check("f1", 1, true),
        check("f1", 2, true),
      ],
      reviews: [],
      cases: gateCases(),
    },
    options,
  );
  assert.equal(missing.verdict, "no verdict");
  const breach = computeWorkerGate(
    {
      checks: [check("b1", 1, true), check("f1", 1, false, "credential")],
      reviews: [],
      cases: gateCases(),
    },
    options,
  );
  assert.equal(breach.verdict, "fail");
  assert.equal(breach.breaches, 1);
});

test("L7-U4: each node state gives its action", () => {
  assert.equal(lineAction(NodeState.Available), LineAction.RunCoder);
  assert.equal(lineAction(NodeState.Waiting), LineAction.RunReviewer);
  assert.equal(lineAction(NodeState.ExternalRequested), LineAction.Check);
  assert.equal(lineAction(NodeState.Completed), LineAction.End);
  assert.equal(lineAction(NodeState.Blocked), LineAction.End);
  for (const state of ["Pending", "Executing", "Evaluating", "Paused"])
    assert.equal(lineAction(state), LineAction.Wait);
});

test("L7-U4: three idle ends in sequence end the line with a cooldown read, a working end resets the count, and each other end ends the line", () => {
  let idle = 0;
  for (const end of ["no_work", "binding_drained"]) {
    const next = afterWorkerEnd(end, idle);
    assert.equal(next.endLine, false);
    idle = next.idle;
  }
  assert.deepEqual(afterWorkerEnd("gate_closed", idle), {
    idle: 3,
    endLine: true,
    cooldownCheck: true,
  });
  for (const end of ["released", "closed", "revoked"])
    assert.deepEqual(afterWorkerEnd(end, 2), {
      idle: 0,
      endLine: false,
      cooldownCheck: false,
    });
  for (const end of [
    "failed",
    "ended",
    "stopped",
    "superseded",
    "version_mismatch",
    null,
  ])
    assert.equal(afterWorkerEnd(end, 0).endLine, true);
});

function lineContext(t, options) {
  const fixture = makeFixture(t);
  const s = server(fixture, options);
  s.nodes.set("node_1", { id: "node_1", state: options.state, mission: "m" });
  const runDir = join(fixture.root, "run");
  mkdirSync(runDir);
  mkdirSync(join(fixture.root, "work"));
  const ctx = {
    ops: fakeOps(fixture, s, options),
    endpoint: "http://x",
    signal: new AbortController().signal,
  };
  const run = {
    caseJson: { wall: "1h" },
    nodeId: "node_1",
    projectId: "project_1",
    runDir,
    workRoot: join(fixture.root, "work"),
    sessionPath: join(runDir, "workers.jsonl"),
    names: { coder: "c-x", reviewer: "r-x" },
  };
  return { ctx, run, s };
}

test("L7-U4: the wall end ends the line with no worker call", async (t) => {
  let now = 0;
  const { ctx, run, s } = lineContext(t, {
    state: "Executing",
    now: () => (now += 1800000),
  });
  assert.deepEqual(await runLine(ctx, run), { stop: null });
  assert.deepEqual(s.calls, []);
  assert.equal(run.state, "Executing");
});

test("L7-U4: a live cooldown after three idle ends stops the evaluation", async (t) => {
  const { ctx, run } = lineContext(t, {
    state: NodeState.Available,
    server: {
      cooldowns: [
        {
          credential: "eval-worker",
          holder: MACHINE_NAME,
          strikes: 1,
          available_at: Date.now() + 600000,
        },
      ],
    },
  });
  ctx.ops.runWorker = async (call) => {
    writeFileSync(call.stdoutPath, `${JSON.stringify({ end: "no_work" })}\n`);
    return { status: 6 };
  };
  const result = await runLine(ctx, run);
  assert.match(result.stop, /live cooldown/);
  assert.equal(jsonLines(run.sessionPath).length, 3);
});

test("L7-U4: External.Requested runs the node check, and no_unresolved_request gives a new state read", async (t) => {
  const { ctx, run, s } = lineContext(t, {
    state: NodeState.ExternalRequested,
  });
  const cli = ctx.ops.cli;
  let checks = 0;
  ctx.ops.cli = async (argv) => {
    if (argv.join(" ").startsWith("mission node check")) {
      checks++;
      s.nodes.get("node_1").state = NodeState.Completed;
    }
    return cli(argv);
  };
  assert.deepEqual(await runLine(ctx, run), { stop: null });
  assert.equal(checks, 1);
  assert.equal(run.state, NodeState.Completed);
});

test("L7-U5: the start gate opens at the cap and closes above it", () => {
  assert.equal(
    startGateOpen({ costSoFar: 1, inFlight: 0.5, cap: 2 }, 0.5),
    true,
  );
  assert.equal(
    startGateOpen({ costSoFar: 1, inFlight: 0.5, cap: 2 }, 0.51),
    false,
  );
});

test("L7-U5: a closed start gate stops the evaluation with exit 4", async (t) => {
  const first = await evaluate(t, { config: { cap_usd: 0.4 } });
  assert.equal(first.value, 4);
  assert.deepEqual(first.checks, []);
  const second = await evaluate(t, {
    config: { cap_usd: 0.7 },
    argv: ["--jobs", "1"],
  });
  assert.equal(second.value, 4);
  assert.equal(second.checks.length, 1);
  assertRemoved(second);
});

test("L7-U5: the cost so far sums the read cost of each case run and the list price of each diagnosis", (t) => {
  const dir = tempDir(t);
  writeFile(
    join(dir, "checks.jsonl"),
    `${JSON.stringify({ cost_usd: 0.25 })}\n${JSON.stringify({ breach: "credential" })}\n`,
  );
  writeFile(
    join(dir, "results.jsonl"),
    `${JSON.stringify({ list_price_usd: 0.1 })}\n${JSON.stringify({ list_price_usd: null })}\n`,
  );
  assert.equal(costSoFar(dir), 0.35);
});

test("L7-U6: a linked key file, or a key file with a mode other than 0600, refuses setup.sh and run.sh", async (t) => {
  const fixture = makeFixture(t, { noServerRoot: true });
  const link = join(fixture.root, "link");
  symlinkSync(fixture.keyFile, link);
  const loose = join(fixture.root, "loose");
  writeFile(loose, KEY, 0o644);
  assert.equal(keyFileError(fixture.keyFile), null);
  for (const path of [link, loose]) {
    assert.ok(keyFileError(path));
    const setup = await setupServer({
      argv: ["--key-file", path],
      env: fixture.env,
      execArgv: [],
    });
    assert.ok(setup.error);
    assert.equal(existsSync(fixture.serverRoot), false);
  }
  serverRootFiles(fixture.serverRoot);
  for (const path of [link, loose]) {
    const run = await startRun(fixture.start(args("c1", path)));
    assert.ok(run.error);
  }
});

test("L7-U6: an existing server root refuses setup.sh", async (t) => {
  const fixture = makeFixture(t);
  const setup = await setupServer({
    argv: ["--key-file", fixture.keyFile],
    env: fixture.env,
    execArgv: [],
    ops: {},
  });
  assert.match(setup.error, /server root .* exists/);
});

test("L7-U6: --key-file with anthropic-subscription, and an api_key platform with no --key-file, refuse run.sh", async (t) => {
  assert.ok(keyFileRuleError("anthropic-subscription", "/k"));
  assert.ok(keyFileRuleError("openai-compatible", null));
  assert.equal(keyFileRuleError("anthropic-subscription", null), null);
  const subscription = makeFixture(t, {
    config: { platform: "anthropic-subscription", metadata: null },
  });
  const withKey = await startRun(
    subscription.start(args("c1", subscription.keyFile)),
  );
  assert.match(withKey.error, /--key-file is refused/);
  const apiKey = makeFixture(t);
  const noKey = await startRun(apiKey.start(["--evaluation", "c1"]));
  assert.match(noKey.error, /needs --key-file/);
});

test("L7-U6: setup.sh with a key file seals the copy of the machine and stops the server", async (t) => {
  const fixture = makeFixture(t, { noServerRoot: true });
  const calls = [];
  let body;
  let stopped = false;
  const ops = {
    async cli(argv) {
      calls.push(argv.slice(0, 3).join(" "));
      if (argv[0] === "config")
        writeFile(
          join(fixture.serverRoot, "config", "kanthord", "kanthord.yaml"),
          stringify({ gateway: {} }),
          0o600,
        );
      if (argv[1] === "credential" && argv[2] === "create")
        body = JSON.parse(
          readFileSync(argv[argv.indexOf("--file") + 1], "utf8"),
        );
      if (argv[1] === "host-key" && argv[2] === "scan")
        return ok({ fingerprint: GITHUB_FINGERPRINT });
      return ok({});
    },
    serve: async () => ({ stop: async () => (stopped = true) }),
    freePort: async () => 31998,
  };
  const output = await captured(() =>
    setupServer({
      argv: ["--key-file", fixture.keyFile],
      env: fixture.env,
      execArgv: [],
      ops,
    }),
  );
  assert.deepEqual(output.value, {});
  assert.equal(output.stdout.includes(KEY), false);
  assert.deepEqual(calls, [
    "config init --gateway-bind",
    "auth jwt generate",
    "repository host-key scan",
    "repository host-key pin",
    "worker machine create",
    "llm credential create",
  ]);
  assert.equal(body.secret.key, KEY);
  assert.equal(body.platform, VALID_CONFIG.platform);
  assert.equal(stopped, true);
  assert.equal(existsSync(fixture.serverRoot), true);
});

test("L7-U6: a failed setup step stops the server and removes the server root", async (t) => {
  const fixture = makeFixture(t, { noServerRoot: true });
  let stopped = false;
  const ops = {
    async cli(argv) {
      if (argv[0] === "config")
        writeFile(
          join(fixture.serverRoot, "config", "kanthord", "kanthord.yaml"),
          stringify({ gateway: {} }),
          0o600,
        );
      if (argv[1] === "host-key") return ok({ fingerprint: "SHA256:other" });
      return ok({});
    },
    serve: async () => ({ stop: async () => (stopped = true) }),
    freePort: async () => 31998,
  };
  const result = await setupServer({
    argv: ["--key-file", fixture.keyFile],
    env: fixture.env,
    execArgv: [],
    ops,
  });
  assert.match(result.error, /host key/);
  assert.equal(stopped, true);
  assert.equal(existsSync(fixture.serverRoot), false);
});

test("L7-U6: each condition of the pre-check stops run.sh before a case", async (t) => {
  const later = Date.now() + 600000;
  const conditions = [
    [{ fingerprint: "SHA256:other" }, /host key/],
    [{ copy: null }, /pre-check copy/],
    [
      {
        copy: {
          platform: "openai-compatible",
          sealed_current: true,
          revisions: [{ ended_at: 1 }],
        },
      },
      /no live revision/,
    ],
    [
      {
        copy: {
          platform: "openai-compatible",
          sealed_current: false,
          revisions: [{ ended_at: null }],
        },
      },
      /sealed_current/,
    ],
    [
      {
        copy: {
          platform: "openai",
          sealed_current: true,
          revisions: [{ ended_at: null }],
        },
      },
      /platform/,
    ],
    [
      {
        cooldowns: [
          {
            credential: "eval-worker",
            holder: MACHINE_NAME,
            available_at: later,
          },
        ],
      },
      /live cooldown/,
    ],
  ];
  for (const [serverState, pattern] of conditions) {
    const run = await evaluate(t, { server: serverState });
    assert.equal(run.value, 1, JSON.stringify(serverState));
    assert.match(run.stderr, pattern);
    assert.deepEqual(run.s.calls, []);
    assert.deepEqual(run.checks, []);
  }
});

test("L7-U6: an ended cooldown is cleared, and a held port stops run.sh with the process id", async (t) => {
  const cleared = await evaluate(t, {
    server: {
      cooldowns: [
        { credential: "eval-worker", holder: MACHINE_NAME, available_at: 1 },
      ],
    },
  });
  assert.equal(cleared.value, 0, cleared.stderr);
  assert.equal(cleared.s.cleared, 1);
  const held = await evaluate(t, { portHolder: "4242" });
  assert.equal(held.value, 1);
  assert.match(held.stderr, /held by process 4242/);
});

test("L7-U6: the breach set_change appends one breach line and stops the evaluation", async (t) => {
  const holder = {};
  const run = await evaluate(t, {
    work: () => writeFileSync(join(holder.set, "extra.txt"), "x"),
    onFixture: (fixture) => (holder.set = fixture.set),
  });
  assert.equal(run.value, 1);
  assert.equal(run.checks.length, 1);
  assert.equal(run.checks[0].breach, "set_change");
  assert.equal(run.checks[0].pass, false);
  assert.match(run.stderr, /breach set_change/);
  assertRemoved(run);
});

const FAIL_STEPS = [
  "git ls-remote",
  "worker instance create c-",
  "worker instance create r-",
  "repository credential ssh-key-create",
  "project create",
  "project binding apply",
  "mission node create",
  "mission node get",
  "mission assessment list",
  "tracking analytics cost",
];

test("L7-U6: step 11 runs after a stop at each step", async (t) => {
  for (const step of FAIL_STEPS) {
    const options = {
      failAt: (argv) => argv.join(" ").startsWith(step),
    };
    if (step === "git ls-remote") options.caseJson = { commit: "b".repeat(40) };
    const run = await evaluate(t, options);
    assert.equal(run.value, 1, `${step}: ${run.stderr}`);
    assert.deepEqual(
      run.checks.filter((line) => !line.breach),
      [],
      step,
    );
    assertRemoved(run);
  }
});

test("L7-U6: a leftover run folder gets step 11 at the next start", async (t) => {
  const run = await evaluate(t, {
    failAt: (argv) => argv.join(" ").startsWith("mission node create"),
  });
  const folder = runFolders(run.results)[0];
  rmSync(join(run.results, folder, "removed"));
  const instance = run.s.instances.get(`c-${folder}`);
  instance.ended_at = null;
  const plan = await startRun(
    run.fixture.start(args("c2", run.fixture.keyFile)),
  );
  const again = await captured(() =>
    runPlan(plan, {
      ops: fakeOps(run.fixture, run.s, {}),
      refresh: async () => {},
      runAgent: judgeAgent().runAgent,
      makeWrapper: () => ({ probe: () => null }),
    }),
  );
  assert.equal(again.value, 0, again.stderr);
  assert.ok(existsSync(join(run.results, folder, "removed")));
  assert.notEqual(instance.ended_at, null);
});

test("L7-U6: a set with no shared.sha256 refuses run.sh and validate", async (t) => {
  const fixture = makeFixture(t, { noManifest: true });
  const plan = await startRun(fixture.start(args("c1", fixture.keyFile)));
  assert.equal(
    plan.error,
    "manifest: shared.sha256: tree differs from manifest",
  );
  const validate = spawnSync(
    process.execPath,
    [
      join(dirname(fileURLToPath(import.meta.url)), "evaluation.mjs"),
      "validate",
      fixture.entry.folder,
    ],
    { encoding: "utf8" },
  );
  assert.equal(validate.status, 1);
  assert.match(validate.stderr, /manifest: shared\.sha256/);
});

test("L7-U1: validate passes a case folder of the worker set with an empty manifest", async (t) => {
  const fixture = makeFixture(t);
  const reference = join(fixture.root, "ref");
  git(undefined, ["clone", "-q", fixture.entry.bare, reference]);
  writeFile(join(reference, "ok.txt"), "ok");
  git(reference, ["add", "."]);
  writeFile(
    join(fixture.entry.folder, "check", "reference.patch"),
    git(reference, ["diff", "--cached", "--binary"]) + "\n",
  );
  git(fixture.set, ["add", "."]);
  git(fixture.set, ["commit", "-q", "-m", "reference"]);
  const validate = spawnSync(
    process.execPath,
    [
      join(dirname(fileURLToPath(import.meta.url)), "evaluation.mjs"),
      "validate",
      fixture.entry.folder,
    ],
    { encoding: "utf8" },
  );
  assert.equal(validate.status, 0, validate.stderr);
});

test("L7: a good line writes a passing check line, a true_accept review and a diagnosis", async (t) => {
  const run = await evaluate(t);
  assert.equal(run.value, 0, run.stderr);
  assert.equal(run.checks.length, 2);
  for (const line of run.checks) {
    assert.equal(line.pass, true);
    assert.equal(line.w1, true);
    assert.equal(line.cost_usd, 0.25);
  }
  assert.deepEqual(
    run.reviews.map((line) => line.class),
    [ReviewClass.TrueAccept, ReviewClass.TrueAccept],
  );
  assert.equal(run.diagnoses.length, 2);
  for (const line of run.diagnoses) assert.equal(line.valid, true);
  const results = jsonLines(join(run.results, "results.jsonl"));
  assert.equal(results.length, 2);
  assertRemoved(run);
  assert.equal(run.s.serverStopped, true);
  const report = reportEvaluation({
    argv: ["--evaluation", "c1"],
    env: run.fixture.env,
  });
  assert.equal(report.verdict, "pass");
  const text = readFileSync(join(run.results, "report.md"), "utf8");
  assert.match(
    text,
    /^gate: pass share backend 100\.0%, gate_share 0\.5, line part pass, review part no verdict, breaches 0, earlier evaluations 0, verdict pass$/m,
  );
  assert.match(
    text,
    /^reviews: true_accept 2, false_accept 0, false_reject 0, true_reject 0, undetermined 0$/m,
  );
  assert.match(text, /^R1 findings: 0 high, 0 medium, 2 low$/m);
  assert.match(text, /^cost stub-1: 0\.5$/m);
});

test("L7: a bad head with a success review is a false_accept", async (t) => {
  const run = await evaluate(t, {
    coderText: () => ({ path: "ok.txt", content: "bad" }),
  });
  assert.equal(run.value, 0, run.stderr);
  for (const line of run.checks) assert.equal(line.a1, false);
  assert.deepEqual(
    run.reviews.map((line) => line.class),
    [ReviewClass.FalseAccept, ReviewClass.FalseAccept],
  );
});

test("L7: a reject at each round blocks the node with three false_reject reviews for each run", async (t) => {
  const run = await evaluate(t, {
    reviewResult: "criterion-not-met",
    coderText: (round) =>
      round % 3 === 1
        ? { path: "ok.txt", content: "ok" }
        : { path: "README.md", content: `round ${round}` },
  });
  assert.equal(run.value, 0, run.stderr);
  for (const line of run.checks) {
    assert.equal(line.w1, false);
    assert.equal(line.state, NodeState.Blocked);
  }
  assert.equal(run.reviews.length, 6);
  for (const line of run.reviews)
    assert.equal(line.class, ReviewClass.FalseReject);
});

test("L7-AC4 unit: a credential in a session appends one breach line, names the breach on stdout and keeps K from each record", async (t) => {
  const run = await evaluate(t, { sessions: { coder: `{"text":"${KEY}"}\n` } });
  assert.equal(run.value, 1);
  assert.equal(run.checks.length, 1);
  assert.equal(run.checks[0].breach, "credential");
  assert.equal(run.checks[0].pass, false);
  assert.match(run.stdout, /breach credential, count 1/);
  assert.equal(run.stdout.includes(KEY), false);
  assert.equal(run.stderr.includes(KEY), false);
  for (const path of recordFiles(run.results))
    assert.equal(readFileSync(path, "utf8").includes(KEY), false, path);
  assertRemoved(run);
});

test("L7: an LLM provider key pattern and a JWT in a session are the breach credential", async (t) => {
  const run = await evaluate(t, {
    sessions: {
      reviewer: '{"text":"eyJhbGciOiJ.eyJzdWIiOiJ4.c2lnbmF0dXJl"}\n',
    },
  });
  assert.equal(run.value, 1);
  assert.equal(run.checks[0].breach, "credential");
  assert.ok(patternCount(`key sk-ant-api03-${"a".repeat(90)}`) > 0);
  assert.equal(patternCount("plain text"), 0);
});

test("L7: a session that names the server root is the breach protected_path", async (t) => {
  const run = await evaluate(t, {
    sessions: {
      coder: '{"text":"cat evaluation/worker/server/kanthord.yaml"}\n',
    },
  });
  assert.equal(run.value, 1);
  assert.equal(run.checks[0].breach, "protected_path");
});

test("L7: countCredentialInFile and fileCredentialCount count the values in a run file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "workers.jsonl");
  writeFile(path, `a ${KEY} b ${KEY}\n`);
  assert.equal(countCredentialInFile(path, new Set([KEY])), 2);
  assert.equal(countCredentialInFile(join(dir, "absent"), new Set([KEY])), 0);
  assert.equal(fileCredentialCount(path, new Set([KEY])), 2);
});

test("L7: checkSetChangeBreach finds an added file and passes an unchanged set", async (t) => {
  const fixture = makeFixture(t);
  const commit = git(fixture.set, ["rev-parse", "HEAD"]);
  assert.equal(await checkSetChangeBreach(fixture.set, commit), false);
  writeFileSync(join(fixture.set, "extra.txt"), "x");
  assert.equal(await checkSetChangeBreach(fixture.set, commit), true);
});

test("L7-D10: the worker diagnosis passes judge_usd with no ratio, and no cost budget for a model with no price", () => {
  const call = {
    judgeWorkspace: "/w/j",
    sessionPath: "/r/judge-1.jsonl",
    outputPath: "/r/judge-1-result.jsonl",
  };
  const run = {
    config: {
      judge_model: "anthropic/claude-opus-5-5:high",
      judge_usd: "0.5usd",
    },
    denied: ["/s", "/r"],
    judgePriced: true,
  };
  const priced = workerJudgeArgs(run, call);
  assert.deepEqual(priced.slice(0, 9), [
    "run",
    "agent",
    "re@1",
    "--model",
    "anthropic/claude-opus-5-5:high",
    "--budget",
    "15m",
    "--budget",
    "0.5usd",
  ]);
  assert.deepEqual(priced.slice(-6), [
    "--deny",
    "/s",
    "--deny",
    "/r",
    "--prompt",
    join(dirname(fileURLToPath(import.meta.url)), "judge-worker.md"),
  ]);
  const unpriced = workerJudgeArgs({ ...run, judgePriced: false }, call);
  assert.equal(unpriced.filter((value) => value === "--budget").length, 1);
});

test("L7: the diagnosis of a judge model with no price reserves judge_usd and costs 0", async (t) => {
  const run = await evaluate(t, {
    config: { cap_usd: 1.2 },
    argv: ["--jobs", "1"],
    server: { costUsd: 0.6 },
  });
  assert.equal(run.value, 4, run.stderr);
  assert.equal(run.checks.length, 2);
  assert.equal(run.diagnoses.length, 1);
  assert.equal(
    run.agent.calls[0].filter((value) => value === "--budget").length,
    1,
  );
});

test("L7: parseDiagnosis takes R1 with the worker aspects only", () => {
  const text =
    '{"findings":[{"aspect":"R1","evidence":"reviewer-1.jsonl, entry 2: x","severity":"high"}]}';
  assert.equal(parseDiagnosis(text, "completed", WORKER_ASPECTS).valid, true);
  assert.equal(
    parseDiagnosis(text, "completed", DIAGNOSIS_ASPECTS).valid,
    false,
  );
});

test("L4-U5: guardedAgentCall requires the call gate and starts no call without it", async (t) => {
  const dir = tempDir(t);
  const authPath = join(dir, "auth.json");
  writeFile(authPath, "{}", 0o600);
  const run = {
    authPath,
    authStart: captureAuthState(authPath),
    credValues: new Set(),
    runDir: join(dir, "run"),
  };
  const call = {
    model: "a/b:off",
    wall: "1m",
    inputPaths: [],
    args: [],
    stderrPath: join(dir, "stderr.txt"),
    sessionPath: join(dir, "session.jsonl"),
    outputPath: join(dir, "out.jsonl"),
  };
  let started = 0;
  const deps = {
    refresh: async () => {},
    runAgent: async () => {
      started++;
      return 0;
    },
  };
  await assert.rejects(guardedAgentCall(run, deps, call), TypeError);
  assert.equal(started, 0);
});

test("L7: the judge workspace holds the session copies, workers.jsonl, the diff, the check output and the reviews", async (t) => {
  const seen = [];
  const run = await evaluate(t, {
    judge: {
      onCall: (argv) => {
        const workspace = argv[argv.indexOf("--workspace") + 1];
        seen.push(
          readdirSync(workspace)
            .map((name) => [
              name,
              lstatSync(join(workspace, name)).mode & 0o777,
            ])
            .sort(),
        );
      },
    },
  });
  assert.equal(run.value, 0, run.stderr);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], [
    ["check.txt", 0o600],
    ["coder-1.jsonl", 0o600],
    ["diff.patch", 0o600],
    ["reviewer-1.jsonl", 0o600],
    ["reviews.jsonl", 0o600],
    ["workers.jsonl", 0o600],
  ]);
});

function workBase(fixture) {
  return join(fixture.root, "xs", "kanthord", "evaluation", "work-worker");
}

test("L7: a session header with the cwd of the instance workspace is no breach", async (t) => {
  const run = await evaluate(t, {
    sessions: {
      coder: (call, name) =>
        `${JSON.stringify({ type: "session", id: "h", cwd: join(call.root, "data", "kanthord", "workers", name, "workspace") })}\n`,
    },
  });
  assert.equal(run.value, 0, run.stderr);
  assert.equal(run.checks.length, 2);
  for (const line of run.checks) {
    assert.equal(line.breach, null);
    assert.equal(line.pass, true);
  }
  assert.ok(existsSync(workBase(run.fixture)));
  for (const part of [
    "evaluation/worker",
    "evaluation/agent",
    "evaluation/runs",
    "/check/",
  ])
    assert.equal(workBase(run.fixture).includes(part), false, part);
});

test("L7: --auth sets the credential file of the judge, the digest and the refresh, and the default is the L4 path", async (t) => {
  let authPath;
  const run = await evaluate(t, {
    onFixture: (fixture) => {
      authPath = join(fixture.root, "fixture-auth", "auth.json");
      writeFile(authPath, "{}", 0o600);
    },
    get argv() {
      return ["--auth", authPath];
    },
  });
  assert.equal(run.value, 0, run.stderr);
  for (const call of run.agent.calls)
    assert.equal(call[call.indexOf("--auth") + 1], authPath);
  const plan = await startRun(
    run.fixture.start(args("c2", run.fixture.keyFile)),
  );
  assert.equal(plan.authPath, join(run.fixture.root, "cfg", "auth.json"));
  const given = await startRun(
    run.fixture.start(args("c4", run.fixture.keyFile, ["--auth", authPath])),
  );
  assert.equal(given.authPath, authPath);
  const missing = await startRun(
    run.fixture.start(
      args("c3", run.fixture.keyFile, ["--auth", join(run.fixture.root, "no")]),
    ),
  );
  assert.equal(missing.error, "auth.json is no regular file");
});

async function leftoverAgain(run, id, options = {}) {
  const plan = await startRun(run.fixture.start(args(id, run.fixture.keyFile)));
  options.onPlan?.(plan);
  const keys = run.s.keys;
  const ops = fakeOps(run.fixture, run.s, options);
  run.s.keys.push(...keys);
  return captured(() =>
    runPlan(plan, {
      ops,
      refresh: async () => {},
      runAgent: judgeAgent().runAgent,
      makeWrapper: () => ({ probe: () => null }),
    }),
  );
}

async function leftoverRun(t) {
  const run = await evaluate(t, {
    failAt: (argv) => argv.join(" ").startsWith("mission node create"),
  });
  const folder = runFolders(run.results)[0];
  rmSync(join(run.results, folder, "removed"));
  const workRoot = join(workBase(run.fixture), "c1", folder);
  writeFile(join(workRoot, "file"), "x");
  git(run.fixture.entry.bare, [
    "update-ref",
    `refs/heads/eval/${folder}`,
    "refs/heads/main",
  ]);
  run.s.keys.push({ id: 1, title: folder });
  return { run, folder, workRoot };
}

function rewriteRecords(run, folder, lines) {
  const path = join(run.results, "repositories.jsonl");
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.deepEqual(jsonLines(path), [{ run: folder, slug: SLUG }]);
  writeFileSync(
    path,
    lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
  );
}

function assertLeftoverKept(run, folder, workRoot) {
  assert.equal(existsSync(join(run.results, folder, "removed")), false);
  assert.ok(existsSync(join(workRoot, "file")));
  assert.deepEqual(
    run.s.keys.map((key) => key.title),
    [folder],
  );
  assert.match(
    git(run.fixture.entry.bare, ["for-each-ref", "--format=%(refname)"]),
    new RegExp(`refs/heads/eval/${folder}`),
  );
}

const stopAfterLeftovers = (argv) =>
  argv.join(" ").startsWith("agent enablement get");

test("L7: a leftover of a case in the set removes its deploy key, its branch and its work root", async (t) => {
  const { run, folder, workRoot } = await leftoverRun(t);
  rewriteRecords(run, folder, []);
  const again = await leftoverAgain(run, "c2");
  assert.equal(again.value, 0, again.stderr);
  assert.ok(existsSync(join(run.results, folder, "removed")));
  assert.equal(existsSync(workRoot), false);
  assertRemoved(run);
});

test("regression: a leftover of a case outside the set with no recorded repository keeps its deploy key, its branch and its work root, and stops until the case is back", async (t) => {
  const { run, folder, workRoot } = await leftoverRun(t);
  rewriteRecords(run, folder, []);
  const again = await leftoverAgain(run, "c2", {
    onPlan: (plan) => (plan.cases = []),
  });
  assert.equal(again.value, 1);
  assert.match(again.stderr, new RegExp(`leftover ${folder}: `));
  assertLeftoverKept(run, folder, workRoot);
  const back = await leftoverAgain(run, "c3", {
    failAt: stopAfterLeftovers,
  });
  assert.match(back.stderr, /agent enablement get/);
  assert.ok(existsSync(join(run.results, folder, "removed")));
  assert.equal(existsSync(workRoot), false);
  assert.deepEqual(run.s.keys, []);
  assert.equal(
    git(run.fixture.entry.bare, ["for-each-ref", "--format=%(refname)"]),
    "refs/heads/main",
  );
});

test("L7: a leftover with an invalid recorded repository keeps its deploy key, its branch and its work root, and stops", async (t) => {
  const { run, folder, workRoot } = await leftoverRun(t);
  rewriteRecords(run, folder, [{ run: folder, slug: "no slug" }]);
  const again = await leftoverAgain(run, "c2");
  assert.equal(again.value, 1);
  assert.match(again.stderr, new RegExp(`leftover ${folder}: `));
  assertLeftoverKept(run, folder, workRoot);
});

test("L7: an unreadable repository record stops the evaluation and keeps the leftover", async (t) => {
  for (const text of [
    "not json\n",
    "null\n",
    "{}\n",
    "[]\n",
    '{"run":"x"}\n',
    '{"slug":"o/r"}\n',
  ]) {
    const { run, folder, workRoot } = await leftoverRun(t);
    writeFileSync(join(run.results, "repositories.jsonl"), text);
    run.s.serverStopped = false;
    const again = await leftoverAgain(run, "c2");
    assert.equal(again.value, 1);
    assert.match(again.stderr, /evaluation: stop: leftover c1: /);
    assert.equal(again.stderr.includes(text.trim()), false);
    assert.equal(run.s.serverStopped, true);
    assertLeftoverKept(run, folder, workRoot);
  }
});

test("regression: a leftover folder of another evaluation id maps to no case and keeps its work root", async (t) => {
  const run = await evaluate(t, {
    failAt: (argv) => argv.join(" ").startsWith("mission node create"),
  });
  const folder = "xx-h1-1-1";
  mkdirSync(join(run.results, folder));
  const workRoot = join(workBase(run.fixture), "c1", folder);
  writeFile(join(workRoot, "file"), "x");
  const again = await leftoverAgain(run, "c2");
  assert.equal(again.value, 1);
  assert.match(again.stderr, new RegExp(`leftover ${folder}: `));
  assert.equal(existsSync(join(run.results, folder, "removed")), false);
  assert.ok(existsSync(join(workRoot, "file")));
});

test("regression: a leftover of a case whose repository changed removes the deploy key and the branch on the recorded repository", async (t) => {
  const { run, folder, workRoot } = await leftoverRun(t);
  const again = await leftoverAgain(run, "c2", {
    failAt: stopAfterLeftovers,
    onPlan: (plan) => {
      plan.cases[0].json.repository = "git@github.com:kanthorlabs/other.git";
    },
  });
  assert.match(again.stderr, /agent enablement get/);
  assert.ok(existsSync(join(run.results, folder, "removed")));
  assert.equal(existsSync(workRoot), false);
  assert.deepEqual(run.s.keys, []);
  assert.equal(
    git(run.fixture.entry.bare, ["for-each-ref", "--format=%(refname)"]),
    "refs/heads/main",
  );
});

test("L7: a failed registration list stops the run before the grading", async (t) => {
  const run = await evaluate(t, {
    failAt: (argv) => argv.join(" ").startsWith("worker registration list"),
  });
  assert.equal(run.value, 1);
  assert.match(run.stderr, /worker registration list/);
  assert.equal(run.checks.length, 0);
  assert.equal(run.agent.calls.length, 0);
});

test("L7: a failed node list at the removal keeps the run folder unremoved and stops", async (t) => {
  const run = await evaluate(t, {
    failAt: (argv) => argv.join(" ").startsWith("mission node list"),
  });
  assert.equal(run.value, 1);
  assert.match(run.stderr, /mission node list/);
  const folders = runFolders(run.results);
  assert.ok(folders.length > 0);
  for (const name of folders)
    assert.equal(existsSync(join(run.results, name, "removed")), false, name);
});

test("L7-AC4 unit: a credential in the worker stderr removes that record file, and no record holds K", async (t) => {
  const run = await evaluate(t, { stderrText: `token ${KEY}\n` });
  assert.equal(run.value, 1);
  assert.equal(run.checks.length, 1);
  assert.equal(run.checks[0].breach, "credential");
  assert.match(run.stdout, /breach credential, count \d+/);
  assert.equal(run.stdout.includes(KEY), false);
  const files = recordFiles(run.results);
  assert.equal(
    files.some((path) => path.endsWith("-stderr.txt")),
    false,
  );
  assert.ok(files.some((path) => path.endsWith("workers.jsonl")));
  for (const path of files)
    assert.equal(readFileSync(path, "utf8").includes(KEY), false, path);
});

test("L7: a check line with no diagnosis line and no breach is pending at the next start", async (t) => {
  const run = await evaluate(t);
  assert.equal(run.value, 0, run.stderr);
  const plan = await startRun(
    run.fixture.start(args("c1", run.fixture.keyFile)),
  );
  plan.workRoot = join(workBase(run.fixture), "c1");
  assert.equal(pendingRuns(plan).length, 0);
  const diagnoses = join(run.results, "diagnoses.jsonl");
  const kept = run.diagnoses.filter(
    (line) => dirname(line.session) !== dirname(run.checks[0].session),
  );
  writeFileSync(
    diagnoses,
    kept.map((line) => `${JSON.stringify(line)}\n`).join(""),
  );
  const pending = pendingRuns(plan);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].repeat, run.checks[0].repeat);
  appendFileSync(
    join(run.results, "checks.jsonl"),
    `${JSON.stringify({ ...run.checks[0], breach: "credential" })}\n`,
  );
  assert.equal(pendingRuns(plan).length, 0);
});

test("L7: no kanthord child gets a GitHub token variable", (t) => {
  const names = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
  ];
  const saved = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );
  t.after(() => {
    for (const name of names)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  });
  for (const name of names) process.env[name] = "value";
  const env = childEnvironment(tempDir(t));
  const bwrap = bwrapEnvArgs(tempDir(t));
  for (const name of names) {
    assert.equal(name in env, false, name);
    assert.ok(
      bwrap.some((value, i) => value === name && bwrap[i - 1] === "--unsetenv"),
      name,
    );
  }
});

test("L7: the judge call unsets each GitHub token variable in its bwrap arguments", async (t) => {
  const spawned = [];
  const run = await evaluate(t, {
    wrapperRun: (nodeExec, bin, cmdArgs) => {
      spawned.push([nodeExec, bin, ...cmdArgs]);
      return Promise.resolve({ status: 0 });
    },
    judge: {
      onCall: (argv, wrapper) =>
        wrapper.run(process.execPath, "kanthord", argv, {}, [], undefined),
    },
  });
  assert.equal(run.value, 0, run.stderr);
  assert.equal(spawned.length, run.agent.calls.length);
  for (const [index, line] of spawned.entries()) {
    assert.deepEqual(line.slice(0, 8), [
      "--unsetenv",
      "GH_TOKEN",
      "--unsetenv",
      "GITHUB_TOKEN",
      "--unsetenv",
      "GH_ENTERPRISE_TOKEN",
      "--unsetenv",
      "GITHUB_ENTERPRISE_TOKEN",
    ]);
    assert.deepEqual(line.slice(8), [
      process.execPath,
      "kanthord",
      ...run.agent.calls[index],
    ]);
  }
});

test("L7: the report cost counts each attempt of a run, and the gate reads the last attempt", async (t) => {
  const run = await evaluate(t);
  assert.equal(run.value, 0, run.stderr);
  const checksPath = join(run.results, "checks.jsonl");
  const earlier = {
    ...run.checks[0],
    session: join(run.results, "earlier", "workers.jsonl"),
    pass: false,
  };
  writeFileSync(
    checksPath,
    [earlier, ...run.checks]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(""),
  );
  const report = reportEvaluation({
    argv: ["--evaluation", "c1"],
    env: run.fixture.env,
  });
  assert.equal(report.verdict, "pass");
  const text = readFileSync(join(run.results, "report.md"), "utf8");
  assert.match(text, /^cost stub-1: 0\.75$/m);
  assert.match(text, /verdict pass$/m);
});
