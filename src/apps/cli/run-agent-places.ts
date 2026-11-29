import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Diagnostic } from "../../kernel/errors.ts";
import { type Directories, directories } from "../../kernel/xdg.ts";
import { realPlace } from "../../agent/agent-contract.ts";

const OPTION_INVALID = "cli.run.agent.option_invalid";
const DENY_OPTION = "--deny";
const STATE_PLACES: readonly string[] = [
  "workers",
  "projects",
  "environments",
  "kanthord.log",
];

export interface CredentialPlaceInput {
  env: NodeJS.ProcessEnv;
  userHome: string | null;
  authPath: string;
}

function basePlaces(base: Directories): string[] {
  return [
    base.config,
    base.data,
    ...STATE_PLACES.map((name) => join(base.state, name)),
  ];
}

function configFilePlaces(env: NodeJS.ProcessEnv): string[] {
  const value = env["KANTHORD_CONFIG"];
  return value ? [resolve(value)] : [];
}

export function credentialPlaces(input: CredentialPlaceInput): string[] {
  const bases =
    input.userHome === null
      ? [directories(input.env)]
      : [directories(input.env), directories({}, input.userHome)];
  const places = [
    ...bases.flatMap(basePlaces),
    ...configFilePlaces(input.env),
    input.authPath,
  ];
  return [...new Set(places.map(realPlace))];
}

function deniedPlace(value: string, currentDir: string): string {
  try {
    return realpathSync(resolve(currentDir, value));
  } catch {
    throw new Diagnostic(
      OPTION_INVALID,
      "run agent: the --deny path names no entry.",
      { fields: [["option", DENY_OPTION]] },
    );
  }
}

export function addedPlaces(
  values: readonly string[],
  currentDir: string,
): string[] {
  return values.map((value) => deniedPlace(value, currentDir));
}
