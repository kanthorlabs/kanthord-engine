import assert from "node:assert/strict";
import { DeadlineKind } from "./chain.ts";
import type { Step } from "./chain-host.ts";
import { nodeUnitOf } from "./release-gate.ts";
import { pushGatedHeads } from "./step-branch-push.ts";
import { next } from "./step-support.ts";
import type { StepsState } from "./steps-implement.ts";
import {
  checkpointGate,
  isTurnViolation,
  unitCommitMessage,
  ViolationEnd,
} from "./turn-gate.ts";

const NO_CHECKOUTS = 0;

function checkpointMessage(state: StepsState): string {
  return unitCommitMessage(
    state,
    state.task ?? nodeUnitOf(state.input.claim.node_id, state.revision),
  );
}

export const checkpointGateExit: Step<unknown, "state", never> = {
  id: "checkpoint.gate",
  deadline: DeadlineKind.Cleanup,
  reads: ["state"],
  writes: [],
  stops: [
    "operation_failed/worker.turn.*",
    "operation_failed/worker.git.commit_failed",
    "operation_failed/worker.merge.markers_left",
  ],
  note: "aborts the agent; removes each git lock file of each checkout; concludes a resolved open merge; aborts each other MERGE_HEAD; commits the partial work of the current unit",
  async run({ state }, scope, io) {
    assert.ok(state.checkouts.length > NO_CHECKOUTS);
    await state.agent.abort();
    await checkpointGate(state, {
      message: checkpointMessage(state),
      merge: state.openMerge?.resolved ? state.openMerge : null,
      context: io.context,
      violationEnd: ViolationEnd.Stop,
    });
    return next(scope);
  },
};

export const checkpointGateRestore: Step<
  unknown,
  "state" | "stop" | "sshAccess",
  never
> = {
  id: "checkpoint.gate(restore)",
  deadline: DeadlineKind.Cleanup,
  reads: ["state", "stop", "sshAccess"],
  writes: [],
  stops: [],
  note: "aborts the agent; removes each git lock file of each checkout; aborts every MERGE_HEAD; skipped after a turn violation; a violation restores; a failure keeps the last gated heads; moves each node branch to its last gated head and restores the checkout; fence; pushes each moved last gated head with a node commit not on the remote; each failed move, restore or push logs checkpoint failed; throws the gate failure",
  async run({ state, stop, sshAccess }, scope, io) {
    await state.agent.abort();
    if (isTurnViolation(stop.code)) return next(scope);
    try {
      await checkpointGate(state, {
        message: checkpointMessage(state),
        merge: null,
        context: io.context,
        violationEnd: ViolationEnd.Restore,
      });
    } catch (error) {
      await pushGatedHeads({ state, sshAccess }, io);
      throw error;
    }
    return next(scope);
  },
};
