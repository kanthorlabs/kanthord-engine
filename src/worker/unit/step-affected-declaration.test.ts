import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { background } from "../../kernel/context.ts";
import { hostEnvironment, temporary } from "../../kernel/test-support.ts";
import { ExecutionBudget } from "./budget.ts";
import { StepKind } from "./chain.ts";
import { affectedDeclaration } from "./step-affected-declaration.ts";

const WALL_TIME_MS = 60000;
const CLAIM_LIFETIME_MS = 120000;
const BUDGET_WALL_TIME_MS = 90000;
const EXECUTABLE_MODE = 0o755;
const BINDING = "binding_01JZ8R2B3C4D5E6F7G8H9J0K1M";

test("regression: affected.declaration at a reached wall deadline ends with budget_end and starts no git process", async (t) => {
  const bin = temporary(t);
  const marker = join(bin, "ran");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ntouch '${marker}'\nexec sleep 30\n`,
  );
  chmodSync(join(bin, "git"), EXECUTABLE_MODE);
  const env = hostEnvironment();
  const now = Date.now();
  const claim = {
    created_at: now - WALL_TIME_MS,
    expired_at: now + CLAIM_LIFETIME_MS,
  };
  const ctx = {
    claim,
    setup: {
      resource_budget: { wall_time_ms: WALL_TIME_MS },
      repositories: [
        {
          binding_id: BINDING,
          name: "repo",
          strategy: { base_branch: "main" },
        },
      ],
    },
    workspace: {
      checkouts: [
        { binding_id: BINDING, name: "repo", directory: temporary(t) },
      ],
    },
  } as never;
  const budget = new ExecutionBudget({
    ...claim,
    resource_budget: { wall_time_ms: BUDGET_WALL_TIME_MS },
  });
  const result = await affectedDeclaration.run(ctx, null, {
    budget,
    context: background,
    host: { env: { ...env, PATH: `${bin}:${env.PATH}` } },
  } as never);
  assert.equal(result.kind, StepKind.BudgetEnd);
  assert.equal(budget.exhausted(), true);
  assert.equal(existsSync(marker), false);
});
