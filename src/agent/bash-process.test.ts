import assert from "node:assert/strict";
import { test } from "node:test";
import { type BashProcess, processBashOperations } from "./bash-process.ts";
import { temporary } from "../kernel/test-support.ts";
import { spawnedPids, survivingProcesses } from "./test-support.ts";

const SHELL = { shell: "/bin/bash", args: ["-c"] };
const ABORT_BOUND_MS = 2000;
const BACKGROUND_CHILD = "sleep 30 >/dev/null 2>&1 & echo $!";
const SUCCESS = 0;
const DESCRIPTOR_OUTPUT = "first arg,second,\n0\n";
const ONE_CHILD = 1;

test("an abort during the directory check kills the command", async (t) => {
  const ended: BashProcess[] = [];
  const controller = new AbortController();
  let output = "";
  const started = Date.now();
  const running = processBashOperations(
    SHELL,
    (bashProcess) => ended.push(bashProcess),
    { killGroupAtEnd: true },
  ).exec("sleep 3; echo done", temporary(t), {
    onData: (data) => {
      output += data.toString();
    },
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(running, /^Error: aborted$/);
  assert.ok(Date.now() - started < ABORT_BOUND_MS);
  assert.doesNotMatch(output, /done/);
  assert.equal(ended[0]?.killed, true);
});

test("a background child of a worker bash call is dead when the call ends", async (t) => {
  let output = "";
  const ended = await processBashOperations(SHELL, () => {}, {
    killGroupAtEnd: true,
  }).exec(BACKGROUND_CHILD, temporary(t), {
    onData: (data) => {
      output += data.toString();
    },
  });
  assert.equal(ended.exitCode, SUCCESS);
  const spawned = spawnedPids(t, [{ type: "text", text: output }]);
  assert.equal(spawned.length, ONE_CHILD);
  assert.deepEqual(await survivingProcesses(spawned), []);
});

test("a shell with descriptor arguments receives them on descriptor 3 and not in its argument list", async () => {
  const shell = {
    shell: "/bin/sh",
    args: ["-c"],
    descriptorArgs: ["first arg", "second"],
  };
  let text = "";
  const result = await processBashOperations(shell, () => {}, {
    killGroupAtEnd: true,
  }).exec("tr '\\0' ',' <&3; echo; echo \"$#\"", process.cwd(), {
    onData: (data: Buffer) => {
      text += data.toString("utf8");
    },
  });
  assert.equal(result.exitCode, SUCCESS);
  assert.equal(text, DESCRIPTOR_OUTPUT);
});

test("a missing shell with descriptor arguments rejects the call", async () => {
  const shell = {
    shell: "/nonexistent/shell",
    args: ["-c"],
    descriptorArgs: ["first arg"],
  };
  await assert.rejects(
    processBashOperations(shell, () => {}, { killGroupAtEnd: true }).exec(
      "true",
      process.cwd(),
      { onData: () => {} },
    ),
  );
});
