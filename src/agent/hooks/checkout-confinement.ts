import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { isString } from "../../kernel/values.ts";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { getToolEntry } from "../catalog.ts";
import { candidates, inside, resolveNearest } from "../path-resolution.ts";

export interface Confinement {
  cwd: string;
  roots: readonly string[];
}

function leaves(confinement: Confinement, path: string): boolean {
  const targets = candidates(confinement.cwd, path);
  if (targets === null) return true;
  const roots = confinement.roots
    .map(resolveNearest)
    .filter((root) => root !== null);
  return targets.some((target) => {
    const resolved = resolveNearest(target);
    return resolved === null || !roots.some((root) => inside(root, resolved));
  });
}

export function checkoutConfinement(confinement: Confinement): InlineExtension {
  assert.ok(isAbsolute(confinement.cwd));
  assert.ok(confinement.roots.length);
  assert.ok(confinement.roots.every((root) => isAbsolute(root)));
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
            (!isString(value) || leaves(confinement, value)),
        );
      if (refused === undefined) {
        Object.freeze(input);
        return undefined;
      }
      return {
        block: true,
        reason: `The path ${String(refused)} is outside the checkout. Use a relative path inside the checkout.`,
      };
    });
  };
}
