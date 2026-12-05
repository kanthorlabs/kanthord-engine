import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createWriteStream,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { probeSandbox, SandboxPlatform } from "../../agent/tool-sandbox.ts";
import { deriveClientSecret } from "../../gateway/auth/jwt.ts";
import { isNumber } from "../../kernel/values.ts";
import { packageVersion } from "../../kernel/version.ts";
import { createIdentity } from "../../kernel/identity.ts";
import { stopAfter, temporary } from "../../kernel/test-support.ts";
import { projectOperations } from "../../project/contract.ts";
import {
  BindingEntryState,
  type ContainerRuntime,
  InstancePlacement,
  type PoolInstance,
  PoolPlacement,
  workerOperations,
} from "../../worker/contract.ts";
import { SlotControl } from "../worker/thread-data.ts";
import { ContainerDriver } from "./container-driver.ts";
import {
  CONTAINER_UID,
  containerOwner,
  IdMap,
  idMapOf,
  OWNER_LABEL,
  runArguments,
  SESSION_MOUNT,
  SLOT_HOME,
  slotName,
  SUCCESS_CODE,
  systemRuntimeHost,
  volumeArguments,
} from "./container-runtime.ts";
import { instanceClientIdentity } from "./instance-issuer.ts";
import { createInstances, humanCaller, instanceNames } from "./test-support.ts";
import {
  WORKER_DEFAULTS,
  workerAcceptance,
} from "./worker-acceptance-test-support.ts";

const IMAGE_NAME = process.env.KANTHORD_TEST_CONTAINER_IMAGE;
const SKIP = IMAGE_NAME
  ? false
  : "KANTHORD_TEST_CONTAINER_IMAGE names no image; make test-container sets it";
const LIVE_TIMEOUT_MS = 600000;
const STOP_LIMIT_MS = 5000;
const TERMINATE_LIMIT_MS = 5000;
const POLL_MS = 250;
const STOP_GRACE_MS = 1000;
const BINDING = "boxed";
const REPOSITORY = "repo";
const ENVIRONMENT = { image: `${IMAGE_NAME}:${packageVersion()}` };
const PROJECT = "project_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const RESOURCE = `worker:kanthord:${BINDING}`;
const GENERATION = 1;
const SERVE_SLOT_PID = "2";
const READY_MESSAGE = "Worker application ready";
const FAILED_MESSAGE = "worker.pool.instance_failed";
const MARKER_TEXT = "slot volume marker";
const TMPDIR_ANSWER = "tmpdir script ran";
const OTHER_OWNER = "7ZZZZZZZZZZZZZZZZZZZZZZZZZ";
const KEY_BYTES = 32;
const AUTH_VERSION = 1;
const NO_ITEMS = 0;
const ONE_ITEM = 1;
const FAILED_CODE = 1;
const RUNNING_STATE = "true";
const PROBE_INSTANCE = "boxed-probe";
const PROBE_TIMEOUT_MS = 30000;
const PROBE_HOLD = ["sleep", "600"];
const PROBE_REFUSAL = "tool_sandbox: the sandbox probe failed";
const SHIM_MODE = 0o700;
const BWRAP_PATH = "/usr/bin/bwrap";

interface CommandAnswer {
  code: number;
  stdout: string;
  stderr: string;
}

function runtimeCall(
  runtime: ContainerRuntime,
  args: string[],
): Promise<CommandAnswer> {
  return new Promise((resolve) => {
    execFile(runtime, args, { encoding: "utf8" }, (error, stdout, stderr) => {
      const code: unknown = error ? Reflect.get(error, "code") : SUCCESS_CODE;
      resolve({ code: isNumber(code) ? code : FAILED_CODE, stdout, stderr });
    });
  });
}

async function waitUntil<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  signal: AbortSignal,
): Promise<T> {
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    await delay(POLL_MS, undefined, { signal });
  }
}

async function containerNames(
  runtime: ContainerRuntime,
  filter: string,
): Promise<string[]> {
  const answer = await runtimeCall(runtime, [
    "ps",
    "--all",
    "--filter",
    filter,
    "--format",
    "{{.Names}}",
  ]);
  assert.equal(answer.code, SUCCESS_CODE, answer.stderr);
  return answer.stdout.split("\n").filter(Boolean);
}

async function running(runtime: ContainerRuntime, name: string) {
  const answer = await runtimeCall(runtime, [
    "inspect",
    "--format",
    "{{.State.Running}}",
    name,
  ]);
  return answer.stdout.trim() === RUNNING_STATE;
}

async function volumeExists(runtime: ContainerRuntime, name: string) {
  return (
    (await runtimeCall(runtime, ["volume", "inspect", name])).code ===
    SUCCESS_CODE
  );
}

async function shell(runtime: ContainerRuntime, name: string, script: string) {
  const answer = await runtimeCall(runtime, [
    "exec",
    name,
    "/bin/sh",
    "-c",
    script,
  ]);
  assert.equal(answer.code, SUCCESS_CODE, answer.stderr);
  return answer.stdout.trim();
}

async function removeOwned(runtime: ContainerRuntime, owner: string) {
  for (const name of await containerNames(
    runtime,
    `label=${OWNER_LABEL}=${owner}`,
  ))
    await runtimeCall(runtime, ["rm", "--force", name]);
  const volumes = await runtimeCall(runtime, [
    "volume",
    "ls",
    "--filter",
    `label=${OWNER_LABEL}=${owner}`,
    "--format",
    "{{.Name}}",
  ]);
  for (const name of volumes.stdout.split("\n").filter(Boolean))
    await runtimeCall(runtime, ["volume", "rm", "--force", name]);
  const images = await runtimeCall(runtime, [
    "images",
    "--filter",
    `label=${OWNER_LABEL}=${owner}`,
    "--format",
    "{{.ID}}",
  ]);
  for (const id of new Set(images.stdout.split("\n").filter(Boolean)))
    await runtimeCall(runtime, ["rmi", "--force", id]);
}

async function liveDriver(t: TestContext) {
  const masterKey = randomBytes(KEY_BYTES).toString("base64");
  const driver = new ContainerDriver({
    masterKey,
    image: `${IMAGE_NAME}:${packageVersion()}`,
    host: systemRuntimeHost(process.env),
    stateDirectory: temporary(t),
  });
  const status = await driver.check();
  assert.ok(status.available, JSON.stringify(status));
  const runtime = status.container_runtime!;
  stopAfter(t, () => removeOwned(runtime, driver.owner));
  return { driver, runtime, masterKey };
}

function probeShim(runtime: ContainerRuntime, name: string): string {
  return [
    "#!/bin/bash",
    "mapfile -d '' -u 3 sandbox",
    "shift 2",
    `exec ${runtime} exec ${name} ${BWRAP_PATH} "\${sandbox[@]}" "$@"`,
    "",
  ].join("\n");
}

function poolInstance(name: string): PoolInstance {
  return {
    id: createIdentity("worker_instance"),
    name,
    placement: PoolPlacement.Container,
    created_at: Date.now(),
  };
}

function launchEntry(
  masterKey: string,
  instance: PoolInstance,
  channel: MessageChannel["port2"],
) {
  const clientId = instanceClientIdentity(
    masterKey,
    instance.id,
    PROJECT,
    RESOURCE,
    GENERATION,
  );
  return {
    project_id: PROJECT,
    resource_identity: RESOURCE,
    client_id: clientId,
    state: BindingEntryState.Serving,
    client_secret: deriveClientSecret(masterKey, AUTH_VERSION, clientId),
    channel,
  };
}

async function containerPool(t: TestContext) {
  const setup = await workerAcceptance(t, true, {
    containerImage: IMAGE_NAME,
  });
  const stateDirectory = setup.fixture.stateDirectory;
  const status = await setup.fixture.containerDriver.check();
  assert.ok(status.available, JSON.stringify(status));
  const runtime = status.container_runtime!;
  const owner = containerOwner(setup.fixture.masterKey);
  stopAfter(t, async () => {
    await setup.fixture.workerPool.stop();
    await removeOwned(runtime, owner);
  });
  const call = humanCaller(setup.fixture);
  const params = { project_id: setup.project_id };
  const containerInstance = instanceNames(BINDING, 1);
  let created = false;
  const setCount = async (instanceCount: number) => {
    if (instanceCount > NO_ITEMS && !created) {
      created = true;
      await createInstances(
        setup.fixture,
        containerInstance,
        InstancePlacement.Container,
      );
    }
    const current = await call(projectOperations["bindingSet.get"], {
      params,
      query: {},
      body: null,
    });
    const repository = current.bindings[REPOSITORY];
    assert.ok(repository);
    return call(projectOperations["bindingSet.write"], {
      params,
      query: {},
      body: {
        version: current.version,
        bindings: {
          ...current.bindings,
          [REPOSITORY]: {
            ...repository,
            config: { ...repository.config, environment: ENVIRONMENT },
          },
          [BINDING]: {
            kind: "worker",
            config: {
              worker: "coder@1",
              worker_instances:
                instanceCount > NO_ITEMS ? containerInstance : [],
              entries: [{ agent: "swe@1", ...WORKER_DEFAULTS }],
            },
          },
        } as never,
      },
    });
  };
  const instances = () =>
    call(workerOperations["registration.list"], {
      params: {},
      query: { project_id: setup.project_id },
      body: null,
    }).then((page) =>
      page.items.filter((item) => item.resource_identity === RESOURCE),
    );
  const environmentTag = () => {
    const state = setup.fixture.project
      .environmentStates(setup.project_id)
      .find((entry) => entry.binding_name === REPOSITORY);
    assert.ok(state?.tag);
    return state.tag;
  };
  const imageOf = async (name: string) => {
    const answer = await runtimeCall(runtime, [
      "inspect",
      "--format",
      "{{.Config.Image}}",
      name,
    ]);
    assert.equal(answer.code, SUCCESS_CODE, answer.stderr);
    return answer.stdout.trim();
  };
  return {
    ...setup,
    containerInstance,
    stateDirectory,
    runtime,
    owner,
    setCount,
    instances,
    environmentTag,
    imageOf,
  };
}

test(
  "a container slot registers, keeps the containment, drains, resumes its volume and stops",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const f = await containerPool(t);
    await f.setCount(1);
    f.fixture.worker.startPool();
    const started = performance.now();
    const [item] = await waitUntil(
      f.instances,
      (items) => items.length === ONE_ITEM,
      t.signal,
    );
    t.diagnostic(
      `criterion 1: registered in ${Math.round(performance.now() - started)} ms`,
    );
    assert.equal(item!.placement, InstancePlacement.Container);
    assert.equal(item!.draining, false);
    const clientId = item!.client_id!;
    const name = slotName(f.containerInstance[0]!);
    const tag = f.environmentTag();
    assert.equal(await f.imageOf(name), tag);

    const inspected = await runtimeCall(f.runtime, ["inspect", name]);
    assert.equal(inspected.code, SUCCESS_CODE, inspected.stderr);
    const [container] = JSON.parse(inspected.stdout) as Array<{
      Config: { Env: string[]; Cmd: string[] | null };
      Args?: string[];
      HostConfig: {
        ReadonlyRootfs: boolean;
        CapDrop: string[] | null;
        CapAdd: string[] | null;
        SecurityOpt: string[] | null;
      };
    }>;
    const secret = deriveClientSecret(
      f.fixture.masterKey,
      f.fixture.authVersion,
      clientId,
    );
    const exposed = JSON.stringify([
      container!.Config.Env,
      container!.Config.Cmd,
      container!.Args ?? [],
    ]);
    assert.ok(!exposed.includes(secret), "criterion 2: no client_secret");
    assert.ok(!exposed.includes("KANTHORD_"), "criterion 2: no KANTHORD_*");
    assert.equal(container!.HostConfig.ReadonlyRootfs, true);
    assert.ok(
      (container!.HostConfig.CapDrop ?? []).length > NO_ITEMS,
      `criterion 2: CapDrop ${JSON.stringify(container!.HostConfig.CapDrop)}`,
    );
    const processStatus = await shell(
      f.runtime,
      name,
      `grep -E '^(CapEff|CapBnd|NoNewPrivs):' /proc/${SERVE_SLOT_PID}/status`,
    );
    t.diagnostic(`criterion 2: ${processStatus.replaceAll("\n", " ")}`);
    assert.match(processStatus, /^CapEff:\s+0+$/m);
    assert.match(processStatus, /^CapBnd:\s+0+$/m);
    assert.match(processStatus, /^NoNewPrivs:\s+1$/m);
    assert.deepEqual(container!.HostConfig.CapAdd ?? [], []);
    assert.ok(
      (container!.HostConfig.SecurityOpt ?? []).some((option) =>
        option.startsWith("no-new-privileges"),
      ),
      `criterion 2: SecurityOpt ${JSON.stringify(container!.HostConfig.SecurityOpt)}`,
    );
    t.diagnostic(
      `criterion 2: CapDrop ${JSON.stringify(container!.HostConfig.CapDrop)} SecurityOpt ${JSON.stringify(container!.HostConfig.SecurityOpt)}`,
    );

    const stderrLog = join(
      f.stateDirectory,
      "workers",
      f.containerInstance[0]!,
      "stderr.log",
    );
    await waitUntil(
      () => Promise.resolve(readFileSync(stderrLog, "utf8")),
      (text) => text.includes(READY_MESSAGE),
      t.signal,
    );

    assert.equal(
      await shell(
        f.runtime,
        name,
        `script="$TMPDIR/probe.sh"; printf '#!/bin/sh\\necho ${TMPDIR_ANSWER}\\n' > "$script"; chmod 700 "$script"; "$script"`,
      ),
      TMPDIR_ANSWER,
    );
    await shell(
      f.runtime,
      name,
      `printf '${MARKER_TEXT}' > /var/lib/kanthord/marker`,
    );

    await f.setCount(0);
    const drainStarted = performance.now();
    await waitUntil(
      f.instances,
      (items) => items.length === NO_ITEMS,
      t.signal,
    );
    t.diagnostic(
      `criterion 3: registration gone ${Math.round(performance.now() - drainStarted)} ms after the unlist`,
    );
    assert.ok(await running(f.runtime, name), "criterion 3: container stays");
    assert.ok(await volumeExists(f.runtime, name), "criterion 3: volume stays");
    assert.ok(
      !f.fixture.logs.some((line) => line.includes(FAILED_MESSAGE)),
      "criterion 3: the drain exits 0",
    );

    await f.setCount(1);
    const [again] = await waitUntil(
      f.instances,
      (items) => items.length === ONE_ITEM,
      t.signal,
    );
    assert.equal(again!.client_id, clientId);
    assert.equal(await f.imageOf(name), tag);
    assert.equal(
      await shell(
        f.runtime,
        name,
        `cat /var/lib/kanthord/marker; echo; stat -c %u /var/lib/kanthord/marker`,
      ),
      `${MARKER_TEXT}\n${CONTAINER_UID}`,
    );

    const stopStarted = performance.now();
    await f.fixture.workerPool.stop();
    const stopMs = performance.now() - stopStarted;
    t.diagnostic(`criterion 4: stop took ${Math.round(stopMs)} ms`);
    assert.ok(stopMs < STOP_LIMIT_MS, `criterion 4: stop took ${stopMs} ms`);
    await waitUntil(
      () => containerNames(f.runtime, `name=${name}`),
      (names) => names.length === NO_ITEMS,
      t.signal,
    );
    assert.ok(
      !f.fixture.logs.some((line) => line.includes(FAILED_MESSAGE)),
      f.fixture.logs.join("\n"),
    );
  },
);

test(
  "terminate ends a container that ignores the stop control within 5 s",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const { driver, runtime, masterKey } = await liveDriver(t);
    const slot = poolInstance("boxed-live");
    const root = temporary(t);
    const { port1, port2 } = new MessageChannel();
    stopAfter(t, () => port1.close());
    const instance = driver.launch({
      instance: slot,
      entries: [launchEntry(masterKey, slot, port2)],
      root,
      output: createWriteStream(join(root, "stderr.log")),
      environment: process.env,
      serverPlaces: { credentialPlaces: [], addedPlaces: [] },
    });
    const name = slotName(slot.name);
    await waitUntil(() => running(runtime, name), Boolean, t.signal);
    await shell(runtime, name, `kill -STOP ${SERVE_SLOT_PID}`);
    instance.control(SlotControl.Stop);
    await delay(STOP_GRACE_MS);
    assert.ok(await running(runtime, name), "the stopped process ignores stop");
    const started = performance.now();
    instance.terminate();
    const exit = await instance.exited;
    const elapsed = performance.now() - started;
    t.diagnostic(
      `criterion 4: terminate ended the instance in ${Math.round(elapsed)} ms with code ${exit.code}`,
    );
    assert.ok(elapsed < TERMINATE_LIMIT_MS, `terminate took ${elapsed} ms`);
    await waitUntil(
      () => containerNames(runtime, `name=${name}`),
      (names) => names.length === NO_ITEMS,
      t.signal,
    );
  },
);

test(
  "the next start removes the slot container of a launcher that died by SIGKILL",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const { driver, runtime, masterKey } = await liveDriver(t);
    const slot = poolInstance("boxed-killed");
    const entry = launchEntry(masterKey, slot, new MessageChannel().port2);
    const root = temporary(t);
    const driverPath = join(import.meta.dirname, "container-driver.ts");
    const runtimePath = join(import.meta.dirname, "container-runtime.ts");
    const program = [
      `import { MessageChannel } from "node:worker_threads";`,
      `import { createWriteStream } from "node:fs";`,
      `import { ContainerDriver } from ${JSON.stringify(driverPath)};`,
      `import { systemRuntimeHost } from ${JSON.stringify(runtimePath)};`,
      `const driver = new ContainerDriver({ masterKey: ${JSON.stringify(masterKey)}, image: ${JSON.stringify(`${IMAGE_NAME}:${packageVersion()}`)}, host: systemRuntimeHost(process.env), stateDirectory: ${JSON.stringify(root)} });`,
      `const { port2 } = new MessageChannel();`,
      `driver.launch({ instance: ${JSON.stringify(slot)}, entries: [{ project_id: ${JSON.stringify(PROJECT)}, resource_identity: ${JSON.stringify(RESOURCE)}, client_id: ${JSON.stringify(entry.client_id)}, state: ${JSON.stringify(entry.state)}, client_secret: ${JSON.stringify(entry.client_secret)}, channel: port2 }], root: ${JSON.stringify(root)}, output: createWriteStream(${JSON.stringify(join(root, "stderr.log"))}), environment: process.env });`,
      `setInterval(() => {}, 1000);`,
    ].join("\n");
    const launcher = spawn(
      process.execPath,
      ["--input-type=module", "--eval", program],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    stopAfter(t, () => launcher.kill("SIGKILL"));
    const name = slotName(slot.name);
    await waitUntil(() => running(runtime, name), Boolean, t.signal);
    launcher.kill("SIGKILL");
    await once(launcher, "exit");
    await driver.prepare();
    assert.deepEqual(await containerNames(runtime, `name=${name}`), []);
  },
);

test(
  "prepare removes the containers of its owner and keeps the containers of another owner",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const { driver, runtime } = await liveDriver(t);
    const suffix = randomBytes(4).toString("hex");
    const own = `kanthord_slot_test_own_${suffix}`;
    const other = `kanthord_slot_test_other_${suffix}`;
    stopAfter(t, async () => {
      await runtimeCall(runtime, ["rm", "--force", other]);
      await runtimeCall(runtime, ["volume", "rm", "--force", own, other]);
    });
    for (const [name, owner] of [
      [own, driver.owner],
      [other, OTHER_OWNER],
    ] as const) {
      const created = await runtimeCall(runtime, [
        "create",
        "--name",
        name,
        "--label",
        `${OWNER_LABEL}=${owner}`,
        "--volume",
        `${name}:${SLOT_HOME}`,
        `${IMAGE_NAME}:${packageVersion()}`,
      ]);
      assert.equal(created.code, SUCCESS_CODE, created.stderr);
    }
    await driver.prepare();
    assert.deepEqual(await containerNames(runtime, `name=${own}`), []);
    assert.deepEqual(await containerNames(runtime, `name=${other}`), [other]);
    t.diagnostic("criterion 6: prepare removed the own container only");
  },
);

const SESSION_FILE = "execution/execution_live/live.jsonl";
const SESSION_LINE = '{"type":"message","id":"live"}';

test(
  "a container slot writes its sessions into the host session directory that the server user owns and reads after the stop",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const f = await containerPool(t);
    await f.setCount(1);
    f.fixture.worker.startPool();
    await waitUntil(
      f.instances,
      (items) => items.length === ONE_ITEM,
      t.signal,
    );
    const name = slotName(f.containerInstance[0]!);
    await shell(
      f.runtime,
      name,
      `mkdir -p ${SESSION_MOUNT}/execution/execution_live && printf '%s\\n' '${SESSION_LINE}' > ${SESSION_MOUNT}/${SESSION_FILE}`,
    );
    const hostFile = join(
      f.stateDirectory,
      "workers",
      f.containerInstance[0]!,
      "sessions",
      SESSION_FILE,
    );
    await f.fixture.workerPool.stop();
    assert.equal(readFileSync(hostFile, "utf8").trim(), SESSION_LINE);
    const owner = statSync(hostFile).uid;
    t.diagnostic(
      `session file owner ${owner}, server uid ${process.getuid?.()}`,
    );
    const facts = await f.fixture.containerDriver.facts();
    if (facts?.rootless) assert.equal(owner, process.getuid?.());
  },
);

test(
  "the full-map migration moves the sessions of an earlier engine volume and the workspace stays writable",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const f = await containerPool(t);
    const instanceName = f.containerInstance[0]!;
    const name = slotName(instanceName);
    const created = await runtimeCall(f.runtime, [
      "volume",
      "create",
      "--label",
      `${OWNER_LABEL}=${f.owner}`,
      name,
    ]);
    assert.equal(created.code, SUCCESS_CODE, created.stderr);
    const seeded = await runtimeCall(f.runtime, [
      "run",
      "--rm",
      "--user",
      "0:0",
      "--volume",
      `${name}:${SLOT_HOME}`,
      "--entrypoint",
      "/bin/sh",
      `${IMAGE_NAME}:${packageVersion()}`,
      "-c",
      `mkdir -p ${SESSION_MOUNT}/execution/execution_live && printf '%s\\n' '${SESSION_LINE}' > ${SESSION_MOUNT}/${SESSION_FILE} && chown -R ${CONTAINER_UID}:${CONTAINER_UID} ${SLOT_HOME}`,
    ]);
    assert.equal(seeded.code, SUCCESS_CODE, seeded.stderr);
    await f.setCount(1);
    f.fixture.worker.startPool();
    await waitUntil(
      f.instances,
      (items) => items.length === ONE_ITEM,
      t.signal,
    );
    const hostFile = join(
      f.stateDirectory,
      "workers",
      instanceName,
      "sessions",
      SESSION_FILE,
    );
    assert.equal(readFileSync(hostFile, "utf8").trim(), SESSION_LINE);
    assert.equal(
      await shell(
        f.runtime,
        name,
        `touch ${SLOT_HOME}/workspace_probe && stat -c %u ${SLOT_HOME}/workspace_probe`,
      ),
      String(CONTAINER_UID),
    );
  },
);

test(
  "the start probe of the tool sandbox passes in a slot container on rootless Podman and fails on each other runtime",
  { skip: SKIP, timeout: LIVE_TIMEOUT_MS },
  async (t) => {
    const { driver, runtime } = await liveDriver(t);
    const facts = await driver.facts();
    assert.ok(facts);
    const rootless = idMapOf(runtime, facts, true) === IdMap.Auto;
    const root = temporary(t);
    const config = join(root, "config");
    const data = join(root, "data");
    const state = join(root, "state");
    const sessions = join(root, "sessions");
    const scratch = join(
      data,
      "worker",
      "execution",
      "execution_probe",
      "probe",
    );
    const home = join(scratch, "home");
    const tmp = join(scratch, "tmp");
    const piDirectory = join(state, "kanthord", "pi");
    for (const directory of [
      config,
      sessions,
      home,
      tmp,
      join(piDirectory, "bin"),
    ])
      mkdirSync(directory, { recursive: true });
    const created = await runtimeCall(
      runtime,
      volumeArguments(PROBE_INSTANCE, driver.owner),
    );
    assert.equal(created.code, SUCCESS_CODE, created.stderr);
    const image = ENVIRONMENT.image;
    const args = runArguments({
      image,
      instanceName: PROBE_INSTANCE,
      owner: driver.owner,
      environment: {},
      cacheVolume: null,
      sessionDirectory: sessions,
      rootless,
      selinux: facts.selinux,
    });
    const started = await runtimeCall(runtime, [
      ...args.slice(0, args.indexOf(image)),
      "--detach",
      "--volume",
      `${root}:${root}${facts.selinux ? ":Z" : ""}`,
      image,
      "--",
      ...PROBE_HOLD,
    ]);
    assert.equal(started.code, SUCCESS_CODE, started.stderr);
    const name = slotName(PROBE_INSTANCE);
    const bwrap = await runtimeCall(runtime, [
      "exec",
      name,
      "test",
      "-x",
      BWRAP_PATH,
    ]);
    assert.equal(
      bwrap.code,
      SUCCESS_CODE,
      `the test image holds no ${BWRAP_PATH}; build it with scripts/container-live.Containerfile`,
    );
    const shim = join(temporary(t), "bwrap");
    writeFileSync(shim, probeShim(runtime, name), {
      mode: SHIM_MODE,
    });
    const probed = await probeSandbox({
      program: { platform: SandboxPlatform.Linux, path: shim },
      places: {
        credentialPlaces: [config],
        addedPlaces: [data, state],
        openPlaces: [home, tmp],
        piDirectory,
      },
      tmpDirectory: tmp,
      env: process.env,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    t.diagnostic(
      `tool sandbox probe on ${runtime}, rootless ${rootless}: ${probed ? "passed" : PROBE_REFUSAL}`,
    );
    assert.equal(probed, rootless);
  },
);
