import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const SIGNAL_KILL = "SIGKILL";
const SIGNAL_STOP = "SIGSTOP";
const NO_GROUPS = 0;
const SINGLE_FAILURE = 1;
export const FREEZE_PASSES_MAX = 8;
const FIRST_USER_PID = 1;
const PROCESS_ABSENT = "ESRCH";
const PERMISSION_REFUSED = "EPERM";
const ENTRY_ABSENT = "ENOENT";
const LINUX = "linux";
const PROC_DIRECTORY = "/proc";
const STAT_PPID_FIELD = 1;
const STAT_STATE_FIELD = 0;
const STAT_GROUP_FIELD = 2;
const LINUX_EXITED_STATES = ["Z", "X"];
const PS_COLUMNS = 4;
const PS_STATE_COLUMN = 3;
const ZOMBIE_STATE = "Z";
const EXITING_FLAG = "E";
const STATE_FLAGS_START = 1;
const PS_PATH = "/bin/ps";
const STAT_NAME_GAP = 2;
const STAT_NAME_START = 0;

export interface ProcessRow {
  pid: number;
  ppid: number;
  group: number;
  exited: boolean;
}

export function killProcessGroup(
  leader: number,
  system: ProcessSystem = SYSTEM_PROCESSES,
): void {
  assert.ok(Number.isSafeInteger(leader) && leader > FIRST_USER_PID);
  assert.ok(leader !== process.pid && leader !== process.ppid);
  try {
    system.signalGroup(leader, SIGNAL_KILL);
  } catch (error) {
    if (!refusedForExited(leader, error, system)) throw error;
  }
}

export interface ProcessSystem {
  readTable: () => ProcessRow[];
  signalGroup: (group: number, signal: NodeJS.Signals) => void;
}

export const SYSTEM_PROCESSES: ProcessSystem = {
  readTable: () => processTable(),
  signalGroup: (group, signal) => process.kill(-group, signal),
};

export interface ChildState {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
}

export function killChildTree(
  child: ChildState,
  system: ProcessSystem = SYSTEM_PROCESSES,
): void {
  if (child.exitCode === null && child.signalCode === null) {
    killProcessTree(child.pid, system);
    return;
  }
  assertLeader(child.pid);
  throwFailures(signalGroups([child.pid], SIGNAL_KILL, system));
}

export function killProcessTree(
  leader: number,
  system: ProcessSystem = SYSTEM_PROCESSES,
): void {
  assertLeader(leader);
  const stopped = new Set<number>();
  const failures: unknown[] = [];
  try {
    freezeTree(leader, system, stopped, failures);
  } catch (error) {
    failures.push(error);
  }
  const groups = stopped.size === NO_GROUPS ? [leader] : [...stopped];
  failures.push(...signalGroups(groups, SIGNAL_KILL, system));
  throwFailures(failures);
}

export function liveGroups(
  groups: readonly number[],
  system: ProcessSystem = SYSTEM_PROCESSES,
): Set<number> {
  const listed = new Set(groups);
  return new Set(
    system
      .readTable()
      .map((row) => row.group)
      .filter((group) => listed.has(group)),
  );
}

function assertLeader(leader: number): void {
  assert.ok(Number.isSafeInteger(leader) && leader > FIRST_USER_PID);
  assert.ok(leader !== process.pid && leader !== process.ppid);
}

function freezeTree(
  leader: number,
  system: ProcessSystem,
  stopped: Set<number>,
  failures: unknown[],
): void {
  for (let pass = 0; pass < FREEZE_PASSES_MAX; pass += 1) {
    const fresh = freshGroups(leader, system.readTable(), stopped);
    if (fresh.length === NO_GROUPS) return;
    for (const group of fresh) stopped.add(group);
    failures.push(...signalGroups(fresh, SIGNAL_STOP, system));
  }
  const late = freshGroups(leader, system.readTable(), stopped);
  if (late.length === NO_GROUPS) return;
  for (const group of late) stopped.add(group);
  failures.push(
    new Error(
      `the process tree kept forking after ${FREEZE_PASSES_MAX} passes`,
    ),
  );
}

function freshGroups(
  leader: number,
  rows: readonly ProcessRow[],
  stopped: ReadonlySet<number>,
): number[] {
  const own = ownGroups(rows);
  const found = [leader, ...descendantGroups(leader, rows)].filter(
    (group) => group > FIRST_USER_PID && !own.has(group) && !stopped.has(group),
  );
  return [...new Set(found)];
}

function ownGroups(rows: readonly ProcessRow[]): Set<number> {
  return new Set(
    rows
      .filter((row) => row.pid === process.pid || row.pid === process.ppid)
      .map((row) => row.group),
  );
}

function signalGroups(
  groups: readonly number[],
  signal: NodeJS.Signals,
  system: ProcessSystem,
): unknown[] {
  return groups.flatMap((group) => {
    try {
      system.signalGroup(group, signal);
      return [];
    } catch (error) {
      return signalFailures(group, error, system);
    }
  });
}

function signalFailures(
  group: number,
  error: unknown,
  system: ProcessSystem,
): unknown[] {
  if (isCode(error, PROCESS_ABSENT)) return [];
  if (refusedForExited(group, error, system)) return [];
  return [error];
}

function refusedForExited(
  group: number,
  error: unknown,
  system: ProcessSystem,
): boolean {
  return isCode(error, PERMISSION_REFUSED) && !groupLive(group, system);
}

function groupLive(group: number, system: ProcessSystem): boolean {
  try {
    return system.readTable().some((row) => row.group === group && !row.exited);
  } catch {
    return true;
  }
}

function throwFailures(failures: readonly unknown[]): void {
  if (failures.length === NO_GROUPS) return;
  if (failures.length === SINGLE_FAILURE) throw failures[0];
  throw new AggregateError(failures, "the kill of a process tree failed");
}

function descendantGroups(
  leader: number,
  rows: readonly ProcessRow[],
): number[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows)
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const groups: number[] = [];
  const seen = new Set<number>([leader]);
  const pending = [leader];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop())
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      groups.push(child.group);
      pending.push(child.pid);
    }
  return groups;
}

function processTable(): ProcessRow[] {
  return process.platform === LINUX ? procTable() : psTable();
}

function procTable(): ProcessRow[] {
  return readdirSync(PROC_DIRECTORY)
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      const stat = procStat(name);
      return stat === null ? [] : [procStatRow(stat)];
    });
}

export function procStatRow(stat: string): ProcessRow {
  const name = stat.lastIndexOf(")");
  assert.ok(name > STAT_NAME_START);
  const fields = stat.slice(name + STAT_NAME_GAP).split(" ");
  const row = {
    pid: Number.parseInt(stat, 10),
    ppid: Number(fields[STAT_PPID_FIELD]),
    group: Number(fields[STAT_GROUP_FIELD]),
  };
  assert.ok(Object.values(row).every(Number.isSafeInteger));
  return {
    ...row,
    exited: LINUX_EXITED_STATES.includes(fields[STAT_STATE_FIELD] ?? ""),
  };
}

function procStat(pid: string): string | null {
  try {
    return readFileSync(`${PROC_DIRECTORY}/${pid}/stat`, "utf8");
  } catch (error) {
    if (isCode(error, ENTRY_ABSENT) || isCode(error, PROCESS_ABSENT))
      return null;
    throw error;
  }
}

function psTable(): ProcessRow[] {
  const output = execFileSync(PS_PATH, ["-A", "-o", "pid=,ppid=,pgid=,stat="], {
    encoding: "utf8",
  });
  return output.split("\n").flatMap((line) => psRow(line) ?? []);
}

export function psRow(line: string): ProcessRow | null {
  const columns = line.trim().split(/\s+/);
  if (columns.length !== PS_COLUMNS) return null;
  const [pid, ppid, group] = columns.map(Number);
  assert.ok(Number.isSafeInteger(pid) && Number.isSafeInteger(group));
  return {
    pid: pid!,
    ppid: ppid!,
    group: group!,
    exited: exitedState(columns[PS_STATE_COLUMN]!),
  };
}

function exitedState(state: string): boolean {
  return (
    state.startsWith(ZOMBIE_STATE) ||
    state.includes(EXITING_FLAG, STATE_FLAGS_START)
  );
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
