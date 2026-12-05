import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestSshd } from "../../repository/sshd-test-support.ts";
import { ClaimState } from "../../scheduler/contract.ts";
import { RunEnd } from "../worker/index.ts";
import { until } from "./cli-test-support.ts";
import { K, TEST_TIMEOUT_MS } from "./e2e-environment-agent-test-support.ts";
import {
  assertJwtPattern,
  assertNoSecret,
  clientSecrets,
  CODER,
  coderFixture,
  ENV_CALL,
  execution,
  executions,
  heldStub,
  implementNode,
  instancePrivateKey,
  liveRegistrations,
  resultOf,
  sessionFiles,
  startRunWorker,
  toolResult,
} from "./e2e-run-worker-test-support.ts";

const DONE_EXIT = 0;
const STOPPED_EXIT = 2;
const SUPERSEDED_EXIT = 3;
const FIRST_REQUEST = 1;
const WORKER_STOPPED = "worker_stopped";
const CHILD_NAME = "PATH";
const PARENT_TOKEN = "parent-token-text";
const KANTHORD_NAMES = [
  "KANTHORD_WORKER_CONFIG",
  "KANTHORD_MACHINE_CONFIG",
  "KANTHORD_TOKEN",
  "KANTHORD_ENDPOINT",
];

test(
  "L5-AC1: a run claims one execution, hosts it and exits",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const { stub, release } = await heldStub(t);
    const sshd = await startTestSshd(t);
    const fixture = await coderFixture(t, stub, sshd);
    const nodeId = await implementNode(fixture);
    assertJwtPattern(fixture);
    const run = startRunWorker(t, {
      ...fixture,
      env: {
        ...fixture.env,
        KANTHORD_ENDPOINT: fixture.gateway.endpoint,
        KANTHORD_TOKEN: PARENT_TOKEN,
      },
    });
    const secrets = [
      K,
      instancePrivateKey(fixture),
      ...(await clientSecrets(t, fixture)),
    ];
    release();
    const exit = await run.exited;
    assert.equal(exit.code, DONE_EXIT, exit.stderr);
    const result = resultOf(exit);
    assert.equal(result.end, RunEnd.Released);
    assert.equal(result.worker, CODER);
    assert.equal(result.deregistered, true);
    const [claimed] = await executions(fixture, nodeId);
    assert.equal(result.execution_id, claimed!.execution_id);
    const record = await execution(fixture, claimed!.execution_id);
    assert.equal(record.claim_state, ClaimState.Finished);
    assert.equal(record.stop, null);
    assert.deepEqual(await liveRegistrations(fixture), []);
    assertNoSecret(
      [exit.stdout, exit.stderr, ...sessionFiles(fixture, record.execution_id)],
      secrets,
    );
    const names = toolResult(stub, ENV_CALL).split("\n");
    assert.ok(names.includes(CHILD_NAME), names.join(","));
    for (const name of KANTHORD_NAMES) assert.ok(!names.includes(name), name);
  },
);

test(
  "L5-AC3: a signal releases the live execution",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const { stub } = await heldStub(t);
    const sshd = await startTestSshd(t);
    const fixture = await coderFixture(t, stub, sshd);
    const nodeId = await implementNode(fixture);
    const run = startRunWorker(t, fixture);
    await until(
      () => stub.requests.length,
      (count) => count >= FIRST_REQUEST,
      t.signal,
    );
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    assert.equal(exit.code, STOPPED_EXIT, exit.stderr);
    const result = resultOf(exit);
    assert.equal(result.end, RunEnd.Stopped);
    const [claimed] = await executions(fixture, nodeId);
    assert.equal(result.execution_id, claimed!.execution_id);
    const record = await execution(fixture, claimed!.execution_id);
    assert.equal(record.claim_state, ClaimState.Finished);
    assert.equal(record.stop?.reason, WORKER_STOPPED);
    assert.deepEqual(await liveRegistrations(fixture), []);
  },
);

test(
  "L5-AC5: a later process supersedes the run and takes over the execution",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const { stub, release } = await heldStub(t);
    const sshd = await startTestSshd(t);
    const fixture = await coderFixture(t, stub, sshd);
    const nodeId = await implementNode(fixture);
    const first = startRunWorker(t, fixture);
    await until(
      () => stub.requests.length,
      (count) => count >= FIRST_REQUEST,
      t.signal,
    );
    const second = startRunWorker(t, fixture);
    const superseded = await first.exited;
    release();
    assert.equal(superseded.code, SUPERSEDED_EXIT, superseded.stderr);
    const firstResult = resultOf(superseded);
    assert.equal(firstResult.end, RunEnd.Superseded);
    assert.equal(firstResult.deregistered, false);
    const exit = await second.exited;
    assert.equal(exit.code, DONE_EXIT, exit.stderr);
    const result = resultOf(exit);
    assert.equal(result.end, RunEnd.Released);
    const [claimed] = await executions(fixture, nodeId);
    assert.equal(result.execution_id, claimed!.execution_id);
  },
);
