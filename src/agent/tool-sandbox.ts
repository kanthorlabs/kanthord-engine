import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ARGS_DESCRIPTOR,
  sendDescriptorArgs,
  type ShellConfig,
  shellStdio,
} from "./bash-process.ts";
import type { ToolPlaces } from "./hooks/denied-places.ts";
import { inside, realPlace } from "./path-resolution.ts";

export const SandboxPlatform = {
  Darwin: "darwin",
  Linux: "linux",
} as const;
export type SandboxPlatform =
  (typeof SandboxPlatform)[keyof typeof SandboxPlatform];

export const SANDBOX_PROGRAM_PATHS: Readonly<Record<SandboxPlatform, string>> =
  {
    darwin: "/usr/bin/sandbox-exec",
    linux: "/usr/bin/bwrap",
  };

export interface SandboxProgram {
  platform: SandboxPlatform;
  path: string;
}

export interface SandboxPlaces extends ToolPlaces {
  piDirectory: string;
}

export interface SandboxCheck {
  bash: boolean;
  program: SandboxProgram | null;
  piDirectory: string;
}

export interface SandboxProbeInput {
  program: SandboxProgram;
  places: SandboxPlaces;
  tmpDirectory: string | undefined;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

const PlaceKind = {
  Directory: "directory",
  File: "file",
  Absent: "absent",
} as const;
type PlaceKind = (typeof PlaceKind)[keyof typeof PlaceKind];

interface Place {
  path: string;
  kind: PlaceKind;
}

const FILE_SYSTEM_ROOT = "/";
const BIN_DIRECTORY_NAME = "bin";
const NULL_DEVICE = "/dev/null";
const SEATBELT_VERSION = "(version 1)(allow default)";
const SEATBELT_TASK_PORT =
  "(deny mach-priv-task-port (target others))(allow mach-priv-task-port (target same-sandbox))";
const SEATBELT_PROFILE_OPTION = "-p";
const BWRAP_BASE: readonly string[] = [
  "--dev-bind",
  FILE_SYSTEM_ROOT,
  FILE_SYSTEM_ROOT,
  "--unshare-pid",
  "--proc",
  "/proc",
  "--die-with-parent",
];
const BWRAP_END = "--";
const BWRAP_ARGS_OPTION = "--args";
const PROBE_SHELL: ShellConfig = { shell: "/bin/sh", args: ["-c"] };
const PROBE_COMMAND = 'cat "$1"; cat "$2"';
const PROBE_NAME = "sh";
const PROBE_PREFIX = ".kanthord-sandbox-probe-";
const PROBE_FILE_MODE = 0o600;
const PROBE_OUTPUT_LIMIT = 65_536;
const NO_OUTPUT = "";

export function sandboxProgram(
  platform: string,
  paths: Readonly<Record<SandboxPlatform, string>> = SANDBOX_PROGRAM_PATHS,
): SandboxProgram | null {
  const known = Object.values(SandboxPlatform).find(
    (candidate) => candidate === platform,
  );
  if (known === undefined) return null;
  const path = paths[known];
  return existsSync(path) ? { platform: known, path } : null;
}

function placeOf(path: string): Place {
  const real = realPlace(path);
  const stat = statSync(real, { throwIfNoEntry: false });
  if (stat === undefined) return { path: real, kind: PlaceKind.Absent };
  return {
    path: real,
    kind: stat.isDirectory() ? PlaceKind.Directory : PlaceKind.File,
  };
}

function uniquePlaces(paths: readonly string[]): Place[] {
  const seen = new Set<string>();
  return paths.map(placeOf).filter((place) => {
    if (seen.has(place.path)) return false;
    seen.add(place.path);
    return true;
  });
}

function shortestFirst(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : 1;
}

function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  let current = dirname(path);
  for (;;) {
    ancestors.push(current);
    const parent = dirname(current);
    if (parent === current) return ancestors;
    current = parent;
  }
}

function uniqueAncestors(paths: readonly string[]): string[] {
  return [...new Set(paths.flatMap(ancestorsOf))].sort(shortestFirst);
}

function ancestorsBetween(outer: string, path: string): string[] {
  return ancestorsOf(path)
    .filter((ancestor) => inside(outer, ancestor))
    .sort(shortestFirst);
}

function openInside(place: Place, openPlaces: readonly string[]): string[] {
  if (place.kind !== PlaceKind.Directory) return [];
  return openPlaces.filter((open) => inside(place.path, open));
}

function sbplPath(path: string): string {
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function sbplRule(action: string, filter: string, path: string): string {
  return `(${action} (${filter} ${sbplPath(path)}))`;
}

export function seatbeltProfile(places: SandboxPlaces): string {
  const added = uniquePlaces(places.addedPlaces);
  const credential = uniquePlaces(places.credentialPlaces);
  const open = [...new Set(places.openPlaces.map(realPlace))];
  const rules = [SEATBELT_VERSION];
  for (const place of added)
    rules.push(sbplRule("deny file-read* file-write*", "subpath", place.path));
  for (const place of added)
    for (const openPlace of openInside(place, open)) {
      rules.push(
        sbplRule("allow file-read* file-write*", "subpath", openPlace),
        ...ancestorsBetween(place.path, openPlace).map((ancestor) =>
          sbplRule("allow file-read-metadata", "literal", ancestor),
        ),
      );
    }
  for (const place of credential)
    rules.push(
      sbplRule(
        "deny file-read* file-write*",
        place.kind === PlaceKind.File ? "literal" : "subpath",
        place.path,
      ),
    );
  rules.push(
    sbplRule(
      "allow file-read* process-exec",
      "subpath",
      join(realPlace(places.piDirectory), BIN_DIRECTORY_NAME),
    ),
  );
  for (const ancestor of uniqueAncestors(
    [...added, ...credential].map((place) => place.path),
  ))
    rules.push(sbplRule("deny file-write*", "literal", ancestor));
  rules.push(SEATBELT_TASK_PORT);
  return rules.join("");
}

function mountOf(place: Place): string[] {
  return place.kind === PlaceKind.File
    ? ["--ro-bind", NULL_DEVICE, place.path]
    : ["--tmpfs", place.path];
}

function bindOf(path: string): string[] {
  return ["--bind", path, path];
}

function hiddenBy(
  place: Place,
  index: number,
  places: readonly Place[],
): boolean {
  return places.some(
    (other, otherIndex) =>
      inside(other.path, place.path) &&
      (other.path !== place.path || otherIndex < index),
  );
}

export function bwrapArguments(places: SandboxPlaces): string[] {
  const addedPresent = uniquePlaces(places.addedPlaces).filter(
    (place) => place.kind !== PlaceKind.Absent,
  );
  const credentialPresent = uniquePlaces(places.credentialPlaces).filter(
    (place) => place.kind !== PlaceKind.Absent,
  );
  const present = [...addedPresent, ...credentialPresent];
  const outermost = present.filter(
    (place, index) => !hiddenBy(place, index, present),
  );
  const added = addedPresent.filter((place) => outermost.includes(place));
  const credential = credentialPresent.filter((place) =>
    outermost.includes(place),
  );
  const open = [...new Set(places.openPlaces.map(realPlace))];
  const mounted = [...added, ...credential].map((place) => place.path);
  const ancestors = uniqueAncestors(mounted).filter(
    (ancestor) =>
      ancestor !== FILE_SYSTEM_ROOT &&
      !mounted.some((place) => inside(place, ancestor)),
  );
  const piBin = join(realPlace(places.piDirectory), BIN_DIRECTORY_NAME);
  const tmpfsPlaces = [...added, ...credential].filter(
    (place) => place.kind === PlaceKind.Directory,
  );
  return [
    ...BWRAP_BASE,
    ...ancestors.flatMap(bindOf),
    ...added.flatMap(mountOf),
    ...added.flatMap((place) => openInside(place, open)).flatMap(bindOf),
    ...credential.flatMap(mountOf),
    "--ro-bind",
    piBin,
    piBin,
    ...tmpfsPlaces.flatMap((place) => ["--remount-ro", place.path]),
    BWRAP_END,
  ];
}

export function sandboxedShell(
  program: SandboxProgram,
  places: SandboxPlaces,
  shell: ShellConfig,
): ShellConfig {
  if (program.platform === SandboxPlatform.Linux)
    return {
      ...shell,
      shell: program.path,
      args: [
        BWRAP_ARGS_OPTION,
        String(ARGS_DESCRIPTOR),
        shell.shell,
        ...shell.args,
      ],
      descriptorArgs: bwrapArguments(places),
    };
  return {
    ...shell,
    shell: program.path,
    args: [
      SEATBELT_PROFILE_OPTION,
      seatbeltProfile(places),
      shell.shell,
      ...shell.args,
    ],
  };
}

function commandOutput(
  shell: ShellConfig,
  args: readonly string[],
  input: SandboxProbeInput,
): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(shell.shell, args, {
      env: input.env,
      timeout: input.timeoutMs,
      stdio: shellStdio(shell),
    });
    sendDescriptorArgs(child, shell);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stderr?.resume();
    child.stdout?.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > PROBE_OUTPUT_LIMIT) child.kill();
    });
    child.on("error", () => resolve(NO_OUTPUT));
    child.on("close", () =>
      resolve(
        child.killed ? NO_OUTPUT : Buffer.concat(chunks).toString("utf8"),
      ),
    );
  });
}

function writeProbeFile(directory: string, token: string): string {
  const file = join(directory, `${PROBE_PREFIX}${randomUUID()}`);
  writeFileSync(file, token, { mode: PROBE_FILE_MODE, flag: "wx" });
  return file;
}

export async function probeSandbox(input: SandboxProbeInput): Promise<boolean> {
  if (input.tmpDirectory === undefined) return false;
  const deniedToken = randomUUID();
  const openToken = randomUUID();
  const files: string[] = [];
  try {
    files.push(writeProbeFile(input.places.piDirectory, deniedToken));
    files.push(writeProbeFile(input.tmpDirectory, openToken));
    const shell = sandboxedShell(input.program, input.places, PROBE_SHELL);
    const [deniedFile, openFile] = files;
    const output = await commandOutput(
      shell,
      [...shell.args, PROBE_COMMAND, PROBE_NAME, openFile!, deniedFile!],
      input,
    );
    return output.includes(openToken) && !output.includes(deniedToken);
  } catch {
    return false;
  } finally {
    for (const file of files) rmSync(file, { force: true });
  }
}
