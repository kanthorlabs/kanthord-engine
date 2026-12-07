import assert from "node:assert/strict";
import type { Context } from "../../kernel/context.ts";
import type { PushRecord, SshAccess } from "../../repository/contract.ts";
import { DeadlineKind, type StopCode } from "./chain.ts";
import type { Step, StepHost, StepIo } from "./chain-host.ts";
import type { ExecutionRun } from "./execution-run.ts";
import {
  type GitCall,
  headCommit,
  moveBranch,
  refContains,
} from "./local-git.ts";
import { GitStep, withinGit } from "./method-telemetry.ts";
import { readPushRecord, writePushRecord } from "./push-record.ts";
import { repositoryOf } from "./setup-repository.ts";
import { CHECKPOINT_FAILED, next } from "./step-support.ts";
import { EndReason } from "./execution-stop.ts";
import type { StepsState } from "./steps-implement.ts";
import { restoreCheckout } from "./turn-gate.ts";
import { sshAccessOf } from "./workspace.ts";
import type { NodeCheckout } from "./workspace-layout.ts";
import { perCheckout } from "./per-checkout.ts";

const STOPS: readonly StopCode[] = [
  "revoked",
  "operation_failed/repository.connector.git_failed",
  "operation_failed/repository.node_branch.taken",
];
const ORIGIN_REFS = "refs/remotes/origin/";

interface PushCtx {
  state: StepsState;
  sshAccess: ReadonlyMap<string, SshAccess>;
}

type PushedHead = (
  checkout: NodeCheckout,
  record: PushRecord | null,
) => Promise<string | null>;

interface PushRun {
  host: StepHost;
  context: Context;
  headOf: PushedHead;
}

function remainingOf(state: StepsState): () => number {
  return () => state.input.claim.expired_at - Date.now();
}

async function pushCheckout(
  ctx: PushCtx,
  push: PushRun,
  checkout: NodeCheckout,
): Promise<void> {
  const { state } = ctx;
  const { host, context, headOf } = push;
  const { workspaces, transport } = host;
  assert.ok(workspaces && transport, "A push needs a worker host.");
  const key = {
    nodeKey: workspaces.nodeKey(state.input.claim.node_id),
    nodeBranch: state.nodeBranch,
    bindingId: checkout.binding_id,
  };
  const record = readPushRecord(key);
  const head = await headOf(checkout, record);
  if (head === null) return;
  writePushRecord(key, {
    confirmed: record?.confirmed ?? null,
    pending: head,
  });
  await transport.pushNodeBranch(
    checkout.directory,
    { branch: state.nodeBranch, commit: head },
    context,
    remainingOf(state)(),
    sshAccessOf(ctx.sshAccess, checkout.binding_id),
  );
  writePushRecord(key, { confirmed: head, pending: null });
}

async function pushNodeBranches(ctx: PushCtx, push: PushRun): Promise<void> {
  await perCheckout(ctx.state.checkouts, (checkout) =>
    pushCheckout(ctx, push, checkout),
  );
}

function checkoutHead(state: StepsState, context: Context): PushedHead {
  return (checkout) =>
    headCommit(
      state.input.env,
      checkout.directory,
      context,
      remainingOf(state)(),
    );
}

async function logCheckpointFailed(
  run: ExecutionRun,
  error: unknown,
): Promise<void> {
  const reason = await run.reasonOf(error);
  run.log(CHECKPOINT_FAILED, reason === null ? {} : { reason });
}

function callOf(
  state: StepsState,
  checkout: NodeCheckout,
  context: Context,
): GitCall {
  return {
    env: state.input.env,
    directory: checkout.directory,
    context,
    deadlineMs: remainingOf(state)(),
  };
}

async function movedToGatedHead(
  state: StepsState,
  checkout: NodeCheckout,
  io: StepIo,
): Promise<boolean> {
  const { run, context } = io;
  try {
    await moveBranch(
      callOf(state, checkout, context),
      state.nodeBranch,
      checkout.head,
    );
  } catch (error) {
    await logCheckpointFailed(run, error);
    return false;
  }
  await restoreCheckout(
    state.input.env,
    checkout,
    state.nodeBranch,
    checkout.head,
    context,
    remainingOf(state),
  ).catch((error: unknown) => logCheckpointFailed(run, error));
  return true;
}

function gatedHead(state: StepsState, context: Context): PushedHead {
  return async (checkout, record) => {
    if (checkout.head === record?.confirmed) return null;
    const base = repositoryOf(state, checkout).strategy.base_branch;
    if (
      await refContains(
        callOf(state, checkout, context),
        `${ORIGIN_REFS}${base}`,
        checkout.head,
      )
    )
      return null;
    return checkout.head;
  };
}

export async function pushGatedHeads(ctx: PushCtx, io: StepIo): Promise<void> {
  const { state } = ctx;
  const moved = await perCheckout(state.checkouts, (checkout) =>
    movedToGatedHead(state, checkout, io),
  );
  if (!(await io.run.fence(io.context))) return;
  const push = {
    host: io.host,
    context: io.context,
    headOf: gatedHead(state, io.context),
  };
  await perCheckout(state.checkouts, async (checkout, index) => {
    if (!moved[index]) return;
    await pushCheckout(ctx, push, checkout).catch((error: unknown) =>
      logCheckpointFailed(io.run, error),
    );
  });
}

export const branchPush: Step<unknown, "state" | "sshAccess", never> = {
  id: "branch.push",
  deadline: DeadlineKind.Cleanup,
  reads: ["state", "sshAccess"],
  writes: [],
  stops: STOPS,
  note: "fence; per checkout; push record around each push",
  async run(ctx, scope, io) {
    if (!(await io.run.fence(io.context)))
      return io.run.stop(EndReason.Revoked);
    await withinGit(io.spans, GitStep.Push, () =>
      pushNodeBranches(ctx, {
        host: io.host,
        context: io.context,
        headOf: checkoutHead(ctx.state, io.context),
      }),
    );
    return next(scope);
  },
};

export const branchPushStop: Step<unknown, "state" | "sshAccess", never> = {
  id: "branch.push(stop)",
  deadline: DeadlineKind.Cleanup,
  reads: ["state", "sshAccess"],
  writes: [],
  stops: [],
  note: "fence; per checkout; no worker.git span; a failure logs checkpoint failed",
  async run(ctx, scope, io) {
    if (!(await io.run.fence(io.context))) return next(scope);
    await pushNodeBranches(ctx, {
      host: io.host,
      context: io.context,
      headOf: checkoutHead(ctx.state, io.context),
    });
    return next(scope);
  },
};
