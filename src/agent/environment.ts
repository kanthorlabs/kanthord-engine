import assert from "node:assert/strict";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";

export const FIXED_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_SSH_COMMAND:
    "ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityFile=none",
} as const;

export interface ScratchDirectories {
  home: string;
  tmp: string;
}

export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  assert.ok(env);
  const output = { ...env };
  const providerEnv = Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  for (const provider of getBuiltinProviders())
    for (const name of findEnvKeys(provider, providerEnv) ?? [])
      delete output[name];
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_OAUTH_TOKEN",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "KANTHORD_WORKER_CONFIG",
    "KANTHORD_MACHINE_CONFIG",
    "KANTHORD_TOKEN",
    "KANTHORD_ENDPOINT",
  ])
    delete output[name];
  assert.notEqual(output, env);
  return output;
}

export function scratchChildEnvironment(
  env: NodeJS.ProcessEnv,
  scratch: ScratchDirectories,
): Record<string, string> {
  const kept = Object.entries(childEnvironment(env)).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  return {
    ...Object.fromEntries(kept),
    HOME: scratch.home,
    TMPDIR: scratch.tmp,
    ...FIXED_GIT_ENV,
  };
}
