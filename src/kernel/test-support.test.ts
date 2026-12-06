import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stopAfter, temporary } from "./test-support.ts";

const WRITER_DIRECTORY = "workers/slot/sessions";

test("regression: ENOTEMPTY in the l3 gate cleanup (F11), a temporary directory stays until each stop registered after it ends", async (t) => {
  const run = { directory: "", presentAtStop: false };
  await t.test("a writer that stops after the directory is made", (inner) => {
    run.directory = temporary(inner);
    stopAfter(inner, () => {
      run.presentAtStop = existsSync(run.directory);
      if (run.presentAtStop)
        mkdirSync(join(run.directory, WRITER_DIRECTORY), { recursive: true });
    });
  });
  assert.equal(run.presentAtStop, true);
  assert.equal(existsSync(run.directory), false);
});
