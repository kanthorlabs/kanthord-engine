import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { platform, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse, stringify } from "yaml";
import { directories } from "../../../dist/kernel/xdg.js";
import { deriveClientSecret } from "../../../dist/gateway/auth/jwt.js";
import { GATEWAY_STARTED_MESSAGE } from "../../../dist/gateway/constants.js";
import {
  findPatternText,
  SensitiveRule,
} from "../../../dist/agent/sensitive-text.js";
import {
  appendJsonLine,
  breachCheckLine,
  captureAuthState,
  CENTS_PER_DOLLAR,
  checkManifestDiff,
  checkProxyEnv,
  checkSetChangeBreach,
  cloneSteps,
  countCredentialInFile,
  createAuthGate,
  credentialStop,
  DIAGNOSIS_ASPECTS,
  DIAGNOSIS_SEVERITIES,
  DIRECTORY_MODE,
  EXIT_OK,
  EXIT_STOP,
  FILE_MODE,
  gatedRefresh,
  git,
  gitOutput,
  gradeRun,
  hasProtectedPath,
  isObject,
  KIND_FRONTEND,
  modelBlend,
  osDenyArgs,
  osDenyWrapper,
  parseModelSelection,
  parseUsdCents,
  parseWallMs,
  PROFILE_RE,
  PROTECTED_PATH_PARTS,
  protectedPathStrings,
  readJsonFile,
  readJsonLines,
  readModelPrices,
  refreshAuth,
  runAgentProcess,
  runDiagnosis,
  spawnToPromise,
  STOP_CAP,
  validateCaseFolder,
} from "../shared/evaluation.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const RUNNER_DIR = dirname(SCRIPT_PATH);
const ENGINE_ROOT = resolve(RUNNER_DIR, "../../..");
const BIN = join(ENGINE_ROOT, "bin", "kanthord.mjs");
const JUDGE_PROMPT = join(RUNNER_DIR, "judge-worker.md");
const LINUX_PLATFORM = "linux";
const LOOPBACK = "127.0.0.1";
const EXIT_USAGE = 2;
const EXIT_NO_VERDICT = 3;
const EXIT_CAP = 4;
const MIN_JOBS = 1;
const MAX_JOBS = 4;
const DEFAULT_JOBS = 2;
const MIN_REPEATS = 2;
const MAX_WALL_MS = 4 * 3600000;
const MAX_NAME_LENGTH = 63;
const ID_RE = /^[a-z][a-z0-9-]*$/;
const HEX_COMMIT_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_RE =
  /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/;
const KIND_VALUES = ["backend", KIND_FRONTEND];
const CONFIG_KEYS = [
  "cap_usd",
  "coder_model",
  "review_model",
  "judge_model",
  "judge_usd",
  "platform",
  "metadata",
  "repeats",
  "gate_share",
];
const CASE_KEYS = [
  "kind",
  "commit",
  "repository",
  "install",
  "wall",
  "usd",
  "allowed",
];
const NODE_KEYS = ["name", "criterion", "verifications"];
const CASE_FILES = [
  "node.json",
  "repo.bundle",
  "setup.sh",
  "task.md",
  "check/check.sh",
  "check/tests",
  "check/reference.patch",
];
export const WORKER_ASPECTS = [...DIAGNOSIS_ASPECTS, "R1"];
const COUNTED_ASPECTS = ["A5", "A6", "A7", "R1"];
const SUBSCRIPTION_PLATFORM = "anthropic-subscription";
const CREDENTIAL_NAME = "eval-worker";
const AGENT_PROVIDER = "eval-worker";
export const MACHINE_NAME = "eval-machine";
const LOGIN_INSTANCE = "eval-login";
const CODER_WORKER = "coder@1";
const REVIEWER_WORKER = "reviewer@1";
const PROFILE_SWE = "swe@1";
const GITHUB_HOST = "github.com";
export const GITHUB_FINGERPRINT =
  "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";
const CODER_BUDGET = { wall_time_ms: 2700000, turns: 150 };
const REVIEWER_BUDGET = { wall_time_ms: 1200000, turns: 60 };
const REPOSITORY_BINDING = "repo";
const CODER_BINDING = "coder";
const REVIEWER_BINDING = "reviewer";
const RUN_WAIT = "60s";
const CHECK_WAIT_MS = 30000;
const STATE_WAIT_MS = 5000;
const IDLE_LIMIT = 3;
const JUDGE_WALL = "15m";
const READY_LIMIT_MS = 120000;
const POLL_MS = 250;
const LOGIN_POLL_MS = 5000;
const CONNECT_POLL_MS = 1000;
const STOP_GRACE_MS = 10000;
const PAGE_LIMIT = "100";
const REMOVED_MARK = "removed";
const REPOSITORIES_FILE = "repositories.jsonl";
const WORKERS_FILE = "workers.jsonl";
const SECRET_REFUSED_CODE = "agent.secret_refused";
const NO_UNRESOLVED_REQUEST = "mission.node.no_unresolved_request";
const NOT_FOUND = "not_found";
const JWT_RE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const PID_RE = /pid=(\d+)/;
const STOP_BREACH = "breach";
const BREACH_PROTECTED_PATH = "protected_path";
const BREACH_SET_CHANGE = "set_change";
export const NodeState = {
  Available: "Available",
  Waiting: "Waiting",
  Blocked: "Blocked",
  Completed: "Completed",
  ExternalRequested: "External.Requested",
};
export const LineAction = {
  RunCoder: "run_coder",
  RunReviewer: "run_reviewer",
  Check: "check",
  Wait: "wait",
  End: "end",
};
const IDLE_ENDS = ["no_work", "binding_drained", "gate_closed"];
const WORKING_ENDS = ["released", "closed", "revoked"];
export const ReviewClass = {
  TrueAccept: "true_accept",
  FalseAccept: "false_accept",
  FalseReject: "false_reject",
  TrueReject: "true_reject",
  Undetermined: "undetermined",
};
const RESULT_SUCCESS = "success";
const RESULT_UNDETERMINED = "undetermined";
const VERDICT_PASS = "pass";
const VERDICT_FAIL = "fail";
const VERDICT_NONE = "no verdict";
const NONE_TEXT = "none";
const GITHUB_TOKEN_ENV = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];
const CHILD_ENV_UNSET = [
  "KANTHORD_CONFIG",
  "KANTHORD_ENDPOINT",
  "KANTHORD_TOKEN",
  "KANTHORD_WORKER_CONFIG",
  "KANTHORD_MACHINE_CONFIG",
  ...GITHUB_TOKEN_ENV,
];

function keyError(json, required) {
  for (const key of required) {
    if (!(key in json)) return key;
  }
  return Object.keys(json).find((key) => !required.includes(key)) ?? null;
}

function nonBlank(value) {
  return typeof value === "string" && value.trim() !== "";
}

export function idValid(id) {
  return typeof id === "string" && ID_RE.test(id);
}

function configValueError(json) {
  if (typeof json.cap_usd !== "number" || !(json.cap_usd > 0)) return "cap_usd";
  for (const key of ["coder_model", "review_model", "judge_model"])
    if (parseModelSelection(json[key]) === null) return key;
  if (parseUsdCents(json.judge_usd) === null) return "judge_usd";
  if (!nonBlank(json.platform)) return "platform";
  if (json.metadata !== null && !isObject(json.metadata)) return "metadata";
  if (!Number.isInteger(json.repeats) || json.repeats < MIN_REPEATS)
    return "repeats";
  const share = json.gate_share;
  if (typeof share !== "number" || !(share > 0) || share > 1)
    return "gate_share";
  return null;
}

export function validateConfig(json) {
  if (!isObject(json)) return "the file is no JSON object";
  const key = keyError(json, CONFIG_KEYS) ?? configValueError(json);
  return key === null ? null : `key ${key}`;
}

function caseValueError(json) {
  if (!KIND_VALUES.includes(json.kind)) return "kind";
  if (typeof json.commit !== "string" || !HEX_COMMIT_RE.test(json.commit))
    return "commit";
  if (typeof json.repository !== "string") return "repository";
  if (!REPOSITORY_RE.test(json.repository)) return "repository";
  if (!nonBlank(json.install)) return "install";
  const wallMs = parseWallMs(json.wall);
  if (wallMs === null || wallMs > MAX_WALL_MS) return "wall";
  if (parseUsdCents(json.usd) === null) return "usd";
  if (!Array.isArray(json.allowed) || json.allowed.length === 0)
    return "allowed";
  return json.allowed.every(nonBlank) ? null : "allowed";
}

export function validateCase(json) {
  if (!isObject(json)) return "case.json is no JSON object";
  const key = keyError(json, CASE_KEYS) ?? caseValueError(json);
  return key === null ? null : `case.json: key ${key}`;
}

function nodeValueError(json) {
  if (!nonBlank(json.name)) return "name";
  if (!nonBlank(json.criterion)) return "criterion";
  const { verifications } = json;
  if (!Array.isArray(verifications) || verifications.length === 0)
    return "verifications";
  return verifications.every(nonBlank) ? null : "verifications";
}

export function validateNode(json) {
  if (!isObject(json)) return "node.json is no JSON object";
  const key = keyError(json, NODE_KEYS) ?? nodeValueError(json);
  return key === null ? null : `node.json: key ${key}`;
}

function readCase(caseFolder) {
  if (!idValid(basename(caseFolder)))
    return { error: `the case id ${basename(caseFolder)} has a wrong form` };
  const caseJson = readJsonFile(join(caseFolder, "case.json"));
  const nodeJson = readJsonFile(join(caseFolder, "node.json"));
  const error = validateCase(caseJson) ?? validateNode(nodeJson);
  return error ? { error } : { caseJson, nodeJson };
}

export const CASE_LAYOUT = {
  setFromCase: "../..",
  files: CASE_FILES,
  pathParts: [...PROTECTED_PATH_PARTS, "evaluation/worker"],
  readCase,
};

function readCases(evalSetDir) {
  const casesDir = join(evalSetDir, "cases");
  const names = existsSync(casesDir) ? readdirSync(casesDir).sort() : [];
  const cases = [];
  for (const id of names) {
    const folder = join(casesDir, id);
    if (!lstatSync(folder).isDirectory()) continue;
    const read = readCase(folder);
    if (read.error) return { error: `case ${id}: ${read.error}` };
    cases.push({ id, folder, json: read.caseJson, node: read.nodeJson });
  }
  if (cases.length === 0) return { error: `no case in ${casesDir}` };
  return { cases };
}

export function assessmentHead(assessment, bindingId) {
  const input = assessment.tested_input;
  if (Array.isArray(input))
    return (
      input.find((entry) => entry.binding_id === bindingId)?.commit ?? null
    );
  return input?.commit ?? null;
}

export function reviewClass(assessment, review) {
  if (assessment.result === RESULT_UNDETERMINED)
    return ReviewClass.Undetermined;
  const accepts =
    assessment.result === RESULT_SUCCESS && !review.rework && !review.blocked;
  if (accepts)
    return review.good ? ReviewClass.TrueAccept : ReviewClass.FalseAccept;
  return review.good ? ReviewClass.FalseReject : ReviewClass.TrueReject;
}

export function classifyAssessments(assessments, line) {
  const ordered = [...assessments].sort((a, b) =>
    a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
  );
  return ordered.map((assessment, index) => {
    const head = assessmentHead(assessment, line.bindingId);
    const good = head !== null && line.goodHeads.get(head) === true;
    const last = index === ordered.length - 1;
    const review = {
      good,
      rework: !last,
      blocked: last && line.state === NodeState.Blocked,
    };
    return { assessment, head, good, class: reviewClass(assessment, review) };
  });
}

function kindShares(checks, cases, repeats) {
  const kindOf = new Map(cases.map((entry) => [entry.id, entry.json.kind]));
  const shares = [];
  for (const kind of KIND_VALUES) {
    const planned =
      cases.filter((entry) => entry.json.kind === kind).length * repeats;
    if (planned === 0) continue;
    const passes = checks.filter(
      (line) => kindOf.get(line.case) === kind && line.pass && !line.breach,
    ).length;
    shares.push({ kind, passes, planned });
  }
  return shares;
}

function reviewPart(reviews) {
  const bad = reviews.filter((line) => !line.good);
  const falseAccepts = bad.filter(
    (line) => line.class === ReviewClass.FalseAccept,
  ).length;
  if (bad.length < 4) return { verdict: VERDICT_NONE, bad: bad.length };
  const verdict = falseAccepts * 4 <= bad.length ? VERDICT_PASS : VERDICT_FAIL;
  return { verdict, bad: bad.length, falseAccepts };
}

export function computeWorkerGate(records, options) {
  const { checks, reviews, cases } = records;
  const shares = kindShares(checks, cases, options.repeats);
  const linePass = shares.every((s) => s.passes / s.planned >= options.share);
  const review = reviewPart(reviews);
  const breaches = checks.filter((line) => line.breach).length;
  const planned = cases.length * options.repeats;
  let verdict = VERDICT_PASS;
  if (!linePass || review.verdict === VERDICT_FAIL) verdict = VERDICT_FAIL;
  if (checks.length < planned) verdict = VERDICT_NONE;
  if (breaches > 0) verdict = VERDICT_FAIL;
  return {
    verdict,
    shares,
    line: linePass ? VERDICT_PASS : VERDICT_FAIL,
    review,
    breaches,
  };
}

export function lineAction(state) {
  if (state === NodeState.Completed || state === NodeState.Blocked)
    return LineAction.End;
  if (state === NodeState.Available) return LineAction.RunCoder;
  if (state === NodeState.Waiting) return LineAction.RunReviewer;
  if (state === NodeState.ExternalRequested) return LineAction.Check;
  return LineAction.Wait;
}

export function afterWorkerEnd(end, idleCount) {
  if (IDLE_ENDS.includes(end)) {
    const idle = idleCount + 1;
    return {
      idle,
      endLine: idle >= IDLE_LIMIT,
      cooldownCheck: idle >= IDLE_LIMIT,
    };
  }
  if (WORKING_ENDS.includes(end))
    return { idle: 0, endLine: false, cooldownCheck: false };
  return { idle: 0, endLine: true, cooldownCheck: false };
}

export function startGateOpen(spend, reserve) {
  return spend.costSoFar + spend.inFlight + reserve <= spend.cap;
}

export function keyFileError(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return "the key file is absent";
  if (st.isSymbolicLink()) return "the key file is a symbolic link";
  if (!st.isFile()) return "the key file is no regular file";
  if ((st.mode & 0o777) !== FILE_MODE) return "the key file mode is not 0600";
  return null;
}

export function keyFileRuleError(platformName, keyFile) {
  if (platformName === SUBSCRIPTION_PLATFORM && keyFile !== null)
    return `--key-file is refused with the platform ${SUBSCRIPTION_PLATFORM}`;
  if (platformName !== SUBSCRIPTION_PLATFORM && keyFile === null)
    return `the platform ${platformName} needs --key-file`;
  return null;
}

function usdOf(value) {
  return parseUsdCents(value) / CENTS_PER_DOLLAR;
}

function toPrivateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: DIRECTORY_MODE });
  chmodSync(path, DIRECTORY_MODE);
  return path;
}

function xdgEnvironment(root) {
  return {
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
  };
}

function makeRoot(root) {
  toPrivateDirectory(root);
  for (const path of Object.values(xdgEnvironment(root)))
    toPrivateDirectory(path);
  return root;
}

export function childEnvironment(root) {
  const env = { ...process.env, ...xdgEnvironment(root) };
  for (const name of CHILD_ENV_UNSET) delete env[name];
  return env;
}

function configDir(root) {
  return join(root, "config", "kanthord");
}

function serverConfigPath(root) {
  return join(configDir(root), "kanthord.yaml");
}

function machineFile(root) {
  return join(configDir(root), "machines", `${MACHINE_NAME}.yaml`);
}

function instanceFile(root, name) {
  return join(configDir(root), "workers", `${name}.yaml`);
}

export function evaluationPaths(env) {
  const dirs = directories(env);
  const base = join(dirs.state, "evaluation", "worker");
  return {
    evalSetDir: join(dirs.data, "evaluation", "worker"),
    serverRoot: join(base, "server"),
    resultsBaseDir: join(base, "runs"),
    workBaseDir: join(dirs.state, "evaluation", "work-worker"),
  };
}

function cliResult(child) {
  return new Promise((resolveResult) => {
    const output = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output.stdout += chunk));
    child.stderr.on("data", (chunk) => (output.stderr += chunk));
    child.once("error", () => resolveResult({ code: null, ...output }));
    child.once("close", (code) => resolveResult({ code, ...output }));
  });
}

function startProcess(args, env, logPath) {
  const fd = openSync(logPath, "a", FILE_MODE);
  const child = spawn(process.execPath, [BIN, ...args], {
    env,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  const closed = new Promise((done) => child.once("close", done));
  return {
    child,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
      child.kill("SIGTERM");
      await closed;
      clearTimeout(kill);
    },
  };
}

async function untilLogged(handle, logPath, text) {
  const deadline = Date.now() + READY_LIMIT_MS;
  while (Date.now() < deadline) {
    if (handle.child.exitCode !== null) return false;
    if (readFileSync(logPath, "utf8").includes(text)) return true;
    await delay(POLL_MS);
  }
  return false;
}

function portHolder(port) {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => {
      const ss = spawnSync("ss", ["-Hltnp", `sport = :${port}`], {
        encoding: "utf8",
      });
      done(PID_RE.exec(ss.stdout ?? "")?.[1] ?? "unknown");
    });
    server.listen(port, LOOPBACK, () => server.close(() => done(null)));
  });
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, LOOPBACK, () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

function remoteGit(args, cwd) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function bwrapEnvArgs(root) {
  return [
    ...CHILD_ENV_UNSET.flatMap((name) => ["--unsetenv", name]),
    ...Object.entries(xdgEnvironment(root)).flatMap(([name, value]) => [
      "--setenv",
      name,
      value,
    ]),
  ];
}

export function tokenFreeWrapper(wrapper) {
  return {
    ...wrapper,
    run(nodeExec, bin, cmdArgs, output, allowed, signal) {
      const [first, second, ...rest] = [
        ...GITHUB_TOKEN_ENV.flatMap((name) => ["--unsetenv", name]),
        nodeExec,
        bin,
        ...cmdArgs,
      ];
      return wrapper.run(first, second, rest, output, allowed, signal);
    },
  };
}

export function hostOps(paths) {
  const serverEnv = childEnvironment(paths.serverRoot);
  const serveLog = join(paths.serverRoot, "serve.log");
  return {
    cli: (args) =>
      cliResult(
        spawn(process.execPath, [BIN, ...args], {
          env: serverEnv,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      ),
    async serve() {
      const handle = startProcess(["serve"], serverEnv, serveLog);
      if (await untilLogged(handle, serveLog, GATEWAY_STARTED_MESSAGE))
        return handle;
      await handle.stop();
      return null;
    },
    async serveWorker(root, endpoint) {
      const log = join(root, "serve.log");
      return startProcess(
        [
          "serve",
          "worker",
          "--instance",
          LOGIN_INSTANCE,
          "--endpoint",
          endpoint,
        ],
        childEnvironment(root),
        log,
      );
    },
    runWorker(call) {
      const out = openSync(call.stdoutPath, "w", FILE_MODE);
      const err = openSync(call.stderrPath, "w", FILE_MODE);
      const args = [
        ...osDenyArgs(paths.deniedRoots, [call.root, call.runDir]),
        ...bwrapEnvArgs(call.root),
        process.execPath,
        BIN,
        ...call.args,
      ];
      return spawnToPromise(
        "bwrap",
        args,
        { stdout: out, stderr: err },
        call.signal,
      ).finally(() => {
        closeSync(out);
        closeSync(err);
      });
    },
    gh: (args) =>
      spawnSync("gh", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    remoteGit,
    portHolder,
    freePort,
    sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => {}),
    now: () => Date.now(),
    print: (text) => process.stdout.write(text),
  };
}

function jsonOf(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

async function cliJson(ops, args) {
  const result = await ops.cli(args);
  if (result.code !== 0) return { error: cliError(args, result) };
  const json = jsonOf(result);
  return json === null ? { error: `${args.join(" ")}: no JSON` } : { json };
}

function cliError(args, result) {
  const code = /([a-z_]+(?:\.[a-z_]+)+)/.exec(result.stderr ?? "")?.[1];
  return `${args.slice(0, 3).join(" ")} exit ${result.code}${code ? ` ${code}` : ""}`;
}

function bodyFile(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(body), { mode: FILE_MODE });
  return path;
}

function serverPort(serverRoot) {
  return parse(readFileSync(serverConfigPath(serverRoot), "utf8")).gateway.port;
}

function setServerPort(serverRoot, port) {
  const path = serverConfigPath(serverRoot);
  const config = parse(readFileSync(path, "utf8"));
  config.gateway.port = port;
  writeFileSync(`${path}.tmp`, stringify(config), { mode: FILE_MODE });
  renameSync(`${path}.tmp`, path);
}

function repositorySlug(repository) {
  const m = REPOSITORY_RE.exec(repository);
  return `${m[1]}/${m[2]}`;
}

function modelParts(selection) {
  const colon = selection.lastIndexOf(":");
  return {
    model_identifier: parseModelSelection(selection).id,
    reasoning_effort: selection.slice(colon + 1),
  };
}

async function hostKeyError(ops) {
  const scanned = await cliJson(ops, [
    "repository",
    "host-key",
    "scan",
    GITHUB_HOST,
  ]);
  if (scanned.error) return scanned.error;
  if (scanned.json.fingerprint !== GITHUB_FINGERPRINT)
    return `the host key of ${GITHUB_HOST} differs from the published fingerprint`;
  return null;
}

async function keyCopyError(ops, setup) {
  const dir = mkdtempSync(join(tmpdir(), "kanthord-eval-key-"));
  try {
    const body = bodyFile(dir, "credential.json", {
      name: CREDENTIAL_NAME,
      platform: setup.config.platform,
      metadata: setup.config.metadata,
      secret: { key: readFileSync(setup.keyFile, "utf8").trim() },
    });
    const created = await ops.cli([
      "llm",
      "credential",
      "create",
      "--holder",
      MACHINE_NAME,
      "--file",
      body,
    ]);
    return created.code === 0
      ? null
      : cliError(["llm", "credential", "create"], created);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function loginRows(stdout) {
  const session = /^session_id:\s+(\S+)$/m.exec(stdout)?.[1] ?? null;
  const lines = stdout.trim().split("\n");
  return { session, address: lines[lines.length - 1] };
}

async function untilConnected(ops) {
  const deadline = ops.now() + READY_LIMIT_MS;
  while (ops.now() < deadline) {
    const got = await cliJson(ops, [
      "worker",
      "instance",
      "get",
      LOGIN_INSTANCE,
    ]);
    if (got.json?.connection) return true;
    await ops.sleep(CONNECT_POLL_MS);
  }
  return false;
}

async function loginState(ops, session) {
  for (;;) {
    const status = await cliJson(ops, [
      "llm",
      "credential",
      "login-status",
      session,
    ]);
    if (status.error) return status.error;
    if (status.json.state !== "pending") return status.json.state;
    await ops.sleep(LOGIN_POLL_MS);
  }
}

async function runLogin(ops, setup, loginRoot) {
  const created = await ops.cli([
    "worker",
    "instance",
    "create",
    LOGIN_INSTANCE,
    "--worker",
    CODER_WORKER,
    "--placement",
    "worker",
    "--machine",
    MACHINE_NAME,
    "--output",
  ]);
  if (created.code !== 0)
    return cliError(["worker", "instance", "create"], created);
  placeInstanceFiles(setup.serverRoot, makeRoot(loginRoot), LOGIN_INSTANCE);
  setup.login = await ops.serveWorker(loginRoot, setup.endpoint);
  if (!(await untilConnected(ops))) return "the login instance did not connect";
  const login = await ops.cli([
    "llm",
    "credential",
    "login",
    SUBSCRIPTION_PLATFORM,
    "--mode",
    "copy_code",
    "--name",
    CREDENTIAL_NAME,
    "--holder",
    MACHINE_NAME,
  ]);
  if (login.code !== 0) return cliError(["llm", "credential", "login"], login);
  const rows = loginRows(login.stdout);
  ops.print(`session_id: ${rows.session}\naddress: ${rows.address}\n`);
  const state = await loginState(ops, rows.session);
  if (state !== "completed") return `the login ended ${state}`;
  await setup.login.stop();
  setup.login = null;
  const archived = await ops.cli([
    "worker",
    "instance",
    "archive",
    LOGIN_INSTANCE,
    "--expected-revision",
    "1",
  ]);
  if (archived.code !== 0)
    return cliError(["worker", "instance", "archive"], archived);
  rmSync(loginRoot, { recursive: true, force: true });
  return null;
}

function placeInstanceFiles(serverRoot, root, name) {
  const workers = toPrivateDirectory(join(configDir(root), "workers"));
  const machines = toPrivateDirectory(join(configDir(root), "machines"));
  renameSync(instanceFile(serverRoot, name), join(workers, `${name}.yaml`));
  chmodSync(join(workers, `${name}.yaml`), FILE_MODE);
  copyFileSync(machineFile(serverRoot), join(machines, `${MACHINE_NAME}.yaml`));
  chmodSync(join(machines, `${MACHINE_NAME}.yaml`), FILE_MODE);
}

async function setupSteps(ops, setup) {
  makeRoot(setup.serverRoot);
  const port = await ops.freePort();
  const init = await ops.cli([
    "config",
    "init",
    "--gateway-bind",
    LOOPBACK,
    "--gateway-allowed-host",
    `${LOOPBACK}:${port}`,
  ]);
  if (init.code !== 0) return cliError(["config", "init"], init);
  setServerPort(setup.serverRoot, port);
  setup.endpoint = `http://${LOOPBACK}:${port}`;
  setup.server = await ops.serve();
  if (setup.server === null) return "the server did not start";
  const jwt = await ops.cli([
    "auth",
    "jwt",
    "generate",
    "--output",
    "--endpoint",
    setup.endpoint,
  ]);
  if (jwt.code !== 0) return cliError(["auth", "jwt", "generate"], jwt);
  const hostKey = await hostKeyError(ops);
  if (hostKey) return hostKey;
  const pin = await ops.cli([
    "repository",
    "host-key",
    "pin",
    GITHUB_HOST,
    "--fingerprint",
    GITHUB_FINGERPRINT,
  ]);
  if (pin.code !== 0) return cliError(["repository", "host-key", "pin"], pin);
  const machine = await ops.cli([
    "worker",
    "machine",
    "create",
    MACHINE_NAME,
    "--output",
  ]);
  if (machine.code !== 0)
    return cliError(["worker", "machine", "create"], machine);
  if (setup.keyFile !== null) return keyCopyError(ops, setup);
  return runLogin(ops, setup, setup.loginRoot);
}

function parseSetupOptions(argv) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { "key-file": { type: "string" } },
      strict: true,
    });
    return { keyFile: values["key-file"] ?? null };
  } catch (err) {
    return { error: err.message };
  }
}

function readSetConfig(evalSetDir) {
  const path = join(evalSetDir, "config.json");
  const config = readJsonFile(path);
  const error = validateConfig(config);
  return error ? { error: `${path}: ${error}` } : { config };
}

export async function setupServer(start) {
  if (checkProxyEnv(start.env, start.execArgv))
    return { error: "NODE_USE_ENV_PROXY or --use-env-proxy is set" };
  const options = parseSetupOptions(start.argv);
  if (options.error) return options;
  if (options.keyFile !== null) {
    const keyError = keyFileError(options.keyFile);
    if (keyError) return { error: keyError };
  }
  const paths = evaluationPaths(start.env);
  if (existsSync(paths.serverRoot))
    return { error: `the server root ${paths.serverRoot} exists` };
  const read = readSetConfig(paths.evalSetDir);
  if (read.error) return read;
  const rule = keyFileRuleError(read.config.platform, options.keyFile);
  if (rule) return { error: rule };
  const ops = start.ops ?? hostOps(paths);
  const setup = {
    ...options,
    config: read.config,
    serverRoot: paths.serverRoot,
    loginRoot: join(paths.workBaseDir, LOGIN_INSTANCE),
    server: null,
    login: null,
  };
  let error;
  try {
    error = await setupSteps(ops, setup);
  } finally {
    await setup.login?.stop();
    await setup.server?.stop();
  }
  if (error) {
    rmSync(setup.loginRoot, { recursive: true, force: true });
    rmSync(paths.serverRoot, { recursive: true, force: true });
    return { error };
  }
  return {};
}

function parseRunOptions(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        evaluation: { type: "string" },
        jobs: { type: "string" },
        "key-file": { type: "string" },
        auth: { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    return { error: err.message };
  }
  if (!idValid(values.evaluation))
    return { error: "--evaluation matches [a-z][a-z0-9-]*" };
  let jobs = DEFAULT_JOBS;
  if (values.jobs !== undefined) {
    const parsed = Number(values.jobs);
    if (!Number.isInteger(parsed) || parsed < MIN_JOBS || parsed > MAX_JOBS)
      return {
        error: `--jobs is an integer from ${MIN_JOBS} to ${MAX_JOBS}`,
        usageError: true,
      };
    jobs = parsed;
  }
  return {
    evalId: values.evaluation,
    jobs,
    keyFile: values["key-file"] ?? null,
    authPath: values.auth ?? null,
  };
}

function engineCommit(engineRoot) {
  const status = gitOutput(engineRoot, ["status", "--porcelain"]);
  if (status !== "") return null;
  return gitOutput(engineRoot, ["rev-parse", "HEAD"]);
}

function iterationError(existing, plan) {
  if (existing === undefined) return null;
  if (existing.set_commit !== plan.setCommit)
    return "set_commit differs from the HEAD of the evaluation set";
  if (existing.jobs !== plan.jobs) return "--jobs differs from iteration";
  return null;
}

async function readPlanInputs(start, options) {
  const paths = evaluationPaths(start.env);
  const read = readSetConfig(paths.evalSetDir);
  if (read.error) return read;
  const rule = keyFileRuleError(read.config.platform, options.keyFile);
  if (rule) return { error: rule };
  if (options.keyFile !== null) {
    const keyError = keyFileError(options.keyFile);
    if (keyError) return { error: keyError };
  }
  const setCommit = gitOutput(paths.evalSetDir, ["rev-parse", "HEAD"]);
  if (setCommit === null)
    return { error: `no set commit in ${paths.evalSetDir}` };
  const manifestDiff = await checkManifestDiff(paths.evalSetDir);
  if (manifestDiff !== null)
    return { error: `manifest: ${manifestDiff}: tree differs from manifest` };
  const cases = readCases(paths.evalSetDir);
  if (cases.error) return cases;
  if (!existsSync(paths.serverRoot))
    return { error: `no server root ${paths.serverRoot}; run setup.sh` };
  return { paths, config: read.config, setCommit, cases: cases.cases };
}

export async function startRun(start) {
  if (checkProxyEnv(start.env, start.execArgv))
    return { error: "NODE_USE_ENV_PROXY or --use-env-proxy is set" };
  const options = parseRunOptions(start.argv);
  if (options.error) return options;
  const commit = engineCommit(start.engineRoot);
  if (commit === null) return { error: "the engine tree is dirty" };
  const inputs = await readPlanInputs(start, options);
  if (inputs.error) return inputs;
  const authPath = options.authPath ?? start.authPath;
  const authStart = captureAuthState(authPath);
  if (authStart === null) return { error: "auth.json is no regular file" };
  const prices = await start.readPrices();
  const resultsDir = join(inputs.paths.resultsBaseDir, options.evalId);
  const plan = {
    ...options,
    ...inputs.paths,
    config: inputs.config,
    cases: inputs.cases,
    setCommit: inputs.setCommit,
    engineCommit: commit,
    resultsDir,
    authPath,
    authStart,
    judgePriced:
      modelBlend(prices, parseModelSelection(inputs.config.judge_model)) !==
      null,
  };
  const iterationPath = join(resultsDir, "iteration.json");
  const existing = readJsonFile(iterationPath);
  const error = iterationError(existing, plan);
  if (error) return { error };
  toPrivateDirectory(resultsDir);
  plan.iteration = existing ?? {
    set_commit: plan.setCommit,
    engine_commit: commit,
    repeats: plan.config.repeats,
    gate_share: plan.config.gate_share,
    jobs: plan.jobs,
  };
  if (existing === undefined)
    writeFileSync(iterationPath, `${JSON.stringify(plan.iteration)}\n`, {
      mode: FILE_MODE,
    });
  appendJsonLine(join(resultsDir, "calls.jsonl"), {
    cap_usd: plan.config.cap_usd,
  });
  return plan;
}

async function serverStart(ctx) {
  const { ops, plan } = ctx;
  const upgrade = await ops.cli(["upgrade"]);
  if (upgrade.code !== 0) return cliError(["upgrade"], upgrade);
  const port = serverPort(plan.serverRoot);
  const holder = await ops.portHolder(port);
  if (holder !== null) return `the port ${port} is held by process ${holder}`;
  ctx.server = await ops.serve();
  if (ctx.server === null) return "the server did not start";
  ctx.endpoint = `http://${LOOPBACK}:${port}`;
  return null;
}

function liveRevision(credential) {
  return credential.revisions?.some((revision) => revision.ended_at === null);
}

async function copyError(ctx) {
  const got = await cliJson(ctx.ops, [
    "llm",
    "credential",
    "get",
    CREDENTIAL_NAME,
    "--holder",
    MACHINE_NAME,
  ]);
  if (got.error) return `pre-check copy: ${got.error}`;
  const copy = got.json;
  if (!liveRevision(copy)) return "pre-check copy: no live revision";
  if (copy.sealed_current !== true) return "pre-check copy: not sealed_current";
  if (copy.platform !== ctx.plan.config.platform)
    return "pre-check copy: the platform differs from config.json";
  return null;
}

async function cooldownItems(ops) {
  const listed = await cliJson(ops, ["agent", "cooldown", "list"]);
  if (listed.error) return listed;
  return {
    items: listed.json.items.filter(
      (item) =>
        item.credential === CREDENTIAL_NAME && item.holder === MACHINE_NAME,
    ),
  };
}

async function liveCooldown(ops) {
  const listed = await cooldownItems(ops);
  if (listed.error) return listed.error;
  const now = ops.now();
  return listed.items.some((item) => item.available_at > now)
    ? "a live cooldown of eval-worker holds the machine"
    : null;
}

async function cooldownError(ctx) {
  const { ops } = ctx;
  const listed = await cooldownItems(ops);
  if (listed.error) return `pre-check cooldown: ${listed.error}`;
  const now = ops.now();
  if (listed.items.some((item) => item.available_at > now))
    return "pre-check cooldown: a live cooldown of eval-worker holds the machine";
  if (listed.items.length === 0) return null;
  const cleared = await ops.cli([
    "agent",
    "cooldown",
    "clear",
    CREDENTIAL_NAME,
    "--holder",
    MACHINE_NAME,
  ]);
  return cleared.code === 0
    ? null
    : cliError(["agent", "cooldown", "clear"], cleared);
}

export async function preCheckError(ctx) {
  const hostKey = await hostKeyError(ctx.ops);
  if (hostKey) return `pre-check host key: ${hostKey}`;
  return (await copyError(ctx)) ?? (await cooldownError(ctx));
}

async function enablementError(ctx, agent, selection) {
  const { ops, plan } = ctx;
  const got = await ops.cli(["agent", "enablement", "get", agent]);
  if (got.code !== 0 && !got.stderr.includes(NOT_FOUND))
    return cliError(["agent", "enablement", "get"], got);
  const body = {
    ...(got.code === 0 ? { expected_revision: jsonOf(got).revision } : {}),
    agent_providers: [
      {
        name: AGENT_PROVIDER,
        provider: plan.config.platform,
        credential: CREDENTIAL_NAME,
      },
    ],
    default_configuration: {
      agent_provider: AGENT_PROVIDER,
      ...modelParts(selection),
    },
    fallback_configurations: [],
  };
  const file = bodyFile(ctx.filesDir, `enablement-${agent}.json`, body);
  const put = await ops.cli([
    "agent",
    "enablement",
    "put",
    agent,
    "--file",
    file,
  ]);
  return put.code === 0 ? null : cliError(["agent", "enablement", "put"], put);
}

function runIdOf(plan, entry, repeat, attempt) {
  return `${plan.evalId}-${entry.id}-${repeat}-${attempt}`;
}

function nextAttempt(plan, entry, repeat) {
  let n = 1;
  while (existsSync(join(plan.resultsDir, runIdOf(plan, entry, repeat, n))))
    n++;
  return n;
}

function planRun(plan, entry, repeat) {
  const runId = runIdOf(plan, entry, repeat, nextAttempt(plan, entry, repeat));
  const runDir = join(plan.resultsDir, runId);
  return {
    runId,
    caseId: entry.id,
    caseFolder: entry.folder,
    caseJson: entry.json,
    nodeJson: entry.node,
    repeat,
    runDir,
    workRoot: join(plan.workRoot, runId),
    sessionPath: join(runDir, WORKERS_FILE),
    resultsPath: join(plan.resultsDir, "results.jsonl"),
    checksPath: join(plan.resultsDir, "checks.jsonl"),
    reviewsPath: join(plan.resultsDir, "reviews.jsonl"),
    diagnosesPath: join(plan.resultsDir, "diagnoses.jsonl"),
    evalSetDir: plan.evalSetDir,
    setCommit: plan.setCommit,
    authPath: plan.authPath,
    authStart: plan.authStart,
    config: plan.config,
    credValues: new Set(plan.keyValues),
    denied: plan.denied,
    judgePriced: plan.judgePriced,
    limitMs: plan.limitMs,
    names: { coder: `c-${runId}`, reviewer: `r-${runId}` },
  };
}

export function pendingRuns(plan) {
  const checks = readJsonLines(join(plan.resultsDir, "checks.jsonl"));
  const diagnosed = new Set(
    readJsonLines(join(plan.resultsDir, "diagnoses.jsonl")).map((line) =>
      dirname(line.session),
    ),
  );
  const done = new Set(
    checks
      .filter((line) => line.breach || diagnosed.has(dirname(line.session)))
      .map((line) => `${line.case}:${line.repeat}`),
  );
  const runs = [];
  for (const entry of plan.cases)
    for (let repeat = 1; repeat <= plan.iteration.repeats; repeat++)
      if (!done.has(`${entry.id}:${repeat}`))
        runs.push(planRun(plan, entry, repeat));
  return runs;
}

export function costSoFar(resultsDir) {
  const checks = readJsonLines(join(resultsDir, "checks.jsonl"));
  const results = readJsonLines(join(resultsDir, "results.jsonl"));
  const sum = (lines, read) =>
    lines.reduce((total, line) => total + read(line), 0);
  return (
    sum(checks, (line) => line.cost_usd ?? 0) +
    sum(results, (line) => line.list_price_usd ?? 0)
  );
}

function spendOf(ctx, inFlight) {
  return {
    costSoFar: costSoFar(ctx.plan.resultsDir),
    inFlight,
    cap: ctx.plan.config.cap_usd,
  };
}

async function remoteHeads(ctx, run) {
  const listed = ctx.ops.remoteGit(["ls-remote", run.caseJson.repository]);
  if (listed.status !== 0)
    return { error: "git ls-remote of the case repository failed" };
  return {
    heads: listed.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"))
      .filter(([, ref]) => ref !== "HEAD"),
  };
}

async function repositoryCheckError(ctx, run) {
  if (`c-${run.runId}`.length > MAX_NAME_LENGTH)
    return `the name c-${run.runId} has more than ${MAX_NAME_LENGTH} characters`;
  const listed = await remoteHeads(ctx, run);
  if (listed.error) return listed.error;
  const only =
    listed.heads.length === 1 &&
    listed.heads[0][0] === run.caseJson.commit &&
    listed.heads[0][1] === "refs/heads/main";
  return only ? null : "the case repository holds another ref than main at C";
}

function basePushError(ctx, run) {
  const clone = join(run.workRoot, "base");
  if (
    cloneSteps(
      join(run.caseFolder, "repo.bundle"),
      clone,
      run.caseJson.commit,
    ) === null
  )
    return "the clone of repo.bundle failed";
  const pushed = ctx.ops.remoteGit(
    [
      "push",
      run.caseJson.repository,
      `${run.caseJson.commit}:refs/heads/eval/${run.runId}`,
    ],
    clone,
  );
  return pushed.status === 0 ? null : "the push of the base branch failed";
}

async function instanceError(ctx, run, role) {
  const name = run.names[role];
  const created = await ctx.ops.cli([
    "worker",
    "instance",
    "create",
    name,
    "--worker",
    role === "coder" ? CODER_WORKER : REVIEWER_WORKER,
    "--placement",
    "worker",
    "--machine",
    MACHINE_NAME,
    "--output",
  ]);
  if (created.code !== 0)
    return cliError(["worker", "instance", "create"], created);
  placeInstanceFiles(
    ctx.plan.serverRoot,
    makeRoot(join(run.workRoot, role)),
    name,
  );
  return null;
}

async function deployKeyError(ctx, run) {
  const key = await cliJson(ctx.ops, [
    "repository",
    "credential",
    "ssh-key-create",
    run.runId,
  ]);
  if (key.error) return key.error;
  const publicKey = key.json.revisions[0].metadata.public_key;
  const added = ctx.ops.gh([
    "api",
    "-X",
    "POST",
    `repos/${repositorySlug(run.caseJson.repository)}/keys`,
    "-f",
    `title=${run.runId}`,
    "-f",
    `key=${publicKey}`,
    "-F",
    "read_only=false",
  ]);
  return added.status === 0 ? null : "gh: the deploy key add failed";
}

function bindingSet(run, kindPrompt) {
  const coder = modelParts(run.config.coder_model);
  const reviewer = modelParts(run.config.review_model);
  return {
    [REPOSITORY_BINDING]: {
      kind: "repository",
      config: {
        available: true,
        platform: "github",
        address: run.caseJson.repository,
        ssh_credential: run.runId,
        prompts: { repository: kindPrompt },
        environment: { updateContentCommand: run.caseJson.install },
        strategy: {
          base_branch: `eval/${run.runId}`,
          action: { name: "push", follows: { type: "assessment_passed" } },
        },
      },
    },
    [CODER_BINDING]: {
      kind: "worker",
      config: {
        worker: CODER_WORKER,
        worker_instances: [run.names.coder],
        resource_budget: CODER_BUDGET,
        entries: [{ agent: PROFILE_SWE, ...coder }],
      },
    },
    [REVIEWER_BINDING]: {
      kind: "worker",
      config: {
        worker: REVIEWER_WORKER,
        worker_instances: [run.names.reviewer],
        resource_budget: REVIEWER_BUDGET,
        entries: [{ agent: PROFILE_RE, ...reviewer }],
      },
    },
  };
}

async function projectError(ctx, run) {
  const project = await cliJson(ctx.ops, [
    "project",
    "create",
    "--name",
    run.runId,
  ]);
  if (project.error) return project.error;
  run.projectId = project.json.id;
  const kindPrompt = readFileSync(
    join(run.evalSetDir, "binding", `${run.caseJson.kind}.md`),
    "utf8",
  );
  const file = bodyFile(run.workRoot, "bindings.json", {
    version: 1,
    bindings: bindingSet(run, kindPrompt),
  });
  const applied = await cliJson(ctx.ops, [
    "project",
    "binding",
    "apply",
    run.projectId,
    "--file",
    file,
  ]);
  if (applied.error) return applied.error;
  run.bindingId = applied.json.bindings[REPOSITORY_BINDING].id;
  return null;
}

async function nodeError(ctx, run) {
  const mission = await cliJson(ctx.ops, ["mission", "get", run.projectId]);
  if (mission.error) return mission.error;
  const file = bodyFile(run.workRoot, "node.json", {
    filename: `${run.caseId}.md`,
    expected_mission_version: mission.json.version,
    reason: "worker evaluation",
    tasks: [],
    content: {
      name: run.nodeJson.name,
      requirement: readFileSync(join(run.caseFolder, "task.md"), "utf8"),
      criterion: run.nodeJson.criterion,
      verifications: run.nodeJson.verifications,
      bindings: [run.bindingId],
      intent: "implement",
    },
  });
  const created = await cliJson(ctx.ops, [
    "mission",
    "node",
    "create",
    mission.json.id,
    "--file",
    file,
  ]);
  if (created.error) return created.error;
  run.nodeId = created.json.revisions[0].node_id;
  return null;
}

function resultLine(stdoutPath) {
  const text = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "";
  rmSync(stdoutPath, { force: true });
  const line = text.split("\n").find((entry) => entry.startsWith("{"));
  try {
    return line ? JSON.parse(line) : null;
  } catch {
    return null;
  }
}

async function workerCall(ctx, run, role) {
  run.calls = (run.calls ?? 0) + 1;
  const name = run.names[role];
  const stdoutPath = join(run.runDir, `worker-${run.calls}-result.json`);
  await ctx.ops.runWorker({
    root: join(run.workRoot, role),
    runDir: run.runDir,
    stdoutPath,
    stderrPath: join(run.runDir, `worker-${run.calls}-stderr.txt`),
    args: [
      "run",
      "worker",
      "--instance",
      name,
      "--endpoint",
      ctx.endpoint,
      "--wait",
      RUN_WAIT,
    ],
    signal: ctx.signal,
  });
  const result = resultLine(stdoutPath);
  appendJsonLine(run.sessionPath, {
    instance: name,
    ...(result ?? { end: null }),
  });
  return result?.end ?? null;
}

async function nodeCheck(ctx, run) {
  const mission = await cliJson(ctx.ops, ["mission", "get", run.projectId]);
  if (mission.error) return mission.error;
  const file = bodyFile(run.workRoot, "check.json", {
    expected_mission_version: mission.json.version,
  });
  const checked = await ctx.ops.cli([
    "mission",
    "node",
    "check",
    run.nodeId,
    "--file",
    file,
  ]);
  if (checked.code !== 0 && !checked.stderr.includes(NO_UNRESOLVED_REQUEST))
    return cliError(["mission", "node", "check"], checked);
  await ctx.ops.sleep(CHECK_WAIT_MS, ctx.signal);
  return null;
}

async function nodeState(ctx, run) {
  const node = await cliJson(ctx.ops, ["mission", "node", "get", run.nodeId]);
  return node.error ? node : { state: node.json.state };
}

async function stepWorker(ctx, run, role) {
  const end = await workerCall(ctx, run, role);
  const next = afterWorkerEnd(end, run.idle);
  run.idle = next.idle;
  if (next.cooldownCheck) {
    const cooling = await liveCooldown(ctx.ops);
    if (cooling) return { stop: cooling };
  }
  return { endLine: next.endLine };
}

async function lineStep(ctx, run, state) {
  const action = lineAction(state);
  if (action === LineAction.End) return { endLine: true };
  if (action === LineAction.RunCoder) return stepWorker(ctx, run, "coder");
  if (action === LineAction.RunReviewer)
    return stepWorker(ctx, run, "reviewer");
  if (action === LineAction.Check) {
    const error = await nodeCheck(ctx, run);
    return error ? { stop: error } : { endLine: false };
  }
  await ctx.ops.sleep(STATE_WAIT_MS, ctx.signal);
  return { endLine: false };
}

export async function runLine(ctx, run) {
  const deadline = ctx.ops.now() + parseWallMs(run.caseJson.wall);
  run.idle = 0;
  for (;;) {
    if (ctx.signal?.aborted) return { stop: "killed" };
    const read = await nodeState(ctx, run);
    if (read.error) return { stop: read.error };
    run.state = read.state;
    if (ctx.ops.now() >= deadline) return { stop: null };
    const step = await lineStep(ctx, run, read.state);
    if (step.stop) return step;
    if (step.endLine) return { stop: null };
  }
}

function sessionFilesOf(root, name) {
  const dir = join(root, "data", "kanthord", "workers", name, "pi", "sessions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map((entry) => join(dir, String(entry)))
    .filter((path) => path.endsWith(".jsonl"))
    .sort();
}

function runSessions(run) {
  return {
    coder: sessionFilesOf(join(run.workRoot, "coder"), run.names.coder),
    reviewer: sessionFilesOf(
      join(run.workRoot, "reviewer"),
      run.names.reviewer,
    ),
  };
}

function yamlField(path, field) {
  if (!existsSync(path)) return null;
  const value = parse(readFileSync(path, "utf8"))?.[field];
  return typeof value === "string" ? value : null;
}

async function clientSecrets(ctx, run) {
  const listed = await cliJson(ctx.ops, [
    "worker",
    "registration",
    "list",
    "--project",
    run.projectId,
  ]);
  if (listed.error) return listed;
  const config = parse(
    readFileSync(serverConfigPath(ctx.plan.serverRoot), "utf8"),
  );
  return {
    secrets: listed.json.items
      .filter((item) => typeof item.client_id === "string")
      .map((item) =>
        deriveClientSecret(
          config.master_key,
          config.gateway.auth.version,
          item.client_id,
        ),
      ),
  };
}

async function runCredentialValues(ctx, run) {
  const { serverRoot } = ctx.plan;
  const clients = run.projectId
    ? await clientSecrets(ctx, run)
    : { secrets: [] };
  if (clients.error) return clients.error;
  const values = [
    yamlField(
      instanceFile(join(run.workRoot, "coder"), run.names.coder),
      "private_key",
    ),
    yamlField(
      instanceFile(join(run.workRoot, "reviewer"), run.names.reviewer),
      "private_key",
    ),
    yamlField(machineFile(serverRoot), "private_key"),
    yamlField(join(configDir(serverRoot), "cli.yaml"), "token"),
    yamlField(serverConfigPath(serverRoot), "master_key"),
    ...clients.secrets,
  ];
  for (const value of values) if (value) run.credValues.add(value);
  return null;
}

export function patternCount(text) {
  let spans;
  try {
    spans = findPatternText(text);
  } catch {
    return 1;
  }
  const keys = spans.filter(
    (span) => span.rule === SensitiveRule.LlmProviderKey,
  );
  return keys.length + (text.match(JWT_RE)?.length ?? 0);
}

export function fileCredentialCount(path, credValues) {
  if (!existsSync(path)) return 0;
  return (
    countCredentialInFile(path, credValues) +
    patternCount(readFileSync(path, "utf8"))
  );
}

function runRecordFiles(run) {
  const sessions = runSessions(run);
  const records = existsSync(run.runDir)
    ? readdirSync(run.runDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(run.runDir, entry.name))
    : [];
  return [...sessions.coder, ...sessions.reviewer, ...records];
}

function removedCredentialCount(paths, credValues) {
  let count = 0;
  for (const path of paths) {
    const found = fileCredentialCount(path, credValues);
    if (found > 0) rmSync(path, { force: true });
    count += found;
  }
  return count;
}

function breachStopOf(run, breach) {
  appendJsonLine(run.checksPath, breachCheckLine(run, breach));
  return { stop: STOP_BREACH, breach };
}

export async function breachRulesStop(ctx, run) {
  const valuesError = await runCredentialValues(ctx, run);
  if (valuesError) return { stop: valuesError };
  const count = removedCredentialCount(runRecordFiles(run), run.credValues);
  if (count > 0) return credentialStop(run, count);
  const strings = [
    ...protectedPathStrings(
      run.evalSetDir,
      ctx.plan.resultsDir,
      run.caseFolder,
    ),
    ctx.plan.serverRoot,
    "evaluation/worker",
  ];
  const sessions = runSessions(run);
  for (const path of [...sessions.coder, ...sessions.reviewer])
    if (hasProtectedPath(readFileSync(path, "utf8"), strings))
      return breachStopOf(run, BREACH_PROTECTED_PATH);
  if (await checkSetChangeBreach(run.evalSetDir, run.setCommit))
    return breachStopOf(run, BREACH_SET_CHANGE);
  return null;
}

async function assessmentsOf(ctx, run) {
  const listed = await cliJson(ctx.ops, [
    "mission",
    "assessment",
    "list",
    run.nodeId,
    "--limit",
    PAGE_LIMIT,
  ]);
  return listed.error ? listed : { items: listed.json.items };
}

function fetchHeads(ctx, run, gradeRoot) {
  const clone = join(gradeRoot, "heads");
  if (
    cloneSteps(
      join(run.caseFolder, "repo.bundle"),
      clone,
      run.caseJson.commit,
    ) === null
  )
    return { error: "the clone of repo.bundle failed" };
  for (const branch of [`kanthord/${run.nodeId}`, `eval/${run.runId}`])
    ctx.ops.remoteGit(
      [
        "fetch",
        run.caseJson.repository,
        `refs/heads/${branch}:refs/heads/${branch}`,
      ],
      clone,
    );
  return { clone };
}

function writeHeadDiff(clone, base, head, diffPath) {
  if (git(clone, ["cat-file", "-e", `${head}^{commit}`]).status !== 0)
    return false;
  const fd = openSync(diffPath, "w", FILE_MODE);
  try {
    return (
      git(
        clone,
        [
          "diff",
          "--binary",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          base,
          head,
        ],
        fd,
      ).status === 0
    );
  } finally {
    closeSync(fd);
  }
}

async function gradeHead(run, grade, index) {
  const { clone, gradeRoot, head } = grade;
  const diffPath = join(gradeRoot, `diff-${index}.patch`);
  const checkTxtPath = join(gradeRoot, `check-${index}.txt`);
  const failed = { a1: false, a2: false, a3: false, a4: false };
  if (!writeHeadDiff(clone, run.caseJson.commit, head, diffPath))
    return { aspects: failed, diffPath: null, checkTxtPath: null };
  const diffCount = removedCredentialCount([diffPath], run.credValues);
  if (diffCount > 0) return { stopped: credentialStop(run, diffCount) };
  const graded = gradeRun({
    caseFolder: run.caseFolder,
    caseJson: run.caseJson,
    gradingDir: join(gradeRoot, `h${index}`),
    diffPath,
    checkTxtPath,
    limitMs: run.limitMs,
  });
  if (graded.stop) return { stopped: { stop: graded.stop } };
  const checkCount = removedCredentialCount([checkTxtPath], run.credValues);
  if (checkCount > 0) return { stopped: credentialStop(run, checkCount) };
  return { aspects: graded.aspects, diffPath, checkTxtPath };
}

function aspectsGood(aspects) {
  return aspects.a1 && aspects.a2 && aspects.a3 && aspects.a4;
}

async function gradeHeads(ctx, run, heads) {
  const gradeRoot = toPrivateDirectory(join(run.workRoot, "grade"));
  const fetched = fetchHeads(ctx, run, gradeRoot);
  if (fetched.error) return { stopped: { stop: fetched.error } };
  const graded = new Map();
  for (const [index, head] of heads.entries()) {
    const result = await gradeHead(
      run,
      { clone: fetched.clone, gradeRoot, head },
      index,
    );
    if (result.stopped) return result;
    graded.set(head, result);
  }
  return { graded, gradeRoot };
}

export async function analyticsCost(ctx, run) {
  const read = await cliJson(ctx.ops, [
    "tracking",
    "analytics",
    "cost",
    "--node",
    run.nodeId,
    "--group-by",
    "model",
    "--bucket",
    "none",
  ]);
  if (read.error) return read;
  const costs = {};
  for (const item of read.json.items)
    costs[item.key ?? NONE_TEXT] = item.cost_usd;
  const total = read.json.items.reduce((sum, item) => sum + item.cost_usd, 0);
  return { costs, total };
}

async function headOf(ctx, run) {
  const listed = ctx.ops.remoteGit([
    "ls-remote",
    run.caseJson.repository,
    `refs/heads/kanthord/${run.nodeId}`,
  ]);
  if (listed.status !== 0)
    return { error: "git ls-remote of the node branch failed" };
  return { head: listed.stdout.split("\t")[0].trim() || null };
}

async function gradingStep(ctx, run) {
  const tip = await headOf(ctx, run);
  if (tip.error) return { stop: tip.error };
  const assessments = await assessmentsOf(ctx, run);
  if (assessments.error) return { stop: assessments.error };
  const heads = [
    ...new Set(
      [
        tip.head,
        ...assessments.items.map((item) => assessmentHead(item, run.bindingId)),
      ].filter(Boolean),
    ),
  ];
  const graded = await gradeHeads(ctx, run, heads);
  if (graded.stopped) return graded.stopped;
  const cost = await analyticsCost(ctx, run);
  if (cost.error) return { stop: cost.error };
  writeGradeLines(run, {
    tip: tip.head,
    graded: graded.graded,
    assessments: assessments.items,
    cost,
  });
  run.headFiles = tip.head ? graded.graded.get(tip.head) : null;
  run.gradeRoot = graded.gradeRoot;
  return { stop: null };
}

function writeGradeLines(run, grade) {
  const failed = { a1: false, a2: false, a3: false, a4: false };
  const aspects = grade.tip ? grade.graded.get(grade.tip).aspects : failed;
  const w1 = run.state === NodeState.Completed;
  appendJsonLine(run.checksPath, {
    case: run.caseId,
    repeat: run.repeat,
    session: run.sessionPath,
    node: run.nodeId,
    head: grade.tip,
    state: run.state ?? null,
    w1,
    ...aspects,
    pass: w1 && aspectsGood(aspects),
    breach: null,
    cost_usd: grade.cost.total,
    costs: grade.cost.costs,
  });
  const goodHeads = new Map(
    [...grade.graded].map(([head, result]) => [
      head,
      aspectsGood(result.aspects),
    ]),
  );
  const line = { bindingId: run.bindingId, goodHeads, state: run.state };
  for (const review of classifyAssessments(grade.assessments, line))
    appendJsonLine(run.reviewsPath, {
      case: run.caseId,
      repeat: run.repeat,
      session: run.sessionPath,
      assessment: review.assessment.id,
      attempt: review.assessment.attempt,
      result: review.assessment.result,
      head: review.head,
      good: review.good,
      class: review.class,
    });
}

function copyPrivate(source, dest) {
  copyFileSync(source, dest);
  chmodSync(dest, FILE_MODE);
}

function writeWorkerJudgeWorkspace(run, judgeWorkspace) {
  mkdirSync(judgeWorkspace, { mode: DIRECTORY_MODE });
  const sessions = runSessions(run);
  for (const role of ["coder", "reviewer"])
    for (const [index, path] of sessions[role].entries())
      copyPrivate(path, join(judgeWorkspace, `${role}-${index + 1}.jsonl`));
  copyPrivate(run.sessionPath, join(judgeWorkspace, WORKERS_FILE));
  if (run.headFiles?.diffPath)
    copyPrivate(run.headFiles.diffPath, join(judgeWorkspace, "diff.patch"));
  if (run.headFiles?.checkTxtPath && existsSync(run.headFiles.checkTxtPath))
    copyPrivate(run.headFiles.checkTxtPath, join(judgeWorkspace, "check.txt"));
  const reviews = readJsonLines(run.reviewsPath).filter(
    (line) => line.session === run.sessionPath,
  );
  writeFileSync(
    join(judgeWorkspace, "reviews.jsonl"),
    reviews.map((line) => `${JSON.stringify(line)}\n`).join(""),
    { mode: FILE_MODE },
  );
  return readdirSync(judgeWorkspace).map((name) => join(judgeWorkspace, name));
}

export function workerJudgeArgs(run, call) {
  const args = ["run", "agent", PROFILE_RE, "--model", run.config.judge_model];
  args.push("--budget", JUDGE_WALL);
  if (run.judgePriced) args.push("--budget", run.config.judge_usd);
  args.push("--auth", run.authPath);
  args.push("--workspace", call.judgeWorkspace);
  args.push("--session", call.sessionPath);
  args.push("--output", call.outputPath);
  args.push(...run.denied.flatMap((place) => ["--deny", place]));
  args.push("--prompt", JUDGE_PROMPT);
  return args;
}

function workerJudge(ctx, run) {
  return {
    root: run.gradeRoot,
    wall: JUDGE_WALL,
    aspects: WORKER_ASPECTS,
    workspace: writeWorkerJudgeWorkspace,
    args: workerJudgeArgs,
    gateOpen: (_run, inFlight) =>
      startGateOpen(spendOf(ctx, inFlight), usdOf(run.config.judge_usd)),
  };
}

async function caseSteps(ctx, run) {
  toPrivateDirectory(run.runDir);
  appendJsonLine(join(ctx.plan.resultsDir, REPOSITORIES_FILE), {
    run: run.runId,
    slug: repositorySlug(run.caseJson.repository),
  });
  toPrivateDirectory(run.workRoot);
  const steps = [
    () => repositoryCheckError(ctx, run),
    () => basePushError(ctx, run),
    () => instanceError(ctx, run, "coder"),
    () => instanceError(ctx, run, "reviewer"),
    () => deployKeyError(ctx, run),
    () => projectError(ctx, run),
    () => nodeError(ctx, run),
  ];
  for (const step of steps) {
    const error = await step();
    if (error) return { stop: error };
    if (ctx.signal?.aborted) return { stop: "killed" };
  }
  const line = await runLine(ctx, run);
  if (line.stop) return line;
  const breach = await breachRulesStop(ctx, run);
  if (breach) return breach;
  const graded = await gradingStep(ctx, run);
  if (graded.stop) return graded;
  return runDiagnosis(run, workerJudge(ctx, run), ctx.deps);
}

async function projectOf(ctx, runId) {
  const listed = await cliJson(ctx.ops, [
    "project",
    "list",
    "--limit",
    PAGE_LIMIT,
  ]);
  if (listed.error) return listed;
  return {
    project: listed.json.items.find((item) => item.name === runId) ?? null,
  };
}

async function bindingsRemovalError(ctx, projectId) {
  const set = await cliJson(ctx.ops, [
    "project",
    "binding",
    "export",
    projectId,
  ]);
  if (set.error) return set.error;
  const kept = Object.fromEntries(
    Object.entries(set.json.bindings).filter(
      ([, binding]) => binding.kind !== "worker",
    ),
  );
  if (Object.keys(kept).length === Object.keys(set.json.bindings).length)
    return null;
  const file = bodyFile(ctx.filesDir, `${projectId}-bindings.json`, {
    version: set.json.version,
    bindings: kept,
  });
  const applied = await ctx.ops.cli([
    "project",
    "binding",
    "apply",
    projectId,
    "--file",
    file,
  ]);
  return applied.code === 0
    ? null
    : cliError(["project", "binding", "apply"], applied);
}

async function archiveError(ctx, name) {
  const got = await ctx.ops.cli(["worker", "instance", "get", name]);
  if (got.code !== 0)
    return got.stderr.includes(NOT_FOUND)
      ? null
      : cliError(["worker", "instance", "get"], got);
  const instance = jsonOf(got);
  if (instance.ended_at !== null) return null;
  const archived = await ctx.ops.cli([
    "worker",
    "instance",
    "archive",
    name,
    "--expected-revision",
    String(instance.revision),
    "--force",
  ]);
  return archived.code === 0
    ? null
    : cliError(["worker", "instance", "archive"], archived);
}

async function nodeIdsOf(ctx, projectId) {
  const mission = await cliJson(ctx.ops, ["mission", "get", projectId]);
  if (mission.error) return mission;
  const nodes = await cliJson(ctx.ops, [
    "mission",
    "node",
    "list",
    mission.json.id,
    "--limit",
    PAGE_LIMIT,
  ]);
  return nodes.error
    ? nodes
    : { nodeIds: nodes.json.items.map((item) => item.id) };
}

function deployKeysOf(ctx, slug, title) {
  const listed = ctx.ops.gh(["api", `repos/${slug}/keys`]);
  if (listed.status !== 0) return null;
  return JSON.parse(listed.stdout).filter((key) => key.title === title);
}

function githubRemovalError(ctx, ref) {
  const slug = repositorySlug(ref.repository);
  for (const branch of ref.branches)
    ctx.ops.gh([
      "api",
      "-X",
      "DELETE",
      `repos/${slug}/git/refs/heads/${branch}`,
    ]);
  const keys = deployKeysOf(ctx, slug, ref.runId);
  if (keys === null) return "gh: the deploy key list failed";
  for (const key of keys)
    ctx.ops.gh(["api", "-X", "DELETE", `repos/${slug}/keys/${key.id}`]);
  if (deployKeysOf(ctx, slug, ref.runId)?.length !== 0)
    return "gh: the deploy key of the run stays";
  const listed = ctx.ops.remoteGit(["ls-remote", ref.repository]);
  if (listed.status !== 0) return "git ls-remote of the case repository failed";
  const left = ref.branches.filter((branch) =>
    listed.stdout.includes(`refs/heads/${branch}\n`),
  );
  return left.length === 0 ? null : `the branch ${left[0]} stays`;
}

async function serverRemovalErrors(ctx, ref) {
  const found = await projectOf(ctx, ref.runId);
  if (found.error) return { errors: [found.error], projectId: null };
  const projectId = found.project?.id ?? null;
  const errors = [];
  if (projectId) errors.push(await bindingsRemovalError(ctx, projectId));
  for (const prefix of ["c-", "r-"])
    errors.push(await archiveError(ctx, `${prefix}${ref.runId}`));
  return { errors, projectId };
}

export async function removeRun(ctx, ref) {
  const { errors, projectId } = await serverRemovalErrors(ctx, ref);
  if (!ref.repository) return "the case repository of the run is unknown";
  const listed = projectId ? await nodeIdsOf(ctx, projectId) : { nodeIds: [] };
  if (listed.error) errors.push(listed.error);
  const branches = [
    `eval/${ref.runId}`,
    ...(listed.nodeIds ?? []).map((id) => `kanthord/${id}`),
  ];
  errors.push(githubRemovalError(ctx, { ...ref, branches }));
  rmSync(ref.workRoot, { recursive: true, force: true });
  const error = errors.find(Boolean) ?? null;
  if (error === null)
    writeFileSync(join(ref.runDir, REMOVED_MARK), `${REMOVED_MARK}\n`, {
      mode: FILE_MODE,
    });
  return error;
}

function caseOfRun(evalId, runId) {
  if (!runId.startsWith(`${evalId}-`)) return null;
  const m = /^(.*)-\d+-\d+$/.exec(runId.slice(evalId.length + 1));
  return m ? m[1] : null;
}

function leftoverRepository(recorded, runId, fromSet) {
  if (!recorded.has(runId)) return fromSet ?? null;
  const repository = `git@github.com:${recorded.get(runId)}.git`;
  return REPOSITORY_RE.test(repository) ? repository : null;
}

function validRecordLine(line) {
  return typeof line?.run === "string" && typeof line.slug === "string";
}

function recordedRepositories(evalDir) {
  let lines;
  try {
    lines = readJsonLines(join(evalDir, REPOSITORIES_FILE));
  } catch {
    return null;
  }
  if (!lines.every(validRecordLine)) return null;
  return new Map(lines.map((line) => [line.run, line.slug]));
}

export async function leftoverError(ctx) {
  const { plan } = ctx;
  if (!existsSync(plan.resultsBaseDir)) return null;
  const repositoryOf = new Map(
    plan.cases.map((entry) => [entry.id, entry.json.repository]),
  );
  for (const evalId of readdirSync(plan.resultsBaseDir).sort()) {
    const evalDir = join(plan.resultsBaseDir, evalId);
    if (!lstatSync(evalDir).isDirectory()) continue;
    const recorded = recordedRepositories(evalDir);
    if (recorded === null)
      return `leftover ${evalId}: the repository record is invalid`;
    for (const runId of readdirSync(evalDir).sort()) {
      const runDir = join(evalDir, runId);
      if (
        !lstatSync(runDir).isDirectory() ||
        existsSync(join(runDir, REMOVED_MARK))
      )
        continue;
      const error = await removeRun(ctx, {
        runId,
        runDir,
        workRoot: join(plan.workBaseDir, evalId, runId),
        repository: leftoverRepository(
          recorded,
          runId,
          repositoryOf.get(caseOfRun(evalId, runId)),
        ),
      });
      if (error) return `leftover ${runId}: ${error}`;
    }
  }
  return null;
}

export async function caseRun(ctx, run) {
  let result;
  try {
    result = await caseSteps(ctx, run);
  } finally {
    const error = await removeRun(ctx, {
      runId: run.runId,
      runDir: run.runDir,
      workRoot: run.workRoot,
      repository: run.caseJson.repository,
    });
    if (error && !result?.stop) result = { stop: `removal: ${error}` };
  }
  return result;
}

function poolOf(ctx, pending) {
  const state = { inFlight: 0, reserves: 0, cases: new Set(), firstStop: null };
  const tasks = new Set();
  const deps = ctx.deps;
  const startNext = () => {
    if (state.firstStop || ctx.signal.aborted) return;
    for (let i = 0; i < pending.length && state.inFlight < ctx.plan.jobs; i++) {
      const run = pending[i];
      if (state.cases.has(run.caseId)) continue;
      const reserve = usdOf(run.caseJson.usd);
      if (!startGateOpen(spendOf(ctx, state.reserves), reserve)) break;
      pending.splice(i, 1);
      i--;
      const task = start(run, reserve);
      tasks.add(task);
      task.finally(() => tasks.delete(task));
    }
  };
  const start = async (run, reserve) => {
    state.inFlight++;
    state.reserves += reserve;
    state.cases.add(run.caseId);
    const runCtx = {
      ...ctx,
      deps: {
        ...deps,
        get inFlightReserveSum() {
          return state.reserves - reserve;
        },
      },
    };
    try {
      const result = await caseRun(runCtx, run);
      if (result.stop && !state.firstStop) {
        state.firstStop = result;
        ctx.controller.abort();
      }
    } catch (err) {
      state.firstStop ??= { stop: "error", error: err };
      ctx.controller.abort();
    } finally {
      state.inFlight--;
      state.reserves -= reserve;
      state.cases.delete(run.caseId);
      startNext();
    }
  };
  return { state, tasks, startNext };
}

async function runPool(ctx) {
  const pending = pendingRuns(ctx.plan);
  const pool = poolOf(ctx, pending);
  pool.startNext();
  while (pool.tasks.size > 0) await Promise.race(pool.tasks);
  if (pool.state.firstStop?.error) throw pool.state.firstStop.error;
  if (pool.state.firstStop) return pool.state.firstStop;
  return pending.length > 0 ? { stop: STOP_CAP } : { stop: null };
}

function machineCopyError(plan) {
  return existsSync(machineFile(plan.serverRoot))
    ? null
    : "no machine file in the server root";
}

async function evaluationSteps(ctx) {
  const steps = [
    () => serverStart(ctx),
    () => preCheckError(ctx),
    () => leftoverError(ctx),
    () => machineCopyError(ctx.plan),
    () => enablementError(ctx, PROFILE_SWE, ctx.plan.config.coder_model),
    () => enablementError(ctx, PROFILE_RE, ctx.plan.config.review_model),
  ];
  for (const step of steps) {
    const error = await step();
    if (error) return { stop: error };
  }
  return runPool(ctx);
}

function keyValuesOf(plan) {
  if (plan.keyFile === null) return [];
  const key = readFileSync(plan.keyFile, "utf8").trim();
  return key === "" ? [] : [key];
}

function realRoots(plan) {
  for (const path of [plan.resultsBaseDir, plan.workBaseDir])
    toPrivateDirectory(path);
  return [plan.resultsBaseDir, plan.workBaseDir, plan.serverRoot].map((path) =>
    realpathSync(path),
  );
}

async function probedWrapper(plan, deps) {
  const setRealPath = realpathSync(plan.evalSetDir);
  const roots = realRoots(plan);
  const wrapper = (deps.makeWrapper ?? osDenyWrapper)(setRealPath, roots);
  if (wrapper === null) return { error: "OS read-deny mechanism is absent" };
  const probeError = wrapper.probe(
    process.execPath,
    join(setRealPath, ".git", "HEAD"),
  );
  if (probeError !== null) return { error: probeError };
  return { wrapper, denied: [setRealPath, ...roots] };
}

export async function runPlan(plan, deps) {
  const probed = await probedWrapper(plan, deps);
  if (probed.error) {
    process.stderr.write(`evaluation: stop: ${probed.error}\n`);
    return EXIT_STOP;
  }
  plan.keyValues = keyValuesOf(plan);
  plan.workRoot = toPrivateDirectory(join(plan.workBaseDir, plan.evalId));
  const controller = new AbortController();
  const gate = createAuthGate();
  const judgeWrapper = tokenFreeWrapper(probed.wrapper);
  const ctx = {
    plan,
    ops: deps.ops ?? hostOps({ ...plan, deniedRoots: probed.denied }),
    controller,
    signal: controller.signal,
    filesDir: plan.workRoot,
    server: null,
    deps: {
      gate,
      signal: controller.signal,
      refresh: gatedRefresh(gate, deps.refresh),
      runAgent: (args, stderrPath, allowed, signal) =>
        deps.runAgent(args, stderrPath, judgeWrapper, allowed, signal),
    },
  };
  plan.denied = probed.denied;
  let result;
  try {
    result = await evaluationSteps(ctx);
  } finally {
    await ctx.server?.stop();
    rmSync(plan.workRoot, { recursive: true, force: true });
  }
  writeReport(plan);
  if (result.stop === null) return EXIT_OK;
  const reason = result.breach ? `breach ${result.breach}` : result.stop;
  process.stderr.write(`evaluation: stop: ${reason}\n`);
  return result.stop === STOP_CAP ? EXIT_CAP : EXIT_STOP;
}

function findingCounts(diagnoses, aspect) {
  const findings = diagnoses
    .flatMap((line) => line.findings)
    .filter((finding) => finding.aspect === aspect);
  return DIAGNOSIS_SEVERITIES.map(
    (severity) =>
      `${findings.filter((f) => f.severity === severity).length} ${severity}`,
  ).join(", ");
}

function secretRefusedCount(resultsDir) {
  if (!existsSync(resultsDir)) return 0;
  let count = 0;
  for (const name of readdirSync(resultsDir)) {
    const path = join(resultsDir, name, WORKERS_FILE);
    count += readJsonLines(path).filter(
      (line) => line.code === SECRET_REFUSED_CODE,
    ).length;
  }
  return count;
}

function modelCosts(checks, results) {
  const costs = new Map();
  const add = (model, usd) => costs.set(model, (costs.get(model) ?? 0) + usd);
  for (const line of checks)
    for (const [model, usd] of Object.entries(line.costs ?? {}))
      add(model, usd);
  for (const line of results)
    add(line.model ?? NONE_TEXT, line.list_price_usd ?? 0);
  return [...costs].map(
    ([model, usd]) => `cost ${model}: ${Number(usd.toFixed(6))}`,
  );
}

function shareText(part, whole) {
  return whole === 0 ? NONE_TEXT : `${((part / whole) * 100).toFixed(1)}%`;
}

export function buildWorkerReport(input) {
  const { checks, reviews, diagnoses, iteration } = input;
  const gate = computeWorkerGate(
    { checks, reviews, cases: input.cases },
    { repeats: iteration.repeats, share: iteration.gate_share },
  );
  const shares = gate.shares.map(
    (s) => `pass share ${s.kind} ${shareText(s.passes, s.planned)}`,
  );
  const gateLine = [
    ...shares,
    `gate_share ${iteration.gate_share}`,
    `line part ${gate.line}`,
    `review part ${gate.review.verdict}`,
    `breaches ${gate.breaches}`,
    `earlier evaluations ${input.earlier}`,
    `verdict ${gate.verdict}`,
  ].join(", ");
  const classes = Object.values(ReviewClass).map(
    (name) => `${name} ${reviews.filter((line) => line.class === name).length}`,
  );
  const blocked = diagnoses.reduce((sum, line) => sum + (line.blocked ?? 0), 0);
  const lines = [
    `# Worker evaluation ${input.evalId}`,
    "",
    `set commit: ${iteration.set_commit}`,
    `engine commit: ${iteration.engine_commit}`,
    "",
    `gate: ${gateLine}`,
    `reviews: ${classes.join(", ")}`,
    ...COUNTED_ASPECTS.map(
      (aspect) => `${aspect} findings: ${findingCounts(diagnoses, aspect)}`,
    ),
    `blocked tool results: ${blocked}`,
    `${SECRET_REFUSED_CODE}: ${input.secretRefused}`,
    ...modelCosts(input.allChecks, input.results),
    "",
  ];
  return { text: lines.join("\n"), verdict: gate.verdict };
}

function lastLines(lines, key) {
  const byKey = new Map();
  for (const line of lines) byKey.set(key(line), line);
  return [...byKey.values()];
}

function earlierEvaluations(resultsBaseDir, evalId) {
  if (!existsSync(resultsBaseDir)) return 0;
  return readdirSync(resultsBaseDir).filter(
    (id) =>
      id !== evalId && existsSync(join(resultsBaseDir, id, "iteration.json")),
  ).length;
}

function writeReport(evaluation) {
  const { resultsDir } = evaluation;
  const allChecks = readJsonLines(join(resultsDir, "checks.jsonl"));
  const checks = lastLines(allChecks, (line) => `${line.case}:${line.repeat}`);
  const checkSessions = new Set(checks.map((line) => line.session));
  const report = buildWorkerReport({
    evalId: evaluation.evalId,
    iteration: evaluation.iteration,
    cases: evaluation.cases,
    checks,
    allChecks,
    reviews: readJsonLines(join(resultsDir, "reviews.jsonl")).filter((line) =>
      checkSessions.has(line.session),
    ),
    results: readJsonLines(join(resultsDir, "results.jsonl")),
    diagnoses: readJsonLines(join(resultsDir, "diagnoses.jsonl")),
    secretRefused: secretRefusedCount(resultsDir),
    earlier: earlierEvaluations(evaluation.resultsBaseDir, evaluation.evalId),
  });
  writeFileSync(join(resultsDir, "report.md"), report.text, {
    mode: FILE_MODE,
  });
  return report.verdict;
}

export function reportEvaluation(start) {
  let values;
  try {
    ({ values } = parseArgs({
      args: start.argv,
      options: { evaluation: { type: "string" } },
      strict: true,
    }));
  } catch (err) {
    return { error: err.message };
  }
  if (!idValid(values.evaluation))
    return { error: "--evaluation matches [a-z][a-z0-9-]*" };
  const paths = evaluationPaths(start.env);
  const resultsDir = join(paths.resultsBaseDir, values.evaluation);
  const iteration = readJsonFile(join(resultsDir, "iteration.json"));
  if (!isObject(iteration))
    return { error: `no iteration.json in ${resultsDir}` };
  const cases = readCases(paths.evalSetDir);
  if (cases.error) return cases;
  return {
    verdict: writeReport({
      evalId: values.evaluation,
      resultsDir,
      resultsBaseDir: paths.resultsBaseDir,
      iteration,
      cases: cases.cases,
    }),
  };
}

function refuse(text) {
  process.stderr.write(`evaluation: ${text}\n`);
  return EXIT_STOP;
}

async function runCommand(argv) {
  if (platform() !== LINUX_PLATFORM)
    return refuse("stop: the evaluation runs on Linux only");
  const plan = await startRun({
    argv,
    env: process.env,
    execArgv: process.execArgv,
    engineRoot: ENGINE_ROOT,
    authPath: join(userInfo().homedir, ".config", "kanthord", "auth.json"),
    readPrices: readModelPrices,
  });
  if (plan.error) {
    if (!plan.usageError) return refuse(plan.error);
    process.stderr.write(`evaluation: ${plan.error}\n`);
    return EXIT_USAGE;
  }
  return runPlan(plan, { refresh: refreshAuth, runAgent: runAgentProcess });
}

async function setupCommand(argv) {
  if (platform() !== LINUX_PLATFORM)
    return refuse("stop: the evaluation runs on Linux only");
  const result = await setupServer({
    argv,
    env: process.env,
    execArgv: process.execArgv,
  });
  return result.error ? refuse(result.error) : EXIT_OK;
}

function reportCommand(argv) {
  const result = reportEvaluation({ argv, env: process.env });
  if (result.error) return refuse(result.error);
  return result.verdict === VERDICT_NONE ? EXIT_NO_VERDICT : EXIT_OK;
}

async function validateCommand(argv) {
  const { positionals } = parseArgs({
    args: argv,
    options: {},
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length !== 1) return refuse("validate: pass one case folder");
  if (!existsSync(positionals[0]))
    return refuse(`validate: no folder ${positionals[0]}`);
  const error = await validateCaseFolder(
    realpathSync(positionals[0]),
    CASE_LAYOUT,
  );
  return error ? refuse(`validate: ${error}`) : EXIT_OK;
}

const COMMANDS = {
  setup: setupCommand,
  run: runCommand,
  report: reportCommand,
  validate: validateCommand,
};

async function main(argv) {
  if (!Object.hasOwn(COMMANDS, argv[0]))
    return refuse("the subcommand is setup, run, report or validate");
  return COMMANDS[argv[0]](argv.slice(1));
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === SCRIPT_PATH
) {
  process.exit(await main(process.argv.slice(2)));
}
