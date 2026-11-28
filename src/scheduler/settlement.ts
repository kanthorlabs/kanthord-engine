import assert from "node:assert/strict";
import { z } from "zod";
import { CauseCategory, CauseSubcategory } from "../kernel/cause.ts";
import { OperationError } from "../kernel/errors.ts";
import { HttpStatus } from "../kernel/http.ts";
import { canonicalJSON } from "../kernel/json.ts";
import { identitySchema } from "../kernel/identity.ts";
import type { Transaction } from "../kernel/store.ts";
import {
  type EndedExecution,
  EnvironmentFailure,
  EXECUTION_NOT_RUNNING,
  type ExecutionRow,
  ExecutionStopReason,
  type FailureHold,
  type FailureOptions,
  isAdvancingStop,
  type MissionTransitions,
  type NodeTransition,
  type PauseFactsRecord,
  type Registrations,
  type ReleaseStop,
  type RevokedExecution,
  type WorkerBindings,
} from "./contract.ts";
import { executionTrace } from "./telemetry.ts";
import {
  consecutiveStalls,
  endExecution,
  readExecution,
  readLastEndedOfAttempt,
  readPreviousEndedOfAttempt,
  readUnendedOfNode,
  readUnendedOfRuntime,
  storedStop,
  storedStopOf,
} from "./execution-store.ts";
import type { SchedulerConfig } from "./config.ts";

export { EXECUTION_NOT_RUNNING };
const NO_FAILURES = 0;
const ENDING_FAILURE = 1;
const ONE_JOB = 1;
const EXPIRED = 1;
const NO_DIGESTS = 0;
const PAUSED = "Paused";
const digestsDetailSchema = z.looseObject({
  digests: z.record(z.string(), z.string()),
});
const objectDetailSchema = z.record(z.string(), z.unknown());
const OUTPUT_TAIL_FIELD = "output_tail";
const MILLISECONDS_PER_SECOND = 1000;
export interface SettlementDependencies {
  transitions: MissionTransitions;
  config: Pick<SchedulerConfig, "stop_backoff">;
}

const FIRST_BACKOFF_FAILURE = 1;
const BACKOFF_GROWTH = 2;

export function heldUntil(
  failures: number,
  now: number,
  backoffSeconds: number,
): number | null {
  assert.ok(Number.isSafeInteger(failures) && failures >= NO_FAILURES);
  if (failures < FIRST_BACKOFF_FAILURE) return null;
  const until =
    now +
    MILLISECONDS_PER_SECOND *
      backoffSeconds *
      BACKOFF_GROWTH ** (failures - FIRST_BACKOFF_FAILURE);
  assert.ok(Number.isSafeInteger(until));
  return until;
}

interface PlannedHold {
  failure_count: number;
  available_at: number;
}

function holdJob(
  tx: Transaction,
  nodeId: string,
  hold: PlannedHold,
): FailureHold {
  const held = tx.database
    .prepare("UPDATE scheduler_job SET available_at = ? WHERE node_id = ?")
    .run(hold.available_at, nodeId);
  return {
    failure_count: hold.failure_count,
    available_at: Number(held.changes) === ONE_JOB ? hold.available_at : null,
  };
}

function isPausedStay(transition: NodeTransition): boolean {
  return transition.from === PAUSED && transition.to === PAUSED;
}

export function recordFailure(
  tx: Transaction,
  dependencies: SettlementDependencies,
  nodeId: string,
  failures: number,
  now: number,
  options: FailureOptions,
): { transition: NodeTransition; hold: FailureHold } {
  const transition = dependencies.transitions.failure(
    tx,
    nodeId,
    failures,
    now,
    options,
  );
  const until = heldUntil(failures, now, dependencies.config.stop_backoff);
  if (until === null || isPausedStay(transition))
    return {
      transition,
      hold: { failure_count: failures, available_at: null },
    };
  return {
    transition,
    hold: holdJob(tx, nodeId, { failure_count: failures, available_at: until }),
  };
}

interface HostFault {
  node_id: string;
  failures: number;
  now: number;
  repeated: boolean;
}

export function recordHostFault(
  tx: Transaction,
  dependencies: SettlementDependencies,
  { node_id: nodeId, failures, now, repeated }: HostFault,
): { transition: NodeTransition; hold: FailureHold } {
  if (repeated)
    return recordFailure(tx, dependencies, nodeId, failures, now, { repeated });
  const transition = dependencies.transitions.stopped(tx, nodeId, now);
  const until = heldUntil(
    ENDING_FAILURE,
    now,
    dependencies.config.stop_backoff,
  );
  assert.ok(until !== null);
  if (isPausedStay(transition))
    return {
      transition,
      hold: { failure_count: failures, available_at: null },
    };
  return {
    transition,
    hold: holdJob(tx, nodeId, { failure_count: failures, available_at: until }),
  };
}

export function pinCredential(
  tx: Transaction,
  executionId: string,
  credentialId: string,
): void {
  assert.ok(tx.database.isTransaction);
  assert.ok(identitySchema("credential").safeParse(credentialId).success);
  const row = readExecution(tx, executionId);
  if (!row || row.ended_at !== null)
    throw new OperationError(
      HttpStatus.Conflict,
      EXECUTION_NOT_RUNNING,
      "The execution has ended.",
    );
  if (row.credentials.includes(credentialId)) return;
  tx.database
    .prepare("UPDATE scheduler_execution SET credentials = ? WHERE id = ?")
    .run(canonicalJSON([...row.credentials, credentialId]), executionId);
}

export function liveExecutionsPinning(
  tx: Transaction,
  credentialId: string,
): string[] {
  assert.ok(tx.database.isTransaction);
  assert.ok(identitySchema("credential").safeParse(credentialId).success);
  return tx.database
    .prepare(
      `SELECT id FROM scheduler_execution
    WHERE ended_at IS NULL AND EXISTS (SELECT 1 FROM json_each(credentials) WHERE value = ?) ORDER BY id`,
    )
    .all(credentialId)
    .map((row) => String(row.id));
}

export function executionAttribution(
  tx: Transaction,
  dependencies: {
    registrations: Registrations;
    bindings: WorkerBindings;
  },
  executionId: string,
) {
  assert.ok(tx.database.isTransaction);
  const row = readExecution(tx, executionId);
  if (!row) return null;
  const attribution = dependencies.registrations.clientAttributionOf(
    tx,
    row.runtime_identity,
  );
  const binding = dependencies.bindings.workerBindingOf(
    tx,
    row.project_id,
    row.resource_identity,
  );
  assert.ok(binding, "an execution retains its worker binding group");
  return {
    client_id: attribution?.client_id ?? null,
    name: attribution?.name ?? null,
    worker_name: binding.worker_name,
    trace_id: row.trace_id,
    started_at: row.created_at,
  };
}

export function digestsOf(detail: string | null): Record<string, string> {
  if (detail === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(detail);
  } catch {
    return {};
  }
  const parsed = digestsDetailSchema.safeParse(value);
  return parsed.success ? parsed.data.digests : {};
}

export const NO_FAILURE_STOPS: readonly ExecutionStopReason[] = [
  ExecutionStopReason.InstanceArchived,
  ExecutionStopReason.InstanceLost,
  ExecutionStopReason.WorkerStopped,
  ExecutionStopReason.HumanPaused,
];

export function isHostFault(stop: ReleaseStop | null): boolean {
  return (
    stop?.cause?.category === CauseCategory.Infrastructure &&
    stop.cause.subcategory === CauseSubcategory.Network
  );
}

export function countsFailure(stop: ReleaseStop | null): boolean {
  if (stop === null || stop.reason === ExecutionStopReason.BudgetEnd)
    return false;
  if (isHostFault(stop)) return false;
  if (NO_FAILURE_STOPS.includes(stop.reason)) return false;
  if (isAdvancingStop(stop)) return false;
  if (stop.code === EnvironmentFailure.BaseFailed) return false;
  return (
    stop.reason !== ExecutionStopReason.EnvironmentFailed ||
    Object.keys(digestsOf(stop.detail ?? null)).length === NO_DIGESTS
  );
}

function comparableDetail(detail: string | null): string | null {
  if (detail === null) return null;
  try {
    const parsed = objectDetailSchema.safeParse(JSON.parse(detail));
    if (!parsed.success) return detail;
    return canonicalJSON(
      Object.fromEntries(
        Object.entries(parsed.data).filter(
          ([key]) => key !== OUTPUT_TAIL_FIELD,
        ),
      ),
    );
  } catch {
    return detail;
  }
}

export function repeatsStop(
  earlier: ReleaseStop | null,
  stop: ReleaseStop | null,
): boolean {
  if (earlier === null || stop === null) return false;
  if (NO_FAILURE_STOPS.includes(stop.reason)) return false;
  if (stop.reason === ExecutionStopReason.BudgetEnd) return false;
  return (
    earlier.reason === stop.reason &&
    earlier.code === stop.code &&
    comparableDetail(earlier.detail ?? null) ===
      comparableDetail(stop.detail ?? null)
  );
}

export function consecutiveFailures(
  tx: Transaction,
  ending: ExecutionRow,
  endingCounts = true,
): number {
  assert.ok(tx.database.isTransaction);
  const rows = tx.database
    .prepare(
      `SELECT stop, ended_at >= expired_at AS expired FROM scheduler_execution
    WHERE node_id = ? AND attempt = ? AND id != ?
    AND rowid > coalesce((SELECT max(rowid) FROM scheduler_execution
      WHERE node_id = ? AND attempt = ? AND ended_at < expired_at
      AND coalesce(json_extract(stop, '$.reason'), ?) = ?), -1)`,
    )
    .all(
      ending.node_id,
      ending.attempt,
      ending.execution_id,
      ending.node_id,
      ending.attempt,
      ExecutionStopReason.BudgetEnd,
      ExecutionStopReason.BudgetEnd,
    ) as { stop: string | null; expired: number | null }[];
  const previous = rows.filter(
    (row) =>
      row.expired === EXPIRED ||
      countsFailure(
        storedStop.parse(row.stop === null ? null : JSON.parse(row.stop)),
      ),
  ).length;
  const count = previous + (endingCounts ? ENDING_FAILURE : NO_FAILURES);
  assert.ok(Number.isSafeInteger(count) && count >= NO_FAILURES);
  return count;
}

export function pauseFacts(
  tx: Transaction,
  nodeId: string,
  attempt: number,
): PauseFactsRecord {
  assert.ok(tx.database.isTransaction);
  const ending = readLastEndedOfAttempt(tx, nodeId, attempt);
  const stop = ending?.stop ?? null;
  const earlier = readPreviousEndedOfAttempt(tx, nodeId, attempt);
  return {
    consecutive_failures:
      ending === null
        ? NO_FAILURES
        : consecutiveFailures(
            tx,
            ending,
            ending.ended_at! >= ending.expired_at || countsFailure(stop),
          ),
    consecutive_stalls: consecutiveStalls(tx, nodeId, attempt),
    repeated_stop: repeatsStop(earlier?.stop ?? null, stop),
    last_stop:
      ending === null || stop === null
        ? null
        : {
            execution_id: ending.execution_id,
            reason: stop.reason,
            code: stop.code,
            detail: stop.detail ?? null,
            trace_id: ending.trace_id,
          },
  };
}

export function declareLoss(
  tx: Transaction,
  dependencies: SettlementDependencies,
  row: ExecutionRow,
  now: number,
): EndedExecution {
  assert.equal(row.ended_at, null);
  assert.ok(now >= row.expired_at);
  endExecution(tx, row.execution_id, now);
  const { transition, hold } = recordFailure(
    tx,
    dependencies,
    row.node_id,
    consecutiveFailures(tx, row),
    now,
    { repeated: false },
  );
  return {
    execution_id: row.execution_id,
    trace: executionTrace(row),
    ended_at: now,
    transition,
    hold,
  };
}
export function settleNode(
  tx: Transaction,
  dependencies: SettlementDependencies,
  nodeId: string,
  now: number,
): EndedExecution | null {
  const row = readUnendedOfNode(tx, nodeId);
  if (!row || row.expired_at > now) return null;
  return declareLoss(tx, dependencies, row, now);
}
export function settleRuntime(
  tx: Transaction,
  dependencies: SettlementDependencies,
  runtimeIdentity: string,
  now: number,
): EndedExecution | null {
  const row = readUnendedOfRuntime(tx, runtimeIdentity);
  if (!row || row.expired_at > now) return null;
  return declareLoss(tx, dependencies, row, now);
}
export function revoke(
  tx: Transaction,
  nodeId: string,
  now: number,
  stop?: ReleaseStop,
): RevokedExecution | null {
  const row = liveExecutionOf(tx, nodeId, now);
  if (!row) return null;
  endExecution(tx, row.execution_id, now, stop);
  return {
    execution_id: row.execution_id,
    trace: executionTrace(row),
    ended_at: now,
    stop: stop === undefined ? null : storedStopOf(stop),
  };
}
export function liveExecutionOf(
  tx: Transaction,
  nodeId: string,
  now: number,
): ExecutionRow | null {
  const row = readUnendedOfNode(tx, nodeId);
  return row && now < row.expired_at ? row : null;
}
export function runningExecutionOfRuntime(
  tx: Transaction,
  dependencies: SettlementDependencies,
  runtimeIdentity: string,
  now: number,
): ExecutionRow | null {
  settleRuntime(tx, dependencies, runtimeIdentity, now);
  const row = readUnendedOfRuntime(tx, runtimeIdentity);
  return row && now < row.expired_at ? row : null;
}
export function requireRunning(
  tx: Transaction,
  executionId: string,
  runtimeIdentity: string,
  now: number,
): ExecutionRow {
  const row = readExecution(tx, executionId);
  if (
    !row ||
    row.runtime_identity !== runtimeIdentity ||
    row.ended_at !== null ||
    now >= row.expired_at
  )
    throw new OperationError(
      HttpStatus.Conflict,
      EXECUTION_NOT_RUNNING,
      "The execution is not a running claim of this registration.",
    );
  assert.equal(row.execution_id, executionId);
  assert.equal(row.runtime_identity, runtimeIdentity);
  return row;
}
