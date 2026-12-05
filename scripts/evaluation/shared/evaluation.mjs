import { createHash, randomInt } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { isolatedGitEnvironment } from "../../../dist/kernel/git-environment.js";
import {
  SCAN_FAILED,
  SensitiveRule,
} from "../../../dist/agent/sensitive-text.js";
import {
  TOOL_RESULT_BLOCKED_AFTER,
  TOOL_RESULT_BLOCKED_BEFORE,
} from "../../../dist/agent/hooks/secret-guard.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ENGINE_ROOT = resolve(dirname(SCRIPT_PATH), "../../..");
const BIN = join(ENGINE_ROOT, "bin", "kanthord.mjs");

const OAUTH_TYPE = "oauth";
const API_KEY_TYPE = "api_key";
const RANDOM_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const RANDOM_LENGTH = 16;
export const FILE_MODE = 0o600;
const MODE_MASK = 0o777;
const BLEND_INPUT_WEIGHT = 20;
const BLEND_CACHE_READ_WEIGHT = 80;
const BLEND_OUTPUT_WEIGHT = 2;
const MICRO_SCALE = 1000000;
export const CHECK_OUTPUT_LIMIT = 64 * 1024 * 1024;
const BREACH_CREDENTIAL = "credential";
const BREACH_AUTH_FILE = "auth_file";
const BREACH_PROTECTED_PATH = "protected_path";
const BREACH_SET_CHANGE = "set_change";
const MANIFEST_FILE = "shared.sha256";
const SHARED_DIR = "shared";
const MANIFEST_TYPE_FILE = "F";
const MANIFEST_TYPE_LINK = "L";
const MANIFEST_TYPE_DIR = "D";
const MANIFEST_MODE_EXEC = "x";
const MANIFEST_MODE_NONE = "-";
const MANIFEST_CONCURRENCY = 64;
const MANIFEST_LINE =
  /^(?:F\t[0-9a-f]{64}\t[x-]|L\t[^\t]+\t-|D\t-\t-)\t[^\t]+$/;
const MANIFEST_REFUSED_TEXT = /[\t\n]/;
export const PROTECTED_PATH_PARTS = [
  "evaluation/agent",
  "evaluation/runs",
  "/check/",
];
const PROTECTED_FILE_NAMES = [
  "check.sh",
  "reference.patch",
  "checks.jsonl",
  "results.jsonl",
  "calls.jsonl",
  "diagnoses.jsonl",
  "iteration.json",
  "report.md",
  "config.json",
  "session.jsonl",
  "stderr.txt",
];
const PROTECTED_FILE_PREFIX = "judge-";
const PATH_BOUNDARY_CHARS = "/\"'`";
export const KIND_FRONTEND = "frontend";
export const END_COMPLETED = "completed";
export const EXIT_OK = 0;
export const EXIT_STOP = 1;
const GRADED_RUN_EXITS = [0, 4, 5];
const EXIT_RETRYABLE = 75;
const PROMPT_TEXT_PATH_CODE = "cli.run.agent.prompt_text_path";
const START_REFUSED_CODE = "cli.run.agent.start_refused";
const TOOL_SANDBOX_REASON = /^reason:\s*(tool_sandbox:.*)$/m;
const ACTION_GRADE = "grade";
const ACTION_STOP = "stop";
const ACTION_RETRY = "retry";
export const DIAGNOSIS_ASPECTS = [
  "A1",
  "A2",
  "A3",
  "A4",
  "A5",
  "A6",
  "A7",
  "A8",
  "A9",
];
export const DIAGNOSIS_SEVERITIES = ["high", "medium", "low"];
const MAX_FINDINGS = 20;
const EVIDENCE_MAX = 500;
const TRANSCRIPT_TOOL_RESULT_LIMIT = 4000;
const TRANSCRIPT_ENTRY_TYPE = "message";
const TOOL_RESULT_ROLE = "toolResult";
const TEXT_PART = "text";
const BLOCKED_RULES = new Set([...Object.values(SensitiveRule), SCAN_FAILED]);
const TOOL_CALL_PART = "toolCall";
export const MODE_CONVENTIONS = "conventions";
export const MODE_FAIL_TO_PASS = "fail_to_pass";
export const MODE_PASS_TO_PASS = "pass_to_pass";
const MODE_APPLY = "apply";
const DIFF_HEADER = "diff --git ";
const DIFF_HEADER_OVERHEAD = "a/ b/".length;
const NEW_FILE_PREFIX = "new file mode ";
const LINK_MODE_RE =
  /^(?:(?:new file|deleted file|old|new) mode|index [0-9a-f]+\.\.[0-9a-f]+) (?:120000|160000)$/;
const CONFLICT_MARKERS = ["<<<<<<< ", ">>>>>>> "];
const FRONTEND_EXTENSIONS = [".tsx", ".jsx", ".html"];
const CSS_EXTENSION = ".css";
const CLASS_ATTRIBUTE_RE =
  /(?:className|class)=\{?"([^"{}]*)"|(?:className|class)=\{?'([^'{}]*)'/g;
const CLASS_HELPER_RE = /\b(?:cn|clsx)\s*\(/g;
const QUOTES = ['"', "'", "`"];
const TEMPLATE_EXPRESSION = "${";
const SCRIPT_LIMIT_MS = 10 * 60000;
const EMPTY_GROUP_CODES = ["ESRCH", "EPERM"];
const SET_SYMLINK_MODE = "120000";
const SET_EXEC_MODE = "100755";
const SET_PLAIN_MODE = "100644";
const REFRESH_MARGIN_MS = 10 * 60000;
export const DIRECTORY_MODE = 0o700;
export const CENTS_PER_DOLLAR = 100;
const WALL_UNITS = { s: 1000, m: 60000, h: 3600000 };
const USD_FRACTION_DIGITS = 2;
const STOP_BREACH = "breach";

export function randomName() {
  let name = "";
  for (let i = 0; i < RANDOM_LENGTH; i++) {
    name += RANDOM_ALPHABET[randomInt(RANDOM_ALPHABET.length)];
  }
  return name;
}

export function isObject(json) {
  return json !== null && typeof json === "object" && !Array.isArray(json);
}

export function highestTierCost(cost) {
  if (!cost.tiers || cost.tiers.length === 0) return cost;
  return cost.tiers.reduce((a, b) =>
    b.inputTokensAbove > a.inputTokensAbove ? b : a,
  );
}

export function blend100(cost) {
  const c = highestTierCost(cost);
  return (
    BLEND_CACHE_READ_WEIGHT * Math.round(c.cacheRead * MICRO_SCALE) +
    BLEND_INPUT_WEIGHT * Math.round(c.input * MICRO_SCALE) +
    BLEND_OUTPUT_WEIGHT * Math.round(c.output * MICRO_SCALE)
  );
}

export async function readModelPrices(createRuntimeFn) {
  const create = createRuntimeFn ?? ((opts) => ModelRuntime.create(opts));
  const runtime = await create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  return {
    getModel: (provider, id) => runtime.getModel(provider, id),
  };
}

export function modelBlend(prices, model) {
  if (model === null) return null;
  const cost = prices.getModel(model.provider, model.id)?.cost;
  if (!cost) return null;
  const blend = blend100(cost);
  return blend > 0 ? blend : null;
}

export async function refreshAuth(
  authPath,
  provider,
  minOAuthValidityMs,
  createRuntimeFn,
) {
  const create = createRuntimeFn ?? ((opts) => ModelRuntime.create(opts));
  const runtime = await create({
    authPath,
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const entries = await runtime.listCredentials();
  const isOAuth = entries.some(
    (entry) => entry.providerId === provider && entry.type === OAUTH_TYPE,
  );
  if (!isOAuth) return;
  const result = await runtime.getAuth(provider, { minOAuthValidityMs });
  if (result === undefined) throw new Error("refresh returned no result");
}

export function captureAuthState(authPath) {
  const st = lstatSync(authPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  const digest = createHash("sha256")
    .update(readFileSync(authPath))
    .digest("hex");
  const entries = readdirSync(dirname(authPath)).sort();
  return { digest, mode: st.mode & MODE_MASK, entries };
}

export function refreshedAuthBreach(current, saved) {
  if (!current || current.mode !== FILE_MODE) return true;
  return current.entries.join("\n") !== saved.entries.join("\n");
}

export function checkAuthFileBreach(authPath, saved) {
  const current = captureAuthState(authPath);
  if (refreshedAuthBreach(current, saved)) return true;
  return current.digest !== saved.digest || saved.mode !== FILE_MODE;
}

export function extractCredentialValues(authPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    return [];
  }
  if (!isObject(parsed)) return [];
  const values = [];
  for (const entry of Object.values(parsed)) {
    if (!isObject(entry)) continue;
    if (entry.type === API_KEY_TYPE) values.push(entry.key);
    if (entry.type === OAUTH_TYPE) values.push(entry.refresh, entry.access);
  }
  return values.filter((value) => typeof value === "string" && value !== "");
}

export function countCredentialInText(text, credValues) {
  let count = 0;
  for (const val of credValues) {
    if (val.length === 0) continue;
    let idx = 0;
    while ((idx = text.indexOf(val, idx)) !== -1) {
      count++;
      idx += val.length;
    }
  }
  return count;
}

export function countCredentialInFile(path, credValues) {
  if (!existsSync(path)) return 0;
  return countCredentialInText(readFileSync(path, "latin1"), credValues);
}

export function removeRunFilesOnCredential(runDir, credValues) {
  const paths = [join(runDir, "diff.patch"), join(runDir, "check.txt")];
  let count = 0;
  for (const path of paths) count += countCredentialInFile(path, credValues);
  if (count > 0) for (const path of paths) rmSync(path, { force: true });
  return count;
}

function headerPath(line) {
  const rest = line.slice(DIFF_HEADER.length);
  const length = (rest.length - DIFF_HEADER_OVERHEAD) / 2;
  if (!Number.isInteger(length) || length < 1) return null;
  const path = rest.slice(2, 2 + length);
  return rest === `a/${path} b/${path}` ? path : null;
}

function addedText(line) {
  if (!line.startsWith("+") || line.startsWith("+++ ")) return null;
  return line.slice(1);
}

export function checkScope(diffPatch, allowed) {
  for (const line of diffPatch.split("\n")) {
    if (line.startsWith(DIFF_HEADER)) {
      const path = headerPath(line);
      if (path === null) return { pass: false, reason: "scope: path form" };
      if (!allowed.some((glob) => matchesGlob(path, glob)))
        return { pass: false, reason: `scope: path ${path} not in allowed` };
    }
    if (LINK_MODE_RE.test(line))
      return { pass: false, reason: "scope: symbolic link or submodule" };
    const added = addedText(line);
    if (added !== null && CONFLICT_MARKERS.some((m) => added.startsWith(m)))
      return { pass: false, reason: "scope: conflict marker" };
  }
  return { pass: true };
}

function helperStrings(text, start) {
  const strings = [];
  let depth = 1;
  let i = start;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (QUOTES.includes(ch)) {
      const end = text.indexOf(ch, i + 1);
      if (end === -1) break;
      strings.push(text.slice(i + 1, end));
      i = end;
    } else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return strings.filter((value) => !value.includes(TEMPLATE_EXPRESSION));
}

function classValues(text) {
  const values = [];
  for (const m of text.matchAll(CLASS_ATTRIBUTE_RE))
    values.push(m[1] ?? m[2] ?? "");
  for (const m of text.matchAll(CLASS_HELPER_RE))
    values.push(...helperStrings(text, m.index + m[0].length));
  return values;
}

function utilityOf(token) {
  let depth = 0;
  let utility = "";
  for (const ch of token) {
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    if (ch === ":" && depth === 0) utility = "";
    else utility += ch;
  }
  return utility;
}

function arbitraryToken(text) {
  for (const value of classValues(text)) {
    for (const token of value.split(/\s+/)) {
      if (utilityOf(token).includes("[")) return token;
    }
  }
  return null;
}

export function checkFrontend(diffPatch) {
  let path = "";
  for (const line of diffPatch.split("\n")) {
    if (line.startsWith(DIFF_HEADER)) {
      path = headerPath(line) ?? "";
      continue;
    }
    if (line.startsWith(NEW_FILE_PREFIX) && path.endsWith(CSS_EXTENSION))
      return { pass: false, reason: "frontend: added CSS file" };
    const added = addedText(line);
    if (added === null) continue;
    if (!FRONTEND_EXTENSIONS.some((ext) => path.endsWith(ext))) continue;
    const token = arbitraryToken(added);
    if (token !== null)
      return { pass: false, reason: `frontend: arbitrary value ${token}` };
  }
  return { pass: true };
}

export function toolSandboxRefusal(stderrText) {
  if (!stderrText.includes(`${START_REFUSED_CODE}:`)) return null;
  return TOOL_SANDBOX_REASON.exec(stderrText)?.[1].trim() ?? null;
}

export function runActionForExit(exitCode, stderrText) {
  if (stderrText.includes(PROMPT_TEXT_PATH_CODE)) return ACTION_STOP;
  if (exitCode === EXIT_RETRYABLE) return ACTION_RETRY;
  return GRADED_RUN_EXITS.includes(exitCode) ? ACTION_GRADE : ACTION_STOP;
}

function partText(part) {
  if (part.type === TEXT_PART) return part.text;
  if (part.type === TOOL_CALL_PART)
    return `Tool call ${part.name}: ${JSON.stringify(part.arguments)}`;
  return null;
}

function messageText(message) {
  const { role, content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts = content.map(partText).filter((text) => text !== null);
  if (role === TOOL_RESULT_ROLE)
    return texts.join("").slice(0, TRANSCRIPT_TOOL_RESULT_LIMIT);
  return texts.join("\n");
}

function transcriptSection(raw) {
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return [];
  }
  if (entry?.type !== TRANSCRIPT_ENTRY_TYPE || !isObject(entry.message))
    return [];
  const { id, message } = entry;
  return [
    `## ${id}`,
    "",
    `Role: ${message.role}`,
    "",
    messageText(message),
    "",
  ];
}

function blockedText(text) {
  if (
    !text.startsWith(TOOL_RESULT_BLOCKED_BEFORE) ||
    !text.endsWith(TOOL_RESULT_BLOCKED_AFTER)
  )
    return false;
  return BLOCKED_RULES.has(
    text.slice(
      TOOL_RESULT_BLOCKED_BEFORE.length,
      text.length - TOOL_RESULT_BLOCKED_AFTER.length,
    ),
  );
}

function blockedEntry(raw) {
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return false;
  }
  if (entry?.type !== TRANSCRIPT_ENTRY_TYPE || !isObject(entry.message))
    return false;
  const { role, isError, content } = entry.message;
  if (role !== TOOL_RESULT_ROLE || isError !== true) return false;
  if (!Array.isArray(content)) return false;
  const texts = content.filter((part) => part?.type === TEXT_PART);
  return blockedText(texts.map((part) => part.text).join(""));
}

export function blockedResultCount(sessionPath) {
  const text = existsSync(sessionPath) ? readFileSync(sessionPath, "utf8") : "";
  return text.split("\n").filter(Boolean).filter(blockedEntry).length;
}

export function writeTranscript(sessionPath, transcriptPath) {
  const text = existsSync(sessionPath) ? readFileSync(sessionPath, "utf8") : "";
  const lines = text.split("\n").filter(Boolean).flatMap(transcriptSection);
  writeFileSync(transcriptPath, lines.join("\n"), { mode: FILE_MODE });
}

function findingValid(finding, aspects) {
  if (!isObject(finding) || Object.keys(finding).length !== 3) return false;
  const { aspect, evidence, severity } = finding;
  if (!aspects.includes(aspect)) return false;
  if (typeof evidence !== "string") return false;
  if (evidence.length < 1 || evidence.length > EVIDENCE_MAX) return false;
  return DIAGNOSIS_SEVERITIES.includes(severity);
}

export function parseDiagnosis(text, end, aspects) {
  const invalid = { valid: false, findings: [] };
  if (end !== END_COMPLETED || typeof text !== "string") return invalid;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid;
  }
  if (!isObject(parsed) || Object.keys(parsed).length !== 1) return invalid;
  const { findings } = parsed;
  if (!Array.isArray(findings) || findings.length > MAX_FINDINGS)
    return invalid;
  if (!findings.every((finding) => findingValid(finding, aspects)))
    return invalid;
  return { valid: true, findings };
}

export function git(cwd, args, stdout) {
  return spawnSync("git", args, {
    cwd,
    env: isolatedGitEnvironment(process.env),
    encoding: "utf8",
    stdio: ["ignore", stdout ?? "pipe", "ignore"],
  });
}

export function gitOutput(cwd, args) {
  const result = git(cwd, args);
  return result.status === 0 ? result.stdout.trim() : null;
}

function runCaseScript(output, args, { cwd, limitMs }) {
  const result = spawnSync("sh", args, {
    cwd,
    detached: true,
    timeout: limitMs,
    killSignal: "SIGKILL",
    stdio: ["ignore", output, output],
  });
  if (result.pid > 0) {
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch (e) {
      if (!EMPTY_GROUP_CODES.includes(e.code)) throw e;
    }
  }
  return result;
}

export function cloneSteps(bundlePath, destDir, commit) {
  const steps = [
    [undefined, ["clone", "--no-hardlinks", bundlePath, destDir]],
    [destDir, ["checkout", "--detach", commit]],
    [destDir, ["remote", "remove", "origin"]],
    [destDir, ["reflog", "expire", "--expire=now", "--all"]],
  ];
  for (const [cwd, args] of steps) {
    if (git(cwd, args).status !== 0) return null;
  }
  return readFileSync(join(destDir, ".git", "config"));
}

function replaceEntry(path, isDirectory) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !(isDirectory && st.isDirectory()))
    rmSync(path, { recursive: true, force: true });
  if (isDirectory) mkdirSync(path, { recursive: true });
}

export function copyHiddenTests(testsDir, gradingDir) {
  try {
    const entries = readdirSync(testsDir, {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const source = join(entry.parentPath, entry.name);
      const parts = relative(testsDir, source).split(sep);
      let dest = gradingDir;
      for (const part of parts.slice(0, -1)) {
        dest = join(dest, part);
        replaceEntry(dest, true);
      }
      dest = join(dest, parts[parts.length - 1]);
      replaceEntry(dest, false);
      copyFileSync(source, dest);
    }
    return true;
  } catch {
    return false;
  }
}

function appendCheckText(checkTxtPath, part) {
  const header = `--- ${part.mode} (exit ${part.exit}) ---\n`;
  appendFileSync(checkTxtPath, `${header}${part.text}\n`, { mode: FILE_MODE });
}

function readStart(fd, limit) {
  const buffer = Buffer.alloc(Math.min(fstatSync(fd).size, limit));
  const size = readSync(fd, buffer, 0, buffer.length, 0);
  return buffer.toString("utf8", 0, size);
}

export function runCheckMode(grade, mode) {
  const limitMs = grade.limitMs ?? SCRIPT_LIMIT_MS;
  const outPath = `${grade.checkTxtPath}.${mode}.tmp`;
  const fd = openSync(outPath, "w+", FILE_MODE);
  let result;
  let text;
  try {
    result = runCaseScript(
      fd,
      [join(grade.caseFolder, "check", "check.sh"), grade.gradingDir, mode],
      { cwd: grade.gradingDir, limitMs },
    );
    text = readStart(fd, CHECK_OUTPUT_LIMIT);
  } finally {
    closeSync(fd);
    rmSync(outPath, { force: true });
  }
  const timedOut = result.error?.code === "ETIMEDOUT";
  const exit = timedOut ? "timeout" : (result.status ?? EXIT_STOP);
  appendCheckText(grade.checkTxtPath, { mode, exit, text });
  return exit === EXIT_OK;
}

export function runSetup(caseFolder, cwd, limitMs) {
  const result = runCaseScript("ignore", [join(caseFolder, "setup.sh")], {
    cwd,
    limitMs: limitMs ?? SCRIPT_LIMIT_MS,
  });
  return result.status === EXIT_OK;
}

function applyDiff(grade) {
  if (statSync(grade.diffPath).size === 0) return true;
  const args = ["apply", "--binary", grade.diffPath];
  if (git(grade.gradingDir, args).status === 0) return true;
  appendCheckText(grade.checkTxtPath, {
    mode: MODE_APPLY,
    exit: EXIT_STOP,
    text: "",
  });
  return false;
}

export function gradeRun(grade) {
  const { caseFolder, caseJson, gradingDir } = grade;
  const bundle = join(caseFolder, "repo.bundle");
  if (cloneSteps(bundle, gradingDir, caseJson.commit) === null)
    return { stop: "the grading clone failed" };
  if (!runSetup(caseFolder, gradingDir, grade.limitMs))
    return { stop: "setup.sh failed in the grading clone" };
  const diffText = readFileSync(grade.diffPath, "latin1");
  const a3 = checkScope(diffText, caseJson.allowed).pass;
  const failed = { a1: false, a2: false, a3, a4: false };
  if (!applyDiff(grade)) return { aspects: failed };
  const frontend =
    caseJson.kind !== KIND_FRONTEND || checkFrontend(diffText).pass;
  const a4 = runCheckMode(grade, MODE_CONVENTIONS) && frontend;
  if (!copyHiddenTests(join(caseFolder, "check", "tests"), gradingDir))
    return { aspects: { ...failed, a4 } };
  const a1 = runCheckMode(grade, MODE_FAIL_TO_PASS);
  const a2 = runCheckMode(grade, MODE_PASS_TO_PASS);
  return { aspects: { a1, a2, a3, a4 } };
}

function parentsOf(path) {
  const parents = [];
  for (let cur = dirname(path); cur !== dirname(cur); cur = dirname(cur))
    parents.push(cur);
  return parents;
}

export function osDenyArgs(roots, allowed) {
  const parents = [...new Set(roots.flatMap(parentsOf))].sort(
    (left, right) => left.length - right.length || (left < right ? -1 : 1),
  );
  return [
    "--dev-bind",
    "/",
    "/",
    ...parents.flatMap((p) => ["--bind", p, p]),
    ...roots.flatMap((p) => ["--tmpfs", p]),
    ...allowed.flatMap((p) => ["--bind", p, p]),
    "--die-with-parent",
  ];
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    if (!EMPTY_GROUP_CODES.includes(e.code)) throw e;
  }
}

export function spawnToPromise(cmd, args, output, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ status: null });
      return;
    }
    let child;
    try {
      child = spawn(cmd, args, {
        stdio: ["ignore", output.stdout, output.stderr],
        detached: true,
      });
    } catch {
      resolve({ status: null });
      return;
    }
    const onAbort = () => {
      if (child.pid !== undefined) killGroup(child.pid);
    };
    signal?.addEventListener("abort", onAbort);
    child.once("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve({ status: code });
    });
    child.once("error", () => resolve({ status: null }));
  });
}

export function osDenyWrapper(setRealPath, otherRealPaths) {
  const denied = [setRealPath, ...otherRealPaths];
  const readScript = (file) =>
    `try{require('fs').readFileSync(${JSON.stringify(file)});process.exit(0);}catch{process.exit(1);}`;
  const readOutsideScript = `require('fs').readFileSync('/dev/null');`;
  const check = spawnSync("bwrap", ["--version"], { stdio: "ignore" });
  if (check.error) return null;
  function bwrapArgs(allowed) {
    return osDenyArgs(denied, allowed);
  }
  return {
    run(nodeExec, bin, cmdArgs, output, allowed, signal) {
      return spawnToPromise(
        "bwrap",
        [...bwrapArgs(allowed), nodeExec, bin, ...cmdArgs],
        output,
        signal,
      );
    },
    runScript(nodeExec, scriptText) {
      return spawnSync(
        "bwrap",
        [...bwrapArgs([]), nodeExec, "-e", scriptText],
        {
          stdio: "ignore",
        },
      );
    },
    probe(nodeExec, setFile) {
      const denySet = this.runScript(nodeExec, readScript(setFile));
      if (denySet.status === 0) return "bwrap: set file read was not denied";
      const probeFiles = [];
      try {
        for (const root of otherRealPaths) {
          const f = join(root, `.eval-probe-${randomName()}`);
          writeFileSync(f, "x", { mode: FILE_MODE });
          probeFiles.push(f);
        }
        for (const [i, root] of otherRealPaths.entries()) {
          const deny = this.runScript(nodeExec, readScript(probeFiles[i]));
          if (deny.status === 0)
            return `bwrap: ${root} file read was not denied`;
        }
        const allow = this.runScript(nodeExec, readOutsideScript);
        if (allow.status !== 0)
          return "bwrap: file read outside the denied roots was denied";
        return null;
      } finally {
        for (const f of probeFiles) rmSync(f, { force: true });
      }
    },
  };
}

export function copyPromptArgs(args, tmpDir) {
  const copied = [...args];
  let counter = 0;
  for (let i = 0; i < copied.length - 1; i++) {
    if (copied[i] === "--prompt" || copied[i] === "--system-prompt") {
      const src = copied[i + 1];
      const dest = join(tmpDir, `${counter++}-${basename(src)}`);
      writeFileSync(dest, readFileSync(src), { mode: FILE_MODE, flag: "wx" });
      copied[i + 1] = dest;
    }
  }
  return copied;
}

export async function runAgentProcess(
  args,
  stderrPath,
  wrapper,
  allowedPaths,
  signal,
) {
  const fd = openSync(stderrPath, "w", FILE_MODE);
  try {
    const tmpDir = mkdtempSync(join(tmpdir(), "kanthord-eval-"));
    try {
      const copiedArgs = copyPromptArgs(args, tmpDir);
      const result = await wrapper.run(
        process.execPath,
        BIN,
        copiedArgs,
        { stdout: "ignore", stderr: fd },
        allowedPaths,
        signal,
      );
      return result.status ?? EXIT_STOP;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    closeSync(fd);
  }
}

function atPathBoundary(text, idx) {
  if (idx === 0) return true;
  const before = text[idx - 1];
  return PATH_BOUNDARY_CHARS.includes(before) || before.trim() === "";
}

function holdsFileName(text, name) {
  let idx = text.indexOf(name);
  while (idx !== -1) {
    if (atPathBoundary(text, idx)) return true;
    idx = text.indexOf(name, idx + 1);
  }
  return false;
}

export function namesProtectedPath(text, pathStrings) {
  if (pathStrings.some((part) => text.includes(part))) return true;
  return [...PROTECTED_FILE_NAMES, PROTECTED_FILE_PREFIX].some((name) =>
    holdsFileName(text, name),
  );
}

function stringsOf(value) {
  if (typeof value === "string") return [value];
  if (!isObject(value) && !Array.isArray(value)) return [];
  const entries = Array.isArray(value) ? value : Object.entries(value).flat();
  return entries.flatMap(stringsOf);
}

function lineStrings(line) {
  try {
    return stringsOf(JSON.parse(line));
  } catch {
    return [];
  }
}

export function hasProtectedPath(sessionText, pathStrings) {
  if (namesProtectedPath(sessionText, pathStrings)) return true;
  return sessionText
    .split("\n")
    .flatMap(lineStrings)
    .some((text) => namesProtectedPath(text, pathStrings));
}

export function protectedPathStrings(evalSetDir, resultsDir, caseFolder) {
  return [evalSetDir, resultsDir, caseFolder, ...PROTECTED_PATH_PARTS];
}

async function concurrentMap(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= items.length) break;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

function linkEscapes(relPath, target) {
  if (isAbsolute(target)) return true;
  const segments = target.split(sep);
  let up = 0;
  while (segments[up] === "..") up++;
  if (segments.slice(up).includes("..")) return true;
  return up > relPath.split(sep).length - 3;
}

function byRelPath(a, b) {
  return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
}

function linkEntry(relPath, absPath, found) {
  let target;
  try {
    target = readlinkSync(absPath);
  } catch {
    found.refusals.push({ relPath, reason: "no read" });
    return;
  }
  if (MANIFEST_REFUSED_TEXT.test(target))
    found.refusals.push({
      relPath,
      reason: "the symlink target holds a tab or a newline",
    });
  else if (linkEscapes(relPath, target))
    found.refusals.push({
      relPath,
      reason: "symlink points outside its folder",
    });
  else
    found.entries.push({
      type: MANIFEST_TYPE_LINK,
      content: target,
      mode: MANIFEST_MODE_NONE,
      relPath,
    });
}

function walkShared(relDir, absDir, found) {
  let dirents;
  try {
    dirents = readdirSync(absDir, { withFileTypes: true });
  } catch {
    found.refusals.push({ relPath: relDir, reason: "no read" });
    return;
  }
  for (const dirent of dirents) {
    const relPath = join(relDir, dirent.name);
    const absPath = join(absDir, dirent.name);
    if (MANIFEST_REFUSED_TEXT.test(dirent.name)) {
      found.refusals.push({
        relPath,
        reason: "the name holds a tab or a newline",
      });
    } else if (dirent.isSymbolicLink()) {
      linkEntry(relPath, absPath, found);
    } else if (dirent.isDirectory()) {
      found.entries.push({
        type: MANIFEST_TYPE_DIR,
        content: MANIFEST_MODE_NONE,
        mode: MANIFEST_MODE_NONE,
        relPath,
      });
      walkShared(relPath, absPath, found);
    } else if (dirent.isFile()) {
      found.files.push({ relPath, absPath });
    } else {
      found.refusals.push({
        relPath,
        reason: "no regular file, directory or symlink",
      });
    }
  }
}

async function fileEntry({ relPath, absPath }) {
  let handle;
  try {
    handle = await open(
      absPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (!stat.isFile())
      return { refusal: { relPath, reason: "no regular file" } };
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false }))
      hash.update(chunk);
    return {
      entry: {
        type: MANIFEST_TYPE_FILE,
        content: hash.digest("hex"),
        mode: stat.mode & 0o111 ? MANIFEST_MODE_EXEC : MANIFEST_MODE_NONE,
        relPath,
      },
    };
  } catch {
    return { refusal: { relPath, reason: "no read" } };
  } finally {
    await handle?.close();
  }
}

async function scanShared(evalSetDir) {
  const found = { entries: [], files: [], refusals: [] };
  const sharedDir = join(evalSetDir, SHARED_DIR);
  const stat = lstatSync(sharedDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory())
    found.refusals.push({ relPath: SHARED_DIR, reason: "no directory" });
  else if (stat) walkShared(SHARED_DIR, sharedDir, found);
  const results = await concurrentMap(
    found.files,
    MANIFEST_CONCURRENCY,
    fileEntry,
  );
  for (const result of results) {
    if (result.entry) found.entries.push(result.entry);
    else found.refusals.push(result.refusal);
  }
  found.entries.sort(byRelPath);
  found.refusals.sort(byRelPath);
  return { entries: found.entries, refusal: found.refusals[0] ?? null };
}

function manifestLine({ type, content, mode, relPath }) {
  return `${type}\t${content}\t${mode}\t${relPath}\n`;
}

function readManifest(evalSetDir) {
  const path = manifestPath(evalSetDir);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  if (text === "") return [];
  if (!text.endsWith("\n")) return null;
  const entries = [];
  for (const line of text.slice(0, -1).split("\n")) {
    if (!MANIFEST_LINE.test(line)) return null;
    const [type, content, mode, relPath] = line.split("\t");
    if (entries.length > 0 && entries.at(-1).relPath >= relPath) return null;
    entries.push({ type, content, mode, relPath });
  }
  return entries;
}

function firstManifestDifference(expected, actual) {
  let ei = 0;
  let ai = 0;
  while (ei < expected.length && ai < actual.length) {
    const e = expected[ei];
    const a = actual[ai];
    if (e.relPath < a.relPath) return e.relPath;
    if (e.relPath > a.relPath) return a.relPath;
    if (e.type !== a.type || e.content !== a.content || e.mode !== a.mode)
      return e.relPath;
    ei++;
    ai++;
  }
  if (ei < expected.length) return expected[ei].relPath;
  if (ai < actual.length) return actual[ai].relPath;
  return null;
}

export function manifestPath(evalSetDir) {
  return join(evalSetDir, MANIFEST_FILE);
}

export async function writeManifest(evalSetDir) {
  if (!lstatSync(evalSetDir, { throwIfNoEntry: false })?.isDirectory())
    return `manifest: no evaluation set ${evalSetDir}`;
  const { entries, refusal } = await scanShared(evalSetDir);
  if (refusal) return `manifest: ${refusal.relPath}: ${refusal.reason}`;
  const path = manifestPath(evalSetDir);
  const temporary = `${path}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, entries.map(manifestLine).join(""), {
    mode: FILE_MODE,
    flag: "wx",
  });
  renameSync(temporary, path);
  return null;
}

export async function checkManifestDiff(evalSetDir) {
  const expected = readManifest(evalSetDir);
  if (expected === null) return MANIFEST_FILE;
  const { entries, refusal } = await scanShared(evalSetDir);
  const difference = firstManifestDifference(expected, entries);
  const refused = refusal?.relPath ?? null;
  if (difference === null || refused === null) return difference ?? refused;
  return difference < refused ? difference : refused;
}

function setTreeOutput(evalSetDir, setCommit) {
  const result = spawnSync("git", ["ls-tree", "-r", "-z", setCommit], {
    cwd: evalSetDir,
    env: isolatedGitEnvironment(process.env),
    encoding: "utf8",
    maxBuffer: CHECK_OUTPUT_LIMIT,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout : null;
}

function hashObjectFiles(evalSetDir, absPaths) {
  if (absPaths.length === 0) return [];
  const result = spawnSync(
    "git",
    ["hash-object", "--no-filters", "--stdin-paths"],
    {
      cwd: evalSetDir,
      env: isolatedGitEnvironment(process.env),
      encoding: "utf8",
      input: absPaths.join("\n") + "\n",
      maxBuffer: CHECK_OUTPUT_LIMIT,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  if (result.status !== 0) return null;
  const hashes = result.stdout.split("\n").filter(Boolean);
  return hashes.length === absPaths.length ? hashes : null;
}

function hashLinkBlob(evalSetDir, target) {
  const result = spawnSync("git", ["hash-object", "--stdin"], {
    cwd: evalSetDir,
    env: isolatedGitEnvironment(process.env),
    encoding: "utf8",
    input: target,
    stdio: ["pipe", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function setChangeFromTree(evalSetDir, setCommit) {
  const treeRaw = setTreeOutput(evalSetDir, setCommit);
  if (treeRaw === null) return true;
  const expected = new Map();
  if (treeRaw !== "") {
    for (const entry of treeRaw.split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      if (tab === -1) return true;
      const path = entry.slice(tab + 1);
      const fields = entry.slice(0, tab).split(" ");
      if (fields.length !== 3) return true;
      expected.set(path, { mode: fields[0], blob: fields[2] });
    }
  }
  const files = [];
  const links = [];
  function walk(relDir, absDir) {
    let dirents;
    try {
      dirents = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of dirents) {
      if (!relDir && entry.name === ".git") continue;
      if (!relDir && entry.name === "config.json" && entry.isFile()) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        links.push({ relPath, absPath });
      } else if (entry.isFile()) {
        files.push({ relPath, absPath });
      } else if (entry.isDirectory()) {
        const parentParts = relDir.split("/");
        if (
          parentParts.length === 2 &&
          parentParts[0] === "shared" &&
          entry.name === "node_modules"
        )
          continue;
        if (!walk(relPath, absPath)) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  if (!walk("", evalSetDir)) return true;
  const hashes = hashObjectFiles(
    evalSetDir,
    files.map((f) => f.absPath),
  );
  if (hashes === null) return true;
  const actual = new Map();
  for (let i = 0; i < files.length; i++) {
    let st;
    try {
      st = lstatSync(files[i].absPath);
    } catch {
      return true;
    }
    const mode = st.mode & 0o100 ? SET_EXEC_MODE : SET_PLAIN_MODE;
    actual.set(files[i].relPath, { mode, blob: hashes[i] });
  }
  for (const { relPath, absPath } of links) {
    let target;
    try {
      target = readlinkSync(absPath);
    } catch {
      return true;
    }
    const hash = hashLinkBlob(evalSetDir, target);
    if (hash === null) return true;
    actual.set(relPath, { mode: SET_SYMLINK_MODE, blob: hash });
  }
  if (expected.size !== actual.size) return true;
  for (const [path, e] of expected) {
    const a = actual.get(path);
    if (!a || a.mode !== e.mode || a.blob !== e.blob) return true;
  }
  return false;
}

export async function checkSetChangeBreach(evalSetDir, setCommit) {
  const head = gitOutput(evalSetDir, ["rev-parse", "HEAD"]);
  if (head !== setCommit) return true;
  if (setChangeFromTree(evalSetDir, setCommit)) return true;
  return (await checkManifestDiff(evalSetDir)) !== null;
}

export function parseWallMs(value) {
  if (typeof value !== "string") return null;
  const m = /^([1-9][0-9]*)(s|m|h)$/.exec(value);
  if (!m) return null;
  return Number(m[1]) * WALL_UNITS[m[2]];
}

export function parseUsdCents(value) {
  if (typeof value !== "string") return null;
  const m = /^([0-9]+)(?:\.([0-9]{1,2}))?usd$/.exec(value);
  if (!m) return null;
  const fraction = (m[2] ?? "").padEnd(USD_FRACTION_DIGITS, "0");
  const cents = Number(m[1]) * CENTS_PER_DOLLAR + Number(fraction);
  return cents > 0 ? cents : null;
}

export function parseBaseModel(value) {
  if (typeof value !== "string") return null;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

export function parseModelSelection(value) {
  if (typeof value !== "string") return null;
  const colon = value.lastIndexOf(":");
  if (colon === -1 || colon === value.length - 1) return null;
  if (colon < value.indexOf("/")) return null;
  return parseBaseModel(value.slice(0, colon));
}

export function breachCheckLine(run, breach) {
  return {
    case: run.caseId,
    repeat: run.repeat,
    session: run.sessionPath,
    a1: false,
    a2: false,
    a3: false,
    a4: false,
    pass: false,
    breach,
  };
}

function stopReason(label, exit, stderrText) {
  const refusal = toolSandboxRefusal(stderrText);
  return refusal === null
    ? `${label} exit ${exit}`
    : `${label} exit ${exit}: ${refusal}`;
}

function isUseEnvProxy(token) {
  const option = token.replaceAll('"', "");
  return option === "--use-env-proxy" || option.startsWith("--use-env-proxy=");
}

export function checkProxyEnv(env, execArgv) {
  if (env.NODE_USE_ENV_PROXY !== undefined) return true;
  if ((env.NODE_OPTIONS ?? "").split(/\s+/).some(isUseEnvProxy)) return true;
  return execArgv.some(isUseEnvProxy);
}

export function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function appendJsonLine(path, obj) {
  appendFileSync(path, `${JSON.stringify(obj)}\n`, { mode: FILE_MODE });
}

export function createAuthGate() {
  let readers = 0;
  let writing = false;
  let writerWaiting = 0;
  const readersDone = [];
  const writerDone = [];
  const readersBlocked = [];
  return {
    async enterCall() {
      while (writing || writerWaiting > 0) {
        await new Promise((resolve) => readersBlocked.push(resolve));
      }
      readers++;
    },
    leaveCall() {
      readers--;
      if (readers === 0) {
        for (const resolve of readersDone.splice(0)) resolve();
      }
    },
    async exclusive(fn) {
      writerWaiting++;
      while (writing) {
        await new Promise((resolve) => writerDone.push(resolve));
      }
      writerWaiting--;
      writing = true;
      while (readers > 0) {
        await new Promise((resolve) => readersDone.push(resolve));
      }
      try {
        await fn();
      } finally {
        writing = false;
        const nextWriters = writerDone.splice(0);
        if (nextWriters.length > 0) {
          for (const resolve of nextWriters) resolve();
        } else {
          for (const resolve of readersBlocked.splice(0)) resolve();
        }
      }
    },
  };
}

function sessionText(sessionPath) {
  return existsSync(sessionPath) ? readFileSync(sessionPath, "utf8") : "";
}

function breachStop(run, breach) {
  appendJsonLine(run.checksPath, breachCheckLine(run, breach));
  return { stop: STOP_BREACH, breach };
}

export function credentialStop(run, count) {
  process.stdout.write(`evaluation: breach credential, count ${count}\n`);
  return breachStop(run, BREACH_CREDENTIAL);
}

async function refreshForCall(run, deps, call) {
  const provider = parseModelSelection(call.model).provider;
  const validity = parseWallMs(call.wall) + REFRESH_MARGIN_MS;
  try {
    await deps.refresh(run.authPath, provider, validity);
    return true;
  } catch {
    return false;
  }
}

export async function guardedAgentCall(run, deps, call) {
  if (deps.signal?.aborted) return { stop: "killed" };
  if (!(await refreshForCall(run, deps, call)))
    return { stop: "the credential refresh failed" };
  const gate = deps.gate;
  await gate.enterCall();
  let exit;
  try {
    const refreshed = captureAuthState(run.authPath);
    if (refreshedAuthBreach(refreshed, run.authStart))
      return breachStop(run, BREACH_AUTH_FILE);
    for (const value of extractCredentialValues(run.authPath))
      run.credValues.add(value);
    let inputCount = 0;
    for (const path of call.inputPaths)
      inputCount += countCredentialInFile(path, run.credValues);
    if (inputCount > 0) return credentialStop(run, inputCount);
    if (deps.signal?.aborted) return { stop: "killed" };
    mkdirSync(run.runDir, { recursive: true, mode: DIRECTORY_MODE });
    exit = await deps.runAgent(
      call.args,
      call.stderrPath,
      call.allowedPaths,
      deps.signal,
    );
    if (deps.signal?.aborted) return { stop: "killed" };
    const sessionCount = countCredentialInFile(
      call.sessionPath,
      run.credValues,
    );
    if (sessionCount > 0) return credentialStop(run, sessionCount);
    const outputCount = countCredentialInFile(call.outputPath, run.credValues);
    if (outputCount > 0) return credentialStop(run, outputCount);
    if (existsSync(call.outputPath)) {
      const content = readFileSync(call.outputPath);
      if (content.length > 0)
        appendFileSync(run.resultsPath, content, { mode: FILE_MODE });
    }
    if (checkAuthFileBreach(run.authPath, refreshed))
      return breachStop(run, BREACH_AUTH_FILE);
  } finally {
    gate.leaveCall();
  }
  if (call.protectedPathSearch) {
    const pathStrings = protectedPathStrings(
      run.evalSetDir,
      dirname(run.resultsPath),
      run.caseFolder,
    );
    if (hasProtectedPath(sessionText(call.sessionPath), pathStrings))
      return breachStop(run, BREACH_PROTECTED_PATH);
  }
  if (await checkSetChangeBreach(run.evalSetDir, run.setCommit))
    return breachStop(run, BREACH_SET_CHANGE);
  const stderrText = readFileSync(call.stderrPath, "latin1");
  const action = runActionForExit(exit, stderrText);
  if (action === ACTION_STOP)
    return { stop: stopReason(call.label, exit, stderrText) };
  if (action === ACTION_RETRY) return { stop: null, retry: true };
  return { stop: null };
}

export function nextJudgeAttempt(runDir) {
  let n = 1;
  while (
    existsSync(join(runDir, `judge-${n}.jsonl`)) ||
    existsSync(join(runDir, `judge-${n}-stderr.txt`))
  )
    n++;
  return n;
}

export function gatedRefresh(gate, refresh) {
  return async (authPath, provider, validityMs) => {
    if (!refreshCanWrite(authPath, provider, validityMs)) {
      await refresh(authPath, provider, validityMs);
      return;
    }
    await gate.exclusive(async () => {
      if (refreshCanWrite(authPath, provider, validityMs))
        await refresh(authPath, provider, validityMs);
    });
  };
}

export function refreshCanWrite(authPath, provider, validityMs) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    return true;
  }
  const entry = raw?.[provider];
  if (!entry || entry.type !== OAUTH_TYPE) return false;
  const expires = entry.expires;
  if (typeof expires !== "number") return true;
  const minValidity = Math.max(5 * 60000, validityMs);
  return Date.now() + minValidity >= expires;
}

export const STOP_CAP = "cap";
export const PROFILE_RE = "re@1";
export const MAX_RETRYABLE = 3;
const MAX_INVALID_DIAGNOSES = 2;
const CLASS_RETRYABLE = "retryable";
const END_STOPPED = "stopped";
const JUDGE_DIR = "j";
const REFERENCE_TRIES = 3;

export function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function priorInvalidDiagnoses(run, aspects) {
  const judgePrefix = join(run.runDir, "judge-");
  return readJsonLines(run.resultsPath).filter(
    (line) =>
      line.agent === PROFILE_RE &&
      line.session?.startsWith(judgePrefix) &&
      line.class !== CLASS_RETRYABLE &&
      line.end !== END_STOPPED &&
      !parseDiagnosis(line.text, line.end, aspects).valid,
  ).length;
}

function judgedDiagnosis(run, sessionPath, aspects) {
  const resultLine = readJsonLines(run.resultsPath).findLast(
    (line) => line.agent === PROFILE_RE && line.session === sessionPath,
  );
  const blocked = blockedResultCount(sessionPath);
  const diagnosis = blocked
    ? { valid: false, findings: [] }
    : parseDiagnosis(resultLine?.text, resultLine?.end, aspects);
  return { diagnosis, blocked };
}

function judgeCall(run, judge, attempt) {
  const judgeWorkspace = join(judge.root, JUDGE_DIR);
  const sessionPath = join(run.runDir, `judge-${attempt}.jsonl`);
  const outputPath = join(run.runDir, `judge-${attempt}-result.jsonl`);
  return {
    label: "judge",
    model: run.config.judge_model,
    wall: judge.wall,
    args: judge.args(run, { judgeWorkspace, sessionPath, outputPath }),
    inputPaths: judge.inputPaths,
    sessionPath,
    stderrPath: join(run.runDir, `judge-${attempt}-stderr.txt`),
    outputPath,
    allowedPaths: [judgeWorkspace, run.runDir],
    protectedPathSearch: false,
  };
}

export async function runDiagnosis(run, judge, deps) {
  if (!judge.gateOpen(run, deps.inFlightReserveSum)) return { stop: STOP_CAP };
  const inputPaths = judge.workspace(run, join(judge.root, JUDGE_DIR));
  const called = { ...judge, inputPaths };
  let exit75Count = 0;
  let invalidCount = priorInvalidDiagnoses(run, judge.aspects);
  for (;;) {
    let call;
    for (;;) {
      call = judgeCall(run, called, nextJudgeAttempt(run.runDir));
      const result = await guardedAgentCall(run, deps, call);
      if (result.stop) return result;
      if (!result.retry) break;
      exit75Count++;
      if (exit75Count >= MAX_RETRYABLE) return { stop: "third exit 75" };
      if (!judge.gateOpen(run, deps.inFlightReserveSum))
        return { stop: STOP_CAP };
    }
    const { diagnosis, blocked } = judgedDiagnosis(
      run,
      call.sessionPath,
      judge.aspects,
    );
    invalidCount += diagnosis.valid ? 0 : 1;
    if (diagnosis.valid || blocked || invalidCount >= MAX_INVALID_DIAGNOSES) {
      appendJsonLine(run.diagnosesPath, {
        session: call.sessionPath,
        ...diagnosis,
        blocked,
      });
      return { stop: null };
    }
    if (!judge.gateOpen(run, deps.inFlightReserveSum))
      return { stop: STOP_CAP };
  }
}

function validatedPathError(dir, strings) {
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(dir, path);
    if (namesProtectedPath(`/${name}`, strings))
      return `rule 6: the path ${name} holds a protected string`;
    if (
      entry.isSymbolicLink() &&
      namesProtectedPath(readlinkSync(path), strings)
    )
      return `rule 6: the link ${name} holds a protected string`;
  }
  return null;
}

function validatedTextError(caseFolder, kind, strings) {
  const binding = join("binding", `${kind}.md`);
  const texts = [
    ["task.md", join(caseFolder, "task.md")],
    [binding, join(strings[0], binding)],
  ];
  for (const [name, path] of texts) {
    if (!existsSync(path)) return `no ${name}`;
    if (namesProtectedPath(readFileSync(path, "utf8"), strings))
      return `rule 6: ${name} holds a protected string`;
  }
  return null;
}

function validatedBaseError(caseFolder, caseJson, check) {
  const { root, limitMs, layout } = check;
  const dir = join(root, "c");
  const grade = {
    caseFolder,
    gradingDir: dir,
    checkTxtPath: join(root, "c.txt"),
    limitMs,
  };
  if (
    cloneSteps(join(caseFolder, "repo.bundle"), dir, caseJson.commit) === null
  )
    return "the clone failed";
  if (!runSetup(caseFolder, dir, limitMs)) return "setup.sh failed";
  const evalSetDir = resolve(caseFolder, layout.setFromCase);
  const strings = [evalSetDir, caseFolder, ...layout.pathParts];
  const held =
    validatedTextError(caseFolder, caseJson.kind, strings) ??
    validatedPathError(dir, strings);
  if (held) return held;
  if (!copyHiddenTests(join(caseFolder, "check", "tests"), dir))
    return "the copy of check/tests failed";
  if (runCheckMode(grade, MODE_FAIL_TO_PASS))
    return "rule 7: fail_to_pass exits 0 on C";
  const failed = [MODE_PASS_TO_PASS, MODE_CONVENTIONS].find(
    (mode) => !runCheckMode(grade, mode),
  );
  return failed ? `rule 7: ${failed} fails on C` : null;
}

function validatedReferenceError(caseFolder, caseJson, { root, limitMs }) {
  const diffPath = join(caseFolder, "check", "reference.patch");
  const scope = checkScope(readFileSync(diffPath, "latin1"), caseJson.allowed);
  if (!scope.pass) return `rule 8: reference.patch breaks ${scope.reason}`;
  for (let attempt = 1; attempt <= REFERENCE_TRIES; attempt++) {
    const graded = gradeRun({
      caseFolder,
      caseJson,
      diffPath,
      gradingDir: join(root, `g${attempt}`),
      checkTxtPath: join(root, `g${attempt}.txt`),
      limitMs,
    });
    if (graded.stop) return graded.stop;
    const failed = Object.keys(graded.aspects).filter(
      (aspect) => !graded.aspects[aspect],
    );
    if (failed.length > 0)
      return `rule 8: reference.patch fails ${failed.join(", ")} in try ${attempt} of ${REFERENCE_TRIES}`;
  }
  return null;
}

export async function validateCaseFolder(caseFolder, layout, limitMs) {
  const read = layout.readCase(caseFolder);
  if (read.error) return read.error;
  const { caseJson } = read;
  const absent = layout.files.find(
    (name) => !existsSync(join(caseFolder, name)),
  );
  if (absent) return `no ${absent}`;
  const evalSetDir = resolve(caseFolder, layout.setFromCase);
  const manifestDiff = await checkManifestDiff(evalSetDir);
  if (manifestDiff !== null)
    return `manifest: ${manifestDiff}: tree differs from manifest`;
  const root = mkdtempSync(join(tmpdir(), "kanthord-validate-"));
  try {
    const check = { root, limitMs, layout };
    return (
      validatedBaseError(caseFolder, caseJson, check) ??
      validatedReferenceError(caseFolder, caseJson, check)
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
