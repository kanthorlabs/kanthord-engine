import type { Command } from "commander";
import { CommanderError, Option } from "commander";
import { Diagnostic, diagnostic, diagnosticRows } from "../../kernel/errors.ts";
import type { OneClaimResult } from "../worker/index.ts";
import { parseDuration } from "./run-agent-budget.ts";
import { RunExitCode } from "./run-agent-exit.ts";
import { ExitCode } from "./constants.ts";
import { singleUse } from "./shared.ts";

const TOKEN = "cli.run.worker.token";
const CONFIG = "cli.run.worker.config";
const OPTION_INVALID = "cli.run.worker.option_invalid";
const NONZERO_CODE = "cli.run.worker.nonzero";
const NO_WAIT = "0";
const NO_WAIT_MS = 0;
const MAX_WAIT_MS = 86400000;

export interface RunWorkerOptions {
  instance?: string;
  endpoint?: string;
  wait?: string;
  token?: string;
  config?: string;
}

export function checkRefused(options: RunWorkerOptions): void {
  if (options.token !== undefined)
    throw new Diagnostic(
      TOKEN,
      "run worker: --token is not accepted; the instance key is the only credential.",
      { fields: [["option", "--token"]] },
    );
  if (options.config !== undefined)
    throw new Diagnostic(
      CONFIG,
      "run worker: --config is not accepted; run worker reads no server configuration.",
      { fields: [["option", "--config"]] },
    );
}

export function parseWait(value: string | undefined): number {
  if (value === undefined || value === NO_WAIT) return NO_WAIT_MS;
  const ms = parseDuration(value);
  if (ms === null || ms > MAX_WAIT_MS)
    throw new Diagnostic(
      OPTION_INVALID,
      "run worker: the --wait value is not 0 or a duration up to 24h.",
      { fields: [["option", "--wait"]] },
    );
  return ms;
}

export function resultLine(result: OneClaimResult): string {
  return `${JSON.stringify({
    end: result.end,
    instance: result.instance,
    worker: result.worker,
    execution_id: result.execution_id,
    reason: result.reason,
    code: result.code,
    deregistered: result.deregistered,
    duration_ms: result.duration_ms,
  })}\n`;
}

async function runWorker(options: RunWorkerOptions): Promise<void> {
  checkRefused(options);
  const waitMs = parseWait(options.wait);
  const { runWorkerOnce } = await import("../worker/index.ts");
  const result = await runWorkerOnce({
    instance: options.instance,
    endpoint: options.endpoint,
    oneClaim: { waitMs },
  });
  if (result === null)
    throw new CommanderError(
      RunExitCode.Stopped,
      NONZERO_CODE,
      `run worker: exit ${RunExitCode.Stopped}`,
    );
  process.stdout.write(resultLine(result));
  if (result.failure)
    process.stderr.write(
      `${diagnostic(result.failure)}\n${diagnosticRows(result.failure)}`,
    );
  if (result.exit !== ExitCode.Success)
    throw new CommanderError(
      result.exit,
      NONZERO_CODE,
      `run worker: exit ${result.exit}`,
    );
}

export function addRunWorkerCommand(run: Command): void {
  run
    .command("worker")
    .description("Claim one execution of one worker instance, host it and exit")
    .option(
      "--instance <name>",
      "Instance name (reads workers/<name>.yaml unless KANTHORD_WORKER_CONFIG is set)",
      singleUse("--instance"),
    )
    .option(
      "--endpoint <url>",
      "Server endpoint (overrides the configuration)",
      singleUse("--endpoint"),
    )
    .option(
      "--wait <duration>",
      "Time to look for a claim: 0 or a duration up to 24h (default 0: one work pull)",
      singleUse("--wait"),
    )
    .addOption(new Option("--token <jwt>").hideHelp())
    .addOption(new Option("--config <path>").hideHelp())
    .action(runWorker);
}
