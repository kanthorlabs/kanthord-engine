import { addAbortListener } from "node:events";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { Context } from "../../kernel/context.ts";
import {
  killChildTree,
  killProcessTree,
  liveGroups,
  type ProcessSystem,
  SYSTEM_PROCESSES,
} from "../../kernel/process-group.ts";
import { redactReason, redactText } from "../../kernel/probe.ts";
import { EndReason, ExecutionStop } from "./execution-run.ts";
import { fittedDetail } from "./stop-detail.ts";
import { EnvironmentFailure } from "../../scheduler/contract.ts";
import { childEnvironment } from "./tool-table.ts";
import { bashSandbox, type SandboxScope } from "../../agent/bash-sandbox.ts";
import { COMMAND_LIMIT_MS } from "./budget.ts";
import { VERIFICATION_INFRASTRUCTURE_FAILED } from "./stop-codes.ts";
import type { WorkspaceCheckout } from "./workspace.ts";
import type { MemoEntry, MemoScope } from "./verification-memo.ts";

export type TestedInput =
  | { kind: "repository"; binding_id: string; commit: string }
  | { kind: "produced"; sha256: string }
  | { kind: "object"; location: string; version?: string; sha256?: string }
  | { kind: "repository"; binding_id: string; commit: string }[];
const SINGLE_CHECKOUT = 1;

export function testedInputOf(
  checkouts: readonly WorkspaceCheckout[],
): TestedInput {
  assert.ok(checkouts.length >= SINGLE_CHECKOUT);
  const addresses = checkouts.map((checkout) => ({
    kind: "repository" as const,
    binding_id: checkout.binding_id,
    commit: checkout.head,
  }));
  return addresses.length === SINGLE_CHECKOUT ? addresses[0]! : addresses;
}
export interface Verification {
  tested_input: TestedInput;
  results: {
    command: string;
    exit_code: number | null;
    signal: string | null;
    timed_out: boolean;
  }[];
}
export const VerificationClass = {
  BaseFailure: "base_failure",
  BudgetEnd: "budget_end",
  CodeFailure: "code_failure",
  Environment: "environment",
  Infrastructure: "infrastructure",
  Pass: "pass",
  Timeout: "timeout",
} as const;
export type VerificationClass =
  (typeof VerificationClass)[keyof typeof VerificationClass];
export { VERIFICATION_INFRASTRUCTURE_FAILED } from "./stop-codes.ts";
export interface VerificationRun {
  verification: Verification;
  directory: string;
  outputs: string[];
  flaky: boolean[];
  flaky_failures: FlakyFailure[];
  outcome: VerificationClass;
}
export interface FlakyFailure {
  index: number;
  command: string;
  result: Verification["results"][number];
  output: string;
}
const SUCCESS = 0;
const COMMAND_ABSENT_EXIT = 127;
const SIGNAL_EXIT_FIRST = 129;
const SIGNAL_EXIT_LAST = 192;
const OUTPUT_TAIL_BYTES = 4096;
const OUTPUT_GRACE_MS = 1000;
const NO_GROUPS = 0;
const DIGIT_RUN = /\d+/g;
const DIGITS_PLACEHOLDER = "0";
const LINE_BREAK = /\r?\n/;
export const CommandEnd = {
  Exit: "exit",
  CommandLimit: "command_limit",
  WallDeadline: "wall_deadline",
  Cancelled: "cancelled",
  SpawnError: "spawn_error",
} as const;
export type CommandEnd = (typeof CommandEnd)[keyof typeof CommandEnd];
export interface CommandRun {
  result: Verification["results"][number];
  output: string;
  end: CommandEnd;
}
export interface CommandAttempt {
  command: string;
  index: number;
  run: number;
  flaky_check: boolean;
}
export type CommandObserver = (
  attempt: CommandAttempt,
  execute: () => Promise<CommandRun>,
) => Promise<CommandRun>;
export interface BaseResult {
  exit_code: number | null;
  timed_out: boolean;
  last_line: string;
}
export const VERIFICATION_RERUNS = 2;
export const SSHD_TAG = "sshd";
const FIRST_RUN = 1;
const FIRST_RERUN = 2;
export interface VerificationInput {
  observe?: CommandObserver;
  directory: string;
  commands: readonly string[];
  tested_input: TestedInput;
  deadline: number;
  context: Context;
  env: NodeJS.ProcessEnv;
  sandbox: SandboxScope | null;
  variables?: Readonly<Record<string, string>>;
  commandLimitMs?: number;
  copyRepeated?: boolean;
  reruns?: number;
  exhausted?: () => boolean;
  baseline?: (command: string) => Promise<BaseResult | null>;
  memo?: MemoScope;
  processes?: ProcessSystem;
}

interface RunInput extends VerificationInput {
  groups: Set<number>;
}

export function lastLineOf(output: string): string {
  return (
    output
      .split(LINE_BREAK)
      .map((line) => line.trim())
      .findLast((line) => line.length > NO_GROUPS) ?? ""
  );
}

function outputTail(chunks: Buffer[]): string {
  const output = Buffer.concat(chunks);
  return output
    .subarray(Math.max(0, output.length - OUTPUT_TAIL_BYTES))
    .toString("utf8");
}

function observedCommand(
  attempt: CommandAttempt,
  input: RunInput,
): Promise<CommandRun> {
  assert.ok(attempt.run >= FIRST_RUN);
  assert.ok(attempt.index < input.commands.length);
  const execute = async () => {
    try {
      return await runCommand(attempt.command, input);
    } finally {
      keepLiveGroups(input);
    }
  };
  return input.observe ? input.observe(attempt, execute) : execute();
}

function keepLiveGroups(input: RunInput): void {
  if (input.groups.size === NO_GROUPS) return;
  const live = liveGroups(
    [...input.groups],
    input.processes ?? SYSTEM_PROCESSES,
  );
  for (const group of input.groups)
    if (!live.has(group)) input.groups.delete(group);
}

function endRunGroups(input: RunInput): void {
  if (input.groups.size === NO_GROUPS) return;
  const system = input.processes ?? SYSTEM_PROCESSES;
  const live = liveGroups([...input.groups], system);
  const leaders = new Set(system.readTable().map((row) => row.pid));
  for (const group of live)
    if (!leaders.has(group)) killProcessTree(group, system);
}

export function verificationSandbox(
  tags: readonly string[],
  scope: SandboxScope,
): SandboxScope | null {
  return tags.includes(SSHD_TAG) ? null : scope;
}

async function runCommand(
  command: string,
  input: RunInput,
): Promise<CommandRun> {
  assert.ok(command);
  const env = { ...childEnvironment(input.env), ...input.variables };
  if (input.sandbox === null)
    return spawnCommand(command, { script: command, env }, input);
  let wrapped: string;
  try {
    wrapped = await bashSandbox.wrap(command, input.directory, {
      ...input.sandbox,
      env,
    });
  } catch (error) {
    return {
      result: { command, exit_code: null, signal: null, timed_out: false },
      output: redactReason(
        error instanceof Error ? error.message : String(error),
      ),
      end: CommandEnd.SpawnError,
    };
  }
  try {
    return await spawnCommand(command, { script: wrapped, env }, input);
  } finally {
    bashSandbox.cleanup();
  }
}

interface Launch {
  script: string;
  env: NodeJS.ProcessEnv;
}

function spawnCommand(
  command: string,
  { script, env }: Launch,
  input: RunInput,
): Promise<CommandRun> {
  assert.ok(Number.isSafeInteger(input.deadline));
  const deadline = Math.min(
    input.deadline,
    Date.now() + (input.commandLimitMs ?? COMMAND_LIMIT_MS),
  );
  const timeoutEnd =
    deadline === input.deadline
      ? CommandEnd.WallDeadline
      : CommandEnd.CommandLimit;
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], {
      cwd: input.directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    if (child.pid) input.groups.add(child.pid);
    const chunks: Buffer[] = [];
    let kept = 0;
    const keep = (chunk: Buffer) => {
      chunks.push(chunk);
      kept += chunk.length;
      for (
        let first = chunks[0];
        first && kept - first.length >= OUTPUT_TAIL_BYTES;
        first = chunks[0]
      ) {
        chunks.shift();
        kept -= first.length;
      }
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let killEnd: CommandEnd | null = null;
    const kill = () => {
      if (!child.pid) return;
      try {
        killChildTree({
          pid: child.pid,
          exitCode: child.exitCode,
          signalCode: child.signalCode,
        });
      } catch (error) {
        reject(error);
      }
    };
    const timer = setTimeout(
      () => {
        killEnd ??= timeoutEnd;
        kill();
      },
      Math.max(SUCCESS, deadline - Date.now()),
    );
    const cancellation = addAbortListener(input.context.signal, () => {
      killEnd ??= CommandEnd.Cancelled;
      kill();
    });
    let finished = false;
    const finish = (
      exitCode: number | null,
      signal: string | null,
      end: CommandEnd,
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cancellation[Symbol.dispose]();
      const timedOut =
        end === CommandEnd.CommandLimit || end === CommandEnd.WallDeadline;
      resolve({
        result: { command, exit_code: exitCode, signal, timed_out: timedOut },
        output: outputTail(chunks),
        end,
      });
    };
    child.once("error", () => finish(null, null, CommandEnd.SpawnError));
    child.once("exit", (exitCode, signal) => {
      const end = killEnd ?? CommandEnd.Exit;
      const grace = setTimeout(
        () => finish(exitCode, signal, end),
        OUTPUT_GRACE_MS,
      );
      child.once("close", () => {
        clearTimeout(grace);
        finish(exitCode, signal, end);
      });
    });
  });
}

function signalExit(exitCode: number | null): boolean {
  return (
    exitCode !== null &&
    exitCode >= SIGNAL_EXIT_FIRST &&
    exitCode <= SIGNAL_EXIT_LAST
  );
}

function classOf(ran: CommandRun, exhausted: boolean): VerificationClass {
  if (exhausted || ran.end === CommandEnd.WallDeadline)
    return VerificationClass.BudgetEnd;
  if (ran.end === CommandEnd.CommandLimit) return VerificationClass.Timeout;
  if (ran.end === CommandEnd.Cancelled) return VerificationClass.CodeFailure;
  if (
    ran.end === CommandEnd.SpawnError ||
    ran.result.signal !== null ||
    signalExit(ran.result.exit_code)
  )
    return VerificationClass.Infrastructure;
  return ran.result.exit_code === SUCCESS
    ? VerificationClass.Pass
    : VerificationClass.CodeFailure;
}

export function commandClassOf(ran: CommandRun): VerificationClass {
  return classOf(ran, false);
}

function unstartedClass(input: VerificationInput): VerificationClass | null {
  if (input.context.signal.aborted) return VerificationClass.CodeFailure;
  if (Date.now() >= input.deadline) return VerificationClass.BudgetEnd;
  return null;
}

async function absentOutcome(
  command: string,
  input: VerificationInput,
  baseline: NonNullable<VerificationInput["baseline"]>,
): Promise<VerificationClass> {
  const unstarted = unstartedClass(input);
  if (unstarted !== null) return unstarted;
  const base = await baseline(command);
  if (base === null) return VerificationClass.BudgetEnd;
  return base.exit_code === COMMAND_ABSENT_EXIT
    ? VerificationClass.Environment
    : VerificationClass.CodeFailure;
}

function sameLine(head: string, base: string): boolean {
  return (
    head.replace(DIGIT_RUN, DIGITS_PLACEHOLDER) ===
    base.replace(DIGIT_RUN, DIGITS_PLACEHOLDER)
  );
}

async function baseOutcome(
  ran: CommandRun,
  outcome: VerificationClass,
  input: VerificationInput,
): Promise<VerificationClass> {
  assert.ok(input.baseline);
  const unstarted = unstartedClass(input);
  if (unstarted !== null) return unstarted;
  const base = await input.baseline(ran.result.command);
  if (base === null) return VerificationClass.BudgetEnd;
  const same =
    base.exit_code === ran.result.exit_code &&
    base.timed_out === ran.result.timed_out &&
    sameLine(lastLineOf(ran.output), base.last_line);
  return same ? VerificationClass.BaseFailure : outcome;
}

async function classifiedCommand(
  command: string,
  index: number,
  input: RunInput,
): Promise<{ ran: CommandRun; outcome: VerificationClass; runs: number }> {
  const exhausted = input.exhausted ?? (() => false);
  const ran = await observedCommand(
    { command, index, run: FIRST_RUN, flaky_check: false },
    input,
  );
  const outcome = classOf(ran, exhausted());
  if (
    outcome === VerificationClass.CodeFailure &&
    ran.result.exit_code === COMMAND_ABSENT_EXIT &&
    input.baseline
  )
    return {
      ran,
      outcome: await absentOutcome(command, input, input.baseline),
      runs: FIRST_RUN,
    };
  if (
    (outcome === VerificationClass.CodeFailure ||
      outcome === VerificationClass.Timeout) &&
    input.baseline
  )
    return {
      ran,
      outcome: await baseOutcome(ran, outcome, input),
      runs: FIRST_RUN,
    };
  if (outcome !== VerificationClass.Infrastructure)
    return { ran, outcome, runs: FIRST_RUN };
  const unstarted = unstartedClass(input);
  if (unstarted !== null) return { ran, outcome: unstarted, runs: FIRST_RUN };
  const rerun = await observedCommand(
    { command, index, run: FIRST_RERUN, flaky_check: false },
    input,
  );
  return {
    ran: rerun,
    outcome: classOf(rerun, exhausted()),
    runs: FIRST_RERUN,
  };
}

export async function runVerificationsWithOutput(
  input: VerificationInput,
): Promise<VerificationRun> {
  assert.ok(input.directory);
  assert.ok(Number.isSafeInteger(input.deadline));
  const replayed = input.memo?.replay(input.commands) ?? null;
  if (replayed !== null && unstartedClass(input) === null)
    return replayedRun(input, replayed);
  const run: RunInput = { ...input, groups: new Set() };
  try {
    return await runCommands(run);
  } finally {
    endRunGroups(run);
  }
}

interface SettledCommand {
  ran: CommandRun;
  outcome: VerificationClass;
  flakyFailure: FlakyFailure | null;
}

async function settledCommand(
  command: string,
  index: number,
  input: RunInput,
): Promise<SettledCommand> {
  const classified = await classifiedCommand(command, index, input);
  const { ran, outcome } = classified;
  const passing =
    outcome === VerificationClass.CodeFailure && !ran.result.timed_out
      ? await passesOnRerun(command, index, input, classified.runs)
      : null;
  if (passing === null) return { ran, outcome, flakyFailure: null };
  return {
    ran: passing,
    outcome: VerificationClass.Pass,
    flakyFailure: { index, command, result: ran.result, output: ran.output },
  };
}

async function runCommands(input: RunInput): Promise<VerificationRun> {
  const results: Verification["results"] = [];
  const outputs: string[] = [];
  const flaky: boolean[] = [];
  const flakyFailures: FlakyFailure[] = [];
  const firstPass = new Map<string, number>();
  let outcome: VerificationClass = VerificationClass.Pass;
  for (const [index, command] of input.commands.entries()) {
    const unstarted = unstartedClass(input);
    if (unstarted !== null) {
      outcome = unstarted;
      break;
    }
    const first = firstPass.get(command);
    if (input.copyRepeated && first !== undefined) {
      results.push({ ...results[first]! });
      outputs.push(outputs[first]!);
      flaky.push(false);
      continue;
    }
    const settled = await settledCommand(command, index, input);
    const { ran } = settled;
    outcome = settled.outcome;
    if (settled.flakyFailure !== null) flakyFailures.push(settled.flakyFailure);
    input.memo?.ran(command, ran, outcome);
    results.push(ran.result);
    outputs.push(ran.output);
    flaky.push(settled.flakyFailure !== null);
    if (outcome !== VerificationClass.Pass) break;
    if (!firstPass.has(command)) firstPass.set(command, index);
  }
  return {
    verification: { tested_input: input.tested_input, results },
    directory: input.directory,
    outputs,
    flaky,
    flaky_failures: flakyFailures,
    outcome,
  };
}

function replayedRun(
  input: VerificationInput,
  entries: readonly MemoEntry[],
): VerificationRun {
  const last = entries.at(-1);
  assert.ok(last);
  return {
    verification: {
      tested_input: input.tested_input,
      results: entries.map((entry) => entry.result),
    },
    directory: input.directory,
    outputs: entries.map((entry) => entry.output),
    flaky: entries.map(() => false),
    flaky_failures: [],
    outcome: last.outcome,
  };
}

async function passesOnRerun(
  command: string,
  index: number,
  input: RunInput,
  runs: number,
): Promise<CommandRun | null> {
  for (let rerun = 0; rerun < (input.reruns ?? 0); rerun++) {
    if (Date.now() >= input.deadline || input.context.signal.aborted)
      return null;
    const attempt = {
      command,
      index,
      run: runs + FIRST_RUN + rerun,
      flaky_check: true,
    };
    const ran = await observedCommand(attempt, input);
    if (ran.result.exit_code === SUCCESS) return ran;
  }
  return null;
}

export function infrastructureStop(run: VerificationRun): ExecutionStop | null {
  if (run.outcome !== VerificationClass.Infrastructure) return null;
  const result = run.verification.results.at(-1);
  assert.ok(result);
  return new ExecutionStop(
    EndReason.OperationFailed,
    VERIFICATION_INFRASTRUCTURE_FAILED,
    redactReason(
      JSON.stringify({
        exit_code: result.exit_code,
        signal: result.signal,
        timed_out: result.timed_out,
        command: result.command,
      }),
    ),
  );
}

function timeoutStop(run: VerificationRun): ExecutionStop {
  const result = run.verification.results.at(-1);
  assert.ok(result);
  return new ExecutionStop(
    EndReason.EnvironmentFailed,
    EnvironmentFailure.VerificationTimeout,
    fittedDetail({
      fields: {
        index: run.verification.results.length - 1,
        limit_ms: COMMAND_LIMIT_MS,
        exit_code: result.exit_code,
        command: redactReason(result.command, [], run.directory),
      },
      tail: redactText(run.outputs.at(-1) ?? "", [], run.directory),
    }),
  );
}

function baseFailedStop(run: VerificationRun): ExecutionStop {
  const result = run.verification.results.at(-1);
  assert.ok(result);
  return new ExecutionStop(
    EndReason.EnvironmentFailed,
    EnvironmentFailure.BaseFailed,
    fittedDetail({
      fields: {
        index: run.verification.results.length - 1,
        command: redactReason(result.command, [], run.directory),
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        last_line: redactReason(
          lastLineOf(run.outputs.at(-1) ?? ""),
          [],
          run.directory,
        ),
      },
      tail: redactText(run.outputs.at(-1) ?? "", [], run.directory),
    }),
  );
}

export function environmentStop(run: VerificationRun): ExecutionStop | null {
  if (run.outcome === VerificationClass.BaseFailure) return baseFailedStop(run);
  if (run.outcome === VerificationClass.Timeout) return timeoutStop(run);
  if (run.outcome !== VerificationClass.Environment) return null;
  const result = run.verification.results.at(-1);
  assert.ok(result);
  return new ExecutionStop(
    EndReason.EnvironmentFailed,
    EnvironmentFailure.CommandAbsent,
    redactReason(
      JSON.stringify({ exit_code: result.exit_code, command: result.command }),
    ),
  );
}

export async function runVerifications(
  input: VerificationInput,
): Promise<Verification> {
  return (await runVerificationsWithOutput(input)).verification;
}

export function verificationPassed(
  verification: Verification,
  commands: readonly string[],
): boolean {
  assert.ok(verification.results);
  assert.ok(commands);
  return (
    verification.results.length === commands.length &&
    verification.results.every(
      (result, index) =>
        result.command === commands[index] && result.exit_code === SUCCESS,
    )
  );
}
