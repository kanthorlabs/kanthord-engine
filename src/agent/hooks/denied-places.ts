import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { isString } from "../../kernel/values.ts";
import { BuiltinTool, getToolEntry } from "../catalog.ts";
import {
  candidates,
  inside,
  joinedPath,
  nearestEntry,
  type NearestEntry,
} from "../path-resolution.ts";

export interface ToolPlaces {
  credentialPlaces: readonly string[];
  addedPlaces: readonly string[];
  openPlaces: readonly string[];
}

export interface DeniedPlacesInput extends ToolPlaces {
  cwd: string;
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

interface Place {
  path: string;
  identity: FileIdentity | null;
  ancestors: readonly FileIdentity[];
}

interface Located {
  path: string;
  entry: FileIdentity | null;
  chain: readonly FileIdentity[];
}

interface AddedPlace {
  place: Place;
  open: readonly Place[];
}

interface PlaceRules {
  cwd: string;
  credential: readonly Place[];
  added: readonly AddedPlace[];
}

const TREE_WALKERS: ReadonlySet<string> = new Set([
  BuiltinTool.Grep,
  BuiltinTool.Find,
]);

function identityOf(path: string): FileIdentity | null {
  try {
    const stat = statSync(path, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function chainOf(start: string): FileIdentity[] | null {
  const chain: FileIdentity[] = [];
  let current = start;
  for (;;) {
    const identity = identityOf(current);
    if (identity === null) return null;
    chain.push(identity);
    const parent = dirname(current);
    if (parent === current) return chain;
    current = parent;
  }
}

function ancestorsOf(nearest: NearestEntry): FileIdentity[] {
  if (nearest.rest.length) return chainOf(nearest.entry) ?? [];
  const parent = dirname(nearest.entry);
  return parent === nearest.entry ? [] : (chainOf(parent) ?? []);
}

function placeOf(path: string): Place {
  const nearest = nearestEntry(path);
  if (nearest === null)
    return { path: resolve(path), identity: null, ancestors: [] };
  return {
    path: joinedPath(nearest),
    identity: nearest.rest.length ? null : identityOf(nearest.entry),
    ancestors: ancestorsOf(nearest),
  };
}

function locate(path: string): Located | null {
  const nearest = nearestEntry(path);
  if (nearest === null) return null;
  const chain = chainOf(nearest.entry);
  if (chain === null) return null;
  return {
    path: joinedPath(nearest),
    entry: nearest.rest.length ? null : (chain[0] ?? null),
    chain,
  };
}

function reaches(place: Place, located: Located): boolean {
  const { identity } = place;
  return (
    inside(place.path, located.path) ||
    (identity !== null && located.chain.some((id) => sameFile(id, identity)))
  );
}

function holds(located: Located, place: Place): boolean {
  const { entry } = located;
  return (
    (located.path !== place.path && inside(located.path, place.path)) ||
    (entry !== null && place.ancestors.some((id) => sameFile(id, entry)))
  );
}

function openInside(added: Place, open: readonly Place[]): Place[] {
  return open.filter((place) => {
    const located = locate(place.path);
    return located !== null && reaches(added, located);
  });
}

function deniedAt(rules: PlaceRules, located: Located): boolean {
  if (rules.credential.some((place) => reaches(place, located))) return true;
  return rules.added.some(
    ({ place, open }) =>
      reaches(place, located) &&
      !open.some((opening) => reaches(opening, located)),
  );
}

function walksDenied(rules: PlaceRules, located: Located): boolean {
  return [...rules.credential, ...rules.added.map(({ place }) => place)].some(
    (place) => holds(located, place),
  );
}

function denied(rules: PlaceRules, toolName: string, path: string): boolean {
  const targets = candidates(rules.cwd, path);
  if (targets === null) return true;
  return targets.some((target) => {
    const located = locate(target);
    if (located === null) return true;
    if (deniedAt(rules, located)) return true;
    return TREE_WALKERS.has(toolName) && walksDenied(rules, located);
  });
}

function rulesOf(input: DeniedPlacesInput): PlaceRules {
  const open = input.openPlaces.map(placeOf);
  return {
    cwd: input.cwd,
    credential: input.credentialPlaces.map(placeOf),
    added: input.addedPlaces.map(placeOf).map((place) => ({
      place,
      open: openInside(place, open),
    })),
  };
}

export function deniedPlaces(input: DeniedPlacesInput): InlineExtension {
  assert.ok(isAbsolute(input.cwd));
  const rules = rulesOf(input);
  return (pi) => {
    pi.on("tool_call", (event) => {
      const entry = getToolEntry(event.toolName);
      if (!entry)
        return {
          block: true,
          reason: `The tool ${event.toolName} has no location rule in this session.`,
        };
      const input = event.input as Record<string, unknown>;
      const refused = entry.locations
        .map((field) => input[field])
        .find(
          (value) =>
            value !== undefined &&
            (!isString(value) || denied(rules, event.toolName, value)),
        );
      if (refused === undefined) {
        Object.freeze(input);
        return undefined;
      }
      return {
        block: true,
        reason: `The path ${String(refused)} is a denied place of this session.`,
      };
    });
  };
}
