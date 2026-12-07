import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const MODULE = JSON.stringify(new URL("./exit.ts", import.meta.url).href);
const BOUND_MS = 10000;
const EXIT_CODE = 7;
const EXIT_MARKER = "exit-listener-ran";
const NO_OUTPUT = "";
const FORCED_SIGNAL = "SIGKILL";
const STRESS_ALLOCATION = [
  "--stress-concurrent-allocation",
  "--max-old-space-size=32",
];
const THREAD_POOL_WORK = `(await import("node:crypto")).pbkdf2("p", "s", 3000000, 32, "sha256", () => {});`;

function runChild(script: string) {
  return spawnSync(
    process.execPath,
    [...STRESS_ALLOCATION, "--input-type=module", "-e", script],
    { timeout: BOUND_MS, killSignal: FORCED_SIGNAL, encoding: "utf8" },
  );
}

test("regression: forceExit ends the process with its code after the exit listeners while a V8 background allocation waits for a main-thread GC (F17)", () => {
  const result = runChild(
    `import { forceExit } from ${MODULE};
    import { writeSync } from "node:fs";
    process.on("exit", () => writeSync(2, "${EXIT_MARKER}"));
    ${THREAD_POOL_WORK}
    setTimeout(() => forceExit(${EXIT_CODE}), 20);`,
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, EXIT_CODE);
  assert.equal(result.stderr, EXIT_MARKER);
});

test("forceExit ends the process with SIGKILL when execve fails", () => {
  const result = runChild(
    `import { forceExit } from ${MODULE};
    process.execve = () => { throw new Error("execve refused"); };
    forceExit(${EXIT_CODE});`,
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, FORCED_SIGNAL);
});

test("forceExit ends the process with SIGKILL and no abort when the shell is not executable", () => {
  const result = runChild(
    `import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    fs.accessSync = () => { throw Object.assign(new Error("no shell"), { code: "ENOENT" }); };
    syncBuiltinESMExports();
    const { forceExit } = await import(${MODULE});
    forceExit(${EXIT_CODE});`,
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, FORCED_SIGNAL);
  assert.equal(result.stderr, NO_OUTPUT);
});
