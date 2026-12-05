import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { OperationError } from "../kernel/errors.ts";
import { HttpStatus } from "../kernel/http.ts";
import { ExecutionEnd } from "../tracking/contract.ts";
import { executionTrace, executionTransition } from "./telemetry.ts";
import { test, type TestContext } from "node:test";
import pino from "pino";
import { background } from "../kernel/context.ts";
import { createIdentity } from "../kernel/identity.ts";
import { testMachineIdentity } from "../kernel/test-identity.ts";
import {
  attributed,
  CauseCategory,
  CauseSubcategory,
  unattributed,
} from "../kernel/cause.ts";
import type { CallerContext } from "../kernel/operation.ts";
import {
  executionFixture,
  FIXTURE_DEADLINE,
  FIXTURE_NOW,
  schedulerHarness,
  transitionFixture,
} from "./test-support.ts";
import {
  claimStateOf,
  insertExecution,
  readExecution,
} from "./execution-store.ts";
import type { Dependencies } from "./service.ts";
import {
  BudgetLimit,
  ClaimIntent,
  ClaimState,
  EnvironmentFailure,
  ExecutionStopReason,
  type ReleaseStop,
  schedulerOperations,
  TransitionRule,
} from "./contract.ts";
import {
  consecutiveFailures,
  EXECUTION_NOT_RUNNING,
  heldUntil,
} from "./settlement.ts";
import { RepositoryErrorCode } from "../repository/contract.ts";
import { DEFAULT_STOP_BACKOFF_SECONDS } from "./config.ts";
import { EXECUTION_RELEASED, STOP_UNORDERED } from "./release.ts";

const WAKE_CALL_COUNT = 1;
const HOOK_FAILURE = "hook failed";
const TELEMETRY_RECORDS = 2;
const NO_STALLS = 0;
const NO_FAILURES = 0;
const NO_CALLS = 0;
const STOPPED_CALL = "stopped";
const FAILURE_CALL = "failure";
const PAUSED_STATE = "Paused";
const ONE_CALL = 1;
const PRIOR_STALLS = 2;
const FAILURE_LIMIT = 3;
const PRIOR_FAILURES = 2;
const NOT_REPEATED = { repeated: false };
const OTHER_ATTEMPT = 2;
const CURRENT_STALL = 1;
const FIRST_FAILURE = 1;
const SECOND_FAILURE = 2;
const MILLISECONDS_PER_SECOND = 1000;
const FIRST_HOLD_END =
  FIXTURE_NOW + DEFAULT_STOP_BACKOFF_SECONDS * MILLISECONDS_PER_SECOND;
const FIRST_FAILURE_WITHOUT_JOB = {
  failure_count: FIRST_FAILURE,
  available_at: null,
};
const STOP: ReleaseStop = {
  reason: ExecutionStopReason.JudgementInvalid,
  code: null,
};
const BUDGET_END: ReleaseStop = {
  reason: ExecutionStopReason.BudgetEnd,
  code: BudgetLimit.Turns,
};
function harness(t: TestContext) {
  const h = schedulerHarness(t);
  const row = executionFixture();
  h.store.transaction((tx) => insertExecution(tx, row));
  const caller: CallerContext = {
    context: background,
    requestId: createIdentity("request"),
    execution: {
      executionId: row.execution_id,
      projectId: row.project_id,
      nodeId: row.node_id,
      attempt: row.attempt,
      pinnedRevision: row.pinned_revision,
      nodeBranch: `kanthord/${row.node_id}`,
      runtimeIdentity: row.runtime_identity,
      workerBindingId: row.worker_binding_id,
    },
    commit: (write) => h.store.transaction(write),
  };
  const release = (furtherWork = false, stop?: ReleaseStop) =>
    h.invoke(
      "executionRelease",
      {
        params: { execution_id: row.execution_id },
        query: {},
        body: {
          further_work: furtherWork,
          ...(stop && { stop }),
        },
      },
      caller,
    );
  const read = () =>
    h.store.transaction((tx) => readExecution(tx, row.execution_id)!);
  return { ...h, row, caller, release, read };
}

test("release routes once, ends at the transaction reading and wakes after commit", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const wakes: string[] = [];
  t.mock.method(h.service, "wake", (projectId: string) => {
    assert.equal(h.read().ended_at, FIXTURE_NOW);
    wakes.push(projectId);
  });
  assert.deepEqual(await h.release(true), {
    execution_id: h.row.execution_id,
    ended_at: FIXTURE_NOW,
  });
  await assert.rejects(h.release(), { code: EXECUTION_NOT_RUNNING });
  assert.equal(h.calls.length, WAKE_CALL_COUNT);
  assert.deepEqual(h.calls[0]!.arguments.slice(1), [
    {
      execution_id: h.row.execution_id,
      node_id: h.row.node_id,
      attempt: h.row.attempt,
    },
    true,
    NO_STALLS,
    FIXTURE_NOW,
  ]);
  assert.deepEqual(wakes, [h.row.project_id]);
});

test("a budget-end release routes the count of consecutive budget ends and stores its stop", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  h.store.transaction((tx) => {
    for (let index = 0; index < PRIOR_STALLS; index++) {
      const prior = executionFixture({
        node_id: h.row.node_id,
        project_id: h.row.project_id,
        attempt: h.row.attempt,
        ended_at: FIXTURE_NOW,
        stop: BUDGET_END,
      });
      insertExecution(tx, prior);
    }
  });
  await h.release(true, BUDGET_END);
  assert.equal(h.calls.length, WAKE_CALL_COUNT);
  assert.equal(h.calls[0]!.arguments[3], PRIOR_STALLS + CURRENT_STALL);
  assert.deepEqual(h.read().stop, BUDGET_END);
});

test("a budget end is no failure and resets the failure count", (t) => {
  const h = harness(t);
  const countAfter = (stops: ReleaseStop[]) =>
    h.store.transaction((tx) => {
      for (const stop of stops)
        insertExecution(
          tx,
          executionFixture({
            node_id: h.row.node_id,
            project_id: h.row.project_id,
            attempt: h.row.attempt,
            ended_at: FIXTURE_NOW,
            stop,
          }),
        );
      return consecutiveFailures(tx, h.row);
    });
  assert.equal(countAfter([STOP, BUDGET_END]), FIRST_FAILURE);
  assert.equal(countAfter([STOP]), SECOND_FAILURE);
});

test("Mission refusal rolls back all release writes and sends no wake", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const failure = new Error("Mission refused release");
  h.dependencies.transitions.release = (tx) => {
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0);
    throw failure;
  };
  const wake = t.mock.method(h.service, "wake");
  await assert.rejects(h.release(), failure);
  assert.equal(h.read().ended_at, null);
  assert.deepEqual(
    h.store.database.prepare("SELECT * FROM scheduler_job").all(),
    [],
  );
  assert.deepEqual(wake.mock.calls, []);
});

test("expiry equality, loss and revocation refuse release without routing", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_DEADLINE);
  await assert.rejects(h.release(), { code: EXECUTION_NOT_RUNNING });
  assert.equal(claimStateOf(h.read(), FIXTURE_DEADLINE), ClaimState.Lost);
  h.store.transaction((tx) =>
    h.service.settle(tx, h.row.node_id, FIXTURE_DEADLINE),
  );
  await assert.rejects(h.release(), { code: EXECUTION_NOT_RUNNING });
  const revoked = harness(t);
  revoked.store.transaction((tx) =>
    revoked.service.revoke(tx, revoked.row.node_id, FIXTURE_NOW),
  );
  await assert.rejects(revoked.release(), { code: EXECUTION_NOT_RUNNING });
  assert.deepEqual(revoked.calls, []);
  assert.equal(h.calls.length, WAKE_CALL_COUNT);
});

test("a release begun before expiry remains finished when commit ends after expiry", async (t) => {
  const h = harness(t);
  let now = FIXTURE_DEADLINE - 1;
  const started = now;
  t.mock.method(Date, "now", () => now);
  h.dependencies.transitions.release = () => {
    now = FIXTURE_DEADLINE + 1;
    return transitionFixture();
  };
  assert.deepEqual(await h.release(), {
    execution_id: h.row.execution_id,
    ended_at: started,
  });
  assert.equal(claimStateOf(h.read(), now), ClaimState.Finished);
});

test("a release with a stop stores the stop and routes the failure count", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const wake = t.mock.method(h.service, "wake");
  assert.deepEqual(await h.release(true, STOP), {
    execution_id: h.row.execution_id,
    ended_at: FIXTURE_NOW,
  });
  assert.deepEqual(h.read().stop, STOP);
  assert.equal(claimStateOf(h.read(), FIXTURE_NOW), ClaimState.Finished);
  assert.deepEqual(h.telemetry, [
    {
      method: "executionEnded",
      arguments: [
        {
          trace: executionTrace(h.row),
          ended_at: FIXTURE_NOW,
          end: ExecutionEnd.Finished,
          revoke_cause: null,
          stop: STOP,
          cause: unattributed([]),
        },
      ],
    },
    {
      method: "executionTransition",
      arguments: [
        executionTrace(h.row),
        executionTransition(
          transitionFixture(),
          FIXTURE_NOW,
          FIRST_FAILURE_WITHOUT_JOB,
        ),
      ],
    },
  ]);
  assert.deepEqual(
    h.calls.map((call) => [call.method, ...call.arguments.slice(1)]),
    [["failure", h.row.node_id, FIRST_FAILURE, FIXTURE_NOW, NOT_REPEATED]],
  );
  assert.equal(wake.mock.callCount(), WAKE_CALL_COUNT);
});

test("a release stores the cause detail of its stop and hands it to telemetry", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const stop: ReleaseStop = { ...STOP, detail: "Cannot find module" };
  await h.release(true, stop);
  assert.deepEqual(h.read().stop, stop);
  assert.deepEqual(h.telemetry, [
    {
      method: "executionEnded",
      arguments: [
        {
          trace: executionTrace(h.row),
          ended_at: FIXTURE_NOW,
          end: ExecutionEnd.Finished,
          revoke_cause: null,
          stop,
          cause: unattributed([]),
        },
      ],
    },
    {
      method: "executionTransition",
      arguments: [
        executionTrace(h.row),
        executionTransition(
          transitionFixture(),
          FIXTURE_NOW,
          FIRST_FAILURE_WITHOUT_JOB,
        ),
      ],
    },
  ]);
});

test("a refused release writes no transition span", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  h.dependencies.transitions.release = () => {
    throw new Error("Mission refused release");
  };
  await assert.rejects(h.release());
  assert.deepEqual(h.telemetry, []);
});

test("a release with a stop cause stores the cause with its stop", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const cause = attributed(CauseCategory.Model, CauseSubcategory.NoProgress);
  await h.release(true, { ...STOP, cause });
  assert.deepEqual(h.read().stop, { ...STOP, cause });
  const machine = {
    clientId: createIdentity("client_identity"),
    name: "worker",
    projectId: h.row.project_id,
    resourceIdentity: h.row.resource_identity,
    issuedAt: FIXTURE_NOW,
  };
  const claimed = await h.invoke(
    "claimGet",
    { params: { execution_id: h.row.execution_id }, query: {}, body: null },
    {
      ...h.caller,
      identity: testMachineIdentity(machine, "machine", h.row.runtime_identity),
    },
  );
  assert.deepEqual(claimed.stop, { ...STOP, cause });
});

test("the release input refuses a stop with no further work", () => {
  const input = schedulerOperations.executionRelease.input;
  const params = { execution_id: createIdentity("execution") };
  assert.equal(
    input.safeParse({
      params,
      query: {},
      body: { further_work: false, stop: STOP },
    }).success,
    false,
  );
  assert.equal(
    input.safeParse({
      params,
      query: {},
      body: { further_work: true, stop: { reason: "unknown", code: null } },
    }).success,
    false,
  );
  for (const stop of [
    { reason: ExecutionStopReason.BudgetEnd, code: null },
    { reason: ExecutionStopReason.OperationFailed, code: BudgetLimit.Turns },
  ])
    assert.equal(
      input.safeParse({ params, query: {}, body: { further_work: true, stop } })
        .success,
      false,
    );
  assert.deepEqual(
    input.parse({ params, query: {}, body: { further_work: false } }).body,
    { further_work: false, stop: null },
  );
});

test("the stop backoff doubles with each consecutive failure and holds no job without a failure", () => {
  const base = DEFAULT_STOP_BACKOFF_SECONDS * 1000;
  assert.equal(heldUntil(0, FIXTURE_NOW, DEFAULT_STOP_BACKOFF_SECONDS), null);
  assert.equal(
    heldUntil(FIRST_FAILURE, FIXTURE_NOW, DEFAULT_STOP_BACKOFF_SECONDS),
    FIXTURE_NOW + base,
  );
  assert.equal(
    heldUntil(SECOND_FAILURE, FIXTURE_NOW, DEFAULT_STOP_BACKOFF_SECONDS),
    FIXTURE_NOW + 2 * base,
  );
});

test("a release with a stop holds the job of the node until the stop backoff ends", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  h.dependencies.transitions.failure = (tx, nodeId) => {
    h.service.insert(tx, nodeId, h.row.project_id, 0);
    return transitionFixture();
  };
  await h.release(true, STOP);
  const job = h.store.transaction(
    (tx) =>
      tx.database
        .prepare("SELECT available_at FROM scheduler_job WHERE node_id = ?")
        .get(h.row.node_id) as { available_at: number | null },
  );
  assert.equal(job.available_at, FIRST_HOLD_END);
  assert.deepEqual(
    h.telemetry[1]!.arguments[1],
    executionTransition(transitionFixture(), FIXTURE_NOW, {
      failure_count: FIRST_FAILURE,
      available_at: FIRST_HOLD_END,
    }),
  );
});

test("a stop at the failure limit that pauses the node writes no hold end", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const paused = transitionFixture({
    to: "Paused",
    rule: TransitionRule.FailureLimit,
    count: FIRST_FAILURE,
    limit: FIRST_FAILURE,
  });
  h.store.transaction((tx) =>
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0),
  );
  h.dependencies.transitions.failure = (tx, nodeId) => {
    tx.database
      .prepare("DELETE FROM scheduler_job WHERE node_id = ?")
      .run(nodeId);
    return paused;
  };
  await h.release(true, STOP);
  assert.deepEqual(
    h.telemetry[1]!.arguments[1],
    executionTransition(paused, FIXTURE_NOW, FIRST_FAILURE_WITHOUT_JOB),
  );
});

const WORKER_STOPPED: ReleaseStop = {
  reason: ExecutionStopReason.WorkerStopped,
  code: null,
};
const INSTANCE_ARCHIVED: ReleaseStop = {
  reason: ExecutionStopReason.InstanceArchived,
  code: null,
};

test("a worker_stopped release calls stopped, not failure, and sets no hold", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  h.store.transaction((tx) => {
    for (let index = 0; index < FAILURE_LIMIT; index++)
      insertExecution(
        tx,
        executionFixture({
          node_id: h.row.node_id,
          project_id: h.row.project_id,
          attempt: h.row.attempt,
          ended_at: FIXTURE_NOW,
          stop: STOP,
        }),
      );
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0);
  });
  await h.release(true, WORKER_STOPPED);
  assert.deepEqual(
    h.calls.map((call) => call.method),
    [STOPPED_CALL],
  );
  assert.deepEqual(h.calls[0]!.arguments.slice(1), [
    h.row.node_id,
    FIXTURE_NOW,
  ]);
  assert.deepEqual(h.read().stop, WORKER_STOPPED);
  const job = h.store.transaction(
    (tx) =>
      tx.database
        .prepare("SELECT available_at FROM scheduler_job WHERE node_id = ?")
        .get(h.row.node_id) as { available_at: number | null },
  );
  assert.equal(job.available_at, null);
});

const HOST_FAULT: ReleaseStop = {
  reason: ExecutionStopReason.OperationFailed,
  code: RepositoryErrorCode.GitFailed,
  detail: "ssh: connect to host github.com port 22: Operation timed out",
  cause: attributed(CauseCategory.Infrastructure, CauseSubcategory.Network),
};

function jobAvailableAt(h: ReturnType<typeof harness>) {
  return h.store.transaction(
    (tx) =>
      (
        tx.database
          .prepare("SELECT available_at FROM scheduler_job WHERE node_id = ?")
          .get(h.row.node_id) as { available_at: number | null }
      ).available_at,
  );
}

test("a host-fault release moves the node to Available and holds the job for the stop backoff", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  h.store.transaction((tx) =>
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0),
  );
  await h.release(true, HOST_FAULT);
  assert.deepEqual(
    h.calls.map((call) => call.method),
    [STOPPED_CALL],
  );
  assert.deepEqual(h.read().stop, HOST_FAULT);
  assert.equal(jobAvailableAt(h), FIRST_HOLD_END);
  assert.deepEqual(
    h.telemetry[1]!.arguments[1],
    executionTransition(transitionFixture(), FIXTURE_NOW, {
      failure_count: NO_FAILURES,
      available_at: FIRST_HOLD_END,
    }),
  );
});

test("a host-fault release at failure count 2 of 3 does not pause the node", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  h.store.transaction((tx) => {
    for (let index = 0; index < PRIOR_FAILURES; index++)
      insertExecution(
        tx,
        executionFixture({
          node_id: h.row.node_id,
          project_id: h.row.project_id,
          attempt: h.row.attempt,
          ended_at: FIXTURE_NOW,
          stop: STOP,
        }),
      );
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0);
  });
  await h.release(true, HOST_FAULT);
  assert.deepEqual(
    h.calls.map((call) => call.method),
    [STOPPED_CALL],
  );
  const transition = h.telemetry[1]!.arguments[1] as ReturnType<
    typeof executionTransition
  >;
  assert.equal(transition.to, transitionFixture().to);
  assert.equal(transition.failure_count, PRIOR_FAILURES);
  assert.equal(jobAvailableAt(h), FIRST_HOLD_END);
});

const SAME_DETAIL = "download failed";
const AFFECTED_INVALID: ReleaseStop = {
  reason: ExecutionStopReason.EnvironmentFailed,
  code: EnvironmentFailure.AffectedInvalid,
  detail: SAME_DETAIL,
};
const NO_PROGRESS: ReleaseStop = {
  reason: ExecutionStopReason.NoProgress,
  code: null,
  detail: SAME_DETAIL,
};

function repeatHarness(t: TestContext, earlier: ReleaseStop, attempt?: number) {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  const recorded = h.dependencies.transitions.failure;
  h.dependencies.transitions.failure = (tx, nodeId, count, now, options) => {
    recorded(tx, nodeId, count, now, options);
    return options.repeated
      ? transitionFixture({
          to: "Paused",
          rule: TransitionRule.RepeatedStop,
          count: null,
          limit: null,
        })
      : transitionFixture();
  };
  h.store.transaction((tx) => {
    insertExecution(
      tx,
      executionFixture({
        node_id: h.row.node_id,
        project_id: h.row.project_id,
        attempt: attempt ?? h.row.attempt,
        ended_at: FIXTURE_NOW,
        stop: earlier,
      }),
    );
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0);
  });
  const failureCalls = () =>
    h.calls
      .filter((call) => call.method === FAILURE_CALL)
      .map((call) => call.arguments.slice(1));
  const transition = () =>
    h.telemetry[1]!.arguments[1] as ReturnType<typeof executionTransition>;
  return { ...h, failureCalls, transition };
}

for (const stop of [AFFECTED_INVALID, NO_PROGRESS]) {
  test(`a second ${stop.reason} release with the same detail in one attempt pauses the node with repeated_stop`, async (t) => {
    const h = repeatHarness(t, stop);
    await h.release(true, stop);
    assert.deepEqual(h.failureCalls(), [
      [h.row.node_id, SECOND_FAILURE, FIXTURE_NOW, { repeated: true }],
    ]);
    assert.equal(h.transition().to, PAUSED_STATE);
    assert.equal(h.transition().rule, TransitionRule.RepeatedStop);
    assert.equal(h.transition().count, null);
    assert.equal(h.transition().limit, null);
  });
}

test("two base_failed releases that differ only in output_tail pause the node with repeated_stop", async (t) => {
  const base = { command: "pnpm test", exit_code: 1, last_line: "boom" };
  const stop = (outputTail: string): ReleaseStop => ({
    reason: ExecutionStopReason.EnvironmentFailed,
    code: EnvironmentFailure.BaseFailed,
    detail: JSON.stringify({ ...base, output_tail: outputTail }),
  });
  const h = repeatHarness(t, stop("first run\nboom"));
  await h.release(true, stop("second run\nboom"));
  assert.deepEqual(h.failureCalls(), [
    [h.row.node_id, NO_FAILURES, FIXTURE_NOW, { repeated: true }],
  ]);
  assert.equal(h.transition().to, PAUSED_STATE);
  assert.equal(h.transition().rule, TransitionRule.RepeatedStop);
});

test("two stops with another detail follow the failure count", async (t) => {
  const h = repeatHarness(t, AFFECTED_INVALID);
  await h.release(true, { ...AFFECTED_INVALID, detail: "another detail" });
  assert.deepEqual(h.failureCalls(), [
    [h.row.node_id, SECOND_FAILURE, FIXTURE_NOW, NOT_REPEATED],
  ]);
  assert.equal(h.transition().rule, TransitionRule.None);
});

test("a stop that repeats the stop of another attempt does not pause the node", async (t) => {
  const h = repeatHarness(t, AFFECTED_INVALID, OTHER_ATTEMPT);
  await h.release(true, AFFECTED_INVALID);
  assert.deepEqual(h.failureCalls(), [
    [h.row.node_id, FIRST_FAILURE, FIXTURE_NOW, NOT_REPEATED],
  ]);
  assert.equal(h.transition().rule, TransitionRule.None);
});

test("a second host-fault release with the same detail in one attempt pauses the node and counts no failure", async (t) => {
  const h = repeatHarness(t, HOST_FAULT);
  await h.release(true, HOST_FAULT);
  assert.deepEqual(h.failureCalls(), [
    [h.row.node_id, NO_FAILURES, FIXTURE_NOW, { repeated: true }],
  ]);
  assert.equal(h.transition().to, PAUSED_STATE);
  assert.equal(h.transition().rule, TransitionRule.RepeatedStop);
});

test("an instance_archived release refuses with stop_unordered and writes nothing", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const wake = t.mock.method(h.service, "wake", () => {});
  await assert.rejects(
    h.release(true, INSTANCE_ARCHIVED),
    (error: unknown) =>
      error instanceof OperationError &&
      error.status === HttpStatus.Conflict &&
      error.code === STOP_UNORDERED &&
      isDeepStrictEqual(error.details, {
        execution_id: h.row.execution_id,
        reason: ExecutionStopReason.InstanceArchived,
      }),
  );
  assert.equal(h.read().ended_at, null);
  assert.equal(h.calls.length, NO_CALLS);
  assert.equal(h.telemetry.length, NO_CALLS);
  assert.equal(wake.mock.callCount(), NO_CALLS);
});

test("an instance_lost release refuses with stop_unordered and writes nothing", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const wake = t.mock.method(h.service, "wake", () => {});
  await assert.rejects(
    h.release(true, {
      reason: ExecutionStopReason.InstanceLost,
      code: null,
    }),
    (error: unknown) =>
      error instanceof OperationError &&
      error.status === HttpStatus.Conflict &&
      error.code === STOP_UNORDERED &&
      isDeepStrictEqual(error.details, {
        execution_id: h.row.execution_id,
        reason: ExecutionStopReason.InstanceLost,
      }),
  );
  assert.equal(h.read().ended_at, null);
  assert.equal(h.calls.length, NO_CALLS);
  assert.equal(h.telemetry.length, NO_CALLS);
  assert.equal(wake.mock.callCount(), NO_CALLS);
});

test("executionReleased runs after the commit with the execution id and the stop", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  const hooked: { ended: number | null; arguments: unknown[] }[] = [];
  h.dependencies.stopOrderOf = () => ExecutionStopReason.InstanceArchived;
  h.dependencies.executionReleased = (...args) => {
    hooked.push({ ended: h.read().ended_at, arguments: args });
  };
  await h.release(true, INSTANCE_ARCHIVED);
  assert.deepEqual(hooked, [
    {
      ended: FIXTURE_NOW,
      arguments: [h.row.execution_id, INSTANCE_ARCHIVED],
    },
  ]);
  assert.deepEqual(
    h.telemetry.map((entry) => entry.method),
    ["executionEnded", "executionTransition"],
  );
});

test("an executionReleased that throws is logged and the release answers its result", async (t) => {
  const lines: string[] = [];
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const wake = t.mock.method(h.service, "wake", () => {});
  h.dependencies.logger = pino(
    { level: "info" },
    { write: (line) => lines.push(line) },
  );
  h.dependencies.executionReleased = () => {
    throw new Error(HOOK_FAILURE);
  };
  assert.deepEqual(await h.release(true), {
    execution_id: h.row.execution_id,
    ended_at: FIXTURE_NOW,
  });
  const records = lines
    .map((line) => JSON.parse(line))
    .filter((record) => record.msg !== EXECUTION_RELEASED);
  assert.equal(records.length, ONE_CALL);
  assert.equal(records[0].execution_id, h.row.execution_id);
  assert.equal(records[0].err.message, HOOK_FAILURE);
  assert.equal(h.telemetry.length, TELEMETRY_RECORDS);
  assert.equal(wake.mock.callCount(), ONE_CALL);
});

function releaseRecords(h: ReturnType<typeof harness>) {
  const lines: string[] = [];
  h.dependencies.logger = pino(
    { level: "info" },
    { write: (line) => lines.push(line) },
  );
  return () =>
    lines
      .map((line) => JSON.parse(line))
      .filter((record) => record.msg === EXECUTION_RELEASED);
}

test("a no_progress release writes one released record with its reason and cause", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  const records = releaseRecords(h);
  const cause = attributed(CauseCategory.Model, CauseSubcategory.NoProgress);
  await h.release(true, {
    reason: ExecutionStopReason.NoProgress,
    code: null,
    cause,
  });
  const [record, ...others] = records();
  assert.equal(others.length, NO_CALLS);
  assert.equal(record.execution_id, h.row.execution_id);
  assert.equal(record.node_id, h.row.node_id);
  assert.equal(record.attempt, h.row.attempt);
  assert.equal(record.further_work, true);
  assert.equal(record.stop_reason, ExecutionStopReason.NoProgress);
  assert.equal(record.stop_code, null);
  assert.deepEqual(record.cause, JSON.parse(JSON.stringify(cause)));
});

test("a progress release with no stop writes one released record with a null reason", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  const records = releaseRecords(h);
  await h.release(true);
  const [record, ...others] = records();
  assert.equal(others.length, NO_CALLS);
  assert.equal(record.further_work, true);
  assert.equal(record.stop_reason, null);
  assert.equal(record.stop_code, null);
  assert.equal(record.cause, null);
});

test("the released record holds no detail of the stop", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  const records = releaseRecords(h);
  const detail = "secret command output";
  await h.release(true, { ...STOP, detail });
  const [record] = records();
  assert.equal("detail" in record, false);
  assert.equal(JSON.stringify(record).includes(detail), false);
});

const API = "repository:github:acme/api";
const WEB = "repository:github:acme/web";
const APP_DIGEST = "sha256:aaaa";
const WEB_DIGEST = "sha256:bbbb";
const ENVIRONMENT_STOP: ReleaseStop = {
  reason: ExecutionStopReason.EnvironmentFailed,
  code: EnvironmentFailure.SetupFailed,
};

function environmentHarness(t: TestContext) {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  const events: string[] = [];
  const failed: Parameters<
    Dependencies["environments"]["environmentFailed"]
  >[0][] = [];
  let committed = false;
  h.caller.commit = (write) => {
    const result = h.store.transaction(write);
    committed = true;
    events.push("commit");
    return result;
  };
  h.dependencies.facts.claimFacts = () => ({
    intent: ClaimIntent.Implement,
    tags: [],
    repositories: [API, WEB],
  });
  h.dependencies.environments.environmentFailed = (input) => {
    assert.equal(committed, true);
    events.push("environmentFailed");
    failed.push(input);
  };
  t.mock.method(h.service, "wake", () => events.push("wake"));
  return { ...h, events, failed };
}

test("an environment_failed release calls environmentFailed once after the commit and before the wake", async (t) => {
  const h = environmentHarness(t);
  const detail = JSON.stringify({
    command: "pnpm install",
    exit_code: 1,
    digests: { [API]: APP_DIGEST, [WEB]: WEB_DIGEST },
  });
  const stop: ReleaseStop = { ...ENVIRONMENT_STOP, detail };
  await h.release(true, stop);
  assert.deepEqual(h.events, ["commit", "environmentFailed", "wake"]);
  assert.deepEqual(h.failed, [
    {
      project_id: h.row.project_id,
      execution_id: h.row.execution_id,
      resource_identities: [API, WEB],
      digests: { [API]: APP_DIGEST, [WEB]: WEB_DIGEST },
      stop: { code: EnvironmentFailure.SetupFailed, detail },
    },
  ]);
});

for (const detail of [
  "setup failed",
  JSON.stringify({ digests: { [API]: 1 } }),
]) {
  test(`a stop detail of ${detail} passes empty digests`, async (t) => {
    const h = environmentHarness(t);
    await h.release(true, { ...ENVIRONMENT_STOP, detail });
    assert.equal(h.failed.length, ONE_CALL);
    assert.deepEqual(h.failed[0]!.digests, {});
    assert.equal(h.failed[0]!.stop.detail, detail);
  });
}

const DIGEST_STOP: ReleaseStop = {
  ...ENVIRONMENT_STOP,
  detail: JSON.stringify({ digests: { [API]: APP_DIGEST } }),
};

test("an environment_failed release with digests neither counts a failure nor holds the job", async (t) => {
  const h = environmentHarness(t);
  await h.release(true, DIGEST_STOP);
  assert.deepEqual(
    h.telemetry[1]!.arguments[1],
    executionTransition(transitionFixture(), FIXTURE_NOW, {
      failure_count: NO_FAILURES,
      available_at: null,
    }),
  );
  assert.deepEqual(
    h.calls.map((call) => [call.method, ...call.arguments.slice(1)]),
    [["failure", h.row.node_id, NO_FAILURES, FIXTURE_NOW, NOT_REPEATED]],
  );
  assert.deepEqual(
    h.store.database.prepare("SELECT * FROM scheduler_job").all(),
    [],
  );
});

test("an environment_failed release without digests counts a failure", async (t) => {
  const h = environmentHarness(t);
  await h.release(true, ENVIRONMENT_STOP);
  assert.deepEqual(
    h.calls.map((call) => [call.method, ...call.arguments.slice(1)]),
    [["failure", h.row.node_id, FIRST_FAILURE, FIXTURE_NOW, NOT_REPEATED]],
  );
});

test("a base_failed release counts no failure and calls environmentFailed never", async (t) => {
  const h = environmentHarness(t);
  await h.release(true, {
    ...ENVIRONMENT_STOP,
    code: EnvironmentFailure.BaseFailed,
    detail: JSON.stringify({ command: "false", exit_code: 1 }),
  });
  assert.deepEqual(h.failed, []);
  assert.deepEqual(h.events, ["commit", "wake"]);
  assert.deepEqual(
    h.calls.map((call) => [call.method, ...call.arguments.slice(1)]),
    [["failure", h.row.node_id, NO_FAILURES, FIXTURE_NOW, NOT_REPEATED]],
  );
});

test("a release that fails in its transaction calls environmentFailed never", async (t) => {
  const h = environmentHarness(t);
  const failure = new Error("Mission refused failure");
  h.dependencies.transitions.failure = () => {
    throw failure;
  };
  await assert.rejects(h.release(true, ENVIRONMENT_STOP), failure);
  assert.deepEqual(h.failed, []);
  assert.deepEqual(h.events, []);
  assert.equal(h.read().ended_at, null);
});

const HUMAN_PAUSED: ReleaseStop = {
  reason: ExecutionStopReason.HumanPaused,
  code: null,
};

test("a human_paused release with an order calls stopped, counts no failure and sets no hold", async (t) => {
  const h = harness(t);
  t.mock.method(Date, "now", () => FIXTURE_NOW);
  t.mock.method(h.service, "wake", () => {});
  h.store.transaction((tx) =>
    h.service.insert(tx, h.row.node_id, h.row.project_id, 0),
  );
  h.dependencies.stopOrderOf = (executionId) =>
    executionId === h.row.execution_id ? ExecutionStopReason.HumanPaused : null;
  await h.release(true, HUMAN_PAUSED);
  assert.deepEqual(
    h.calls.map((call) => call.method),
    [STOPPED_CALL],
  );
  assert.deepEqual(h.read().stop, HUMAN_PAUSED);
  const job = h.store.transaction(
    (tx) =>
      tx.database
        .prepare("SELECT available_at FROM scheduler_job WHERE node_id = ?")
        .get(h.row.node_id) as { available_at: number | null },
  );
  assert.equal(job.available_at, null);
  const ended = h.read();
  assert.equal(
    h.store.transaction((tx) => consecutiveFailures(tx, ended, false)),
    NO_FAILURES,
  );
});
