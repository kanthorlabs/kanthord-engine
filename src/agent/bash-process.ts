import assert from "node:assert/strict";
import {
  type ChildProcess,
  spawn,
  type StdioOptions,
} from "node:child_process";
import type { Writable } from "node:stream";
import { access } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { killChildTree } from "../kernel/process-group.ts";

const MILLISECONDS_PER_SECOND = 1000;
const TIMER_LIMIT_MS = 2_147_483_647;
const OUTPUT_IDLE_MS = 100;
const NO_TIMEOUT_MS = 0;
const SIGNAL_EXIT_BASE = 128;
const FAILED_EXIT = 1;
const ABORTED = "aborted";
const ARGV_TRANSPORT = "argv";
export const ARGS_DESCRIPTOR = 3;
const ARGUMENT_END = "\0";
const PLAIN_STDIO: StdioOptions = ["ignore", "pipe", "pipe"];
const DESCRIPTOR_STDIO: StdioOptions = ["ignore", "pipe", "pipe", "pipe"];

export interface ShellConfig {
  shell: string;
  args: string[];
  commandTransport?: "argv" | "stdin";
  descriptorArgs?: string[];
}

export interface BashProcess {
  pid: number;
  killed: boolean;
}

type ExecOptions = Parameters<BashOperations["exec"]>[2];

export interface BashGroupOptions {
  killGroupAtEnd: boolean;
}

export function processBashOperations(
  shell: ShellConfig,
  settled: (process: BashProcess) => void,
  group: BashGroupOptions,
): BashOperations {
  assert.ok(shell.shell);
  assert.equal(shell.commandTransport ?? ARGV_TRANSPORT, ARGV_TRANSPORT);
  return {
    exec: (command, cwd, options) =>
      runBash(shell, command, cwd, options, settled, group),
  };
}

export function shellStdio(shell: ShellConfig): StdioOptions {
  return shell.descriptorArgs === undefined ? PLAIN_STDIO : DESCRIPTOR_STDIO;
}

export function sendDescriptorArgs(
  child: ChildProcess,
  shell: ShellConfig,
): void {
  if (shell.descriptorArgs === undefined) return;
  const input = child.stdio[ARGS_DESCRIPTOR] as Writable;
  input.on("error", () => {});
  input.end(shell.descriptorArgs.map((arg) => arg + ARGUMENT_END).join(""));
}

async function runBash(
  shell: ShellConfig,
  command: string,
  cwd: string,
  options: ExecOptions,
  settled: (process: BashProcess) => void,
  group: BashGroupOptions,
): Promise<{ exitCode: number | null }> {
  const { onData, signal, timeout, env } = options;
  const timeoutMs = timeoutMsOf(timeout);
  if (signal?.aborted) throw new Error(ABORTED);
  await assertWorkingDirectory(cwd);
  const child = spawn(shell.shell, [...shell.args, command], {
    cwd,
    detached: true,
    env,
    stdio: shellStdio(shell),
  });
  sendDescriptorArgs(child, shell);
  const killer = childKiller(child);
  const timer = armKillTimer(killer.kill, timeoutMs);
  signal?.addEventListener("abort", killer.kill, { once: true });
  if (signal?.aborted) killer.kill();
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  try {
    const exitCode = await childExit(child);
    assertBashOutcome(killer, { signal, timeout });
    return { exitCode: exitCode ?? signalExit(child) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", killer.kill);
    settleChild(child, killer.wasKilled(), { settled, group });
  }
}

async function assertWorkingDirectory(cwd: string): Promise<void> {
  await access(cwd).catch(() => {
    throw new Error(`Working directory does not exist: ${cwd}`);
  });
}

function killTree(child: ChildProcess): void {
  assert.ok(child.pid !== undefined);
  killChildTree({
    pid: child.pid,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
  });
}

interface ChildKiller {
  kill: () => void;
  wasKilled: () => boolean;
  failure: () => unknown;
}

function childKiller(child: ChildProcess): ChildKiller {
  let killed = false;
  let killFailure: unknown = null;
  return {
    kill: () => {
      if (killed || child.pid === undefined) return;
      killed = true;
      try {
        killTree(child);
      } catch (error) {
        killFailure = error;
      }
    },
    wasKilled: () => killed,
    failure: () => killFailure,
  };
}

function armKillTimer(
  kill: () => void,
  timeoutMs: number | undefined,
): NodeJS.Timeout | undefined {
  return timeoutMs === undefined ? undefined : setTimeout(kill, timeoutMs);
}

interface BashOutcomeInput {
  signal: AbortSignal | undefined;
  timeout: number | undefined;
}

function assertBashOutcome(killer: ChildKiller, input: BashOutcomeInput): void {
  if (killer.failure() !== null) throw killer.failure();
  if (input.signal?.aborted) throw new Error(ABORTED);
  if (killer.wasKilled()) throw new Error(`timeout:${input.timeout}`);
}

interface SettleChildOptions {
  settled: (process: BashProcess) => void;
  group: BashGroupOptions;
}

function settleChild(
  child: ChildProcess,
  killed: boolean,
  options: SettleChildOptions,
): void {
  if (child.pid === undefined) return;
  options.settled({ pid: child.pid, killed });
  if (options.group.killGroupAtEnd && !killed) killTree(child);
}

function timeoutMsOf(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  const timeoutMs = timeout * MILLISECONDS_PER_SECOND;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= NO_TIMEOUT_MS ||
    timeoutMs > TIMER_LIMIT_MS
  )
    throw new Error("Invalid timeout: must be a finite number of seconds");
  return timeoutMs;
}

function signalExit(child: ChildProcess): number {
  const signal = child.signalCode;
  if (signal === null) return FAILED_EXIT;
  return SIGNAL_EXIT_BASE + (osConstants.signals[signal] ?? 0);
}

function childExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let exitCode: number | null = null;
    let idle: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      clearTimeout(idle);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };
    const rearm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => finish(exitCode), OUTPUT_IDLE_MS);
    };
    child.once("error", reject);
    child.once("exit", (code) => {
      exitCode = code;
      rearm();
      child.stdout?.on("data", rearm);
      child.stderr?.on("data", rearm);
    });
    child.once("close", (code: number | null) => finish(code ?? exitCode));
  });
}
