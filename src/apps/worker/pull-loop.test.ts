import { addAbortListener } from "node:events";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { CancellationContext } from "../../kernel/context.ts";
import { OperationResultType } from "../../kernel/operation.ts";
import { httpClient } from "../../gateway/client.ts";
import {
  schedulerOperations,
  WORK_PULL_WAIT_MS,
} from "../../scheduler/contract.ts";
import { Backoff, BACKOFF_INITIAL_MS } from "./api.ts";
import { httpTransport } from "./transport.ts";
import {
  GATE_POLL_MS,
  pullLoop,
  pullWork,
  SETUP_UNAVAILABLE,
  WorkAnswerKind,
} from "./pull-loop.ts";
import { testClaim } from "./test-support.ts";

const REGISTRATION = {
  runtime_identity: "worker_registration_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  resource_identity: "worker:kanthord:test",
  worker_name: "coder@1",
};
const ONCE = 1;
const NO_PULLS = 0;
const SETTLE_ROUNDS = 5;
const ANSWER_INVALID = "gateway.client.answer_invalid";
test("claim admission precedes hosting even when shutdown races the pull", async (t) => {
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  const execution = testClaim();
  const events: string[] = [];
  t.mock.method(api.scheduler, "workPull", async () => {
    shutdown.cancel();
    return {
      type: OperationResultType.Completed,
      status: 200,
      data: { kind: "claimed", execution },
    };
  });
  const result = await pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async (claim) => {
      assert.deepEqual(claim, execution);
      events.push("host");
      return null;
    },
    register: async () => REGISTRATION,
    pulling: () => events.push("pull"),
    claimed: () => events.push("claimed"),
  });
  assert.equal(result, null);
  assert.deepEqual(events, ["pull", "claimed", "host"]);
});
test("shutdown aborts the outstanding pull and ends the loop", async (t) => {
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  let pulls = 0;
  t.mock.method(
    api.scheduler,
    "workPull",
    (_input: unknown, options: Parameters<typeof api.scheduler.workPull>[1]) =>
      new Promise((resolve) => {
        pulls++;
        addAbortListener(options!.context!.signal, () =>
          resolve({ type: OperationResultType.Indeterminate }),
        );
      }),
  );
  const running = pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async () => {
      assert.fail("Unexpected claim");
    },
    register: async () => {
      assert.fail("Unexpected registration");
    },
    pulling: () => {},
    claimed: () => assert.fail("Unexpected claim"),
  });
  shutdown.cancel();
  assert.equal(await running, null);
  assert.equal(pulls, ONCE);
});
test("pull loop backs off no work and uncertainty with fresh keys and stops sleep on cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  const keys: string[] = [];
  t.mock.method(
    api.scheduler,
    "workPull",
    async (
      _input: unknown,
      options: Parameters<typeof api.scheduler.workPull>[1],
    ) => {
      keys.push(options!.idempotencyKey!);
      return keys.length === ONCE
        ? {
            type: OperationResultType.Completed,
            status: 200,
            data: { kind: "no-work" },
          }
        : { type: OperationResultType.Indeterminate };
    },
  );
  const running = pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async () => {
      assert.fail("Unexpected claim");
    },
    register: async () => {
      assert.fail("Unexpected registration");
    },
    pulling: () => {},
    claimed: () => assert.fail("Unexpected claim"),
  });
  for (let round = 0; round < SETTLE_ROUNDS; round++) await turn();
  assert.equal(keys.length, ONCE);
  t.mock.timers.tick(1000);
  for (let round = 0; round < SETTLE_ROUNDS; round++) await turn();
  const twice = 2;
  assert.equal(keys.length, twice);
  assert.equal(new Set(keys).size, twice);
  shutdown.cancel();
  assert.equal(await running, null);
});

test("expired registration registers again while authentication refusal ends the loop", async (t) => {
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  let registrations = 0;
  let pulls = 0;
  const terminal = "gateway.authentication.unauthorized";
  t.mock.method(api.scheduler, "workPull", async () => ({
    type: OperationResultType.Failure,
    status: 403,
    error: {
      request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
      error: {
        code: ++pulls === ONCE ? "gateway.registration.required" : terminal,
        message: "test refusal",
        details: null,
      },
    },
  }));
  const result = await pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async () => null,
    register: async () => {
      registrations++;
      return REGISTRATION;
    },
    pulling: () => {},
    claimed: () => assert.fail("Unexpected claim"),
  });
  assert.equal(result?.code, terminal);
  assert.equal(registrations, ONCE);
});

test("a claim answer that fails its schema ends the loop after one pull", async () => {
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  let pulls = 0;
  api.scheduler = httpClient(
    schedulerOperations,
    "http://127.0.0.1:1",
    undefined,
    async () => {
      if (++pulls > ONCE) shutdown.cancel();
      return Response.json({
        kind: "claimed",
        execution: { ...testClaim(), future_field: "x" },
      });
    },
  );
  const result = await pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async () => {
      assert.fail("Unexpected claim");
    },
    register: async () => {
      assert.fail("Unexpected registration");
    },
    pulling: () => {},
    claimed: () => assert.fail("Unexpected claim"),
  });
  assert.equal(result?.code, ANSWER_INVALID);
  assert.equal(pulls, ONCE);
});

test("a no-work answer that the server held pulls again at once, and a quick one backs off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  let pulls = 0;
  t.mock.method(api.scheduler, "workPull", async () => {
    if (++pulls === ONCE) monotonic += WORK_PULL_WAIT_MS;
    return {
      type: OperationResultType.Completed,
      status: 200,
      data: { kind: "no-work" },
    };
  });
  const running = pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async () => {
      assert.fail("Unexpected claim");
    },
    register: async () => {
      assert.fail("Unexpected registration");
    },
    pulling: () => {},
    claimed: () => assert.fail("Unexpected claim"),
  });
  const twice = 2;
  const thrice = 3;
  const turns = 10;
  for (let index = 0; index < turns; index++) await turn();
  assert.equal(pulls, twice);
  t.mock.timers.tick(BACKOFF_INITIAL_MS - 1);
  await turn();
  assert.equal(pulls, twice);
  t.mock.timers.tick(1);
  for (let index = 0; index < turns; index++) await turn();
  assert.equal(pulls, thrice);
  shutdown.cancel();
  assert.equal(await running, null);
});

test("a setup unavailable host waits the growing pull backoff before the next pull of the same claim", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  const execution = testClaim();
  const hosted: unknown[] = [];
  t.mock.method(api.scheduler, "workPull", async () => ({
    type: OperationResultType.Completed,
    status: 200,
    data: { kind: "claimed", execution },
  }));
  const running = pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    host: async (claim) => {
      hosted.push(claim);
      return SETUP_UNAVAILABLE;
    },
    register: async () => REGISTRATION,
    pulling: () => {},
    claimed: () => {},
  });
  const settle = async () => {
    for (let round = 0; round < SETTLE_ROUNDS; round++) await turn();
  };
  const growth = 2;
  const three = 3;
  await settle();
  assert.equal(hosted.length, ONCE);
  t.mock.timers.tick(BACKOFF_INITIAL_MS - ONCE);
  await settle();
  assert.equal(hosted.length, ONCE);
  t.mock.timers.tick(ONCE);
  await settle();
  assert.equal(hosted.length, growth);
  t.mock.timers.tick(BACKOFF_INITIAL_MS * growth - ONCE);
  await settle();
  assert.equal(hosted.length, growth);
  t.mock.timers.tick(ONCE);
  await settle();
  assert.equal(hosted.length, three);
  assert.ok(hosted.every((claim) => claim === execution));
  shutdown.cancel();
  assert.equal(await running, null);
});

test("a closed gate sends no claim, and an open gate sends the claim", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const api = httpTransport("http://127.0.0.1:1");
  const shutdown = new CancellationContext();
  let open = false;
  let reads = 0;
  let pulls = 0;
  t.mock.method(api.scheduler, "workPull", async () => {
    pulls++;
    shutdown.cancel();
    return {
      type: OperationResultType.Completed,
      status: 200,
      data: { kind: "no-work" },
    };
  });
  const running = pullLoop({
    api,
    registration: REGISTRATION,
    backoff: new Backoff(),
    shutdown,
    gate: () => {
      reads++;
      return open;
    },
    host: async () => {
      assert.fail("Unexpected claim");
    },
    register: async () => {
      assert.fail("Unexpected registration");
    },
    pulling: () => {},
    claimed: () => assert.fail("Unexpected claim"),
  });
  const turns = 10;
  const readsWhileClosed = 3;
  for (let index = 0; index < turns; index++) await turn();
  assert.equal(pulls, NO_PULLS);
  assert.equal(reads, ONCE);
  for (let round = 1; round < readsWhileClosed; round++) {
    t.mock.timers.tick(GATE_POLL_MS);
    for (let index = 0; index < turns; index++) await turn();
  }
  assert.equal(pulls, NO_PULLS);
  assert.equal(reads, readsWhileClosed);
  open = true;
  t.mock.timers.tick(GATE_POLL_MS);
  assert.equal(await running, null);
  assert.equal(pulls, ONCE);
});

test("one work pull sends the registration and answers the kind of each answer", async (t) => {
  const api = httpTransport("http://127.0.0.1:1");
  const execution = testClaim();
  const failure = (status: number, code: string) => ({
    type: OperationResultType.Failure,
    status,
    error: {
      request_id: "request_01ARZ3NDEKTSV4RRFFQ69G5FAA",
      error: { code, message: "test refusal", details: null },
    },
  });
  const refusal = "gateway.authentication.unauthorized";
  const cases = [
    {
      result: {
        type: OperationResultType.Completed,
        status: 200,
        data: { kind: "claimed", execution },
      },
      answer: { kind: WorkAnswerKind.Claimed, execution },
    },
    {
      result: {
        type: OperationResultType.Completed,
        status: 200,
        data: { kind: "no-work" },
      },
      answer: { kind: WorkAnswerKind.NoWork },
    },
    {
      result: failure(403, "gateway.registration.required"),
      answer: { kind: WorkAnswerKind.RegistrationRequired },
    },
    {
      result: { type: OperationResultType.Indeterminate },
      answer: { kind: WorkAnswerKind.Retry },
    },
    {
      result: failure(500, "system.operation.unknown"),
      answer: { kind: WorkAnswerKind.Retry },
    },
    {
      result: failure(401, "gateway.jwt.connection_superseded"),
      answer: { kind: WorkAnswerKind.Retry },
    },
  ];
  const context = new CancellationContext();
  for (const { result, answer } of cases) {
    const sent: unknown[] = [];
    t.mock.method(
      api.scheduler,
      "workPull",
      async (
        request: { body: unknown },
        options: Parameters<typeof api.scheduler.workPull>[1],
      ) => {
        sent.push(request.body, options!.context);
        return result;
      },
    );
    assert.deepEqual(
      await pullWork({ api, registration: REGISTRATION, context }),
      answer,
    );
    assert.deepEqual(sent, [
      {
        resource_identity: REGISTRATION.resource_identity,
        runtime_identity: REGISTRATION.runtime_identity,
      },
      context,
    ]);
  }
  t.mock.method(api.scheduler, "workPull", async () => failure(403, refusal));
  const refused = await pullWork({ api, registration: REGISTRATION, context });
  assert.equal(refused.kind, WorkAnswerKind.Refused);
  assert.equal(
    refused.kind === WorkAnswerKind.Refused && refused.refusal.code,
    refusal,
  );
});
