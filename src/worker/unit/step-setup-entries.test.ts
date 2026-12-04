import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { simpleGit } from "simple-git";
import { background } from "../../kernel/context.ts";
import { EnvironmentSource } from "../../kernel/devcontainer.ts";
import { hostEnvironment, temporary } from "../../kernel/test-support.ts";
import { ExecutionBudget } from "./budget.ts";
import { StepKind } from "./chain.ts";
import { setupEntriesExamine } from "./step-setup-entries.ts";
import {
  setupEntriesLive,
  setupEntriesReview,
} from "./step-setup-entries-host.ts";

const WALL_TIME_MS = 60000;
const CLAIM_LIFETIME_MS = 120000;
const BUDGET_WALL_TIME_MS = 90000;

test("each setup.entries step at a reached wall deadline ends with budget_end and not a git failure", async (t) => {
  const origin = join(temporary(t), "origin");
  mkdirSync(origin);
  await simpleGit(origin).raw(["init", "-b", "main"]);
  const checkout = join(temporary(t), "repo");
  await simpleGit(origin).raw([
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  ]);
  await simpleGit().clone(origin, checkout);
  const now = Date.now();
  const claim = {
    created_at: now - WALL_TIME_MS,
    expired_at: now + CLAIM_LIFETIME_MS,
  };
  const setup = {
    resource_budget: { wall_time_ms: WALL_TIME_MS },
    repositories: [
      {
        binding_id: "binding",
        name: "repo",
        strategy: { base_branch: "main" },
        environment: { source: EnvironmentSource.Repository, digest: "d" },
      },
    ],
  };
  const checkouts = [
    { binding_id: "binding", name: "repo", directory: checkout },
  ];
  const ctx = {
    claim,
    setup,
    workspace: { checkouts },
    reviewWorkspace: { checkouts, key: temporary(t) },
  } as never;
  for (const step of [
    setupEntriesExamine,
    setupEntriesReview,
    setupEntriesLive,
  ]) {
    const budget = new ExecutionBudget({
      ...claim,
      resource_budget: { wall_time_ms: BUDGET_WALL_TIME_MS },
    });
    assert.equal(budget.exhausted(), false);
    const result = await step.run(ctx, null, {
      budget,
      context: background,
      env: hostEnvironment(),
      host: { env: hostEnvironment() },
      ports: { telemetry: null },
    } as never);
    assert.equal(result.kind, StepKind.BudgetEnd);
    assert.equal(budget.exhausted(), true);
  }
});
