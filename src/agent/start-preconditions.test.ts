import assert from "node:assert/strict";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { simpleGit } from "simple-git";
import { overrideEnvironment, temporary } from "../kernel/test-support.ts";
import {
  getProfile,
  PROFILE_NAMES,
  StartPrecondition as SP,
} from "./catalog.ts";
import type { ToolPlaces } from "./hooks/denied-places.ts";
import { SCAN_FAILED, SensitiveRule } from "./sensitive-text.ts";
import { checkPreconditions } from "./start-preconditions.ts";

const COMMIT_IDENTITY = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.invalid",
];
const EMPTY_LENGTH = 0;
const SECRET_ENV_NAME = "__KANTHORD_TEST_UNIQUE_SECRET__";
const ISOLATION_ENV_NAME = "GIT_CONFIG_COUNT";
const NO_PLACES = { credentialPlaces: [], addedPlaces: [], openPlaces: [] };
const NO_SANDBOX = { bash: false, program: null, piDirectory: "/absent/pi" };
const SECRET_FREE = { systemPrompt: "prompt", secrets: async () => [] };
const OVERLAP_REASON = "tool_sandbox: an open place overlaps a denied place";
const j = (...parts: string[]) => parts.join("");
const K = j("Zq8vN3xK", "7pL2mW9rT4yB6cHd");
const SECRET_REASON =
  "secret_free_text: the system prompt contains possible sensitive data: ";
const EXPORT_LINE = /^(?:export|declare -x) ([A-Za-z_][A-Za-z0-9_]*)/;

function exportedNames(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => EXPORT_LINE.exec(line)?.[1] ?? []);
}

async function buildWorktree(root: string): Promise<string> {
  const W = join(root, "w");
  mkdirSync(W);
  await simpleGit(W).raw(["init", "-b", "main"]);
  writeFileSync(join(W, "README.md"), "init");
  const git = simpleGit(W);
  await git.add(".");
  await git.raw([...COMMIT_IDENTITY, "commit", "-m", "init"]);
  return W;
}

function writeFakeGit(dir: string, script: string): void {
  writeFileSync(join(dir, "git"), `#!/bin/sh\n${script}`, { mode: 0o755 });
}

function buildRecordingFakeGit(
  t: TestContext,
  toplevel: string,
): { binDir: string; argsFile: string; envNamesFile: string } {
  const base = temporary(t);
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  const argsFile = join(base, "args");
  const envNamesFile = join(base, "env");
  writeFakeGit(
    binDir,
    [
      `echo "$@" >> "${argsFile}"`,
      `export -p > "${envNamesFile}"`,
      "for arg; do",
      '  case "$arg" in',
      `    --show-toplevel) echo "${toplevel}"; exit 0 ;;`,
      "    --porcelain=v1) exit 0 ;;",
      "  esac",
      "done",
      "exit 0",
    ].join("\n"),
  );
  return { binDir, argsFile, envNamesFile };
}

function buildSlowFakeGit(t: TestContext): string {
  const base = temporary(t);
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  writeFakeGit(binDir, "exec sleep 10");
  return binDir;
}

test("L3-U4: secret_free_text fails first, for every profile", async (t) => {
  const missing = join(temporary(t), "missing");
  const failing = async (): Promise<string[]> => {
    throw new Error("holder unavailable");
  };
  for (const name of PROFILE_NAMES) {
    const profile = getProfile(name);
    assert.ok(profile);
    assert.ok(!profile.preconditions.includes(SP.SecretFreeText));
    for (const [secrets, rule] of [
      [async () => [K], SensitiveRule.LlmCredential],
      [failing, SCAN_FAILED],
    ] as const) {
      const result = await checkPreconditions({
        preconditions: profile.preconditions,
        cwd: missing,
        roots: [missing],
        inputEnv: {},
        places: NO_PLACES,
        sandbox: NO_SANDBOX,
        systemPrompt: `context ${K}`,
        secrets,
      });
      assert.deepEqual(result, {
        precondition: SP.SecretFreeText,
        reason: `${SECRET_REASON}${rule}`,
      });
    }
  }
});

test("L3-U4: workspace_directory passes when cwd and all roots are directories", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  const result = await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory],
    cwd: W,
    roots: [W],
    inputEnv: {},
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.equal(result, null);
});

test("L3-U4: workspace_directory fails when cwd is not a directory", async (t) => {
  const root = temporary(t);
  const file = join(root, "not-a-dir");
  writeFileSync(file, "x");
  const result = await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory],
    cwd: file,
    roots: [root],
    inputEnv: {},
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.WorkspaceDirectory);
});

test("L3-U4: workspace_directory fails when a root does not exist", async (t) => {
  const root = temporary(t);
  const missing = join(root, "missing");
  const result = await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory],
    cwd: root,
    roots: [missing],
    inputEnv: {},
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.WorkspaceDirectory);
});

test("L3-U4: git_worktree passes when root is the top level of a git worktree", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  const result = await checkPreconditions({
    preconditions: [SP.GitWorktree],
    cwd: W,
    roots: [W],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.equal(result, null);
});

test("L3-U4: git_worktree fails when root is a subdirectory of a worktree", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  const sub = join(W, "src");
  mkdirSync(sub);
  const result = await checkPreconditions({
    preconditions: [SP.GitWorktree],
    cwd: sub,
    roots: [sub],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.GitWorktree);
});

test("L3-U4: git_clean passes when root has no uncommitted changes", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  const result = await checkPreconditions({
    preconditions: [SP.GitClean],
    cwd: W,
    roots: [W],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.equal(result, null);
});

test("L3-U4: git_clean fails when root has an uncommitted tracked change", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  writeFileSync(join(W, "README.md"), "changed");
  const result = await checkPreconditions({
    preconditions: [SP.GitClean],
    cwd: W,
    roots: [W],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.GitClean);
});

test("L3-U4: git_clean fails when root has an untracked file that no ignore rule covers", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  writeFileSync(join(W, "new.txt"), "new");
  const result = await checkPreconditions({
    preconditions: [SP.GitClean],
    cwd: W,
    roots: [W],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.GitClean);
});

test("L3-U4: git_clean passes when the only untracked file is an ignored file", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  writeFileSync(join(W, ".gitignore"), "ignored.txt\n");
  const git = simpleGit(W);
  await git.add(".");
  await git.raw([...COMMIT_IDENTITY, "commit", "-m", "ignore"]);
  writeFileSync(join(W, "ignored.txt"), "ignored");
  const result = await checkPreconditions({
    preconditions: [SP.GitClean],
    cwd: W,
    roots: [W],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.equal(result, null);
});

test("L3-U4: the first failing precondition in the list is returned", async (t) => {
  const root = temporary(t);
  const file = join(root, "f");
  writeFileSync(file, "x");
  const resultWD = await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.GitWorktree],
    cwd: file,
    roots: [root],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(resultWD !== null);
  assert.equal(resultWD.precondition, SP.WorkspaceDirectory);

  const resultGT = await checkPreconditions({
    preconditions: [SP.GitWorktree, SP.WorkspaceDirectory],
    cwd: file,
    roots: [file],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(resultGT !== null);
  assert.equal(resultGT.precondition, SP.GitWorktree);
});

test("L3-U4: the reason starts with the precondition id and holds no path", async (t) => {
  const root = temporary(t);
  const W = await buildWorktree(root);
  writeFileSync(join(W, "README.md"), "dirty");
  const result = await checkPreconditions({
    preconditions: [SP.GitClean],
    cwd: W,
    roots: [W],
    inputEnv: { PATH: process.env["PATH"] ?? "" },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.ok(result !== null);
  assert.ok(result.reason.startsWith(`${SP.GitClean}:`));
  assert.ok(!result.reason.includes(root));
});

test("L3-U4: git_clean command includes --no-optional-locks", async (t) => {
  const root = temporary(t);
  const workspace = join(root, "w");
  mkdirSync(workspace);
  const realWorkspace = realpathSync(workspace);
  const fake = buildRecordingFakeGit(t, realWorkspace);
  await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.GitWorktree, SP.GitClean],
    cwd: workspace,
    roots: [workspace],
    inputEnv: { PATH: `${fake.binDir}:${process.env["PATH"] ?? ""}` },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  const args = readFileSync(fake.argsFile, "utf8");
  assert.ok(args.includes("--no-optional-locks"));
});

test("L3-U4: a name of process.env not in inputEnv is absent from the git command environment", async (t) => {
  overrideEnvironment(t, { [SECRET_ENV_NAME]: "leaked" });
  const root = temporary(t);
  const workspace = join(root, "w");
  mkdirSync(workspace);
  const realWorkspace = realpathSync(workspace);
  const fake = buildRecordingFakeGit(t, realWorkspace);
  await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.GitWorktree],
    cwd: workspace,
    roots: [workspace],
    inputEnv: { PATH: `${fake.binDir}:${process.env["PATH"] ?? ""}` },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  const envNames = exportedNames(fake.envNamesFile);
  assert.ok(envNames.includes(ISOLATION_ENV_NAME));
  assert.ok(!envNames.includes(SECRET_ENV_NAME));
});

test("L3-U4: PATH from inputEnv is used for git commands", async (t) => {
  const root = temporary(t);
  const workspace = join(root, "w");
  mkdirSync(workspace);
  const realWorkspace = realpathSync(workspace);
  const fake = buildRecordingFakeGit(t, realWorkspace);
  const result = await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.GitWorktree, SP.GitClean],
    cwd: workspace,
    roots: [workspace],
    inputEnv: { PATH: fake.binDir },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.equal(result, null);
  assert.equal(readdirSync(workspace).length, EMPTY_LENGTH);
});

test("L3-U4: PATH of the runtime process is used when inputEnv holds no PATH", async (t) => {
  const root = temporary(t);
  const workspace = join(root, "w");
  mkdirSync(workspace);
  const fake = buildRecordingFakeGit(t, realpathSync(workspace));
  overrideEnvironment(t, { PATH: fake.binDir });
  const result = await checkPreconditions({
    preconditions: [SP.GitWorktree, SP.GitClean],
    cwd: workspace,
    roots: [workspace],
    inputEnv: {},
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
  assert.equal(result, null);
});

test("L3-U4: a timeout fails the precondition", async (t) => {
  const root = temporary(t);
  const workspace = join(root, "w");
  mkdirSync(workspace);
  const slowBinDir = buildSlowFakeGit(t);
  const result = await checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.GitWorktree],
    cwd: workspace,
    roots: [workspace],
    inputEnv: { PATH: `${slowBinDir}:${process.env["PATH"] ?? ""}` },
    places: NO_PLACES,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
    timeoutMs: 1,
  });
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.GitWorktree);
});

function overlapCheck(root: string, places: ToolPlaces) {
  return checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.ToolSandbox],
    cwd: root,
    roots: [root],
    inputEnv: {},
    places,
    sandbox: NO_SANDBOX,
    ...SECRET_FREE,
  });
}

test("L3-U15 step 2: tool_sandbox passes when no open place overlaps a denied place", async (t) => {
  const root = realpathSync(temporary(t));
  const W = join(root, "held", "w");
  mkdirSync(W, { recursive: true });
  const result = await overlapCheck(W, {
    credentialPlaces: [join(root, "cred"), join(root, "auth.json")],
    addedPlaces: [join(root, "held")],
    openPlaces: [W, join(root, "tmp")],
  });
  assert.equal(result, null);
});

test("L3-U15 step 2: tool_sandbox refuses an open place inside or around a credential place, and an added place inside an open place", async (t) => {
  const root = realpathSync(temporary(t));
  const W = join(root, "w");
  mkdirSync(join(W, "sub"), { recursive: true });
  for (const places of [
    { credentialPlaces: [root], addedPlaces: [], openPlaces: [W] },
    {
      credentialPlaces: [join(W, "absent", "cred")],
      addedPlaces: [],
      openPlaces: [W],
    },
    { credentialPlaces: [], addedPlaces: [join(W, "sub")], openPlaces: [W] },
    { credentialPlaces: [], addedPlaces: [W], openPlaces: [W] },
  ]) {
    const result = await overlapCheck(W, places);
    assert.ok(result !== null);
    assert.equal(result.precondition, SP.ToolSandbox);
    assert.equal(result.reason, OVERLAP_REASON);
  }
});
