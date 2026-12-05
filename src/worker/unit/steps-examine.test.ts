import assert from "node:assert/strict";
import { test } from "node:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { simpleGit } from "simple-git";
import { AgentOpenError } from "../../agent/agent-contract.ts";
import {
  hostEnvironment,
  stopAfter,
  temporary,
} from "../../kernel/test-support.ts";
import { CauseCategory, unattributed } from "../../kernel/cause.ts";
import { EnvironmentSource } from "../../kernel/devcontainer.ts";
import { createIdentity } from "../../kernel/identity.ts";
import { background } from "../../kernel/context.ts";
import type { Revision } from "../../mission/contract.ts";
import { ExecutionRun } from "./execution-run.ts";
import { EndReason, ExecutionStop } from "./execution-stop.ts";
import { BudgetLimit } from "../../scheduler/contract.ts";
import {
  anthropicSetup,
  everyBindingSshAccess,
  phaseSpanNames,
  repositorySetup,
  stepSpanOutcomes,
  transport,
} from "./test-support.ts";
import { FrameOutcome } from "./chain.ts";
import { Phase, SpanOperation } from "./telemetry.ts";
import { RecordKind, type TelemetryRecord } from "../../tracking/contract.ts";
import { WorkspaceRoot } from "./workspace.ts";
import { CHECKOUTS_DIRECTORY, REVIEW_DIRECTORY } from "./workspace-layout.ts";
import { PoolClass } from "./tree-pool.ts";
import type { MethodClients } from "./method-clients.ts";
import type { RepositoryTransport } from "../contract.ts";
import type { NativeAgent } from "./native-agent-session.ts";
import type { AgentOpenRequest } from "./foundry-ports.ts";
import { runStepsExamine } from "./steps-examine.ts";
import {
  type CancellationContext,
  DeadlineExceeded,
} from "../../kernel/context.ts";
import { ExecutionBudget } from "./budget.ts";
import { executionBoundary } from "./native-method.ts";

const EVIDENCE_UPLOAD_COUNT = 1;
const EXPECTED_RELEASES = 1;
const NO_EVIDENCE_UPLOADS = 0;
const VERIFICATION_WINDOW_MS = 300;
const SETUP_WINDOW_MS = 300;
test("examine reports its dependencies once and gives its tree back to the pool", async (t) => {
  const origin = join(temporary(t), "origin");
  mkdirSync(origin);
  const git = simpleGit(origin);
  await git.init();
  await git.raw(["checkout", "-b", "main"]);
  writeFileSync(join(origin, "file"), "base");
  await git.add("file");
  await git.raw([
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "base",
  ]);
  const scenarios = [
    {
      states: ["Completed"],
      report: "report",
      further: false,
      evidence: true,
      opens: 1,
      phases: [Phase.Prepare, Phase.Tasks, Phase.Finish],
      turn: FrameOutcome.Next,
    },
    {
      states: ["Completed"],
      report: " ",
      further: null,
      evidence: false,
      opens: 1,
      phases: [Phase.Prepare, Phase.Tasks],
      turn: FrameOutcome.Stop,
    },
  ];
  for (const scenario of scenarios) {
    const setup = anthropicSetup({
      repositories: [{ ...repositorySetup(), address: origin }],
    });
    const claim = {
      execution_id: setup.execution_id,
      node_id: createIdentity("node"),
      attempt: 1,
      pinned_revision: 1,
      node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
      created_at: Date.now(),
      expired_at: Date.now() + 60000,
      trace_id: "trace",
      root_span_id: "1".repeat(16),
    };
    const workspaces = WorkspaceRoot.open(temporary(t));
    let reads = 0;
    let opens = 0;
    let evidence = 0;
    const completed = (data: unknown) => ({
      type: "completed",
      status: 200,
      data,
    });
    const empty = async () => completed({ items: [], next_cursor: null });
    const clients = {
      mission: {
        "execution.pinnedRevision.get": async () => ({
          type: "completed",
          status: 200,
          data: {
            content: {
              name: "examine",
              requirement: "report",
              criterion: "report",
              verifications: [],
            },
          } as unknown as Revision,
        }),
        "execution.dependency.list": async () =>
          completed({
            items: [{ id: "dependency", state: scenario.states[reads++] }],
            next_cursor: null,
          }),
        "execution.dependency.outcome.list": empty,
        "execution.dependency.evidence.list": empty,
        "evidence.submit": async (input: {
          body: { assets: { content: { data: string } }[] };
        }) => {
          evidence++;
          const stored = Buffer.from(
            input.body.assets[0]!.content.data,
            "base64",
          ).toString();
          assert.ok(stored.startsWith("## Facts recorded by KanthorD"));
          assert.ok(stored.endsWith(`## Assessment\n\n${scenario.report}`));
          return completed({ evidence: {} });
        },
      },
      scheduler: {
        executionRelease: async (input: { body: unknown }) => {
          assert.deepEqual(input.body, {
            further_work: scenario.further,
            stop: null,
          });
          return completed({});
        },
      },
    } as unknown as MethodClients;
    const records: TelemetryRecord[] = [];
    const run = new ExecutionRun({
      claim,
      clients,
      credentials: { release: async () => {} },
      context: background,
      telemetry: {
        write: (batch) => void records.push(...batch),
        flush: async () => {},
      },
    });
    stopAfter(t, () => run.dispose());
    const open = async () => {
      opens++;
      return {
        instruct: async () => {},
        lastText: () => scenario.report,
        budget: { exhausted: () => false },
      } as unknown as NativeAgent;
    };
    const pending = runStepsExamine(
      {
        setup,
        claim,
        workspaces,
        transport,
        sshAccess: everyBindingSshAccess,
        env: hostEnvironment(),
      },
      run,
      new ExecutionBudget({
        ...claim,
        resource_budget: setup.resource_budget,
      }),
      open,
    );
    if (scenario.further === null) await assert.rejects(pending, ExecutionStop);
    else
      assert.deepEqual(await pending, {
        kind: "released",
        furtherWork: scenario.further,
      });
    assert.equal(
      evidence,
      scenario.evidence ? EVIDENCE_UPLOAD_COUNT : NO_EVIDENCE_UPLOADS,
    );
    assert.equal(opens, scenario.opens);
    assert.equal(
      existsSync(join(workspaces.nodeKey(claim.node_id), REVIEW_DIRECTORY)),
      false,
    );
    assert.deepEqual(
      workspaces.pool.trees().map((tree) => basename(dirname(tree.path))),
      [PoolClass.Agent],
    );
    assert.deepEqual(phaseSpanNames(records), scenario.phases);
    assert.deepEqual(
      stepSpanOutcomes(records).sort(),
      [
        ["inputs.read(revision, dependencies)", FrameOutcome.Next],
        ["workspace.review(base)", FrameOutcome.Next],
        ["setup.entries(examine)", FrameOutcome.Next],
        ["env.setup(examine)", FrameOutcome.Next],
        ["agent.open", FrameOutcome.Next],
        ["verify.node", FrameOutcome.Next],
        ["examine.turn", scenario.turn],
        ...(scenario.further === null
          ? []
          : [["execution.release", FrameOutcome.Next]]),
      ].sort(),
    );
  }
});

test("B4 examine releases with the stop budget_end/wall_time when reads in prepare or the agent opening consume the wall budget", async (t) => {
  for (const duringOpen of [false, true]) {
    const setup = anthropicSetup({
      repositories: [],
      resource_budget: { wall_time_ms: duringOpen ? 60000 : 100 },
    });
    const claim = {
      execution_id: setup.execution_id,
      node_id: createIdentity("node"),
      attempt: 1,
      pinned_revision: 1,
      node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
      created_at: Date.now() - (duringOpen ? 0 : 10000),
      expired_at: Date.now() + 60000,
      trace_id: "trace",
      root_span_id: "1".repeat(16),
    };
    const page = async () => ({
      type: "completed",
      status: 200,
      data: { items: [], next_cursor: null },
    });
    let releases = 0;
    const clients = {
      mission: {
        "execution.pinnedRevision.get": async () => ({
          type: "completed",
          status: 200,
          data: {} as Revision,
        }),
        "execution.dependency.list": page,
        "execution.dependency.outcome.list": page,
        "execution.dependency.evidence.list": page,
      },
      scheduler: {
        executionRelease: async () => {
          releases++;
          return { type: "completed", status: 200, data: {} };
        },
      },
    } as unknown as MethodClients;
    const run = new ExecutionRun({
      claim,
      clients,
      credentials: { release: async () => {} },
      context: background,
    });
    stopAfter(t, () => run.dispose());
    const budget = new ExecutionBudget({
      ...claim,
      resource_budget: setup.resource_budget,
    });
    const open = async () => {
      assert.ok(duringOpen);
      budget.wallDeadlineReached();
      throw new AgentOpenError("agent.open_failed", "aborted");
    };
    const workspaces = WorkspaceRoot.open(temporary(t));
    const end = await executionBoundary(run, () =>
      runStepsExamine(
        {
          setup,
          claim,
          workspaces,
          transport: {} as RepositoryTransport,
          sshAccess: everyBindingSshAccess,
          env: hostEnvironment(),
        },
        run,
        budget,
        open,
      ),
    );
    assert.ok("furtherWork" in end && end.furtherWork);
    assert.ok("stop" in end && end.stop);
    assert.equal(end.stop.reason, EndReason.BudgetEnd);
    assert.equal(end.stop.code, BudgetLimit.WallTime);
    assert.equal(releases, EXPECTED_RELEASES);
  }
});

test("an examine node that its agent deadline cuts releases with further work and the stop budget_end/wall_time", async (t) => {
  const setup = anthropicSetup({ repositories: [] });
  const claim = {
    execution_id: setup.execution_id,
    node_id: createIdentity("node"),
    attempt: 1,
    pinned_revision: 1,
    node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    trace_id: "trace",
    root_span_id: "1".repeat(16),
  };
  const page = async () => ({
    type: "completed",
    status: 200,
    data: { items: [], next_cursor: null },
  });
  const releases: unknown[] = [];
  const clients = {
    mission: {
      "execution.pinnedRevision.get": async () => ({
        type: "completed",
        status: 200,
        data: {
          content: {
            name: "examine",
            requirement: "report",
            criterion: "report",
            verifications: [],
          },
        } as unknown as Revision,
      }),
      "execution.dependency.list": page,
      "execution.dependency.outcome.list": page,
      "execution.dependency.evidence.list": page,
    },
    scheduler: {
      executionRelease: async (input: { body: unknown }) => {
        releases.push(input.body);
        return { type: "completed", status: 200, data: {} };
      },
    },
  } as unknown as MethodClients;
  const run = new ExecutionRun({
    claim,
    clients,
    credentials: { release: async () => {} },
    context: background,
  });
  stopAfter(t, () => run.dispose());
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: setup.resource_budget,
  });
  let context: CancellationContext | undefined;
  const open = async () => {
    context = budget.agentContext(run.operationContext);
    return {
      budget,
      async instruct() {
        context!.cancel(new DeadlineExceeded());
        context!.signal.throwIfAborted();
      },
      lastText: () => undefined,
    } as unknown as NativeAgent;
  };
  const workspaces = WorkspaceRoot.open(temporary(t));
  const end = await executionBoundary(run, () =>
    runStepsExamine(
      {
        setup,
        claim,
        workspaces,
        transport: {} as RepositoryTransport,
        sshAccess: everyBindingSshAccess,
        env: hostEnvironment(),
      },
      run,
      budget,
      open,
    ),
  );
  assert.ok("furtherWork" in end && end.furtherWork);
  assert.ok("stop" in end && end.stop);
  assert.equal(end.stop.reason, EndReason.BudgetEnd);
  assert.equal(end.stop.code, BudgetLimit.WallTime);
  assert.equal(releases.length, EXPECTED_RELEASES);
});

test("an examine agent open that fails releases with the operation_failed stop", async (t) => {
  const setup = anthropicSetup({ repositories: [] });
  const claim = {
    execution_id: setup.execution_id,
    node_id: createIdentity("node"),
    attempt: 1,
    pinned_revision: 1,
    node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    trace_id: "trace",
    root_span_id: "1".repeat(16),
  };
  const page = async () => ({
    type: "completed",
    status: 200,
    data: { items: [], next_cursor: null },
  });
  const releases: {
    further_work: boolean;
    stop: { reason: string; code: string | null };
  }[] = [];
  const clients = {
    mission: {
      "execution.pinnedRevision.get": async () => ({
        type: "completed",
        status: 200,
        data: {} as Revision,
      }),
      "execution.dependency.list": page,
      "execution.dependency.outcome.list": page,
      "execution.dependency.evidence.list": page,
    },
    scheduler: {
      executionRelease: async (input: { body: (typeof releases)[number] }) => {
        releases.push(input.body);
        return { type: "completed", status: 200, data: {} };
      },
    },
  } as unknown as MethodClients;
  const run = new ExecutionRun({
    claim,
    clients,
    credentials: { release: async () => {} },
    context: background,
  });
  stopAfter(t, () => run.dispose());
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: setup.resource_budget,
  });
  await executionBoundary(run, () =>
    runStepsExamine(
      {
        setup,
        claim,
        workspaces: WorkspaceRoot.open(temporary(t)),
        transport: {} as RepositoryTransport,
        sshAccess: everyBindingSshAccess,
        env: hostEnvironment(),
      },
      run,
      budget,
      async () => {
        throw new Error("open failed");
      },
    ),
  );
  assert.deepEqual(
    releases.map(({ further_work, stop }) => ({
      further_work,
      reason: stop.reason,
      code: stop.code,
    })),
    [{ further_work: true, reason: EndReason.OperationFailed, code: null }],
  );
});

test("an examine node with two repository bindings runs from checkouts/ and lists each repository in the work and examine prompts", async (t) => {
  const names = ["first", "second"];
  const setup = anthropicSetup({
    repositories: names.map((name) => ({ ...repositorySetup(), name })),
  });
  const claim = {
    execution_id: setup.execution_id,
    node_id: createIdentity("node"),
    attempt: 1,
    pinned_revision: 1,
    node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    trace_id: "trace",
    root_span_id: "1".repeat(16),
  };
  const output = join(temporary(t), "directory");
  const completed = (data: unknown) => ({
    type: "completed",
    status: 200,
    data,
  });
  const page = async () => completed({ items: [], next_cursor: null });
  const clients = {
    mission: {
      "execution.pinnedRevision.get": async () => ({
        type: "completed",
        status: 200,
        data: {
          content: {
            name: "examine",
            requirement: "examine",
            criterion: "examine",
            verifications: [`pwd > ${output}`],
          },
        } as unknown as Revision,
      }),
      "execution.dependency.list": page,
      "execution.dependency.outcome.list": page,
      "execution.dependency.evidence.list": page,
      "evidence.submit": async () => completed({ evidence: {} }),
    },
    scheduler: {
      executionRelease: async () => completed({}),
    },
  } as unknown as MethodClients;
  const run = new ExecutionRun({
    claim,
    clients,
    credentials: { release: async () => {} },
    context: background,
  });
  stopAfter(t, () => run.dispose());
  const workspaces = WorkspaceRoot.open(realpathSync(temporary(t)));
  const key = join(workspaces.nodeKey(claim.node_id), REVIEW_DIRECTORY);
  const root = join(key, CHECKOUTS_DIRECTORY);
  const transport = {
    cloneSnapshot: async (
      _address: string,
      _revision: string,
      directory: string,
    ) => {
      await simpleGit(directory).init();
      return "a".repeat(40);
    },
  } as unknown as RepositoryTransport;
  const opened: string[] = [];
  const texts: string[] = [];
  const open = async (request: AgentOpenRequest) => {
    opened.push(request.reviewWorkspace!.directory);
    return {
      instruct: async (work: { text: string }, text: string) => {
        texts.push(work.text, text);
      },
      lastText: () => "report",
      budget: { exhausted: () => false },
    } as unknown as NativeAgent;
  };
  assert.deepEqual(
    await runStepsExamine(
      {
        setup,
        claim,
        workspaces,
        transport,
        sshAccess: everyBindingSshAccess,
        env: hostEnvironment(),
      },
      run,
      new ExecutionBudget({
        ...claim,
        resource_budget: setup.resource_budget,
      }),
      open,
    ),
    { kind: "released", furtherWork: false },
  );
  assert.equal(readFileSync(output, "utf8").trim(), root);
  assert.deepEqual(opened, [root]);
  const [work, examine] = texts;
  for (const text of [work, examine])
    for (const name of names)
      assert.ok(
        text?.includes(
          `Repository ${name}: directory \`${name}\`, base branch \`main\``,
        ),
      );
});

test("an examine verification that the wall deadline cuts gives a later assessment_absent stop the timed-out cause", async (t) => {
  const setup = anthropicSetup({
    repositories: [repositorySetup()],
  });
  const claim = {
    execution_id: setup.execution_id,
    node_id: createIdentity("node"),
    attempt: 1,
    pinned_revision: 1,
    node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    trace_id: "trace",
    root_span_id: "1".repeat(16),
  };
  const page = async () => ({
    type: "completed",
    status: 200,
    data: { items: [], next_cursor: null },
  });
  const clients = {
    mission: {
      "execution.pinnedRevision.get": async () => ({
        type: "completed",
        status: 200,
        data: {
          content: {
            name: "examine",
            requirement: "examine",
            criterion: "examine",
            verifications: ["sleep 30"],
          },
        } as unknown as Revision,
      }),
      "execution.dependency.list": page,
      "execution.dependency.outcome.list": page,
      "execution.dependency.evidence.list": page,
    },
    scheduler: {
      executionRelease: async () => ({
        type: "completed",
        status: 200,
        data: {},
      }),
    },
  } as unknown as MethodClients;
  const run = new ExecutionRun({
    claim,
    clients,
    credentials: { release: async () => {} },
    context: background,
  });
  stopAfter(t, () => run.dispose());
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: setup.resource_budget,
  });
  const wallDeadline = budget.wallDeadline.bind(budget);
  const exhausted = budget.exhausted.bind(budget);
  let opened = false;
  let windowEnd = Number.POSITIVE_INFINITY;
  budget.wallDeadline = () => {
    if (!opened) return wallDeadline();
    windowEnd = Math.min(windowEnd, Date.now() + VERIFICATION_WINDOW_MS);
    return windowEnd;
  };
  budget.exhausted = () => Date.now() >= windowEnd || exhausted();
  const open = async () => {
    opened = true;
    return {
      budget,
      instruct: async () => {},
      completeReply: () => false,
    } as unknown as NativeAgent;
  };
  const workspaces = WorkspaceRoot.open(realpathSync(temporary(t)));
  const transport = {
    cloneSnapshot: async (
      _address: string,
      _revision: string,
      directory: string,
    ) => {
      await simpleGit(directory).init();
      return "a".repeat(40);
    },
  } as unknown as RepositoryTransport;
  const end = await runStepsExamine(
    {
      setup,
      claim,
      workspaces,
      transport,
      sshAccess: everyBindingSshAccess,
      env: hostEnvironment(),
    },
    run,
    budget,
    open,
  );
  assert.ok("stop" in end && end.stop);
  assert.equal(end.stop.code, BudgetLimit.WallTime);
  let stopped: unknown;
  try {
    run.stop(EndReason.AssessmentAbsent);
  } catch (error) {
    stopped = error;
  }
  assert.ok(stopped instanceof ExecutionStop);
  assert.deepEqual(
    stopped.cause,
    unattributed([
      CauseCategory.Environment,
      CauseCategory.Plan,
      CauseCategory.Model,
    ]),
  );
});

test("a budget end in env.setup(examine) of prepare releases with further work and the stop budget_end/wall_time", async (t) => {
  const setup = anthropicSetup({
    repositories: [
      {
        ...repositorySetup(),
        environment: {
          source: EnvironmentSource.Stored,
          document: { postCreateCommand: "sleep 30" },
          digest: "d".repeat(64),
        },
      },
    ],
  });
  const claim = {
    execution_id: setup.execution_id,
    node_id: createIdentity("node"),
    attempt: 1,
    pinned_revision: 1,
    node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    trace_id: "trace",
    root_span_id: "1".repeat(16),
  };
  const page = async () => ({
    type: "completed",
    status: 200,
    data: { items: [], next_cursor: null },
  });
  const releases: unknown[] = [];
  const clients = {
    mission: {
      "execution.pinnedRevision.get": async () => ({
        type: "completed",
        status: 200,
        data: {
          content: {
            name: "examine",
            requirement: "examine",
            criterion: "examine",
            verifications: [],
          },
        } as unknown as Revision,
      }),
      "execution.dependency.list": page,
      "execution.dependency.outcome.list": page,
      "execution.dependency.evidence.list": page,
    },
    scheduler: {
      executionRelease: async (input: { body: unknown }) => {
        releases.push(input.body);
        return { type: "completed", status: 200, data: {} };
      },
    },
  } as unknown as MethodClients;
  const run = new ExecutionRun({
    claim,
    clients,
    credentials: { release: async () => {} },
    context: background,
  });
  stopAfter(t, () => run.dispose());
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: setup.resource_budget,
  });
  const exhausted = budget.exhausted.bind(budget);
  let windowEnd = Number.POSITIVE_INFINITY;
  budget.exhausted = () => Date.now() >= windowEnd || exhausted();
  const open = async () => assert.fail("The prepare ends before the agent.");
  const workspaces = WorkspaceRoot.open(realpathSync(temporary(t)));
  const transport = {
    cloneSnapshot: async (
      _address: string,
      _revision: string,
      directory: string,
    ) => {
      const git = simpleGit(directory);
      await git.init();
      await git.raw([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      ]);
      const head = (await git.revparse(["HEAD"])).trim();
      windowEnd = Date.now() + SETUP_WINDOW_MS;
      setup.resource_budget.wall_time_ms = windowEnd - claim.created_at;
      return head;
    },
  } as unknown as RepositoryTransport;
  const end = await executionBoundary(run, () =>
    runStepsExamine(
      {
        setup,
        claim,
        workspaces,
        transport,
        sshAccess: everyBindingSshAccess,
        env: hostEnvironment(),
      },
      run,
      budget,
      open,
    ),
  );
  assert.ok("furtherWork" in end && end.furtherWork);
  assert.ok("stop" in end && end.stop);
  assert.equal(end.stop.reason, EndReason.BudgetEnd);
  assert.equal(end.stop.code, BudgetLimit.WallTime);
  assert.equal(releases.length, EXPECTED_RELEASES);
});

test("an examine checkout resolves origin/<upstream_branch>", async (t) => {
  const state = temporary(t);
  const origin = join(state, "origin");
  mkdirSync(origin);
  const git = simpleGit(origin);
  await git.init();
  await git.raw(["checkout", "-b", "main"]);
  writeFileSync(join(origin, "file"), "base");
  await git.add("file");
  await git.raw([
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "base",
  ]);
  await git.raw(["branch", "feat", "main"]);
  const upstreamHead = (await git.revparse(["feat"])).trim();
  const repository = {
    binding_id: createIdentity("binding"),
    name: "repo",
    address: origin,
    strategy: { base_branch: "main", upstream_branch: "feat" },
  };
  const examine = await WorkspaceRoot.open(state).prepareExamine({
    env: hostEnvironment(),
    transport,
    sshAccess: everyBindingSshAccess,
    context: background,
    deadlineMs: 60_000,
    executionId: createIdentity("execution"),
    nodeId: createIdentity("node"),
    repositories: [repository],
  });
  assert.equal(
    (await simpleGit(examine.directory).revparse(["origin/feat"])).trim(),
    upstreamHead,
  );
});

const OPEN_DELAY_MS = 100;

function stepEvents(records: readonly TelemetryRecord[]): string[] {
  const names = new Map<string, unknown>();
  return records.flatMap((record) => {
    if (
      record.kind !== RecordKind.Span ||
      record.operation !== SpanOperation.Step
    )
      return [];
    if (record.start_time !== undefined) {
      names.set(record.span_id, record.attributes?.["kanthord.step.id"]);
      return [`${String(names.get(record.span_id))}:start`];
    }
    return [`${String(names.get(record.span_id))}:end`];
  });
}

test("L6-U10: in examineChain, agent.open ends before verify.node starts", async (t) => {
  const setup = anthropicSetup({ repositories: [repositorySetup()] });
  const claim = {
    execution_id: setup.execution_id,
    node_id: createIdentity("node"),
    attempt: 1,
    pinned_revision: 1,
    node_branch: "kanthord/node_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    trace_id: "trace",
    root_span_id: "1".repeat(16),
  };
  const page = async () => ({
    type: "completed",
    status: 200,
    data: { items: [], next_cursor: null },
  });
  const clients = {
    mission: {
      "execution.pinnedRevision.get": async () => ({
        type: "completed",
        status: 200,
        data: {
          content: {
            name: "examine",
            requirement: "examine",
            criterion: "examine",
            verifications: ["true"],
          },
        } as unknown as Revision,
      }),
      "execution.dependency.list": page,
      "execution.dependency.outcome.list": page,
      "execution.dependency.evidence.list": page,
    },
    scheduler: {
      executionRelease: async () => ({
        type: "completed",
        status: 200,
        data: {},
      }),
    },
  } as unknown as MethodClients;
  const records: TelemetryRecord[] = [];
  const run = new ExecutionRun({
    claim,
    clients,
    credentials: { release: async () => {} },
    context: background,
    telemetry: {
      write: (batch) => void records.push(...batch),
      flush: async () => {},
    },
  });
  stopAfter(t, () => run.dispose());
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: setup.resource_budget,
  });
  const open = async () => {
    await delay(OPEN_DELAY_MS);
    return {
      budget,
      instruct: async () => {},
      completeReply: () => false,
    } as unknown as NativeAgent;
  };
  const transport = {
    cloneSnapshot: async (
      _address: string,
      _revision: string,
      directory: string,
    ) => {
      await simpleGit(directory).init();
      return "a".repeat(40);
    },
  } as unknown as RepositoryTransport;
  await executionBoundary(run, () =>
    runStepsExamine(
      {
        setup,
        claim,
        workspaces: WorkspaceRoot.open(realpathSync(temporary(t))),
        transport,
        sshAccess: everyBindingSshAccess,
        env: hostEnvironment(),
      },
      run,
      budget,
      open,
    ),
  );
  const events = stepEvents(records);
  assert.ok(events.includes("agent.open:end"));
  assert.ok(events.includes("verify.node:start"));
  assert.ok(
    events.indexOf("agent.open:end") < events.indexOf("verify.node:start"),
  );
});
