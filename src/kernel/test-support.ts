import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import pino from "pino";
import {
  PI_TOOLS_MANIFEST,
  piToolAsset,
  piToolCurrent,
  shippedAsset,
} from "./assets.ts";
import { CancellationContext } from "./context.ts";
import { diagnostic, diagnosticRows } from "./errors.ts";
import { KILL_GRACE_MS } from "./kill-grace.ts";
import { redaction } from "./log.ts";
import { stopAfter } from "./stop-test-support.ts";

export { stopAfter };

export const SUITE_CONCURRENCY = 4;

interface PiToolsDigests {
  tools: Record<string, { targets: Record<string, { binary_sha256: string }> }>;
}

export function requirePiTools(
  options: { directory?: URL; manifest?: PiToolsDigests } = {},
): void {
  const manifest =
    options.manifest ??
    (JSON.parse(shippedAsset(PI_TOOLS_MANIFEST)) as PiToolsDigests);
  const target = `${process.platform}-${process.arch}`;
  const refused = Object.entries(manifest.tools)
    .filter(([tool, definition]) => {
      const entry = definition.targets[target];
      const binary = piToolAsset(
        target,
        `bin/${tool}`,
        undefined,
        options.directory,
      );
      return !entry || !binary || !piToolCurrent(binary, entry.binary_sha256);
    })
    .map(([tool]) => tool);
  if (refused.length)
    assert.fail(
      `pi tools are absent or stale: ${refused.join(", ")}. Run pnpm run pi-tools:fetch before this test.`,
    );
}

export function diagnosticText(error: unknown): string {
  return `${diagnostic(error)}\n${diagnosticRows(error)}`;
}

export function redactingLogger(lines: string[]): pino.Logger {
  return pino({ redact: redaction }, { write: (line) => lines.push(line) });
}

export async function childRun(
  file: string,
  args: string[],
  options: { signal: AbortSignal; input?: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(file, args, { signal: options.signal });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  child.stdin.end(options.input);
  const [status] = (await once(child, "close")) as [number | null];
  return { status, stdout, stderr };
}

export function testContext(t: TestContext): CancellationContext {
  const context = new CancellationContext();
  const cancel = () => context.cancel(t.signal.reason);
  t.signal.addEventListener("abort", cancel, { once: true });
  stopAfter(t, () => {
    t.signal.removeEventListener("abort", cancel);
    context.cancel();
  });
  return context;
}

const WINDOWS: NodeJS.Platform = "win32";
const POSIX_TEMPORARY_ROOT = "/tmp";

export function temporaryDirectory(): string {
  process.umask(0o077);
  const root = process.platform === WINDOWS ? tmpdir() : POSIX_TEMPORARY_ROOT;
  const parent = join(root, "opencode");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(parent, "kanthord-"));
}

export function temporary(t: TestContext): string {
  const path = temporaryDirectory();
  t.after(() =>
    stopAfter(t, () => rmSync(path, { recursive: true, force: true })),
  );
  return path;
}

export function fixtureTemplate<T>(
  build: (root: string) => Promise<T>,
): (t: TestContext) => Promise<{ root: string; built: T }> {
  let template: Promise<{ root: string; built: T }> | undefined;
  return async (t) => {
    template ??= (async () => {
      const root = temporaryDirectory();
      process.on("exit", () => rmSync(root, { recursive: true, force: true }));
      return { root, built: await build(root) };
    })();
    const { root, built } = await template;
    const copy = temporary(t);
    cpSync(root, copy, { recursive: true });
    return { root: copy, built };
  };
}

export function hostEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env };
}

export const UNSET_GIT_ENVIRONMENT = {
  GIT_AUTHOR_NAME: undefined,
  GIT_AUTHOR_EMAIL: undefined,
  GIT_COMMITTER_NAME: undefined,
  GIT_COMMITTER_EMAIL: undefined,
  GIT_CONFIG_GLOBAL: undefined,
  GIT_CONFIG_NOSYSTEM: undefined,
  GIT_CONFIG_COUNT: undefined,
  GIT_ATTR_NOSYSTEM: undefined,
} as const;

export function overrideEnvironment(
  t: TestContext,
  values: Record<string, string | undefined>,
): void {
  const previous = Object.fromEntries(
    Object.keys(values).map((name) => [name, process.env[name]]),
  );
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(entries))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
  apply(values);
  stopAfter(t, () => apply(previous));
}

const PROCESS_ABSENT = "ESRCH";

export function killIfPresent(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === PROCESS_ABSENT
    ))
      throw error;
  }
}

const STUBBORN_STEPS = 150;
const EXECUTABLE_MODE = 0o755;
const PROCESS_PROBE = 0;
const TIMER_SLACK_MS = 50;
const READY_POLL_MS = 10;

export interface StubbornProcess {
  ready: string;
  interrupted: string;
  finished: string;
}

export function writeStubbornProcess(
  t: TestContext,
  path: string,
): StubbornProcess {
  const markers = {
    ready: `${path}.ready`,
    interrupted: `${path}.interrupted`,
    finished: `${path}.finished`,
  };
  writeFileSync(
    path,
    `#!/bin/sh\n[ -n "$STUBBORN_WARM" ] && exit 0\ntrap 'touch "${markers.interrupted}"' INT TERM\necho $$ > "${markers.ready}.next"\nmv "${markers.ready}.next" "${markers.ready}"\ni=0\nwhile [ $i -lt ${STUBBORN_STEPS} ]; do sleep 0.1 </dev/null >/dev/null 2>&1; i=$((i + 1)); done\ntouch "${markers.finished}"\n`,
    { mode: EXECUTABLE_MODE },
  );
  execFileSync(path, { env: { ...process.env, STUBBORN_WARM: "1" } });
  stopAfter(t, () => {
    if (existsSync(markers.ready)) killIfPresent(stubbornPid(markers));
  });
  return markers;
}

function stubbornPid(stubborn: StubbornProcess): number {
  return Number(readFileSync(stubborn.ready, "utf8"));
}

export async function untilExistsOrSettled(
  path: string,
  work: Promise<unknown>,
): Promise<void> {
  let settled = false;
  void work.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  while (!settled && !existsSync(path)) await delay(READY_POLL_MS);
}

export function assertKilledAfterGrace(
  stubborn: StubbornProcess,
  stoppedMs: number,
): void {
  assert.ok(existsSync(stubborn.interrupted));
  assert.equal(existsSync(stubborn.finished), false);
  assert.ok(stoppedMs >= KILL_GRACE_MS - TIMER_SLACK_MS);
  assert.throws(() => process.kill(stubbornPid(stubborn), PROCESS_PROBE), {
    code: PROCESS_ABSENT,
  });
}
