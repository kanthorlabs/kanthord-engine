import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Context } from "../../kernel/context.ts";
import { ensureDirectory } from "../../kernel/files.ts";
import type { Revision, TaskContent } from "../../mission/contract.ts";
import { SpanStatus } from "../../tracking/contract.ts";
import {
  type AffectedResult,
  type AffectedRun,
  AffectedVerdict,
  nodeVerdict,
  runAffected,
} from "./affected.ts";
import { refreshAtRelease, RefreshResult } from "./base-refresh.ts";
import { verificationCommands } from "./evaluation-input.ts";
import {
  affectedRevisionInstruction,
  releaseRevisionInstruction,
} from "./judgement.ts";
import {
  checkoutDetached,
  clonePacked,
  fetchLocal,
  matchOriginHead,
  matchRemote,
  removeBranches,
  scrubTree,
} from "./local-git.ts";
import {
  environmentDigestsOf,
  testedCommitOf,
  VerificationContext,
  verificationObserver,
} from "./method-telemetry.ts";
import { repositoryOf, type StepsState } from "./steps-implement.ts";
import { memoScopeOf } from "./verification-memo.ts";
import {
  environmentStop,
  infrastructureStop,
  runVerificationsWithOutput,
  testedInputOf,
  VERIFICATION_RERUNS,
  VerificationClass,
  verificationPassed,
  type VerificationRun,
  verificationSandbox,
} from "./verification.ts";
import { verificationFactsOf } from "./progress-rule.ts";
import { CHECKOUTS_DIRECTORY, RELEASE_DIRECTORY } from "./workspace.ts";
import { SpanOperation } from "./telemetry.ts";
import { SetupEnd, type SetupEntry, setUpHeads } from "./environment-setup.ts";
import { readSetupRecord } from "./setup-record.ts";
import { PoolClass, prepareTree } from "./tree-pool.ts";

const EXIT_SUCCESS = 0;
const NOT_FOUND = -1;
const NO_ITEMS = 0;
const PARENT = "..";
const RELEASE_GATE_RESULT = "kanthord.release_gate.result";
const RELEASE_GATE_UNIT_ID = "kanthord.release_gate.unit_id";
const RELEASE_GATE_AFFECTED = "kanthord.release_gate.affected";
const TREE_PREPARED = "tree prepared";
const RELEASE_PURPOSE = "release";
const NO_REFS: readonly string[] = [];

export const ReleaseGateKind = {
  Passed: "passed",
  BudgetEnd: "budget_end",
  Routed: "routed",
} as const;
export type ReleaseGate =
  | { kind: typeof ReleaseGateKind.Passed }
  | { kind: typeof ReleaseGateKind.BudgetEnd }
  | {
      kind: typeof ReleaseGateKind.Routed;
      unit: TaskContent;
      instruction: string;
    };

export function nodeUnitOf(
  nodeId: string,
  revision: Pick<Revision, "filename" | "content">,
): TaskContent {
  assert.ok(nodeId);
  return { id: nodeId, filename: revision.filename, content: revision.content };
}

export function commandOwners(
  state: Pick<StepsState, "input" | "revision">,
): TaskContent[] {
  const node = nodeUnitOf(state.input.claim.node_id, state.revision);
  return [
    ...state.revision.content.verifications.map(() => node),
    ...state.revision.tasks.flatMap((task) =>
      task.content.verifications.map(() => task),
    ),
  ];
}

export function releaseGate(state: StepsState): Promise<ReleaseGate> {
  const spans = state.run.spans;
  const affected: AffectedNote = { verdict: null };
  return spans.within(
    {
      key: spans.key(SpanOperation.ReleaseGate),
      operation: SpanOperation.ReleaseGate,
    },
    () => gateRelease(state, affected),
    (gate) => ({
      status: SpanStatus.Ok,
      attributes: {
        [RELEASE_GATE_RESULT]: gate.kind,
        ...(affected.verdict === null
          ? {}
          : { [RELEASE_GATE_AFFECTED]: affected.verdict }),
        ...(gate.kind === ReleaseGateKind.Routed
          ? { [RELEASE_GATE_UNIT_ID]: gate.unit.id }
          : {}),
      },
    }),
  );
}

interface AffectedNote {
  verdict: AffectedVerdict | null;
}

interface VerifiedRelease {
  checked: ReleaseCheck;
  commands: readonly string[];
  owners: readonly TaskContent[];
}

async function verifyRelease(
  state: StepsState,
): Promise<VerifiedRelease | null> {
  if ((await refreshAtRelease(state)) === RefreshResult.BudgetEnd) return null;
  const commands = verificationCommands(state.revision);
  const owners = commandOwners(state);
  assert.equal(owners.length, commands.length);
  const checked = await verifyInReleaseClones(state, commands);
  const run = checked.run;
  state.run.noteVerification(
    run.verification.results.at(-1)?.timed_out ?? false,
  );
  if (run.outcome === VerificationClass.BudgetEnd) {
    state.agent.budget.wallDeadlineReached();
    return null;
  }
  const stop = infrastructureStop(run) ?? environmentStop(run);
  if (stop) throw stop;
  if (run.flaky_failures.length > NO_ITEMS)
    state.run.log("verification flaky", {
      flaky: run.flaky_failures.map((failure) => ({
        index: failure.index,
        command: failure.command,
      })),
    });
  return { checked, commands, owners };
}

function releasePassed(verified: VerifiedRelease): boolean {
  const { checked, commands } = verified;
  return (
    !checked.setup &&
    verificationPassed(checked.run.verification, commands) &&
    checked.affected?.verdict !== AffectedVerdict.Failed
  );
}

function routedRelease(
  state: StepsState,
  verified: VerifiedRelease,
): ReleaseGate {
  const { checked, owners } = verified;
  const { run, affected } = checked;
  if (affected?.verdict === AffectedVerdict.Failed)
    return {
      kind: ReleaseGateKind.Routed,
      unit: nodeUnitOf(state.input.claim.node_id, state.revision),
      instruction: affectedRevisionInstruction(
        state.input.setup.templates,
        affected.failed,
      ),
    };
  const owner = checked.setup
    ? nodeUnitOf(state.input.claim.node_id, state.revision)
    : owners[firstFailedIndex(run)];
  assert.ok(owner);
  return {
    kind: ReleaseGateKind.Routed,
    unit: owner,
    instruction: releaseRevisionInstruction(
      state.input.setup.templates,
      run.verification,
      checked.commands,
      run.outputs.at(-1) ?? "",
    ),
  };
}

function releaseOutcome(
  state: StepsState,
  verified: VerifiedRelease,
  note: AffectedNote,
): ReleaseGate {
  const { checked } = verified;
  const { run, affected } = checked;
  note.verdict = affected?.verdict ?? null;
  const passed = releasePassed(verified);
  state.lastVerification = verificationFactsOf(passed, run.verification);
  state.run.log("release verified", {
    commits: state.checkouts.map((checkout) => checkout.head),
    passed,
    setup: checked.setup,
    exit_codes: run.verification.results.map((result) => result.exit_code),
    ...(affected ? { affected: affected.verdict } : {}),
  });
  if (passed) return { kind: ReleaseGateKind.Passed };
  return routedRelease(state, verified);
}

async function gateRelease(
  state: StepsState,
  note: AffectedNote,
): Promise<ReleaseGate> {
  const verified = await verifyRelease(state);
  if (verified === null) return { kind: ReleaseGateKind.BudgetEnd };
  return releaseOutcome(state, verified, note);
}

function firstFailedIndex(run: VerificationRun): number {
  const results = run.verification.results;
  const index = results.findIndex(
    (result) => result.exit_code !== EXIT_SUCCESS,
  );
  return index === NOT_FOUND ? results.length : index;
}

interface ReleaseCheck {
  run: VerificationRun;
  commands: readonly string[];
  setup: boolean;
  affected: AffectedCheck | null;
}

interface AffectedCheck {
  verdict: AffectedVerdict;
  failed: AffectedRun[];
}

function budgetEndRun(state: StepsState): VerificationRun {
  return {
    verification: { tested_input: testedInputOf(state.checkouts), results: [] },
    directory: "",
    outputs: [],
    flaky: [],
    flaky_failures: [],
    outcome: VerificationClass.BudgetEnd,
  };
}

async function setUpReleaseClones(
  state: StepsState,
  key: string,
  base: string,
): Promise<ReleaseCheck | null> {
  const checkouts = join(key, CHECKOUTS_DIRECTORY);
  const clones: SetupEntry[] = state.setup.map((entry) => ({
    ...entry,
    directory: join(base, layoutOf(checkouts, entry.directory)),
  }));
  const result = await setUpHeads(
    {
      env: state.input.env,
      context: state.run.operationContext,
      deadline: state.agent.budget.wallDeadline(),
      spans: state.run.spans,
      diskFreeRatio: state.input.setup.disk_free_ratio,
      exhausted: () => state.agent.budget.exhausted(),
    },
    clones,
    state.base,
    state.checkouts.map((checkout) => checkout.head),
  );
  if (result.end === SetupEnd.BudgetEnd)
    return {
      run: budgetEndRun(state),
      commands: [],
      setup: true,
      affected: null,
    };
  if (result.end === SetupEnd.Failed)
    return {
      run: result.run,
      commands: result.commands,
      setup: true,
      affected: null,
    };
  return null;
}

async function verifyInReleaseClones(
  state: StepsState,
  commands: readonly string[],
): Promise<ReleaseCheck> {
  const key = state.input.workspaces.nodeKey(state.input.claim.node_id);
  const base = join(key, RELEASE_DIRECTORY);
  const cleanup = state.agent.budget.cleanupContext(state.run.operationContext);
  try {
    const directory = await buildReleaseClones(state, key, base, cleanup);
    const setup = await setUpReleaseClones(state, key, base);
    if (setup !== null) return setup;
    const testedInput = testedInputOf(state.checkouts);
    const owners = commandOwners(state);
    const run = await runVerificationsWithOutput({
      observe: verificationObserver(
        state.run.spans,
        testedCommitOf(testedInput),
        environmentDigestsOf(state.input.setup.repositories),
        {
          context: VerificationContext.Release,
          ownerOf: (index) => owners[index]!.id,
        },
      ),
      directory,
      commands,
      copyRepeated: true,
      reruns: VERIFICATION_RERUNS,
      tested_input: testedInput,
      deadline: state.agent.budget.wallDeadline(),
      context: state.run.operationContext,
      env: state.input.env,
      sandbox: verificationSandbox(state.revision.content.tags, {
        denyRead: state.input.denyRead,
        root: state.input.sandboxRoot,
      }),
      exhausted: () => state.agent.budget.exhausted(),
      baseline: (command) => state.base.runOf(command),
      memo: await memoScopeOf(state, VerificationContext.Release, commands),
    });
    const listed = { run, commands, setup: false, affected: null };
    if (!verificationPassed(run.verification, commands)) return listed;
    const affected = await runAffectedChecks(state, key, base);
    if (affected === null)
      return {
        ...listed,
        run: { ...run, outcome: VerificationClass.BudgetEnd },
      };
    return { ...listed, affected };
  } finally {
    try {
      giveReleaseTrees(state, key, base);
    } finally {
      cleanup.cancel();
    }
  }
}

async function runAffectedChecks(
  state: StepsState,
  key: string,
  base: string,
): Promise<AffectedCheck | null> {
  const checkouts = join(key, CHECKOUTS_DIRECTORY);
  const results: AffectedResult[] = [];
  for (const checkout of state.checkouts) {
    const result = await runAffected({
      env: state.input.env,
      context: state.run.operationContext,
      deadline: state.agent.budget.wallDeadline(),
      exhausted: () => state.agent.budget.exhausted(),
      spans: state.run.spans,
      scope: VerificationContext.Release,
      workspaceKey: key,
      checkout: {
        binding_id: checkout.binding_id,
        name: checkout.name,
        directory: join(base, layoutOf(checkouts, checkout.directory)),
        base_branch: repositoryOf(state, checkout).strategy.base_branch,
        head: checkout.head,
      },
      digests: environmentDigestsOf(state.input.setup.repositories),
      base: state.base,
      sandbox: verificationSandbox(state.revision.content.tags, {
        denyRead: state.input.denyRead,
        root: state.input.sandboxRoot,
      }),
    });
    if ("budgetEnd" in result) return null;
    results.push(result);
  }
  return {
    verdict: nodeVerdict(results.map((result) => result.verdict)),
    failed: results.filter(
      (result): result is AffectedRun =>
        result.verdict === AffectedVerdict.Failed,
    ),
  };
}

function giveReleaseTrees(state: StepsState, key: string, base: string): void {
  const checkouts = join(key, CHECKOUTS_DIRECTORY);
  for (const checkout of state.checkouts) {
    const tree = join(base, layoutOf(checkouts, checkout.directory));
    state.input.workspaces.giveTree(
      {
        address: repositoryOf(state, checkout).address,
        poolClass: PoolClass.Command,
      },
      tree,
      {
        nodeId: state.input.claim.node_id,
        log: (msg, fields) => state.run.log(msg, fields),
      },
    );
  }
  state.input.workspaces.removeSafely(base);
}

async function buildReleaseClones(
  state: StepsState,
  key: string,
  base: string,
  context: Context,
): Promise<string> {
  const checkouts = join(key, CHECKOUTS_DIRECTORY);
  const remaining = () => state.input.claim.expired_at - Date.now();
  state.input.workspaces.removeUnreal(base);
  ensureDirectory(base);
  const current = new Set(
    state.checkouts.map((checkout) => layoutOf(checkouts, checkout.directory)),
  );
  for (const name of readdirSync(base))
    if (!current.has(name))
      rmSync(join(base, name), { recursive: true, force: true });
  for (const checkout of state.checkouts) {
    const directory = join(base, layoutOf(checkouts, checkout.directory));
    const address = repositoryOf(state, checkout).address;
    const env = state.input.env;
    rmSync(directory, { recursive: true, force: true });
    const { source } = await prepareTree({
      pool: state.input.workspaces.pool,
      address,
      poolClass: PoolClass.Command,
      target: directory,
      nodeId: state.input.claim.node_id,
      keepRefs: NO_REFS,
      env,
      context,
      deadlineMs: remaining(),
      fresh: async () => {
        const call = () => ({
          env,
          directory,
          context,
          deadlineMs: remaining(),
        });
        await clonePacked(call(), checkout.directory);
        await fetchLocal(call(), checkout.directory);
        await matchRemote(
          env,
          directory,
          checkout.directory,
          address,
          context,
          remaining(),
        );
        await matchOriginHead(call(), checkout.directory);
        await checkoutDetached(
          env,
          directory,
          checkout.head,
          context,
          remaining(),
        );
        await removeBranches(call());
      },
      reuse: async () => {
        const call = () => ({
          env,
          directory,
          context,
          deadlineMs: remaining(),
        });
        await matchRemote(
          env,
          directory,
          checkout.directory,
          address,
          context,
          remaining(),
        );
        await matchOriginHead(call(), checkout.directory);
        await fetchLocal(call(), checkout.directory);
        const record = await readSetupRecord(call());
        await scrubTree(call(), checkout.head, record?.roots ?? []);
      },
    });
    state.run.log(TREE_PREPARED, { purpose: RELEASE_PURPOSE, source });
  }
  return join(base, layoutOf(checkouts, state.root));
}

function layoutOf(checkouts: string, directory: string): string {
  const path = relative(checkouts, directory);
  assert.ok(!path.startsWith(PARENT) && !isAbsolute(path));
  return path;
}
