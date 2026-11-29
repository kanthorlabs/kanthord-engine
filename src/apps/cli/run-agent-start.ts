import { accessSync, constants } from "node:fs";
import { isSea } from "node:sea";
import { Diagnostic } from "../../kernel/errors.ts";
import { ValueType } from "../../kernel/values.ts";
import {
  RESTART_MARKER,
  START_ENVIRONMENT_NAMES,
  startEnvironment,
} from "./run-agent-environment.ts";

const ENV_PROXY = "cli.run.agent.env_proxy";
const NODE_USE_ENV_PROXY = "NODE_USE_ENV_PROXY";
const NODE_OPTIONS = "NODE_OPTIONS";
const USE_ENV_PROXY_FLAG = "--use-env-proxy";
const START_REFUSED = "cli.run.agent.start_refused";
const RESTARTED_VALUE = "1";
const SINGLE_EXECUTABLE_ARGUMENTS = 2;
const SCRIPT_ARGUMENTS = 1;
const CANNOT_START_REASON = "start_environment: the process cannot start again";
const NAME_AFTER_RESTART_REASON =
  "start_environment: a name outside the kept names is set after the restart";

function isUseEnvProxy(token: string): boolean {
  const option = token.replaceAll('"', "");
  return (
    option === USE_ENV_PROXY_FLAG || option.startsWith(`${USE_ENV_PROXY_FLAG}=`)
  );
}

export function checkProxySettings(
  env: NodeJS.ProcessEnv,
  execArgv: readonly string[],
): void {
  if (env[NODE_USE_ENV_PROXY] !== undefined)
    throw new Diagnostic(
      ENV_PROXY,
      "run agent: NODE_USE_ENV_PROXY is set; a Node proxy setting would reach model requests.",
      { fields: [["variables", NODE_USE_ENV_PROXY]] },
    );
  if (env[NODE_OPTIONS]?.split(/\s+/).some(isUseEnvProxy))
    throw new Diagnostic(
      ENV_PROXY,
      "run agent: NODE_OPTIONS holds --use-env-proxy; a Node proxy setting would reach model requests.",
      { fields: [["variables", NODE_OPTIONS]] },
    );
  if (execArgv.some(isUseEnvProxy))
    throw new Diagnostic(
      ENV_PROXY,
      "run agent: --use-env-proxy is in process.execArgv; a Node proxy setting would reach model requests.",
      { fields: [["option", USE_ENV_PROXY_FLAG]] },
    );
}

type Execve = (
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => never;

export interface StartProcess {
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  execArgv: readonly string[];
  execPath: string;
  singleExecutable: boolean;
  execve: Execve | undefined;
}

export function nodeStartProcess(): StartProcess {
  return {
    env: process.env,
    argv: process.argv,
    execArgv: process.execArgv,
    execPath: process.execPath,
    singleExecutable: isSea(),
    execve: process.execve,
  };
}

export function restartArguments(start: StartProcess): string[] {
  return start.singleExecutable
    ? [start.execPath, ...start.argv.slice(SINGLE_EXECUTABLE_ARGUMENTS)]
    : [
        start.execPath,
        ...start.execArgv,
        ...start.argv.slice(SCRIPT_ARGUMENTS),
      ];
}

function startRefused(reason: string): Diagnostic {
  return new Diagnostic(
    START_REFUSED,
    "run agent: the start environment is not reduced.",
    { fields: [["reason", reason]] },
  );
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function restartInStartEnvironment(start: StartProcess): void {
  const outside = Object.keys(start.env).some(
    (name) => !START_ENVIRONMENT_NAMES.includes(name),
  );
  if (!outside) return;
  if (start.env[RESTART_MARKER] !== undefined)
    throw startRefused(NAME_AFTER_RESTART_REASON);
  const execve = start.execve;
  if (
    execve === undefined ||
    typeof execve !== ValueType.Function ||
    !isExecutable(start.execPath)
  )
    throw startRefused(CANNOT_START_REASON);
  try {
    execve(start.execPath, restartArguments(start), {
      ...startEnvironment(start.env),
      [RESTART_MARKER]: RESTARTED_VALUE,
    });
  } catch {
    throw startRefused(CANNOT_START_REASON);
  }
}
