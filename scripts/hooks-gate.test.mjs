import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const EXTENSION_DIRECTORIES = [
  join(import.meta.dirname, "../src/agent/hooks"),
  join(import.meta.dirname, "../src/worker/unit/capabilities"),
];
const SHARED_HELPERS = new Set(["host-tools.ts"]);

function missingTests(directory) {
  const files = readdirSync(directory);
  const modules = files.filter(
    (name) =>
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !SHARED_HELPERS.has(name),
  );
  const tests = new Set(files.filter((name) => name.endsWith(".test.ts")));
  return modules.filter(
    (name) => !tests.has(name.replace(/\.ts$/, ".test.ts")),
  );
}

test("L6-U7: each extension factory module in src/agent/hooks and src/worker/unit/capabilities has a test file next to it", () => {
  const missing = EXTENSION_DIRECTORIES.flatMap(missingTests);
  assert.deepEqual(missing, [], `Missing test files: ${missing.join(", ")}`);
});
