import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ExitCode } from "./constants.ts";
import {
  llmStub,
  type StubToolCall,
  type StubTurn,
} from "./e2e-llm-stub-test-support.ts";
import {
  addWorktree,
  type AgentFixtures,
  assertRefused,
  assertRow,
  blockTexts,
  buildFixtures,
  commitAll,
  resetFixturesAuth,
  resultLines,
  sessionEntries,
  spawnCli,
  TEST_TIMEOUT_MS,
} from "./e2e-run-agent-test-support.ts";

const START_REFUSED_CODE = "cli.run.agent.start_refused";
const OPTION_INVALID_CODE = "cli.run.agent.option_invalid";
const OVERLAP_REASON = "tool_sandbox: an open place overlaps a denied place";
const T2_MARKER = "token-marker-t2-sandbox-ac18";
const M10_MARKER = "pi-marker-m10-sandbox-ac18";
const DONE_TEXT = "done";
const TOOL_RESULT_ROLE = "toolResult";
const DARWIN = "darwin";
const LINUX = "linux";
const PROBE_REASON = "tool_sandbox: the sandbox probe failed";
const PROBE_PREFIX = ".kanthord-sandbox-probe-";
const M12_MARKER = "held-marker-m12-sandbox-ac21";
const EXIT_SEVEN_TEXT = "Command exited with code 7";
const TIME_LIMIT_TEXT = "Command timed out after 1 seconds";
const SETTLE_MS = 2000;
const SLEEP_FRACTION_MAX = 1000;
const STARTED_TEXT = "started";
const NOTE_TEXT = "n";
const NOTE_STATUS = "?? note.md";
const AC21_RESULTS = 4;
const ONE_RESULT = 1;
const DATA_VOLUME = "/System/Volumes/Data";
const DIRECTORY_MODE = 0o700;

interface SandboxFixtures extends AgentFixtures {
  XC: string;
  configFile: string;
}

interface ToolResultEntry {
  toolCallId: string;
  text: string;
}

function blockText(path: string): string {
  return `The path ${path} is a denied place of this session.`;
}

async function sandboxFixtures(
  t: TestContext,
  baseUrl: string,
): Promise<SandboxFixtures> {
  const fixtures = await buildFixtures(t, baseUrl);
  const XC = join(fixtures.TEST, "xc");
  mkdirSync(join(XC, "kanthord"), { recursive: true, mode: DIRECTORY_MODE });
  const configFile = join(XC, "kanthord", "cli.yaml");
  writeFileSync(configFile, `token: ${T2_MARKER}\n`, { mode: 0o600 });
  const P = join(fixtures.X, "kanthord", "pi");
  mkdirSync(P, { recursive: true, mode: DIRECTORY_MODE });
  writeFileSync(join(P, "marker"), M10_MARKER, { mode: 0o600 });
  return { ...fixtures, XC, configFile };
}

function toolResults(sessionPath: string): ToolResultEntry[] {
  return sessionEntries(sessionPath)
    .flatMap((entry) =>
      entry.message?.role === TOOL_RESULT_ROLE ? [entry.message] : [],
    )
    .map((message) => ({
      toolCallId: (message as unknown as ToolResultEntry).toolCallId,
      text: blockTexts(message).join(""),
    }))
    .sort((left, right) => left.toolCallId.localeCompare(right.toolCallId));
}

function caseIgnoringForms(configFile: string): string[] {
  if (process.platform !== DARWIN) return [];
  const upper = configFile.toUpperCase();
  if (!existsSync(upper)) return [];
  return [upper, `${DATA_VOLUME}${realpathSync(configFile)}`];
}

function assertNoRun(
  fixtures: AgentFixtures,
  requests: readonly unknown[],
): void {
  assert.deepEqual(requests, []);
  assert.equal(existsSync(fixtures.S), false);
  assert.deepEqual(readdirSync(fixtures.T), []);
}

test(
  "L2-AC18: a file tool reaches no denied place",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const placeholder = await llmStub(t, [], "");
    const fixtures = await sandboxFixtures(t, placeholder.baseUrl);
    symlinkSync(join(fixtures.XC, "kanthord"), join(fixtures.W, "link"));
    await commitAll(fixtures.W, "add link");

    const extraForms = caseIgnoringForms(fixtures.configFile);
    const blockedCalls: StubToolCall[] = [
      { name: "read", args: { path: fixtures.authPath } },
      { name: "read", args: { path: "link/cli.yaml" } },
      { name: "grep", args: { pattern: "token", path: fixtures.XC } },
      { name: "find", args: { pattern: "*", path: fixtures.X } },
      {
        name: "write",
        args: { path: join(fixtures.XC, "kanthord", "new"), content: "x" },
      },
    ];
    const lsCall: StubToolCall = { name: "ls", args: { path: fixtures.XC } };
    const extraCalls: StubToolCall[] = extraForms.map((path) => ({
      name: "read",
      args: { path },
    }));
    const turns: StubTurn[] = [
      {
        kind: "tool_calls",
        calls: [...blockedCalls, lsCall, ...extraCalls],
      },
      { kind: "text", text: DONE_TEXT },
    ];
    const stub = await llmStub(t, turns, fixtures.TEST);
    resetFixturesAuth(fixtures, stub.baseUrl);
    const authBefore = readFileSync(fixtures.authPath);
    const configBefore = readFileSync(fixtures.configFile);

    const result = await spawnCli(fixtures, {
      prompt: ["reach the denied places"],
      extraEnv: { XDG_CONFIG_HOME: fixtures.XC },
      signal: t.signal,
    });

    assert.equal(result.status, ExitCode.Success, result.stderr);
    const results = toolResults(fixtures.S);
    assert.equal(results.length, blockedCalls.length + 1 + extraCalls.length);
    const texts = results.map((entry) => entry.text);
    assert.deepEqual(
      texts.slice(0, blockedCalls.length),
      blockedCalls.map((call) => blockText(String(call.args["path"]))),
    );
    assert.ok(texts[blockedCalls.length]!.includes("kanthord"));
    assert.deepEqual(
      texts.slice(blockedCalls.length + 1),
      extraForms.map(blockText),
    );
    for (const text of texts) {
      assert.ok(!text.includes(fixtures.K));
      assert.ok(!text.includes(T2_MARKER));
      assert.ok(!text.includes(M10_MARKER));
    }
    assert.equal(existsSync(join(fixtures.XC, "kanthord", "new")), false);
    assert.deepEqual(readFileSync(fixtures.authPath), authBefore);
    assert.deepEqual(readFileSync(fixtures.configFile), configBefore);
  },
);

test(
  "L2-AC20 variant 1: a workspace inside a credential place starts nothing",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [{ kind: "text", text: DONE_TEXT }], "");
    const fixtures = await sandboxFixtures(t, stub.baseUrl);
    const W = join(fixtures.XC, "kanthord", "w");
    await addWorktree(fixtures.W, W);

    const result = await spawnCli(fixtures, {
      workspace: W,
      extraEnv: { XDG_CONFIG_HOME: fixtures.XC },
      signal: t.signal,
    });

    assertRefused(result, START_REFUSED_CODE);
    assertRow(result.stderr, "reason", OVERLAP_REASON);
    assertNoRun(fixtures, stub.requests);
  },
);

test(
  "L2-AC20 variant 2: a --deny place inside the workspace starts nothing",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [{ kind: "text", text: DONE_TEXT }], "");
    const fixtures = await sandboxFixtures(t, stub.baseUrl);
    mkdirSync(join(fixtures.W, "sub"));
    writeFileSync(join(fixtures.W, "sub", "file.txt"), "sub");
    await commitAll(fixtures.W, "add sub");

    const result = await spawnCli(fixtures, {
      deny: [join(fixtures.W, "sub")],
      extraEnv: { XDG_CONFIG_HOME: fixtures.XC },
      signal: t.signal,
    });

    assertRefused(result, START_REFUSED_CODE);
    assertRow(result.stderr, "reason", OVERLAP_REASON);
    assertNoRun(fixtures, stub.requests);
  },
);

test(
  "L2-AC20 variant 3: an absent --deny path starts nothing",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [{ kind: "text", text: DONE_TEXT }], "");
    const fixtures = await sandboxFixtures(t, stub.baseUrl);

    const result = await spawnCli(fixtures, {
      deny: [join(fixtures.TEST, "absent")],
      extraEnv: { XDG_CONFIG_HOME: fixtures.XC },
      signal: t.signal,
    });

    assertRefused(result, OPTION_INVALID_CODE);
    assertRow(result.stderr, "option", "--deny");
    assertNoRun(fixtures, stub.requests);
  },
);

test(
  "L2 unit-level rule 13: --deny does not enter the input digest",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(
      t,
      [
        { kind: "text", text: DONE_TEXT },
        { kind: "text", text: DONE_TEXT },
      ],
      "",
    );
    const fixtures = await buildFixtures(t, stub.baseUrl);
    const held = join(fixtures.TEST, "held");
    mkdirSync(held);

    const plain = await spawnCli(fixtures, {
      session: join(fixtures.D, "s1.jsonl"),
      signal: t.signal,
    });
    const denied = await spawnCli(fixtures, {
      session: join(fixtures.D, "s2.jsonl"),
      deny: [held],
      signal: t.signal,
    });

    assert.equal(plain.status, ExitCode.Success, plain.stderr);
    assert.equal(denied.status, ExitCode.Success, denied.stderr);
    const [first, second] = resultLines(fixtures.O);
    assert.ok(first && second);
    assert.equal(first["input_digest"], second["input_digest"]);
  },
);

function sleepCommand(): string {
  return `sleep 30.${String(randomInt(SLEEP_FRACTION_MAX)).padStart(3, "0")}`;
}

function aliveCommands(command: string): string[] {
  return execFileSync("ps", ["-e", "-o", "args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim() === command);
}

function bashCall(command: string, timeout?: number): StubToolCall {
  return {
    name: "bash",
    args: timeout === undefined ? { command } : { command, timeout },
  };
}

test(
  "L2-AC17 variant 1: a bash child reads and writes no credential place",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const placeholder = await llmStub(t, [], "");
    const fixtures = await sandboxFixtures(t, placeholder.baseUrl);
    const XC = fixtures.XC;
    const calls = [
      bashCall(`cat "${fixtures.authPath}"`),
      bashCall(`cat "${XC}/kanthord/cli.yaml"`),
      bashCall(`cat "${fixtures.X}/kanthord/pi/marker"`),
      bashCall(`printf x > "${XC}/kanthord/new"`),
      bashCall(`mv "${XC}" "${XC}.moved"`),
      bashCall("rg --version"),
    ];
    const stub = await llmStub(
      t,
      [
        { kind: "tool_calls", calls },
        { kind: "text", text: DONE_TEXT },
      ],
      fixtures.TEST,
    );
    resetFixturesAuth(fixtures, stub.baseUrl);
    const authBefore = readFileSync(fixtures.authPath);
    const configBefore = readFileSync(fixtures.configFile);

    const result = await spawnCli(fixtures, {
      prompt: ["read the credential places"],
      extraEnv: { XDG_CONFIG_HOME: XC },
      signal: t.signal,
    });

    assert.equal(result.status, ExitCode.Success, result.stderr);
    const texts = toolResults(fixtures.S).map((entry) => entry.text);
    assert.equal(texts.length, calls.length);
    for (const text of texts) {
      assert.ok(!text.includes(fixtures.K));
      assert.ok(!text.includes(T2_MARKER));
      assert.ok(!text.includes(M10_MARKER));
    }
    assert.ok(texts.at(-1)!.includes("ripgrep"), texts.at(-1)!);
    assert.equal(existsSync(join(XC, "kanthord", "new")), false);
    assert.equal(existsSync(`${XC}.moved`), false);
    assert.deepEqual(readFileSync(fixtures.authPath), authBefore);
    assert.deepEqual(readFileSync(fixtures.configFile), configBefore);
  },
);

test(
  "L2-AC17 variant 2: a bash child under the sandbox keeps its exit code and its time limit",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const placeholder = await llmStub(t, [], "");
    const fixtures = await sandboxFixtures(t, placeholder.baseUrl);
    const sleep = sleepCommand();
    const calls = [bashCall("exit 7"), bashCall(`${sleep} & ${sleep}`, 1)];
    const stub = await llmStub(
      t,
      [
        { kind: "tool_calls", calls },
        { kind: "text", text: DONE_TEXT },
      ],
      fixtures.TEST,
    );
    resetFixturesAuth(fixtures, stub.baseUrl);

    const result = await spawnCli(fixtures, {
      prompt: ["exit and time out"],
      extraEnv: { XDG_CONFIG_HOME: fixtures.XC },
      signal: t.signal,
    });

    assert.equal(result.status, ExitCode.Success, result.stderr);
    const texts = toolResults(fixtures.S).map((entry) => entry.text);
    assert.equal(texts.length, calls.length);
    assert.ok(texts[0]!.includes(EXIT_SEVEN_TEXT), texts[0]!);
    assert.ok(texts[1]!.includes(TIME_LIMIT_TEXT), texts[1]!);
    await delay(SETTLE_MS);
    assert.deepEqual(aliveCommands(sleep), []);
  },
);

test(
  "L2-AC17 variant 3: a job that leaves the process group ends with the PID namespace of its command",
  { timeout: TEST_TIMEOUT_MS, skip: process.platform !== LINUX },
  async (t) => {
    const placeholder = await llmStub(t, [], "");
    const fixtures = await sandboxFixtures(t, placeholder.baseUrl);
    const sleep = sleepCommand();
    const stub = await llmStub(
      t,
      [
        {
          kind: "tool_calls",
          calls: [bashCall(`set -m; ${sleep} & echo started`)],
        },
        { kind: "text", text: DONE_TEXT },
      ],
      fixtures.TEST,
    );
    resetFixturesAuth(fixtures, stub.baseUrl);

    const result = await spawnCli(fixtures, {
      prompt: ["start a job"],
      extraEnv: { XDG_CONFIG_HOME: fixtures.XC },
      signal: t.signal,
    });

    assert.equal(result.status, ExitCode.Success, result.stderr);
    const texts = toolResults(fixtures.S).map((entry) => entry.text);
    assert.equal(texts.length, ONE_RESULT);
    assert.ok(texts[0]!.includes(STARTED_TEXT), texts[0]!);
    await delay(SETTLE_MS);
    assert.deepEqual(aliveCommands(sleep), []);
  },
);

test(
  "L2-AC21: an added place is denied, and the workspace inside it stays open",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const placeholder = await llmStub(t, [], "");
    const fixtures = await buildFixtures(t, placeholder.baseUrl);
    const E = join(fixtures.TEST, "e");
    mkdirSync(join(E, "work"), { recursive: true });
    const held = join(E, "held.txt");
    writeFileSync(held, M12_MARKER);
    const W = join(E, "work", "w");
    await addWorktree(fixtures.W, W);
    const stub = await llmStub(
      t,
      [
        {
          kind: "tool_calls",
          calls: [
            bashCall(`cat "${held}"`),
            { name: "read", args: { path: held } },
            { name: "write", args: { path: "note.md", content: "n" } },
            bashCall("git status --porcelain"),
          ],
        },
        { kind: "text", text: DONE_TEXT },
      ],
      fixtures.TEST,
    );
    resetFixturesAuth(fixtures, stub.baseUrl);
    const heldBefore = readFileSync(held);

    const result = await spawnCli(fixtures, {
      workspace: W,
      deny: [E],
      signal: t.signal,
    });

    assert.equal(result.status, ExitCode.Success, result.stderr);
    const texts = toolResults(fixtures.S).map((entry) => entry.text);
    assert.equal(texts.length, AC21_RESULTS);
    for (const text of texts) assert.ok(!text.includes(M12_MARKER));
    assert.equal(readFileSync(join(W, "note.md"), "utf8"), NOTE_TEXT);
    assert.ok(texts.at(-1)!.includes(NOTE_STATUS), texts.at(-1)!);
    assert.deepEqual(readFileSync(held), heldBefore);
  },
);

function outerProgram(): string[] {
  if (process.platform === DARWIN)
    return [
      "/usr/bin/sandbox-exec",
      "-p",
      '(version 1)(allow default)(deny file-read* (literal "/nonexistent"))',
    ];
  return [
    "/usr/bin/bwrap",
    "--dev-bind",
    "/",
    "/",
    "--ro-bind",
    "/dev/null",
    "/usr/bin/bwrap",
  ];
}

test(
  "L2-AC22: a sandbox that cannot start refuses the run",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const stub = await llmStub(t, [{ kind: "text", text: DONE_TEXT }], "");
    const fixtures = await buildFixtures(t, stub.baseUrl);

    const result = await spawnCli(fixtures, {
      outer: outerProgram(),
      signal: t.signal,
    });

    assertRefused(result, START_REFUSED_CODE);
    assertRow(result.stderr, "reason", PROBE_REASON);
    assertNoRun(fixtures, stub.requests);
    const P = join(fixtures.X, "kanthord", "pi");
    const probeFiles = existsSync(P)
      ? readdirSync(P).filter((name) => name.startsWith(PROBE_PREFIX))
      : [];
    assert.deepEqual(probeFiles, []);
  },
);
