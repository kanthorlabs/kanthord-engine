import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerTool } from "../agent/catalog.ts";
import { HOST_TOOL_PARAMETERS, instanceNameSchema } from "./contract.ts";

test("each static route segment of the instance exchange is a reserved instance name", () => {
  for (const name of ["server", "token", "connect", "heartbeat", "work"])
    assert.equal(instanceNameSchema.safeParse(name).success, false);
  assert.equal(instanceNameSchema.safeParse("worker").success, true);
});

test("the keys of HOST_TOOL_PARAMETERS equal the values of WorkerTool", () => {
  assert.deepEqual(
    Object.keys(HOST_TOOL_PARAMETERS).toSorted(),
    Object.values(WorkerTool).toSorted(),
  );
});
