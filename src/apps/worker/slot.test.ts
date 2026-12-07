import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import {
  hostEnvironment,
  stopAfter,
  temporary,
} from "../../kernel/test-support.ts";
import {
  encodeFrame,
  FrameKind,
  instanceFrameSchema,
  type ServerFrame,
} from "./frames.ts";
import { BindingEntryState, StopOrderReason } from "../../worker/contract.ts";
import { SlotControl } from "./thread-data.ts";

const SHELL = "/bin/sh";
const NO_OUTPUT = "";
const FRAME_DESCRIPTOR_REDIRECT = 'exec 3>&1 1>&2; exec "$0" "$@"';
const SLOT_URL = new URL("./slot.ts", import.meta.url).href;
const MAIN_PATH = fileURLToPath(new URL("../../main.ts", import.meta.url));
const SHORT_DEADLINE_MS = 300;
const LONG_DEADLINE_MS = 60000;
const DEADLINE_MARGIN_MS = 5000;
const FLUSH_DEADLINE_MS = 2000;
const BLOCKING_FRAME_BYTES = 4 * 1024 * 1024;
const BLOCKING_KEY = "blocking_frame";
const READY_LINE = "slot test ready at";
const READY_PATTERN = new RegExp(`${READY_LINE} (\\d+)\\n`);
const RETURNED_LINE = "slot test returned";
const PRIVATE_DIRECTORY_MODE = 0o700;
const MODE_BITS = 0o777;
const SLOT_FAILURE = 1;
const THREAD_STOPPED = 0;
const CLIENT_SECRET = "slot-secret";
const IGNORING_SECRET = "ignore-stop";
const CONSOLE_LINE = "stray console line";
const DIRECT_LINE = "stray direct line";
const CLIENT_ID = "client_identity_a";
const SECOND_CLIENT_ID = "client_identity_b";
const BLOCKING_CLIENT_ID = "client_identity_blocking";
const PROBE = { call_id: "probe", cancel: true };
const NO_PLACES = { credentialPlaces: [], addedPlaces: [] };
const THREAD_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { writeSync } = require("node:fs");
console.log(${JSON.stringify(CONSOLE_LINE)});
writeSync(1, ${JSON.stringify(`${DIRECT_LINE}\n`)});
const host = (entry) => {
  entry.port.on("message", (message) => entry.port.postMessage({ echo: message }));
  entry.port.postMessage(${JSON.stringify(PROBE)});
  if (entry.client_id === ${JSON.stringify(BLOCKING_CLIENT_ID)})
    entry.port.postMessage({ ${BLOCKING_KEY}: "x".repeat(${BLOCKING_FRAME_BYTES}) });
  if (workerData.server_places.credentialPlaces.length)
    entry.port.postMessage({ places: workerData.server_places });
};
for (const entry of workerData.entries) host(entry);
parentPort.on("message", (message) => {
  if (message.kind === "bindings")
    for (const entry of message.entries)
      if (entry.port) host(entry);
  if (message.kind === "stop_orders")
    workerData.entries[0].port.postMessage({ orders: message.orders });
  if (message.kind === "stop" && workerData.entries[0].client_secret !== ${JSON.stringify(IGNORING_SECRET)}) process.exit(0);
});
`;

interface Deadlines {
  initDeadlineMs?: number;
  frameDeadlineMs?: number;
  stopDeadlineMs?: number;
}

interface SlotScript extends Deadlines {
  afterReturn?: string;
}

interface Exit {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface BlockedExit extends Exit {
  elapsed: number;
}

class SlotProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<Exit>;
  stdout = "";
  stderr = "";
  private closed = false;
  private readonly waiting: (() => void)[] = [];

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => {
      this.stdout += chunk.toString();
      for (const wake of this.waiting.splice(0)) wake();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
      for (const wake of this.waiting.splice(0)) wake();
    });
    this.exited = new Promise((resolve) =>
      child.once("close", (code) => {
        this.closed = true;
        for (const wake of this.waiting.splice(0)) wake();
        resolve({ code, stdout: this.stdout, stderr: this.stderr });
      }),
    );
  }

  send(frame: ServerFrame): void {
    this.child.stdin.write(encodeFrame(frame));
  }

  async firstFrame(): Promise<void> {
    while (!this.stdout.includes("\n")) {
      if (this.closed)
        assert.fail(`The slot exited before its first frame: ${this.stderr}`);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  async stdoutIncludes(text: string): Promise<void> {
    while (!this.stdout.includes(text)) {
      if (this.closed)
        assert.fail(`The slot exited before ${text}: ${this.stderr}`);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  async framesCount(count: number): Promise<void> {
    while (portFrames(this.stdout).length < count) {
      if (this.closed)
        assert.fail(`The slot exited before frame ${count}: ${this.stderr}`);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  async ready(): Promise<number> {
    for (;;) {
      const ready = READY_PATTERN.exec(this.stderr);
      if (ready) return Number(ready[1]);
      if (this.closed)
        assert.fail(`The slot exited before it was ready: ${this.stderr}`);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }
}

function spawnSlot(
  t: TestContext,
  args: string[],
  env: NodeJS.ProcessEnv = hostEnvironment(),
): SlotProcess {
  const child = spawn(
    SHELL,
    ["-c", FRAME_DESCRIPTOR_REDIRECT, process.execPath, ...args],
    { env, stdio: "pipe" },
  );
  stopAfter(t, () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  });
  return new SlotProcess(child);
}

function slot(
  t: TestContext,
  { afterReturn = "", ...deadlines }: SlotScript,
  env?: NodeJS.ProcessEnv,
): SlotProcess {
  const options = {
    initDeadlineMs: LONG_DEADLINE_MS,
    frameDeadlineMs: LONG_DEADLINE_MS,
    stopDeadlineMs: LONG_DEADLINE_MS,
    ...deadlines,
  };
  const script = `
const { Worker } = await import("node:worker_threads");
const { runSlot } = await import(${JSON.stringify(SLOT_URL)});
process.stderr.write(\`${READY_LINE} \${Date.now()}\\n\`);
process.exitCode = await runSlot({
  ...${JSON.stringify(options)},
  start: (data, env) => new Worker(${JSON.stringify(THREAD_SOURCE)}, { eval: true, execArgv: [], workerData: data, transferList: data.entries.map((entry) => entry.port), env, stdout: true, stderr: true }),
});
process.stderr.write(\`${RETURNED_LINE} \${process.exitCode}\\n\`);
${afterReturn}
`;
  return spawnSlot(t, ["--input-type=module", "-e", script], env);
}

const entryOf = (
  clientId = CLIENT_ID,
  secret = CLIENT_SECRET,
  state: BindingEntryState = BindingEntryState.Serving,
) => ({ client_id: clientId, client_secret: secret, state });

function init(secret = CLIENT_SECRET): ServerFrame {
  return {
    kind: FrameKind.Init,
    entries: [entryOf(CLIENT_ID, secret)],
    server_places: NO_PLACES,
  };
}

function portFrames(stdout: string) {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => instanceFrameSchema.parse(JSON.parse(line)));
}

function cliSlot(t: TestContext): SlotProcess {
  const root = temporary(t);
  const env: NodeJS.ProcessEnv = {
    ...hostEnvironment(),
    TMPDIR: join(root, "tmp"),
  };
  for (const name of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ])
    env[name] = join(root, name);
  return spawnSlot(t, [MAIN_PATH, "serve", "slot"], env);
}

async function blockedEnd(
  t: TestContext,
  end: (instance: SlotProcess) => void,
): Promise<BlockedExit> {
  const instance = slot(t, {});
  instance.send({
    kind: FrameKind.Init,
    entries: [entryOf(BLOCKING_CLIENT_ID)],
    server_places: NO_PLACES,
  });
  await instance.stdoutIncludes(BLOCKING_KEY);
  instance.child.stdout.pause();
  const exited = once(instance.child, "exit", {
    signal: AbortSignal.timeout(FLUSH_DEADLINE_MS + DEADLINE_MARGIN_MS),
  });
  const ended = Date.now();
  end(instance);
  await exited;
  const elapsed = Date.now() - ended;
  instance.child.stdout.resume();
  return { ...(await instance.exited), elapsed };
}

const EMPTY_INIT: ServerFrame = {
  kind: FrameKind.Init,
  entries: [],
  server_places: NO_PLACES,
};

test("serve slot exits 1 with worker.slot.init_absent when no init frame arrives", async (t) => {
  const instance = slot(t, { initDeadlineMs: SHORT_DEADLINE_MS });
  const exit = await instance.exited;
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, /worker\.slot\.init_absent/);
  assert.equal(exit.stdout, NO_OUTPUT);
});

test("serve slot exits 1 with worker.slot.channel_closed at the end of stdin", async (t) => {
  const instance = slot(t, {});
  instance.send(init());
  await instance.firstFrame();
  instance.child.stdin.end();
  const exit = await instance.exited;
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, /worker\.slot\.channel_closed/);
  assert.match(exit.stderr, /stdin reached its end/);
});

test("regression: serve slot returns its exit code to the caller and calls no process.exit, which can hang in the platform shutdown (F117)", async (t) => {
  const instance = slot(t, {});
  instance.send(init());
  await instance.firstFrame();
  instance.child.stdin.end();
  const exit = await instance.exited;
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, new RegExp(`${RETURNED_LINE} ${SLOT_FAILURE}\\n`));
});

test("serve slot exits 1 with worker.slot.channel_closed when no frame arrives within the frame deadline", async (t) => {
  const instance = slot(t, { frameDeadlineMs: SHORT_DEADLINE_MS });
  instance.send(init());
  const ready = await instance.ready();
  const exit = await instance.exited;
  const elapsed = Date.now() - ready;
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, /worker\.slot\.channel_closed/);
  assert.match(exit.stderr, /no frame arrived before the deadline/);
  assert.ok(elapsed >= SHORT_DEADLINE_MS, String(elapsed));
  assert.ok(elapsed < SHORT_DEADLINE_MS + DEADLINE_MARGIN_MS, String(elapsed));
});

test("serve slot exits 1 with worker.slot.frame_invalid on an invalid line, a first frame other than init and a second init", async (t) => {
  for (const lines of [
    ["not a frame\n"],
    [encodeFrame({ kind: FrameKind.Ping })],
    [encodeFrame(init()), encodeFrame(init())],
  ]) {
    const instance = slot(t, {});
    for (const line of lines) instance.child.stdin.write(line);
    const exit = await instance.exited;
    assert.equal(exit.code, SLOT_FAILURE, lines.join(""));
    assert.match(exit.stderr, /worker\.slot\.frame_invalid/, lines.join(""));
  }
});

test("regression: firstFrame ends when the slot exits before a first frame (#757 S4)", async (t) => {
  const instance = slot(t, {});
  instance.child.stdin.write("not a frame\n");
  await assert.rejects(instance.firstFrame(), assert.AssertionError);
});

test("regression: framesCount ends when the slot exits before the count (#774 S3)", async (t) => {
  const instance = slot(t, {});
  instance.child.stdin.write("not a frame\n");
  await assert.rejects(instance.framesCount(1), assert.AssertionError);
});

test("a thread write to stdout never reaches the frame descriptor, and serve slot exits with the thread code", async (t) => {
  const root = temporary(t);
  const temporaryDirectory = join(root, "slot", "tmp");
  const instance = slot(
    t,
    {},
    { ...hostEnvironment(), TMPDIR: temporaryDirectory },
  );
  instance.send(init());
  instance.send({ kind: FrameKind.Ping });
  await instance.firstFrame();
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  assert.equal(exit.code, THREAD_STOPPED);
  assert.deepEqual(portFrames(exit.stdout), [
    { kind: FrameKind.Port, client_id: CLIENT_ID, message: PROBE },
  ]);
  assert.ok(!exit.stdout.includes(CONSOLE_LINE));
  assert.ok(!exit.stdout.includes(DIRECT_LINE));
  assert.ok(exit.stderr.includes(CONSOLE_LINE));
  assert.ok(exit.stderr.includes(DIRECT_LINE));
  assert.equal(
    statSync(temporaryDirectory).mode & MODE_BITS,
    PRIVATE_DIRECTORY_MODE,
  );
});

test("SIGTERM and SIGINT stop the thread through the stop control", async (t) => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const instance = slot(t, {});
    instance.send(init());
    await instance.firstFrame();
    instance.child.kill(signal);
    const exit = await instance.exited;
    assert.equal(exit.code, THREAD_STOPPED, signal);
    assert.equal(exit.stderr.includes("worker.slot."), false, signal);
  }
});

test("a thread that ignores the stop control ends at the stop deadline", async (t) => {
  const instance = slot(t, { stopDeadlineMs: SHORT_DEADLINE_MS });
  instance.send(init(IGNORING_SECRET));
  await instance.firstFrame();
  instance.child.kill("SIGTERM");
  const exit = await instance.exited;
  assert.equal(exit.code, SLOT_FAILURE);
});

test("regression: a signal after the slot settles arms no stop deadline (#774 S1)", async (t) => {
  const instance = slot(t, {
    stopDeadlineMs: 2 * DEADLINE_MARGIN_MS,
    afterReturn: `process.kill(process.pid, "SIGTERM"); await new Promise((resolve) => setTimeout(resolve, ${SHORT_DEADLINE_MS}));`,
  });
  instance.send(init());
  await instance.firstFrame();
  const stopped = Date.now();
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  const elapsed = Date.now() - stopped;
  assert.equal(exit.code, THREAD_STOPPED);
  assert.ok(elapsed < DEADLINE_MARGIN_MS, String(elapsed));
});

test("kanthord serve slot exits 1 with worker.slot.channel_closed at the end of stdin", async (t) => {
  const instance = cliSlot(t);
  instance.child.stdin.end();
  const exit = await instance.exited;
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, /worker\.slot\.channel_closed/);
  assert.equal(exit.stdout, NO_OUTPUT);
});

test("kanthord serve slot starts the worker thread and exits 0 with no frame at the stop control", async (t) => {
  const instance = cliSlot(t);
  instance.send(EMPTY_INIT);
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  assert.equal(exit.code, THREAD_STOPPED);
  assert.equal(exit.stdout, NO_OUTPUT);
});

test("kanthord serve slot ends the started worker thread and exits 1 with worker.slot.channel_closed at the end of stdin", async (t) => {
  const instance = cliSlot(t);
  instance.send(EMPTY_INIT);
  instance.child.stdin.end();
  const exit = await instance.exited;
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, /worker\.slot\.channel_closed/);
  assert.equal(exit.stdout, NO_OUTPUT);
});

test("serve slot accepts the entry list of the init frame and gives each entry its own port", async (t) => {
  const instance = slot(t, {});
  instance.send({
    kind: FrameKind.Init,
    entries: [entryOf(CLIENT_ID), entryOf(SECOND_CLIENT_ID, "other")],
    server_places: NO_PLACES,
  });
  await instance.framesCount(2);
  instance.send({
    kind: FrameKind.Port,
    client_id: SECOND_CLIENT_ID,
    message: { call_id: "to-second" },
  });
  await instance.framesCount(3);
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  assert.equal(exit.code, THREAD_STOPPED);
  const frames = portFrames(exit.stdout);
  assert.deepEqual(frames.map(({ client_id }) => client_id).sort(), [
    CLIENT_ID,
    SECOND_CLIENT_ID,
    SECOND_CLIENT_ID,
  ]);
  assert.deepEqual(frames.find((frame) => "echo" in frame.message)?.message, {
    echo: { call_id: "to-second" },
  });
});

test("serve slot gives the thread only the server places that exist in the slot", async (t) => {
  const present = join(temporary(t), "present");
  mkdirSync(present);
  const absent = join(present, "absent");
  const instance = slot(t, {});
  instance.send({
    kind: FrameKind.Init,
    entries: [entryOf(CLIENT_ID)],
    server_places: {
      credentialPlaces: [absent, present],
      addedPlaces: [present, absent],
    },
  });
  await instance.framesCount(2);
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  assert.equal(exit.code, THREAD_STOPPED);
  assert.deepEqual(
    portFrames(exit.stdout).find((frame) => "places" in frame.message)?.message,
    { places: { credentialPlaces: [present], addedPlaces: [present] } },
  );
});

test("serve slot applies a bindings frame and opens a port for the new entry only", async (t) => {
  const instance = slot(t, {});
  instance.send(init());
  await instance.framesCount(1);
  instance.send({
    kind: FrameKind.Bindings,
    entries: [
      entryOf(CLIENT_ID),
      entryOf(SECOND_CLIENT_ID, "other"),
      entryOf("client_identity_c", "third", BindingEntryState.Draining),
    ],
  });
  await instance.framesCount(2);
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  assert.equal(exit.code, THREAD_STOPPED);
  assert.deepEqual(
    portFrames(exit.stdout).map(({ client_id }) => client_id),
    [CLIENT_ID, SECOND_CLIENT_ID],
  );
});

test("serve slot hands a stop_orders frame to the thread as a stop_orders message", async (t) => {
  const instance = slot(t, {});
  instance.send(init());
  await instance.framesCount(1);
  const orders = [
    {
      execution_id: "execution_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      reason: StopOrderReason.Revoked,
    },
  ];
  instance.send({ kind: FrameKind.StopOrders, orders });
  await instance.framesCount(2);
  instance.send({ kind: FrameKind.Control, control: SlotControl.Stop });
  const exit = await instance.exited;
  assert.equal(exit.code, THREAD_STOPPED);
  assert.deepEqual(portFrames(exit.stdout)[1]?.message, { orders });
});

test("regression: serve slot exits 1 at the flush deadline when stdin ends and nothing reads a full fd 3 (F18)", async (t) => {
  const exit = await blockedEnd(t, (instance) => instance.child.stdin.end());
  assert.equal(exit.code, SLOT_FAILURE);
  assert.match(exit.stderr, /worker\.slot\.channel_closed/);
  assert.match(exit.stderr, /worker\.slot\.flush_timeout/);
  assert.ok(exit.elapsed >= FLUSH_DEADLINE_MS, String(exit.elapsed));
});

test("regression: serve slot exits with the thread code at the flush deadline after the stop control when nothing reads a full fd 3 (F18)", async (t) => {
  const exit = await blockedEnd(t, (instance) =>
    instance.send({ kind: FrameKind.Control, control: SlotControl.Stop }),
  );
  assert.equal(exit.code, THREAD_STOPPED);
  assert.match(exit.stderr, /worker\.slot\.flush_timeout/);
  assert.ok(exit.elapsed >= FLUSH_DEADLINE_MS, String(exit.elapsed));
});

test("regression: serve slot exits with the thread code at the flush deadline after SIGTERM when nothing reads a full fd 3 (F18)", async (t) => {
  const exit = await blockedEnd(t, (instance) =>
    instance.child.kill("SIGTERM"),
  );
  assert.equal(exit.code, THREAD_STOPPED);
  assert.match(exit.stderr, /worker\.slot\.flush_timeout/);
  assert.ok(exit.elapsed >= FLUSH_DEADLINE_MS, String(exit.elapsed));
});
