import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

const HOME_PREFIX = "~";
const HOME_DIRECTORY_PREFIX = "~/";
const REFERENCE_PREFIX = "@";
const FILE_URL = /^file:\/\//;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const PLAIN_SPACE = " ";
const MERIDIEM_SUFFIX = / (AM|PM)\./gi;
const NARROW_NO_BREAK_SPACE = "\u202F";
const STRAIGHT_QUOTE = /'/g;
const CURLY_QUOTE = "\u2019";
const DECOMPOSED_FORM = "NFD";
const PARENT_SEGMENT = "..";
const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
const NO_RELATIVE = "";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? String(error.code)
    : undefined;
}

function dangling(path: string): boolean {
  try {
    return (
      lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false
    );
  } catch (error) {
    return !ABSENT_CODES.has(errorCode(error) ?? "");
  }
}

export interface NearestEntry {
  entry: string;
  rest: readonly string[];
}

export function nearestEntry(path: string): NearestEntry | null {
  const absent: string[] = [];
  let current = path;
  for (;;) {
    try {
      return { entry: realpathSync(current), rest: absent.toReversed() };
    } catch (error) {
      if (!ABSENT_CODES.has(errorCode(error) ?? "")) return null;
    }
    if (dangling(current)) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    absent.push(basename(current));
    current = parent;
  }
}

export function joinedPath(nearest: NearestEntry): string {
  return join(nearest.entry, ...nearest.rest);
}

export function resolveNearest(path: string): string | null {
  const nearest = nearestEntry(path);
  return nearest === null ? null : joinedPath(nearest);
}

export function realPlace(path: string): string {
  const absolute = resolve(path);
  return resolveNearest(absolute) ?? absolute;
}

export function inside(root: string, path: string): boolean {
  const from = relative(root, path);
  return (
    from === NO_RELATIVE ||
    (from !== PARENT_SEGMENT &&
      !from.startsWith(PARENT_SEGMENT + sep) &&
      !isAbsolute(from))
  );
}

function expanded(path: string): string {
  const spaced = path.replace(UNICODE_SPACES, PLAIN_SPACE);
  const named = spaced.startsWith(REFERENCE_PREFIX)
    ? spaced.slice(REFERENCE_PREFIX.length)
    : spaced;
  if (named === HOME_PREFIX) return homedir();
  if (named.startsWith(HOME_DIRECTORY_PREFIX))
    return join(homedir(), named.slice(HOME_DIRECTORY_PREFIX.length));
  return FILE_URL.test(named) ? fileURLToPath(named) : named;
}

export function candidates(cwd: string, path: string): string[] | null {
  let target: string;
  try {
    target = resolve(cwd, expanded(path));
  } catch {
    return null;
  }
  const decomposed = target.normalize(DECOMPOSED_FORM);
  return [
    ...new Set([
      target,
      target.replace(MERIDIEM_SUFFIX, `${NARROW_NO_BREAK_SPACE}$1.`),
      decomposed,
      target.replace(STRAIGHT_QUOTE, CURLY_QUOTE),
      decomposed.replace(STRAIGHT_QUOTE, CURLY_QUOTE),
    ]),
  ];
}
