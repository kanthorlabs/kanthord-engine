import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import type {
  ExtensionAPI,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { temporary } from "../../kernel/test-support.ts";
import { deniedPlaces } from "./denied-places.ts";

type Handler = (event: ToolCallEvent) => unknown;

const DARWIN = "darwin";
const LINUX = "linux";
const DATA_VOLUME = "/System/Volumes/Data";
const PROC_ROOT = "/proc/self/root";
const ONE_HANDLER = 1;
const FILE_TOOLS = ["read", "edit", "write", "grep", "find", "ls"];

interface Fixture {
  root: string;
  workspace: string;
  credential: string;
  absent: string;
  held: string;
  heldOpen: string;
  call: (toolName: string, input: Record<string, unknown>) => unknown;
}

function blockText(path: string): unknown {
  return {
    block: true,
    reason: `The path ${path} is a denied place of this session.`,
  };
}

function fixture(t: TestContext): Fixture {
  const root = realpathSync(temporary(t));
  const workspace = join(root, "w");
  const credential = join(root, "cred");
  const absent = join(root, "absent-cred");
  const held = join(root, "held");
  const heldOpen = join(held, "work", "open");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(credential);
  mkdirSync(heldOpen, { recursive: true });
  writeFileSync(join(credential, "cli.yaml"), "token");
  writeFileSync(join(held, "held.txt"), "held");
  writeFileSync(join(heldOpen, "note.md"), "note");
  writeFileSync(join(workspace, "README.md"), "readme");
  symlinkSync(credential, join(workspace, "link"));
  const handlers: Handler[] = [];
  const extension = deniedPlaces({
    cwd: workspace,
    credentialPlaces: [credential, absent],
    addedPlaces: [held],
    openPlaces: [workspace, heldOpen],
  }) as (pi: ExtensionAPI) => void;
  extension({
    on: (_name: string, handler: Handler) => handlers.push(handler),
  } as unknown as ExtensionAPI);
  assert.equal(handlers.length, ONE_HANDLER);
  const call = (toolName: string, input: Record<string, unknown>) =>
    handlers[0]!({
      type: "tool_call",
      toolCallId: "call",
      toolName,
      input,
    } as unknown as ToolCallEvent);
  return { root, workspace, credential, absent, held, heldOpen, call };
}

test("L3-U16: a path inside a credential place is blocked through each spelling", (t) => {
  const f = fixture(t);
  for (const tool of FILE_TOOLS)
    for (const path of [
      join(f.credential, "cli.yaml"),
      f.credential,
      "link/cli.yaml",
      "link",
      "../cred/cli.yaml",
      "src/../../cred/cli.yaml",
      join(f.credential, "absent.txt"),
      `@${join(f.credential, "cli.yaml")}`,
      pathToFileURL(join(f.credential, "cli.yaml")).href,
    ])
      assert.deepEqual(f.call(tool, { path }), blockText(path), path);
});

test("L3-U16: a path through ~ into a credential place is blocked", (t) => {
  const f = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = f.root;
  t.after(() => {
    process.env.HOME = home;
  });
  for (const path of ["~/cred/cli.yaml", "~/cred"])
    assert.deepEqual(f.call("read", { path }), blockText(path));
});

test("L3-U16: each candidate form of the path resolution reaches a credential place", (t) => {
  const f = fixture(t);
  const forms = [
    { name: "a\u202FAM. b", given: "a AM. b" },
    { name: "q\u2019s", given: "q's" },
    { name: "x y", given: "x\u00A0y" },
  ];
  for (const form of forms) {
    symlinkSync(f.credential, join(f.workspace, form.name));
    const path = `${form.given}/cli.yaml`;
    assert.deepEqual(f.call("read", { path }), blockText(path), form.given);
  }
});

test("L3-U16: a path inside an absent credential place is blocked", (t) => {
  const f = fixture(t);
  for (const path of [f.absent, join(f.absent, "deep", "file.txt")])
    assert.deepEqual(f.call("write", { path }), blockText(path));
  assert.equal(existsSync(f.absent), false);
});

test("L3-U16: on macOS the upper-case form and the data volume form are blocked", (t) => {
  const f = fixture(t);
  if (process.platform !== DARWIN) {
    t.skip("macOS only");
    return;
  }
  const file = join(f.credential, "cli.yaml");
  const upper = file.toUpperCase();
  const forms = [`${DATA_VOLUME}${file}`];
  if (existsSync(upper)) forms.push(upper);
  for (const path of forms)
    assert.deepEqual(f.call("read", { path }), blockText(path), path);
});

test("L3-U16: on Linux the form under /proc/self/root is blocked", (t) => {
  const f = fixture(t);
  if (process.platform !== LINUX) {
    t.skip("Linux only");
    return;
  }
  const path = `${PROC_ROOT}${join(f.credential, "cli.yaml")}`;
  assert.deepEqual(f.call("read", { path }), blockText(path));
});

test("L3-U16: a path inside an added place is blocked, and one inside an open place inside it passes", (t) => {
  const f = fixture(t);
  for (const path of [join(f.held, "held.txt"), f.held, join(f.held, "work")])
    assert.deepEqual(f.call("read", { path }), blockText(path), path);
  for (const path of [
    join(f.heldOpen, "note.md"),
    f.heldOpen,
    join(f.heldOpen, "new.md"),
  ])
    assert.equal(f.call("write", { path }), undefined, path);
});

test("L3-U16: grep and find on an ancestor of a denied place are blocked, and ls there passes", (t) => {
  const f = fixture(t);
  for (const tool of ["grep", "find"])
    for (const path of [f.root, "..", "/"])
      assert.deepEqual(f.call(tool, { path }), blockText(path), path);
  for (const path of [f.root, ".."])
    assert.equal(f.call("ls", { path }), undefined, path);
  for (const tool of ["grep", "find"])
    assert.equal(f.call(tool, { path: "src" }), undefined);
});

test("L3-U16: a tool with no catalog entry and an unresolved path are blocked", (t) => {
  const f = fixture(t);
  assert.deepEqual(f.call("unknown_tool", { path: "README.md" }), {
    block: true,
    reason: "The tool unknown_tool has no location rule in this session.",
  });
  symlinkSync(join(f.root, "nowhere"), join(f.workspace, "dangling"));
  for (const path of ["dangling", "dangling/file.txt"])
    assert.deepEqual(f.call("read", { path }), blockText(path), path);
  assert.deepEqual(f.call("read", { path: 7 }), blockText("7"));
});

test("L3-U16: a path outside each denied place passes, bash passes, and the input is frozen", (t) => {
  const f = fixture(t);
  for (const tool of FILE_TOOLS)
    for (const path of ["README.md", "src", ".", join(f.root, "other.txt")])
      assert.equal(f.call(tool, { path }), undefined, `${tool} ${path}`);
  const input = { command: `cat ${join(f.credential, "cli.yaml")}` };
  assert.equal(f.call("bash", input), undefined);
  assert.ok(Object.isFrozen(input));
  assert.equal(f.call("grep", { pattern: "x" }), undefined);
});

test("L3-U16: a hard link to a credential file place is blocked by file identity", (t) => {
  const f = fixture(t);
  const file = join(f.root, "cred-file");
  writeFileSync(file, "token");
  const extension = deniedPlaces({
    cwd: f.workspace,
    credentialPlaces: [file],
    addedPlaces: [],
    openPlaces: [f.workspace],
  }) as (pi: ExtensionAPI) => void;
  const handlers: Handler[] = [];
  extension({
    on: (_name: string, handler: Handler) => handlers.push(handler),
  } as unknown as ExtensionAPI);
  linkSync(file, join(f.workspace, "alias.txt"));
  const event = (path: string) =>
    ({
      type: "tool_call",
      toolCallId: "call",
      toolName: "read",
      input: { path },
    }) as unknown as ToolCallEvent;
  assert.deepEqual(handlers[0]!(event("alias.txt")), blockText("alias.txt"));
  assert.equal(handlers[0]!(event("README.md")), undefined);
});

test("L3-U16: a credential file place replaced by a rename stays blocked by text", (t) => {
  const f = fixture(t);
  const file = join(f.root, "cred-file");
  writeFileSync(file, "token");
  const extension = deniedPlaces({
    cwd: f.workspace,
    credentialPlaces: [file],
    addedPlaces: [],
    openPlaces: [f.workspace],
  }) as (pi: ExtensionAPI) => void;
  const handlers: Handler[] = [];
  extension({
    on: (_name: string, handler: Handler) => handlers.push(handler),
  } as unknown as ExtensionAPI);
  const replacement = join(f.root, "cred-file.next");
  writeFileSync(replacement, "refreshed");
  renameSync(replacement, file);
  const event = {
    type: "tool_call",
    toolCallId: "call",
    toolName: "read",
    input: { path: file },
  } as unknown as ToolCallEvent;
  assert.deepEqual(handlers[0]!(event), blockText(file));
});
