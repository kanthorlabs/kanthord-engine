import { addAbortListener } from "node:events";
import assert from "node:assert/strict";
import {
  CancellationContext,
  type Context,
  DeadlineExceeded,
} from "../../kernel/context.ts";
import { BudgetLimit } from "../../scheduler/contract.ts";

const BUDGET_FLOOR = 0;
export { COMMAND_LIMIT_MS } from "../../agent/tool-table.ts";

export interface BudgetInput {
  created_at: number;
  expired_at: number;
  resource_budget: ResourceBudgetInput;
}

export interface ResourceBudgetInput {
  turns?: number;
  wall_time_ms: number;
}

export type TurnCount = (turn: number) => void;

export class ExecutionBudget {
  private readonly deadline: number;
  private readonly expiredAt: number;
  private readonly started = performance.now();
  private readonly remaining: number;
  private readonly turns?: number;
  private endedTurns = BUDGET_FLOOR;
  private readonly agents = new Set<CancellationContext>();
  private deadlineReached = false;

  constructor(input: BudgetInput) {
    assert.ok(
      Number.isSafeInteger(input.created_at) &&
        Number.isSafeInteger(input.expired_at),
    );
    assert.ok(
      Number.isSafeInteger(input.resource_budget.wall_time_ms) &&
        input.resource_budget.wall_time_ms > BUDGET_FLOOR,
    );
    assert.ok(
      input.resource_budget.turns === undefined ||
        (Number.isSafeInteger(input.resource_budget.turns) &&
          input.resource_budget.turns > BUDGET_FLOOR),
    );
    this.deadline = Math.min(
      input.created_at + input.resource_budget.wall_time_ms,
      input.expired_at,
    );
    this.expiredAt = input.expired_at;
    this.remaining = Math.max(BUDGET_FLOOR, this.deadline - Date.now());
    this.turns = input.resource_budget.turns;
  }
  wallDeadline(): number {
    return this.deadline;
  }
  remainingMs(): number {
    if (this.deadlineReached) return BUDGET_FLOOR;
    return Math.max(
      BUDGET_FLOOR,
      this.remaining - (performance.now() - this.started),
    );
  }
  wallDeadlineReached(): void {
    this.deadlineReached = true;
  }
  turnCount(): TurnCount {
    const opened = this.endedTurns;
    return (turn) => {
      assert.ok(Number.isSafeInteger(turn) && turn >= BUDGET_FLOOR);
      this.endedTurns = opened + turn;
    };
  }
  remainingTurns(): number | undefined {
    if (this.turns === undefined) return undefined;
    return Math.max(BUDGET_FLOOR, this.turns - this.endedTurns);
  }
  endedTurnCount(): number {
    return this.endedTurns;
  }
  exhausted(): boolean {
    return this.exhaustedAt(this.endedTurns);
  }
  limit(): BudgetLimit {
    assert.ok(this.exhausted(), "A limit names an exhausted budget.");
    return this.turns !== undefined && this.endedTurns >= this.turns
      ? BudgetLimit.Turns
      : BudgetLimit.WallTime;
  }
  exhaustedAfterTurn(): boolean {
    return this.exhaustedAt(this.endedTurns + 1);
  }
  private exhaustedAt(endedTurns: number): boolean {
    return (
      (this.turns !== undefined && endedTurns >= this.turns) ||
      this.remainingMs() <= BUDGET_FLOOR
    );
  }
  agentContext(parent: Context): CancellationContext {
    assert.ok(parent);
    assert.ok(Number.isSafeInteger(this.deadline));
    const context = new CancellationContext(parent, this.deadline);
    this.agents.add(context);
    addAbortListener(context.signal, () => {
      this.agents.delete(context);
      if (context.signal.reason instanceof DeadlineExceeded)
        this.deadlineReached = true;
    });
    if (this.exhausted()) context.cancel();
    return context;
  }
  cleanupContext(parent: Context): CancellationContext {
    assert.ok(parent);
    assert.ok(Number.isSafeInteger(this.expiredAt));
    return new CancellationContext(parent, this.expiredAt);
  }
}
