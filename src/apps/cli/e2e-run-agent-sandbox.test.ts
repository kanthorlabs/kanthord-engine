import assert from "node:assert/strict";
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
