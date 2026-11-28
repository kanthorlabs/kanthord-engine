import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { simpleGit, type SimpleGitOptions } from "simple-git";
import type { Context } from "../../kernel/context.ts";
import {
  GIT_UNSAFE_OPTIONS,
  isolatedGitEnvironment,
} from "../../kernel/git-environment.ts";
import { CodedError } from "../../kernel/errors.ts";
import { ensureDirectory } from "../../kernel/files.ts";
import { GitExitError } from "../../repository/contract.ts";
import { GIT_COMMIT_FAILED } from "./stop-codes.ts";
import { childEnvironment } from "./tool-table.ts";
const EXPIRED = 0;
const CLEAN_STATUS = "";
const NO_CONFLICTS = 0;
const EXIT_SUCCESS = 0;
const EXIT_NO_MATCH = 1;
const NO_EXIT = -1;
const NUL = "\0";
const NO_VALUE = "";
const NO_PATHS = 0;
const PATH_BATCH_BYTES = 262144;
const MODIFIED = "M";
const REGULAR_MODES = new Set(["100644", "100755"]);
const NEWLINE = "\n";
const STATUS_PREFIX_LENGTH = 3;
const UNTRACKED_PREFIX = "?? ";
const EXCLUDE_SPECIAL = /[\\*?[\]!#]/g;
const COMMIT_PATTERN = /^[a-f0-9]{40,64}$/;
const RENAME_LETTER = "R";
const STATUS_LETTER_LENGTH = 1;
const FIRST_RECORD = 0;
const LETTER_START = 0;
const PATH_OFFSET = 1;
const RENAMED_PATH_OFFSET = 2;
const PLAIN_RECORD_WIDTH = 2;
const RENAME_RECORD_WIDTH = 3;
const RAW_RECORD_WIDTH = 2;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
const HUNK_START_GROUP = 1;
const HUNK_COUNT_GROUP = 2;
const FIRST_LINE = 1;
const NO_LINES = 0;
const DECIMAL_RADIX = 10;
const GIT_DIRECTORY = ".git";
const GITLINK_TYPE = "160000";
const GITLINK_MODE = `${GITLINK_TYPE} `;
const GITLINK_COMMIT_FIELD = 1;
const LOCK_SUFFIX = ".lock";
const NO_ENTRIES = 0;
const FORMAT_VERSION = "0";
const FORMAT_VERSION_KEY = "core.repositoryformatversion";
const PARTIAL_CLONE_KEY = "extensions.partialclone";
const PROMISOR_KEY = /^remote\..*\.promisor$/;
const REBUILD_PATHS = ["shallow", "commondir"];
const KEPT_CORE_KEYS = [
  "core.filemode",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
];
const BOOLEAN_VALUES = new Set(["true", "false"]);
const CONFIG_KEY_SEPARATOR = ".";
const CONFIG_ENTRY_SEPARATOR = "\n";
const REMOVED_STATE = [
  "info/attributes",
  "info/grafts",
  "info/sparse-checkout",
  "objects/info/alternates",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "AUTO_MERGE",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
];
const REMOVED_STATE_PREFIXES = ["BISECT_", "MERGE_"];
const KEPT_REF_PREFIXES = ["refs/remotes/origin/", "refs/tags/"];
const BRANCH_PREFIX = "refs/heads/";
const ORIGIN_PREFIX = "refs/remotes/origin/";
const ORIGIN_HEAD = "refs/remotes/origin/HEAD";
export const GitState = { Ready: "ready", Rebuild: "rebuild" } as const;
export type GitState = (typeof GitState)[keyof typeof GitState];
export const MERGE_HEAD = "MERGE_HEAD";
export const ChangeStatus = {
  Added: "added",
  Modified: "modified",
  Deleted: "deleted",
  Renamed: "renamed",
} as const;
export type ChangeStatus = (typeof ChangeStatus)[keyof typeof ChangeStatus];
export interface ChangeEntry {
  path: string;
  status: ChangeStatus;
  previous_path?: string;
}
const PLAIN_STATUSES: Readonly<Record<string, ChangeStatus>> = {
  A: ChangeStatus.Added,
  M: ChangeStatus.Modified,
  T: ChangeStatus.Modified,
  D: ChangeStatus.Deleted,
};
const GIT_OPERATIONS = [
  { state: "rebase-merge", quit: ["rebase", "--quit"] },
  { state: "rebase-apply/applying", quit: ["am", "--quit"] },
  { state: "rebase-apply", quit: ["rebase", "--quit"] },
  { state: "CHERRY_PICK_HEAD", quit: ["cherry-pick", "--quit"] },
  { state: "REVERT_HEAD", quit: ["revert", "--quit"] },
  { state: MERGE_HEAD, quit: ["merge", "--abort"] },
] as const;

interface GitExitResult {
  exitCode: number;
  stdErr: Buffer[];
}

const failNonzeroExit: NonNullable<SimpleGitOptions["errors"]> = (
  error,
  result,
) =>
  result.exitCode === EXIT_SUCCESS
    ? error
    : (error ?? new Error(`git exited with ${result.exitCode}`));

export async function commitWork(
  env: NodeJS.ProcessEnv,
  directory: string,
  message: string,
  context: Context,
  deadlineMs: number,
  pointers: readonly string[] = [],
  verificationWrites: readonly string[] = [],
): Promise<string | null> {
  assert.ok(directory);
  assert.ok(message);
  const end = performance.now() + deadlineMs;
  const remaining = () => {
    const duration = end - performance.now();
    assert.ok(duration > EXPIRED, "Commit deadline reached");
    return duration;
  };
  const rules = { pointers, verificationWrites };
  if (!(await stageChanges(env, directory, context, remaining, rules)))
    return null;
  await runCommit(env, directory, message, context, remaining());
  return headCommit(env, directory, context, remaining());
}

async function runCommit(
  env: NodeJS.ProcessEnv,
  directory: string,
  message: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  try {
    await run(
      env,
      directory,
      ["commit", "--message", message],
      context,
      deadlineMs,
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    throw new CodedError(GIT_COMMIT_FAILED, "Git commit failed.", {
      cause: error,
    });
  }
}

interface IndexEntry {
  mode: string;
  blob: string;
  path: string;
}

interface TurnRules {
  pointers: readonly string[];
  verificationWrites: readonly string[];
}

export interface GitScope {
  env: NodeJS.ProcessEnv;
  directory: string;
  context: Context;
  remaining: () => number;
}

async function stageChanges(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  remaining: () => number,
  rules: TurnRules | null,
): Promise<boolean> {
  await run(env, directory, ["add", "--all"], context, remaining());
  if (rules !== null)
    await trimTurnStaging({ env, directory, context, remaining }, rules);
  const converted = await conversionOnlyPaths(
    env,
    directory,
    context,
    remaining,
  );
  for (const batch of pathBatches(
    converted.map(({ mode, blob, path }) => `${mode},${blob},${path}`),
  ))
    await run(
      env,
      directory,
      ["update-index", ...batch.flatMap((entry) => ["--cacheinfo", entry])],
      context,
      remaining(),
    );
  return !(await indexMatchesHead(env, directory, context, remaining()));
}

async function trimTurnStaging(
  scope: GitScope,
  rules: TurnRules,
): Promise<void> {
  const added = new Set(
    await nulPaths(scope, [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
    ]),
  );
  const ignored = await nulPaths(scope, [
    "ls-files",
    "--cached",
    "--ignored",
    "--exclude-standard",
  ]);
  const dropped = new Set(
    [...ignored, ...rules.verificationWrites].filter((path) => added.has(path)),
  );
  for (const batch of pathBatches([...dropped]))
    await run(
      scope.env,
      scope.directory,
      ["update-index", "--force-remove", "--", ...batch],
      scope.context,
      scope.remaining(),
    );
  await unstageGitlinkMoves(scope, rules.pointers);
}

async function nulPaths(
  scope: GitScope,
  args: readonly string[],
): Promise<string[]> {
  const output = await run(
    scope.env,
    scope.directory,
    [...args, "-z"],
    scope.context,
    scope.remaining(),
  );
  return output.split(NUL).filter((path) => path !== NO_VALUE);
}

async function unstageGitlinkMoves(
  scope: GitScope,
  pointers: readonly string[],
): Promise<void> {
  const fields = (
    await run(
      scope.env,
      scope.directory,
      ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames"],
      scope.context,
      scope.remaining(),
    )
  ).split(NUL);
  for (let index = 0; index + 1 < fields.length; index += RAW_RECORD_WIDTH) {
    const [oldMode, newMode, previous] = fields[index]!.slice(1).split(" ");
    const path = fields[index + 1]!;
    if (oldMode !== GITLINK_TYPE || newMode !== GITLINK_TYPE) continue;
    if (pointers.includes(path)) continue;
    assert.ok(previous);
    await run(
      scope.env,
      scope.directory,
      ["update-index", "--cacheinfo", `${GITLINK_TYPE},${previous},${path}`],
      scope.context,
      scope.remaining(),
    );
    await restoreGitlink(scope, { path, commit: previous }, false);
  }
}

async function conversionOnlyPaths(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  remaining: () => number,
): Promise<IndexEntry[]> {
  const fields = (
    await run(
      env,
      directory,
      ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames"],
      context,
      remaining(),
    )
  ).split(NUL);
  const modified: IndexEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += RAW_RECORD_WIDTH) {
    const [oldMode, newMode, blob, , status] =
      fields[index]!.slice(1).split(" ");
    assert.ok(status !== undefined && blob !== undefined);
    if (
      status === MODIFIED &&
      oldMode === newMode &&
      REGULAR_MODES.has(oldMode!)
    )
      modified.push({ mode: oldMode!, blob, path: fields[index + 1]! });
  }
  const hashes: string[] = [];
  for (const batch of pathBatches(modified.map(({ path }) => path))) {
    const output = await run(
      env,
      directory,
      ["hash-object", "--no-filters", "--", ...batch],
      context,
      remaining(),
    );
    hashes.push(...output.trim().split("\n"));
  }
  assert.equal(hashes.length, modified.length);
  return modified.filter(({ blob }, index) => hashes[index] === blob);
}

function pathBatches(paths: readonly string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + NUL.length;
    if (batch.length > NO_PATHS && bytes + size > PATH_BATCH_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(path);
    bytes += size;
  }
  if (batch.length > NO_PATHS) batches.push(batch);
  return batches;
}

async function indexMatchesHead(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<boolean> {
  const { matched } = await runMatch(
    env,
    directory,
    ["diff", "--cached", "--quiet", "--"],
    context,
    deadlineMs,
  );
  return matched;
}

async function run(
  env: NodeJS.ProcessEnv,
  directory: string,
  args: string[],
  context: Context,
  deadlineMs: number,
  errors: SimpleGitOptions["errors"] = failNonzeroExit,
): Promise<string> {
  assert.ok(directory);
  assert.ok(deadlineMs > EXPIRED);
  context.signal.throwIfAborted();
  const failed: { exit: GitExitResult | null } = { exit: null };
  try {
    return await simpleGit({
      baseDir: directory,
      abort: context.signal,
      timeout: { block: deadlineMs },
      unsafe: GIT_UNSAFE_OPTIONS,
      errors: (error, result) => {
        const answer = errors(error, result);
        if (answer !== undefined && result.exitCode !== EXIT_SUCCESS)
          failed.exit = result;
        return answer;
      },
    })
      .env(gitEnvironment(env))
      .raw(args);
  } catch (error) {
    if (failed.exit === null) throw error;
    throw new GitExitError(
      failed.exit.exitCode,
      Buffer.concat(failed.exit.stdErr).toString("utf8").trim(),
      { message: error instanceof Error ? error.message : String(error) },
    );
  }
}

async function runMatch(
  env: NodeJS.ProcessEnv,
  directory: string,
  args: string[],
  context: Context,
  deadlineMs: number,
): Promise<{ matched: boolean; output: string }> {
  const observed = { exitCode: NO_EXIT };
  const output = await run(
    env,
    directory,
    args,
    context,
    deadlineMs,
    (error, result) => {
      observed.exitCode = result.exitCode;
      if (result.exitCode === EXIT_NO_MATCH) return undefined;
      return failNonzeroExit(error, result);
    },
  );
  assert.ok(
    observed.exitCode === EXIT_SUCCESS || observed.exitCode === EXIT_NO_MATCH,
  );
  return { matched: observed.exitCode === EXIT_SUCCESS, output };
}

function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return isolatedGitEnvironment(childEnvironment(env));
}

export async function discardChanges(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(directory);
  assert.ok(Number.isFinite(deadlineMs));
  const end = performance.now() + deadlineMs;
  await run(env, directory, ["reset", "--hard", "HEAD"], context, deadlineMs);
  await restoreGitlinks({
    env,
    directory,
    context,
    remaining: () => Math.max(1, end - performance.now()),
  });
  await run(
    env,
    directory,
    ["clean", "-ffd"],
    context,
    Math.max(1, end - performance.now()),
  );
}

interface Gitlink {
  path: string;
  commit: string;
}

async function gitlinksOf(scope: GitScope): Promise<Gitlink[]> {
  const records = (
    await run(
      scope.env,
      scope.directory,
      ["ls-files", "--stage", "-z"],
      scope.context,
      scope.remaining(),
    )
  )
    .split(NUL)
    .filter((record) => record.startsWith(GITLINK_MODE));
  return records.map((record) => {
    const [fields, path] = record.split("\t");
    assert.ok(fields !== undefined && path);
    const commit = fields.split(" ")[GITLINK_COMMIT_FIELD];
    assert.ok(commit);
    return { path, commit };
  });
}

export async function gitlinkPaths(scope: GitScope): Promise<string[]> {
  return (await gitlinksOf(scope)).map(({ path }) => path);
}

async function restoreGitlinks(scope: GitScope): Promise<void> {
  for (const gitlink of await gitlinksOf(scope))
    await restoreGitlink(scope, gitlink, true);
}

async function restoreGitlink(
  scope: GitScope,
  { path, commit }: Gitlink,
  force: boolean,
): Promise<void> {
  const submodule = join(scope.directory, path);
  if (!existsSync(join(submodule, GIT_DIRECTORY))) return;
  const current = await headCommit(
    scope.env,
    submodule,
    scope.context,
    scope.remaining(),
  );
  if (current === commit) return;
  await run(
    scope.env,
    submodule,
    ["checkout", "--detach", ...(force ? ["--force"] : []), commit, "--"],
    scope.context,
    scope.remaining(),
  );
}

export async function headCommit(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  const commit = (
    await run(env, directory, ["rev-parse", "HEAD"], context, deadlineMs)
  ).trim();
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  assert.ok(directory);
  return commit;
}

export async function commitOf(
  env: NodeJS.ProcessEnv,
  directory: string,
  revision: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  assert.ok(directory);
  assert.ok(revision && !revision.startsWith("-"));
  const commit = (
    await run(
      env,
      directory,
      ["rev-parse", "--verify", `${revision}^{commit}`],
      context,
      deadlineMs,
    )
  ).trim();
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  return commit;
}

export async function treeOf(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  assert.ok(directory);
  assert.match(commit, COMMIT_PATTERN);
  const tree = (
    await run(
      env,
      directory,
      ["rev-parse", "--verify", `${commit}^{tree}`],
      context,
      deadlineMs,
    )
  ).trim();
  assert.match(tree, COMMIT_PATTERN);
  return tree;
}

export async function symbolicHead(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string | null> {
  const { matched, output } = await runMatch(
    env,
    directory,
    ["symbolic-ref", "--quiet", "HEAD"],
    context,
    deadlineMs,
  );
  return matched ? output.trim() : null;
}

export async function containsCommit(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<boolean> {
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  const { matched } = await runMatch(
    env,
    directory,
    ["merge-base", "--is-ancestor", commit, "HEAD"],
    context,
    deadlineMs,
  );
  return matched;
}

export async function hasCommit(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<boolean> {
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  const { matched } = await runMatch(
    env,
    directory,
    ["rev-parse", "--quiet", "--verify", `${commit}^{commit}`],
    context,
    deadlineMs,
  );
  return matched;
}

export async function hasWorkSince(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<boolean> {
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  const output = await run(
    env,
    directory,
    [
      "rev-list",
      "--first-parent",
      "--ancestry-path",
      "--no-merges",
      "--max-count=1",
      `${commit}..HEAD`,
    ],
    context,
    deadlineMs,
  );
  return output.trim() !== CLEAN_STATUS;
}

export interface MergeCommit {
  commit: string;
  parents: string[];
}

export async function mergeCommitsSince(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<MergeCommit[]> {
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  const output = await run(
    env,
    directory,
    ["rev-list", "--merges", "--parents", `${commit}..HEAD`],
    context,
    deadlineMs,
  );
  return output
    .split(NEWLINE)
    .filter((line) => line.trim() !== CLEAN_STATUS)
    .map((line) => {
      const [merged, ...parents] = line.trim().split(" ");
      return { commit: merged!, parents };
    });
}

export async function softReset(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  await run(env, directory, ["reset", "--soft", commit], context, deadlineMs);
}

export async function forceBranch(
  env: NodeJS.ProcessEnv,
  directory: string,
  branch: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(branch && !branch.startsWith("-"));
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  await run(
    env,
    directory,
    ["checkout", "--force", "-B", branch, commit, "--"],
    context,
    deadlineMs,
  );
}

export async function isCommitted(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
  excluded: readonly string[] = [],
): Promise<boolean> {
  const end = performance.now() + deadlineMs;
  if (!(await indexMatchesHead(env, directory, context, deadlineMs)))
    return false;
  const untracked = await run(
    env,
    directory,
    [
      "ls-files",
      "--others",
      "--exclude-standard",
      ...excluded.map((path) => `--exclude=${excludePattern(path)}`),
      "-z",
    ],
    context,
    end - performance.now(),
  );
  return untracked === CLEAN_STATUS;
}

async function gitPaths(
  env: NodeJS.ProcessEnv,
  directory: string,
  names: readonly string[],
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  const output = await run(
    env,
    directory,
    ["rev-parse", ...names.flatMap((name) => ["--git-path", name])],
    context,
    deadlineMs,
  );
  const paths = output.trim().split("\n");
  assert.equal(paths.length, names.length);
  return paths.map((path) => resolve(directory, path));
}

async function operationPaths(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
) {
  const paths = await gitPaths(
    env,
    directory,
    GIT_OPERATIONS.map(({ state }) => state),
    context,
    deadlineMs,
  );
  return GIT_OPERATIONS.map((operation, index) => ({
    ...operation,
    path: paths[index]!,
  }));
}

export async function operationsInProgress(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  return (await operationPaths(env, directory, context, deadlineMs))
    .filter(({ path }) => existsSync(path))
    .map(({ state }) => state);
}

export async function mergeHeadOf(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string | null> {
  const [path] = await gitPaths(
    env,
    directory,
    [MERGE_HEAD],
    context,
    deadlineMs,
  );
  return existsSync(path!) ? readFileSync(path!, "utf8").trim() : null;
}

export async function quitOperations(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  const end = performance.now() + deadlineMs;
  for (const { path, quit } of await operationPaths(
    env,
    directory,
    context,
    deadlineMs,
  ))
    if (existsSync(path))
      await run(env, directory, [...quit], context, end - performance.now());
}

export async function diffText(
  env: NodeJS.ProcessEnv,
  directory: string,
  from: string,
  to: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  assert.match(from, /^[a-f0-9]{40,64}$/);
  assert.match(to, /^[a-f0-9]{40,64}$/);
  return run(env, directory, ["diff", from, to], context, deadlineMs);
}

export async function unmergedFiles(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  const output = await run(
    env,
    directory,
    ["diff", "--name-only", "--diff-filter=U"],
    context,
    deadlineMs,
  );
  return output.split("\n").filter((line) => line.trim() !== CLEAN_STATUS);
}

export async function addedFiles(
  env: NodeJS.ProcessEnv,
  directory: string,
  base: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.ok(base);
  assert.ok(!base.startsWith("-"));
  const output = await run(
    env,
    directory,
    ["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`, "--"],
    context,
    deadlineMs,
  );
  return output.split("\n").filter((line) => line.trim() !== CLEAN_STATUS);
}

export async function modifiedFiles(
  env: NodeJS.ProcessEnv,
  directory: string,
  base: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.ok(base);
  assert.ok(!base.startsWith("-"));
  const output = await run(
    env,
    directory,
    ["diff", "--name-only", "-z", "--no-renames", `${base}...HEAD`, "--"],
    context,
    deadlineMs,
  );
  return output.split(NUL).filter(Boolean);
}

export async function onFirstParentChain(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<boolean> {
  assert.match(commit, COMMIT_PATTERN);
  const output = await run(
    env,
    directory,
    ["rev-list", "--first-parent", "HEAD"],
    context,
    deadlineMs,
  );
  return output.split(NEWLINE).includes(commit);
}

export async function roundPatch(
  env: NodeJS.ProcessEnv,
  directory: string,
  base: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  assert.match(base, COMMIT_PATTERN);
  return run(
    env,
    directory,
    [
      "log",
      "--first-parent",
      "--diff-merges=remerge",
      "--patch",
      "--no-color",
      "--format=fuller",
      `${base}..HEAD`,
      "--",
    ],
    context,
    deadlineMs,
  );
}

export async function changePatch(
  env: NodeJS.ProcessEnv,
  directory: string,
  base: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  assert.ok(base);
  assert.ok(!base.startsWith("-"));
  return run(
    env,
    directory,
    ["diff", "--no-color", `${base}...HEAD`, "--"],
    context,
    deadlineMs,
  );
}

export async function roundFiles(
  env: NodeJS.ProcessEnv,
  directory: string,
  base: string,
  added: boolean,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.match(base, COMMIT_PATTERN);
  const output = await run(
    env,
    directory,
    [
      "log",
      "--first-parent",
      "--diff-merges=remerge",
      "--name-only",
      "-z",
      "--no-renames",
      ...(added ? ["--diff-filter=A"] : []),
      "--format=",
      `${base}..HEAD`,
      "--",
    ],
    context,
    deadlineMs,
  );
  return [...new Set(output.split(NUL).filter(Boolean))].toSorted();
}

export async function changedFiles(
  env: NodeJS.ProcessEnv,
  directory: string,
  from: string,
  to: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.ok(from && !from.startsWith("-"));
  assert.ok(to && !to.startsWith("-"));
  const output = await run(
    env,
    directory,
    ["diff", "--name-only", "-z", "--no-renames", from, to, "--"],
    context,
    deadlineMs,
  );
  return output.split(NUL).filter(Boolean);
}

export async function changedEntries(
  env: NodeJS.ProcessEnv,
  directory: string,
  from: string,
  to: string,
  context: Context,
  deadlineMs: number,
): Promise<ChangeEntry[]> {
  assert.ok(from && !from.startsWith("-"));
  assert.ok(to && !to.startsWith("-"));
  const fields = (
    await run(
      env,
      directory,
      ["diff", "--name-status", "-z", "--find-renames", from, to, "--"],
      context,
      deadlineMs,
    )
  )
    .split(NUL)
    .filter(Boolean);
  const entries: ChangeEntry[] = [];
  let index = FIRST_RECORD;
  while (index < fields.length) {
    const letter = fields[index]!.slice(LETTER_START, STATUS_LETTER_LENGTH);
    const path = fields[index + PATH_OFFSET];
    assert.ok(path !== undefined, "A change record holds a path.");
    if (letter === RENAME_LETTER) {
      const renamed = fields[index + RENAMED_PATH_OFFSET];
      assert.ok(renamed !== undefined, "A rename record holds a new path.");
      entries.push({
        path: renamed,
        status: ChangeStatus.Renamed,
        previous_path: path,
      });
      index += RENAME_RECORD_WIDTH;
      continue;
    }
    const status = PLAIN_STATUSES[letter];
    if (status === undefined)
      throw new Error(`Unsupported git change status ${letter}`);
    entries.push({ path, status });
    index += PLAIN_RECORD_WIDTH;
  }
  return entries;
}

export interface LineRange {
  start: number;
  end: number;
}

export interface LineRangeRequest {
  env: NodeJS.ProcessEnv;
  directory: string;
  from: string;
  to: string;
  path: string;
  context: Context;
  deadlineMs: number;
}

export async function changedLineRanges({
  env,
  directory,
  from,
  to,
  path,
  context,
  deadlineMs,
}: LineRangeRequest): Promise<LineRange[]> {
  assert.ok(from && !from.startsWith("-"));
  assert.ok(to && !to.startsWith("-"));
  const output = await run(
    env,
    directory,
    ["diff", "--unified=0", from, to, "--", path],
    context,
    deadlineMs,
  );
  return [...output.matchAll(HUNK_HEADER)].map((match) => {
    const first = Number.parseInt(match[HUNK_START_GROUP]!, DECIMAL_RADIX);
    const count =
      match[HUNK_COUNT_GROUP] === undefined
        ? FIRST_LINE
        : Number.parseInt(match[HUNK_COUNT_GROUP], DECIMAL_RADIX);
    if (count === NO_LINES) {
      const line = Math.max(first, FIRST_LINE);
      return { start: line, end: line };
    }
    return { start: first, end: first + count - FIRST_LINE };
  });
}

export async function mergeBase(
  env: NodeJS.ProcessEnv,
  directory: string,
  left: string,
  right: string,
  context: Context,
  deadlineMs: number,
): Promise<string> {
  assert.ok(left && !left.startsWith("-"));
  assert.ok(right && !right.startsWith("-"));
  const commit = (
    await run(env, directory, ["merge-base", left, right], context, deadlineMs)
  ).trim();
  assert.match(commit, COMMIT_PATTERN);
  return commit;
}

export async function isAncestor(
  env: NodeJS.ProcessEnv,
  directory: string,
  ancestor: string,
  context: Context,
  deadlineMs: number,
): Promise<boolean> {
  const end = performance.now() + deadlineMs;
  const target = await run(
    env,
    directory,
    ["rev-parse", ancestor],
    context,
    end - performance.now(),
  );
  const base = await run(
    env,
    directory,
    ["merge-base", "HEAD", ancestor],
    context,
    end - performance.now(),
  );
  return base.trim() === target.trim();
}

export async function mergeRef(
  env: NodeJS.ProcessEnv,
  directory: string,
  ref: string,
  message: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.ok(message);
  const end = performance.now() + deadlineMs;
  let failure: unknown = null;
  await run(
    env,
    directory,
    ["merge", "--no-edit", "--no-ff", "--message", message, ref],
    context,
    end - performance.now(),
  ).catch((error: unknown) => {
    failure = error;
  });
  const conflicts = await unmergedFiles(
    env,
    directory,
    context,
    end - performance.now(),
  );
  if (conflicts.length === NO_CONFLICTS && failure !== null) throw failure;
  return conflicts;
}

export async function concludeMerge(
  env: NodeJS.ProcessEnv,
  directory: string,
  message: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(message);
  const end = performance.now() + deadlineMs;
  const remaining = () => end - performance.now();
  await stageChanges(env, directory, context, remaining, null);
  await runCommit(env, directory, message, context, remaining());
}

export async function amendTrailer(
  env: NodeJS.ProcessEnv,
  directory: string,
  trailer: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(trailer && !trailer.startsWith("-"));
  await run(
    env,
    directory,
    ["commit", "--amend", "--no-edit", "--trailer", trailer],
    context,
    deadlineMs,
  );
}

export async function trailerValues(
  env: NodeJS.ProcessEnv,
  directory: string,
  key: string,
  base: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.ok(key && !key.startsWith("-"));
  assert.ok(base && !base.startsWith("-"));
  const output = await run(
    env,
    directory,
    ["log", `--format=%(trailers:key=${key},valueonly)`, `${base}..HEAD`, "--"],
    context,
    deadlineMs,
  );
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== NO_VALUE);
}

export async function abortMerge(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  await run(env, directory, ["merge", "--abort"], context, deadlineMs);
}

export async function cloneLocal(
  env: NodeJS.ProcessEnv,
  source: string,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(source && !source.startsWith("-"));
  assert.ok(directory && !directory.startsWith("-"));
  await run(
    env,
    dirname(directory),
    ["clone", "--local", "--no-checkout", "--", source, directory],
    context,
    deadlineMs,
  );
}

export async function clonePacked(
  call: GitCall,
  source: string,
): Promise<void> {
  assert.ok(source && !source.startsWith("-"));
  assert.ok(call.directory && !call.directory.startsWith("-"));
  await run(
    call.env,
    dirname(call.directory),
    ["clone", "--no-local", "--no-checkout", "--", source, call.directory],
    call.context,
    call.deadlineMs,
  );
}

export async function matchRemote(
  env: NodeJS.ProcessEnv,
  directory: string,
  source: string,
  address: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(source && !source.startsWith("-"));
  assert.ok(address && !address.startsWith("-"));
  const end = performance.now() + deadlineMs;
  await run(
    env,
    directory,
    [
      "fetch",
      "--prune",
      "--no-tags",
      "--",
      source,
      "+refs/remotes/origin/*:refs/remotes/origin/*",
    ],
    context,
    deadlineMs,
  );
  await run(
    env,
    directory,
    ["remote", "set-url", "origin", "--", address],
    context,
    end - performance.now(),
  );
}

export async function checkoutDetached(
  env: NodeJS.ProcessEnv,
  directory: string,
  commit: string,
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.match(commit, /^[a-f0-9]{40,64}$/);
  await run(
    env,
    directory,
    ["checkout", "--detach", commit, "--"],
    context,
    deadlineMs,
  );
}

export async function conflictMarkerFiles(
  env: NodeJS.ProcessEnv,
  directory: string,
  files: readonly string[],
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  assert.ok(files.length > NO_CONFLICTS);
  const { output } = await runMatch(
    env,
    directory,
    ["grep", "--no-index", "-l", "-E", "^(<{7}|>{7})( |$)", "--", ...files],
    context,
    deadlineMs,
  );
  return output.split("\n").filter((line) => line.trim() !== CLEAN_STATUS);
}

export async function fileAtRevision(
  env: NodeJS.ProcessEnv,
  directory: string,
  revision: string,
  path: string,
  context: Context,
  deadlineMs: number,
): Promise<string | null> {
  assert.ok(revision && !revision.startsWith("-"));
  assert.ok(path && !path.startsWith("-"));
  const end = performance.now() + deadlineMs;
  const [entry] = (
    await run(
      env,
      directory,
      ["ls-tree", "-z", revision, "--", path],
      context,
      deadlineMs,
    )
  )
    .split(NUL)
    .filter(Boolean);
  if (entry === undefined) return null;
  const [mode, , object] = entry.split(/[ \t]/);
  if (!REGULAR_MODES.has(mode!) || object === undefined) return null;
  return await run(
    env,
    directory,
    ["cat-file", "blob", object],
    context,
    end - performance.now(),
  );
}

export async function excludeUntracked(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  const end = performance.now() + deadlineMs;
  const paths = (
    await run(
      env,
      directory,
      ["ls-files", "-z", "--others", "--exclude-standard", "--directory"],
      context,
      deadlineMs,
    )
  )
    .split(NUL)
    .filter(Boolean);
  if (!paths.length) return paths;
  const excludeFile = resolve(
    directory,
    (
      await run(
        env,
        directory,
        ["rev-parse", "--git-path", "info/exclude"],
        context,
        end - performance.now(),
      )
    ).trim(),
  );
  ensureDirectory(dirname(excludeFile));
  appendFileSync(
    excludeFile,
    NEWLINE +
      paths
        .map((path) => `/${path.replace(EXCLUDE_SPECIAL, "\\$&")}\n`)
        .join(""),
  );
  return paths;
}

export interface GitCall {
  env: NodeJS.ProcessEnv;
  directory: string;
  context: Context;
  deadlineMs: number;
}

export async function ignoredPaths(call: GitCall): Promise<string[]> {
  return (
    await run(
      call.env,
      call.directory,
      [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
      ],
      call.context,
      call.deadlineMs,
    )
  )
    .split(NUL)
    .filter(Boolean);
}

export async function trackedRoots(
  call: GitCall,
  roots: readonly string[],
): Promise<string[]> {
  const end = performance.now() + call.deadlineMs;
  const tracked: string[] = [];
  for (const root of roots)
    if (
      await run(
        call.env,
        call.directory,
        ["--literal-pathspecs", "ls-files", "-z", "--", root],
        call.context,
        Math.max(1, end - performance.now()),
      )
    )
      tracked.push(root);
  return tracked;
}

function excludePattern(root: string): string {
  return `/${root.replace(EXCLUDE_SPECIAL, "\\$&")}`;
}

export function cleanExcludes(roots: readonly string[]): string[] {
  return roots.flatMap((root) => ["-e", excludePattern(root)]);
}

export async function restoreTracked(
  env: NodeJS.ProcessEnv,
  directory: string,
  paths: readonly string[],
  context: Context,
  deadlineMs: number,
): Promise<void> {
  assert.ok(paths.length);
  await run(
    env,
    directory,
    ["--literal-pathspecs", "checkout", "HEAD", "--", ...paths],
    context,
    deadlineMs,
  );
}

export async function trackedChanges(
  env: NodeJS.ProcessEnv,
  directory: string,
  context: Context,
  deadlineMs: number,
): Promise<string[]> {
  return (
    await run(
      env,
      directory,
      ["status", "--porcelain=v1", "-z", "--untracked-files=no"],
      context,
      deadlineMs,
    )
  )
    .split(NUL)
    .filter((entry) => entry.length > STATUS_PREFIX_LENGTH)
    .map((entry) => entry.slice(STATUS_PREFIX_LENGTH));
}

export async function untrackedPaths(call: GitCall): Promise<string[]> {
  return (
    await run(
      call.env,
      call.directory,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      call.context,
      call.deadlineMs,
    )
  )
    .split(NUL)
    .filter((entry) => entry.startsWith(UNTRACKED_PREFIX))
    .map((entry) => entry.slice(STATUS_PREFIX_LENGTH).replace(/\/$/, ""));
}

export async function indexedPaths(
  call: GitCall,
  paths: readonly string[],
): Promise<string[]> {
  const indexed: string[] = [];
  for (const batch of pathBatches(paths))
    indexed.push(
      ...(
        await run(
          call.env,
          call.directory,
          ["--literal-pathspecs", "ls-files", "--cached", "-z", "--", ...batch],
          call.context,
          call.deadlineMs,
        )
      )
        .split(NUL)
        .filter(Boolean),
    );
  return indexed;
}

function remover(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function entriesOf(directory: string): string[] {
  return isDirectory(directory) ? readdirSync(directory) : [];
}

async function configEntries(
  call: GitCall,
  config: string,
): Promise<[string, string][]> {
  return (
    await run(
      call.env,
      call.directory,
      ["config", "--file", config, "--null", "--list"],
      call.context,
      call.deadlineMs,
    )
  )
    .split(NUL)
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf(CONFIG_ENTRY_SEPARATOR);
      return separator < NO_ENTRIES
        ? [entry, NO_VALUE]
        : [entry.slice(0, separator), entry.slice(separator + 1)];
    });
}

function needsRebuild(entries: readonly [string, string][]): boolean {
  const version =
    entries.findLast(([key]) => key === FORMAT_VERSION_KEY)?.[1] ??
    FORMAT_VERSION;
  return (
    version !== FORMAT_VERSION ||
    entries.some(([key]) => key === PARTIAL_CLONE_KEY || PROMISOR_KEY.test(key))
  );
}

function configTemplate(entries: readonly [string, string][]): string {
  const core = KEPT_CORE_KEYS.flatMap((key) => {
    const value = entries.findLast(([name]) => name === key)?.[1];
    return value !== undefined && BOOLEAN_VALUES.has(value)
      ? [`\t${key.split(CONFIG_KEY_SEPARATOR)[1]} = ${value}\n`]
      : [];
  });
  return [
    "[core]\n",
    `\trepositoryformatversion = ${FORMAT_VERSION}\n`,
    "\tbare = false\n",
    ...core,
    '[remote "origin"]\n',
    "\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
    "[gc]\n",
    "\tautoDetach = false\n",
    "[maintenance]\n",
    "\tautoDetach = false\n",
  ].join("");
}

function removeLocks(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) removeLocks(path);
    else if (entry.name.endsWith(LOCK_SUFFIX)) rmSync(path, { force: true });
  }
}

function holdsSymbolicLink(directory: string): boolean {
  return readdirSync(directory, { withFileTypes: true }).some(
    (entry) =>
      entry.isSymbolicLink() ||
      (entry.isDirectory() && holdsSymbolicLink(join(directory, entry.name))),
  );
}

function rebuildBeforeConfig(git: string): boolean {
  return (
    !isDirectory(git) ||
    !existsSync(join(git, "config")) ||
    holdsSymbolicLink(git) ||
    REBUILD_PATHS.some((path) => existsSync(join(git, path))) ||
    entriesOf(join(git, "worktrees")).length > NO_ENTRIES
  );
}

function removeAgentState(git: string): void {
  for (const name of entriesOf(join(git, "hooks")))
    remover(join(git, "hooks", name));
  for (const path of REMOVED_STATE) remover(join(git, path));
  for (const name of readdirSync(git))
    if (REMOVED_STATE_PREFIXES.some((prefix) => name.startsWith(prefix)))
      remover(join(git, name));
}

async function removeForeignRefs(
  git: (args: string[]) => Promise<string>,
  keepRefs: readonly string[],
): Promise<void> {
  const refs = (await git(["for-each-ref", "--format=%(refname)"]))
    .split(NEWLINE)
    .filter(Boolean);
  for (const ref of refs)
    if (
      !keepRefs.includes(ref) &&
      !KEPT_REF_PREFIXES.some((prefix) => ref.startsWith(prefix))
    )
      await git(["update-ref", "--no-deref", "-d", ref]);
}

export async function writeConfigTemplate(
  call: GitCall,
  address: string,
): Promise<GitState> {
  assert.ok(address && !address.startsWith("-"));
  const end = performance.now() + call.deadlineMs;
  const remaining = () => Math.max(1, end - performance.now());
  const config = join(call.directory, GIT_DIRECTORY, "config");
  const entries = await configEntries(
    { ...call, deadlineMs: remaining() },
    config,
  );
  if (needsRebuild(entries)) return GitState.Rebuild;
  writeFileSync(config, configTemplate(entries));
  await run(
    call.env,
    call.directory,
    ["config", "--file", config, "remote.origin.url", address],
    call.context,
    remaining(),
  );
  return GitState.Ready;
}

export async function normaliseGitState(
  call: GitCall,
  address: string,
  keepRefs: readonly string[],
): Promise<GitState> {
  assert.ok(address && !address.startsWith("-"));
  const end = performance.now() + call.deadlineMs;
  const remaining = () => Math.max(1, end - performance.now());
  const git = (args: string[]) =>
    run(call.env, call.directory, args, call.context, remaining());
  const gitDirectory = join(call.directory, GIT_DIRECTORY);
  if (rebuildBeforeConfig(gitDirectory)) return GitState.Rebuild;
  removeLocks(gitDirectory);
  if (
    (await writeConfigTemplate(
      { ...call, deadlineMs: remaining() },
      address,
    )) === GitState.Rebuild
  )
    return GitState.Rebuild;
  removeAgentState(gitDirectory);
  const { matched, output } = await runMatch(
    call.env,
    call.directory,
    ["rev-parse", "--quiet", "--verify", "HEAD^{commit}"],
    call.context,
    remaining(),
  );
  if (!matched) return GitState.Rebuild;
  const head = output.trim();
  assert.match(head, COMMIT_PATTERN);
  await git(["update-ref", "--no-deref", "HEAD", head]);
  await removeForeignRefs(git, keepRefs);
  rmSync(join(gitDirectory, "index"), { force: true });
  await git(["reset", "--mixed", "-q", "HEAD"]);
  return GitState.Ready;
}

export async function scrubTree(
  call: GitCall,
  commit: string,
  roots: readonly string[],
): Promise<void> {
  assert.match(commit, COMMIT_PATTERN);
  const end = performance.now() + call.deadlineMs;
  const git = (args: string[]) =>
    run(
      call.env,
      call.directory,
      args,
      call.context,
      Math.max(1, end - performance.now()),
    );
  const exclude = join(call.directory, GIT_DIRECTORY, "info", "exclude");
  ensureDirectory(dirname(exclude));
  rmSync(exclude, { force: true });
  writeFileSync(
    exclude,
    roots.map((root) => `${excludePattern(root)}${NEWLINE}`).join(""),
  );
  await git(["checkout", "--force", "--detach", commit, "--"]);
  await git(["reset", "--hard", commit]);
  await git(["clean", "-ffdx", ...cleanExcludes(roots)]);
}

export async function originAddress(call: GitCall): Promise<string | null> {
  const { matched, output } = await runMatch(
    call.env,
    call.directory,
    [
      "config",
      "--file",
      join(call.directory, GIT_DIRECTORY, "config"),
      "--get",
      "remote.origin.url",
    ],
    call.context,
    call.deadlineMs,
  );
  return matched ? output.trim() : null;
}

export async function fetchLocal(call: GitCall, source: string): Promise<void> {
  assert.ok(source && !source.startsWith("-"));
  await run(
    call.env,
    call.directory,
    [
      "fetch",
      "--prune",
      "--no-tags",
      "--",
      source,
      "+refs/heads/*:refs/kanthord/heads/*",
      "+refs/remotes/origin/*:refs/kanthord/remotes/*",
      "+refs/tags/*:refs/tags/*",
    ],
    call.context,
    call.deadlineMs,
  );
}

export async function matchCheckoutRefs(
  call: GitCall,
  source: string,
  address: string,
): Promise<void> {
  assert.ok(source && !source.startsWith("-"));
  assert.ok(address && !address.startsWith("-"));
  const end = performance.now() + call.deadlineMs;
  const remaining = () => Math.max(1, end - performance.now());
  const git = (args: string[]) =>
    run(call.env, call.directory, args, call.context, remaining());
  await git([
    "fetch",
    "--prune",
    "--no-tags",
    "--",
    source,
    `+${BRANCH_PREFIX}*:${ORIGIN_PREFIX}*`,
  ]);
  const branch = await symbolicRefOf(
    { ...call, directory: source, deadlineMs: remaining() },
    "HEAD",
  );
  await setOriginHead(
    { ...call, deadlineMs: remaining() },
    branch.startsWith(BRANCH_PREFIX)
      ? `${ORIGIN_PREFIX}${branch.slice(BRANCH_PREFIX.length)}`
      : null,
  );
  await removeBranches({ ...call, deadlineMs: remaining() });
  await git(["remote", "set-url", "origin", "--", address]);
}

export async function matchOriginHead(
  call: GitCall,
  source: string,
): Promise<void> {
  assert.ok(source && !source.startsWith("-"));
  const end = performance.now() + call.deadlineMs;
  const remaining = () => Math.max(1, end - performance.now());
  const target = await symbolicRefOf(
    { ...call, directory: source, deadlineMs: remaining() },
    ORIGIN_HEAD,
  );
  await setOriginHead(
    { ...call, deadlineMs: remaining() },
    target.startsWith(ORIGIN_PREFIX) ? target : null,
  );
}

async function symbolicRefOf(call: GitCall, ref: string): Promise<string> {
  const { matched, output } = await runMatch(
    call.env,
    call.directory,
    ["symbolic-ref", "--quiet", ref],
    call.context,
    call.deadlineMs,
  );
  return matched ? output.trim() : NO_VALUE;
}

async function setOriginHead(
  call: GitCall,
  target: string | null,
): Promise<void> {
  const end = performance.now() + call.deadlineMs;
  const remaining = () => Math.max(1, end - performance.now());
  const exists =
    target !== null &&
    (await refCommit({ ...call, deadlineMs: remaining() }, target)) !== null;
  await run(
    call.env,
    call.directory,
    exists
      ? ["symbolic-ref", ORIGIN_HEAD, target]
      : ["update-ref", "--no-deref", "-d", ORIGIN_HEAD],
    call.context,
    remaining(),
  );
}

export async function removeBranches(call: GitCall): Promise<void> {
  const end = performance.now() + call.deadlineMs;
  const git = (args: string[]) =>
    run(
      call.env,
      call.directory,
      args,
      call.context,
      Math.max(1, end - performance.now()),
    );
  const branches = (
    await git(["for-each-ref", "--format=%(refname:lstrip=2)", BRANCH_PREFIX])
  )
    .split(NEWLINE)
    .filter(Boolean);
  if (branches.length) await git(["branch", "-D", "--", ...branches]);
}

export async function removeRef(call: GitCall, ref: string): Promise<void> {
  assert.ok(ref.startsWith("refs/"));
  await run(
    call.env,
    call.directory,
    ["update-ref", "--no-deref", "-d", ref],
    call.context,
    call.deadlineMs,
  );
}

export async function attachBranchAtHead(
  call: GitCall,
  branch: string,
): Promise<void> {
  const end = performance.now() + call.deadlineMs;
  const remaining = () => Math.max(1, end - performance.now());
  const ref = `refs/heads/${branch}`;
  const commitOf = async (name: string) => {
    const { matched, output } = await runMatch(
      call.env,
      call.directory,
      ["rev-parse", "--quiet", "--verify", `${name}^{commit}`],
      call.context,
      remaining(),
    );
    return matched ? output.trim() : null;
  };
  const tip = await commitOf(ref);
  if (tip === null || tip !== (await commitOf("HEAD"))) return;
  await run(
    call.env,
    call.directory,
    ["symbolic-ref", "HEAD", ref],
    call.context,
    remaining(),
  );
}

export async function refCommit(
  call: GitCall,
  ref: string,
): Promise<string | null> {
  assert.ok(ref.startsWith("refs/"));
  const { matched, output } = await runMatch(
    call.env,
    call.directory,
    ["rev-parse", "--quiet", "--verify", `${ref}^{commit}`],
    call.context,
    call.deadlineMs,
  );
  return matched ? output.trim() : null;
}
