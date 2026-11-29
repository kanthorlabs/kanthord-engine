import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Diagnostic } from "../../kernel/errors.ts";
import { temporary } from "../../kernel/test-support.ts";
import {
  checkProxySettings,
  restartArguments,
  restartInStartEnvironment,
  type StartProcess,
} from "./run-agent-start.ts";

const ENV_PROXY = "cli.run.agent.env_proxy";
const FIELD_VARIABLES = "variables";
const FIELD_OPTION = "option";
const NODE_USE_ENV_PROXY_FLAG = "--use-env-proxy";
const NODE_USE_ENV_PROXY_VAR = "NODE_USE_ENV_PROXY";
const NODE_OPTIONS_VAR = "NODE_OPTIONS";

function assertDiagnostic(action: () => unknown, code: string): Diagnostic {
  let result: Diagnostic | undefined;
  assert.throws(action, (e: unknown) => {
    if (!(e instanceof Diagnostic)) return false;
    assert.equal(e.code, code);
    result = e;
    return true;
  });
  return result!;
}

describe("checkProxySettings", () => {
  it("passes with no proxy settings", () => {
    assert.doesNotThrow(() => checkProxySettings({}, []));
  });

  it("refuses NODE_USE_ENV_PROXY set to any value", () => {
    const error = assertDiagnostic(
      () => checkProxySettings({ NODE_USE_ENV_PROXY: "1" }, []),
      ENV_PROXY,
    );
    const row = error.fields.find(([name]) => name === FIELD_VARIABLES);
    assert.equal(row?.[1], NODE_USE_ENV_PROXY_VAR);
  });

  it("refuses NODE_USE_ENV_PROXY set to empty string", () => {
    assertDiagnostic(
      () => checkProxySettings({ NODE_USE_ENV_PROXY: "" }, []),
      ENV_PROXY,
    );
  });

  it("refuses --use-env-proxy in NODE_OPTIONS", () => {
    const error = assertDiagnostic(
      () =>
        checkProxySettings(
          { NODE_OPTIONS: "--max-old-space-size=512 --use-env-proxy" },
          [],
        ),
      ENV_PROXY,
    );
    const row = error.fields.find(([name]) => name === FIELD_VARIABLES);
    assert.equal(row?.[1], NODE_OPTIONS_VAR);
  });

  it("refuses a quoted --use-env-proxy and the = form in NODE_OPTIONS", () => {
    for (const value of [
      '"--use-env-proxy"',
      "--use-env-proxy=true",
      "--max-old-space-size=512  --use-env-proxy",
    ])
      assertDiagnostic(
        () => checkProxySettings({ NODE_OPTIONS: value }, []),
        ENV_PROXY,
      );
  });

  it("refuses the = form of --use-env-proxy in execArgv", () => {
    assertDiagnostic(
      () => checkProxySettings({}, ["--use-env-proxy=true"]),
      ENV_PROXY,
    );
  });

  it("passes when NODE_OPTIONS holds other tokens", () => {
    assert.doesNotThrow(() =>
      checkProxySettings({ NODE_OPTIONS: "--max-old-space-size=512" }, []),
    );
  });

  it("refuses --use-env-proxy in execArgv", () => {
    const error = assertDiagnostic(
      () => checkProxySettings({}, ["--use-env-proxy"]),
      ENV_PROXY,
    );
    const row = error.fields.find(([name]) => name === FIELD_OPTION);
    assert.equal(row?.[1], NODE_USE_ENV_PROXY_FLAG);
  });

  it("refuses NODE_USE_ENV_PROXY before execArgv", () => {
    const error = assertDiagnostic(
      () =>
        checkProxySettings({ NODE_USE_ENV_PROXY: "1" }, ["--use-env-proxy"]),
      ENV_PROXY,
    );
    assert.ok(error.fields.some(([name]) => name === FIELD_VARIABLES));
  });
});

const START_REFUSED = "cli.run.agent.start_refused";
const CANNOT_START_REASON = "start_environment: the process cannot start again";
const NAME_AFTER_RESTART_REASON =
  "start_environment: a name outside the kept names is set after the restart";
const MARKER = "KANTHORD_RUN_AGENT_RESTARTED";
const FIELD_REASON = "reason";
const UNLISTED = "UNLISTED_TOKEN";
const UNLISTED_VALUE = "M33MarkerForRuleFifteen";
const ENTRY = "/engine/bin/kanthord.mjs";
const USER_ARGUMENTS = ["run", "agent", "swe@1", "--model", "p/m:off"];
const NODE_OPTION = "--max-old-space-size=512";
const KEPT_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/u",
  TMPDIR: "/tmp/u",
  XDG_STATE_HOME: "/state/u",
};
const MAC_ENCODING = { __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0" };
const NON_EXECUTABLE_MODE = 0o600;

interface ExecveCall {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

interface FakeStart {
  start: StartProcess;
  calls: ExecveCall[];
}

function fakeStart(overrides: Partial<StartProcess> = {}): FakeStart {
  const calls: ExecveCall[] = [];
  const start: StartProcess = {
    env: { ...KEPT_ENV },
    argv: [process.execPath, ENTRY, ...USER_ARGUMENTS],
    execArgv: [NODE_OPTION],
    execPath: process.execPath,
    singleExecutable: false,
    execve: ((
      file: string,
      args: readonly string[],
      env: NodeJS.ProcessEnv,
    ) => {
      calls.push({ file, args, env });
    }) as StartProcess["execve"],
    ...overrides,
  };
  return { start, calls };
}

function assertStartRefused(action: () => unknown, reason: string): void {
  const error = assertDiagnostic(action, START_REFUSED);
  const row = error.fields.find(([name]) => name === FIELD_REASON);
  assert.equal(row?.[1], reason);
  assert.ok(!error.message.includes(UNLISTED_VALUE));
  assert.ok(
    !error.fields.some(([, value]) => String(value).includes(UNLISTED_VALUE)),
  );
}

describe("L2 unit-level rule 15: the restart step", () => {
  it("gives a single executable its path and the user arguments, with no Node option", () => {
    const { start } = fakeStart({
      singleExecutable: true,
      argv: [process.execPath, process.execPath, ...USER_ARGUMENTS],
    });
    assert.deepEqual(restartArguments(start), [
      process.execPath,
      ...USER_ARGUMENTS,
    ]);
  });

  it("gives a script the Node options, the entry script and the user arguments", () => {
    const { start } = fakeStart();
    assert.deepEqual(restartArguments(start), [
      process.execPath,
      NODE_OPTION,
      ENTRY,
      ...USER_ARGUMENTS,
    ]);
  });

  it("continues with no call for an environment of kept names", () => {
    for (const env of [
      { ...KEPT_ENV },
      { ...KEPT_ENV, ...MAC_ENCODING },
      { ...KEPT_ENV, ...MAC_ENCODING, [MARKER]: "1" },
    ]) {
      const { start, calls } = fakeStart({ env });
      restartInStartEnvironment(start);
      assert.deepEqual(calls, []);
    }
  });

  it("calls process.execve with the reduced environment and the marker for another environment", () => {
    const { start, calls } = fakeStart({
      env: { ...KEPT_ENV, ...MAC_ENCODING, [UNLISTED]: UNLISTED_VALUE },
    });
    restartInStartEnvironment(start);
    assert.deepEqual(calls, [
      {
        file: process.execPath,
        args: [process.execPath, NODE_OPTION, ENTRY, ...USER_ARGUMENTS],
        env: { ...KEPT_ENV, ...MAC_ENCODING, [MARKER]: "1" },
      },
    ]);
  });

  it("refuses another environment with the marker", () => {
    const { start, calls } = fakeStart({
      env: { ...KEPT_ENV, [MARKER]: "1", [UNLISTED]: UNLISTED_VALUE },
    });
    assertStartRefused(
      () => restartInStartEnvironment(start),
      NAME_AFTER_RESTART_REASON,
    );
    assert.deepEqual(calls, []);
  });

  it("refuses a missing process.execve", () => {
    const { start } = fakeStart({
      env: { ...KEPT_ENV, [UNLISTED]: UNLISTED_VALUE },
      execve: undefined,
    });
    assertStartRefused(
      () => restartInStartEnvironment(start),
      CANNOT_START_REASON,
    );
  });

  it("refuses a process.execve that throws", () => {
    const { start } = fakeStart({
      env: { ...KEPT_ENV, [UNLISTED]: UNLISTED_VALUE },
      execve: () => {
        throw new Error(`execve failed ${UNLISTED_VALUE}`);
      },
    });
    assertStartRefused(
      () => restartInStartEnvironment(start),
      CANNOT_START_REASON,
    );
  });

  it("refuses a process.execPath with no execute bit", (t) => {
    const execPath = join(temporary(t), "node");
    writeFileSync(execPath, "");
    chmodSync(execPath, NON_EXECUTABLE_MODE);
    const { start, calls } = fakeStart({
      env: { ...KEPT_ENV, [UNLISTED]: UNLISTED_VALUE },
      execPath,
    });
    assertStartRefused(
      () => restartInStartEnvironment(start),
      CANNOT_START_REASON,
    );
    assert.deepEqual(calls, []);
  });
});
