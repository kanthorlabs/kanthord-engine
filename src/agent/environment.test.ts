import assert from "node:assert/strict";
import { test } from "node:test";
import {
  childEnvironment,
  FIXED_GIT_ENV,
  scratchChildEnvironment,
} from "./environment.ts";

test("the child environment holds no SSH agent of the host user", () => {
  const env = childEnvironment({
    PATH: "/bin",
    HOME: "/home/server",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    SSH_AGENT_PID: "4242",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/server" });
});

test("the child environment holds no instance configuration, token or endpoint", () => {
  const env = childEnvironment({
    PATH: "/bin",
    KANTHORD_WORKER_CONFIG: "eyJuYW1lIjoibGFwdG9wIn0",
    KANTHORD_TOKEN: "token",
    KANTHORD_ENDPOINT: "http://127.0.0.1:31415",
  });
  assert.deepEqual(env, { PATH: "/bin" });
});

test("the child environment holds no machine configuration", () => {
  const env = childEnvironment({
    PATH: "/bin",
    KANTHORD_MACHINE_CONFIG: "eyJuYW1lIjoid29ya3N0YXRpb24ifQ",
  });
  assert.deepEqual(env, { PATH: "/bin" });
});

test("the scratch child environment is the child environment with the scratch HOME and TMPDIR and the fixed git names", () => {
  const env = scratchChildEnvironment(
    {
      PATH: "/bin",
      JAVA_HOME: "/opt/java",
      HOME: "/home/worker",
      TMPDIR: "/var/worker/tmp",
      GIT_SSH_COMMAND: "ssh -i /home/worker/.ssh/id",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      KANTHORD_TOKEN: "token",
      UNSET: undefined,
    },
    { home: "/scratch/home", tmp: "/scratch/tmp" },
  );
  assert.deepEqual(env, {
    PATH: "/bin",
    JAVA_HOME: "/opt/java",
    HOME: "/scratch/home",
    TMPDIR: "/scratch/tmp",
    ...FIXED_GIT_ENV,
  });
});
