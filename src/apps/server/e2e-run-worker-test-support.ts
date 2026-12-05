import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { simpleGit } from "simple-git";
import { parse } from "yaml";
import { deriveClientSecret } from "../../gateway/auth/jwt.ts";
import { stopAfter, temporary } from "../../kernel/test-support.ts";
import { Intent } from "../../mission/contract.ts";
import type { TestSshd } from "../../repository/sshd-test-support.ts";
import type { ExecutionRecord } from "../../scheduler/contract.ts";
import type {
  SessionEntry,
  Span,
  TraceListItem,
} from "../../tracking/contract.ts";
import { InstancePlacement } from "../../worker/contract.ts";
import {
  llmStub,
  type LlmStub,
  type StubSelectedTurn,
} from "../cli/e2e-llm-stub-test-support.ts";
import { until } from "./cli-test-support.ts";
import {
  BIN_PATH,
  jsonFile,
  K,
  LLM_CREDENTIAL,
  OPENAI_COMPATIBLE,
  PRIVATE_MODE,
  startStubGateway,
  STUB_MODEL,
  type StubGateway,
} from "./e2e-environment-agent-test-support.ts";
import {
  relayFreeRepositoryFixture,
  repositoryBinding,
} from "./e2e-repository-fixture-test-support.ts";

export const RUN_INSTANCE = "run-worker";
const RUN_MACHINE = "run-machine";
export const CODER = "coder@1";
export const REVIEWER = "reviewer@1";
const SESSION_SPAN = "agent.session";
const EXECUTION_ATTRIBUTE = "kanthord.execution.id";
const REPOSITORY_BINDING = "repo";
const SUCCESS_EXIT = 0;
const REFUSAL_EXIT = 1;
const SINGLE_LINE = 1;
const NO_ENTRIES = 0;
const NO_OUTPUT = "";
const FIRST_VERSION = 1;
const FIRST_REVISION = 1;
const PAGE_LIMIT = "1000";
const STOP_GRACE_MS = 10000;
const BUDGET_WALL_MS = 1800000;
const FUNCTION_CALL = "function_call";
const FUNCTION_CALL_OUTPUT = "function_call_output";
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/;

const WRITE_CALL: ToolCall = {
  name: "bash",
  args: { command: "printf hello > hello.txt" },
};
export const ENV_CALL: ToolCall = {
  name: "bash",
  args: { command: "env | cut -d= -f1" },
};

export interface WorkerBindingOptions {
  worker: string;
  instances: string[];
  turns?: number;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface InputItem {
  type?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
}

export interface RunWorkerFixtureOptions {
  stub: LlmStub;
  sshd: TestSshd;
  worker: string;
  machineFile: boolean;
  bindings: Record<string, WorkerBindingOptions>;
  serverCoder?: string;
  files?: Record<string, string>;
}

export interface RunWorkerFixture {
  gateway: StubGateway;
  root: string;
  projectId: string;
  repositoryBindingId: string;
  env: NodeJS.ProcessEnv;
  dataDirectory: string;
  instanceFile: string;
}

export interface RunWorkerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunWorkerProcess {
  child: ChildProcessWithoutNullStreams;
  exited: Promise<RunWorkerExit>;
}

export interface RunResult {
  end: string;
  instance: string;
  worker: string;
  execution_id: string | null;
  reason: string | null;
  code: string | null;
  deregistered: boolean;
  duration_ms: number;
}

export interface Registration {
  instance: string | null;
  client_id?: string;
  registered: boolean;
}

interface Page<T> {
  items: T[];
}

export interface NodeContent {
  intent: (typeof Intent)[keyof typeof Intent];
  verifications: string[];
}

function workerBinding(options: WorkerBindingOptions) {
  return {
    kind: "worker",
    config: {
      worker: options.worker,
      worker_instances: options.instances,
      ...(options.turns === undefined
        ? {}
        : {
            resource_budget: {
              turns: options.turns,
              wall_time_ms: BUDGET_WALL_MS,
            },
          }),
    },
  };
}

async function holdCredential(
  gateway: StubGateway,
  files: string,
  baseUrl: string,
): Promise<void> {
  await gateway.success([
    "llm",
    "credential",
    "create",
    "--file",
    jsonFile(files, "held.json", {
      name: LLM_CREDENTIAL,
      platform: OPENAI_COMPATIBLE,
      metadata: { base_url: baseUrl, models: [] },
      secret: { key: K },
    }),
    "--holder",
    RUN_INSTANCE,
  ]);
  await gateway.success([
    "llm",
    "credential",
    "update-metadata",
    LLM_CREDENTIAL,
    "--holder",
    RUN_INSTANCE,
    "--file",
    jsonFile(files, "held-models.json", {
      expected_revision: FIRST_REVISION,
      metadata: { base_url: baseUrl, models: [{ id: STUB_MODEL }] },
    }),
  ]);
}

export async function runWorkerFixture(
  t: TestContext,
  options: RunWorkerFixtureOptions,
): Promise<RunWorkerFixture> {
  const root = temporary(t);
  const repository = await relayFreeRepositoryFixture(t, options.sshd, root);
  if (options.files !== undefined)
    await commitFiles(t, repository.bare, options.files);
  const gateway = await startStubGateway(t, root, options);
  const files = join(root, "files");
  await gateway.success([
    "worker",
    "machine",
    "create",
    RUN_MACHINE,
    "--output",
  ]);
  if (!options.machineFile)
    rmSync(join(root, "client", "kanthord", "machines", `${RUN_MACHINE}.yaml`));
  await gateway.success([
    "worker",
    "instance",
    "create",
    RUN_INSTANCE,
    "--worker",
    options.worker,
    "--placement",
    InstancePlacement.Worker,
    "--machine",
    RUN_MACHINE,
    "--output",
  ]);
  await holdCredential(gateway, files, options.stub.baseUrl);
  if (options.serverCoder !== undefined)
    await gateway.success([
      "worker",
      "instance",
      "create",
      options.serverCoder,
      "--worker",
      CODER,
      "--placement",
      InstancePlacement.Server,
    ]);
  const project = JSON.parse(
    await gateway.success(["project", "create", "--name", "run-worker"]),
  ) as { id: string };
  const bindings: Record<string, unknown> = {
    [REPOSITORY_BINDING]: repositoryBinding(),
  };
  for (const [name, binding] of Object.entries(options.bindings))
    bindings[name] = workerBinding(binding);
  const applied = JSON.parse(
    await gateway.success([
      "project",
      "binding",
      "apply",
      project.id,
      "--file",
      jsonFile(files, "run-bindings.json", {
        version: FIRST_VERSION,
        bindings,
      }),
    ]),
  ) as { bindings: Record<string, { id: string }> };
  const worker = join(root, "worker");
  for (const directory of ["data", "state", "home"])
    mkdirSync(join(worker, directory), { recursive: true, mode: PRIVATE_MODE });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${repository.bin}:${join(root, "bin")}:${process.env.PATH}`,
    XDG_CONFIG_HOME: join(root, "client"),
    XDG_DATA_HOME: join(worker, "data"),
    XDG_STATE_HOME: join(worker, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    HOME: join(worker, "home"),
    KANTHORD_CONFIG: undefined,
    KANTHORD_ENDPOINT: undefined,
    KANTHORD_TOKEN: undefined,
    KANTHORD_WORKER_CONFIG: undefined,
    KANTHORD_MACHINE_CONFIG: undefined,
  };
  return {
    gateway,
    root,
    projectId: project.id,
    repositoryBindingId: applied.bindings[REPOSITORY_BINDING]!.id,
    env,
    dataDirectory: join(worker, "data", "kanthord", "workers", RUN_INSTANCE),
    instanceFile: join(
      root,
      "client",
      "kanthord",
      "workers",
      `${RUN_INSTANCE}.yaml`,
    ),
  };
}

export function startRunWorker(
  t: TestContext,
  fixture: RunWorkerFixture,
  args: string[] = [],
): RunWorkerProcess {
  const child = spawn(
    process.execPath,
    [
      BIN_PATH,
      "run",
      "worker",
      "--instance",
      RUN_INSTANCE,
      "--endpoint",
      fixture.gateway.endpoint,
      ...args,
    ],
    { env: fixture.env, stdio: "pipe" },
  );
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output.stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    output.stderr += chunk;
  });
  const exited = new Promise<RunWorkerExit>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal, ...output })),
  );
  stopAfter(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    child.kill("SIGTERM");
    await exited;
    clearTimeout(kill);
    rmSync(fixture.root, { recursive: true, force: true });
  });
  return { child, exited };
}

export function resultOf(exit: RunWorkerExit): RunResult {
  const lines = exit.stdout.split("\n").filter(Boolean);
  assert.equal(lines.length, SINGLE_LINE, `${exit.stdout}\n${exit.stderr}`);
  return JSON.parse(lines[0]!) as RunResult;
}

export async function read<T>(
  fixture: RunWorkerFixture,
  args: string[],
): Promise<T> {
  const result = await fixture.gateway.cli(args);
  assert.equal(
    result.code,
    SUCCESS_EXIT,
    `${args.join(" ")}: ${result.stderr}`,
  );
  return JSON.parse(result.stdout) as T;
}

async function createNode(
  fixture: RunWorkerFixture,
  content: NodeContent,
): Promise<string> {
  const mission = await read<{ id: string }>(fixture, [
    "mission",
    "get",
    fixture.projectId,
  ]);
  const file = jsonFile(join(fixture.root, "files"), "node.json", {
    filename: "node-1.md",
    content: {
      name: "Greetings",
      requirement: "Write hello.txt",
      criterion: "hello.txt exists",
      verifications: content.verifications,
      bindings: [fixture.repositoryBindingId],
      intent: content.intent,
    },
    tasks: [],
    reason: "plan",
    expected_mission_version: FIRST_REVISION,
  });
  const created = await read<{ revisions: { node_id: string }[] }>(fixture, [
    "mission",
    "node",
    "create",
    mission.id,
    "--file",
    file,
  ]);
  return created.revisions[0]!.node_id;
}

export function implementNode(fixture: RunWorkerFixture): Promise<string> {
  return createNode(fixture, {
    intent: Intent.Implement,
    verifications: ["test -f hello.txt"],
  });
}

export async function executions(
  fixture: RunWorkerFixture,
  nodeId: string,
): Promise<ExecutionRecord[]> {
  return (
    await read<Page<ExecutionRecord>>(fixture, [
      "scheduler",
      "execution",
      "list",
      fixture.projectId,
      "--node",
      nodeId,
    ])
  ).items;
}

export function execution(
  fixture: RunWorkerFixture,
  executionId: string,
): Promise<ExecutionRecord> {
  return read<ExecutionRecord>(fixture, [
    "scheduler",
    "execution",
    "get",
    executionId,
  ]);
}

export async function registrations(
  fixture: RunWorkerFixture,
): Promise<Registration[]> {
  return (
    await read<Page<Registration>>(fixture, [
      "worker",
      "registration",
      "list",
      "--project",
      fixture.projectId,
    ])
  ).items.filter((item) => item.instance === RUN_INSTANCE);
}

export async function liveRegistrations(
  fixture: RunWorkerFixture,
): Promise<Registration[]> {
  return (await registrations(fixture)).filter((item) => item.registered);
}

export async function clientSecrets(
  t: TestContext,
  fixture: RunWorkerFixture,
): Promise<string[]> {
  const live = await until(
    () => liveRegistrations(fixture),
    (items) => items.some((item) => item.client_id !== undefined),
    t.signal,
  );
  const config = parse(readFileSync(fixture.gateway.configPath, "utf8")) as {
    master_key: string;
    gateway: { auth: { version: number } };
  };
  return live.map((item) =>
    deriveClientSecret(
      config.master_key,
      config.gateway.auth.version,
      item.client_id!,
    ),
  );
}

export function instancePrivateKey(fixture: RunWorkerFixture): string {
  const file = parse(readFileSync(fixture.instanceFile, "utf8")) as {
    private_key: string;
  };
  return file.private_key;
}

export function sessionFiles(
  fixture: RunWorkerFixture,
  executionId: string,
): string[] {
  const directory = join(
    fixture.dataDirectory,
    "pi",
    "sessions",
    "execution",
    executionId,
  );
  assert.ok(existsSync(directory), directory);
  return readdirSync(directory, { recursive: true })
    .map((name) => join(directory, String(name)))
    .filter((path) => path.endsWith(".jsonl"))
    .map((path) => readFileSync(path, "utf8"));
}

export interface SessionOf {
  nodeId: string;
  executionId: string;
}

export async function sessionEntries(
  fixture: RunWorkerFixture,
  session: SessionOf,
): Promise<SessionEntry[]> {
  const traces = await read<Page<TraceListItem>>(fixture, [
    "tracking",
    "trace",
    "list",
    "--node",
    session.nodeId,
  ]);
  const entries: SessionEntry[] = [];
  for (const trace of traces.items) {
    const spans = await read<Page<Span>>(fixture, [
      "tracking",
      "span",
      "list",
      trace.trace_id,
      "--limit",
      PAGE_LIMIT,
    ]);
    for (const span of spans.items.filter(
      (item) =>
        item.operation === SESSION_SPAN &&
        item.attributes[EXECUTION_ATTRIBUTE] === session.executionId,
    ))
      entries.push(
        ...(
          await read<Page<SessionEntry>>(fixture, [
            "tracking",
            "session",
            "entry",
            "list",
            trace.trace_id,
            span.span_id,
            "--limit",
            PAGE_LIMIT,
          ])
        ).items,
      );
  }
  assert.notEqual(entries.length, NO_ENTRIES);
  return entries;
}

export function assertJwtPattern(fixture: RunWorkerFixture): void {
  const client = parse(
    readFileSync(join(fixture.root, "client", "kanthord", "cli.yaml"), "utf8"),
  ) as { token: string };
  assert.ok(JWT.test(client.token));
}

export function assertNoSecret(texts: string[], secrets: string[]): void {
  for (const text of texts) {
    for (const secret of secrets) assert.ok(!text.includes(secret));
    assert.ok(!JWT.test(text));
  }
}

function inputOf(body: unknown): InputItem[] {
  return (body as { input: InputItem[] }).input;
}

export function sessionStart(body: unknown): boolean {
  return !inputOf(body).some((item) => item.type === FUNCTION_CALL);
}

export function called(body: unknown, name: string): boolean {
  return inputOf(body).some(
    (item) => item.type === FUNCTION_CALL && item.name === name,
  );
}

function toolOutput(body: unknown, call: ToolCall): string | null {
  const input = inputOf(body);
  const request = input.find(
    (item) =>
      item.type === FUNCTION_CALL &&
      item.name === call.name &&
      item.arguments === JSON.stringify(call.args),
  );
  if (request === undefined) return null;
  const output = input.find(
    (item) =>
      item.type === FUNCTION_CALL_OUTPUT && item.call_id === request.call_id,
  );
  return output?.output ?? null;
}

export function toolResult(stub: LlmStub, call: ToolCall): string {
  for (const request of stub.requests) {
    const output = toolOutput(request.body, call);
    if (output !== null) return output;
  }
  assert.fail(`no request holds the result of ${call.name}`);
}

export function refusalRows(exit: RunWorkerExit, code: string): string[] {
  assert.equal(exit.code, REFUSAL_EXIT, exit.stderr);
  assert.equal(exit.stdout, NO_OUTPUT);
  const rows = exit.stderr
    .split("\n")
    .filter((line) => Boolean(line) && !line.startsWith("{"));
  assert.ok(rows[0]?.startsWith(`${code}:`), exit.stderr);
  return rows;
}

export function coderTurn(body: unknown): StubSelectedTurn {
  return sessionStart(body)
    ? { kind: "tool_calls", calls: [WRITE_CALL, ENV_CALL] }
    : { kind: "text", text: "done" };
}

export interface HeldStub {
  stub: LlmStub;
  release(): void;
}

export async function heldStub(t: TestContext): Promise<HeldStub> {
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  const stub = await llmStub(t, [], "", {
    responder: coderTurn,
    hold: held.promise,
  });
  return { stub, release: () => held.resolve() };
}

export function coderFixture(
  t: TestContext,
  stub: LlmStub,
  sshd: TestSshd,
): Promise<RunWorkerFixture> {
  return runWorkerFixture(t, {
    stub,
    sshd,
    worker: CODER,
    machineFile: true,
    bindings: {
      coder: { worker: CODER, instances: [RUN_INSTANCE] },
      reviewer: { worker: REVIEWER, instances: [] },
    },
  });
}

async function commitFiles(
  t: TestContext,
  bare: string,
  files: Record<string, string>,
): Promise<void> {
  const work = join(temporary(t), "work");
  await simpleGit().clone(bare, work);
  const git = simpleGit(work);
  await git.addConfig("user.name", "Test Repository");
  await git.addConfig("user.email", "test_repository@example.invalid");
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(work, name), text);
  await git.add(Object.keys(files));
  await git.commit("add files");
  await git.push("origin", "main");
}
