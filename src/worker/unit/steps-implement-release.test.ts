import assert from "node:assert/strict";
import {
  CauseCategory,
  type FailureCause,
  unattributed,
} from "../../kernel/cause.ts";

const PLAN_MODEL_CAUSE = unattributed([
  CauseCategory.Plan,
  CauseCategory.Model,
]);
import { suite, test } from "node:test";
import { SUITE_CONCURRENCY } from "../../kernel/test-support.ts";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { simpleGit } from "simple-git";
import { fauxAssistantMessage, fauxToolCall } from "./test-support.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import { executionBoundary } from "./native-method.ts";
import type { MethodClients } from "./method-clients.ts";
import type { StepsState, TaskRunner } from "./steps-implement.ts";
import type { TaskContent } from "../../mission/contract.ts";
import { runStepsImplement, runTask } from "./steps-implement-host.ts";
import { nodeUnitOf, ReleaseGateKind } from "./release-gate.ts";
import { releaseGate } from "./steps-implement-host.ts";
import { background } from "../../kernel/context.ts";
import { RecordKind, type TelemetryRecord } from "../../tracking/contract.ts";
import { SpanOperation, SpanRecorder } from "./telemetry.ts";
import { GitStep } from "./method-telemetry.ts";
import { GIT_COMMIT_FAILED } from "./stop-codes.ts";
import { gatedAgent } from "./turn-gate.ts";
import { writePushRecord } from "./push-record.ts";
import {
  advanceBase,
  affectedCommand,
  agentTrees,
  commitWork,
  declareAffected,
  implementFixture as fixture,
  nextExecution,
  NO_PROVIDER_CALLS,
  ONE_FREE_TREE,
  recordReleases,
  recordSpans,
  recordUnit,
  releasedRoot,
  STEPS_KEY,
  stepSpanOutcomes,
  task,
  transport,
} from "./test-support.ts";

const ROUTED_LOG = "release failure routed";
const NO_PUSHES = 0;
const PARTIAL_HEADER = "feat: partial";
const STOPPED_HEADER = "feat: stopped";
const LATE_MAIN_CHANGE = "late main change";
const BROKEN_CONTENT = "broken";
const FIXED_CONTENT = "fixed";

async function recordNodeDone(h: Awaited<ReturnType<typeof fixture>>) {
  await recordUnit(h, nodeUnitOf(h.input.claim.node_id, h.revision));
}

suite("steps implement release", { concurrency: SUITE_CONCURRENCY }, () => {
  test("implement pushes the evidenced head before release and gives its tree back to the pool", async (t) => {
    const h = await fixture(t, [], []);
    await recordNodeDone(h);
    const order: string[] = [];
    h.run.clients.mission = {
      "evidence.submit": async (input: {
        body: { assets: { address: { commit: string } }[] };
      }) => {
        order.push("evidence");
        const remote = (
          await simpleGit(h.bare).revparse([`refs/heads/${h.nodeBranch}`])
        ).trim();
        assert.equal(input.body.assets[0]!.address.commit, remote);
        return { type: "completed", status: 200, data: { evidence: {} } };
      },
    } as unknown as MethodClients["mission"];
    h.run.clients.scheduler = {
      executionRelease: async () => {
        order.push("release");
        return { type: "completed", status: 200, data: {} };
      },
    } as unknown as MethodClients["scheduler"];
    assert.deepEqual(await runStepsImplement(h), {
      kind: "released",
      furtherWork: false,
    });
    assert.deepEqual(order, ["evidence", "release"]);
    assert.equal(h.provider.calls.length, NO_PROVIDER_CALLS);
    assert.equal(existsSync(h.root), false);
    assert.ok(existsSync(h.input.workspaces.nodeKey(h.input.claim.node_id)));
    assert.equal(agentTrees(h.input.workspaces).length, ONE_FREE_TREE);
  });

  test("implement checkpoints budget-ended work and refuses release after a failed push", async (t) => {
    const current = task("partial", "false");
    const h = await fixture(
      t,
      [current],
      [
        fauxAssistantMessage(
          fauxToolCall("write", { path: "notes", content: "partial" }),
          { stopReason: "toolUse" },
        ),
      ],
      1,
    );
    let released = false;
    h.run.clients.scheduler = {
      executionRelease: async (input: { body: { further_work: boolean } }) => {
        released = input.body.further_work;
        return { type: "completed", status: 200, data: {} };
      },
    } as unknown as MethodClients["scheduler"];
    assert.deepEqual(await runStepsImplement(h), {
      kind: "released",
      furtherWork: true,
      stop: {
        reason: "budget_end",
        code: "turns",
        cause: PLAN_MODEL_CAUSE,
      },
    });
    assert.ok(released);
    const log = await simpleGit(h.bare).raw([
      "log",
      "-1",
      "--format=%s",
      `refs/heads/${h.nodeBranch}`,
    ]);
    assert.equal(log.trim(), PARTIAL_HEADER);
    const other = await fixture(t, [], []);
    other.input.transport = {
      ...transport,
      pushNodeBranch: async () => {
        throw new Error("push failed");
      },
    };
    await assert.rejects(runStepsImplement(other));
    assert.ok(existsSync(other.root));
  });

  test("S1 budget-ended task verification releases further work and submits no evidence", async (t) => {
    const current = task("failed-budget", "false");
    const h = await fixture(t, [current], []);
    h.agent.budget.exhausted = () => true;
    let evidenced = false;
    let released = false;
    h.run.clients.mission = {
      "evidence.submit": async () => {
        evidenced = true;
        return { type: "completed", status: 200, data: { evidence: {} } };
      },
    } as unknown as MethodClients["mission"];
    h.run.clients.scheduler = {
      executionRelease: async (input: { body: { further_work: boolean } }) => {
        assert.equal(input.body.further_work, true);
        released = true;
        return { type: "completed", status: 200, data: {} };
      },
    } as unknown as MethodClients["scheduler"];
    assert.deepEqual(await runStepsImplement(h), {
      kind: "released",
      furtherWork: true,
      stop: {
        reason: "budget_end",
        code: "wall_time",
        cause: PLAN_MODEL_CAUSE,
      },
    });
    assert.ok(released);
    assert.equal(evidenced, false);
    const timed = await fixture(
      t,
      [task("timed", "touch transient; sleep 30")],
      [fauxAssistantMessage("work")],
    );
    let deadline = Date.now() + 60000;
    timed.agent.budget.wallDeadline = () => {
      deadline = Date.now() + 30;
      return deadline;
    };
    timed.agent.budget.exhausted = () => Date.now() >= deadline;
    assert.deepEqual(await runTask(timed, timed.revision.tasks![0]!), {
      kind: "budget_end",
    });
    assert.equal(existsSync(join(timed.root, "transient")), false);
  });

  const STOP_REASONS = [
    EndReason.OperationFailed,
    EndReason.ProviderFailed,
    EndReason.EnvironmentFailed,
    EndReason.NoProgress,
    EndReason.JudgementInvalid,
    EndReason.ReportAbsent,
    EndReason.ActionUnsettled,
    EndReason.AssessmentAbsent,
  ];
  const STOP_CODE = "test.operation.failed";
  const STOP_CAUSES: Readonly<Record<string, FailureCause>> = {
    [EndReason.OperationFailed]: unattributed([]),
    [EndReason.ProviderFailed]: unattributed([]),
    [EndReason.EnvironmentFailed]: unattributed([]),
    [EndReason.NoProgress]: unattributed([
      CauseCategory.Model,
      CauseCategory.Prompt,
      CauseCategory.Plan,
    ]),
    [EndReason.JudgementInvalid]: unattributed([
      CauseCategory.Model,
      CauseCategory.Prompt,
    ]),
    [EndReason.ReportAbsent]: unattributed([
      CauseCategory.Model,
      CauseCategory.Prompt,
    ]),
    [EndReason.ActionUnsettled]: unattributed([
      CauseCategory.WorkerAction,
      CauseCategory.Infrastructure,
    ]),
    [EndReason.AssessmentAbsent]: PLAN_MODEL_CAUSE,
  };
  const PARTIAL_WORK = "partial";

  function stoppingRunner(reason: EndReason): TaskRunner {
    return async (state) => {
      writeFileSync(join(state.root, PARTIAL_WORK), PARTIAL_WORK);
      throw new ExecutionStop(reason, STOP_CODE);
    };
  }

  for (const reason of STOP_REASONS) {
    test(`a stop with the reason ${reason} checkpoints, pushes and releases with the stop`, async (t) => {
      const h = await fixture(t, [task("stopped", "false")], []);
      const bodies = recordReleases(h);
      const stop = { reason, code: STOP_CODE, cause: STOP_CAUSES[reason] };
      assert.deepEqual(
        await executionBoundary(h.run, () =>
          runStepsImplement(h, stoppingRunner(reason)),
        ),
        { kind: "released", furtherWork: true, stop },
      );
      assert.deepEqual(bodies, [{ further_work: true, stop }]);
      const branch = `refs/heads/${h.nodeBranch}`;
      assert.equal(
        (
          await simpleGit(h.bare).raw(["log", "-1", "--format=%s", branch])
        ).trim(),
        STOPPED_HEADER,
      );
      assert.equal(
        await simpleGit(h.bare).raw(["show", `${branch}:${PARTIAL_WORK}`]),
        PARTIAL_WORK,
      );
    });
  }

  test("a failed push still releases with the stop and a failed release ends with no release", async (t) => {
    const pushed = await fixture(t, [task("stopped", "false")], []);
    pushed.input.transport = {
      ...transport,
      pushNodeBranch: async () => {
        throw new Error("push failed");
      },
    };
    const bodies = recordReleases(pushed);
    const stop = {
      reason: EndReason.OperationFailed,
      code: STOP_CODE,
      cause: STOP_CAUSES[EndReason.OperationFailed],
    };
    assert.deepEqual(
      await executionBoundary(pushed.run, () =>
        runStepsImplement(pushed, stoppingRunner(EndReason.OperationFailed)),
      ),
      { kind: "released", furtherWork: true, stop },
    );
    assert.deepEqual(bodies, [{ further_work: true, stop }]);
    const refused = await fixture(t, [task("stopped", "false")], []);
    refused.run.clients.scheduler = {
      executionRelease: async () => {
        throw new Error("release failed");
      },
    } as unknown as MethodClients["scheduler"];
    assert.deepEqual(
      await executionBoundary(refused.run, () =>
        runStepsImplement(refused, stoppingRunner(EndReason.OperationFailed)),
      ),
      { kind: "ended", reason: stop.reason, code: stop.code },
    );
  });

  const REACHED_WORK = "reached";
  const REACHED_HEADER = "feat: reached";
  const UNKNOWN_ERROR = "unknown failure";
  const TWO_COMMITS = "-2";

  test("an unknown error in a unit checkpoints and pushes on the head that the walk reached", async (t) => {
    const reached = task("reached", "false");
    const h = await fixture(t, [reached, task("stopped", "false")], []);
    const bodies = recordReleases(h);
    const runner: TaskRunner = async (state, unit) => {
      if (unit.id !== reached.id) {
        writeFileSync(join(state.root, PARTIAL_WORK), PARTIAL_WORK);
        throw new Error(UNKNOWN_ERROR);
      }
      const checkout = state.checkouts[0]!;
      writeFileSync(join(checkout.directory, REACHED_WORK), REACHED_WORK);
      const head = await commitWork(
        state.input.env,
        checkout.directory,
        REACHED_HEADER,
        background,
        COMMIT_DEADLINE_MS,
      );
      assert.ok(head);
      checkout.head = head;
      return { kind: "complete", committed: false };
    };
    const stop = {
      reason: EndReason.OperationFailed,
      code: null,
      detail: `Error: ${UNKNOWN_ERROR}`,
      cause: unattributed([
        CauseCategory.Infrastructure,
        CauseCategory.WorkerAction,
      ]),
    };
    assert.deepEqual(
      await executionBoundary(h.run, () => runStepsImplement(h, runner)),
      { kind: "released", furtherWork: true, stop },
    );
    assert.deepEqual(bodies, [{ further_work: true, stop }]);
    const branch = `refs/heads/${h.nodeBranch}`;
    const pushed = (
      await simpleGit(h.bare).raw(["log", TWO_COMMITS, "--format=%s", branch])
    )
      .trim()
      .split("\n");
    assert.deepEqual(pushed, [STOPPED_HEADER, REACHED_HEADER]);
    assert.equal(
      await simpleGit(h.bare).raw(["show", `${branch}:${PARTIAL_WORK}`]),
      PARTIAL_WORK,
    );
  });

  const COMMIT_REFUSAL = "hook refused";
  const COMMIT_DEADLINE_MS = 10000;
  const CHECKPOINT_FAILED = "checkpoint failed";
  const REDACTED_REFUSAL = new RegExp(`${COMMIT_REFUSAL} \\[redacted\\]`);
  const ONE_DROPPED_CHECKPOINT = 1;
  const SECRET_TEXT = new RegExp(STEPS_KEY);

  function refuseCommits(directory: string): void {
    appendFileSync(
      join(directory, ".git", "config"),
      `[commit]\n\tgpgSign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningKey = ${COMMIT_REFUSAL} ${STEPS_KEY}\n`,
    );
  }

  const committingRunner: TaskRunner = async (state) => {
    const directory = state.checkouts[0]!.directory;
    writeFileSync(join(directory, PARTIAL_WORK), PARTIAL_WORK);
    await commitWork(
      state.input.env,
      directory,
      PARTIAL_WORK,
      background,
      COMMIT_DEADLINE_MS,
    );
    assert.fail("The commit must fail.");
  };

  test("a failed commit releases the stop with its redacted cause, logs the dropped checkpoint error and pushes nothing", async (t) => {
    const h = await fixture(t, [task("refused", "false")], []);
    refuseCommits(h.checkouts[0]!.directory);
    const bodies = recordReleases(h);
    let pushes = 0;
    h.input.transport = {
      ...transport,
      pushNodeBranch: async (...args) => {
        pushes++;
        return transport.pushNodeBranch(...args);
      },
    };
    const events = t.mock.method(h.run, "log");
    const end = await executionBoundary(h.run, () =>
      runStepsImplement(h, committingRunner),
    );
    const [body, ...others] = bodies as { stop: { detail?: string } }[];
    assert.deepEqual(others, []);
    const stop = body!.stop;
    const { detail, ...cause } = stop;
    assert.deepEqual(cause, {
      reason: EndReason.OperationFailed,
      code: GIT_COMMIT_FAILED,
      cause: unattributed([
        CauseCategory.WorkerAction,
        CauseCategory.Environment,
      ]),
    });
    assert.match(String(detail), REDACTED_REFUSAL);
    assert.doesNotMatch(String(detail), SECRET_TEXT);
    assert.deepEqual(end, { kind: "released", furtherWork: true, stop });
    const dropped = events.mock.calls
      .filter((call) => call.arguments[0] === CHECKPOINT_FAILED)
      .map((call) => String(call.arguments[1].reason));
    assert.equal(dropped.length, ONE_DROPPED_CHECKPOINT);
    assert.doesNotMatch(dropped.join(), SECRET_TEXT);
    assert.equal(pushes, NO_PUSHES);
  });

  const GATED_WORK = "gated";
  const GATED_HEADER = "feat: gated";
  const CORRUPT_INDEX = "corrupt";
  const CHECKPOINT_RESTORE_STEP = "checkpoint.gate(restore)";
  const OPERATION_STOP = {
    reason: EndReason.OperationFailed,
    code: STOP_CODE,
    cause: STOP_CAUSES[EndReason.OperationFailed],
  };

  async function remoteHead(bare: string, branch: string): Promise<string> {
    return (
      await simpleGit(bare).raw([
        "for-each-ref",
        "--format=%(objectname)",
        `refs/heads/${branch}`,
      ])
    ).trim();
  }

  function gatedRunner(
    gated: TaskContent,
    stopped: (state: StepsState) => Promise<void>,
  ): TaskRunner {
    return async (state, unit) => {
      if (unit.id !== gated.id) {
        await stopped(state);
        throw new ExecutionStop(EndReason.OperationFailed, STOP_CODE);
      }
      for (const checkout of state.checkouts) {
        writeFileSync(join(checkout.directory, GATED_WORK), GATED_WORK);
        const head = await commitWork(
          state.input.env,
          checkout.directory,
          GATED_HEADER,
          background,
          COMMIT_DEADLINE_MS,
        );
        assert.ok(head);
        checkout.head = head;
      }
      return { kind: "complete", committed: false };
    };
  }

  test("regression: a failed stop checkpoint pushes the last gated head of each checkout, not the commit that the failed checkpoint made", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(
      t,
      [gated, task("stopped", "false")],
      [],
      undefined,
      TWO_BINDINGS,
    );
    const bodies = recordReleases(h);
    const records = recordSpans(h);
    const heads: string[] = [];
    const runner = gatedRunner(gated, async (state) => {
      for (const checkout of state.checkouts) {
        heads.push(checkout.head);
        writeFileSync(join(checkout.directory, PARTIAL_WORK), PARTIAL_WORK);
      }
      refuseCommits(state.checkouts[1]!.directory);
    });
    assert.deepEqual(
      await executionBoundary(h.run, () => runStepsImplement(h, runner)),
      { kind: "released", furtherWork: true, stop: OPERATION_STOP },
    );
    assert.deepEqual(bodies, [{ further_work: true, stop: OPERATION_STOP }]);
    assert.deepEqual(
      stepSpanOutcomes(records).filter(
        ([id]) => id === CHECKPOINT_RESTORE_STEP,
      ),
      [[CHECKPOINT_RESTORE_STEP, "stop"]],
    );
    assert.deepEqual(
      await Promise.all(h.bares.map((bare) => remoteHead(bare, h.nodeBranch))),
      heads,
    );
  });

  test("a failed stop checkpoint after an ungated commit pushes the last gated head and never the ungated commit", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(t, [gated, task("stopped", "false")], []);
    recordReleases(h);
    let head = "";
    const runner = gatedRunner(gated, async (state) => {
      const checkout = state.checkouts[0]!;
      head = checkout.head;
      writeFileSync(join(checkout.directory, PARTIAL_WORK), PARTIAL_WORK);
      assert.ok(
        await commitWork(
          state.input.env,
          checkout.directory,
          PARTIAL_HEADER,
          background,
          COMMIT_DEADLINE_MS,
        ),
      );
      writeFileSync(join(checkout.directory, ".git", "index"), CORRUPT_INDEX);
    });
    assert.deepEqual(
      await executionBoundary(h.run, () => runStepsImplement(h, runner)),
      { kind: "released", furtherWork: true, stop: OPERATION_STOP },
    );
    assert.equal(await remoteHead(h.bares[0]!, h.nodeBranch), head);
  });

  const ONE_PUSH_FAILURE = 1;
  const ONE_HEAD = 1;
  const NO_BRANCH = "";
  const TWO_CHECKPOINT_FAILURES = 2;
  const PUSH_FAILURE = "push failed";

  function refusedRunner(gated: TaskContent, heads: string[]): TaskRunner {
    return gatedRunner(gated, async (state) => {
      const checkout = state.checkouts[0]!;
      heads.push(checkout.head);
      writeFileSync(join(checkout.directory, PARTIAL_WORK), PARTIAL_WORK);
      refuseCommits(checkout.directory);
    });
  }

  function countedPushes(h: Awaited<ReturnType<typeof fixture>>) {
    const pushes: string[] = [];
    h.input.transport = {
      ...transport,
      pushNodeBranch: async (...args) => {
        pushes.push(args[1].commit);
        return transport.pushNodeBranch(...args);
      },
    };
    return pushes;
  }

  test("regression: a failed fallback push leaves the node branch at the last gated head, so the next execution starts there and never at the ungated commit", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(t, [gated, task("stopped", "false")], []);
    recordReleases(h);
    h.input.transport = {
      ...transport,
      pushNodeBranch: async () => {
        throw new Error(PUSH_FAILURE);
      },
    };
    let head = "";
    const runner = gatedRunner(gated, async (state) => {
      const checkout = state.checkouts[0]!;
      head = checkout.head;
      writeFileSync(join(checkout.directory, PARTIAL_WORK), PARTIAL_WORK);
      assert.ok(
        await commitWork(
          state.input.env,
          checkout.directory,
          PARTIAL_HEADER,
          background,
          COMMIT_DEADLINE_MS,
        ),
      );
      writeFileSync(join(checkout.directory, ".git", "index"), CORRUPT_INDEX);
    });
    assert.deepEqual(
      await executionBoundary(h.run, () => runStepsImplement(h, runner)),
      { kind: "released", furtherWork: true, stop: OPERATION_STOP },
    );
    assert.equal(await remoteHead(h.bares[0]!, h.nodeBranch), NO_BRANCH);
    const next = await nextExecution(
      t,
      h,
      [],
      dirname(h.input.workspaces.root),
    );
    assert.equal(next.checkouts[0]!.head, head);
  });

  test("a failed write gate in one of two checkouts and a failed stop checkpoint push the heads before the write gate", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(
      t,
      [gated, task("stopped", "false")],
      [],
      undefined,
      TWO_BINDINGS,
    );
    recordReleases(h);
    const heads: string[] = [];
    const runner = gatedRunner(gated, async (state) => {
      for (const checkout of state.checkouts) {
        heads.push(checkout.head);
        writeFileSync(join(checkout.directory, PARTIAL_WORK), PARTIAL_WORK);
      }
      refuseCommits(state.checkouts[1]!.directory);
      state.agent.prompt = async () => {};
      await gatedAgent(state, STOPPED_HEADER).prompt(undefined as never);
      assert.fail("The write gate must fail.");
    });
    const end = await executionBoundary(h.run, () =>
      runStepsImplement(h, runner),
    );
    assert.equal("stop" in end && end.stop?.code, GIT_COMMIT_FAILED);
    assert.deepEqual(
      await Promise.all(h.bares.map((bare) => remoteHead(bare, h.nodeBranch))),
      heads,
    );
  });

  test("a revoke answer of the fence after a failed stop checkpoint pushes nothing and releases with the stop", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(t, [gated, task("stopped", "false")], []);
    const bodies = recordReleases(h);
    const pushes = countedPushes(h);
    t.mock.method(h.run, "fence", async () => false);
    assert.deepEqual(
      await executionBoundary(h.run, () =>
        runStepsImplement(h, refusedRunner(gated, [])),
      ),
      { kind: "released", furtherWork: true, stop: OPERATION_STOP },
    );
    assert.deepEqual(bodies, [{ further_work: true, stop: OPERATION_STOP }]);
    assert.deepEqual(pushes, []);
  });

  test("a failed fallback push logs checkpoint failed next to the gate failure and releases with the stop", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(t, [gated, task("stopped", "false")], []);
    const bodies = recordReleases(h);
    h.input.transport = {
      ...transport,
      pushNodeBranch: async () => {
        throw new Error(PUSH_FAILURE);
      },
    };
    const events = t.mock.method(h.run, "log");
    assert.deepEqual(
      await executionBoundary(h.run, () =>
        runStepsImplement(h, refusedRunner(gated, [])),
      ),
      { kind: "released", furtherWork: true, stop: OPERATION_STOP },
    );
    assert.deepEqual(bodies, [{ further_work: true, stop: OPERATION_STOP }]);
    const reasons = events.mock.calls
      .filter((call) => call.arguments[0] === CHECKPOINT_FAILED)
      .map((call) => String(call.arguments[1].reason));
    assert.equal(reasons.length, TWO_CHECKPOINT_FAILURES);
    assert.equal(
      reasons.filter((reason) => reason.includes(PUSH_FAILURE)).length,
      ONE_PUSH_FAILURE,
    );
  });

  test("a failed stop checkpoint makes no push call for a last gated head that the push record confirms", async (t) => {
    const gated = task("gated", "false");
    const h = await fixture(t, [gated, task("stopped", "false")], []);
    recordReleases(h);
    const pushes = countedPushes(h);
    const heads: string[] = [];
    const refused = refusedRunner(gated, heads);
    const runner: TaskRunner = async (state, unit, instruction) => {
      if (unit.id !== gated.id)
        writePushRecord(
          {
            nodeKey: h.input.workspaces.nodeKey(h.input.claim.node_id),
            nodeBranch: h.nodeBranch,
            bindingId: state.checkouts[0]!.binding_id,
          },
          { confirmed: state.checkouts[0]!.head, pending: null },
        );
      return refused(state, unit, instruction);
    };
    assert.deepEqual(
      await executionBoundary(h.run, () => runStepsImplement(h, runner)),
      { kind: "released", furtherWork: true, stop: OPERATION_STOP },
    );
    assert.equal(heads.length, ONE_HEAD);
    assert.deepEqual(pushes, []);
  });

  test("a revoked stop writes no checkpoint, pushes nothing and releases nothing", async (t) => {
    const h = await fixture(t, [task("stopped", "false")], []);
    const bodies = recordReleases(h);
    let pushes = 0;
    h.input.transport = {
      ...transport,
      pushNodeBranch: async () => {
        pushes++;
      },
    };
    assert.deepEqual(
      await executionBoundary(h.run, () =>
        runStepsImplement(h, stoppingRunner(EndReason.Revoked)),
      ),
      { kind: "ended", reason: EndReason.Revoked, code: STOP_CODE },
    );
    assert.deepEqual(bodies, []);
    assert.equal(pushes, NO_PUSHES);
    assert.equal(
      (await simpleGit(releasedRoot(h)).status()).not_added.includes(
        PARTIAL_WORK,
      ),
      true,
    );
  });

  test("the release gate merges a clean base change and verifies the merged head", async (t) => {
    const passing = await fixture(t, [task("pass", "true")], []);
    const records: TelemetryRecord[] = [];
    (passing.run as { spans: SpanRecorder }).spans = new SpanRecorder(
      passing.run.claim,
      "coder-1",
      { write: (batch) => records.push(...batch), flush: async () => {} },
    );
    const before = passing.checkouts[0]!.head;
    await advanceBase(passing, t, LATE_MAIN_CHANGE, "other");
    assert.deepEqual(await releaseGate(passing), {
      kind: ReleaseGateKind.Passed,
    });
    assert.deepEqual(
      records.flatMap((record) =>
        record.kind === RecordKind.Span &&
        record.operation === SpanOperation.Git &&
        "start_time" in record
          ? [record.attributes?.["kanthord.git.step"]]
          : [],
      ),
      [GitStep.FetchBase, GitStep.MergeBase],
    );
    assert.equal(
      readFileSync(join(passing.root, "other"), "utf8"),
      LATE_MAIN_CHANGE,
    );
    assert.notEqual(passing.checkouts[0]!.head, before);
    assert.equal(
      (await simpleGit(passing.root).revparse(["HEAD"])).trim(),
      passing.checkouts[0]!.head,
    );
  });

  const TWO_BINDINGS = ["api", "web"];

  async function twoBindingRelease(t: test.TestContext) {
    const h = await fixture(t, [], [], undefined, TWO_BINDINGS);
    for (const checkout of h.checkouts) {
      writeFileSync(join(checkout.directory, "node-work"), checkout.name);
      await simpleGit(checkout.directory).add("node-work");
      await simpleGit(checkout.directory).commit("node work");
      checkout.head = (
        await simpleGit(checkout.directory).revparse(["HEAD"])
      ).trim();
    }
    await recordNodeDone(h);
    const submitted: { binding_id: string; commit: string }[][] = [];
    const order: string[] = [];
    h.run.clients.mission = {
      "evidence.submit": async (input: {
        body: { assets: { address: { binding_id: string; commit: string } }[] };
      }) => {
        order.push("evidence");
        submitted.push(input.body.assets.map((asset) => asset.address));
        return { type: "completed", status: 200, data: { evidence: {} } };
      },
    } as unknown as MethodClients["mission"];
    h.run.clients.scheduler = {
      executionRelease: async () => {
        order.push("release");
        return { type: "completed", status: 200, data: {} };
      },
    } as unknown as MethodClients["scheduler"];
    return { h, submitted, order };
  }

  test("two bindings push both node branches before the evidence", async (t) => {
    const { h, order } = await twoBindingRelease(t);
    const pushTransport = h.input.transport;
    h.input.transport = {
      ...pushTransport,
      pushNodeBranch: async (...args) => {
        order.push(`push:${args[0]}`);
        return pushTransport.pushNodeBranch(...args);
      },
    };
    assert.deepEqual(await runStepsImplement(h), {
      kind: "released",
      furtherWork: false,
    });
    const pushes = h.checkouts.map((checkout) => `push:${checkout.directory}`);
    assert.deepEqual(order.slice(0, pushes.length).sort(), pushes.sort());
    assert.deepEqual(order.slice(pushes.length), ["evidence", "release"]);
    for (const [index, checkout] of h.checkouts.entries())
      assert.equal(
        (
          await simpleGit(h.bares[index]!).revparse([
            `refs/heads/${h.nodeBranch}`,
          ])
        ).trim(),
        checkout.head,
      );
  });

  test("one failed push submits no evidence", async (t) => {
    const { h, submitted } = await twoBindingRelease(t);
    const web = h.checkouts[1]!.directory;
    h.input.transport = {
      ...h.input.transport,
      pushNodeBranch: async (...args) => {
        if (args[0] === web) throw new Error("push failed");
        return transport.pushNodeBranch(...args);
      },
    };
    await assert.rejects(runStepsImplement(h));
    assert.deepEqual(submitted, []);
  });

  test("a node whose change breaks an unlisted test gets a routed node unit turn, fixes the test, writes no node unit record and releases", async (t) => {
    const change = task("change", "true");
    const h = await fixture(
      t,
      [change],
      [
        fauxAssistantMessage(
          fauxToolCall("write", { path: "file", content: BROKEN_CONTENT }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("done"),
        fauxAssistantMessage(
          fauxToolCall("write", { path: "file", content: FIXED_CONTENT }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("fixed"),
      ],
    );
    await declareAffected(
      h,
      t,
      affectedCommand(`grep -q ${BROKEN_CONTENT} file`),
    );
    const bodies = recordReleases(h);
    h.run.clients.mission = {
      "evidence.submit": async () => ({
        type: "completed",
        status: 200,
        data: { evidence: {} },
      }),
    } as unknown as MethodClients["mission"];
    const routed: unknown[] = [];
    const log = h.run.log.bind(h.run);
    h.run.log = (message, fields) => {
      if (message === ROUTED_LOG) routed.push(fields.task_id);
      log(message, fields);
    };
    const firstHead = h.checkouts[0]!.head;
    assert.deepEqual(await runStepsImplement(h), {
      kind: "released",
      furtherWork: false,
    });
    assert.deepEqual(bodies, [{ further_work: false, stop: null }]);
    assert.deepEqual(routed, [h.input.claim.node_id]);
    assert.notEqual(h.checkouts[0]!.head, firstHead);
    assert.deepEqual(
      h.input.setup.unit_records.map(({ unit_id }) => unit_id),
      [change.id],
    );
    assert.match(
      JSON.stringify(h.provider.calls.at(-1)),
      /The affected test run of repository repo failed/,
    );
    assert.equal(
      await simpleGit(h.bare).raw(["show", `refs/heads/${h.nodeBranch}:file`]),
      FIXED_CONTENT,
    );
  });
});
