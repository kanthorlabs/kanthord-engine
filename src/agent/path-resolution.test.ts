import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { temporary } from "../kernel/test-support.ts";
import {
  candidates,
  inside,
  nearestEntry,
  realPlace,
  resolveNearest,
} from "./path-resolution.ts";

test("the nearest entry is the real path of the nearest existing ancestor, and the rest is kept", (t) => {
  const root = realpathSync(temporary(t));
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "link"));
  assert.deepEqual(nearestEntry(join(root, "link", "a", "b")), {
    entry: join(root, "real"),
    rest: ["a", "b"],
  });
  assert.equal(
    resolveNearest(join(root, "link", "a")),
    join(root, "real", "a"),
  );
});

test("a dangling symbolic link does not resolve, and realPlace keeps the absolute path", (t) => {
  const root = realpathSync(temporary(t));
  symlinkSync(join(root, "nowhere"), join(root, "dangling"));
  assert.equal(resolveNearest(join(root, "dangling", "x")), null);
  assert.equal(
    realPlace(join(root, "dangling", "x")),
    join(root, "dangling", "x"),
  );
});

test("inside holds for the root itself and a path below it, not for a sibling with the same prefix", () => {
  assert.ok(inside("/a/b", "/a/b"));
  assert.ok(inside("/a/b", "/a/b/c"));
  assert.ok(!inside("/a/b", "/a/bc"));
  assert.ok(!inside("/a/b", "/a"));
});

test("the candidates of a path hold each spelling form once", () => {
  assert.deepEqual(candidates("/w", "@x AM. q's"), [
    "/w/x AM. q's",
    "/w/x\u202FAM. q's",
    "/w/x AM. q\u2019s",
  ]);
  assert.deepEqual(candidates("/w", "file:///etc/hosts"), ["/etc/hosts"]);
});
