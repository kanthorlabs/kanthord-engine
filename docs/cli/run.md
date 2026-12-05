# Run Commands

This specification for `kanthord run` contains **2 command leaves: 2 implemented**.
Start with [the CLI specification index](./README.md) and
[shared CLI conventions](./other.md).

## Command inventory

1. `kanthord run agent <agent-name> [--model <value>] [--workspace <path>] [--session <path>] [--prompt <value>]... [--system-prompt <value>]... [--auth <path>] [--budget <value>]... [--output <path|stdout>]` — implemented; local agent run, no route.
2. `kanthord run worker [--instance <name>] [--endpoint <url>] [--wait <duration>]` — implemented; claims one execution of one worker instance, hosts it and exits.

## Try it

The script `scripts/play-run-agent.mjs` sets up a private play directory, starts the agent and prints the result:

```sh
pnpm run play:agent -- [--repo <path>] [--model <provider>/<model>:<level>] [--auth <path>] [--budget <duration>] [--deny <path>]... [--no-refresh] [--no-build] [--refresh-only] ["<prompt>"]
```

| Option           | Default                              | Effect                                                                                                    |
| ---------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `--repo`         | none                                 | Clone this git repository. With no value, use the sample.                                                 |
| `--model`        | `anthropic/claude-sonnet-5-5:medium` | The model of each run.                                                                                    |
| `--auth`         | `~/.config/kanthord/auth.json`       | The `--auth` file of each run.                                                                            |
| `--budget`       | `15m`                                | The wall budget of each run.                                                                              |
| `--deny`         | none                                 | Repeatable. Each value goes to `run agent` as one `--deny` value, resolved against the current directory. |
| `--no-refresh`   | refresh on                           | Skip the pi token refresh before each run.                                                                |
| `--no-build`     | build check on                       | Skip the build check.                                                                                     |
| `--refresh-only` | run on                               | Refresh and prepare the play directory; print its path and exit `0`.                                      |
| `"<prompt>"`     | use `prompt.md`                      | Prompt text or a path, as one argument. With no value, use `prompt.md`.                                   |

The play directory is `<state directory>/play/<YYYYMMDD>` with mode `0700`. The script uses the local date, so the same directory is reused on the same day. It holds `workspace/`, `prompt.md`, `sessions/`, `result.jsonl` and `run.sh`.

The script refuses a play directory that is a symbolic link, that another user owns or whose mode is not `0700`. It refuses a `play` parent directory that is a symbolic link or that another user owns.

When `workspace/` is absent, the script creates the workspace (sample or `--repo` clone) and writes `prompt.md`. On a reuse of the same day, the script keeps `workspace/` and `prompt.md` unchanged and adds a new session file. Start one call at a time for one play directory.

The script refuses a prompt in more than one argument. A relative prompt path resolves against the play directory.

The script verifies that `dist/main.js` is present and not older than each `.ts` file of `src/`. When either condition fails, it runs `pnpm run build` first, with the build output on stderr. Use `--no-build` to skip this check.

Unless `--no-refresh` is given, the script calls `ModelRuntime.create` and `getAuth` from `@earendil-works/pi-coding-agent` to refresh an `oauth` entry. The entry type comes from `listCredentials` of pi, which resolves no key. An `api_key` entry or an absent entry gets no refresh, so the script runs no `!` command and resolves no `$` reference of a key. The refresh requires a token validity of the budget plus 10 minutes. The result is discarded. Before the refresh, the script refuses these conditions with one fixed line on stderr and exit `1`:

- `NODE_USE_ENV_PROXY` is set, or `--use-env-proxy` is in `NODE_OPTIONS` or in the Node arguments.
- The `--auth` file is absent, is no regular file, has another owner or has a group or other mode bit.

On a failed refresh, the script prints one fixed error line to stderr and exits `1`. The `play:agent` script sets `ulimit -c 0` before it starts Node, and `run.sh` sets it again.

Each run writes a new session file in `sessions/` and appends a result line to `result.jsonl`.

The script prints the play directory, the path of `run.sh`, and after the run: the exit code, the `end`, `class` and `text` fields of the new result line and the workspace status. A run with no new result line prints no result field.

## `run agent`

**Implemented:** `run agent` runs one agent profile on one workspace for one
turn. It calls no server and reads no standard input. It writes one session
file and reports one result.

### Options

| Option or operand                    | Rule                                                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `<agent-name>`                       | Required. One profile name of the runtime catalog, for example `swe@1` or `re@1`.                              |
| `--prompt <text\|path>`              | Required and repeatable. Each value is one prompt part, in order.                                              |
| `--system-prompt <text\|path>`       | Optional and repeatable. Each value is one context part after the profile prompt. It never replaces that text. |
| `--model <provider>/<model>:<level>` | Required. The provider, the model id and the reasoning level. No default exists.                               |
| `--budget <duration\|Nusd>`          | Optional and repeatable: one wall budget, one cost budget, or both. Default wall budget `2h`.                  |
| `--workspace <path>`                 | Optional. The working directory of the session. Default: the current directory.                                |
| `--session <path>`                   | Required. The path of the new session file.                                                                    |
| `--auth <path>`                      | Optional. A file in the pi `auth.json` format. Default: `.config/kanthord/auth.json` in the OS user home.      |
| `--output <stdout\|path>`            | Optional. Default `stdout`: a text result. A path: one JSON line per run, appended to that file.               |
| `--deny <path>`                      | Optional and repeatable. One more denied place of the tool sandbox. The path must name an entry.               |

- The run checks the operand and the required options itself and refuses an
  absent one with `cli.run.agent.option_invalid` and the `option` row.
- A single-value option given twice gives `cli.option.duplicate`.
- The run refuses `--token` with `cli.run.agent.token` before each other check.
- The run refuses `NODE_USE_ENV_PROXY`, and `--use-env-proxy` in `NODE_OPTIONS`
  or in the Node arguments, with `cli.run.agent.env_proxy`.
- The run refuses an unknown profile name with `cli.run.agent.agent_unknown`.

### Text or path

A `--prompt` or `--system-prompt` value is a path only when it looks like a
path. A value looks like a path when it holds no line break, has 1 to 4096
bytes, and one of these conditions holds:

- it starts with `/`, `./` or `../`;
- it holds no whitespace and holds a `/`;
- it holds no whitespace and ends with `.` and 1 to 8 ASCII letters or digits.

Each other value is text. To read the file `README`, write `./README`.

1. When no entry exists at the path, the value is text. The run writes one
   notice line on stderr: `{"code":"cli.run.agent.prompt_text_path","msg","option","index"}`.
   `index` counts the values of that option from 1. The line holds no value.
2. The run refuses the `--auth` file, a path in the KanthorD configuration
   directory and a path in the pi directory with `cli.run.agent.auth_place`.
3. The run refuses a path under `/dev` or `/proc` with
   `cli.run.agent.prompt_place`.
4. The run reads an existing entry as UTF-8 text. It refuses an entry that is
   no regular file with `cli.file.not_regular` and text that is not UTF-8 with
   `cli.file.encoding_invalid`.
5. The run removes each final line break of each part. A part with no text adds
   nothing. The user message is the `--prompt` parts joined with one blank
   line. With no text in all parts, the run refuses with
   `cli.run.agent.prompt_missing`.

### Model selection

The run resolves the `--model` value with the pi model resolver and accepts
only an exact match.

- `cli.run.agent.option_invalid`, `option: --model`: the value has no `/`, no
  `:` after the `/`, an empty model, an unknown provider, the provider
  `anthropic-subscription` or an unknown level.
- `cli.run.agent.model_unknown`: the model runtime holds no such model.
- `cli.run.agent.model_inexact`: the resolved provider, id or level differs
  from the value.
- `cli.run.agent.level_unsupported`: the model does not support the level.

The levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`.

### Budget

The `--budget` option gives one wall budget, one cost budget, or both.

- **Wall budget.** A positive integer with `s`, `m` or `h`, for example `30m`
  or `1h`. Default `2h`.
- **Cost budget.** A positive decimal with at most 6 fraction digits and the
  suffix `usd`, for example `5usd` or `0.25usd`. The cost is the list price:
  the sum of `usage.cost.total` of each assistant message of the run.

The first limit the run reaches ends the current turn with the end `budget_end`
and exit `4`. The result field `budget_reached` is `wall` or `usd`.

- The run compares the cost with the cost budget after each assistant message.
  One model call can thus pass the cost budget. The run sends no model request
  after a limit.
- A provider error that comes before a limit keeps the end `failed`.
- With no cost budget, the run has no cost limit.
- The run refuses a cost budget when the resolved model has no price, with
  `cli.run.agent.budget_unpriced`, `option: --budget`. An `openai-compatible`
  model has no price.
- The run refuses a zero value, a value of no kind and a second value of one
  kind with `cli.run.agent.option_invalid`, `option: --budget`.
- The wait of each pi retry counts against the wall budget.

### The `--auth` file

The `--auth` file is the only credential source of the run. The run reads the
entry of the selected provider with the pi reader and writes nothing to the
file.

| Code                                | Condition                                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `cli.run.agent.auth_file_invalid`   | The path is absent, a symbolic link or no regular file; the file holds no valid JSON object; or no default path exists. |
| `cli.run.agent.auth_file_owner`     | Another user owns the file.                                                                                             |
| `cli.run.agent.auth_file_mode`      | The mode has a group or other bit.                                                                                      |
| `cli.run.agent.auth_place`          | The file is inside the workspace.                                                                                       |
| `cli.run.agent.auth_entry_missing`  | The file holds no entry of the provider.                                                                                |
| `cli.run.agent.auth_entry_invalid`  | An entry fails its schema, the provider shape or the metadata schema. Row: `field`.                                     |
| `cli.run.agent.auth_key_command`    | The `key` starts with `!`.                                                                                              |
| `cli.run.agent.auth_key_reference`  | The `key` holds `$`.                                                                                                    |
| `cli.run.agent.credential_expiring` | An `oauth` entry expires before the wall deadline plus 5 minutes.                                                       |

The run applies the entry schema to every entry of the file. A failed schema
gives the `field` row `<provider>` or `<provider>.<path>`. Each other check
applies only to the entry of the selected provider.

An `api_key` entry holds `type`, `key` and an optional `env` object. The `env`
object holds exactly the routing names of the provider:

| Provider                | Names in `env`                                           |
| ----------------------- | -------------------------------------------------------- |
| `openai-compatible`     | `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_MODELS` |
| `amazon-bedrock`        | `AWS_REGION`                                             |
| `google-vertex`         | `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`          |
| `azure`                 | `AZURE_OPENAI_RESOURCE_NAME`                             |
| `cloudflare-workers-ai` | `CLOUDFLARE_ACCOUNT_ID`                                  |
| `cloudflare-ai-gateway` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`         |
| Each other provider     | none                                                     |

`OPENAI_COMPATIBLE_MODELS` is the JSON text of the model array. For the
provider `anthropic`, an `oauth` entry selects the subscription.

Each credential value of the entry is a known secret of the run.

### Session file

The run creates the session file at the `--session` path with mode `0600`. The
checks run before the session opens.

| Code                                      | Condition                                              |
| ----------------------------------------- | ------------------------------------------------------ |
| `cli.run.agent.session_exists`            | An entry exists at the path, a symbolic link included. |
| `cli.run.agent.session_directory_invalid` | The parent directory is absent or no directory.        |
| `cli.run.agent.session_directory_owner`   | Another user owns the parent directory.                |
| `cli.run.agent.session_directory_mode`    | The parent directory has a group or other write bit.   |
| `cli.run.agent.session_place`             | The path is inside the workspace or the pi directory.  |

- No input entry of the session file holds a secret that the secret guard
  finds. A secret is a known secret of the run or a text that a pattern rule
  matches. The guard blocks the text that holds a secret. It never replaces the
  secret in the text.
- A value under the exact name `PWD` or `OLDPWD` at a line start gives no
  finding. A line start is the start of the text or the point after a real line
  break. Inside a JSON text, a line break is the escape `\n`, so this rule does
  not apply there. A `PWD=<path>` line inside a JSON text thus can block the
  text.
- The run blocks a tool call whose input holds a known secret. The tool result
  is the input text below.
- A tool result with a secret reaches the model and the session file as the
  result text below.
- A provider error text with a secret becomes the failure text below. The
  `reason` row of a failure holds the same text.
- The session file keeps LLM output unchanged. When LLM output holds a known
  secret, stderr gets one JSON line with the code
  `cli.run.agent.secret_exposed`, the `rule` and the `count`. Rotate that
  credential.

The blocked texts, with `<rule>` as the rule of the finding:

```text
input:   blocked: the input holds a value of a known credential: <rule>. No tool receives this value.
result:  blocked: the tool ran, and its output contains possible sensitive data: <rule>. Do not read this content again.
failure: blocked: the failure reason contains possible sensitive data: <rule>.
```

### Start preconditions

Each profile declares a list of start preconditions. The run checks each one
before it opens the session, sends a request or writes any file. A failed
precondition gives `cli.run.agent.start_refused` with a `reason` row that
starts with the precondition id.

| Id                    | Condition                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `workspace_directory` | The working directory and each root are directories that exist.                                                       |
| `git_worktree`        | For each root, `git rev-parse --show-toplevel` exits `0` and prints the real path of the root.                        |
| `git_clean`           | For each root, `git --no-optional-locks status --porcelain=v1 --untracked-files=normal` exits `0` and prints nothing. |
| `tool_sandbox`        | The steps of the start probe of [Tool sandbox](#tool-sandbox) pass.                                                   |
| `secret_free_text`    | The system prompt holds no secret that the secret guard finds, and the scan does not fail.                            |

- The run checks `secret_free_text` first, for each profile. Its `reason` row
  names the rule of the finding. A failed scan gives the rule `scan_failed`.
- Then `swe@1` checks `workspace_directory`, `git_worktree`, `git_clean` and
  `tool_sandbox`. `re@1` and `env@1` check `workspace_directory` and
  `tool_sandbox`. `tool_sandbox` is the last check of each profile.
- `git_worktree` requires the root to be the top level of its worktree. A
  subdirectory of a worktree fails.
- `git_clean` checks for uncommitted changes and untracked files. Any output
  from the command fails the check.
- Each git command runs with an isolated environment. The environment contains
  only the names of `childEnvironment` plus `PATH`. It sets
  `core.hooksPath=/dev/null` and `core.fsmonitor=false`, so the check runs no
  hook and no fsmonitor command. Filter drivers run as configured.
- `--no-optional-locks` stops the refresh write of the index. The check changes
  no file of the workspace.
- The check differs from a `git status` of the developer. The global ignore
  file and the global filter drivers are absent. A file that only a global
  ignore rule covers is thus an uncommitted change.
- An ignored file is no uncommitted change.
- Each `git` command has a deadline of 30 seconds. A timeout fails the
  precondition.
- The `reason` row holds no path.

### Tool sandbox

Each `bash` command of the session runs under an OS sandbox:
`/usr/bin/sandbox-exec` on macOS and `/usr/bin/bwrap` on Linux. The run reads
no `PATH` for the program. A file tool call that reaches a denied place gets
the block text `The path <path> is a denied place of this session.` No option
and no variable turns the sandbox off.

- **Denied places.** The run denies the KanthorD configuration and data
  directories, the KanthorD state places that hold workers, projects,
  environments and `kanthord.log`, the file of `KANTHORD_CONFIG`, the `--auth`
  file and the pi directory. It also denies `.config/kanthord`, `.pi/agent`,
  `.ssh`, `.gnupg`, `.aws`, `.azure` and `.config/gcloud` in the OS user home.
  A `bash` command cannot read, write or rename a denied place, or rename a
  directory that holds one.
- **`--deny <path>`.** The run resolves each value against the current
  directory and denies its real path. It refuses a path that names no entry
  with `cli.run.agent.option_invalid` and the row `option: --deny`. The
  workspace stays open inside a `--deny` place.
- **Programs of the pi directory.** A `bash` command can read and run the
  programs in `bin` of the pi directory, for example `rg`. It cannot change
  them.
- **Processes.** On Linux, a `bash` command sees no process outside its own
  command. On macOS, a `bash` command gets no task port of a process outside its
  sandbox.

The `tool_sandbox` check refuses the start with one of three reasons:

| Reason                                                | Cause                                                                                                                                                                                                      |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool_sandbox: the OS sandbox is absent`              | The profile declares `bash`, and the platform is not macOS or Linux, or the sandbox program does not exist at its fixed path.                                                                              |
| `tool_sandbox: an open place overlaps a denied place` | The workspace lies inside a denied place or holds one, or a `--deny` place lies inside the workspace.                                                                                                      |
| `tool_sandbox: the sandbox probe failed`              | The child environment has no `TMPDIR`, or the probe command under the sandbox did not read its file in `TMPDIR`, or it read its file in the pi directory. The probe removes both files before the refusal. |

- Each refusal gives `cli.run.agent.start_refused`, exit `1` and the class
  `terminal`. No provider request leaves.
- **A run inside a Seatbelt sandbox.** On macOS, `sandbox-exec` cannot start
  inside another Seatbelt sandbox that has a rule other than `(allow default)`.
  A run inside such a sandbox, for example the sandbox of an agent harness,
  gets `tool_sandbox: the sandbox probe failed`. Run `run agent` outside such a
  sandbox.
- **Set-user-ID programs on macOS.** A `bash` command cannot start a
  set-user-ID program, for example `/bin/ps` or `sudo`.
- **Linux host setup.** The host needs the package `bubblewrap` and
  unprivileged user namespaces. On Ubuntu 24.04, set
  `kernel.apparmor_restrict_unprivileged_userns=0`.

### Start environment

Before the run reads a credential, it starts its own process again with a
reduced environment. The process id and the arguments stay. No option and no
variable turns this step off.

- **Kept names.** The new process gets only `PATH`, `LANG`, `HOME`, `TMPDIR`,
  `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `KANTHORD_CONFIG`,
  `__CF_USER_TEXT_ENCODING` and the marker `KANTHORD_RUN_AGENT_RESTARTED=1`.
  Each other variable of the shell is absent, for example `NODE_OPTIONS`, `TZ`,
  each `LC_*` name and a token such as `GH_TOKEN`.
- **When.** The step runs after the refusals of `--token` and of a Node proxy
  setting, and before each other check. An environment that holds only kept
  names continues with no restart.
- **Node options.** A Node option on the command line of a script stays. A
  single executable takes no Node option.
- **Reach.** A child process of a tool still reads the start environment of
  each process of the OS user on macOS. After the restart, the start
  environment of the run holds only the kept names.

The step refuses the start with one of two reasons:

| Reason                                                                      | Cause                                                                                                 |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `start_environment: the process cannot start again`                         | `process.execve` is absent, the call throws, or the Node executable has no execute permission.        |
| `start_environment: a name outside the kept names is set after the restart` | The marker is set, and the environment still holds another name, for example a name set by a preload. |

- Each refusal gives `cli.run.agent.start_refused`, exit `1` and the class
  `terminal`. The refusal names no variable value. No provider request leaves.
- When the system call fails after these checks, Node ends the process with
  `SIGABRT` and writes the error code to stderr. That end comes before the
  `--auth` read, so the run reads no credential and writes no result.

### Directories and environment

- The pi directory is `kanthord/pi` under the KanthorD XDG state directory. The
  run refuses a pi directory that is no directory, is a symbolic link or has
  another owner with `cli.run.agent.pi_directory_invalid`.
- The run refuses an `auth.json` in the pi directory with
  `cli.run.agent.auth_in_pi_directory`, before the pi tool install.
- The run refuses a failed pi tool install with
  `cli.run.agent.tool_install_failed`.
- The run makes one run directory in `TMPDIR` and removes it before the exit.
  `HOME` and `TMPDIR` of the process point into it during the run.
- The run removes the ambient credential names and the proxy names
  `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`, in upper and lower
  case, from its environment.
- A child process of a tool gets only `PATH`, `LANG`, `TMPDIR`, `HOME`,
  `GIT_CONFIG_NOSYSTEM` and `GIT_SSH_COMMAND`.
- The run loads no extension, skill, prompt template or context file from a
  path.

### Output

With `--output <path>`, the run appends one JSON line with these fields:
`agent`, `engine_version`, `provider`, `model`, `reasoning_effort`, `budget`,
`budget_reached`, `input_digest`, `system_prompt_digest`, `workspace`,
`session`, `end`, `class`, `failure`, `duration_ms`, `model_calls`,
`tool_calls`, `usage`, `list_price_usd` and `text`.

- `end` is `completed`, `budget_end`, `stopped`, `failed` or `refused`. The end
  `refused` means that the message holds a secret. The model gets no request.
  The end `refused` creates no session file. `session` names the path only.
- `class` is `null` for `completed`, `retryable` for a failure that pi
  classifies as retryable, and `terminal` for each other end.
- `failure` is the failure kind for the end `failed`, for example
  `bad_request`, `unauthorized` or `internal`. Else it is `null`.
- `budget` is `{ "wall_ms", "usd" }`, and `usd` is the cost budget or `null`.
- `input_digest` covers the prompt part texts, the context part texts, the
  model selection and the budget. It holds no path.
- `text` is the last assistant text as the model gave it, a known secret
  included. It is `null` when the run has no assistant text.

The run refuses an output file with a wrong parent directory, owner, mode or
type with `cli.run.agent.output_invalid`. It refuses an output path inside the
workspace or the pi directory, and the `--auth` file or the session file, with
`cli.run.agent.output_place`. A refusal writes no line.

With `--output stdout`, stdout gets the text result: the line
`<agent> <end>`, one row per field, one empty line and the text.

### Classes

Each end has a class. The class decides the exit code for the end `failed`.

| Class       | Meaning                                                                |
| ----------- | ---------------------------------------------------------------------- |
| `retryable` | The same input can succeed later with a new `--session` path.          |
| `terminal`  | A change of the input, the credential or the environment is necessary. |

A later try also needs a workspace that passes the start preconditions.

- The end `completed` has no class (`null` in the result line).
- The end `failed` with a provider error is `retryable` when the error is not a
  context overflow and pi classifies it as retryable, for example a 429 rate
  limit. All other failures are `terminal`.
- `run agent` retries nothing by itself. pi retries a retryable error up to 3
  times inside the session, with a base delay of 2 seconds.
- The class applies to the error after the last pi retry.
- pi does not retry a provider error whose text holds a secret. The class
  still comes from the raw error text.
- The wait of each pi retry counts against the wall budget. The first budget
  limit (wall or usd) that fires during a retry gives `budget_end` and exit `4`.

### Exit codes

| Exit | Cause                                                             |
| ---- | ----------------------------------------------------------------- |
| `0`  | The end `completed`.                                              |
| `1`  | A refusal, the end `refused`, a failed open or a syntax error.    |
| `2`  | The end `stopped`: one SIGINT or SIGTERM stops the turn.          |
| `4`  | The end `budget_end`: the first budget limit (wall or usd) fired. |
| `5`  | The end `failed` with a terminal failure.                         |
| `75` | The end `failed` with a retryable failure.                        |

- A refusal writes no result. A failed open writes `cli.run.agent.open_failed`
  and no result.
- The end `refused` writes the result, then `cli.run.agent.message_refused`
  with the `reason` row. The row names the text and the rule, never the value.
- The end `failed` writes one diagnostic after the result:
  `cli.run.agent.provider_retryable`, `cli.run.agent.provider_failed` or
  `cli.run.agent.internal_error`, with the `reason` row.
- No stderr line holds a credential value.

### Shutdown

SIGINT and SIGTERM have the same effect.

**A signal before the run sends the message.** The run exits `2` and writes no
result. No `cli.run.agent.open_failed` line and no
`cli.run.agent.start_refused` line appears.

**A signal during the turn.**

1. The first signal aborts the turn. The run waits at most 10 seconds for the
   abort.
2. When the abort ends in that time, the run writes the result with the end
   `stopped` and exits `2`.
3. When the abort takes more than 10 seconds, the run makes a forced stop. It
   writes the result with the end `stopped` and the totals so far, and exits
   `2`. The session file then can lack the aborted entry. The run then exits
   within 1 second, even when a pi handle stays open.
4. A second signal during the wait makes the forced stop at once. The run
   exits `2` and writes no result. The run then exits within 1 second, even
   when a pi handle stays open.

The run ignores a signal while it removes the run directory and writes the
result, so the result line is whole. The run kills each tool child process and
removes the run directory before each of these exits.

## `run worker`

**Implemented:** `run worker` claims at most one execution of one worker
instance, hosts it and exits. It keeps the instance key, machine key,
handover, claim gate and supersede rules of
[`serve worker`](other.md#serve-worker). It calls public API operations over
HTTP only. It opens no database, reads no server configuration and reads no
`cli.yaml`.

```text
kanthord run worker [--instance <name>] [--endpoint <url>] [--wait <duration>]
```

Run `run worker` with an instance that no other process runs. A run of the
worker evaluation uses a new instance for each case.

### Options

| Option              | Rule                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `--instance <name>` | The rule of `serve worker`: the name selects the instance file, or it equals the `name` of `KANTHORD_WORKER_CONFIG`.      |
| `--endpoint <url>`  | The rule of `serve worker`: the option, then `KANTHORD_ENDPOINT`, then the `endpoint` of the instance configuration.      |
| `--wait <duration>` | The time to look for a claim. `0`, or a duration of the form of the wall budget, up to `24h`. Default `0`: one work pull. |

- The run refuses `--token` with `cli.run.worker.token` before each other check
  and before a request.
- The run refuses `--config` with `cli.run.worker.config`.
- An invalid `--wait` value gives `cli.run.worker.option_invalid` with the
  `option` row. A single-value option given twice gives `cli.option.duplicate`.
- One work pull waits up to 90 seconds on the server when no work comes. So a
  `--wait` value below 90 seconds gives one pull when no work comes.

### Credentials

- The instance key is the only start credential and the only credential
  toward the server. The source rules, the file checks and the codes are those
  of `serve worker`.
- The run reads the machine key at each use and caches none.
- The LLM credential of each agent session comes only from the handover of the
  execution. The run reads no `--auth` file and declares no `--auth` option.
- The result line and each stderr line hold no instance key, machine key,
  client secret, worker token or handed-over credential value.
- The agent processes get no `KANTHORD_WORKER_CONFIG`,
  `KANTHORD_MACHINE_CONFIG`, `KANTHORD_TOKEN` or `KANTHORD_ENDPOINT`.

### Run order

1. Parse the command line. Refuse `--token` and `--config`. Check `--wait`.
2. Run steps 1 to 5 of the startup of `serve worker`.
3. Open the connection with `worker.instance.connect`. Count the binding
   entries with the state `serving`. A `draining` entry does not count. When
   the count is not 1, refuse with `cli.run.worker.binding_count` and the count
   in the `details` row. The run registers nothing and sends no claim.
4. Register the one binding. Log `Worker application ready`.
5. Start the instance heartbeat, the work read, the copy checks, the token
   renewal and the registration heartbeat of `serve worker`. The run measures
   no footprint and runs no footprint order.
6. Wait for the first answer of the instance heartbeat. It sets the claim gate.
   With no answer in 60 seconds, end `failed` with
   `cli.run.worker.heartbeat_unavailable`.
7. Read the clock once. The wait deadline is that instant plus `--wait`.
8. Read the claim gate every 250 ms while it is closed. When it stays closed
   until the wait deadline, end `gate_closed`.
9. For a pull after the first, when the wait deadline passed, end `no_work`.
   Else send one work pull.
10. Host a claim with the rules of `serve worker`.
11. Stop the loops, deregister when [Ends](#ends) says so, write the result and
    exit.

- The run sends the first pull also when the wait deadline passed. A retry pull
  is no new pull, and the deadline does not stop it.
- The run never aborts a work pull at the wait deadline.
- During a retry, the 300-second limits of [Pull answers and host ends](#pull-answers-and-host-ends)
  end a closed claim gate, not the wait deadline. After a registration again
  with no retry clock, the wait deadline ends a closed claim gate.
- A refusal or a failure at steps 1 to 4 writes no result and exits `1`.
- A connection opens at step 3 before the binding check. So a refused run still
  supersedes a live process of the instance.
- A later binding change adds no binding. When the hosted binding becomes
  `draining` or leaves the connection before a claim, the run ends
  `binding_drained`.

### Pull answers and host ends

| Answer or outcome                                                                     | Action                                                                             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A claim                                                                               | Host the execution                                                                 |
| No work                                                                               | Before the wait deadline: wait with the backoff and pull again. Else end `no_work` |
| `gateway.registration.required`                                                       | Register again. The next pull is a retry pull                                      |
| An indeterminate answer, a status of 500 or more, `gateway.jwt.connection_superseded` | Wait with the backoff and pull again, also after the deadline                      |
| Another refusal, or an answer that fails its schema                                   | End `failed` with the code of the refusal                                          |
| The record `execution ended` with `released` or `closed`                              | End `released` or `closed`                                                         |
| The record with `ended` and the reason `revoked`                                      | End `revoked`                                                                      |
| The record with `ended` and another reason                                            | End `ended`                                                                        |
| A `gateway.` refusal of the handover or the setup                                     | Wait with the backoff and pull again. The pull gives the claim                     |
| A thrown diagnostic with no record                                                    | End `failed` with the code of the diagnostic                                       |

- The retry of indeterminate answers stops after 300 seconds with no other
  answer. The run then ends `failed` with `cli.run.worker.server_unavailable`.
- The retry of a `gateway.` refusal of the handover or the setup stops after 300
  seconds. The run then ends `failed` with the code of the last refusal.
- When a retry pull after such a refusal answers no work, the run ends
  `revoked` with the first execution and a `null` `reason` and `code`.
- When a retry pull commits another execution, the run hosts that execution as
  its claim.

### Ends

| End                | Cause                                                                                                                                                                   | Deregister | Exit |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---- |
| `released`         | The release of the execution, with or without a `stop`                                                                                                                  | Yes        | `0`  |
| `closed`           | The closure of the execution                                                                                                                                            | Yes        | `0`  |
| `revoked`          | The server revoked the claim                                                                                                                                            | Yes        | `0`  |
| `stopped`          | SIGINT or SIGTERM after step 4 sends the registration                                                                                                                   | Yes        | `2`  |
| `version_mismatch` | `worker.version.mismatch`. A live execution gets the release `worker_stopped`                                                                                           | Yes        | `5`  |
| `superseded`       | A later process took the connection                                                                                                                                     | No         | `3`  |
| `ended`            | The execution ended with no release and no closure                                                                                                                      | No         | `5`  |
| `failed`           | A failure after step 4: a pull answer, a host outcome, a failed release, `worker.instance.secret_changed`, `404 worker.instance.not_found`, a failed registration again | No         | `5`  |
| `no_work`          | No claim before the wait deadline                                                                                                                                       | Yes        | `6`  |
| `binding_drained`  | The hosted binding became `draining` or left the connection before a claim                                                                                              | Yes        | `6`  |
| `gate_closed`      | The claim gate stayed closed until the wait deadline                                                                                                                    | Yes        | `7`  |

- Each end writes the result. A refusal or a failure at steps 1 to 4, a signal
  before step 4 sends the registration, a second signal and a Commander syntax
  error exit `1` or `2` with no result.
- `superseded`, `ended` and `failed` keep the registration. A later process of
  the instance resumes the registration and its claim inside the registration
  window.
- At `version_mismatch`, a live execution and a claim that waits for a retry
  get the release `worker_stopped`, as in [Shutdown](#shutdown-1), rules 4
  and 5. When that release fails, the run ends `failed` with
  `worker.stop.execution_live`, as a stop does ([Shutdown](#shutdown-1), rule
  6), and keeps the registration.
- A failed deregistration keeps the end and sets `deregistered` to `false`. The
  exit code then becomes `5`, and stderr holds the code of the failure.
- `run worker` gives no class.

### Result

The run writes one JSON line to stdout at the end. The operational log stays on
stderr as JSON lines.

| Field          | Value                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| `end`          | One end of [Ends](#ends)                                                                                      |
| `instance`     | The instance name                                                                                             |
| `worker`       | The worker name of the binding, for example `coder@1`                                                         |
| `execution_id` | The claimed execution, or `null` when no claim came                                                           |
| `reason`       | The `reason` of the record `execution ended` for `ended`, `revoked` and `released` with a `stop`; else `null` |
| `code`         | The code of the record `execution ended`, or the code of `failed`; else `null`                                |
| `deregistered` | `true` after a successful deregistration; else `false`                                                        |
| `duration_ms`  | The time from the registration answer of step 4 to the result                                                 |

The result holds no agent content and no secret. The server keeps the session
entries of the execution.

### Shutdown

1. A SIGINT or SIGTERM before step 4 sends the registration exits `2` with no
   result and no registration.
2. A signal while step 4 waits for the registration answer takes effect after
   the answer. The run then ends `stopped`.
3. The first signal after the registration answer stops further pulls and
   aborts the outstanding pull.
4. A live execution gets the coder checkpoint push and the release
   `worker_stopped`. A review ends with no assessment.
5. A claim that arrives with the aborted pull takes no handover and gets the
   release `worker_stopped`. A claim that waits for a retry after a `gateway.`
   refusal of the handover or the setup gets the same release.
6. The run then ends `stopped`. A failed release ends `failed` with
   `worker.stop.execution_live`.
7. A second signal stops the wait for the release. The run abandons the live
   execution: it stops each tool process and removes the scratch directory. It
   then exits `2` with no result and keeps the registration, at the latest
   after 1 second. The server settles the claim as lost when the lease ends.
8. The 10-second watchdog of `serve worker` applies when no execution is live.
   `SIGHUP` reopens nothing.

### Diagnostic codes

The codes of `serve worker` stay: `worker.start.*`, `worker.instance.*`,
`worker.machine.*`, `worker.version.*`, `worker.handover.*` and
`worker.stop.*`.

| Code                                   | Condition                                                         | Rows      |
| -------------------------------------- | ----------------------------------------------------------------- | --------- |
| `cli.run.worker.token`                 | `--token` is on the command line                                  | `option`  |
| `cli.run.worker.config`                | `--config` is on the command line                                 | `option`  |
| `cli.run.worker.option_invalid`        | A `--wait` value fails its rule                                   | `option`  |
| `cli.run.worker.binding_count`         | The connection answer lists no `serving` entry or more than one   | `details` |
| `cli.run.worker.heartbeat_unavailable` | No answer of the instance heartbeat in 60 seconds                 | none      |
| `cli.run.worker.server_unavailable`    | Only indeterminate or server-failure pull answers for 300 seconds | none      |
