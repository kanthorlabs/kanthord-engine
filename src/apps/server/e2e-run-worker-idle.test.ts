import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestSshd } from "../../repository/sshd-test-support.ts";
import { WORK_PULL_WAIT_MS } from "../../scheduler/contract.ts";
import { llmStub } from "../cli/e2e-llm-stub-test-support.ts";
import { RunEnd } from "../worker/index.ts";
import { TEST_TIMEOUT_MS } from "./e2e-environment-agent-test-support.ts";
import {
  CODER,
  coderFixture,
  coderTurn,
  executions,
  implementNode,
  liveRegistrations,
  refusalRows,
  registrations,
  resultOf,
  REVIEWER,
  RUN_INSTANCE,
  runWorkerFixture,
  startRunWorker,
  type WorkerBindingOptions,
} from "./e2e-run-worker-test-support.ts";

const IDLE_EXIT = 6;
const GATE_CLOSED_EXIT = 7;
const NO_REQUESTS = 0;
const BINDING_COUNT = "cli.run.worker.binding_count";
const DETAILS_ROW = /^details:\s+(\S+)$/;

const bindingVariants: {
  name: string;
  bindings: Record<string, WorkerBindingOptions>;
  details: string;
}[] = [
  {
    name: "a second binding lists the instance",
    bindings: {
      coder: { worker: CODER, instances: [RUN_INSTANCE] },
      "coder-2": { worker: CODER, instances: [RUN_INSTANCE] },
      reviewer: { worker: REVIEWER, instances: [] },
    },
    details: "2",
  },
  {
    name: "no binding lists the instance",
    bindings: {
      coder: { worker: CODER, instances: [] },
      reviewer: { worker: REVIEWER, instances: [] },
    },
    details: "0",
  },
];

test(
  "L5-AC2: a run with no work exits after the wait",
  { timeout: TEST_TIMEOUT_MS + WORK_PULL_WAIT_MS },
  async (t) => {
    const stub = await llmStub(t, [], "", { responder: coderTurn });
    const sshd = await startTestSshd(t);
    const fixture = await coderFixture(t, stub, sshd);
    const exit = await startRunWorker(t, fixture).exited;
    assert.equal(exit.code, IDLE_EXIT, exit.stderr);
    const result = resultOf(exit);
    assert.equal(result.end, RunEnd.NoWork);
    assert.equal(result.execution_id, null);
    assert.deepEqual(await liveRegistrations(fixture), []);
    assert.equal(stub.requests.length, NO_REQUESTS);
  },
);

for (const variant of bindingVariants)
  test(
    `L5-AC4: a binding count other than 1 refuses the run when ${variant.name}`,
    { timeout: TEST_TIMEOUT_MS },
    async (t) => {
      const stub = await llmStub(t, [], "", { responder: coderTurn });
      const sshd = await startTestSshd(t);
      const fixture = await runWorkerFixture(t, {
        stub,
        sshd,
        worker: CODER,
        machineFile: true,
        bindings: variant.bindings,
      });
      const nodeId = await implementNode(fixture);
      const exit = await startRunWorker(t, fixture).exited;
      const rows = refusalRows(exit, BINDING_COUNT);
      const details = rows
        .map((row) => DETAILS_ROW.exec(row)?.[1])
        .find((value) => value !== undefined);
      assert.equal(details, variant.details, exit.stderr);
      assert.deepEqual(await registrations(fixture), []);
      assert.deepEqual(await executions(fixture, nodeId), []);
    },
  );

test(
  "L5-AC6: a closed claim gate ends the run",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [], "", { responder: coderTurn });
    const sshd = await startTestSshd(t);
    const fixture = await runWorkerFixture(t, {
      stub,
      sshd,
      worker: CODER,
      machineFile: false,
      bindings: {
        coder: { worker: CODER, instances: [RUN_INSTANCE] },
        reviewer: { worker: REVIEWER, instances: [] },
      },
    });
    const nodeId = await implementNode(fixture);
    const exit = await startRunWorker(t, fixture, ["--wait", "2s"]).exited;
    assert.equal(exit.code, GATE_CLOSED_EXIT, exit.stderr);
    const result = resultOf(exit);
    assert.equal(result.end, RunEnd.GateClosed);
    assert.equal(result.execution_id, null);
    assert.deepEqual(await executions(fixture, nodeId), []);
  },
);
