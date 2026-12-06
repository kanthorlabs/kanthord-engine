import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { test } from "node:test";
import { KILL_GRACE_MS, killSpawnedAfterGrace } from "./kill-grace.ts";
import { killIfPresent, stopAfter } from "./test-support.ts";

const SELF_END_MS = 15000;
const KEPT_END_MS = KILL_GRACE_MS + 1000;
const SPAWN_FAILURE_WAIT_MS = KILL_GRACE_MS + 500;

function nodeChild(code: string) {
  return spawn(process.execPath, ["-e", code], { stdio: "ignore" });
}

function exitAfter(ms: number): string {
  return `setTimeout(() => process.exit(0), ${ms});`;
}

test("regression: the grace kill of a child whose spawn throws sends no signal to the process group", async () => {
  const script = [
    'import { spawn } from "node:child_process";',
    'import { setTimeout as delay } from "node:timers/promises";',
    `import { killSpawnedAfterGrace } from ${JSON.stringify(new URL("./kill-grace.ts", import.meta.url).href)};`,
    "let thrown = false;",
    "await killSpawnedAfterGrace(AbortSignal.abort(), async () => {",
    '  try { spawn(process.execPath, [], { stdio: ["pipe", "pipe", "invalid"] }); } catch { thrown = true; }',
    `  await delay(${SPAWN_FAILURE_WAIT_MS});`,
    "});",
    "process.exit(thrown ? 0 : 2);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    detached: true,
    stdio: "ignore",
  });
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("the grace kill reaches only the children that its own scope spawns", async (t) => {
  const aborted = new AbortController();
  const kept = new AbortController();
  const killedExit = killSpawnedAfterGrace(aborted.signal, () =>
    once(nodeChild(exitAfter(SELF_END_MS)), "exit"),
  );
  const keptExit = killSpawnedAfterGrace(kept.signal, () =>
    once(nodeChild(exitAfter(KEPT_END_MS)), "exit"),
  );
  const outside = nodeChild(exitAfter(SELF_END_MS));
  stopAfter(t, () => {
    if (outside.pid !== undefined) killIfPresent(outside.pid);
  });
  aborted.abort();
  assert.deepEqual(await killedExit, [null, "SIGKILL"]);
  assert.deepEqual(await keptExit, [0, null]);
  assert.equal(outside.exitCode, null);
  assert.equal(outside.signalCode, null);
  assert.equal(channel("child_process").hasSubscribers, false);
});
