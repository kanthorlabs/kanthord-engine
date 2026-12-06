import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";

export const KILL_GRACE_MS = 2000;
const FORCED_SIGNAL = "SIGKILL";
const CHILD_PROCESS_CHANNEL = "child_process";
const spawnScopes = new AsyncLocalStorage<AbortSignal>();

interface ChildProcessMessage {
  process: ChildProcess;
}

export function killAfterGrace(child: ChildProcess, signal: AbortSignal): void {
  let timer: NodeJS.Timeout | undefined;
  const force = () => {
    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    )
      child.kill(FORCED_SIGNAL);
  };
  const arm = () => {
    timer = setTimeout(force, KILL_GRACE_MS);
  };
  const disarm = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", arm);
  };
  child.once("exit", disarm);
  child.once("close", disarm);
  if (signal.aborted) arm();
  else signal.addEventListener("abort", arm, { once: true });
}

export async function killSpawnedAfterGrace<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const onSpawn = (message: unknown) => {
    if (spawnScopes.getStore() === signal)
      killAfterGrace((message as ChildProcessMessage).process, signal);
  };
  subscribe(CHILD_PROCESS_CHANNEL, onSpawn);
  try {
    return await spawnScopes.run(signal, work);
  } finally {
    unsubscribe(CHILD_PROCESS_CHANNEL, onSpawn);
  }
}
