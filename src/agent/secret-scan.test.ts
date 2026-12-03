import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findSecret,
  type KnownSecrets,
  sessionSecrets,
} from "./secret-scan.ts";
import {
  findPatternText,
  SENSITIVE_SCAN_MAX_CHARACTERS,
  SensitiveRule,
} from "./sensitive-text.ts";

const j = (...parts: string[]) => parts.join("");
const FIRST = j("Zq8vN3xK", "7pL2mW9rT4yB6cHd");
const SECOND = j("Hb5tR8wQ", "2nM6vX9kL3pJ7sZf");
const AWS_KEY_ID = j("AKIA", "Q3ZT7N2K5W8R4M6P");
const HOME = "/home/builder/projects/engine";
const JWT = j(
  "eyJhbGciOiJIUzI1NiJ9",
  ".eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
);
const NO_SECRETS: KnownSecrets = async () => [];
const LINEAR_SCAN_LIMIT_MS = 5_000;

function source(secrets: string[]) {
  const current = { secrets, fail: false };
  const read: KnownSecrets = async () => {
    if (current.fail) throw new Error("holder unavailable");
    return current.secrets;
  };
  return { current, read };
}

test("L3-U19: findSecret reads the source before each scan and throws above the scan limit", async () => {
  const { current, read } = source([]);
  assert.equal(await findSecret(j("value ", FIRST), read), null);
  current.secrets = [FIRST];
  assert.deepEqual(
    await findSecret(
      { content: [{ type: "text", text: j("value ", FIRST) }] },
      read,
    ),
    { rule: SensitiveRule.LlmCredential },
  );
  assert.deepEqual(
    await findSecret([j("key ", AWS_KEY_ID), j("value ", FIRST)], read),
    { rule: SensitiveRule.LlmCredential },
  );
  assert.deepEqual(await findSecret(j("key ", AWS_KEY_ID), read), {
    rule: SensitiveRule.AwsAccessKeyId,
  });
  assert.deepEqual(await findSecret(j("DB_PASSWORD=", "Hb5tR8wQ2nM6"), read), {
    rule: SensitiveRule.EnvAssignment,
  });
  assert.equal(
    await findSecret(j("DB_PASSWORD=test_", "Hb5tR8wQ2nM6"), read),
    null,
  );
  await assert.rejects(
    findSecret("a".repeat(SENSITIVE_SCAN_MAX_CHARACTERS + 1), read),
    RangeError,
  );
  current.fail = true;
  await assert.rejects(findSecret("no secret", read));
});

test("L3-U19: sessionSecrets keeps a value that the source no longer gives", async () => {
  const { current, read } = source([FIRST]);
  const secrets = sessionSecrets(read);
  const found = { rule: SensitiveRule.LlmCredential };
  assert.deepEqual(await findSecret(j("value ", FIRST), secrets), found);
  current.secrets = [SECOND];
  assert.equal(await findSecret(j("value ", FIRST), read), null);
  assert.deepEqual(await findSecret(j("value ", FIRST), secrets), found);
  assert.deepEqual(await findSecret(j("value ", SECOND), secrets), found);
  current.fail = true;
  await assert.rejects(secrets());
  await assert.rejects(findSecret("no secret", secrets));
});

test("L3-U19: PWD and OLDPWD give no env_assignment finding and a longer name gives one", async () => {
  const directories = [
    j("PWD=", HOME),
    j("OLDPWD=", HOME),
    j("export PWD=", HOME),
    j("env.txt:3:OLDPWD=", HOME),
    j("PWD: ", HOME),
    j("PATH=/usr/bin\nPWD=", HOME, "\nOLDPWD=", HOME, "/src\n"),
  ];
  for (const text of directories) {
    assert.equal(findPatternText(text)[0]?.rule, SensitiveRule.EnvAssignment);
    assert.equal(await findSecret(text, NO_SECRETS), null, text);
  }
  const finding = { rule: SensitiveRule.EnvAssignment };
  for (const name of ["DB_PWD", "XPWD", "MYOLDPWD", "PWD_TOKEN"])
    assert.deepEqual(
      await findSecret(j(name, "=", SECOND), NO_SECRETS),
      finding,
      name,
    );
  assert.deepEqual(
    await findSecret(j("PWD=", HOME, "\nDB_PWD=", SECOND), NO_SECRETS),
    finding,
  );
});

test("regression: the PWD skip hides no finding of another rule in the value", async () => {
  const cases: [string, SensitiveRule][] = [
    [j("PWD=", JWT), SensitiveRule.Jwt],
    [
      j("PWD=/home/user;password=", "Hb5tR8wQ2nM6"),
      SensitiveRule.ConnectionSecret,
    ],
    [j("PWD=API_TOKEN=", "Hb5tR8wQ2nM6vX9k"), SensitiveRule.EnvAssignment],
  ];
  for (const [text, rule] of cases)
    assert.deepEqual(await findSecret(text, NO_SECRETS), { rule }, text);
});

test("L3-U19: a short PWD or OLDPWD at the line start gives no finding and a mid-line PWD gives one", async () => {
  for (const text of [
    "PWD=/app",
    "PWD=/",
    "OLDPWD=/",
    "export PWD=/tmp",
    "  - PWD=/srv",
    j("PATH=/usr/bin\nPWD=/app\nOLDPWD=/work\n"),
  ])
    assert.equal(await findSecret(text, NO_SECRETS), null, text);
  for (const text of [
    j("Server=x;PWD=", "hunter2xx"),
    "cwd PWD=/home/user/project",
    '"PWD=/workspace/project"',
    "pwd=/app",
  ])
    assert.deepEqual(
      await findSecret(text, NO_SECRETS),
      { rule: SensitiveRule.ConnectionSecret },
      text,
    );
  assert.deepEqual(await findSecret(j("PWD=", JWT), NO_SECRETS), {
    rule: SensitiveRule.Jwt,
  });
  for (const text of [
    j("Server=x;Uid=u:1:PWD=", "hunter2xx"),
    j("cwd PWD=", HOME),
    j("echo $PWD; PWD=", HOME),
  ])
    assert.notEqual(await findSecret(text, NO_SECRETS), null, text);
});

test("regression: a long run of spaces before a finding gives the finding in linear time", async () => {
  const text = j(" ".repeat(1_000_000), "API_TOKEN=", "Hb5tR8wQ2nM6vX9k");
  const started = performance.now();
  assert.deepEqual(await findSecret(text, NO_SECRETS), {
    rule: SensitiveRule.EnvAssignment,
  });
  assert.ok(performance.now() - started < LINEAR_SCAN_LIMIT_MS);
});
