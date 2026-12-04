import assert from "node:assert/strict";
import { basename, join } from "node:path";
import type { ScratchDirectories } from "../../agent/environment.ts";
import { ensureDirectory } from "../../kernel/files.ts";
import { identitySchema } from "../../kernel/identity.ts";

const SCRATCH_PATH = ["worker", "execution"] as const;
const SCRATCH_HOME = "home";
const SCRATCH_TMP = "tmp";

export function executionSessionDirectory(
  sessionRoot: string,
  executionId: string,
): string {
  const directory = join(
    sessionRoot,
    identitySchema("execution").parse(executionId),
  );
  ensureDirectory(directory);
  return directory;
}

export function executionScratchDirectory(
  dataDirectory: string,
  executionId: string,
): string {
  return join(
    dataDirectory,
    ...SCRATCH_PATH,
    identitySchema("execution").parse(executionId),
  );
}

export function sessionScratch(
  executionScratch: string,
  sessionId: string,
): ScratchDirectories {
  assert.equal(basename(sessionId), sessionId);
  const directory = join(executionScratch, sessionId);
  const scratch = {
    home: join(directory, SCRATCH_HOME),
    tmp: join(directory, SCRATCH_TMP),
  };
  ensureDirectory(directory);
  ensureDirectory(scratch.home);
  ensureDirectory(scratch.tmp);
  return scratch;
}
