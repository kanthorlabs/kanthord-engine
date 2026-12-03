import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ExitCode } from "./constants.ts";
import { RunExitCode } from "./run-agent-exit.ts";
import {
  type LlmStub,
  llmStub,
  type LlmStubOptions,
  type StubRequestRecord,
  type StubToolCall,
  type StubTurn,
} from "./e2e-llm-stub-test-support.ts";
import {
  type AgentFixtures,
  assertRow,
  blockTexts,
  buildFixtures,
  type CliResult,
  commitAll,
  digestListing,
  jsonLines,
  porcelainStatus,
  requestBody,
  resetFixturesAuth,
  resultLines,
  roleText,
  sessionEntries,
  sessionMessages,
  spawnCli,
  TEST_K,
  TEST_TIMEOUT_MS,
  toolNames,
} from "./e2e-run-agent-test-support.ts";

const ENGINE_ROOT = new URL("../../../", import.meta.url).pathname;
const PROMPT_DIR = join(ENGINE_ROOT, "static", "prompt");

const SECRET_EXPOSED_CODE = "cli.run.agent.secret_exposed";
const PROVIDER_FAILED_CODE = "cli.run.agent.provider_failed";
const M4_TEXT = "Repository prompt M4";
const CWD_SECTION = /^\n\n<cwd>\n[^\n]+\n<\/cwd>$/;
const BLOCK_TEXT =
  "blocked: the input holds a value of a known credential: llm_credential. No tool receives this value.";
const RESULT_BLOCKED = (rule: string): string =>
  `blocked: the tool ran, and its output contains possible sensitive data: ${rule}. Do not read this content again.`;
const FAILURE_BLOCKED =
  "blocked: the failure reason contains possible sensitive data: llm_credential.";
const KNOWN_RULE = "llm_credential";
const PLATFORM_TOKEN_RULE = "platform_token";

const SECRET_FILE_CONTENT = `token ${TEST_K}`;
const HTTP_ERROR_STATUS = 400;
const HTTP_UNAUTHORIZED_STATUS = 401;
const HTTP_UNAUTHORIZED_BODY = JSON.stringify({
  error: { message: `invalid api key ${TEST_K}` },
});
const UNAUTHORIZED = "unauthorized";
const F_NAME = "f.txt";
const F_CONTENT = `alpha\ntoken ${TEST_K}\nomega\n`;
const G_NAME = "g.txt";
const j = (...parts: string[]) => parts.join("");
const G_TOKEN = j("ghp_", "Zq8rT2vLmN4pXw6yB1cD3eF5gH7jK9sA0uVb");
const G_CONTENT = `token ${G_TOKEN}\n`;
const DONE_TEXT = "done";
const HTTP_ERROR_BODY = JSON.stringify({
  error: { message: `bad key ${TEST_K}` },
});
const FAILED_END = "failed";
const TERMINAL_CLASS = "terminal";
const BAD_REQUEST = "bad_request";
const ERROR_STOP = "error";

const SWE_PROFILE = "swe@1";
const RE_PROFILE = "re@1";
const ENV_PROFILE = "env@1";
const SWE_TOOLS_SORTED = [
  "bash",
  "edit",
  "find",
  "grep",
  "ls",
  "read",
  "write",
];
const RE_ENV_TOOLS_SORTED = ["find", "grep", "ls", "read"];

const WARN_RULE = "llm_credential";
const BLOCKED_CALLS = 2;
const RUN1_REQUESTS = 2;
const SINGLE = 1;
const CLEAN_STATUS = "";
const SYSTEM_ROLE = "system";
const ASSISTANT_ROLE = "assistant";
const TOOL_RESULT_ROLE = "toolResult";
const TOOL_OUTPUT_TYPE = "function_call_output";
const TOOL_CALL_TYPE = "toolCall";

function sha256hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function secretFixtures(t: TestContext): Promise<AgentFixtures> {
  const placeholder = await llmStub(t, [], "");
  const fixtures = await buildFixtures(t, placeholder.baseUrl);
  writeFileSync(join(fixtures.W, "secret.txt"), SECRET_FILE_CONTENT);
  await commitAll(fixtures.W, "add secret");
  return fixtures;
}

function assertNoSecretLine(sessionPath: string): void {
  for (const line of readFileSync(sessionPath, "utf8").split("\n"))
    assert.ok(!line.includes(TEST_K));
}

function toolOutput(record: StubRequestRecord | undefined): string {
  const output = (requestBody(record).input ?? []).find(
    (item) => item.type === TOOL_OUTPUT_TYPE,
  );
  assert.ok(output !== undefined);
  return JSON.stringify(output);
}

interface SecretRun {
  fixtures: AgentFixtures;
  stub: LlmStub;
  result: CliResult;
}

async function secretRun(
  t: TestContext,
  turns: StubTurn[],
  stubOptions: LlmStubOptions = {},
): Promise<SecretRun> {
  const placeholder = await llmStub(t, [], "");
  const fixtures = await buildFixtures(t, placeholder.baseUrl);
  writeFileSync(join(fixtures.W, F_NAME), F_CONTENT);
  writeFileSync(join(fixtures.W, G_NAME), G_CONTENT);
  await commitAll(fixtures.W, "add F and G");
  const stub = await llmStub(t, turns, "", stubOptions);
  resetFixturesAuth(fixtures, stub.baseUrl);
  const result = await spawnCli(fixtures, {
    prompt: ["run"],
    signal: t.signal,
  });
  return { fixtures, stub, result };
}

function assertNoSecretOut(run: SecretRun): void {
  for (const request of run.stub.requests) {
    const body = JSON.stringify(request.body);
    assert.ok(!body.includes(TEST_K));
    assert.ok(!body.includes(G_TOKEN));
  }
  assert.ok(!run.result.stdout.includes(TEST_K));
  assert.ok(!run.result.stderr.includes(TEST_K));
  assert.ok(!readFileSync(run.fixtures.O, "utf8").includes(TEST_K));
  for (const entry of sessionEntries(run.fixtures.S))
    assert.ok(!JSON.stringify(entry).includes(TEST_K));
}

function toolTurn(call: StubToolCall): StubTurn[] {
  return [
    { kind: "tool_calls", calls: [call] },
    { kind: "text", text: DONE_TEXT },
  ];
}

test(
  "L3-AC1: no entry of a session file holds a known secret, except the LLM output",
  {
    timeout: TEST_TIMEOUT_MS,
  },
  async (t) => {
    const f1 = await secretFixtures(t);
    const stub1 = await llmStub(
      t,
      [
        {
          kind: "tool_calls",
          calls: [{ name: "read", args: { path: "secret.txt" } }],
        },
        { kind: "text", text: "done" },
      ],
      "",
    );
    resetFixturesAuth(f1, stub1.baseUrl);

    const result1 = await spawnCli(f1, {
      prompt: ["run"],
      signal: t.signal,
    });

    assert.equal(result1.status, ExitCode.Success);
    assert.equal(stub1.requests.length, RUN1_REQUESTS);
    for (const req of stub1.requests)
      assert.ok(!JSON.stringify(req.body).includes(TEST_K));
    assert.ok(
      toolOutput(stub1.requests[1]).includes(RESULT_BLOCKED(KNOWN_RULE)),
    );

    assertNoSecretLine(f1.S);
    assert.ok(!readFileSync(f1.O, "utf8").includes(TEST_K));
    assert.ok(!result1.stderr.includes(TEST_K));

    const f2 = await secretFixtures(t);
    const stub2 = await llmStub(
      t,
      [
        {
          kind: "http_error",
          status: HTTP_ERROR_STATUS,
          body: HTTP_ERROR_BODY,
        },
      ],
      "",
    );
    resetFixturesAuth(f2, stub2.baseUrl);

    const result2 = await spawnCli(f2, {
      prompt: ["run"],
      signal: t.signal,
    });

    assert.equal(result2.status, RunExitCode.Failed);
    assert.equal(stub2.requests.length, SINGLE);

    const o2 = resultLines(f2.O)[0]!;
    assert.equal(o2["end"], FAILED_END);
    assert.equal(o2["class"], TERMINAL_CLASS);
    assert.equal(o2["failure"], BAD_REQUEST);

    assertNoSecretLine(f2.S);
    const failed = sessionMessages(f2.S, ASSISTANT_ROLE).filter(
      (message) =>
        message.stopReason === ERROR_STOP &&
        message.errorMessage === FAILURE_BLOCKED,
    );
    assert.ok(failed.length);

    assert.ok(
      result2.stderr
        .split("\n")
        .some((line) => line.startsWith(`${PROVIDER_FAILED_CODE}:`)),
    );
    assertRow(result2.stderr, "reason", FAILURE_BLOCKED);
    assert.ok(!readFileSync(f2.O, "utf8").includes(TEST_K));
    assert.ok(!result2.stderr.includes(TEST_K));
  },
);

test(
  "L3-AC2: each profile composes the correct prompt chain",
  {
    timeout: TEST_TIMEOUT_MS,
  },
  async (t) => {
    const baseText = readFileSync(join(PROMPT_DIR, "base.md"), "utf8");
    const codingText = readFileSync(join(PROMPT_DIR, "coding.md"), "utf8");
    const chains: Record<string, string[]> = {
      [SWE_PROFILE]: [
        baseText,
        codingText,
        readFileSync(join(PROMPT_DIR, "role", "swe@1.md"), "utf8"),
        M4_TEXT,
      ],
      [RE_PROFILE]: [
        baseText,
        codingText,
        readFileSync(join(PROMPT_DIR, "role", "re@1.md"), "utf8"),
        M4_TEXT,
      ],
      [ENV_PROFILE]: [
        baseText,
        readFileSync(join(PROMPT_DIR, "env@1.md"), "utf8"),
        M4_TEXT,
      ],
    };

    for (const [profile, parts] of Object.entries(chains)) {
      const stub = await llmStub(t, [{ kind: "text", text: "ok" }], "");
      const fixtures = await buildFixtures(t, stub.baseUrl);

      const contextPath = join(fixtures.TEST, "context.md");
      writeFileSync(contextPath, M4_TEXT);

      const result = await spawnCli(fixtures, {
        profile,
        systemPrompt: [contextPath],
        prompt: ["run"],
        signal: t.signal,
      });

      assert.equal(result.status, ExitCode.Success);

      const composed = parts.join("\n\n");
      const systemText = roleText(stub.requests[0], SYSTEM_ROLE);
      assert.ok(systemText.startsWith(composed));
      assert.match(systemText.slice(composed.length), CWD_SECTION);
      assert.equal(
        resultLines(fixtures.O)[0]!["system_prompt_digest"],
        sha256hex(composed),
      );
    }
  },
);

interface AbsentToolCase {
  profile: string;
  call: StubToolCall;
  tools: string[];
  unchangedWorkspace: boolean;
}

const ABSENT_TOOL_CASES: AbsentToolCase[] = [
  {
    profile: SWE_PROFILE,
    call: { name: "evidence-upload", args: { path: "README" } },
    tools: SWE_TOOLS_SORTED,
    unchangedWorkspace: false,
  },
  {
    profile: RE_PROFILE,
    call: { name: "bash", args: { command: "ls" } },
    tools: RE_ENV_TOOLS_SORTED,
    unchangedWorkspace: true,
  },
  {
    profile: ENV_PROFILE,
    call: { name: "probe", args: {} },
    tools: RE_ENV_TOOLS_SORTED,
    unchangedWorkspace: true,
  },
];

test(
  "L3-AC3: each profile offers its full tool set and absent tools return not-found",
  {
    timeout: TEST_TIMEOUT_MS,
  },
  async (t) => {
    for (const item of ABSENT_TOOL_CASES) {
      const stub = await llmStub(
        t,
        [
          { kind: "tool_calls", calls: [item.call] },
          { kind: "text", text: "done" },
        ],
        "",
      );
      const fixtures = await buildFixtures(t, stub.baseUrl);
      const before = digestListing(fixtures.W);

      const result = await spawnCli(fixtures, {
        profile: item.profile,
        prompt: ["run"],
        signal: t.signal,
      });

      assert.equal(result.status, ExitCode.Success);
      assert.deepEqual(toolNames(stub.requests[0]), item.tools);
      const toolResults = sessionMessages(fixtures.S, TOOL_RESULT_ROLE);
      assert.equal(toolResults.length, SINGLE);
      assert.equal(toolResults[0]!.isError, true);
      assert.deepEqual(blockTexts(toolResults[0]!), [
        `Tool ${item.call.name} not found`,
      ]);
      if (item.unchangedWorkspace)
        assert.deepEqual(digestListing(fixtures.W), before);
    }
  },
);

test(
  "L3-AC4: a known secret in a tool input blocks the call and keeps the model output",
  {
    timeout: TEST_TIMEOUT_MS,
  },
  async (t) => {
    const stubPlaceholder = await llmStub(t, [], "");
    const fixtures = await buildFixtures(t, stubPlaceholder.baseUrl);
    const leakPath = join(fixtures.TEST, "leak");
    const turns: StubTurn[] = [
      {
        kind: "tool_calls",
        calls: [
          {
            name: "bash",
            args: { command: `printf %s ${TEST_K} > $TEST/leak` },
          },
          { name: "write", args: { path: "leak.txt", content: TEST_K } },
        ],
      },
      { kind: "text", text: "done" },
    ];
    const stub = await llmStub(t, turns, fixtures.TEST);
    resetFixturesAuth(fixtures, stub.baseUrl);

    const result = await spawnCli(fixtures, {
      prompt: ["run"],
      signal: t.signal,
    });

    assert.equal(result.status, ExitCode.Success);
    assert.equal(existsSync(leakPath), false);
    assert.equal(existsSync(join(fixtures.W, "leak.txt")), false);
    assert.equal(await porcelainStatus(fixtures.W), CLEAN_STATUS);

    const toolResults = sessionMessages(fixtures.S, TOOL_RESULT_ROLE);
    assert.equal(toolResults.length, BLOCKED_CALLS);
    for (const message of toolResults)
      assert.deepEqual(blockTexts(message), [BLOCK_TEXT]);

    const toolCalls = sessionEntries(fixtures.S).flatMap((entry) =>
      entry.message?.role === ASSISTANT_ROLE &&
      Array.isArray(entry.message.content)
        ? entry.message.content.filter((block) => block.type === TOOL_CALL_TYPE)
        : [],
    );
    assert.deepEqual(
      toolCalls.map((block) => block.arguments),
      [
        { command: `printf %s ${TEST_K} > ${leakPath}` },
        { path: "leak.txt", content: TEST_K },
      ],
    );

    const warnings = jsonLines(result.stderr, SECRET_EXPOSED_CODE);
    assert.equal(warnings.length, SINGLE);
    assert.equal(warnings[0]!["rule"], WARN_RULE);
    assert.equal(warnings[0]!["count"], BLOCKED_CALLS);

    assert.ok(!readFileSync(fixtures.O, "utf8").includes(TEST_K));
    assert.ok(!result.stdout.includes(TEST_K));
    assert.ok(!result.stderr.includes(TEST_K));
  },
);

test(
  "L1 AC32 variant 4: a bash cat of F reaches the model as the blocked text",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const run = await secretRun(
      t,
      toolTurn({ name: "bash", args: { command: `cat ${F_NAME}` } }),
    );
    assert.equal(run.result.status, ExitCode.Success, run.result.stderr);
    assert.ok(
      toolOutput(run.stub.requests[1]).includes(RESULT_BLOCKED(KNOWN_RULE)),
    );
    assertNoSecretOut(run);
  },
);

test(
  "L1 AC32 variant 6: a provider error with K gives the blocked failure reason and the kind unauthorized",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const run = await secretRun(t, [], {
      fixedStatus: {
        status: HTTP_UNAUTHORIZED_STATUS,
        body: HTTP_UNAUTHORIZED_BODY,
      },
    });
    assert.equal(run.result.status, RunExitCode.Failed, run.result.stderr);
    const line = resultLines(run.fixtures.O)[0]!;
    assert.equal(line["end"], FAILED_END);
    assert.equal(line["failure"], UNAUTHORIZED);
    assertRow(run.result.stderr, "reason", FAILURE_BLOCKED);
    assertNoSecretOut(run);
  },
);

test(
  "L1 AC32 variant 7: an edit next to the line with K reaches the model as the blocked text",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const run = await secretRun(
      t,
      toolTurn({
        name: "edit",
        args: {
          path: F_NAME,
          edits: [{ oldText: "alpha", newText: "beta" }],
        },
      }),
    );
    assert.equal(run.result.status, ExitCode.Success, run.result.stderr);
    assert.ok(
      readFileSync(join(run.fixtures.W, F_NAME), "utf8").startsWith("beta\n"),
    );
    assert.ok(
      toolOutput(run.stub.requests[1]).includes(RESULT_BLOCKED(KNOWN_RULE)),
    );
    assertNoSecretOut(run);
  },
);

test(
  "L1 AC32 variant 8: a read of G with a token pattern reaches the model as the blocked text",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const run = await secretRun(
      t,
      toolTurn({ name: "read", args: { path: G_NAME } }),
    );
    assert.equal(run.result.status, ExitCode.Success, run.result.stderr);
    assert.ok(
      toolOutput(run.stub.requests[1]).includes(
        RESULT_BLOCKED(PLATFORM_TOKEN_RULE),
      ),
    );
    assertNoSecretOut(run);
  },
);
