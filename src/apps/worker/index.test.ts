import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createProvider, type Provider } from "@earendil-works/pi-ai";
import { Diagnostic } from "../../kernel/errors.ts";
import { HttpStatus } from "../../kernel/http.ts";
import { HealthStatus } from "../../kernel/service.ts";
import {
  hostEnvironment,
  overrideEnvironment,
  requirePiTools,
  stopAfter,
  temporary,
} from "../../kernel/test-support.ts";
import { isObject } from "../../kernel/values.ts";
import { packageVersion } from "../../kernel/version.ts";
import { WorkPullKind } from "../../scheduler/contract.ts";
import { piProviderId, Platform } from "../../llm/platforms.ts";
import { LoginSessionMode } from "../../llm/sessions.ts";
import { generateX25519KeyPair } from "../../kernel/hpke.ts";
import { machineConfigurationValue } from "../../worker/contract.ts";
import {
  EndReason,
  RunEnd,
  RunExit,
  runWorker,
  Worker,
  type WorkerOptions,
} from "./index.ts";
import { MACHINE_CONFIG_VARIABLE, writeMachineFile } from "./machine-config.ts";
import { WorkerUnit } from "./unit.ts";
import {
  FAKE_INSTANCE_NAME,
  FAKE_MACHINE,
  FAKE_WORKER,
  fakeInstanceServer,
  FakePath,
  testClaim,
} from "./test-support.ts";

const INSTANCE_READY = "Worker instance ready";
const REGISTRATION_READY = "Worker application ready";
const MSG_KEY = '"msg":';
const MISMATCH_VERSION = "0.0.0-mismatch";
const NOT_FOUND = -1;

interface HostAgainUnit {
  hostAgain: (...args: unknown[]) => Promise<unknown>;
}
const MISMATCH_CODE = "worker.version.mismatch";
const UNAVAILABLE_CODE = "worker.version.unavailable";
const SUPERSEDED_CODE = "worker.instance.superseded";
const SECRET_CHANGED_CODE = "worker.instance.secret_changed";
const ANSWER_INVALID = "gateway.client.answer_invalid";
const CONFIG_ABSENT = "worker.start.instance_config_absent";
const ENDPOINT_INSECURE = "worker.start.endpoint_insecure";
const CONNECTION_A = "host-a";
const CONNECTION_B = "host-b";
const UNREACHABLE_ENDPOINT = "http://127.0.0.1:1";
const PUBLIC_ENDPOINT = "http://kanthord.example:31415";
const PUBLIC_ADDRESS = "203.0.113.7";
const FAST_HEARTBEAT_MS = 50;
const SLOW_INTERVAL_MS = 3600000;
const RENEWAL_MS = 150;
const REARM_RENEWAL_MS = 400;
const REARM_WINDOWS = 4;
const SUPERSEDE_TIMEOUT_MS = 60000;
const POLL_MS = 10;
const TWO_BINDINGS = 2;
const TWO_READS = 2;
const LOGIN_INTERVAL_MS = 4000;
const LOGIN_OBSERVATION_MS = 3000;
const OBSERVED_BEATS = 3;
const EXCHANGE_FAILED = "Worker instance exchange failed";
const WORK_UNAVAILABLE = {
  status: HttpStatus.ServiceUnavailable,
  body: {
    error: {
      code: "gateway.service.unavailable",
      message: "The service is unavailable.",
      details: null,
    },
    request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  },
};
const SINGLE = 1;
const NO_PULLS = 0;
const OTHER_MACHINE = "build-box";
const MACHINE_CONFIG_ABSENT = "worker.machine.config_absent";
const MACHINE_CONFIG_CONFLICT = "worker.machine.config_conflict";
const MACHINE_CONFIG_INVALID = "worker.machine.config_invalid";
const GATE_CLOSED = "Worker machine configuration closed the claim gate";
const HELD_MS = 200;
const EXIT_SUCCESS = 0;
const WORKER_STOP_WATCHDOG_MS = 10000;
const AFTER_WATCHDOG_MS = WORKER_STOP_WATCHDOG_MS + 1;
const PROOF_FAILED = {
  status: HttpStatus.Forbidden,
  body: {
    error: {
      code: "gateway.invocation.execution_proof_failed",
      message: "The execution is not a live claim of this registration.",
      details: null,
    },
    request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  },
};
const UNAUTHORIZED = {
  status: HttpStatus.Unauthorized,
  body: {
    error: {
      code: "gateway.authentication.unauthorized",
      message: "The bearer is not valid.",
      details: null,
    },
    request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  },
};
const NOT_LISTED = {
  status: HttpStatus.Unauthorized,
  body: {
    error: {
      code: "gateway.jwt.instance_not_listed",
      message: "The binding does not list the instance.",
      details: null,
    },
    request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  },
};
const CHILD_SCRIPT = `
  import { runWorker } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
  const error = await runWorker({});
  if (error) { process.stderr.write(error.message); process.exitCode = 1; }
`;

async function until<T>(
  read: () => T | undefined | false,
  signal: AbortSignal,
): Promise<T> {
  for (;;) {
    const value = read();
    if (value) return value;
    await delay(POLL_MS, undefined, { signal });
  }
}

const KANTHORD_DIRECTORY = "kanthord";
const WORKERS_DIRECTORY = "workers";
const TEMPORARY_DIRECTORY = "tmp";
const PERMISSION_BITS = 0o777;
const PRIVATE_MODE = 0o700;

function environmentOf(t: TestContext, value?: string): NodeJS.ProcessEnv {
  requirePiTools();
  const root = temporary(t);
  overrideEnvironment(t, { TMPDIR: hostEnvironment().TMPDIR });
  return {
    HOME: root,
    XDG_CONFIG_HOME: `${root}/config`,
    XDG_DATA_HOME: `${root}/data`,
    XDG_STATE_HOME: `${root}/state`,
    ...(value === undefined ? {} : { KANTHORD_WORKER_CONFIG: value }),
  };
}

async function fixture(t: TestContext, bindings = TWO_BINDINGS) {
  const server = await fakeInstanceServer(t);
  for (let index = 0; index < bindings; index++)
    server.addBinding(`binding-${index}`);
  const env = environmentOf(t, server.value);
  const records: Record<string, unknown>[] = [];
  const options = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    env,
    connectionName: CONNECTION_A,
    heartbeatIntervalMs: SLOW_INTERVAL_MS,
    renewalIntervalMs: SLOW_INTERVAL_MS,
    log: (line) => records.push(JSON.parse(line)),
    ...extra,
  });
  const ready = (count = bindings) =>
    until(
      () =>
        records.filter((record) => record.msg === REGISTRATION_READY).length >=
        count,
      t.signal,
    );
  return { server, env, records, options, ready };
}

test("the unit temporary directory is <unit>/tmp with mode 0700", async (t) => {
  const f = await fixture(t, SINGLE);
  const worker = new Worker(f.options());
  try {
    assert.equal(await worker.start(), null);
    const unit = join(
      f.env.XDG_DATA_HOME!,
      KANTHORD_DIRECTORY,
      WORKERS_DIRECTORY,
      FAKE_INSTANCE_NAME,
    );
    assert.equal(tmpdir(), join(unit, TEMPORARY_DIRECTORY));
    assert.equal(statSync(tmpdir()).mode & PERMISSION_BITS, PRIVATE_MODE);
  } finally {
    await worker.stop();
  }
});

test("a token answer with another server version refuses the start before the connection", async (t) => {
  const f = await fixture(t);
  f.server.state.version = MISMATCH_VERSION;
  const error = await new Worker(f.options()).start();
  assert.ok(error instanceof Diagnostic);
  assert.equal(error.code, MISMATCH_CODE);
  assert.deepEqual(error.fields, [
    ["version", packageVersion()],
    ["server_version", MISMATCH_VERSION],
  ]);
  assert.deepEqual(f.server.requestsTo(FakePath.Connect), []);
  assert.deepEqual(f.records, []);
});

test("an unavailable server and an absent configuration refuse the start with distinct codes", async (t) => {
  const f = await fixture(t);
  const unavailable = await runWorker(
    f.options({ endpoint: UNREACHABLE_ENDPOINT }),
  );
  assert.ok(unavailable instanceof Diagnostic);
  assert.equal(unavailable.code, UNAVAILABLE_CODE);
  const absent = await runWorker(
    f.options({ env: environmentOf(t), instance: FAKE_INSTANCE_NAME }),
  );
  assert.ok(absent instanceof Diagnostic);
  assert.equal(absent.code, CONFIG_ABSENT);
  assert.deepEqual(f.server.state.requests, []);
});

test("a stop during the start ends the run with no error", async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  let held = false;
  f.server.state.intercept = async (request) => {
    if (request.path !== FakePath.Connect || held) return undefined;
    held = true;
    await gate.promise;
    return undefined;
  };
  const worker = new Worker(f.options());
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await until(() => held, t.signal);
  const stopped = worker.stop();
  gate.resolve();
  assert.equal(await stopped, null);
  assert.equal(await running, null);
});

test("an http endpoint outside the private address set refuses the start before any request", async (t) => {
  const f = await fixture(t);
  const error = await new Worker(
    f.options({
      endpoint: PUBLIC_ENDPOINT,
      addressLookup: async () => [{ address: PUBLIC_ADDRESS, family: 4 }],
    }),
  ).start();
  assert.ok(error instanceof Diagnostic);
  assert.equal(error.code, ENDPOINT_INSECURE);
  assert.deepEqual(f.server.state.requests, []);
});

test("a heartbeat with another server_version stops the unit", async (t) => {
  const f = await fixture(t);
  const worker = new Worker(
    f.options({ heartbeatIntervalMs: FAST_HEARTBEAT_MS }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  f.server.state.version = MISMATCH_VERSION;
  const error = await running;
  assert.ok(error instanceof Diagnostic);
  assert.equal(error.code, MISMATCH_CODE);
  assert.equal(f.server.state.deregistered.length, TWO_BINDINGS);
});

test(
  "a client request refused as superseded sends one heartbeat and ends the process",
  { timeout: SUPERSEDE_TIMEOUT_MS },
  async (t) => {
    const f = await fixture(t, SINGLE);
    const gate = Promise.withResolvers<void>();
    let held = false;
    f.server.state.intercept = async (request) => {
      if (request.path !== FakePath.Pull || held) return undefined;
      held = true;
      await gate.promise;
      return undefined;
    };
    const firstWorker = new Worker(f.options());
    stopAfter(t, () => firstWorker.stop());
    const first = firstWorker.run();
    await f.ready();
    await until(() => held, t.signal);
    const heartbeats = await until(
      () => f.server.requestsTo(FakePath.InstanceHeartbeat).length,
      t.signal,
    );
    const second = new Worker(f.options({ connectionName: CONNECTION_B }));
    stopAfter(t, () => second.stop());
    assert.equal(await second.start(), null);
    gate.resolve();
    const error = await first;
    assert.ok(error instanceof Diagnostic);
    assert.equal(error.code, SUPERSEDED_CODE);
    assert.equal(
      f.server.requestsTo(FakePath.InstanceHeartbeat).length,
      heartbeats + SINGLE,
    );
    assert.equal(await second.stop(), null);
  },
);

test("an execution passes one token renewal and the next request carries the renewed client token", async (t) => {
  const f = await fixture(t, SINGLE);
  const handover = Promise.withResolvers<void>();
  let pulls = 0;
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.Pull && ++pulls === SINGLE) {
      const claim = testClaim();
      return {
        status: HttpStatus.OK,
        body: { kind: WorkPullKind.Claimed, execution: claim },
      };
    }
    if (request.path === FakePath.Pull)
      return { status: HttpStatus.OK, body: { kind: WorkPullKind.NoWork } };
    if (request.path === FakePath.Handover) {
      await handover.promise;
      return PROOF_FAILED;
    }
    return undefined;
  };
  const worker = new Worker(f.options({ renewalIntervalMs: RENEWAL_MS }));
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  const held = await until(
    () => f.server.requestsTo(FakePath.Handover)[0],
    t.signal,
  );
  await until(
    () =>
      f.server.state.requests
        .slice(f.server.state.requests.indexOf(held))
        .some((request) => request.path === FakePath.Connect),
    t.signal,
  );
  assert.equal(f.server.requestsTo(FakePath.Token).length > SINGLE, true);
  handover.resolve();
  const next = await until(
    () =>
      f.server
        .requestsTo(FakePath.Pull)
        .find((request) => request.bearer !== held.bearer),
    t.signal,
  );
  assert.ok(f.server.state.clientTokens.has(next.bearer!));
  assert.deepEqual(await worker.healthcheck(), {
    client: HealthStatus.Healthy,
  });
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
});

test("each connect answer re-arms the renewal timer", async (t) => {
  const f = await fixture(t, SINGLE);
  const worker = new Worker(
    f.options({
      heartbeatIntervalMs: FAST_HEARTBEAT_MS,
      renewalIntervalMs: REARM_RENEWAL_MS,
    }),
  );
  const running = worker.run();
  try {
    await f.ready();
    const tokens = f.server.requestsTo(FakePath.Token).length;
    const deadline = Date.now() + REARM_RENEWAL_MS * REARM_WINDOWS;
    while (Date.now() < deadline) {
      const connects = f.server.requestsTo(FakePath.Connect).length;
      f.server.state.bindingVersion++;
      while (f.server.requestsTo(FakePath.Connect).length === connects)
        await delay(POLL_MS, undefined, { signal: t.signal });
      await delay(REARM_RENEWAL_MS / REARM_WINDOWS);
    }
    assert.equal(f.server.requestsTo(FakePath.Token).length, tokens);
    while (f.server.requestsTo(FakePath.Token).length === tokens)
      await delay(POLL_MS, undefined, { signal: t.signal });
  } finally {
    assert.equal(await worker.stop(), null);
    assert.equal(await running, null);
  }
});

test("an auth-version increment with a changed client secret ends the process, and the restart resumes the running execution", async (t) => {
  const f = await fixture(t, SINGLE);
  const worker = new Worker(
    f.options({ heartbeatIntervalMs: FAST_HEARTBEAT_MS }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  const runtime = [...f.server.state.runtimes.values()][0]!;
  f.server.state.workerTokens.clear();
  f.server.state.clientTokens.clear();
  f.server.state.bindings[0]!.client_secret = Buffer.alloc(32, 7).toString(
    "base64",
  );
  const error = await running;
  assert.ok(error instanceof Diagnostic);
  assert.equal(error.code, SECRET_CHANGED_CODE);
  assert.deepEqual(f.server.state.deregistered, []);
  const claim = {
    ...testClaim(),
    claimant: {
      ...testClaim().claimant,
      runtime_identity: runtime,
      resource_identity: f.server.state.bindings[0]!.resource_identity,
    },
  };
  f.server.state.intercept = (request) => {
    if (request.path === FakePath.Pull)
      return {
        status: HttpStatus.OK,
        body: { kind: WorkPullKind.Claimed, execution: claim },
      };
    if (request.path === FakePath.Handover) return PROOF_FAILED;
    return undefined;
  };
  const restarted = new Worker(f.options());
  stopAfter(t, () => restarted.stop());
  const again = restarted.run();
  const resumed = await until(
    () => f.server.requestsTo(FakePath.Handover)[0],
    t.signal,
  );
  assert.deepEqual(resumed.body, { execution_id: claim.execution_id });
  const registrations = f.records.filter(
    (record) => record.msg === REGISTRATION_READY,
  );
  assert.equal(registrations.at(-1)!.runtime_identity, runtime);
  f.server.state.intercept = undefined;
  await restarted.stop();
  await again;
});

test("a client request refused after an auth-version increment ends the process as secret_changed", async (t) => {
  const f = await fixture(t, SINGLE);
  const gate = Promise.withResolvers<void>();
  let held = false;
  f.server.state.intercept = async (request) => {
    if (request.path !== FakePath.Pull) return undefined;
    if (held) return UNAUTHORIZED;
    held = true;
    await gate.promise;
    return UNAUTHORIZED;
  };
  const worker = new Worker(f.options());
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  await until(() => held, t.signal);
  f.server.state.workerTokens.clear();
  f.server.state.clientTokens.clear();
  f.server.state.bindings[0]!.client_secret = Buffer.alloc(32, 7).toString(
    "base64",
  );
  gate.resolve();
  const error = await running;
  assert.ok(error instanceof Diagnostic);
  assert.equal(error.code, SECRET_CHANGED_CODE);
  assert.deepEqual(f.server.state.deregistered, []);
});

test("a removed binding ends only its own entry while another binding completes its execution", async (t) => {
  const f = await fixture(t);
  const [removed, kept] = f.server.state.bindings as [
    (typeof f.server.state.bindings)[number],
    (typeof f.server.state.bindings)[number],
  ];
  const removedPull = (request: { bearer: string | null }) =>
    request.bearer?.startsWith(`client-${removed.client_id}-`) === true;
  const handover = Promise.withResolvers<void>();
  let claimed = false;
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.Handover) {
      await handover.promise;
      return PROOF_FAILED;
    }
    if (request.path !== FakePath.Pull) return undefined;
    if (removedPull(request))
      return f.server.state.bindings.includes(removed) ? undefined : NOT_LISTED;
    if (claimed) return undefined;
    claimed = true;
    return {
      status: HttpStatus.OK,
      body: { kind: WorkPullKind.Claimed, execution: testClaim() },
    };
  };
  const worker = new Worker(f.options());
  stopAfter(t, () => worker.stop());
  let settled = false;
  const running = worker.run().finally(() => {
    settled = true;
  });
  await f.ready();
  const held = await until(
    () => f.server.requestsTo(FakePath.Handover)[0],
    t.signal,
  );
  const removedRuntime = f.server.state.runtimes.get(removed.client_id);
  f.server.state.bindings = [kept];
  f.server.state.bindingVersion++;
  handover.resolve();
  await until(
    () =>
      f.server.state.requests
        .slice(f.server.state.requests.indexOf(held))
        .some((request) => request.path === FakePath.Connect),
    t.signal,
  );
  await until(
    () =>
      f.server
        .requestsTo(FakePath.Pull)
        .filter((request) => !removedPull(request)).length > SINGLE,
    t.signal,
  );
  assert.equal(settled, false);
  assert.deepEqual(f.server.state.deregistered, []);
  assert.deepEqual(await worker.healthcheck(), {
    client: HealthStatus.Healthy,
  });
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
  assert.equal(f.server.state.deregistered.length, SINGLE);
  assert.ok(
    !(f.server.state.deregistered as string[]).includes(removedRuntime!),
  );
});

test("a binding version change adds a new binding and drains a dropped binding", async (t) => {
  const f = await fixture(t, SINGLE);
  const worker = new Worker(
    f.options({ heartbeatIntervalMs: FAST_HEARTBEAT_MS }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  const dropped = f.server.state.bindings[0]!;
  f.server.addBinding("added");
  dropped.state = "draining";
  f.server.state.bindingVersion++;
  await f.ready(TWO_BINDINGS);
  await until(() => f.server.state.deregistered.length === SINGLE, t.signal);
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
  assert.equal(f.server.state.deregistered.length, TWO_BINDINGS);
});

function heldLoginProvider(): Provider {
  const unexpected = () => {
    throw new Error("unexpected call");
  };
  return createProvider({
    id: piProviderId(Platform.AnthropicSubscription),
    models: [],
    api: { stream: unexpected, streamSimple: unexpected },
    auth: {
      oauth: {
        name: "Held OAuth",
        login: () => new Promise(() => {}),
        refresh: unexpected,
        toAuth: unexpected,
      },
    },
  });
}

test("the first heartbeat reads the work, a new work_version reads it once, and the same version reads none", async (t) => {
  const f = await fixture(t, SINGLE);
  const worker = new Worker(
    f.options({ heartbeatIntervalMs: FAST_HEARTBEAT_MS }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  const reads = () => f.server.requestsTo(FakePath.InstanceWork).length;
  const beats = () => f.server.requestsTo(FakePath.InstanceHeartbeat).length;
  await until(() => reads() === SINGLE, t.signal);
  const after = beats();
  await until(() => beats() >= after + OBSERVED_BEATS, t.signal);
  assert.equal(reads(), SINGLE);
  f.server.state.workVersion++;
  await until(() => reads() === TWO_READS, t.signal);
  const changed = beats();
  await until(() => beats() >= changed + OBSERVED_BEATS, t.signal);
  assert.equal(reads(), TWO_READS);
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
});

test("a failed work read keeps the work version, so the next heartbeat reads the work again", async (t) => {
  const f = await fixture(t, SINGLE);
  let refused = false;
  f.server.state.intercept = (request) => {
    if (request.path !== FakePath.InstanceWork || refused) return undefined;
    refused = true;
    return WORK_UNAVAILABLE;
  };
  const worker = new Worker(
    f.options({ heartbeatIntervalMs: FAST_HEARTBEAT_MS }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  const reads = () => f.server.requestsTo(FakePath.InstanceWork).length;
  await until(() => reads() === TWO_READS, t.signal);
  assert.ok(f.records.some((record) => record.msg === EXCHANGE_FAILED));
  const beats = () => f.server.requestsTo(FakePath.InstanceHeartbeat).length;
  const after = beats();
  await until(() => beats() >= after + OBSERVED_BEATS, t.signal);
  assert.equal(reads(), TWO_READS);
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
});

test("the heartbeat interval stays the same while a login runs", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.loginSessions = [
    {
      session_id: "login_session_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      name: "claude",
      platform: Platform.AnthropicSubscription,
      mode: LoginSessionMode.CopyCode,
      code: null,
      holder: "relay-a",
    },
  ];
  const worker = new Worker(
    f.options({
      heartbeatIntervalMs: LOGIN_INTERVAL_MS,
      oauthProviders: () => [heldLoginProvider()],
    }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  await until(
    () => f.server.requestsTo(FakePath.InstanceWork).length === SINGLE,
    t.signal,
  );
  await delay(LOGIN_OBSERVATION_MS, undefined, { signal: t.signal });
  assert.equal(f.server.requestsTo(FakePath.InstanceHeartbeat).length, SINGLE);
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
});

test("an invalid pull answer exits with its diagnostic and keeps the registration", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.intercept = (request) =>
    request.path === FakePath.Pull
      ? {
          status: HttpStatus.OK,
          body: {
            kind: WorkPullKind.Claimed,
            execution: { ...testClaim(), future_field: "x" },
          },
        }
      : undefined;
  const result = await runWorker(f.options());
  assert.ok(result instanceof Diagnostic);
  assert.equal(result.code, ANSWER_INVALID);
  assert.equal(f.server.requestsTo(FakePath.Pull).length, SINGLE);
  assert.deepEqual(f.server.state.deregistered, []);
});

test("the stop watchdog starts only after an unresolved startup settles", async (t) => {
  const exits: unknown[] = [];
  const stalled = new Worker();
  t.mock.method(stalled, "quiesce", () => new Promise<null>(() => {}));
  t.mock.method(process, "exit", (code?: number | string | null) => {
    exits.push(code);
    return undefined as never;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    void stalled.stop();
    t.mock.timers.tick(WORKER_STOP_WATCHDOG_MS);
    assert.deepEqual(exits, []);
    const finished = new Worker();
    assert.equal(await finished.stop(), null);
    t.mock.timers.tick(AFTER_WATCHDOG_MS);
    assert.deepEqual(exits, []);
  } finally {
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("the default worker log writes JSON lines on stderr without the instance configuration", async (t) => {
  const f = await fixture(t, SINGLE);
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", CHILD_SCRIPT],
    {
      env: { ...hostEnvironment(), ...f.env },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const started = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<number | null>();
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    if (stderr.includes(`${REGISTRATION_READY}"`)) started.resolve();
  });
  child.on("exit", (code) => {
    started.reject(new Error(`Worker exited before startup: ${stderr}`));
    exited.resolve(code);
  });
  try {
    await started.promise;
    child.kill("SIGTERM");
    assert.equal(await exited.promise, EXIT_SUCCESS);
    const records: unknown[] = stderr
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(
      records.some(
        (record) =>
          isObject(record) &&
          (record as { msg?: unknown }).msg === INSTANCE_READY,
      ),
    );
    assert.deepEqual(
      stderr
        .split("\n")
        .filter(Boolean)
        .filter((line) => line.indexOf(MSG_KEY) !== line.lastIndexOf(MSG_KEY)),
      [],
    );
    assert.ok(!stderr.includes(f.server.configuration.private_key));
    assert.ok(!stderr.includes(f.server.value));
  } finally {
    child.kill("SIGKILL");
  }
});

async function machineConfiguration(name: string) {
  const pair = await generateX25519KeyPair();
  return { name, private_key: pair.private_key.toString("base64url") };
}

async function machineFixture(
  t: TestContext,
  prepare: (env: NodeJS.ProcessEnv) => Promise<void> = async () => {},
) {
  const f = await fixture(t, SINGLE);
  await prepare(f.env);
  f.server.state.machine = FAKE_MACHINE;
  const worker = new Worker(
    f.options({ heartbeatIntervalMs: FAST_HEARTBEAT_MS }),
  );
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  const beats = () => f.server.requestsTo(FakePath.InstanceHeartbeat).length;
  const pulls = () => f.server.requestsTo(FakePath.Pull).length;
  const closes = (code: string) =>
    f.records.filter(
      (record) =>
        record.msg === GATE_CLOSED &&
        record.code === code &&
        record.machine === FAKE_MACHINE,
    ).length;
  const stop = async () => {
    assert.equal(await worker.stop(), null);
    assert.equal(await running, null);
  };
  return { ...f, beats, pulls, closes, stop };
}

test("no claim goes to the server before the first heartbeat answer", async (t) => {
  const f = await fixture(t, SINGLE);
  const release = Promise.withResolvers<void>();
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.InstanceHeartbeat) await release.promise;
    return undefined;
  };
  const worker = new Worker(f.options());
  stopAfter(t, () => worker.stop());
  const running = worker.run();
  await f.ready();
  const pulls = () => f.server.requestsTo(FakePath.Pull).length;
  await until(
    () => f.server.requestsTo(FakePath.InstanceHeartbeat).length === SINGLE,
    t.signal,
  );
  await delay(HELD_MS, undefined, { signal: t.signal });
  assert.equal(pulls(), NO_PULLS);
  release.resolve();
  await until(() => pulls() > NO_PULLS, t.signal);
  assert.equal(await worker.stop(), null);
  assert.equal(await running, null);
});

test("an absent machine configuration sends no claim and logs once, and the instance claims after the configuration appears", async (t) => {
  const f = await machineFixture(t);
  await until(() => f.beats() >= TWO_READS, t.signal);
  const first = f.beats();
  await until(() => f.beats() >= first + TWO_READS, t.signal);
  assert.equal(f.pulls(), NO_PULLS);
  assert.equal(f.closes(MACHINE_CONFIG_ABSENT), SINGLE);
  writeMachineFile(f.env, await machineConfiguration(FAKE_MACHINE), false);
  await until(() => f.pulls() > NO_PULLS, t.signal);
  assert.equal(f.closes(MACHINE_CONFIG_ABSENT), SINGLE);
  await f.stop();
});

test("a machine configuration in conflict sends no claim and logs its code once", async (t) => {
  const f = await machineFixture(t, async (env) => {
    const configuration = await machineConfiguration(FAKE_MACHINE);
    writeMachineFile(env, configuration, false);
    env[MACHINE_CONFIG_VARIABLE] = machineConfigurationValue(configuration);
  });
  await until(() => f.closes(MACHINE_CONFIG_CONFLICT) > NO_PULLS, t.signal);
  const first = f.beats();
  await until(() => f.beats() >= first + TWO_READS, t.signal);
  assert.equal(f.pulls(), NO_PULLS);
  assert.equal(f.closes(MACHINE_CONFIG_CONFLICT), SINGLE);
  await f.stop();
});

test("an invalid machine configuration sends no claim and logs its code once", async (t) => {
  const f = await machineFixture(t, async (env) => {
    env[MACHINE_CONFIG_VARIABLE] = machineConfigurationValue(
      await machineConfiguration(OTHER_MACHINE),
    );
  });
  await until(() => f.closes(MACHINE_CONFIG_INVALID) > NO_PULLS, t.signal);
  const first = f.beats();
  await until(() => f.beats() >= first + TWO_READS, t.signal);
  assert.equal(f.pulls(), NO_PULLS);
  assert.equal(f.closes(MACHINE_CONFIG_INVALID), SINGLE);
  await f.stop();
});

const BINDING_COUNT_CODE = "cli.run.worker.binding_count";
const RELEASE_PATH = "/api/scheduler/execution/";
const REVOKED_CREDENTIAL = "credential.revision.revoked";
const PROOF_FAILED_CODE = "gateway.invocation.execution_proof_failed";
const REFUSED_PULL_CODE = "scheduler.registration.ended";
const DEREGISTRATION_FAILED_CODE = "worker.registration.failed";
const RELEASE_FAILED_CODE = "scheduler.release.failed";
const EXECUTION_LIVE_CODE = "worker.stop.execution_live";
const GATE_WAIT_MS = 300;
const DRAIN_WAIT_MS = 60000;
const NO_BINDINGS = 0;
const NO_DURATION_MS = 0;
const FORCED_EXIT_BOUND_MS = 1000;
const NO_WORK_ANSWER = {
  status: HttpStatus.OK,
  body: { kind: WorkPullKind.NoWork },
};
const CLAIM_ANSWER = {
  status: HttpStatus.OK,
  body: { kind: WorkPullKind.Claimed, execution: testClaim() },
};

function refusal(status: number, code: string) {
  return {
    status,
    body: {
      error: { code, message: "test refusal", details: null },
      request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
    },
  };
}

function releaseAnswer() {
  return {
    status: HttpStatus.OK,
    body: { execution_id: testClaim().execution_id, ended_at: Date.now() },
  };
}

function oneClaim(
  f: Awaited<ReturnType<typeof fixture>>,
  waitMs = 0,
  extra: Partial<WorkerOptions> = {},
) {
  return new Worker(f.options({ oneClaim: { waitMs }, ...extra }));
}

function endOf(result: Awaited<ReturnType<Worker["runOnce"]>>) {
  assert.ok(result);
  const { failure, duration_ms, ...rest } = result;
  assert.ok(duration_ms >= NO_DURATION_MS);
  return {
    ...rest,
    failure: failure instanceof Diagnostic ? failure.code : failure,
  };
}

test("run worker refuses a serving binding count other than 1 before the registration and the pull", async (t) => {
  for (const count of [NO_BINDINGS, TWO_BINDINGS]) {
    const f = await fixture(t, count);
    await assert.rejects(
      oneClaim(f).runOnce(),
      (error: unknown) =>
        error instanceof Diagnostic &&
        error.code === BINDING_COUNT_CODE &&
        error.details === count,
    );
    assert.equal(f.server.requestsTo(FakePath.Connect).length, SINGLE);
    assert.deepEqual(f.server.requestsTo(FakePath.Register), []);
    assert.deepEqual(f.server.requestsTo(FakePath.Pull), []);
  }
});

test("run worker counts no draining entry, waits for the first heartbeat answer, sends one pull and ends no_work with exit 6", async (t) => {
  const f = await fixture(t, TWO_BINDINGS);
  const [serving, draining] = f.server.state.bindings;
  draining!.state = "draining";
  const answer = Promise.withResolvers<void>();
  let held = false;
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.InstanceHeartbeat && !held) {
      held = true;
      await answer.promise;
      return undefined;
    }
    return request.path === FakePath.Pull ? NO_WORK_ANSWER : undefined;
  };
  const running = oneClaim(f).runOnce();
  await until(() => held, t.signal);
  await delay(HELD_MS);
  assert.deepEqual(f.server.requestsTo(FakePath.Pull), []);
  answer.resolve();
  assert.deepEqual(endOf(await running), {
    end: RunEnd.NoWork,
    instance: FAKE_INSTANCE_NAME,
    worker: FAKE_WORKER,
    execution_id: null,
    reason: null,
    code: null,
    deregistered: true,
    failure: null,
    exit: RunExit.Idle,
  });
  const registers = f.server.requestsTo(FakePath.Register);
  assert.equal(registers.length, SINGLE);
  assert.ok(registers[0]!.bearer!.startsWith(`client-${serving!.client_id}-`));
  assert.equal(f.server.requestsTo(FakePath.Pull).length, SINGLE);
  assert.equal(f.server.state.deregistered.length, SINGLE);
});

test("run worker with a closed claim gate sends no pull and ends gate_closed with exit 7", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.machine = FAKE_MACHINE;
  const result = endOf(await oneClaim(f, GATE_WAIT_MS).runOnce());
  assert.equal(result.end, RunEnd.GateClosed);
  assert.equal(result.exit, RunExit.GateClosed);
  assert.equal(result.deregistered, true);
  assert.deepEqual(f.server.requestsTo(FakePath.Pull), []);
});

test("run worker ends binding_drained with exit 6 when its binding drains before a claim", async (t) => {
  const f = await fixture(t, SINGLE);
  let pulls = 0;
  f.server.state.intercept = async (request) => {
    if (request.path !== FakePath.Pull) return undefined;
    if (++pulls === SINGLE) {
      const connects = f.server.requestsTo(FakePath.Connect).length;
      f.server.state.bindings[0]!.state = "draining";
      f.server.state.bindingVersion++;
      await until(
        () => f.server.requestsTo(FakePath.Connect).length > connects,
        t.signal,
      );
    }
    return NO_WORK_ANSWER;
  };
  const result = endOf(
    await oneClaim(f, DRAIN_WAIT_MS, {
      heartbeatIntervalMs: FAST_HEARTBEAT_MS,
    }).runOnce(),
  );
  assert.equal(result.end, RunEnd.BindingDrained);
  assert.equal(result.exit, RunExit.Idle);
  assert.equal(result.deregistered, true);
});

test("run worker keeps its registration and ends superseded with exit 3 when a later process takes the connection", async (t) => {
  const f = await fixture(t, SINGLE);
  const running = oneClaim(f, 0, {
    heartbeatIntervalMs: FAST_HEARTBEAT_MS,
  }).runOnce();
  await until(() => f.server.requestsTo(FakePath.Pull).length, t.signal);
  f.server.state.current = { id: "connection_other", name: CONNECTION_B };
  const result = endOf(await running);
  assert.equal(result.end, RunEnd.Superseded);
  assert.equal(result.exit, RunExit.Superseded);
  assert.equal(result.deregistered, false);
  assert.deepEqual(f.server.requestsTo(FakePath.Deregister), []);
});

test("run worker deregisters and ends version_mismatch with exit 5 when the server version changes", async (t) => {
  const f = await fixture(t, SINGLE);
  const running = oneClaim(f, 0, {
    heartbeatIntervalMs: FAST_HEARTBEAT_MS,
  }).runOnce();
  await until(() => f.server.requestsTo(FakePath.Pull).length, t.signal);
  f.server.state.version = MISMATCH_VERSION;
  const result = endOf(await running);
  assert.equal(result.end, RunEnd.VersionMismatch);
  assert.equal(result.exit, RunExit.Failed);
  assert.equal(result.deregistered, true);
  assert.equal(f.server.state.deregistered.length, SINGLE);
});

test("run worker releases a live execution before it deregisters when the server version changes", async (t) => {
  const f = await fixture(t, SINGLE);
  const handover = Promise.withResolvers<void>();
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.Pull) return CLAIM_ANSWER;
    if (request.path === FakePath.Handover) {
      await handover.promise;
      return refusal(HttpStatus.Conflict, REVOKED_CREDENTIAL);
    }
    if (request.path.startsWith(RELEASE_PATH)) return releaseAnswer();
    return undefined;
  };
  const running = oneClaim(f, 0, {
    heartbeatIntervalMs: FAST_HEARTBEAT_MS,
  }).runOnce();
  try {
    await until(() => f.server.requestsTo(FakePath.Handover).length, t.signal);
    const beats = f.server.requestsTo(FakePath.InstanceHeartbeat).length;
    f.server.state.version = MISMATCH_VERSION;
    await until(
      () => f.server.requestsTo(FakePath.InstanceHeartbeat).length > beats,
      t.signal,
    );
  } finally {
    handover.resolve();
  }
  const result = endOf(await running);
  const paths = f.server.state.requests.map((request) => request.path);
  const released = paths.findIndex((path) => path.startsWith(RELEASE_PATH));
  const deregistered = paths.findIndex((path) =>
    path.startsWith(FakePath.Deregister),
  );
  assert.equal(result.end, RunEnd.VersionMismatch);
  assert.notEqual(released, NOT_FOUND);
  assert.ok(deregistered > released);
});

test("run worker releases a kept claim before it deregisters when the server version changes during the setup retry", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.intercept = (request) => {
    if (request.path === FakePath.Pull) return CLAIM_ANSWER;
    if (request.path === FakePath.Handover) return WORK_UNAVAILABLE;
    if (request.path.startsWith(RELEASE_PATH)) return releaseAnswer();
    return undefined;
  };
  const unit = WorkerUnit.prototype as unknown as HostAgainUnit;
  const hostAgain = unit.hostAgain;
  t.mock.method(
    unit,
    "hostAgain",
    async function (this: unknown, ...args: unknown[]) {
      await delay(HELD_MS);
      return hostAgain.apply(this, args);
    },
  );
  const running = oneClaim(f, 0, {
    heartbeatIntervalMs: FAST_HEARTBEAT_MS,
  }).runOnce();
  await until(() => f.server.requestsTo(FakePath.Handover).length, t.signal);
  f.server.state.version = MISMATCH_VERSION;
  const result = endOf(await running);
  const paths = f.server.state.requests.map((request) => request.path);
  const released = paths.findIndex((path) => path.startsWith(RELEASE_PATH));
  const deregistered = paths.findIndex((path) =>
    path.startsWith(FakePath.Deregister),
  );
  assert.equal(result.end, RunEnd.VersionMismatch);
  assert.notEqual(released, NOT_FOUND);
  assert.ok(deregistered > released);
});

function assertExecutionLiveEnd(
  f: Awaited<ReturnType<typeof fixture>>,
  result: ReturnType<typeof endOf>,
) {
  assert.deepEqual(result, {
    end: RunEnd.Failed,
    instance: FAKE_INSTANCE_NAME,
    worker: FAKE_WORKER,
    execution_id: testClaim().execution_id,
    reason: null,
    code: EXECUTION_LIVE_CODE,
    deregistered: false,
    failure: EXECUTION_LIVE_CODE,
    exit: RunExit.Failed,
  });
  assert.ok(
    f.server.state.requests.some((request) =>
      request.path.startsWith(RELEASE_PATH),
    ),
  );
  assert.deepEqual(f.server.requestsTo(FakePath.Deregister), []);
}

test("run worker keeps its registration and ends failed with worker.stop.execution_live and exit 5 when the release of a live execution fails at version_mismatch", async (t) => {
  const f = await fixture(t, SINGLE);
  const handover = Promise.withResolvers<void>();
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.Pull) return CLAIM_ANSWER;
    if (request.path === FakePath.Handover) {
      await handover.promise;
      return refusal(HttpStatus.Conflict, REVOKED_CREDENTIAL);
    }
    if (request.path.startsWith(RELEASE_PATH))
      return refusal(HttpStatus.InternalServerError, RELEASE_FAILED_CODE);
    return undefined;
  };
  const running = oneClaim(f, 0, {
    heartbeatIntervalMs: FAST_HEARTBEAT_MS,
  }).runOnce();
  try {
    await until(() => f.server.requestsTo(FakePath.Handover).length, t.signal);
    const beats = f.server.requestsTo(FakePath.InstanceHeartbeat).length;
    f.server.state.version = MISMATCH_VERSION;
    await until(
      () => f.server.requestsTo(FakePath.InstanceHeartbeat).length > beats,
      t.signal,
    );
  } finally {
    handover.resolve();
  }
  assertExecutionLiveEnd(f, endOf(await running));
});

test("run worker keeps its registration and ends failed with worker.stop.execution_live and exit 5 when the release of a kept claim fails at version_mismatch", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.intercept = (request) => {
    if (request.path === FakePath.Pull) return CLAIM_ANSWER;
    if (request.path === FakePath.Handover) return WORK_UNAVAILABLE;
    if (request.path.startsWith(RELEASE_PATH))
      return refusal(HttpStatus.InternalServerError, RELEASE_FAILED_CODE);
    return undefined;
  };
  const unit = WorkerUnit.prototype as unknown as HostAgainUnit;
  const hostAgain = unit.hostAgain;
  t.mock.method(
    unit,
    "hostAgain",
    async function (this: unknown, ...args: unknown[]) {
      await delay(HELD_MS);
      return hostAgain.apply(this, args);
    },
  );
  const running = oneClaim(f, 0, {
    heartbeatIntervalMs: FAST_HEARTBEAT_MS,
  }).runOnce();
  await until(() => f.server.requestsTo(FakePath.Handover).length, t.signal);
  f.server.state.version = MISMATCH_VERSION;
  assertExecutionLiveEnd(f, endOf(await running));
});

test("run worker keeps its registration and ends failed with exit 5 and the code of a refused pull", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.intercept = (request) =>
    request.path === FakePath.Pull
      ? refusal(HttpStatus.Conflict, REFUSED_PULL_CODE)
      : undefined;
  const result = endOf(await oneClaim(f).runOnce());
  assert.equal(result.end, RunEnd.Failed);
  assert.equal(result.code, REFUSED_PULL_CODE);
  assert.equal(result.exit, RunExit.Failed);
  assert.equal(result.deregistered, false);
  assert.deepEqual(f.server.requestsTo(FakePath.Deregister), []);
});

test("a failed deregistration keeps the end, sets deregistered to false and exits 5 with the code of the failure", async (t) => {
  const f = await fixture(t, SINGLE);
  f.server.state.intercept = (request) => {
    if (request.path === FakePath.Pull) return NO_WORK_ANSWER;
    if (request.path.startsWith(FakePath.Deregister))
      return refusal(
        HttpStatus.InternalServerError,
        DEREGISTRATION_FAILED_CODE,
      );
    return undefined;
  };
  const result = endOf(await oneClaim(f).runOnce());
  assert.equal(result.end, RunEnd.NoWork);
  assert.equal(result.deregistered, false);
  assert.equal(result.failure, DEREGISTRATION_FAILED_CODE);
  assert.equal(result.exit, RunExit.Failed);
});

test("run worker ends released with exit 0 after a refused handover releases a stop, and revoked with exit 0 after a handover that ends the execution", async (t) => {
  const cases = [
    {
      handover: refusal(HttpStatus.Conflict, REVOKED_CREDENTIAL),
      end: RunEnd.Released,
      reason: EndReason.OperationFailed,
      code: REVOKED_CREDENTIAL,
    },
    {
      handover: PROOF_FAILED,
      end: RunEnd.Revoked,
      reason: EndReason.Revoked,
      code: PROOF_FAILED_CODE,
    },
  ];
  for (const item of cases) {
    const f = await fixture(t, SINGLE);
    f.server.state.intercept = (request) => {
      if (request.path === FakePath.Pull) return CLAIM_ANSWER;
      if (request.path === FakePath.Handover) return item.handover;
      if (request.path.startsWith(RELEASE_PATH)) return releaseAnswer();
      return undefined;
    };
    assert.deepEqual(endOf(await oneClaim(f).runOnce()), {
      end: item.end,
      instance: FAKE_INSTANCE_NAME,
      worker: FAKE_WORKER,
      execution_id: testClaim().execution_id,
      reason: item.reason,
      code: item.code,
      deregistered: true,
      failure: null,
      exit: RunExit.Done,
    });
    assert.equal(f.server.state.deregistered.length, SINGLE);
  }
});

test("a signal after the registration aborts the pull, deregisters and ends stopped with exit 2", async (t) => {
  const f = await fixture(t, SINGLE);
  const running = oneClaim(f).runOnce();
  await until(() => f.server.requestsTo(FakePath.Pull).length, t.signal);
  process.emit("SIGTERM");
  const result = endOf(await running);
  assert.equal(result.end, RunEnd.Stopped);
  assert.equal(result.execution_id, null);
  assert.equal(result.exit, RunExit.Stopped);
  assert.equal(result.deregistered, true);
  assert.equal(f.server.state.deregistered.length, SINGLE);
});

test("a signal before the registration writes no result and registers nothing", async (t) => {
  const f = await fixture(t, SINGLE);
  const gate = Promise.withResolvers<void>();
  let held = false;
  f.server.state.intercept = async (request) => {
    if (request.path !== FakePath.Connect || held) return undefined;
    held = true;
    await gate.promise;
    return undefined;
  };
  const running = oneClaim(f).runOnce();
  await until(() => held, t.signal);
  process.emit("SIGTERM");
  gate.resolve();
  assert.equal(await running, null);
  assert.deepEqual(f.server.requestsTo(FakePath.Register), []);
});

test("a second signal during the wait for the release abandons the live execution, keeps the registration and then exits 2", async (t) => {
  const f = await fixture(t, SINGLE);
  const handover = Promise.withResolvers<void>();
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.Pull) return CLAIM_ANSWER;
    if (request.path === FakePath.Handover) {
      await handover.promise;
      return PROOF_FAILED;
    }
    return undefined;
  };
  const exits: unknown[] = [];
  t.mock.method(process, "exit", (code?: number | string | null) => {
    exits.push(code);
    return undefined as never;
  });
  const running = oneClaim(f).runOnce();
  try {
    await until(() => f.server.requestsTo(FakePath.Handover).length, t.signal);
    process.emit("SIGTERM");
    assert.deepEqual(exits, []);
    process.emit("SIGTERM");
    assert.deepEqual(exits, []);
    await until(() => exits.length, t.signal);
    assert.equal(exits[0], RunExit.Stopped);
  } finally {
    handover.resolve();
    await running;
    t.mock.restoreAll();
  }
  assert.deepEqual(f.server.requestsTo(FakePath.Deregister), []);
});

test("a second signal exits 2 after 1 second when the abandon does not settle", async (t) => {
  const f = await fixture(t, SINGLE);
  const handover = Promise.withResolvers<void>();
  f.server.state.intercept = async (request) => {
    if (request.path === FakePath.Pull) return CLAIM_ANSWER;
    if (request.path === FakePath.Handover) {
      await handover.promise;
      return PROOF_FAILED;
    }
    return undefined;
  };
  const exits: unknown[] = [];
  t.mock.method(process, "exit", (code?: number | string | null) => {
    exits.push(code);
    return undefined as never;
  });
  t.mock.method(WorkerUnit.prototype, "abandon", () => new Promise(() => {}));
  const running = oneClaim(f).runOnce();
  try {
    await until(() => f.server.requestsTo(FakePath.Handover).length, t.signal);
    process.emit("SIGTERM");
    process.emit("SIGTERM");
    const signalled = performance.now();
    await until(() => exits.length, t.signal);
    assert.ok(performance.now() - signalled >= FORCED_EXIT_BOUND_MS - POLL_MS);
    assert.deepEqual(exits, [RunExit.Stopped]);
  } finally {
    t.mock.restoreAll();
    handover.resolve();
    await running;
  }
});
