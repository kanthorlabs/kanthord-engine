import assert from "node:assert/strict";
import { PromptTemplate } from "../../agent/contract.ts";
import {
  AssetKind,
  CODER_REPORT_SUBJECT,
  type EarlierVerdict,
  type Revision,
  type TaskContent,
} from "../../mission/contract.ts";
import type { ExecutionSetup, RepositoryTransport } from "../contract.ts";
import type { SshAccess } from "../../repository/contract.ts";
import { join } from "node:path";
import {
  BASE_DIRECTORY,
  sshAccessOf,
  workRepositoriesOf,
  type WorkspaceCheckout,
  WorkspaceKind,
  type WorkspaceRoot,
} from "./workspace.ts";
import type { Context } from "../../kernel/context.ts";
import type { NativeAgent } from "./native-agent.ts";
import {
  checkpointGate,
  gatedAgent,
  type GatedAgent,
  isTurnViolation,
  NO_UNCHANGED_TURNS,
  removeRootEntries,
  restoreCheckout,
  unitCommitMessage,
  ViolationEnd,
} from "./turn-gate.ts";
import type { ExecutionRun } from "./execution-run.ts";
import {
  EndReason,
  type ExecutionEnd,
  ExecutionStop,
  type MethodClaim,
} from "./execution-run.ts";
import {
  type AffectedTest,
  renderWorkPrompt,
} from "../../agent/prompt-composer.ts";
import type { SandboxScope } from "../../agent/bash-sandbox.ts";
import { readDeclaration } from "./affected.ts";
import { headCommit } from "./local-git.ts";
import { readPushRecord, writePushRecord } from "./push-record.ts";
import {
  environmentStop,
  infrastructureStop,
  runVerificationsWithOutput,
  testedInputOf,
  VerificationClass,
  verificationPassed,
  type VerificationRun,
  verificationSandbox,
} from "./verification.ts";
import {
  BaseHead,
  runSetup,
  SetupEnd,
  setupEntries,
  type SetupEntry,
  setUpHeads,
} from "./environment-setup.ts";
import { BudgetLimit } from "../../scheduler/contract.ts";
import { setupScriptsOf } from "../../kernel/devcontainer.ts";
import {
  criterionRevisionInstruction,
  type RevisionContext,
  taskRevisionInstruction,
} from "./judgement.ts";
import { isDone, readDoneRecords, writeDoneRecord } from "./done-record.ts";
import {
  earlierSectionOf,
  earlierSectionsOf,
  reportSectionOf,
} from "./earlier-report.ts";
import {
  readAttemptEvidence,
  type Verdict,
  VerdictSource,
} from "./node-reads.ts";
import {
  type JudgedCheckout,
  judgedCheckouts,
  verdictRuleHolds,
} from "./verdict-rule.ts";
import { Phase } from "./telemetry.ts";
import {
  environmentDigestsOf,
  GitStep,
  phaseSpan,
  taskEnd,
  taskFailure,
  taskSpan,
  testedCommitOf,
  VerificationContext,
  verificationObserver,
  withinGit,
} from "./method-telemetry.ts";
import { nodeWork, refreshAtClaim, RefreshResult } from "./base-refresh.ts";
import {
  noProgressDetail,
  NoProgressRule,
  type VerificationFacts,
  verificationFactsOf,
} from "./progress-rule.ts";
import { nodeUnitOf, releaseGate, ReleaseGateKind } from "./release-gate.ts";
import { memoScopeOf, type VerificationMemo } from "./verification-memo.ts";
import { REPORT_MEDIA_TYPE } from "./steps-examine.ts";

export const HEAD_COMMIT_SUBJECT = "Head commit of the node branch";
const NO_TASKS = 0;
const NO_CHECKOUTS = 0;
const NO_LINK_UPDATES = 0;
const NO_PROGRESS_LIMIT = 2;
const ONE_TURN = 1;
const SINGLE_CHECKOUT = 1;
const BASE_MERGED = "base_merged";

export function workUnitsOf(
  nodeId: string,
  revision: Pick<Revision, "filename" | "content" | "tasks">,
): TaskContent[] {
  if (revision.tasks.length > NO_TASKS) return revision.tasks;
  return [nodeUnitOf(nodeId, revision)];
}

export function ownCommandsOf(
  unit: TaskContent,
  revision: Pick<Revision, "content">,
): string[] {
  const node = new Set(revision.content.verifications);
  return unit.content.verifications.filter((command) => !node.has(command));
}

function unitsOf(state: StepsState): TaskContent[] {
  return workUnitsOf(state.input.claim.node_id, state.revision);
}

interface UnitsEnd {
  task: TaskContent | null;
  budgetEnd: boolean;
  completedTasks: number;
  reports: ReadonlyMap<string, string>;
}

function noteReport(
  reports: Map<string, string>,
  unit: TaskContent,
  text: string | undefined,
): void {
  if (text?.trim()) reports.set(unit.id, reportSectionOf(unit, text));
  else reports.delete(unit.id);
}

function reportUnitsOf(
  state: Pick<StepsState, "input" | "revision">,
): TaskContent[] {
  return [
    ...state.revision.tasks,
    nodeUnitOf(state.input.claim.node_id, state.revision),
  ];
}

export function carriedReportsOf(
  state: Pick<StepsState, "earlierReport" | "input" | "revision">,
  done: ReadonlySet<string>,
): Map<string, string> {
  const units = reportUnitsOf(state);
  const earlier = earlierSectionsOf(
    state.earlierReport,
    units.map((unit) => unit.id),
  );
  return new Map(
    units
      .filter((unit) => isDone(done, unit))
      .flatMap((unit) => {
        const section = earlier.get(unit.id);
        return section === undefined ? [] : [[unit.id, section] as const];
      }),
  );
}

export function coderReportTextOf(
  state: Pick<StepsState, "input" | "revision">,
  reports: ReadonlyMap<string, string>,
): string | null {
  const sections = reportUnitsOf(state).flatMap(
    (unit) => reports.get(unit.id) ?? [],
  );
  return sections.length === NO_TASKS ? null : sections.join("\n\n");
}

async function submitCoderReport(
  state: StepsState,
  reports: ReadonlyMap<string, string>,
): Promise<void> {
  const report = coderReportTextOf(state, reports);
  if (report === null) return;
  await state.run.submitEvidence(state.input.claim.node_id, {
    subject: CODER_REPORT_SUBJECT,
    assets: [
      {
        kind: "produced",
        content: {
          media_type: REPORT_MEDIA_TYPE,
          encoding: "base64",
          data: Buffer.from(report, "utf8").toString("base64"),
        },
      },
    ],
  });
}

async function finishImplement(
  state: StepsState,
  end: UnitsEnd,
): Promise<ExecutionEnd> {
  await state.run.spans.within(phaseSpan(Phase.Finish), () =>
    settleImplement(state, end),
  );
  return await state.run.release(
    end.budgetEnd,
    end.budgetEnd && end.completedTasks === NO_TASKS
      ? state.agent.budget.limit()
      : null,
  );
}

async function settleImplement(
  state: StepsState,
  end: UnitsEnd,
): Promise<void> {
  assert.ok(state.checkouts.length > NO_CHECKOUTS);
  assert.ok(end.task === null || end.task.id);
  const cleanup = state.agent.budget.cleanupContext(state.run.operationContext);
  const remaining = () => state.input.claim.expired_at - Date.now();
  try {
    if (end.budgetEnd) {
      await state.agent.abort();
      await checkpointGate(
        state,
        checkpointMessage(state, end.task),
        cleanup,
        ViolationEnd.Stop,
      );
    } else await submitCoderReport(state, end.reports);
    await withinGit(state.run.spans, GitStep.Push, () =>
      pushNodeBranches(state, cleanup, remaining),
    );
    if (!end.budgetEnd) await submitHeadCommits(state, cleanup, remaining);
  } finally {
    cleanup.cancel();
  }
}

async function submitHeadCommits(
  state: StepsState,
  context: Context,
  remaining: () => number,
): Promise<void> {
  for (const checkout of state.checkouts)
    checkout.head = await headCommit(
      state.input.env,
      checkout.directory,
      context,
      remaining(),
    );
  await state.run.submitEvidence(state.input.claim.node_id, {
    subject: HEAD_COMMIT_SUBJECT,
    assets: state.checkouts.map((checkout) => ({
      kind: "repository",
      address: {
        kind: "repository",
        binding_id: checkout.binding_id,
        commit: checkout.head,
      },
    })),
  });
}

function checkpointMessage(
  state: StepsState,
  task: TaskContent | null,
): string {
  return unitCommitMessage(
    state,
    task ?? nodeUnitOf(state.input.claim.node_id, state.revision),
  );
}

async function pushNodeBranches(
  state: StepsState,
  context: Context,
  remaining: () => number,
): Promise<void> {
  for (const checkout of state.checkouts) {
    const key = {
      nodeKey: state.input.workspaces.nodeKey(state.input.claim.node_id),
      nodeBranch: state.nodeBranch,
      bindingId: checkout.binding_id,
    };
    const head = await headCommit(
      state.input.env,
      checkout.directory,
      context,
      remaining(),
    );
    writePushRecord(key, {
      confirmed: readPushRecord(key)?.confirmed ?? null,
      pending: head,
    });
    await state.input.transport.pushNodeBranch(
      checkout.directory,
      state.nodeBranch,
      context,
      remaining(),
      sshAccessOf(state.input.sshAccess, checkout.binding_id),
    );
    writePushRecord(key, { confirmed: head, pending: null });
  }
}

export function repositoryOf(
  state: Pick<StepsState, "input">,
  checkout: WorkspaceCheckout,
): ExecutionSetup["repositories"][number] {
  const repository = state.input.setup.repositories.find(
    (row) => row.binding_id === checkout.binding_id,
  );
  assert.ok(repository);
  return repository;
}

async function checkpointOnStop(
  state: StepsState,
  stopped: ExecutionStop,
): Promise<void> {
  const cleanup = state.run.cleanupContext();
  const remaining = () => state.input.claim.expired_at - Date.now();
  try {
    await state.agent.abort();
    if (!isTurnViolation(stopped.code))
      await checkpointGate(
        state,
        checkpointMessage(state, state.task ?? null),
        cleanup,
        ViolationEnd.Restore,
      );
    await pushNodeBranches(state, cleanup, remaining);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const reason = await state.run.reasonOf(error);
    state.run.log("checkpoint failed", reason === null ? {} : { reason });
  } finally {
    cleanup.cancel();
  }
}

export type TaskRunner = (
  state: StepsState,
  task: TaskContent,
  instruction: string | null,
) => Promise<TaskResult>;

export async function runStepsImplement(
  state: StepsState,
  taskRunner: TaskRunner = runTask,
): Promise<ExecutionEnd> {
  const spans = state.run.spans;
  try {
    const checked = await spans.within(phaseSpan(Phase.Start), () =>
      startImplement(state),
    );
    const end = checked.budgetEnd
      ? {
          task: checked.budgetEnd.task,
          budgetEnd: true,
          completedTasks: NO_TASKS,
          reports: new Map(),
        }
      : await spans.within(phaseSpan(Phase.Tasks), () =>
          runUnits(state, checked, taskRunner),
        );
    return await finishImplement(state, end);
  } catch (error) {
    const stopped = await state.run.stopOf(error);
    if (stopped.reason !== EndReason.Revoked)
      await checkpointOnStop(state, stopped);
    throw stopped;
  } finally {
    await state.base.giveBack();
    state.input.workspaces.release(
      state.input.workspaces.nodeKey(state.input.claim.node_id),
      WorkspaceKind.Node,
    );
  }
}

async function startImplement(state: StepsState): Promise<StartCheck> {
  assert.ok(state.checkouts.length > NO_CHECKOUTS);
  state.refreshed = await refreshAtClaim(state);
  if (state.refreshed === RefreshResult.BudgetEnd)
    return {
      pending: [],
      node: null,
      done: new Set(),
      budgetEnd: { task: null },
    };
  return await startCheck(state);
}

async function runUnits(
  state: StepsState,
  checked: StartCheck,
  taskRunner: TaskRunner,
): Promise<UnitsEnd> {
  const completed = new Set<string>();
  const reports = carriedReportsOf(state, checked.done);
  let units: readonly PendingTask[] = withSetupInstruction(
    checked.pending,
    state.setupInstruction,
  );
  let nodeInstruction = checked.node;
  let planned = true;
  while (!state.agent.budget.exhausted()) {
    const ran = await runPending(state, units, nodeInstruction, taskRunner, {
      done: checked.done,
      completed,
      reports,
      planned,
    });
    if (ran.budgetEnd) return ran;
    if (planned) state.unchangedTurns = NO_UNCHANGED_TURNS;
    planned = false;
    nodeInstruction = null;
    const gate = await releaseGate(state);
    if (gate.kind === ReleaseGateKind.Passed)
      return {
        task: null,
        budgetEnd: false,
        completedTasks: completed.size,
        reports,
      };
    if (gate.kind === ReleaseGateKind.BudgetEnd) break;
    state.run.log("release failure routed", { task_id: gate.unit.id });
    units = [{ task: gate.unit, instruction: gate.instruction }];
  }
  return {
    task: state.task ?? null,
    budgetEnd: true,
    completedTasks: completed.size,
    reports,
  };
}

function withSetupInstruction(
  pending: readonly PendingTask[],
  instruction: string | null,
): readonly PendingTask[] {
  const [first, ...rest] = pending;
  if (instruction === null || !first || first.instruction !== null)
    return pending;
  return [{ ...first, instruction }, ...rest];
}

interface PendingScope {
  done: ReadonlySet<string>;
  completed: Set<string>;
  reports: Map<string, string>;
  planned: boolean;
}

async function runPending(
  state: StepsState,
  pending: readonly PendingTask[],
  node: NodeInstruction | null,
  taskRunner: TaskRunner,
  { done, completed, reports, planned }: PendingScope,
): Promise<UnitsEnd> {
  assert.ok(pending.length <= unitsOf(state).length);
  const units = pending.map(({ task, instruction }) => ({
    task,
    verdict: false,
    round: null as number | null,
    run: () => taskRunner(state, task, instruction),
  }));
  if (node !== null) {
    const unit = nodeUnitOf(state.input.claim.node_id, state.revision);
    units.push({
      task: unit,
      verdict: true,
      round: node.round,
      run: () => runNodeInstruction(state, unit, node),
    });
  }
  for (const { task, verdict, round, run } of units) {
    state.task = task;
    state.revisionCount = 0;
    if (planned) state.unchangedTurns = NO_UNCHANGED_TURNS;
    const result = await state.run.spans.within(
      taskSpan(state.run.spans, task, round),
      run,
      (ended) => taskEnd(ended, state.revisionCount),
      (error) => taskFailure(error, state.revisionCount),
    );
    if (result.kind === TaskResultKind.BudgetEnd)
      return { task, budgetEnd: true, completedTasks: completed.size, reports };
    noteReport(reports, task, state.agent.lastText());
    if (verdict || (result.recorded && !isDone(done, task)))
      completed.add(task.id);
  }
  return {
    task: null,
    budgetEnd: false,
    completedTasks: completed.size,
    reports,
  };
}

function recordTaskVerification(
  state: StepsState,
  unit: TaskContent,
  checked: CheckedRun,
): boolean {
  const { verification } = checked;
  const passed = verificationPassed(verification, checked.commands);
  state.lastVerification = verificationFactsOf(passed, verification);
  state.run.noteVerification(state.lastVerification?.timed_out ?? false);
  state.run.log("task verified", {
    task_id: unit.id,
    commit: headSetOf(state.checkouts),
    passed,
    exit_codes: verification.results.map((result) => result.exit_code),
  });
  return passed;
}

function revisionInstructionOf(state: StepsState, checked: CheckedRun): string {
  return taskRevisionInstruction(
    state.input.setup.templates,
    checked.verification,
    checked.commands,
    checked.outputs.at(-1) ?? "",
  );
}

function reviseNodeInstruction(
  state: StepsState,
  checked: CheckedRun,
  ruled: boolean,
): string {
  if (ruled) countUnchangedTurn(state, NoProgressRule.VerdictRuleUnmet);
  const instruction = revisionInstructionOf(state, checked);
  state.revisionCount++;
  return instruction;
}

async function runNodeInstruction(
  state: StepsState,
  unit: TaskContent,
  node: NodeInstruction,
): Promise<TaskResult> {
  const budget = state.agent.budget;
  const ended: TaskResult = { kind: TaskResultKind.BudgetEnd };
  const commands = ownCommandsOf(unit, state.revision);
  const agent = gatedAgent(state, unitCommitMessage(state, unit));
  let ruled = node.judged.length > NO_CHECKOUTS;
  let instruction = node.text;
  let template: PromptTemplate = PromptTemplate.CriterionRevision;
  let revised = false;
  state.run.log("node instruction started", { task_id: unit.id, ruled });
  while (!budget.exhausted()) {
    await state.run.checkClaim();
    const unchangedTurns = state.unchangedTurns;
    await agent.instruct(taskWork(state, unit), instruction, template);
    if (budget.exhausted()) return ended;
    if (ruled) ruled = await recheckVerdictRule(state, unit, node.judged);
    else if (revised && !agent.changed())
      countUnchangedTurn(state, NoProgressRule.UnchangedRevision);
    if (ruled && verdictTurnRetried(state, unit, unchangedTurns)) continue;
    const checked = await verifyCommands(state, unit, commands);
    const passed = recordTaskVerification(state, unit, checked);
    if (passed) return await completeUnit(state, unit, agent);
    if (budget.exhausted()) return ended;
    instruction = reviseNodeInstruction(state, checked, ruled);
    template = PromptTemplate.TaskRevision;
    revised = true;
  }
  return ended;
}

async function recheckVerdictRule(
  state: StepsState,
  unit: TaskContent,
  judged: readonly JudgedCheckout[],
): Promise<boolean> {
  const holds = await verdictRuleHolds(state, judged);
  state.run.log("verdict rule checked", {
    task_id: unit.id,
    commit: headSetOf(state.checkouts),
    holds,
  });
  return !holds;
}

function verdictTurnRetried(
  state: StepsState,
  unit: TaskContent,
  unchangedTurns: number,
): boolean {
  state.unchangedTurns = unchangedTurns;
  if (state.unchangedTurns + ONE_TURN >= NO_PROGRESS_LIMIT) {
    state.run.log("verdict rule waived for review", {
      task_id: unit.id,
      commit: headSetOf(state.checkouts),
    });
    return false;
  }
  countUnchangedTurn(state, NoProgressRule.VerdictRuleUnmet);
  state.revisionCount++;
  return true;
}

export const TaskResultKind = {
  Complete: "complete",
  BudgetEnd: "budget_end",
} as const;
export type TaskResult =
  | { kind: typeof TaskResultKind.Complete; recorded: boolean }
  | { kind: typeof TaskResultKind.BudgetEnd };

async function completeUnit(
  state: StepsState,
  unit: TaskContent,
  agent: GatedAgent,
): Promise<TaskResult> {
  return {
    kind: TaskResultKind.Complete,
    recorded: await writeDoneRecord(state, unit, agent.commits()),
  };
}

export async function runTask(
  state: StepsState,
  task: TaskContent,
  initialInstruction: string | null = null,
): Promise<TaskResult> {
  const budget = state.agent.budget;
  let instruction = initialInstruction;
  const ended: TaskResult = { kind: TaskResultKind.BudgetEnd };
  state.run.log("task started", { task_id: task.id });
  const agent = gatedAgent(state, unitCommitMessage(state, task));
  while (!budget.exhausted()) {
    await state.run.checkClaim();
    if (instruction === null) await agent.prompt(taskWork(state, task));
    else
      await agent.instruct(
        taskWork(state, task),
        instruction,
        PromptTemplate.TaskRevision,
      );
    if (budget.exhausted()) return ended;
    if (instruction !== null && !agent.changed())
      countUnchangedTurn(state, NoProgressRule.UnchangedRevision);
    state.run.log("task committed", {
      task_id: task.id,
      commit: headSetOf(state.checkouts),
    });
    const checked = await verifyTaskRun(state, task);
    if (recordTaskVerification(state, task, checked))
      return await completeUnit(state, task, agent);
    instruction = revisionInstructionOf(state, checked);
    state.revisionCount++;
  }
  return ended;
}

function countUnchangedTurn(state: StepsState, rule: NoProgressRule): void {
  state.unchangedTurns++;
  if (state.unchangedTurns >= NO_PROGRESS_LIMIT)
    state.run.stop(
      EndReason.NoProgress,
      null,
      noProgressDetail({
        rule,
        count: state.unchangedTurns,
        limit: NO_PROGRESS_LIMIT,
        verification: state.lastVerification,
      }),
    );
}

export interface StepsInput {
  claim: MethodClaim;
  setup: ExecutionSetup;
  workspaces: WorkspaceRoot;
  transport: RepositoryTransport;
  sshAccess: ReadonlyMap<string, SshAccess>;
  env: NodeJS.ProcessEnv;
  denyRead: readonly string[];
  sandboxRoot?: string;
}
export interface StepsState {
  input: StepsInput;
  run: ExecutionRun;
  agent: NativeAgent;
  revision: Revision;
  root: string;
  checkouts: WorkspaceCheckout[];
  nodeBranch: string;
  verdict: Verdict | null;
  cleared: string | null;
  unblockReason: string | null;
  earlierVerdicts: EarlierVerdict[];
  earlierReport: string | null;
  unchangedTurns: number;
  refreshed: RefreshResult | null;
  lastVerification: VerificationFacts;
  revisionCount: number;
  setup: SetupEntry[];
  affectedTests: AffectedTest[];
  base: BaseHead;
  setupPending: boolean;
  setupInstruction: string | null;
  memo: VerificationMemo;
  task?: TaskContent;
}

async function affectedTestsOf(
  input: StepsInput,
  run: ExecutionRun,
  checkouts: readonly WorkspaceCheckout[],
  deadline: number,
): Promise<AffectedTest[]> {
  const tests: AffectedTest[] = [];
  for (const checkout of checkouts) {
    const declaration = await readDeclaration(
      input.env,
      checkout.directory,
      repositoryOf({ input }, checkout).strategy.base_branch,
      run.operationContext,
      deadline - Date.now(),
    );
    if (declaration === null || "error" in declaration) continue;
    tests.push({
      name: checkout.name,
      command: declaration.command,
      gate_files: declaration.gate_files,
    });
  }
  return tests;
}

export async function prepareStepsWorkspace(
  input: StepsInput,
  run: ExecutionRun,
  sandbox: SandboxScope | null,
) {
  assert.ok(input.setup.repositories.length > NO_CHECKOUTS);
  assert.equal(input.claim.execution_id, input.setup.execution_id);
  const pushed = new Set(
    (await readAttemptEvidence(run)).flatMap((evidence) =>
      evidence.assets.flatMap((asset) =>
        asset.kind === AssetKind.Repository ? [asset.address.binding_id] : [],
      ),
    ),
  );
  const deadline = Math.min(
    input.claim.created_at + input.setup.resource_budget.wall_time_ms,
    input.claim.expired_at,
  );
  const prepared = await input.workspaces.prepareImplement({
    env: input.env,
    nodeId: input.claim.node_id,
    nodeBranch: input.claim.node_branch,
    pushed,
    repositories: input.setup.repositories,
    log: (msg, fields) => run.log(msg, fields),
    transport: input.transport,
    sshAccess: input.sshAccess,
    context: run.operationContext,
    deadlineMs: deadline - Date.now(),
  });
  const key = input.workspaces.nodeKey(input.claim.node_id);
  const setupInput = {
    env: input.env,
    context: run.operationContext,
    deadline,
    spans: run.spans,
    diskFreeRatio: input.setup.disk_free_ratio,
  };
  let base: BaseHead | null = null;
  try {
    for (const checkout of prepared.checkouts)
      await restoreCheckout(
        input.env,
        checkout,
        input.claim.node_branch,
        checkout.head,
        run.operationContext,
        () => deadline - Date.now(),
      );
    const setup = await setupEntries(
      setupInput,
      prepared.checkouts.map((checkout) => ({
        repository: repositoryOf({ input }, checkout),
        directory: checkout.directory,
      })),
    );
    const affectedTests = await affectedTestsOf(
      input,
      run,
      prepared.checkouts,
      deadline,
    );
    base = new BaseHead(
      setupInput,
      {
        directory: join(key, BASE_DIRECTORY),
        sandbox,
        trees: {
          workspaces: input.workspaces,
          nodeId: input.claim.node_id,
          addresses: new Map(
            input.setup.repositories.map(({ name, address }) => [
              name,
              address,
            ]),
          ),
          log: (msg, fields) => run.log(msg, fields),
        },
      },
      setup,
    );
    const result = await setUpHeads(
      setupInput,
      setup,
      base,
      prepared.checkouts.map((checkout) => checkout.head),
    );
    run.log("environment setup", {
      end: result.end,
      commands: setupCommandsOf(setup).length,
    });
    if (result.end === SetupEnd.BudgetEnd)
      throw new ExecutionStop(EndReason.BudgetEnd, BudgetLimit.WallTime);
    const failed = result.end === SetupEnd.Failed;
    if (failed)
      run.log("setup failed on the node head", {
        exit_codes: result.run.verification.results.map(
          (entry) => entry.exit_code,
        ),
      });
    return {
      ...prepared,
      nodeBranch: input.claim.node_branch,
      setup,
      affectedTests,
      base,
      setupPending: failed,
      setupInstruction: failed
        ? taskRevisionInstruction(
            input.setup.templates,
            result.run.verification,
            result.commands,
            result.run.outputs.at(-1) ?? "",
          )
        : null,
    };
  } catch (error) {
    await base?.giveBack();
    input.workspaces.release(key, WorkspaceKind.Node);
    throw error;
  }
}

export function taskWork(state: StepsState, task: TaskContent) {
  if (task.id === state.input.claim.node_id) return nodeWork(state);
  return renderWorkPrompt(state.input.setup.templates, {
    node_id: task.id,
    revision: state.input.claim.pinned_revision,
    content: task.content,
    repositories: implementRepositoriesOf(state),
    affected_tests: state.affectedTests,
    node: state.revision.content,
    earlier_report: earlierSectionOf(state, task.id),
  });
}

export function implementRepositoriesOf(state: StepsState) {
  return workRepositoriesOf(
    state.root,
    state.checkouts.map((checkout) => ({
      name: checkout.name,
      directory: checkout.directory,
      base_branch: repositoryOf(state, checkout).strategy.base_branch,
    })),
  );
}

export interface CheckedRun extends VerificationRun {
  commands: readonly string[];
}

export function verifyTaskRun(
  state: StepsState,
  task: TaskContent,
): Promise<CheckedRun> {
  return verifyCommands(state, task, ownCommandsOf(task, state.revision));
}

async function pendingSetup(state: StepsState): Promise<CheckedRun | null> {
  if (!state.setupPending) return null;
  const result = await runSetup(
    {
      env: state.input.env,
      context: state.run.operationContext,
      deadline: state.agent.budget.wallDeadline(),
      spans: state.run.spans,
      diskFreeRatio: state.input.setup.disk_free_ratio,
      exhausted: () => state.agent.budget.exhausted(),
    },
    state.setup,
  );
  if (result.end === SetupEnd.Pass) {
    state.setupPending = false;
    return null;
  }
  if (result.end === SetupEnd.BudgetEnd) {
    state.agent.budget.wallDeadlineReached();
    return {
      verification: {
        tested_input: testedInputOf(state.checkouts),
        results: [],
      },
      directory: "",
      outputs: [],
      flaky: [],
      flaky_failures: [],
      outcome: VerificationClass.BudgetEnd,
      commands: setupCommandsOf(state.setup),
    };
  }
  return { ...result.run, commands: result.commands };
}

function setupCommandsOf(entries: readonly SetupEntry[]): string[] {
  return entries.flatMap((entry) =>
    entry.environment === null ? [] : setupScriptsOf(entry.environment),
  );
}

async function verifyCommands(
  state: StepsState,
  task: TaskContent,
  commands: readonly string[],
): Promise<CheckedRun> {
  const setup = await pendingSetup(state);
  if (setup !== null) return setup;
  const testedInput = testedInputOf(state.checkouts);
  const context =
    task.id === state.input.claim.node_id
      ? VerificationContext.Node
      : VerificationContext.Task;
  const run = await runVerificationsWithOutput({
    observe: verificationObserver(
      state.run.spans,
      testedCommitOf(testedInput),
      environmentDigestsOf(state.input.setup.repositories),
      { context, ownerOf: () => task.id },
    ),
    memo: await memoScopeOf(state, context, commands),
    directory: state.root,
    commands,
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
  });
  if (run.outcome === VerificationClass.BudgetEnd)
    state.agent.budget.wallDeadlineReached();
  const cleanup = state.agent.budget.cleanupContext(state.run.operationContext);
  try {
    for (const checkout of state.checkouts)
      await restoreCheckout(
        state.input.env,
        checkout,
        state.nodeBranch,
        checkout.head,
        cleanup,
        () => state.input.claim.expired_at - Date.now(),
      );
    removeRootEntries(state);
  } finally {
    cleanup.cancel();
  }
  const stop = infrastructureStop(run) ?? environmentStop(run);
  if (stop) throw stop;
  return { ...run, commands };
}

function headSetOf(checkouts: readonly WorkspaceCheckout[]): string {
  assert.ok(checkouts.length >= SINGLE_CHECKOUT);
  if (checkouts.length === SINGLE_CHECKOUT) return checkouts[0]!.head;
  return checkouts
    .map((checkout) => `${checkout.name}=${checkout.head}`)
    .join(",");
}

export interface PendingTask {
  task: TaskContent;
  instruction: string | null;
}

export interface NodeInstruction {
  text: string;
  judged: JudgedCheckout[];
  round: number | null;
}

export interface StartCheck {
  pending: PendingTask[];
  node: NodeInstruction | null;
  done: ReadonlySet<string>;
  budgetEnd: { task: TaskContent | null } | null;
}

function revisionContextOf(
  state: StepsState,
  findings: RevisionContext["findings"],
): RevisionContext {
  return {
    findings,
    unblockReason: state.unblockReason,
    earlierVerdicts: state.earlierVerdicts,
  };
}

function unrecordedNodeInstruction(state: StepsState): NodeInstruction | null {
  if (state.unblockReason === null)
    return state.cleared === null
      ? null
      : { text: state.cleared, judged: [], round: null };
  return {
    text: criterionRevisionInstruction(
      state.input.setup.templates,
      state.cleared,
      revisionContextOf(state, []),
    ),
    judged: [],
    round: null,
  };
}

async function nodeInstructionOf(
  state: StepsState,
): Promise<NodeInstruction | null> {
  const node = await verdictNodeInstruction(state);
  if (node !== null || state.unblockReason === null) return node;
  return unrecordedNodeInstruction(state);
}

async function verdictNodeInstruction(
  state: StepsState,
): Promise<NodeInstruction | null> {
  if (state.verdict === null) return unrecordedNodeInstruction(state);
  const judged = await judgedCheckouts(state, state.verdict.judged);
  if (
    state.verdict.source === VerdictSource.FailedChecks &&
    state.refreshed === RefreshResult.Merged
  ) {
    state.run.log("verdict planned", {
      commit: headSetOf(state.checkouts),
      judged: judged.map(({ checkout }) => checkout.name),
      holds: false,
      skipped: BASE_MERGED,
      link_updates: state.verdict.linkUpdates ?? NO_LINK_UPDATES,
    });
    return null;
  }
  const holds =
    judged.length > NO_CHECKOUTS && (await verdictRuleHolds(state, judged));
  state.run.log("verdict planned", {
    commit: headSetOf(state.checkouts),
    judged: judged.map(({ checkout }) => checkout.name),
    holds,
  });
  if (holds) return null;
  return {
    text: criterionRevisionInstruction(
      state.input.setup.templates,
      state.verdict.text,
      revisionContextOf(state, state.verdict.findings),
    ),
    judged,
    round: state.verdict.round,
  };
}

export async function startCheck(state: StepsState): Promise<StartCheck> {
  assert.ok(state.checkouts.length > NO_CHECKOUTS);
  const node = await nodeInstructionOf(state);
  const done = await readDoneRecords(state);
  const pending = unitsOf(state)
    .filter((task) => !isDone(done, task))
    .map((task) => ({ task, instruction: null }));
  state.run.log("units planned", {
    commit: headSetOf(state.checkouts),
    pending: pending.map(({ task }) => task.id),
  });
  return { pending, node, done, budgetEnd: null };
}
