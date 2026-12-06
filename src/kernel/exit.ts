import { accessSync, constants } from "node:fs";

const SHELL = "/bin/sh";
const FORCED_SIGNAL = "SIGKILL";

export function replaceWithExit(code: number): void {
  try {
    accessSync(SHELL, constants.X_OK);
    process.execve?.(SHELL, ["sh", "-c", `exit ${code}`], {});
  } finally {
    process.kill(process.pid, FORCED_SIGNAL);
  }
}

export function forceExit(code: number): never {
  process.once("exit", replaceWithExit);
  try {
    return process.exit(code);
  } finally {
    process.off("exit", replaceWithExit);
  }
}
