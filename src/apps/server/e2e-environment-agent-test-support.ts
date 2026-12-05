import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { simpleGit } from "simple-git";
import { stringify } from "yaml";
import { CONFIG_VERSION, configuration } from "../../config/index.ts";
import { GATEWAY_STARTED_MESSAGE } from "../../gateway/index.ts";
import { writePrivate } from "../../kernel/files.ts";
import { stopAfter, temporary } from "../../kernel/test-support.ts";
import { ENVIRONMENT_IMAGE_PREFIX } from "../../project/environment-state.ts";
import { InstancePlacement } from "../../worker/contract.ts";
import type { TestSshd } from "../../repository/sshd-test-support.ts";
import type { LlmStub } from "../cli/e2e-llm-stub-test-support.ts";
import { PODMAN_MIN_VERSION } from "./container-runtime.ts";
import {
  repositoryBinding,
  repositoryFixture,
  trustRepository,
  writeExecutable,
} from "./e2e-repository-fixture-test-support.ts";

const ENGINE_ROOT = new URL("../../../", import.meta.url).pathname;
export const BIN_PATH = join(ENGINE_ROOT, "bin", "kanthord.mjs");
export const DIST_MAIN = join(ENGINE_ROOT, "dist", "main.js");

export const TEST_TIMEOUT_MS = 180000;
export const K = "QwErTyUiOpAsDfGhJkLzXcVbNmQwErTyUiOpAsDf";
export const PROBE_NAME_PREFIX = "kanthord-probe-";
export const RUN_SESSION_PREFIX = "run-env_session";
export const STUB_MODEL = "stub-1";

export const LOOPBACK = "127.0.0.1";
const SUCCESS_EXIT = 0;
export const PRIVATE_MODE = 0o700;
const SECRET_FILE_MODE = 0o600;
const MASTER_KEY_BYTES = 32;
const FIRST_VERSION = 1;
const FIRST_REVISION = 1;
const POLL_MS = 200;
const STOP_GRACE_MS = 10000;
const NO_REQUESTS = 0;
export const LLM_CREDENTIAL = "llm";
const AGENT_PROVIDER = "default";
export const OPENAI_COMPATIBLE = "openai-compatible";
const INSTANCE = "env-agent-general";
const REPOSITORY_BINDING = "repo";
const WORKER_BINDING = "general";
const REVIEWER_BINDING = "reviewer";
const PACKAGE_FILE = "package.json";
const PACKAGE_LOCK_FILE = "package-lock.json";
const CONFIGURATION = {
  agent_provider: AGENT_PROVIDER,
  model_identifier: STUB_MODEL,
  reasoning_effort: "off",
} as const;

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface EnvironmentItem {
  status: string;
  repairing: boolean;
  binding_id: string;
}

export interface StubGatewayOptions {
  stub: LlmStub;
  sshd: TestSshd;
}

export interface StubServerOptions extends StubGatewayOptions {
  placement: InstancePlacement;
}

export interface StubGateway {
  endpoint: string;
  configPath: string;
  stateDirectory: string;
  serverOutput(): string;
  serverLines(): Record<string, unknown>[];
  cli(args: string[]): Promise<CliResult>;
  success(args: string[]): Promise<string>;
  cliOutputs: string[];
}

export interface StubServer {
  stateDirectory: string;
  projectId: string;
  repositoryBindingId: string;
  serverOutput(): string;
  serverLines(): Record<string, unknown>[];
  cli(args: string[]): Promise<CliResult>;
  cliOutputs: string[];
}

export interface AgentServer extends StubServer {
  podmanLog: string;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function writeFakePodman(directory: string, log: string): void {
  const images = join(directory, "podman-images.json");
  writeFileSync(images, "[]");
  writeFileSync(log, "");
  const info = {
    host: {
      os: "linux",
      security: { rootless: true },
      idMappings: {
        uidmap: [
          { container_id: 0, host_id: 1000, size: 1 },
          { container_id: 1, host_id: 100000, size: 65536 },
        ],
      },
    },
    version: { Version: PODMAN_MIN_VERSION },
  };
  const image = [
    {
      Id: "sha256:base",
      Config: { Env: [], Labels: null, User: "root" },
      Os: "linux",
      Architecture: "amd64",
    },
  ];
  writeExecutable(
    join(directory, "bin", "podman"),
    join(directory, "podman.mjs"),
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const images = () => JSON.parse(readFileSync(${JSON.stringify(images)}, "utf8"));
const keep = (tag) => writeFileSync(${JSON.stringify(images)}, JSON.stringify([...images(), tag]));
const [verb, subject] = args;
const out = (text) => process.stdout.write(text);
const known = (reference) => !reference.startsWith(${JSON.stringify(ENVIRONMENT_IMAGE_PREFIX)}) || images().includes(reference);
if (verb === "info") out(${JSON.stringify(JSON.stringify(info))});
else if (verb === "inspect") out(${JSON.stringify(JSON.stringify(image))});
else if (verb === "image" && subject === "inspect") {
  const reference = args.at(-1);
  if (!known(reference)) {
    process.stderr.write("Error: " + reference + ": image not known\\n");
    process.exit(1);
  }
  out(args.includes("--format") ? "sha256:" + reference + "\\n" : ${JSON.stringify(JSON.stringify(image))});
} else if (verb === "build" || (verb === "buildx" && subject === "build")) {
  for (let index = 0; index < args.length; index++)
    if (args[index] === "-t" || args[index] === "--tag") keep(args[index + 1]);
} else if (verb === "tag") keep(args[2]);
else if (verb === "volume" && subject === "inspect")
  out(JSON.stringify(args.slice(2).map((name) => ({ Name: name, CreatedAt: "2026-11-04T00:00:00Z", Mountpoint: "/volumes/" + name, Labels: { "io.kanthord.id_map": "auto" } }))));
else if (verb === "exec" && args.includes("bash")) {
  process.stderr.write("bash: line 1: node: command not found\\n");
  process.exit(1);
}
`,
  );
}

async function addPackageFile(t: TestContext, bare: string): Promise<void> {
  const work = join(temporary(t), "work");
  await simpleGit().clone(bare, work);
  const git = simpleGit(work);
  await git.addConfig("user.name", "Test Repository");
  await git.addConfig("user.email", "test_repository@example.invalid");
  writeFileSync(join(work, PACKAGE_FILE), '{ "name": "app" }\n');
  writeFileSync(join(work, PACKAGE_LOCK_FILE), '{ "name": "app" }\n');
  await git.add([PACKAGE_FILE, PACKAGE_LOCK_FILE]);
  await git.commit("add package");
  await git.push("origin", "main");
  const origin = simpleGit(bare);
  await origin.addConfig("uploadpack.allowFilter", "true");
  await origin.addConfig("uploadpack.allowAnySHA1InWant", "true");
}

export function serverConfigFile(path: string, port: number): void {
  const config = configuration({
    version: CONFIG_VERSION,
    master_key: randomBytes(MASTER_KEY_BYTES).toString("base64"),
    gateway: { port, allowed_hosts: [`${LOOPBACK}:${port}`] },
  }).getProperties();
  writePrivate(path, stringify(config));
}

export function kanthordProcess(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN_PATH, ...args],
      { env, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error === null ? SUCCESS_EXIT : (error.code as number);
        resolve({ code, stdout, stderr });
      },
    );
  });
}

export interface ServeSlot {
  child: ChildProcessWithoutNullStreams | null;
  closed: Promise<void> | null;
}

export function serveSlot(t: TestContext): ServeSlot {
  const slot: ServeSlot = { child: null, closed: null };
  stopAfter(t, async () => {
    const { child, closed } = slot;
    if (child === null || closed === null) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const grace = new AbortController();
    const kill = delay(STOP_GRACE_MS, undefined, { signal: grace.signal }).then(
      () => child.kill("SIGKILL"),
      () => false,
    );
    child.kill("SIGTERM");
    await closed;
    grace.abort();
    await kill;
  });
  return slot;
}

export function startServe(
  slot: ServeSlot,
  env: NodeJS.ProcessEnv,
): {
  child: ChildProcessWithoutNullStreams;
  output: { stdout: string; stderr: string };
} {
  const child = spawn(process.execPath, [BIN_PATH, "serve"], {
    env,
    stdio: "pipe",
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output.stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    output.stderr += chunk;
  });
  slot.child = child;
  slot.closed = new Promise<void>((resolve) => child.once("close", resolve));
  return { child, output };
}

export async function untilStarted(
  t: TestContext,
  child: ChildProcessWithoutNullStreams,
  output: { stderr: string },
): Promise<void> {
  while (!output.stderr.includes(GATEWAY_STARTED_MESSAGE)) {
    assert.equal(child.exitCode, null, output.stderr);
    await delay(POLL_MS, undefined, { signal: t.signal });
  }
}

export function jsonFile(
  directory: string,
  name: string,
  body: unknown,
): string {
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify(body), { mode: SECRET_FILE_MODE });
  return path;
}

function bindings() {
  return {
    [REPOSITORY_BINDING]: repositoryBinding(),
    [WORKER_BINDING]: {
      kind: "worker",
      config: {
        worker: "coder@1",
        worker_instances: [INSTANCE],
        entries: [{ agent: "swe@1", ...CONFIGURATION }],
      },
    },
    [REVIEWER_BINDING]: {
      kind: "worker",
      config: { worker: "reviewer@1", worker_instances: [] },
    },
  };
}

function enablement(): unknown {
  return {
    agent_providers: [
      {
        name: AGENT_PROVIDER,
        provider: OPENAI_COMPATIBLE,
        credential: LLM_CREDENTIAL,
      },
    ],
    default_configuration: CONFIGURATION,
    fallback_configurations: [],
  };
}

export async function startStubGateway(
  t: TestContext,
  root: string,
  options: StubGatewayOptions,
): Promise<StubGateway> {
  const { stub, sshd } = options;
  assert.ok(existsSync(join(root, "bin", "ssh-keyscan")));
  assert.ok(
    existsSync(DIST_MAIN),
    "dist/main.js is absent; run pnpm run build",
  );
  const slot = serveSlot(t);
  const files = join(root, "files");
  const client = join(root, "client");
  for (const directory of [
    "files",
    "client",
    "config/kanthord",
    "data/kanthord",
    "state/kanthord",
    "cache",
    "home",
  ])
    mkdirSync(join(root, directory), { recursive: true, mode: PRIVATE_MODE });
  const port = await freePort();
  const configPath = join(root, "kanthord.yaml");
  serverConfigFile(configPath, port);
  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    KANTHORD_CONFIG: configPath,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    HOME: join(root, "home"),
    KANTHORD_ENDPOINT: undefined,
    KANTHORD_TOKEN: undefined,
  };
  const { child, output } = startServe(slot, serverEnv);
  await untilStarted(t, child, output);
  const clientEnv: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: client,
    KANTHORD_CONFIG: undefined,
    KANTHORD_ENDPOINT: undefined,
    KANTHORD_TOKEN: undefined,
  };
  const cliOutputs: string[] = [];
  const cli = async (args: string[]): Promise<CliResult> => {
    const result = await kanthordProcess(args, clientEnv);
    cliOutputs.push(result.stdout, result.stderr);
    return result;
  };
  const success = async (args: string[]): Promise<string> => {
    const result = await cli(args);
    assert.equal(
      result.code,
      SUCCESS_EXIT,
      `${args.join(" ")}: ${result.stderr}`,
    );
    return result.stdout;
  };
  await success([
    "auth",
    "jwt",
    "generate",
    "--config",
    configPath,
    "--output",
    "--endpoint",
    `http://${LOOPBACK}:${port}`,
  ]);
  await trustRepository(sshd, success);
  await success([
    "llm",
    "credential",
    "create",
    "--file",
    jsonFile(files, "llm.json", {
      name: LLM_CREDENTIAL,
      platform: OPENAI_COMPATIBLE,
      metadata: { base_url: stub.baseUrl, models: [] },
      secret: { key: K },
    }),
  ]);
  await success([
    "llm",
    "credential",
    "update-metadata",
    LLM_CREDENTIAL,
    "--file",
    jsonFile(files, "models.json", {
      expected_revision: FIRST_REVISION,
      metadata: { base_url: stub.baseUrl, models: [{ id: STUB_MODEL }] },
    }),
  ]);
  for (const agent of ["swe@1", "re@1", "env@1"])
    await success([
      "agent",
      "enablement",
      "put",
      agent,
      "--file",
      jsonFile(files, `${agent}.json`, enablement()),
    ]);
  return {
    endpoint: `http://${LOOPBACK}:${port}`,
    configPath,
    stateDirectory: join(root, "state", "kanthord"),
    serverOutput: () => `${output.stdout}${output.stderr}`,
    serverLines: () =>
      output.stderr
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    cli,
    success,
    cliOutputs,
  };
}

export async function startStubServer(
  t: TestContext,
  root: string,
  options: StubServerOptions,
): Promise<StubServer> {
  const { success, ...gateway } = await startStubGateway(t, root, options);
  const files = join(root, "files");
  await success([
    "worker",
    "instance",
    "create",
    INSTANCE,
    "--worker",
    "coder@1",
    "--placement",
    options.placement,
  ]);
  const project = JSON.parse(
    await success(["project", "create", "--name", "environment-agent"]),
  ) as { id: string };
  const applied = JSON.parse(
    await success([
      "project",
      "binding",
      "apply",
      project.id,
      "--file",
      jsonFile(files, "bindings.json", {
        version: FIRST_VERSION,
        bindings: bindings(),
      }),
    ]),
  ) as { bindings: Record<string, { id: string }> };
  return {
    stateDirectory: gateway.stateDirectory,
    projectId: project.id,
    repositoryBindingId: applied.bindings[REPOSITORY_BINDING]!.id,
    serverOutput: gateway.serverOutput,
    serverLines: gateway.serverLines,
    cli: gateway.cli,
    cliOutputs: gateway.cliOutputs,
  };
}

export async function startAgentServer(
  t: TestContext,
  stub: LlmStub,
  sshd: TestSshd,
): Promise<AgentServer> {
  const root = temporary(t);
  const bare = await repositoryFixture(t, sshd, root);
  await addPackageFile(t, bare);
  const podmanLog = join(root, "podman.log");
  writeFakePodman(root, podmanLog);
  const server = await startStubServer(t, root, {
    stub,
    sshd,
    placement: InstancePlacement.Container,
  });
  return { ...server, podmanLog };
}

export async function settledSession(
  t: TestContext,
  server: AgentServer,
  stub: LlmStub,
): Promise<EnvironmentItem> {
  for (;;) {
    const listed = await server.cli([
      "project",
      "environment",
      "list",
      server.projectId,
    ]);
    assert.equal(listed.code, SUCCESS_EXIT, listed.stderr);
    const { items } = JSON.parse(listed.stdout) as {
      items: EnvironmentItem[];
    };
    const item = items[0];
    if (item && !item.repairing && stub.requests.length > NO_REQUESTS)
      return item;
    await delay(POLL_MS, undefined, { signal: t.signal });
  }
}

export function runSessionDirectories(server: AgentServer): string[] {
  const directory = join(server.stateDirectory, "environments");
  return existsSync(directory)
    ? readdirSync(directory).filter((name) =>
        name.startsWith(RUN_SESSION_PREFIX),
      )
    : [];
}

export function podmanLines(server: AgentServer): string[] {
  return readFileSync(server.podmanLog, "utf8").split("\n").filter(Boolean);
}
