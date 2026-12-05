import { CancellationContext, type Context } from "../../kernel/context.ts";
import { Diagnostic } from "../../kernel/errors.ts";
import type { ExecutionRecord } from "../../scheduler/contract.ts";
import { EndReason, ExecutionEndKind } from "../../worker/unit/index.ts";
import type { Backoff } from "./api.ts";
import {
  type ExecutionEndRecord,
  type HostOutcome,
  loopStepOf,
  type SetupUnavailable,
} from "./execution.ts";
import {
  GATE_POLL_MS,
  SETUP_UNAVAILABLE,
  type WorkAnswer,
  WorkAnswerKind,
} from "./pull-loop.ts";

export const HEARTBEAT_ANSWER_MS = 60000;
export const RETRY_LIMIT_MS = 300000;
export const HEARTBEAT_UNAVAILABLE = "cli.run.worker.heartbeat_unavailable";
export const SERVER_UNAVAILABLE = "cli.run.worker.server_unavailable";
export const EXECUTION_LIVE = "worker.stop.execution_live";
const NO_DELAY = 0;

export const RunEnd = {
  Released: "released",
  Closed: "closed",
  Revoked: "revoked",
  Stopped: "stopped",
  VersionMismatch: "version_mismatch",
  Superseded: "superseded",
  Ended: "ended",
  Failed: "failed",
  NoWork: "no_work",
  BindingDrained: "binding_drained",
  GateClosed: "gate_closed",
} as const;
export type RunEnd = (typeof RunEnd)[keyof typeof RunEnd];

export const RunExit = {
  Done: 0,
  Stopped: 2,
  Superseded: 3,
  Failed: 5,
  Idle: 6,
  GateClosed: 7,
} as const;

export interface EndRule {
  deregister: boolean;
  exit: number;
}

export const END_RULES: Readonly<Record<RunEnd, EndRule>> = {
  [RunEnd.Released]: { deregister: true, exit: RunExit.Done },
  [RunEnd.Closed]: { deregister: true, exit: RunExit.Done },
  [RunEnd.Revoked]: { deregister: true, exit: RunExit.Done },
  [RunEnd.Stopped]: { deregister: true, exit: RunExit.Stopped },
  [RunEnd.VersionMismatch]: { deregister: true, exit: RunExit.Failed },
  [RunEnd.Superseded]: { deregister: false, exit: RunExit.Superseded },
  [RunEnd.Ended]: { deregister: false, exit: RunExit.Failed },
  [RunEnd.Failed]: { deregister: false, exit: RunExit.Failed },
  [RunEnd.NoWork]: { deregister: true, exit: RunExit.Idle },
  [RunEnd.BindingDrained]: { deregister: true, exit: RunExit.Idle },
  [RunEnd.GateClosed]: { deregister: true, exit: RunExit.GateClosed },
};

export interface ClaimEnd {
  end: RunEnd;
  execution_id: string | null;
  reason: string | null;
  code: string | null;
}

export interface OneClaimInput {
  pull(): Promise<WorkAnswer>;
  host(claim: ExecutionRecord): Promise<HostOutcome>;
  hostAgain(claim: ExecutionRecord): Promise<HostOutcome>;
  register(): Promise<void>;
  gate(): boolean;
  drained(): boolean;
  answered: Promise<void>;
  stopping: Context;
  backoff: Backoff;
  waitMs: number;
  now(): number;
  sleep(ms: number, context: Context): Promise<void>;
}

interface LoopState {
  deadline: number;
  pulled: boolean;
  retry: boolean;
  executionId: string | null;
  kept: ExecutionRecord | null;
  retrySince: number | null;
  setupSince: number | null;
  setupCode: string | null;
}

interface PulledAnswer {
  answer: WorkAnswer;
  started: number;
}

type LoopStep = ClaimEnd | null;

function endOf(end: RunEnd, executionId: string | null = null): ClaimEnd {
  return { end, execution_id: executionId, reason: null, code: null };
}

function failedEnd(executionId: string | null, code: string): ClaimEnd {
  return { end: RunEnd.Failed, execution_id: executionId, reason: null, code };
}

export async function oneClaimLoop(input: OneClaimInput): Promise<ClaimEnd> {
  const unanswered = await heartbeatEnd(input);
  if (unanswered) return unanswered;
  const state: LoopState = {
    deadline: input.now() + input.waitMs,
    pulled: false,
    retry: false,
    executionId: null,
    kept: null,
    retrySince: null,
    setupSince: null,
    setupCode: null,
  };
  for (;;) {
    const before = await beforePull(input, state);
    if (before) return before;
    const started = input.now();
    const answer = await input.pull();
    state.pulled = true;
    const after = await afterPull(input, state, { answer, started });
    if (after) return after;
  }
}

async function heartbeatEnd(input: OneClaimInput): Promise<LoopStep> {
  const waiting = new CancellationContext(input.stopping);
  try {
    const answered = await Promise.race([
      input.answered.then(() => true),
      input.sleep(HEARTBEAT_ANSWER_MS, waiting).then(() => false),
    ]);
    if (input.stopping.signal.aborted) return endOf(RunEnd.Stopped);
    return answered ? null : failedEnd(null, HEARTBEAT_UNAVAILABLE);
  } finally {
    waiting.cancel();
  }
}

async function beforePull(
  input: OneClaimInput,
  state: LoopState,
): Promise<LoopStep> {
  const closed = await gateEnd(input, state);
  if (closed) return closed;
  if (state.pulled && !state.retry && input.now() >= state.deadline)
    return endOf(RunEnd.NoWork);
  return null;
}

async function gateEnd(input: OneClaimInput, state: LoopState) {
  for (;;) {
    if (input.stopping.signal.aborted) return stopEnd(input, state);
    if (state.executionId === null && input.drained())
      return endOf(RunEnd.BindingDrained);
    if (input.gate()) return null;
    const late = retryClockRuns(state)
      ? retryLimitEnd(input, state)
      : deadlineEnd(input, state);
    if (late) return late;
    await input.sleep(GATE_POLL_MS, input.stopping);
  }
}

async function stopEnd(
  input: OneClaimInput,
  state: LoopState,
): Promise<ClaimEnd> {
  if (state.kept === null) return endOf(RunEnd.Stopped);
  return stoppedEnd(state.kept.execution_id, await input.hostAgain(state.kept));
}

function retryClockRuns(state: LoopState): boolean {
  return state.setupSince !== null || state.retrySince !== null;
}

function deadlineEnd(input: OneClaimInput, state: LoopState): LoopStep {
  return input.now() >= state.deadline ? endOf(RunEnd.GateClosed) : null;
}

function retryLimitEnd(input: OneClaimInput, state: LoopState): LoopStep {
  const now = input.now();
  if (state.setupSince !== null && now - state.setupSince >= RETRY_LIMIT_MS)
    return failedEnd(state.executionId, state.setupCode!);
  if (state.retrySince !== null && now - state.retrySince >= RETRY_LIMIT_MS)
    return failedEnd(state.executionId, SERVER_UNAVAILABLE);
  return null;
}

function afterPull(
  input: OneClaimInput,
  state: LoopState,
  { answer, started }: PulledAnswer,
): LoopStep | Promise<LoopStep> {
  if (answer.kind === WorkAnswerKind.Claimed)
    return hostEnd(input, state, answer.execution);
  if (input.stopping.signal.aborted) return stopEnd(input, state);
  if (answer.kind === WorkAnswerKind.Retry) return retryPull(input, state);
  state.retrySince = null;
  if (answer.kind === WorkAnswerKind.Refused)
    return failedEnd(state.executionId, answer.refusal.code);
  if (answer.kind === WorkAnswerKind.NoWork)
    return noWork(input, state, started);
  return registerAgain(input, state);
}

async function pause(input: OneClaimInput): Promise<LoopStep> {
  await input.sleep(input.backoff.next(), input.stopping);
  return null;
}

function retryPull(
  input: OneClaimInput,
  state: LoopState,
): LoopStep | Promise<LoopStep> {
  state.retrySince ??= input.now();
  state.retry = true;
  return retryLimitEnd(input, state) ?? pause(input);
}

async function noWork(
  input: OneClaimInput,
  state: LoopState,
  started: number,
): Promise<LoopStep> {
  if (state.executionId !== null)
    return endOf(RunEnd.Revoked, state.executionId);
  if (input.now() >= state.deadline) return endOf(RunEnd.NoWork);
  state.retry = false;
  const rest = input.backoff.next() - (input.now() - started);
  if (rest > NO_DELAY) await input.sleep(rest, input.stopping);
  else input.backoff.reset();
  return null;
}

async function registerAgain(
  input: OneClaimInput,
  state: LoopState,
): Promise<LoopStep> {
  try {
    await input.register();
  } catch (error) {
    if (!(error instanceof Diagnostic)) throw error;
    return failedEnd(state.executionId, error.code);
  }
  state.retry = true;
  return null;
}

async function hostEnd(
  input: OneClaimInput,
  state: LoopState,
  claim: ExecutionRecord,
): Promise<LoopStep> {
  state.retrySince = null;
  state.executionId = claim.execution_id;
  state.kept = null;
  const outcome = await input.host(claim);
  if (isSetupUnavailable(outcome)) {
    state.kept = claim;
    return input.stopping.signal.aborted
      ? stopEnd(input, state)
      : setupRetry(input, state, outcome);
  }
  if (input.stopping.signal.aborted)
    return stoppedEnd(claim.execution_id, outcome);
  if (outcome instanceof Diagnostic)
    return failedEnd(claim.execution_id, outcome.code);
  return recordEnd(claim.execution_id, outcome);
}

function isSetupUnavailable(outcome: HostOutcome): outcome is SetupUnavailable {
  return !(outcome instanceof Diagnostic) && outcome.kind === SETUP_UNAVAILABLE;
}

function stoppedEnd(executionId: string, outcome: HostOutcome): ClaimEnd {
  if (loopStepOf(outcome) === null) return endOf(RunEnd.Stopped, executionId);
  return failedEnd(executionId, EXECUTION_LIVE);
}

function setupRetry(
  input: OneClaimInput,
  state: LoopState,
  outcome: SetupUnavailable,
): LoopStep | Promise<LoopStep> {
  state.setupSince ??= input.now();
  state.setupCode = outcome.code;
  state.retry = true;
  return retryLimitEnd(input, state) ?? pause(input);
}

function recordEnd(executionId: string, record: ExecutionEndRecord): ClaimEnd {
  if (record.kind === ExecutionEndKind.Released)
    return {
      end: RunEnd.Released,
      execution_id: executionId,
      reason: record.reason,
      code: record.code,
    };
  if (record.kind === ExecutionEndKind.Closed)
    return endOf(RunEnd.Closed, executionId);
  return {
    end: record.reason === EndReason.Revoked ? RunEnd.Revoked : RunEnd.Ended,
    execution_id: executionId,
    reason: record.reason,
    code: record.code,
  };
}
