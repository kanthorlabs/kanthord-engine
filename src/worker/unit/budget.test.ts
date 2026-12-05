import assert from "node:assert/strict";
import { test } from "node:test";
import { background, DeadlineExceeded } from "../../kernel/context.ts";
import { BudgetLimit } from "../../scheduler/contract.ts";
import { ExecutionBudget } from "./budget.ts";

const NO_TURNS = 0;
const ONE_TURN = 1;
const TWO_TURNS = 2;
const THREE_TURNS = 3;
const FIVE_TURNS = 5;

test("budget bounds wall time, counts turns and keeps cleanup until execution expiry", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const input = {
    created_at: Date.now(),
    expired_at: 20000,
    resource_budget: { turns: 2, wall_time_ms: 5000 },
  };
  const budget = new ExecutionBudget(input);
  const wallDeadline = 15000;
  assert.equal(budget.wallDeadline(), wallDeadline);
  const agent = budget.agentContext(background);
  const cleanup = budget.cleanupContext(background);
  assert.equal(budget.exhaustedAfterTurn(), false);
  const count = budget.turnCount();
  count(1);
  assert.equal(budget.exhausted(), false);
  assert.equal(budget.exhaustedAfterTurn(), true);
  assert.equal(budget.remainingTurns(), ONE_TURN);
  count(2);
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.remainingTurns(), NO_TURNS);
  assert.equal(agent.signal.aborted, false);
  const uncapped = new ExecutionBudget({
    ...input,
    resource_budget: { wall_time_ms: 5000 },
  });
  uncapped.turnCount()(1);
  assert.equal(uncapped.exhausted(), false);
  assert.equal(uncapped.remainingTurns(), undefined);
  assert.equal(uncapped.exhaustedAfterTurn(), false);
  const wallAgent = uncapped.agentContext(background);
  t.mock.timers.tick(5000);
  assert.ok(wallAgent.signal.aborted);
  assert.equal(cleanup.signal.aborted, false);
  t.mock.timers.tick(5000);
  assert.ok(cleanup.signal.aborted);
  assert.equal(
    new ExecutionBudget({
      ...input,
      resource_budget: { wall_time_ms: 50000 },
    }).wallDeadline(),
    input.expired_at,
  );
});

test("remaining wall time measures monotonic elapsed time", (t) => {
  const exhausted = 0;
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const createdAt = Date.now();
  const budget = new ExecutionBudget({
    created_at: createdAt,
    expired_at: createdAt + 10000,
    resource_budget: { wall_time_ms: 5000 },
  });
  const before = budget.remainingMs();
  now += 1000;
  assert.equal(budget.remainingMs(), before - 1000);
  now += 10000;
  assert.equal(budget.remainingMs(), exhausted);
});

test("an agent context that reaches its deadline ends the budget", (t) => {
  const exhausted = 0;
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const input = {
    created_at: 0,
    expired_at: 10000,
    resource_budget: { wall_time_ms: 5000 },
  };
  const budget = new ExecutionBudget(input);
  monotonic = 1000;
  t.mock.timers.setTime(1500);
  const agent = budget.agentContext(background);
  monotonic = 4500;
  t.mock.timers.tick(3500);
  assert.ok(agent.signal.reason instanceof DeadlineExceeded);
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.remainingMs(), exhausted);
  assert.equal(budget.limit(), BudgetLimit.WallTime);
  const open = new ExecutionBudget({ ...input, created_at: Date.now() });
  open.agentContext(background).cancel();
  assert.equal(open.exhausted(), false);
});

const NO_TIME = 0;

test("L6-U11: a session count adds the turn of its last turn_end to the count at the open, and a repeated turn_end changes no count", () => {
  const budget = new ExecutionBudget({
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    resource_budget: { turns: 5, wall_time_ms: 50000 },
  });
  const first = budget.turnCount();
  first(1);
  first(2);
  first(2);
  assert.equal(budget.endedTurnCount(), TWO_TURNS);
  assert.equal(budget.remainingTurns(), THREE_TURNS);
  const second = budget.turnCount();
  second(1);
  second(1);
  assert.equal(budget.endedTurnCount(), THREE_TURNS);
  second(3);
  assert.equal(budget.endedTurnCount(), FIVE_TURNS);
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.limit(), BudgetLimit.Turns);
});

test("a kill at the wall deadline exhausts the budget by wall time", () => {
  const budget = new ExecutionBudget({
    created_at: Date.now(),
    expired_at: Date.now() + 60000,
    resource_budget: { turns: 2, wall_time_ms: 50000 },
  });
  assert.equal(budget.exhausted(), false);
  budget.wallDeadlineReached();
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.remainingMs(), NO_TIME);
  assert.equal(budget.limit(), BudgetLimit.WallTime);
});
