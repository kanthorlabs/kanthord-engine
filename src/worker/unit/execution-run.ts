import { addAbortListener } from "node:events";
import { z } from "zod";
import assert from "node:assert/strict";
import {
  CancellationContext,
  type Context,
  joined,
} from "../../kernel/context.ts";
import { CodedError } from "../../kernel/errors.ts";
import { redactText, thrownReason } from "../../kernel/probe.ts";
import { HttpStatus } from "../../kernel/http.ts";
import {
  type ClientOptions,
  type OperationResult,
  OperationResultType,
} from "../../kernel/operation.ts";
import type { MethodClients } from "./method-clients.ts";
import { noTelemetry, SpanRecorder, type TelemetrySink } from "./telemetry.ts";
import {
  type BudgetLimit,
  ClaimState,
  ExecutionStopReason,
  type ReleaseStop,
} from "../../scheduler/contract.ts";
import { createIdempotencyKey } from "../../kernel/identity.ts";
import { SpanStatus } from "../../tracking/contract.ts";
import { type FailureCause, unattributed } from "../../kernel/cause.ts";
import { GitStep, gitStepOf } from "./git-step.ts";
import { GIT_COMMIT_FAILED } from "./stop-codes.ts";
import {
  GitExitError,
  RepositoryErrorCode,
} from "../../repository/contract.ts";
import { RepositoryComponent } from "../../repository/index.ts";
import type { ResourceFailureReason } from "../../kernel/health.ts";
import { codedStopDetail, stopCauseOf } from "./stop-cause.ts";
import { fittedDetail } from "./stop-detail.ts";

type EvidenceBody = Omit<
  Parameters<MethodClients["mission"]["evidence.submit"]>[0]["body"],
  "execution_id" | "attempt" | "node_revision"
>;
type AssessmentBody = Omit<
  Parameters<MethodClients["mission"]["assessment.submit"]>[0]["body"],
  "execution_id" | "attempt" | "node_revision"
>;

const GIT_FAILURE_CODES: ReadonlySet<string> = new Set([
  GIT_COMMIT_FAILED,
  RepositoryErrorCode.GitFailed,
]);

function gitFailureCause(error: CodedError): unknown {
  let cause: unknown = error.cause ?? error;
  while (cause instanceof CodedError && cause.cause instanceof Error)
    cause = cause.cause;
  return cause;
}

function gitExitCodeOf(error: unknown): number | null {
  let cause = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && cause instanceof Error;
    depth++
  ) {
    if (cause instanceof GitExitError) return cause.exitCode;
    cause = cause.cause;
  }
  return null;
}

function gitStageOf(
  error: CodedError,
  gitStep: GitStep | null,
  operation: string | null,
): string | null {
  if (gitStep !== null) return gitStep;
  if (error.code === GIT_COMMIT_FAILED) return GitStep.Commit;
  return operation;
}

function gitFailureReasonOf(error: CodedError): ResourceFailureReason {
  let innermost = error;
  while (innermost.cause instanceof CodedError) innermost = innermost.cause;
  return RepositoryComponent.gitFailureReasonOf(innermost);
}

export const EndReason = {
  ...ExecutionStopReason,
  Revoked: "revoked",
} as const;
export type EndReason = (typeof EndReason)[keyof typeof EndReason];
export const ExecutionEndKind = {
  Released: "released",
  Closed: "closed",
  Ended: "ended",
} as const;
export type ExecutionEnd =
  | {
      kind: typeof ExecutionEndKind.Released;
      furtherWork: boolean;
      stop?: ReleaseStop;
    }
  | { kind: typeof ExecutionEndKind.Closed; outcomeId: string }
  | {
      kind: typeof ExecutionEndKind.Ended;
      reason: EndReason;
      code: string | null;
      detail?: string;
    };
export const EXECUTION_PROOF_FAILED =
  "gateway.invocation.execution_proof_failed";
export const EXECUTION_NOT_RUNNING = "scheduler.execution.not_running";
const MAX_CAUSE_DEPTH = 8;
const NO_TELEMETRY_FAULTS = 0;
const TELEMETRY_FLUSH_MS = 5000;
const UNNAMED_WORKER = "unnamed";
const OUTPUT_TAIL_FIELD = "output_tail";
const CHANGED_FILES_FIELD = "changed_tracked_files";
const CHANGED_FILES_OMITTED_FIELD = "changed_tracked_files_omitted";

export interface MethodClaim {
  execution_id: string;
  node_id: string;
  attempt: number;
  pinned_revision: number;
  node_branch: string;
  created_at: number;
  expired_at: number;
  trace_id: string;
  root_span_id: string;
}

export function isExecutionEnd(result: OperationResult<unknown>): boolean {
  return (
    result.type === OperationResultType.Failure &&
    ((result.status === HttpStatus.Forbidden &&
      result.error.error.code === EXECUTION_PROOF_FAILED) ||
      (result.status === HttpStatus.Conflict &&
        result.error.error.code === EXECUTION_NOT_RUNNING))
  );
}

export function endsExecution(error: unknown): error is CodedError {
  return (
    error instanceof CodedError &&
    (error.code === EXECUTION_PROOF_FAILED ||
      error.code === EXECUTION_NOT_RUNNING)
  );
}

export class ExecutionStop extends Error {
  readonly reason: EndReason;
  readonly code: string | null;
  readonly detail: string | null;
  readonly cause: FailureCause | null;
  constructor(
    reason: EndReason,
    code: string | null,
    detail: string | null = null,
    cause: FailureCause | null = null,
  ) {
    super(`Execution stopped: ${reason}`);
    this.reason = reason;
    this.code = code;
    this.detail = detail;
    this.cause = cause;
  }
}

const detailFactsSchema = z.record(z.string(), z.unknown());

function detailFactsOf(detail: string | null): Record<string, unknown> {
  if (detail === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(detail);
  } catch {
    return { detail };
  }
  const parsed = detailFactsSchema.safeParse(value);
  return parsed.success ? parsed.data : { detail };
}

function detailWithDigests(
  detail: string | null,
  digests: Readonly<Record<string, string>>,
): string {
  const facts = detailFactsOf(detail);
  const tail = z.string().safeParse(facts[OUTPUT_TAIL_FIELD]);
  const files = z.array(z.string()).safeParse(facts[CHANGED_FILES_FIELD]);
  if (!tail.success && !files.success)
    return JSON.stringify({ ...facts, digests });
  const omitted = z.number().safeParse(facts[CHANGED_FILES_OMITTED_FIELD]);
  const detailParts = new Set([
    ...(tail.success ? [OUTPUT_TAIL_FIELD] : []),
    ...(files.success
      ? [CHANGED_FILES_FIELD, CHANGED_FILES_OMITTED_FIELD]
      : []),
  ]);
  return fittedDetail({
    fields: {
      ...Object.fromEntries(
        Object.entries(facts).filter(([key]) => !detailParts.has(key)),
      ),
      digests,
    },
    tail: tail.success ? tail.data : "",
    files: files.success ? files.data : undefined,
    omitted: omitted.success ? omitted.data : undefined,
  });
}

export class ExecutionRun {
  readonly claim: MethodClaim;
  readonly clients: MethodClients;
  readonly operationContext: CancellationContext;
  readonly spans: SpanRecorder;
  private readonly credentials: { release(): Promise<void> };
  private readonly secrets: () => Promise<readonly string[]>;
  private readonly environmentDigests: Readonly<Record<string, string>>;
  private readonly parent: Context;
  private readonly logSink: (record: Record<string, unknown>) => void;
  private stopped: ExecutionStop | null = null;
  private settlement: Promise<void> | null = null;
  private verificationTimedOut = false;
  private readonly traceClosers = new Set<(status: SpanStatus) => void>();

  constructor(input: {
    claim: MethodClaim;
    clients: MethodClients;
    credentials: { release(): Promise<void> };
    context: Context;
    stop?: Context;
    log?: (record: Record<string, unknown>) => void;
    telemetry?: TelemetrySink;
    workerName?: string;
    secrets?: () => Promise<readonly string[]>;
    environmentDigests?: Readonly<Record<string, string>>;
  }) {
    assert.ok(input.claim.execution_id);
    assert.ok(input.claim.node_id);
    this.claim = input.claim;
    this.spans = new SpanRecorder(
      input.claim,
      input.workerName ?? UNNAMED_WORKER,
      input.telemetry ?? noTelemetry,
    );
    this.clients = input.clients;
    this.credentials = input.credentials;
    this.secrets = input.secrets ?? (async () => []);
    this.environmentDigests = input.environmentDigests ?? {};
    this.parent = input.context;
    this.logSink = input.log ?? (() => {});
    this.operationContext = new CancellationContext(
      input.stop ? joined(input.context, input.stop) : input.context,
      input.claim.expired_at,
    );
  }

  log(msg: string, fields: Record<string, unknown>): void {
    this.logSink({
      msg,
      execution_id: this.claim.execution_id,
      node_id: this.claim.node_id,
      attempt: this.claim.attempt,
      ...fields,
    });
  }

  context() {
    return {
      execution_id: this.claim.execution_id,
      attempt: this.claim.attempt,
      node_revision: this.claim.pinned_revision,
    };
  }

  noteVerification(timedOut: boolean): void {
    this.verificationTimedOut = timedOut;
  }

  onStop(listener: () => void): Disposable {
    return addAbortListener(this.operationContext.signal, listener);
  }

  onTraceClose(close: (status: SpanStatus) => void): Disposable {
    this.traceClosers.add(close);
    return { [Symbol.dispose]: () => void this.traceClosers.delete(close) };
  }

  private closeTraces(status: SpanStatus): void {
    for (const close of [...this.traceClosers]) {
      this.traceClosers.delete(close);
      try {
        close(status);
      } catch {
        this.spans.fault();
      }
    }
  }

  stop(
    reason: EndReason,
    code: string | null = null,
    detail: string | null = null,
  ): never {
    throw this.halt(reason, code, detail);
  }

  async reasonOf(error: unknown): Promise<string | null> {
    let secrets: readonly string[];
    try {
      secrets = await this.secrets();
    } catch {
      return null;
    }
    return thrownReason(error, secrets);
  }

  private async gitFailureDetail(
    error: CodedError,
    gitStep: GitStep | null,
  ): Promise<string> {
    const origin = RepositoryComponent.gitOriginOf(error);
    const fields = {
      git_step: gitStageOf(error, gitStep, origin.operation),
      exit_code: gitExitCodeOf(error),
    };
    let secrets: readonly string[];
    try {
      secrets = await this.secrets();
    } catch {
      return JSON.stringify(fields);
    }
    const cause = gitFailureCause(error);
    return fittedDetail({
      fields,
      tail: redactText(
        cause instanceof Error ? cause.message : String(cause),
        secrets,
        origin.directory ?? undefined,
      ),
    });
  }

  async stopOf(error: unknown): Promise<ExecutionStop> {
    if (error instanceof ExecutionStop)
      return this.halt(error.reason, error.code, error.detail);
    const gitStep = gitStepOf(error);
    if (error instanceof CodedError) {
      const gitFailed = GIT_FAILURE_CODES.has(error.code);
      return this.halt(
        EndReason.OperationFailed,
        error.code,
        gitFailed
          ? await this.gitFailureDetail(error, gitStep)
          : codedStopDetail(
              error.code,
              "details" in error ? error.details : null,
            ),
        gitStep,
        gitFailed ? gitFailureReasonOf(error) : null,
      );
    }
    return this.halt(
      EndReason.OperationFailed,
      null,
      await this.reasonOf(error),
      gitStep,
    );
  }

  cleanupContext(): CancellationContext {
    return new CancellationContext(this.parent, this.claim.expired_at);
  }

  private halt(
    reason: EndReason,
    code: string | null,
    detail: string | null = null,
    gitStep: GitStep | null = null,
    gitFailure: ResourceFailureReason | null = null,
  ): ExecutionStop {
    this.stopped ??=
      this.requestedStop() ??
      this.stopWith(reason, code, detail, gitStep, gitFailure);
    this.operationContext.cancel(this.stopped);
    return this.stopped;
  }

  private requestedStop(): ExecutionStop | null {
    const requested = this.operationContext.signal.reason;
    if (!(requested instanceof ExecutionStop)) return null;
    return this.stopWith(
      requested.reason,
      requested.code,
      requested.detail,
      null,
      null,
    );
  }

  private stopWith(
    reason: EndReason,
    code: string | null,
    detail: string | null,
    gitStep: GitStep | null,
    gitFailure: ResourceFailureReason | null,
  ): ExecutionStop {
    const stored =
      reason === EndReason.EnvironmentFailed &&
      Object.keys(this.environmentDigests).length
        ? detailWithDigests(detail, this.environmentDigests)
        : detail;
    const cause =
      reason === EndReason.Revoked
        ? null
        : stopCauseOf(reason, code, stored, {
            git_step: gitStep,
            git_failure: gitFailure,
            verification_timed_out: this.verificationTimedOut,
          });
    return new ExecutionStop(reason, code, stored, cause);
  }

  private requireActive(): void {
    if (this.stopped) throw this.stopped;
    if (this.operationContext.signal.aborted)
      this.stop(EndReason.OperationFailed);
  }

  async call<T>(
    invoke: (options: ClientOptions) => Promise<OperationResult<T>>,
  ): Promise<T> {
    this.requireActive();
    let result: OperationResult<T>;
    try {
      result = await invoke({
        context: this.operationContext,
        idempotencyKey: createIdempotencyKey(),
      });
    } catch (error) {
      return this.stop(
        EndReason.OperationFailed,
        error instanceof CodedError ? error.code : null,
      );
    }
    this.requireActive();
    if (result.type === OperationResultType.Completed) return result.data;
    return this.stop(
      isExecutionEnd(result) ? EndReason.Revoked : EndReason.OperationFailed,
      result.type === OperationResultType.Failure
        ? result.error.error.code
        : null,
      result.type === OperationResultType.Failure
        ? codedStopDetail(result.error.error.code, result.error.error.details)
        : null,
    );
  }

  async checkClaim(): Promise<void> {
    this.requireActive();
    let result: OperationResult<{ claim_state: ClaimState }>;
    try {
      result = await this.clients.scheduler.claimGet(
        {
          params: { execution_id: this.claim.execution_id },
          query: {},
          body: null,
        },
        {
          context: this.operationContext,
          idempotencyKey: createIdempotencyKey(),
        },
      );
    } catch {
      this.requireActive();
      return;
    }
    this.requireActive();
    if (
      (result.type === OperationResultType.Completed &&
        result.data.claim_state !== ClaimState.Running) ||
      isExecutionEnd(result)
    )
      this.stop(EndReason.Revoked);
  }

  async settleCredentials(): Promise<void> {
    this.requireActive();
    this.settlement ??= this.credentials.release();
    try {
      await this.settlement;
    } catch (error) {
      if (endsExecution(error)) this.stop(EndReason.Revoked, error.code);
      this.stop(
        EndReason.OperationFailed,
        error instanceof CodedError ? error.code : null,
      );
    }
  }

  dispose(): void {
    this.operationContext.cancel();
    if (this.spans.faultCount() > NO_TELEMETRY_FAULTS)
      this.log("telemetry faults", { faults: this.spans.faultCount() });
  }

  async submitEvidence(nodeId: string, body: EvidenceBody) {
    const answer = await this.call((options) =>
      this.clients.mission["evidence.submit"](
        {
          params: { node_id: nodeId },
          query: {},
          body: { ...body, ...this.context() },
        },
        options,
      ),
    );
    return answer.evidence;
  }

  async submitAssessment(nodeId: string, body: AssessmentBody) {
    await this.settleCredentials();
    this.closeTraces(SpanStatus.Ok);
    await this.spans.flush(TELEMETRY_FLUSH_MS);
    return this.call((options) =>
      this.clients.mission["assessment.submit"](
        {
          params: { node_id: nodeId },
          query: {},
          body: { ...body, ...this.context() },
        },
        options,
      ),
    );
  }

  async requestActions() {
    const answer = await this.call((options) =>
      this.clients.worker["action.request"](
        {
          params: { execution_id: this.claim.execution_id },
          query: {},
          body: null,
        },
        options,
      ),
    );
    return answer.items;
  }

  async release(
    furtherWork: boolean,
    budgetEnd: BudgetLimit | null = null,
  ): Promise<ExecutionEnd> {
    assert.ok(budgetEnd === null || furtherWork);
    const stop: ReleaseStop | null =
      budgetEnd === null
        ? null
        : {
            reason: ExecutionStopReason.BudgetEnd,
            code: budgetEnd,
            cause: stopCauseOf(ExecutionStopReason.BudgetEnd, budgetEnd, null, {
              git_step: null,
              git_failure: null,
              verification_timed_out: this.verificationTimedOut,
            }),
          };
    await this.settleCredentials();
    this.closeTraces(SpanStatus.Ok);
    await this.spans.flush(TELEMETRY_FLUSH_MS);
    await this.call(async (options) => {
      const result = await this.clients.scheduler.executionRelease(
        {
          params: { execution_id: this.claim.execution_id },
          query: {},
          body: { further_work: furtherWork, stop },
        },
        options,
      );
      if (result.type !== OperationResultType.Indeterminate) return result;
      const claim = await this.call((readOptions) =>
        this.clients.scheduler.claimGet(
          {
            params: { execution_id: this.claim.execution_id },
            query: {},
            body: null,
          },
          readOptions,
        ),
      );
      if (claim.claim_state !== ClaimState.Finished)
        return this.stop(EndReason.OperationFailed);
      return {
        type: OperationResultType.Completed,
        status: 200,
        data: {
          execution_id: this.claim.execution_id,
          ended_at: claim.ended_at!,
        },
      };
    });
    return stop === null
      ? { kind: ExecutionEndKind.Released, furtherWork }
      : { kind: ExecutionEndKind.Released, furtherWork, stop };
  }

  private async settleCredentialsForStop(): Promise<ExecutionEnd | null> {
    try {
      this.settlement ??= this.credentials.release();
      await this.settlement;
      return null;
    } catch (error) {
      if (!endsExecution(error)) throw error;
      return {
        kind: ExecutionEndKind.Ended,
        reason: EndReason.Revoked,
        code: error.code,
      };
    }
  }

  private async indeterminateStopRelease(
    stop: ReleaseStop,
    context: CancellationContext,
  ): Promise<ExecutionEnd | null> {
    const claim = await this.clients.scheduler.claimGet(
      {
        params: { execution_id: this.claim.execution_id },
        query: {},
        body: null,
      },
      { context, idempotencyKey: createIdempotencyKey() },
    );
    if (
      claim.type === OperationResultType.Completed &&
      claim.data.claim_state === ClaimState.Finished &&
      claim.data.stop !== null
    )
      return { kind: ExecutionEndKind.Released, furtherWork: true, stop };
    if (claim.type === OperationResultType.Failure && isExecutionEnd(claim))
      return {
        kind: ExecutionEndKind.Ended,
        reason: EndReason.Revoked,
        code: claim.error.error.code,
      };
    return null;
  }

  private async stopReleaseEnd(
    stop: ReleaseStop,
    context: CancellationContext,
  ): Promise<ExecutionEnd | null> {
    this.closeTraces(SpanStatus.Error);
    await this.spans.flush(TELEMETRY_FLUSH_MS);
    const result = await this.clients.scheduler.executionRelease(
      {
        params: { execution_id: this.claim.execution_id },
        query: {},
        body: { further_work: true, stop },
      },
      { context, idempotencyKey: createIdempotencyKey() },
    );
    if (result.type === OperationResultType.Indeterminate) {
      const resolved = await this.indeterminateStopRelease(stop, context);
      if (resolved !== null) return resolved;
    }
    if (result.type === OperationResultType.Completed)
      return { kind: ExecutionEndKind.Released, furtherWork: true, stop };
    if (!isExecutionEnd(result)) return null;
    return {
      kind: ExecutionEndKind.Ended,
      reason: EndReason.Revoked,
      code:
        result.type === OperationResultType.Failure
          ? result.error.error.code
          : null,
    };
  }

  async releaseStop(stopped: ExecutionStop): Promise<ExecutionEnd> {
    const reason = stopped.reason;
    assert.ok(reason !== EndReason.Revoked);
    const stop: ReleaseStop = {
      reason,
      code: stopped.code,
      ...(stopped.detail === null ? {} : { detail: stopped.detail }),
      cause: stopped.cause ?? unattributed([]),
    };
    const context = this.cleanupContext();
    try {
      const revoked = await this.settleCredentialsForStop();
      if (revoked !== null) return revoked;
      const ended = await this.stopReleaseEnd(stop, context);
      if (ended !== null) return ended;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    } finally {
      context.cancel();
    }
    return {
      kind: ExecutionEndKind.Ended,
      reason: stopped.reason,
      code: stopped.code,
      ...(stopped.detail === null ? {} : { detail: stopped.detail }),
    };
  }
}
