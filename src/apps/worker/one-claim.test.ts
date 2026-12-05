import assert from "node:assert/strict";
import { test } from "node:test";
import { CancellationContext, type Context } from "../../kernel/context.ts";
import { Diagnostic } from "../../kernel/errors.ts";
import { WORK_PULL_WAIT_MS } from "../../scheduler/contract.ts";
import { EndReason, ExecutionEndKind } from "../../worker/unit/index.ts";
import { Backoff, BACKOFF_MAX_MS } from "./api.ts";
import type { HostOutcome } from "./execution.ts";
import {
  EXECUTION_LIVE,
  HEARTBEAT_ANSWER_MS,
  HEARTBEAT_UNAVAILABLE,
  oneClaimLoop,
  RETRY_LIMIT_MS,
  RunEnd,
  SERVER_UNAVAILABLE,
} from "./one-claim.ts";
import {
  SETUP_UNAVAILABLE,
  type WorkAnswer,
  WorkAnswerKind,
} from "./pull-loop.ts";
import { testClaim } from "./test-support.ts";

const CLAIM = testClaim();
const OTHER_CLAIM = {
  ...testClaim(),
  execution_id: "execution_01ARZ3NDEKTSV4RRFFQ69G5FAB",
};
const CLAIMED: WorkAnswer = { kind: WorkAnswerKind.Claimed, execution: CLAIM };
const NO_WORK: WorkAnswer = { kind: WorkAnswerKind.NoWork };
const RETRY: WorkAnswer = { kind: WorkAnswerKind.Retry };
const REGISTRATION_REQUIRED: WorkAnswer = {
  kind: WorkAnswerKind.RegistrationRequired,
};
const REFUSAL_CODE = "scheduler.registration.ended";
const ANSWER_INVALID = "gateway.client.answer_invalid";
const SETUP_CODE = "gateway.invocation.timeout";
const LAST_SETUP_CODE = "gateway.invocation.stopping";
const STOP_CODE = "worker.handover.decryption_failed";
const NO_PROGRESS_CODE = "worker.execution.no_progress";
const REVOKED_CODE = "scheduler.execution.not_running";
const ABOVE_PULL_WAIT_MS = WORK_PULL_WAIT_MS + 30000;
const BELOW_PULL_WAIT_MS = WORK_PULL_WAIT_MS - 30000;
const SHORT_WAIT_MS = 1000;
const GATE_WAIT_MS = 2000;
const OPEN_AFTER_MS = 1000;
const ONE_PULL = 1;
const TWO_PULLS = 2;
const NO_PULLS = 0;
const LOOP_GUARD_MS = 864000000;
const FIRST_GATE_READ = 1;
const THREE_PULLS = 3;
const PULL_EVENT = "pull";
const RELEASED: HostOutcome = {
  kind: ExecutionEndKind.Released,
  reason: null,
  code: null,
};

interface Script {
  answers?: WorkAnswer[];
  next?: () => WorkAnswer;
  outcomes?: HostOutcome[];
  pullMs?: number;
  waitMs?: number;
  gate?: (now: number) => boolean;
  drained?: () => boolean;
  answered?: Promise<void>;
  register?: () => Promise<void>;
  stopping?: CancellationContext;
  onPull?: () => void;
  onSleep?: () => void;
  onHost?: () => void;
  again?: HostOutcome[];
}

function loopOf(script: Script) {
  let clock = 0;
  const events: string[] = [];
  const stopping = script.stopping ?? new CancellationContext();
  const run = oneClaimLoop({
    pull: async () => {
      events.push("pull");
      script.onPull?.();
      clock += script.pullMs ?? 0;
      const answer = script.answers?.shift() ?? script.next?.();
      assert.ok(answer, "unexpected pull");
      return answer;
    },
    host: async (claim) => {
      events.push(`host ${claim.execution_id}`);
      script.onHost?.();
      const outcome = script.outcomes?.shift();
      assert.ok(outcome, "unexpected host");
      return outcome;
    },
    hostAgain: async (claim) => {
      events.push(`host again ${claim.execution_id}`);
      const outcome = script.again?.shift();
      assert.ok(outcome, "unexpected host again");
      return outcome;
    },
    register:
      script.register ??
      (async () => {
        events.push("register");
      }),
    gate: () => script.gate?.(clock) ?? true,
    drained: script.drained ?? (() => false),
    answered: script.answered ?? Promise.resolve(),
    stopping,
    backoff: new Backoff(),
    waitMs: script.waitMs ?? 0,
    now: () => clock,
    sleep: async (ms: number, context: Context) => {
      script.onSleep?.();
      if (!context.signal.aborted) clock += ms;
      assert.ok(clock < LOOP_GUARD_MS, "the loop has no end");
    },
  });
  return { run, events, now: () => clock, stopping };
}

function pulls(events: string[]): number {
  return events.filter((event) => event === PULL_EVENT).length;
}

test("L5-U3: the first pull goes out after the wait deadline and a pull past the deadline still hosts its claim", async () => {
  const loop = loopOf({
    waitMs: SHORT_WAIT_MS,
    pullMs: WORK_PULL_WAIT_MS,
    answers: [CLAIMED],
    outcomes: [RELEASED],
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Released,
    execution_id: CLAIM.execution_id,
    reason: null,
    code: null,
  });
  assert.deepEqual(loop.events, ["pull", `host ${CLAIM.execution_id}`]);
});

test("L5-U3: a wait of 0 sends one pull and a wait below 90 seconds sends one pull when no work comes", async () => {
  for (const waitMs of [0, BELOW_PULL_WAIT_MS]) {
    const loop = loopOf({
      waitMs,
      pullMs: WORK_PULL_WAIT_MS,
      next: () => NO_WORK,
    });
    assert.deepEqual(await loop.run, {
      end: RunEnd.NoWork,
      execution_id: null,
      reason: null,
      code: null,
    });
    assert.equal(pulls(loop.events), ONE_PULL, String(waitMs));
  }
});

test("L5-U3: a wait above 90 seconds with no work sends a second pull", async () => {
  const loop = loopOf({
    waitMs: ABOVE_PULL_WAIT_MS,
    pullMs: WORK_PULL_WAIT_MS,
    next: () => NO_WORK,
  });
  assert.equal((await loop.run).end, RunEnd.NoWork);
  assert.equal(pulls(loop.events), TWO_PULLS);
});

test("L5-U4: each record of the host gives its end with the reason and the code of the record", async () => {
  const cases: [HostOutcome, RunEnd, string | null, string | null][] = [
    [RELEASED, RunEnd.Released, null, null],
    [
      {
        kind: ExecutionEndKind.Released,
        reason: EndReason.OperationFailed,
        code: STOP_CODE,
      },
      RunEnd.Released,
      EndReason.OperationFailed,
      STOP_CODE,
    ],
    [
      { kind: ExecutionEndKind.Closed, reason: null, code: null },
      RunEnd.Closed,
      null,
      null,
    ],
    [
      {
        kind: ExecutionEndKind.Ended,
        reason: EndReason.Revoked,
        code: REVOKED_CODE,
      },
      RunEnd.Revoked,
      EndReason.Revoked,
      REVOKED_CODE,
    ],
    [
      {
        kind: ExecutionEndKind.Ended,
        reason: EndReason.NoProgress,
        code: NO_PROGRESS_CODE,
      },
      RunEnd.Ended,
      EndReason.NoProgress,
      NO_PROGRESS_CODE,
    ],
    [
      new Diagnostic(STOP_CODE, "worker: test failure."),
      RunEnd.Failed,
      null,
      STOP_CODE,
    ],
  ];
  for (const [outcome, end, reason, code] of cases) {
    const loop = loopOf({ answers: [CLAIMED], outcomes: [outcome] });
    assert.deepEqual(await loop.run, {
      end,
      execution_id: CLAIM.execution_id,
      reason,
      code,
    });
  }
});

test("L5-U4: a refusal below 500 and an answer that fails its schema end failed with their code", async () => {
  for (const code of [REFUSAL_CODE, ANSWER_INVALID]) {
    const loop = loopOf({
      answers: [
        {
          kind: WorkAnswerKind.Refused,
          refusal: new Diagnostic(code, "test refusal"),
        },
      ],
    });
    assert.deepEqual(await loop.run, {
      end: RunEnd.Failed,
      execution_id: null,
      reason: null,
      code,
    });
  }
});

test("L5-U4: registration required registers again and the next pull is a retry pull after the deadline", async () => {
  const loop = loopOf({ answers: [REGISTRATION_REQUIRED, NO_WORK] });
  assert.equal((await loop.run).end, RunEnd.NoWork);
  assert.deepEqual(loop.events, ["pull", "register", "pull"]);
});

test("L5-U4: a failed registration again ends failed with its code", async () => {
  const loop = loopOf({
    answers: [REGISTRATION_REQUIRED],
    register: async () => {
      throw new Diagnostic(REFUSAL_CODE, "test refusal");
    },
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Failed,
    execution_id: null,
    reason: null,
    code: REFUSAL_CODE,
  });
});

test("L5-U4: an indeterminate answer pulls again after the deadline and the retry returns the committed claim", async () => {
  const loop = loopOf({
    answers: [RETRY, RETRY, CLAIMED],
    outcomes: [RELEASED],
  });
  assert.equal((await loop.run).end, RunEnd.Released);
  assert.equal(pulls(loop.events), THREE_PULLS);
});

test("L5-U4: the retry of indeterminate answers stops after 300 seconds with server_unavailable", async () => {
  const loop = loopOf({ next: () => RETRY });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Failed,
    execution_id: null,
    reason: null,
    code: SERVER_UNAVAILABLE,
  });
  assert.ok(loop.now() >= RETRY_LIMIT_MS);
  assert.ok(loop.now() < HEARTBEAT_ANSWER_MS + RETRY_LIMIT_MS + BACKOFF_MAX_MS);
  assert.ok(pulls(loop.events) > TWO_PULLS);
});

test("L5-U4: setup_unavailable pulls again and hosts the same claim", async () => {
  const loop = loopOf({
    answers: [CLAIMED, CLAIMED],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }, RELEASED],
  });
  assert.equal((await loop.run).end, RunEnd.Released);
  assert.deepEqual(loop.events, [
    "pull",
    `host ${CLAIM.execution_id}`,
    "pull",
    `host ${CLAIM.execution_id}`,
  ]);
});

test("L5-U4: the retry of setup_unavailable stops after 300 seconds with the code of the last refusal", async () => {
  let refusals = 0;
  const loop = loopOf({
    next: () => CLAIMED,
    outcomes: Array.from({ length: 100 }, () => ({
      kind: SETUP_UNAVAILABLE,
      code: ++refusals > TWO_PULLS ? LAST_SETUP_CODE : SETUP_CODE,
    })),
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Failed,
    execution_id: CLAIM.execution_id,
    reason: null,
    code: LAST_SETUP_CODE,
  });
  assert.ok(loop.now() >= RETRY_LIMIT_MS);
  assert.ok(loop.now() < HEARTBEAT_ANSWER_MS + RETRY_LIMIT_MS + BACKOFF_MAX_MS);
});

test("L5-U4: a retry pull with no work after setup_unavailable ends revoked with the first execution", async () => {
  const loop = loopOf({
    answers: [CLAIMED, NO_WORK],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }],
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Revoked,
    execution_id: CLAIM.execution_id,
    reason: null,
    code: null,
  });
});

test("L5-U4: a retry pull that commits another claim hosts that claim as the claim of the run", async () => {
  const loop = loopOf({
    answers: [
      CLAIMED,
      { kind: WorkAnswerKind.Claimed, execution: OTHER_CLAIM },
    ],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }, RELEASED],
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Released,
    execution_id: OTHER_CLAIM.execution_id,
    reason: null,
    code: null,
  });
});

test("L5-U4: no heartbeat answer in 60 seconds ends failed with heartbeat_unavailable and sends no pull", async () => {
  const loop = loopOf({ answered: new Promise(() => {}) });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Failed,
    execution_id: null,
    reason: null,
    code: HEARTBEAT_UNAVAILABLE,
  });
  assert.equal(loop.now(), HEARTBEAT_ANSWER_MS);
  assert.equal(pulls(loop.events), NO_PULLS);
});

test("L5-U4: a claim gate closed until the wait deadline ends gate_closed with no pull, and a gate that opens before it pulls", async () => {
  const closed = loopOf({ waitMs: GATE_WAIT_MS, gate: () => false });
  assert.deepEqual(await closed.run, {
    end: RunEnd.GateClosed,
    execution_id: null,
    reason: null,
    code: null,
  });
  assert.ok(closed.now() >= GATE_WAIT_MS);
  assert.equal(pulls(closed.events), NO_PULLS);
  const opened = loopOf({
    waitMs: GATE_WAIT_MS,
    gate: (now) => now >= HEARTBEAT_ANSWER_MS + OPEN_AFTER_MS,
    answers: [NO_WORK],
  });
  assert.equal((await opened.run).end, RunEnd.NoWork);
  assert.equal(pulls(opened.events), ONE_PULL);
});

test("L5-U4: a drained binding before a claim ends binding_drained", async () => {
  let drained = false;
  const loop = loopOf({
    waitMs: ABOVE_PULL_WAIT_MS,
    next: () => {
      drained = true;
      return NO_WORK;
    },
    drained: () => drained,
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.BindingDrained,
    execution_id: null,
    reason: null,
    code: null,
  });
  assert.equal(pulls(loop.events), ONE_PULL);
});

test("a stop aborts the pull and ends stopped, a released late claim ends stopped and a failed late release ends failed with worker.stop.execution_live", async () => {
  const idle = new CancellationContext();
  const aborted = loopOf({
    stopping: idle,
    onPull: () => idle.cancel(),
    answers: [RETRY],
  });
  assert.deepEqual(await aborted.run, {
    end: RunEnd.Stopped,
    execution_id: null,
    reason: null,
    code: null,
  });
  const cases: [HostOutcome, RunEnd, string | null][] = [
    [
      {
        kind: ExecutionEndKind.Released,
        reason: EndReason.WorkerStopped,
        code: null,
      },
      RunEnd.Stopped,
      null,
    ],
    [
      {
        kind: ExecutionEndKind.Ended,
        reason: EndReason.WorkerStopped,
        code: null,
      },
      RunEnd.Failed,
      EXECUTION_LIVE,
    ],
  ];
  for (const [outcome, end, code] of cases) {
    const late = new CancellationContext();
    const loop = loopOf({
      stopping: late,
      onPull: () => late.cancel(),
      answers: [CLAIMED],
      outcomes: [outcome],
    });
    assert.deepEqual(await loop.run, {
      end,
      execution_id: CLAIM.execution_id,
      reason: null,
      code,
    });
  }
});

function gateOpenFor(reads: number) {
  let count = 0;
  return () => ++count <= reads;
}

test("a stop during the backoff after setup_unavailable hosts the kept claim again: a release ends stopped and a failed release ends failed with worker.stop.execution_live", async () => {
  const cases: [HostOutcome, RunEnd, string | null][] = [
    [
      {
        kind: ExecutionEndKind.Released,
        reason: EndReason.WorkerStopped,
        code: null,
      },
      RunEnd.Stopped,
      null,
    ],
    [
      {
        kind: ExecutionEndKind.Ended,
        reason: EndReason.WorkerStopped,
        code: null,
      },
      RunEnd.Failed,
      EXECUTION_LIVE,
    ],
  ];
  for (const [outcome, end, code] of cases) {
    const stopping = new CancellationContext();
    let hosted = false;
    const loop = loopOf({
      stopping,
      answers: [CLAIMED],
      outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }],
      again: [outcome],
      onPull: () => {
        hosted = true;
      },
      onSleep: () => {
        if (hosted) stopping.cancel();
      },
    });
    assert.deepEqual(await loop.run, {
      end,
      execution_id: CLAIM.execution_id,
      reason: null,
      code,
    });
    assert.deepEqual(loop.events, [
      "pull",
      `host ${CLAIM.execution_id}`,
      `host again ${CLAIM.execution_id}`,
    ]);
  }
});

test("a stop during the gate wait after setup_unavailable hosts the kept claim again", async () => {
  const stopping = new CancellationContext();
  let reads = 0;
  const loop = loopOf({
    stopping,
    answers: [CLAIMED],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }],
    again: [
      {
        kind: ExecutionEndKind.Released,
        reason: EndReason.WorkerStopped,
        code: null,
      },
    ],
    gate: () => {
      if (++reads > FIRST_GATE_READ + 1) stopping.cancel();
      return reads <= FIRST_GATE_READ;
    },
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Stopped,
    execution_id: CLAIM.execution_id,
    reason: null,
    code: null,
  });
  assert.equal(loop.events.at(-1), `host again ${CLAIM.execution_id}`);
});

test("a closed claim gate after a registration again ends gate_closed at the wait deadline", async () => {
  const loop = loopOf({
    answers: [REGISTRATION_REQUIRED],
    gate: gateOpenFor(FIRST_GATE_READ),
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.GateClosed,
    execution_id: null,
    reason: null,
    code: null,
  });
  assert.deepEqual(loop.events, ["pull", "register"]);
});

test("a closed claim gate during the retry of indeterminate answers ends failed with server_unavailable after 300 seconds", async () => {
  const loop = loopOf({
    answers: [RETRY],
    gate: gateOpenFor(FIRST_GATE_READ),
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Failed,
    execution_id: null,
    reason: null,
    code: SERVER_UNAVAILABLE,
  });
  assert.ok(loop.now() >= RETRY_LIMIT_MS);
});

test("a closed claim gate during the retry of setup_unavailable ends failed with the code of the last refusal after 300 seconds", async () => {
  const loop = loopOf({
    answers: [CLAIMED],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: LAST_SETUP_CODE }],
    gate: gateOpenFor(FIRST_GATE_READ),
    again: [RELEASED],
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Failed,
    execution_id: CLAIM.execution_id,
    reason: null,
    code: LAST_SETUP_CODE,
  });
  assert.ok(loop.now() >= RETRY_LIMIT_MS);
});

test("a binding that drains during the retry of setup_unavailable does not end binding_drained", async () => {
  let pulled = false;
  const loop = loopOf({
    answers: [CLAIMED, CLAIMED],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }, RELEASED],
    onPull: () => {
      pulled = true;
    },
    drained: () => pulled,
  });
  assert.equal((await loop.run).end, RunEnd.Released);
});

test("a stop during a host that returns setup_unavailable hosts the kept claim again once and ends stopped", async () => {
  const stopping = new CancellationContext();
  const loop = loopOf({
    stopping,
    answers: [CLAIMED],
    outcomes: [{ kind: SETUP_UNAVAILABLE, code: SETUP_CODE }],
    onHost: () => stopping.cancel(),
    again: [
      {
        kind: ExecutionEndKind.Released,
        reason: EndReason.WorkerStopped,
        code: null,
      },
    ],
  });
  assert.deepEqual(await loop.run, {
    end: RunEnd.Stopped,
    execution_id: CLAIM.execution_id,
    reason: null,
    code: null,
  });
  assert.deepEqual(loop.events, [
    "pull",
    `host ${CLAIM.execution_id}`,
    `host again ${CLAIM.execution_id}`,
  ]);
});
