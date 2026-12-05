import assert from "node:assert/strict";
import {
  CancellationContext,
  type Context,
  joined,
} from "../../kernel/context.ts";
import { Diagnostic } from "../../kernel/errors.ts";
import { OperationResultType } from "../../kernel/operation.ts";
import { HttpStatus } from "../../kernel/http.ts";
import {
  type ExecutionRecord,
  WorkPullKind,
} from "../../scheduler/contract.ts";
import type { Backoff } from "./api.ts";
import { sleep } from "./api.ts";
import type { WorkerTransport } from "./transport.ts";
import type { Registration } from "./registration.ts";
import { createIdempotencyKey } from "../../kernel/identity.ts";

const REGISTRATION_REQUIRED = "gateway.registration.required";
const CONNECTION_SUPERSEDED = "gateway.jwt.connection_superseded";
const NO_DELAY = 0;
export const GATE_POLL_MS = 250;
export const SETUP_UNAVAILABLE = "setup_unavailable";
export interface PullLoopInput {
  api: WorkerTransport;
  registration: Registration;
  backoff: Backoff;
  shutdown: Context;
  host(
    execution: ExecutionRecord,
  ): Promise<Diagnostic | null | typeof SETUP_UNAVAILABLE>;
  register(): Promise<Registration>;
  pulling(task: Promise<unknown>): void;
  claimed(execution: ExecutionRecord): void;
  gate?(): boolean;
  idle?(): Promise<void>;
  round?(): Context;
}

export const WorkAnswerKind = {
  Claimed: "claimed",
  NoWork: "no_work",
  RegistrationRequired: "registration_required",
  Retry: "retry",
  Refused: "refused",
} as const;
export type WorkAnswerKind =
  (typeof WorkAnswerKind)[keyof typeof WorkAnswerKind];

export interface ClaimAnswer {
  kind: typeof WorkAnswerKind.Claimed;
  execution: ExecutionRecord;
}

export interface RefusalAnswer {
  kind: typeof WorkAnswerKind.Refused;
  refusal: Diagnostic;
}

export interface BareAnswer {
  kind: Exclude<
    WorkAnswerKind,
    typeof WorkAnswerKind.Claimed | typeof WorkAnswerKind.Refused
  >;
}

export type WorkAnswer = ClaimAnswer | RefusalAnswer | BareAnswer;

export interface WorkPullRequest {
  api: WorkerTransport;
  registration: Registration;
  context: Context;
}

type PullStep = Diagnostic | null | undefined;
type WorkPullResult = Awaited<
  ReturnType<WorkerTransport["scheduler"]["workPull"]>
>;

interface PullState {
  registration: Registration;
}

interface PullRequest {
  task: Promise<WorkAnswer>;
  context: CancellationContext;
}

interface PulledAnswer {
  answer: WorkAnswer;
  round: Context | undefined;
  started: number;
}

export async function pullLoop(
  input: PullLoopInput,
): Promise<Diagnostic | null> {
  assert.ok(input.registration.runtime_identity);
  assert.ok(input.api.scheduler.workPull);
  const state: PullState = { registration: input.registration };
  while (!input.shutdown.signal.aborted) {
    if (input.idle) {
      await input.idle();
      if (input.shutdown.signal.aborted) break;
    }
    if (input.gate && !input.gate()) {
      await sleep(GATE_POLL_MS, input.shutdown);
      continue;
    }
    const round = input.round?.();
    const started = performance.now();
    const request = requestWork(input, state.registration, round);
    const answer = await request.task;
    request.context.cancel();
    const step = await nextStep(input, state, { answer, round, started });
    if (step !== undefined) return step;
  }
  return null;
}

export function pullWork(request: WorkPullRequest): Promise<WorkAnswer> {
  return request.api.scheduler
    .workPull(
      {
        params: {},
        query: {},
        body: {
          resource_identity: request.registration.resource_identity,
          runtime_identity: request.registration.runtime_identity,
        },
      },
      { idempotencyKey: createIdempotencyKey(), context: request.context },
    )
    .then(answerOf);
}

function answerOf(result: WorkPullResult): WorkAnswer {
  if (result.type === OperationResultType.Completed)
    return result.data.kind === WorkPullKind.Claimed
      ? { kind: WorkAnswerKind.Claimed, execution: result.data.execution }
      : { kind: WorkAnswerKind.NoWork };
  if (
    result.type === OperationResultType.Indeterminate ||
    result.status >= HttpStatus.InternalServerError ||
    result.error.error.code === CONNECTION_SUPERSEDED
  )
    return { kind: WorkAnswerKind.Retry };
  if (result.error.error.code === REGISTRATION_REQUIRED)
    return { kind: WorkAnswerKind.RegistrationRequired };
  return {
    kind: WorkAnswerKind.Refused,
    refusal: new Diagnostic(
      result.error.error.code,
      result.error.error.message,
    ),
  };
}

function requestWork(
  input: PullLoopInput,
  registration: Registration,
  round: Context | undefined,
): PullRequest {
  const context = new CancellationContext(
    round ? joined(input.shutdown, round) : input.shutdown,
  );
  const task = pullWork({ api: input.api, registration, context }).then(
    (answer) => {
      if (answer.kind === WorkAnswerKind.Claimed)
        input.claimed(answer.execution);
      return answer;
    },
  );
  input.pulling(task);
  return { task, context };
}

function nextStep(
  input: PullLoopInput,
  state: PullState,
  pulled: PulledAnswer,
): PullStep | Promise<PullStep> {
  const { answer, round, started } = pulled;
  if (answer.kind === WorkAnswerKind.Claimed)
    return hostClaimed(input, answer.execution);
  if (input.shutdown.signal.aborted) return null;
  if (round?.signal.aborted) return undefined;
  if (answer.kind === WorkAnswerKind.NoWork)
    return waitForNextPull(input, started);
  if (answer.kind === WorkAnswerKind.RegistrationRequired)
    return registerAgain(input, state);
  if (answer.kind === WorkAnswerKind.Refused) return answer.refusal;
  return pause(input.backoff.next(), input.shutdown);
}

async function pause(ms: number, shutdown: Context): Promise<PullStep> {
  await sleep(ms, shutdown);
  return undefined;
}

async function hostClaimed(
  input: PullLoopInput,
  execution: ExecutionRecord,
): Promise<PullStep> {
  const failure = await input.host(execution);
  if (failure === SETUP_UNAVAILABLE)
    return pause(input.backoff.next(), input.shutdown);
  if (failure) return failure;
  input.backoff.reset();
  return undefined;
}

function waitForNextPull(
  input: PullLoopInput,
  started: number,
): PullStep | Promise<PullStep> {
  const rest = input.backoff.next() - (performance.now() - started);
  if (rest > NO_DELAY) return pause(rest, input.shutdown);
  input.backoff.reset();
  return undefined;
}

async function registerAgain(
  input: PullLoopInput,
  state: PullState,
): Promise<PullStep> {
  state.registration = await input.register();
  return undefined;
}
