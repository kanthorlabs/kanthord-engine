import assert from "node:assert/strict";
import { promises } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolSandbox } from "../../agent/agent-contract.ts";
import { CancellationContext, type Context } from "../../kernel/context.ts";
import { CodedError, Diagnostic } from "../../kernel/errors.ts";
import {
  type OperationResult,
  OperationResultType,
} from "../../kernel/operation.ts";
import type { ExecutionRecord } from "../../scheduler/contract.ts";
import type { SshAccess } from "../../repository/contract.ts";
import {
  EndReason,
  type ExecutionEnd,
  ExecutionEndKind,
  executionScratchDirectory,
  ExecutionStop,
  handedSshAccess,
  isExecutionEnd,
  loggedNoProgressDetail,
  type ModelRuntimeFactory,
  type NativeExecutionInput,
  releaseSetupRefusal,
  type RepositoryTransport,
  runNativeExecution,
  type WorkspaceRoot,
} from "../../worker/unit/index.ts";
import { completed, HandoverRefused, takeHandover } from "./handover.ts";
import type { CopyKeys } from "./copy-keys.ts";
import { retryIndeterminate } from "./api.ts";
import { provedTransport, type WorkerTransport } from "./transport.ts";
import { uploadEvidence } from "./evidence-upload.ts";
import { relaySigner } from "./ssh-relay.ts";
import { HttpTelemetrySink } from "./telemetry-sink.ts";
import { SETUP_UNAVAILABLE } from "./pull-loop.ts";

export interface HostExecutionInput {
  claim: ExecutionRecord;
  api: WorkerTransport;
  clientSecret: string;
  copyKeys?: CopyKeys;
  workspaces: WorkspaceRoot;
  transport: RepositoryTransport;
  modelRuntimeFactory: ModelRuntimeFactory;
  env: NodeJS.ProcessEnv;
  toolSandbox: ToolSandbox;
  context: Context;
  stop?: Context;
  revocation?: CancellationContext;
  sessionRoot?: string;
  log(record: Record<string, unknown>): void;
}

const GATEWAY_CODE_PREFIX = "gateway.";
const SETUP_UNAVAILABLE_RECORD = "worker.execution.setup_unavailable";
const SCRATCH_REMOVAL_FAILED = "execution scratch removal failed";
const SCRATCH_REMOVAL_RETRIES = 3;
const SCRATCH_RETRY_STEP_MS = 100;
const DIRECTORY_NOT_EMPTY = "ENOTEMPTY";
const NO_CREDENTIALS = { items: [], release: async () => {} };

function setupRefusalOf(answer: OperationResult<unknown>): Diagnostic | null {
  if (
    answer.type !== OperationResultType.Failure ||
    isExecutionEnd(answer) ||
    answer.error.error.code.startsWith(GATEWAY_CODE_PREFIX)
  )
    return null;
  return new Diagnostic(answer.error.error.code, answer.error.error.message, {
    details: answer.error.error.details ?? null,
  });
}

function handoverRefusalOf(error: unknown): Diagnostic | null {
  if (error instanceof HandoverRefused)
    return error.result ? setupRefusalOf(error.result) : null;
  return error instanceof Diagnostic ? error : null;
}

interface StopSummary {
  reason: string;
  detail?: string;
}

function stopOf(result: ExecutionEnd): StopSummary | undefined {
  if (result.kind === ExecutionEndKind.Ended) return result;
  if (result.kind === ExecutionEndKind.Released) return result.stop;
  return undefined;
}

function detailOf(result: ExecutionEnd): string | undefined {
  const stop = stopOf(result);
  if (stop?.detail === undefined) return undefined;
  if (stop.reason !== EndReason.NoProgress) return stop.detail;
  return loggedNoProgressDetail(stop.detail);
}

export interface ExecutionEndRecord {
  kind: ExecutionEnd["kind"];
  reason: EndReason | null;
  code: string | null;
}

export interface SetupUnavailable {
  kind: typeof SETUP_UNAVAILABLE;
  code: string;
}

export type HostOutcome = ExecutionEndRecord | Diagnostic | SetupUnavailable;

type HostStep = Diagnostic | null | typeof SETUP_UNAVAILABLE;

export function loopStepOf(outcome: HostOutcome): HostStep {
  if (outcome instanceof Diagnostic) return outcome;
  if (outcome.kind === SETUP_UNAVAILABLE) return SETUP_UNAVAILABLE;
  if (
    outcome.kind !== ExecutionEndKind.Ended ||
    outcome.reason === EndReason.Revoked
  )
    return null;
  return new Diagnostic(
    outcome.code ?? "system.operation.unknown",
    "worker: execution cannot progress.",
  );
}

function recordOf(result: ExecutionEnd): ExecutionEndRecord {
  if (result.kind === ExecutionEndKind.Ended)
    return { kind: result.kind, reason: result.reason, code: result.code };
  if (result.kind === ExecutionEndKind.Released && result.stop)
    return {
      kind: result.kind,
      reason: result.stop.reason,
      code: result.stop.code,
    };
  return { kind: result.kind, reason: null, code: null };
}

function endOf(
  input: HostExecutionInput,
  context: Context,
  result: ExecutionEnd,
): ExecutionEndRecord {
  context.signal.throwIfAborted();
  return recorded(input, result);
}

function recorded(
  input: HostExecutionInput,
  result: ExecutionEnd,
): ExecutionEndRecord {
  const detail = detailOf(result);
  input.log({
    msg: "execution ended",
    execution_id: input.claim.execution_id,
    kind: result.kind,
    ...(result.kind === ExecutionEndKind.Ended
      ? { reason: result.reason, code: result.code }
      : {}),
    ...(result.kind === ExecutionEndKind.Released && result.stop
      ? { reason: result.stop.reason, code: result.stop.code }
      : {}),
    ...(detail === undefined ? {} : { detail }),
  });
  return recordOf(result);
}

type HandedOver = Awaited<ReturnType<typeof takeHandover>>;

interface HostExecutionState {
  handover?: HandedOver;
  sshAccess?: Map<string, SshAccess>;
}

interface HostRun {
  input: HostExecutionInput;
  scratchDirectory: string;
  context: CancellationContext;
  revocation: CancellationContext;
  telemetry: HttpTelemetrySink;
  state: HostExecutionState;
  execute: typeof runNativeExecution;
}

interface SetupExecution {
  handover: HandedOver;
  setup: NativeExecutionInput["setup"];
}

function endsExecution(error: unknown): error is HandoverRefused {
  if (!(error instanceof HandoverRefused) || !error.result) return false;
  return isExecutionEnd(error.result);
}

function hostToolCaller(run: HostRun) {
  return async <T>(
    signal: AbortSignal | undefined,
    work: (callContext: CancellationContext) => Promise<T>,
  ): Promise<T> => {
    const callContext = new CancellationContext(run.context);
    const abort = () => callContext.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      return await work(callContext);
    } finally {
      signal?.removeEventListener("abort", abort);
      callContext.cancel();
    }
  };
}

function hostToolsOf(run: HostRun): NativeExecutionInput["hostTools"] {
  const callTool = hostToolCaller(run);
  const { input } = run;
  return (workspace) => ({
    evidenceUpload: (path, signal) =>
      callTool(signal, (callContext) =>
        uploadEvidence({
          workspace,
          path,
          claim: input.claim,
          api: input.api,
          context: callContext,
        }),
      ),
    linkUpdateList: (page, signal) =>
      callTool(signal, async (callContext) =>
        completed(
          await input.api.worker["execution.link_update.get"](
            {
              params: { execution_id: input.claim.execution_id },
              query: page,
              body: null,
            },
            { context: callContext },
          ),
        ),
      ),
  });
}

function releaseRefusal(
  run: HostRun,
  refusal: Diagnostic | ExecutionStop,
): Promise<ExecutionEnd> {
  return releaseSetupRefusal(
    {
      ...run.input,
      clients: run.input.api,
      credentials: run.state.handover?.credentials ?? NO_CREDENTIALS,
      context: run.context,
      telemetry: run.telemetry,
    },
    refusal,
  );
}

async function takeHandoverOrRefusal(
  run: HostRun,
): Promise<HandedOver | Diagnostic> {
  try {
    return await takeHandover({ ...run.input, context: run.context });
  } catch (error) {
    const refusal = handoverRefusalOf(error);
    if (!refusal) throw error;
    return refusal;
  }
}

function executeSetup(
  run: HostRun,
  { handover, setup }: SetupExecution,
): Promise<ExecutionEnd> {
  const { input } = run;
  run.state.sshAccess = handedSshAccess(
    handover.sshIdentities,
    setup.repositories,
    (bindingId) => relaySigner({ ...input, bindingId }),
  );
  return run.execute({
    ...input,
    setup,
    clients: input.api,
    credentials: handover.credentials,
    sshAccess: run.state.sshAccess,
    context: run.context,
    revocation: run.revocation,
    telemetry: run.telemetry,
    hostTools: hostToolsOf(run),
    scratchDirectory: run.scratchDirectory,
  });
}

async function executeHandedOver(
  run: HostRun,
  handover: HandedOver,
): Promise<ExecutionEnd> {
  const { input, context } = run;
  input.log({
    msg: "credential handover received",
    execution_id: input.claim.execution_id,
    credential_ids: handover.credentials.items.map(
      (item) => item.credential_id,
    ),
  });
  const answer = await retryIndeterminate(
    () =>
      input.api.worker["execution.setup.get"](
        {
          params: { execution_id: input.claim.execution_id },
          query: {},
          body: null,
        },
        { context },
      ),
    input.claim.expired_at,
    context,
  );
  const refusal = setupRefusalOf(answer);
  if (refusal) return releaseRefusal(run, refusal);
  return executeSetup(run, { handover, setup: completed(answer) });
}

function failureOf(run: HostRun, error: unknown): HostOutcome {
  const { input } = run;
  if (endsExecution(error))
    return recorded(input, {
      kind: ExecutionEndKind.Ended,
      reason: EndReason.Revoked,
      code: error.code,
    });
  if (
    error instanceof HandoverRefused &&
    error.code.startsWith(GATEWAY_CODE_PREFIX)
  ) {
    input.log({
      msg: SETUP_UNAVAILABLE_RECORD,
      execution_id: input.claim.execution_id,
      code: error.code,
    });
    return { kind: SETUP_UNAVAILABLE, code: error.code };
  }
  if (error instanceof Diagnostic) return error;
  return new Diagnostic(
    error instanceof CodedError ? error.code : "system.operation.unknown",
    "worker: execution cannot progress.",
  );
}

function provedInput(
  input: HostExecutionInput,
  revocation: CancellationContext,
): HostExecutionInput {
  return {
    ...input,
    api: provedTransport(input.api, (result) => {
      if (isExecutionEnd(result) && result.type === OperationResultType.Failure)
        revocation.cancel(
          new ExecutionStop(EndReason.Revoked, result.error.error.code),
        );
    }),
  };
}

async function removeDirectory(directory: string): Promise<void> {
  for (let retry = 1; retry <= SCRATCH_REMOVAL_RETRIES; retry += 1) {
    try {
      await promises.rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== DIRECTORY_NOT_EMPTY)
        throw error;
    }
    await delay(retry * SCRATCH_RETRY_STEP_MS);
  }
  await promises.rm(directory, { recursive: true, force: true });
}

async function removeScratch(run: HostRun): Promise<void> {
  const { input } = run;
  try {
    await removeDirectory(run.scratchDirectory);
  } catch (error) {
    input.log({
      msg: SCRATCH_REMOVAL_FAILED,
      execution_id: input.claim.execution_id,
      code: (error as NodeJS.ErrnoException).code ?? null,
    });
  }
}

export async function hostExecution(
  hostInput: HostExecutionInput,
  execute = runNativeExecution,
): Promise<HostOutcome> {
  assert.ok(hostInput.claim.execution_id);
  assert.ok(hostInput.clientSecret);
  const context = new CancellationContext(
    hostInput.context,
    hostInput.claim.expired_at,
  );
  const revocation = hostInput.revocation ?? new CancellationContext();
  const input = provedInput(hostInput, revocation);
  const run: HostRun = {
    input,
    scratchDirectory: executionScratchDirectory(
      dirname(input.workspaces.root),
      input.claim.execution_id,
    ),
    context,
    revocation,
    execute,
    state: {},
    telemetry: new HttpTelemetrySink({
      executionId: input.claim.execution_id,
      send: (request, options) =>
        input.api.tracking.telemetryWrite(request, options),
      log: input.log,
    }),
  };
  try {
    context.signal.throwIfAborted();
    if (input.stop?.signal.aborted)
      return endOf(
        input,
        context,
        await releaseRefusal(
          run,
          new ExecutionStop(EndReason.WorkerStopped, null),
        ),
      );
    const taken = await takeHandoverOrRefusal(run);
    if (taken instanceof Diagnostic)
      return endOf(input, context, await releaseRefusal(run, taken));
    run.state.handover = taken;
    const result = await executeHandedOver(run, taken);
    return endOf(input, context, result);
  } catch (error) {
    return failureOf(run, error);
  } finally {
    run.state.sshAccess?.clear();
    run.state.handover?.credentials.discard();
    run.telemetry.close();
    context.cancel();
    await removeScratch(run);
  }
}
