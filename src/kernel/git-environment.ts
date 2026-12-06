import assert from "node:assert/strict";
import type { SimpleGitOptions } from "simple-git";

const EMPTY_CONFIG_PATH = "/dev/null";
const DEFAULT_IDENTITY = {
  GIT_AUTHOR_NAME: "kanthord",
  GIT_AUTHOR_EMAIL: "kanthord@localhost",
  GIT_COMMITTER_NAME: "kanthord",
  GIT_COMMITTER_EMAIL: "kanthord@localhost",
} as const;
const INTERACTIVE_HELPERS = ["PAGER", "EDITOR", "SSH_ASKPASS"];
const HOST_SSH = ["SSH_AUTH_SOCK", "SSH_AGENT_PID"];
const GIT_VARIABLE_PREFIX = "GIT_";
const KEPT_GIT_VARIABLES: readonly string[] = [
  ...Object.keys(DEFAULT_IDENTITY),
  "GIT_CEILING_DIRECTORIES",
];
const ISOLATION = {
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG_PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "8",
  GIT_CONFIG_KEY_0: "core.excludesFile",
  GIT_CONFIG_VALUE_0: EMPTY_CONFIG_PATH,
  GIT_CONFIG_KEY_1: "core.attributesFile",
  GIT_CONFIG_VALUE_1: EMPTY_CONFIG_PATH,
  GIT_CONFIG_KEY_2: "core.hooksPath",
  GIT_CONFIG_VALUE_2: EMPTY_CONFIG_PATH,
  GIT_CONFIG_KEY_3: "core.fsmonitor",
  GIT_CONFIG_VALUE_3: "false",
  GIT_CONFIG_KEY_4: "gc.autoDetach",
  GIT_CONFIG_VALUE_4: "false",
  GIT_CONFIG_KEY_5: "fetch.unpackLimit",
  GIT_CONFIG_VALUE_5: "1",
  GIT_CONFIG_KEY_6: "gc.auto",
  GIT_CONFIG_VALUE_6: "0",
  GIT_CONFIG_KEY_7: "maintenance.auto",
  GIT_CONFIG_VALUE_7: "false",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
} as const;

export const GIT_UNSAFE_OPTIONS: NonNullable<SimpleGitOptions["unsafe"]> = {
  allowUnsafeConfigPaths: true,
  allowUnsafeConfigEnvCount: true,
  allowUnsafeSshCommand: true,
  allowUnsafeHooksPath: true,
  allowUnsafeFsMonitor: true,
};

export function isolatedGitEnvironment(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  assert.ok(env);
  const output: NodeJS.ProcessEnv = { ...env };
  for (const name of [...INTERACTIVE_HELPERS, ...HOST_SSH]) delete output[name];
  for (const name of Object.keys(output))
    if (
      name.startsWith(GIT_VARIABLE_PREFIX) &&
      !KEPT_GIT_VARIABLES.includes(name)
    )
      delete output[name];
  for (const [name, value] of Object.entries(DEFAULT_IDENTITY))
    if (!output[name]) output[name] = value;
  return { ...output, ...ISOLATION };
}
