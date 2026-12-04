import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { simpleGit } from "simple-git";
import { background, DeadlineExceeded } from "../../kernel/context.ts";
import { createIdentity } from "../../kernel/identity.ts";
import {
  hostEnvironment,
  overrideEnvironment,
  temporary,
} from "../../kernel/test-support.ts";
import { RepositoryErrorCode } from "../../repository/contract.ts";
import {
  ExecutionIntent,
  type ExecutionSetup,
  type RepositoryTransport,
} from "../contract.ts";
import { anthropicSetup } from "../test-support.ts";
import { ExecutionBudget } from "./budget.ts";
import { StepKind } from "./chain.ts";
import { GitProcessCount } from "./local-git.ts";
import { workspaceNode } from "./step-workspace-node.ts";
import {
  workspaceReviewBase,
  workspaceReviewSnapshot,
} from "./step-workspace-review.ts";
import {
  everyBindingSshAccess,
  transport as localTransport,
  repositorySetup,
} from "./test-support.ts";
import { baseTreePort } from "./worker-ports.ts";
import { WorkspaceRoot } from "./workspace.ts";
import {
  BASE_DIRECTORY,
  CHECKOUTS_DIRECTORY,
  RELEASE_DIRECTORY,
  REVIEW_DIRECTORY,
} from "./workspace-layout.ts";

const WALL_TIME_MS = 60000;
const CLAIM_LIFETIME_MS = 120000;
const BUDGET_WALL_TIME_MS = 90000;
const GIT_WINDOW_MS = 1000;
const TRANSPORT_WINDOW_MS = 5000;
const EXECUTABLE_MODE = 0o755;
const NO_PROCESSES = 0;
const NO_TREES = 0;
const COMMIT = "0".repeat(40);
const NODE_BRANCH = "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA";
const IDENTITY = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.invalid",
];

interface FakeGit {
  env: NodeJS.ProcessEnv;
  marker: string;
}

function fakeGit(t: TestContext, answers = ""): FakeGit {
  const bin = temporary(t);
  const marker = join(bin, "ran");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n${answers}touch '${marker}'\nexec sleep 30\n`,
  );
  chmodSync(join(bin, "git"), EXECUTABLE_MODE);
  const env = hostEnvironment();
  return { env: { ...env, PATH: `${bin}:${env.PATH}` }, marker };
}

function refusingTransport(calls: string[]): RepositoryTransport {
  const refuse = (name: string) => async () => {
    calls.push(name);
    throw new Error(name);
  };
  return {
    clone: refuse("clone"),
    fetchAndCheckout: refuse("fetchAndCheckout"),
    fetchBase: refuse("fetchBase"),
    pushNodeBranch: refuse("pushNodeBranch"),
    cloneSnapshot: refuse("cloneSnapshot"),
    refreshSnapshot: refuse("refreshSnapshot"),
  };
}

async function origin(t: TestContext): Promise<string> {
  const directory = join(temporary(t), "origin");
  mkdirSync(directory);
  const git = simpleGit(directory);
  await git.raw(["init", "-b", "main"]);
  await git.raw([...IDENTITY, "commit", "--allow-empty", "-m", "base"]);
  return directory;
}

type WorkspaceStep =
  | typeof workspaceNode
  | typeof workspaceReviewBase
  | typeof workspaceReviewSnapshot;

interface Wall {
  created_at: number;
  wall_time_ms: number;
}

interface StepInput {
  address: string;
  wall: () => Wall;
  intent?: ExecutionIntent;
  transport?: RepositoryTransport;
}

interface StepRun {
  workspaces: WorkspaceRoot;
  nodeId: string;
  address: string;
  transportCalls: string[];
  budget: ExecutionBudget;
  setup: ExecutionSetup;
  run(step: WorkspaceStep, env: NodeJS.ProcessEnv): Promise<StepKind>;
}

function stepRun(
  t: TestContext,
  { address, wall, intent = ExecutionIntent.Implement, transport }: StepInput,
): StepRun {
  const workspaces = WorkspaceRoot.open(temporary(t));
  const nodeId = createIdentity("node");
  const transportCalls: string[] = [];
  const setup = anthropicSetup({
    intent,
    repositories: [{ ...repositorySetup(), address }],
  });
  const claim = {
    execution_id: setup.execution_id,
    node_id: nodeId,
    node_branch: NODE_BRANCH,
    created_at: Date.now(),
    expired_at: Date.now() + CLAIM_LIFETIME_MS,
  };
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: { wall_time_ms: BUDGET_WALL_TIME_MS },
  });
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  return {
    workspaces,
    nodeId,
    address,
    transportCalls,
    budget,
    setup,
    async run(step, env) {
      const started = wall();
      claim.created_at = started.created_at;
      setup.resource_budget = { wall_time_ms: started.wall_time_ms };
      const result = await step.run(
        {
          claim,
          setup,
          sshAccess: everyBindingSshAccess,
          attemptEvidence: [],
          reviewRound: { round: 1, final: false, review_base: null },
        } as never,
        null as never,
        {
          run: { operationContext: background, log: () => {} },
          budget,
          context: background,
          resources,
          host: {
            workspaces,
            transport: transport ?? refusingTransport(transportCalls),
            env,
          },
          ports: {},
        } as never,
      );
      return result.kind;
    },
  };
}

function reachedWall(): Wall {
  return { created_at: Date.now() - WALL_TIME_MS, wall_time_ms: WALL_TIME_MS };
}

function shortWall(): Wall {
  return { created_at: Date.now(), wall_time_ms: GIT_WINDOW_MS };
}

for (const [name, step, intent] of [
  ["workspace.node", workspaceNode, ExecutionIntent.Implement],
  ["workspace.review(base)", workspaceReviewBase, ExecutionIntent.Examine],
  [
    "workspace.review(snapshot)",
    workspaceReviewSnapshot,
    ExecutionIntent.Examine,
  ],
] as const)
  test(`regression: ${name} at a reached wall deadline ends with budget_end and starts no git process and no transport call`, async (t) => {
    const git = fakeGit(t);
    const at = stepRun(t, {
      address: await origin(t),
      wall: reachedWall,
      intent,
    });
    assert.equal(await at.run(step, git.env), StepKind.BudgetEnd);
    assert.equal(at.budget.exhausted(), true);
    assert.equal(existsSync(git.marker), false);
    assert.deepEqual(at.transportCalls, []);
  });

async function nodeCheckout(at: StepRun, directory: string): Promise<void> {
  mkdirSync(join(directory, ".."), { recursive: true });
  await simpleGit().clone(at.address, directory);
}

test("regression: a node checkout origin read that outlives the wall deadline ends with budget_end and keeps the node checkout", async (t) => {
  const git = fakeGit(t);
  const at = stepRun(t, { address: await origin(t), wall: shortWall });
  const checkout = at.workspaces.nodeDirectory(at.nodeId, "repo");
  await nodeCheckout(at, checkout);
  assert.equal(await at.run(workspaceNode, git.env), StepKind.BudgetEnd);
  assert.equal(existsSync(join(checkout, ".git")), true);
  assert.deepEqual(at.transportCalls, []);
});

test("regression: a node checkout origin read with no time left rejects with DeadlineExceeded, starts no git process and keeps the node checkout", async (t) => {
  const at = stepRun(t, { address: await origin(t), wall: reachedWall });
  const checkout = at.workspaces.nodeDirectory(at.nodeId, "repo");
  await nodeCheckout(at, checkout);
  const processes = new GitProcessCount();
  await assert.rejects(
    processes.within(() =>
      at.workspaces.prepareImplement({
        env: hostEnvironment(),
        nodeId: at.nodeId,
        nodeBranch: NODE_BRANCH,
        pushed: new Set(),
        repositories: at.setup.repositories,
        transport: refusingTransport(at.transportCalls),
        sshAccess: everyBindingSshAccess,
        context: background,
        deadlineMs: 0,
      }),
    ),
    DeadlineExceeded,
  );
  assert.equal(processes.count, NO_PROCESSES);
  assert.equal(existsSync(join(checkout, ".git")), true);
  assert.deepEqual(at.transportCalls, []);
});

test("regression: a node checkout normalisation that outlives the wall deadline ends with budget_end and keeps the node checkout", async (t) => {
  const address = await origin(t);
  const git = fakeGit(
    t,
    `case "$*" in *"--get remote.origin.url"*) echo '${address}'; exit 0;; esac\n`,
  );
  const at = stepRun(t, { address, wall: shortWall });
  const checkout = at.workspaces.nodeDirectory(at.nodeId, "repo");
  await nodeCheckout(at, checkout);
  assert.equal(await at.run(workspaceNode, git.env), StepKind.BudgetEnd);
  assert.equal(existsSync(git.marker), true);
  assert.equal(existsSync(join(checkout, ".git")), true);
  assert.deepEqual(at.transportCalls, []);
});

test("regression: a leftover release tree read that outlives the wall deadline ends with budget_end and keeps the leftover tree", async (t) => {
  const git = fakeGit(t);
  const at = stepRun(t, { address: await origin(t), wall: shortWall });
  const leftover = join(
    at.workspaces.nodeKey(at.nodeId),
    RELEASE_DIRECTORY,
    "repo",
  );
  await nodeCheckout(at, leftover);
  assert.equal(await at.run(workspaceNode, git.env), StepKind.BudgetEnd);
  assert.equal(existsSync(join(leftover, ".git")), true);
  assert.deepEqual(at.transportCalls, []);
});

function preparation(at: StepRun) {
  return {
    env: hostEnvironment(),
    executionId: at.setup.execution_id,
    nodeId: at.nodeId,
    nodeBranch: NODE_BRANCH,
    pushed: new Set<string>(),
    repositories: at.setup.repositories,
    transport: refusingTransport(at.transportCalls),
    sshAccess: everyBindingSshAccess,
    context: background,
    deadlineMs: 0,
  };
}

test("regression: a coder tree clone with no time left rejects with DeadlineExceeded and calls no transport", async (t) => {
  const at = stepRun(t, { address: await origin(t), wall: reachedWall });
  await assert.rejects(
    at.workspaces.prepareImplement(preparation(at)),
    DeadlineExceeded,
  );
  assert.deepEqual(at.transportCalls, []);
});

test("regression: a review tree clone with no time left rejects with DeadlineExceeded and calls no transport", async (t) => {
  const at = stepRun(t, { address: await origin(t), wall: reachedWall });
  await assert.rejects(
    at.workspaces.prepareExamine(preparation(at)),
    DeadlineExceeded,
  );
  assert.deepEqual(at.transportCalls, []);
});

test("regression: a leftover review tree of another repository read with no time left never enters the pool", async (t) => {
  const at = stepRun(t, { address: await origin(t), wall: reachedWall });
  const leftover = join(
    at.workspaces.nodeKey(at.nodeId),
    REVIEW_DIRECTORY,
    CHECKOUTS_DIRECTORY,
    "repo",
  );
  mkdirSync(join(leftover, ".."), { recursive: true });
  await simpleGit().clone(await origin(t), leftover);
  await assert.rejects(
    at.workspaces.prepareExamine(preparation(at)),
    DeadlineExceeded,
  );
  assert.equal(at.workspaces.pool.trees().length, NO_TREES);
});

test("regression: a leftover base tree of another repository taken at a reached wall deadline never enters the pool", async (t) => {
  const at = stepRun(t, { address: await origin(t), wall: reachedWall });
  const [repository] = at.setup.repositories;
  assert.ok(repository);
  const leftover = join(
    at.workspaces.nodeKey(at.nodeId),
    BASE_DIRECTORY,
    repository.name,
  );
  mkdirSync(join(leftover, ".."), { recursive: true });
  await simpleGit().clone(await origin(t), leftover);
  const port = baseTreePort({
    workspaces: at.workspaces,
    nodeId: at.nodeId,
    env: hostEnvironment(),
    repositories: at.setup.repositories,
    addressOf: () => at.address,
    log: () => {},
    run: { failureOf: async (error) => assert.fail(String(error)) },
  });
  await assert.rejects(
    port.takeBase(
      {
        binding_id: repository.binding_id,
        name: repository.name,
        directory: leftover,
      },
      COMMIT,
      { context: background, deadline: Date.now() },
    ),
    DeadlineExceeded,
  );
  assert.equal(at.workspaces.pool.trees().length, NO_TREES);
});

test("regression: a transport clone that outlives the wall deadline ends with budget_end and not git_failed", async (t) => {
  const address = await origin(t);
  const git = fakeGit(t);
  overrideEnvironment(t, { PATH: git.env.PATH });
  const at = stepRun(t, {
    address,
    wall: () => ({ created_at: Date.now(), wall_time_ms: TRANSPORT_WINDOW_MS }),
    transport: localTransport,
  });
  assert.equal(await at.run(workspaceNode, git.env), StepKind.BudgetEnd);
  assert.equal(existsSync(git.marker), true);
});

test("a transport clone that fails before the wall deadline stops with git_failed", async (t) => {
  const at = stepRun(t, {
    address: join(temporary(t), "absent"),
    wall: () => ({ created_at: Date.now(), wall_time_ms: WALL_TIME_MS }),
    transport: localTransport,
  });
  await assert.rejects(at.run(workspaceNode, hostEnvironment()), {
    code: RepositoryErrorCode.GitFailed,
  });
});

test("regression: a transport git failure whose stderr names a git deadline stops with git_failed", async (t) => {
  const address = await origin(t);
  const git = fakeGit(
    t,
    "echo 'fatal: remote says: Git deadline exceeded' >&2\nexit 128\n",
  );
  overrideEnvironment(t, { PATH: git.env.PATH });
  const at = stepRun(t, {
    address,
    wall: () => ({ created_at: Date.now(), wall_time_ms: WALL_TIME_MS }),
    transport: localTransport,
  });
  await assert.rejects(at.run(workspaceNode, git.env), {
    code: RepositoryErrorCode.GitFailed,
  });
  assert.equal(at.budget.exhausted(), false);
});
