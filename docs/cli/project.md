# Project CLI specification

[CLI specification index](./README.md) · [Shared conventions](./other.md)

This contributor specification covers the implemented `kanthord project` group:
project identity, resource bindings, repository policy and worker binding
entries. [Worker](./worker.md) owns agent enablement and
effective configuration resolution. [LLM](./llm.md), [Repository](./repository.md) and [Storage](./storage.md) cover credentials.
It is self-contained in an engine checkout.

**Status: all 16 Project commands are implemented.**
Root rulings govern the declared operations. Entries
marked **blocked** link open design items in HANDOFF that extend the binding
model; they do not block the implemented commands.

## Implementation baseline

The working tree contains:

- The [Project contract](../../src/project/contract.ts), which declares the 13
  `human` operations of the [command inventory](#command-inventory-and-synopsis).
- A [Project Service](../../src/project/service.ts) that registers those
  operations and resolves worker bindings for machine JWTs.
- [Project migrations](../../src/project/migrations.ts) for the project and
  binding stores.
- A [CLI group](../../src/apps/cli/project.ts) `kanthord project [--endpoint <url>] [--token <token>]`
  with one leaf command for each operation.

The [command inventory](#command-inventory-and-synopsis) lists
**16 leaf commands**. The
[calling convention](#common-calling-convention) defines the shared
options used by those synopses; the resource sections define their inputs,
results, and effects without repeating the command syntax.

All commands on this page belong under `project`. The [command surface](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/architecture.impl.md#the-command-surface)
declares three global commands, seven service groups and the shared component
groups `llm`, `repository` and `storage`. The CLI also registers the `agent`
group, which the command surface does not list, and does not register `intake`.

## Common calling convention

The rules in [other.md](./other.md) apply to every command. Every synopsis
starts with `kanthord project` and uses the
[common synopsis notation](./common-flags.md#synopsis-markers).

| Named flag set                                                   | Applies to            |
| ---------------------------------------------------------------- | --------------------- |
| [`[R]` — Remote flags](./common-flags.md#remote-flags-r)         | All 16 remote leaves. |
| [`[M]` — Mutation flags](./common-flags.md#mutation-flags-m)     | Mutations only.       |
| [`[L]` — Pagination flags](./common-flags.md#pagination-flags-l) | Paginated lists only. |

### Shared options

Shared syntax, types, defaults, and validation live in
[common flags](./common-flags.md). Project-specific requirements are:

- [`--token`](./common-flags.md#--token): every remote command requires an
  effective human JWT. An empty or blank supplied value or a missing effective
  token fails locally.
- [`--file`](./common-flags.md#--file): required where named in the synopsis;
  the resource section defines the body schema and any secret-file policy.
  The command reads no database or server configuration.
- [`--help`](./common-flags.md#--help): available on the group, every nested
  resource group, and every leaf.

Options are single-use unless explicitly marked repeatable. Only `--kind` in
this specification is a repeatable scalar flag. A repeated single-use option,
unknown option, extra positional argument, missing required input, invalid ID,
or invalid input document fails before a mutation is sent. Service commands
reject `--config`. The `cli.yaml` lookup and private-file checks follow the
shared client rules; it is not a server configuration file.

Unless a resource section says otherwise, a command accepts only the inputs
in its inventory synopsis. Positional arguments map to the named route
parameters; filter flags map to the query fields defined below. A JSON input
file supplies the body, never an identity override. GET requests have no body.
Endpoint selects the server, token supplies the `Authorization` header, and
`--help` is never sent. Read-only commands reject the mutation replay option;
commands without `[L]` reject pagination options.

### Scalar types

- `ProjectId`: opaque `project_<ulid>` string; the ULID suffix is canonical,
  uppercase, and 26 characters. Reject bare ULIDs and other entity prefixes.
- `BindingId`: `binding_<ulid>`, under the [Project identities](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-identities-of-the-project-service).
- `CredentialName`: the name of a custody credential, under the [custody record contract](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/custody.impl.md#the-credential-store-record). A binding names a credential and never a revision.
- A `BindingId` names one revision of a binding, and a record pins it. The latest revision of a binding states its current configuration.
- Binding-set `version`: positive JSON safe integer that the service returns; the caller copies it without arithmetic.
  The binding-set version is 1 plus the number of binding rows of the project, under the [binding store ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-binding-store).
  A new project starts at binding-set version `1`.
  A write raises the version by the number of rows that it inserts.
  `1` is the lower bound of every version.
- Binding `revision`: positive JSON safe integer. A new binding starts at revision `1`, and each revision of the binding increments it.
  A supplied version identifies a value from the server.
  The server rejects a fraction or a numeric string.
- `Timestamp`: JSON safe integer of Unix milliseconds in UTC.
- `WorkerName` and `AgentName`: nonempty exact natural-key
  strings from the relevant supported catalog, not prefixed IDs. Versioned
  names such as `coder@1` are whole keys. No alias expansion or latest-version
  default is proposed.

The local [identity helper](../../src/kernel/identity.ts) supplies the prefixed-ULID mechanism; the Project sibling declares the entity prefixes.

### Access and output contract

Every proposed route in the inventory declares **`human` access**. An
authenticated human has server-wide human authority, including all projects
and their binding configuration. No project-member role, owner-only privilege,
or per-project ACL is assumed. A machine JWT does not authorize configuration
or secret selection. A caller-supplied project, binding, or actor field is not
authentication; requests contain no `caller` or `human_identity` override.

Ordinary success prints one JSON value and exits `0`. A list prints one page
with required proposed fields `items` (array) and `next_cursor` (nonempty opaque
string, or `null` on the final page). It fetches no further pages implicitly.
Binding and effective-configuration reads also report `binding_set_version`.
Mutation results include the proposed `idempotency_key` CLI field alongside
the operation result. They contain metadata and credential references, never
credential material.

Failures exit nonzero with a diagnostic that does not echo secrets. Proposed
route failures distinguish invalid input, unauthenticated caller, absent or
wrong-kind resource, and optimistic-concurrency conflict. Exact error codes,
statuses, result envelopes, timeouts, cancellation declarations, and body-size
bounds must be adopted in each operation contract. A transport timeout or
`Indeterminate` result is not proof that a mutation failed. Print its replay
key without secrets so the caller can reconcile or retry.

The existing [client result mechanism](../../src/gateway/client-result.ts)
generates mutation keys and distinguishes completed, failure, and indeterminate
results. The current [Gateway replay implementation](../../src/gateway/idempotency.ts)
is in memory and bounded by its configured TTL; restart loses it. The shared
[same-key retry rules](./other.md#idempotency-and-retries) apply, but that page's
SQLite implementation note predates the in-memory implementation.
This specification promises no exactly-once behavior across restart. A project name is the natural key of project creation: a retry after a restart that names an existing project returns 409 with `project.name.conflict`, and the CLI prints the code, the `status` row and the `details` row with the holder identity. A rename targets a project ID and commits in one transaction; the last write wins under the unique name. A retry after a restart checks the name holder again. A binding-set edit has a version precondition,
but a retry after a committed edit and restart can encounter a stale version
instead of replaying the old answer.

[project-contract]: https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/HANDOFF.md#project-service

## Command inventory and synopsis

Each row is one leaf command; its synopsis follows `kanthord project`
and includes every positional argument, command-specific option, and applicable
shared-option marker. Route parameters are placeholders, and path resource
names are singular.

All 23 commands have `[R]` and `human` access. The nine mutations have `[M]`; the four paginated lists have `[L]`.
Blocked commands link their items in [HANDOFF Project Service](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/HANDOFF.md#project-service).

| #   | Synopsis after `kanthord project`                                                                       | HTTP route                                                                                                                                                                                                                                                                           | Operation ID                                                                                                                                                    | Access/status        |
| --- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 1   | `create --name <name> [M] [R]`                                                                          | `POST /api/project`                                                                                                                                                                                                                                                                  | `project.create`                                                                                                                                                | `human`; implemented |
| 2   | `list [L] [R]`                                                                                          | `GET /api/project`                                                                                                                                                                                                                                                                   | `project.list`                                                                                                                                                  | `human`; implemented |
| 3   | `get <project-id> [R]`                                                                                  | `GET /api/project/:project_id`                                                                                                                                                                                                                                                       | `project.get`                                                                                                                                                   | `human`; implemented |
| 4   | `rename <project-id> --name <name> [M] [R]`                                                             | `PATCH /api/project/:project_id`                                                                                                                                                                                                                                                     | `project.rename`                                                                                                                                                | `human`; implemented |
| 5   | `binding list <project-id> [--kind <kind> ...] [--state <state>] [L] [R]`                               | `GET /api/project/:project_id/binding`                                                                                                                                                                                                                                               | `project.binding.list` **[blocked][project-contract]**                                                                                                          | `human`; implemented |
| 6   | `binding get <project-id> <binding-id> [R]`                                                             | `GET /api/project/:project_id/binding/:binding_id`                                                                                                                                                                                                                                   | `project.binding.get` **[blocked][project-contract]**                                                                                                           | `human`; implemented |
| 7   | `binding export <project-id> [R]`                                                                       | `GET /api/project/:project_id/binding-set`                                                                                                                                                                                                                                           | `project.bindingSet.get`                                                                                                                                        | `human`; implemented |
| 8   | `binding apply <project-id> --file <path> [M] [R]`                                                      | `PUT /api/project/:project_id/binding-set`                                                                                                                                                                                                                                           | `project.bindingSet.write`                                                                                                                                      | `human`; implemented |
| 9   | `binding revision list <project-id> <binding-id> [L] [R]`                                               | `GET /api/project/:project_id/binding/:binding_id/revision`                                                                                                                                                                                                                          | `project.bindingRevision.list`                                                                                                                                  | `human`; implemented |
| 10  | `agent list <project-id> <worker-binding-id> [L] [R]`                                                   | `GET /api/project/:project_id/binding/:binding_id/agent`                                                                                                                                                                                                                             | `project.agentConfiguration.list`                                                                                                                               | `human`; implemented |
| 11  | `agent get <project-id> <worker-binding-id> <agent-name> [R]`                                           | `GET /api/project/:project_id/binding/:binding_id/agent/:agent_name`                                                                                                                                                                                                                 | `project.agentConfiguration.get`                                                                                                                                | `human`; implemented |
| 12  | `binding verify <project-id> <binding-id> [R]`                                                          | `POST /api/project/:project_id/binding/:binding_id/verify`                                                                                                                                                                                                                           | `project.binding.verify`                                                                                                                                        | `human`; implemented |
| 13  | `binding check <project-id> --file <path> [R]`                                                          | `POST /api/project/:project_id/binding/check`                                                                                                                                                                                                                                        | `project.binding.check`                                                                                                                                         | `human`; implemented |
| 14  | `pause <project-id> [M] [R]`                                                                            | `POST /api/project/:project_id/pause`                                                                                                                                                                                                                                                | `project.pause`                                                                                                                                                 | `human`; implemented |
| 15  | `resume <project-id> [M] [R]`                                                                           | `POST /api/project/:project_id/resume`                                                                                                                                                                                                                                               | `project.resume`                                                                                                                                                | `human`; implemented |
| 16  | `environment show <project-id> <binding-id> [R]`                                                        | `GET /api/project/:project_id/binding/:binding_id/environment`                                                                                                                                                                                                                       | `project.binding.environment.get`                                                                                                                               | `human`; implemented |
| 17  | `environment set <project-id> <binding-id> --file <path> [M] [R]`                                       | `PUT /api/project/:project_id/binding/:binding_id/environment`                                                                                                                                                                                                                       | `project.binding.environment.set`                                                                                                                               | `human`; implemented |
| 18  | `environment list <project-id> [R]`                                                                     | `GET /api/project/:project_id/environment`                                                                                                                                                                                                                                           | `project.environment.list`                                                                                                                                      | `human`; implemented |
| 19  | `environment rebuild <project-id> <binding-id> [M] [R]`                                                 | `POST /api/project/:project_id/binding/:binding_id/environment/rebuild`                                                                                                                                                                                                              | `project.binding.environment.rebuild`                                                                                                                           | `human`; implemented |
| 20  | `environment export <project-id> <binding-id> [R]`                                                      | `GET /api/project/:project_id/binding/:binding_id/environment`                                                                                                                                                                                                                       | `project.binding.environment.get`                                                                                                                               | `human`; implemented |
| 21  | `environment unset <project-id> <binding-id> [M] [R]`                                                   | `PUT /api/project/:project_id/binding/:binding_id/environment`                                                                                                                                                                                                                       | `project.binding.environment.set`                                                                                                                               | `human`; implemented |
| 22  | `environment secret set <project-id> <binding-id> <variable> --credential <name> --file <path> [M] [R]` | `GET /api/project/credential/:credential_name`, `POST /api/project/credential`, `POST /api/project/credential/:credential_name/revision`, `GET /api/project/:project_id/binding/:binding_id`, `GET /api/project/:project_id/binding-set`, `PUT /api/project/:project_id/binding-set` | `project.credential.get`, `project.credential.create`, `project.credential.rotate`, `project.binding.get`, `project.bindingSet.get`, `project.bindingSet.write` | `human`; implemented |
| 23  | `environment suite-pass plan <project-id> <binding-id> [R]`                                             | `GET /api/project/:project_id/binding/:binding_id/suite-pass/plan`                                                                                                                                                                                                                   | `project.binding.suite_pass.plan.get`                                                                                                                           | `human`; implemented |

- Rows 5 and 6 keep their marks under HANDOFF Project Service, not for the storage credential record type.
- Server-wide credential routes belong to `/api/llm/credential`, `/api/repository/credential` and `/api/storage/credential`. The environment secret routes belong to `/api/project/credential`. Provider check belongs to `/api/llm/provider/check` and is not under `/api/project`.
- There are 23 distinct route operations for the 23 CLI leaves. `environment export` reads the route of `environment show`, and `environment unset` writes the route of `environment set`. `environment secret set` calls three operations that no other leaf calls: `project.credential.get`, `project.credential.create` and `project.credential.rotate`.

## Project resource

Inputs:

- `<project-id>`: required `ProjectId` for `get`, `rename`, `pause` and `resume`; no default.
  Maps to path `project_id`.
- `--name <name>`: required string of 1 to 63 characters for `create` and `rename`: a lower-case letter first, then lower-case letters, digits and hyphens; no
  default. The `--name` help and the `invalid_name` message state this rule. Preserve the supplied value. Maps to body `name`. The client derives no slug or ID. Rename is a proposed convenience over the stored project name, not an
  already-declared lifecycle operation.
- `list` has only the shared page and client options. No name filter, sort
  override, or current-project inference is implied. Lists use descending
  primary-key order under the shared [pagination rule](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/architecture.impl.md#pagination).
  The operation `project.list` also takes the query `id`: one project identity or an array of at most 50, with no CLI flag. It keeps the named projects only.
  Under the read-only identity of a guest-started run, `project.list` answers the projects of the invite only. A foreign `id` answers an empty page.

`create` and `rename` each send exactly `{ "name": <string> }`. `pause` and `resume` send no body. Read commands have no body. Proposed project metadata is
`id`, `name`, `binding_set_version`, `created_at`, `paused_at` and `workspace_directory`, with the scalar types above.
`paused_at` is a `Timestamp` of the pause, or `null` for an active project.
`workspace_directory` is the path of the [workspace directory](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-workspace-directory) of the project, with the home directory written as `~`.
`list.items` holds that metadata; `get` returns one project.
`resume` of a paused project answers `409 project.environment.not_ready` while a repository binding of the project holds an environment that is not `none` or `ready`. The refusal writes nothing and leaves `paused_at`. A binding with no record yet counts as `pending`, and the refusal starts its record. `resume` of an active project runs no environment check.

Creation allocates a project identity and an empty binding set at version `1`.
The server returns that version. A mission belongs intrinsically to its project; it is
not a binding. Creation calls the Mission collaboration `createMission` in the same transaction. The mission starts empty at mission version 1. No operation creates or deletes a mission.
A project name is unique on the server and is the natural key of creation. Creation or rename to a name that another project holds returns 409 with code `project.name.conflict` and the holder identity in `error.details`. A retry of creation after a restart returns 409 when the name exists, and the CLI prints the code, the `status` row and the `details` row with the holder identity. Rename commits in one transaction; the last write wins under the unique name. Rename keeps the same project identity and bindings.

A paused project admits no claim, under the [project pause](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.md#project-pause).
A new project is active. `pause` sets `paused_at` to the time of the pause. `resume` sets it to `null` and wakes the waiting work pulls of the project.
A pause ends no live execution and changes no node, job, binding or registration. A pause of a paused project and a resume of an active project write nothing and answer the project.
Neither command takes an expected version; the last write wins.

No deletion, archival, project membership, or ownership-transfer command is
declared: those lifecycle policies have no basis in the Project design.

## Binding resource and complete-set edits

Inputs:

- `<project-id>`: required `ProjectId` on every binding command; no default;
  path `project_id`.
- `<binding-id>`: required `BindingId` on `get` and `revision list`;
  no default; path `binding_id`. It must belong to the named project.
- `--kind <kind>`: optional, **repeatable scalar flag** on `binding list`.
  Proposed wire enum `repository | worker | storage | conversation`.
  Absent means all supported kinds. Repeated values are ORed; reject duplicate
  values rather than changing their meaning. Maps to repeated query `kind`.
  These are the four binding kinds.
- `--state <state>`: optional enum on `binding list`, proposed values
  `current | removed | all`, default `current`; query `state`.
  The Project Service keeps a removed binding and every revision for the life of the project; `removed` and `all` include retained bindings.
- [`--file`](./common-flags.md#--file): required for `apply`; content is the
  complete `BindingSet` object defined below. No patch, merge, or partial-set mode.

`binding list` returns a page of binding metadata and current configuration.
`binding get` returns one revision of a binding, its configuration, and
proposed metadata `id`, `project_id`, `name`, `kind`, `resource_identity`, `revision`, `created_at`,
and optional `removed_at`. `resource_identity` is a
server-derived normalized string for every kind. Kind and
state filters, `limit`, and `cursor` are the only list query fields.
`binding get` has no kind query.

`binding export` reads one consistent, complete current set and prints exactly
the `BindingSet` shape, ready to save to a named JSON file and
edit. It is not paginated and contains no secret material. It includes the
version used by `apply`. The `bindings` object uses binding names as its keys,
and references use binding-name strings. Output size limits and snapshot consistency need
contracts; concatenating pages of `binding list` is not a substitute for this
read. Shell redirection of this ordinary JSON is permitted.

`binding revision list` returns a page of the revisions of the binding that
`<binding-id>` names, newest first. `binding get` returns any revision by its
identity. Both report retained history, not an
authorization grant. The Project Service keeps a removed binding and every revision for the life of the project. Both commands read the revisions of a removed binding. No sweep deletes them. No revision rollback
command is proposed; copying an old configuration into a new complete-set
write is subject to current validation.

### `BindingSet` request file

The JSON file is the HTTP body. Path `project_id` supplies its project; no body
field can redirect the edit. Required fields have no default. Optional fields
are absent by default, and `null` is invalid unless a future contract explicitly
permits it. Each object is closed except template- or platform-owned objects
whose schemas are explicitly blocked below.

- `version`: **required**, positive safe integer; the exact binding-set version that the client reads. No automatic fetch-and-retry or
  force override on a stale version.
- `bindings`: **required**, object keyed by binding name. A human chooses each
  name, unique inside its project. A name holds 1 to 63 characters: a lower-case
  letter first, then lower-case letters, digits and hyphens. `{}` explicitly
  requests removal of every current binding and succeeds only if all reference
  constraints allow it. There is no default empty object.

Each `BindingEdit` value contains only:

- `kind`: **required**, enum `repository | worker | storage | conversation`.
- `config`: **required**, the kind-specific object below.

Every reference between bindings is a binding-name string of the same
submission, for example `"repository": "kanthord-repo"`. A reference holds
no revision and names no different project. The [binding-set write ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-write-of-a-binding-set)
defines the comparison with the stored current set and the resolution of
references to stored identities.

This example uses the proposed kind-specific fields below:

```json
{
  "version": 1,
  "bindings": {
    "kanthord-repo": {
      "kind": "repository",
      "config": {
        "available": true,
        "platform": "github",
        "address": "git@github.com:kanthorlabs/kanthord.git",
        "strategy": {
          "base_branch": "main",
          "action": {
            "name": "pull_request",
            "follows": { "type": "assessment_passed" }
          }
        },
        "ssh_credential": "kanthorlabs-github",
        "credential": "github-kanthorlabs"
      }
    },
    "general-main": {
      "kind": "worker",
      "config": {
        "worker": "coder@1",
        "worker_instances": ["coder-1"],
        "tags": ["platform.linux"],
        "resource_budget": { "turns": 50, "wall_time_ms": 1800000 },
        "entries": [{ "agent": "swe@1", "reasoning_effort": "high" }]
      }
    }
  }
}
```

The repository credential in this example is an `api_key` of GitHub. The SSH credential is an `ssh` record of `kanthord repository credential ssh-key-create`. Its public key is a deploy key of the repository, and `github.com` holds a pin.

Common to every `config`:

- `available` applies to the repository, storage and conversation kinds. It is a required boolean with no default.
- `false` prevents subsequent resolution. It revokes no upstream authority and cancels no operation in flight.
- A worker binding holds no `available`. An empty `worker_instances` list of a native worker, and `instance_count: 0` of an external harness, make it unavailable.

### Repository configuration — proposed fields

- `platform`: **required**, supported platform-name string; no default and no
  inference from the address. The values are `github`, `gitlab` and `bitbucket`.
  `gitlab` and `bitbucket` are git-only platforms: they take no `credential` and
  permit `push` only. The platform set is extensible, not an arbitrary accepted string.
- `address`: **required**, SSH repository address `git@<host>:<owner>/<repository>.git`; no default. The server connects on port 443 for `ssh.github.com`, `altssh.gitlab.com` and `altssh.bitbucket.org`, and on port 22 for every other host. The address takes no port. An HTTPS address fails. The host must be an SSH host of the platform: `github.com` or `ssh.github.com` for `github`, `gitlab.com` or `altssh.gitlab.com` for `gitlab`, and `bitbucket.org` or `altssh.bitbucket.org` for `bitbucket`. The server reads no SSH configuration, so an SSH alias such as `git@kanthorlabs.github.com:` fails. The host must hold a pin of `kanthord repository host-key pin`.
- Unsupported addresses and contradictory platform/address combinations fail.
- `strategy`: **required**, `RepositoryStrategy` object below. It has no inferred base branch, action or trigger.
- `ssh_credential`: **required**, one `CredentialName` of platform `ssh`; no default. Custody holds its private key. Each network git operation of the binding uses that key through a private SSH agent.
- `credential`: **optional**, one `CredentialName` of platform `github`; absent by default. A git-only platform refuses it with `project.bindings.repository.action_unsupported`. It serves every platform action of the Intake Service and the check of a request evidence. The action `pull_request` requires it, else the write fails with `project.bindings.repository.credential_required`.
- `prompts`: **optional**, object with three optional keys; absent by default. A key outside the three keys refuses the write as a validation failure.
  - `instruction_file`: a repository path, for example `AGENTS.md`, `CLAUDE.md` or `docs/agent-rules.md`; absent by default. The path is relative, uses `/`, holds no `.` segment, no `..` segment, no empty segment, no backslash and no control character, and holds at most 255 bytes. It takes no `@<commit>` form. Help: "Name one file, for example AGENTS.md. Its text joins the default standard of every agent. KanthorD reads no nested file. Leave the field empty when the file holds advice or instructions for an interactive tool."
  - `repository`: the stored Repository prompt, one text for every agent of the binding.
  - `agents`: object that maps an agent name of the catalog to one Binding prompt text. The keys are `swe@1`, `re@1`, `pe@1` and `ops@1`, and each key is optional. A key outside the catalog refuses the write as a validation failure.
  - The server composes the parts of each repository binding into the system prompt of every native agent on that repository, in this order: the instruction file under the heading `Repository prompt of repository <name>, file <path>:`, the text of `repository` under `Repository prompt of repository <name>, set in KanthorD:`, and the text of `agents[<agent>]` under `Binding prompt of repository <name>:` for that agent only. An absent key, an empty string or a blank string adds no text. An absent instruction file adds no part.
  - An execution reads the instruction file at the base commit that the first handover of its attempt pins, never from the node branch. Every later execution of the attempt reads the same commit, and a new attempt pins the base head again. The `pe@1` run reads the file at the commit of the run. A file that is invalid at that commit stops the execution with `agent.prompt.source_invalid`.
  - A save of a new or changed binding that names `instruction_file` reads the file at the head of the base branch, with a 20 s deadline. An absent file passes. A file that is too large, not UTF-8, unreadable or that holds a control character refuses the write. KanthorD reads no nested file, no `*.local.md` file and expands no `@` import.
  - A change of any `prompts` key is a binding revision, so a node keeps the texts of its pinned revision until `mission node rebind`. Environment onboarding treats the new binding id as a changed binding and clears `environment_from_agent`.
  - Help of `repository` and of each text of `agents`: "Each work-product sentence is a rule. The reviewer judges a violation as a blocker. A rule about the method, the tools, the repository operations or the release is guidance: the reviewer reports a violation as a suggestion."
  - Help of `agents["re@1"]`: "Put each rule that the reviewer judges into the Repository prompt, so the coder reads it too. Use this text only to relax the judgement of a rule."
- `environment`: **optional**, one `devcontainer.json` document as a JSON object; absent by default. It is the stored environment of the repository binding. Its keys keep the names of the devcontainer specification, for example `image`, `build`, `features`, `containerEnv`, `remoteEnv`, `onCreateCommand`, `updateContentCommand` and `postCreateCommand`. A lifecycle command is a string, an array of strings, or an object of strings and arrays; another type refuses the write. A change of `environment` alone is a binding revision and runs no repository check. [Binding environment](#binding-environment) states how KanthorD uses it.
- `environment_secrets`: **optional**, object that maps an environment variable name to one `CredentialName` of platform `environment_secret`; absent by default. A name matches `^[A-Z_][A-Z0-9_]*$`. The object holds at most 16 names. Each value names a live `environment_secret` credential. A name that does not match, a seventeenth name, or a value that names an absent, archived or other-platform credential refuses the write with `project.bindings.repository.environment_secret_invalid`. A value that is no string refuses the write as a validation failure. [Environment secrets](#environment-secrets) states how KanthorD uses the key.
- `link_trust`: **optional**, object `{ actor_ids }`; absent by default. Only a repository binding of platform `github` takes it; a binding of another platform refuses it with reason `platform_unsupported`. [Link trust](#link-trust) states the rules.
- Each text of `prompts.repository` and `prompts.agents` holds at most 32768 UTF-8 bytes and no control character other than a tab and a newline. Another text refuses the write with `project.bindings.repository.prompt_invalid` and `details: { prompt, reason }`. `prompt` is `instruction_file`, `repository` or an agent name. `reason` is `too_large` or `control_character` for a text, and `path_invalid` for the path. An instruction file that is invalid at the base head refuses the write with `details: { prompt: "instruction_file", reason }`, where `reason` is `too_large`, `not_utf8`, `unreadable` or `control_character`.
- The JSON file holds the prompt text, not a client-side path.

`RepositoryStrategy` contains:

- `base_branch`: **required**, nonblank string accepted as a branch by the
  repository adapter; no default such as `main`. It is the node-branch origin
  and the merge/push target of the configured action.
- `upstream_branch`: **optional**, nonblank string; absent by default. It names the branch that the base branch follows, for example `main` when `base_branch` is a feature branch. A value equal to `base_branch` refuses the write as a validation failure (`gateway.request.validation_failed`) at the `upstream_branch` path. The field lives in the `config` JSON of the binding; no column and no migration hold it.
  - `binding apply` resolves the head of the upstream branch on the remote with the same check as the base branch. A missing upstream branch refuses the write with `project.bindings.repository.base_branch_absent` and `details: { branch }`, where `branch` is the upstream branch.
  - The worker setup carries the field in `repositories[].strategy`.
  - The base refresh of an `implement` node merges `origin/<base_branch>` and then `origin/<upstream_branch>` into the node branch, at the claim and at the release. Each merge is its own merge commit. A conflict runs a conflict turn with the agent, and the conflict instruction names the branch that conflicts. The release first fetches both branches.
  - With no `upstream_branch`, the base refresh merges only the base branch.
  - An `examine` checkout is a full clone, so `origin/<upstream_branch>` resolves in it.

Each `PolicyAction` holds only:

- `name`: **required**, enum `pull_request | push`; no default.
- `follows`: **required**, one of two closed shapes; no default:
  - `type: "assessment_passed"`, with no other members.
  - `type: "action_end_state"` and a required `binding` as a binding-name string, with no other members.
- `landing`: optional, enum `human | kanthord`, default `human`. Only a `pull_request` action holds it; another action with `landing` fails validation at the `landing` path. With `kanthord`, the Intake Service merges the pull request when it performs the action, with the tested commit as the head guard. A refused merge leaves the pull request open for a human. With `human`, a human merges.
- `ignored_checks`: optional, array of at most 32 non-empty check names. Only a `pull_request` action holds it; another action with `ignored_checks` fails validation at the `ignored_checks` path. A landing waits for every check run and every commit status of the pull request head, and for the required contexts of the base branch rules. The list names the only checks that the landing does not wait for.

The action rules follow the [GitHub action catalog](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md).
The key of the action is `<binding name>.<name>`, which the Mission Service freezes at the attempt opening.

- The `action_end_state` shape identifies the configured action of another binding for the same node.
- The binding write refuses the `action_end_state` shape until a retry-safe claim-source contract exists, under the [frozen action rule](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/mission-service.impl.md#the-attempt). The refusal is one issue of the validation failure of `binding apply`, at the `follows` path.
- Absent references and invalid dependency cycles fail validation.
- `pull_request` opens a pull request from the node branch into the base branch. It requires the platform action capability and expects the merge of that pull request.
- `push` lands the node on the base branch. The action performer only records a `branch_push` request. The deferred round of the Mission Service lands the tested tree through the Intake Service. A change that touches a gate file of the binding gets no push; a human lands it. The Intake Service computes the changed gate files on the server.
  - Commit: the land writes one squash commit for each node. The commit holds the tree of the tested commit and has the base tip as its only parent. The push is a plain push, never a force push.
  - Trailers: the message of the commit ends with `KanthorD-Node: <node-id>` and `KanthorD-Tested: <sha>`. The sha is the tested commit.
  - Identity: the author and the committer are the account behind the SSH key of the binding. When the key is a deploy key, the key has no account, and the author is the author of the tested commit.
  - Up to date: the base tip must be an ancestor of the tested commit. When the base branch moved after the assessment, the land pushes nothing and answers `git.base_moved`. The check then answers `conflict`, the node returns to `Available`, and the rework merges the new base and runs a new review. The next land uses the new tested commit.
  - No lock: nothing serializes the lands of two nodes. The remote accepts one push and refuses the other. The refused node follows the up-to-date rule.
  - Refusals: the land reads the stderr of a failed push.
    - A non-fast-forward rejection (`! [rejected]` with `fetch first` or `non-fast-forward`) answers `retryable_refusal`. The rounds of the Mission Service retry it.
    - A refusal by a branch rule (`GH006`, `GH013` or `protected branch`) answers `final_refusal` with the code `git.push_refused` and the first stderr line in the detail. The rounds stop, and the node stays in `External.Requested`. `kanthord mission node check <node-id>` starts the rounds again.
    - A refusal of a workflow file without the `workflow` scope (the GitHub text "refusing to allow ... to create or update workflow ... without `workflow` scope") answers `final_refusal` with the code `git.push_refused` and the message "The binding credential has no workflow scope: <detail>", with the word `workflow` in backticks. The refusal is final and starts no retry. The service checks this refusal before the branch rule refusal.
    - Any other push failure answers `unknown_outcome`. The read-back decides whether the push landed.
  - Ruleset: the ruleset of a `push` target blocks only deletion and force push. A `pull_request` rule or a required check refuses every push. For such a branch, use the action `pull_request` with `landing: kanthord`.
  - Human land: after `git.push_refused`, a human lands the change on the base branch. The human uses a fast-forward of the tested commit, or a commit with the trailer `KanthorD-Tested: <sha>`. Then the human runs `kanthord mission node check <node-id>`. The check finds the tested commit as an ancestor of the base branch, or the trailer, and answers `expected`.
- Each action implies its expected end state and takes no parameter.
- The Mission Service stores the changed gate files that the Intake Service computes at the assessment of a node. Find the binding of the repository before you add a path to `gate_files` in its `.kanthord/affected-tests.json`. Find each node that holds a required action of that binding. Pause each such node in `Evaluating` or `External.Requested`. Then block and unblock it, so that a new assessment reads the new declaration. A human can also land or close the open pull request of a node in `External.Requested`.

Cross-host facts, for a project whose worker instances run on more than one host:

- The remote repository is the only shared git state. Hosts share no checkout and no node branch. A host reads the work of another host only through the remote.
- Landing runs only on the server. The Intake Service lands through a fresh clone of the remote, with the SSH key of the binding. No worker host lands a node.
- The SSH relay signs for the key of the binding on any branch of the repository. A key limits no branch, so a branch rule of the remote is the only guard of a branch.
- A workspace stays on the host of its instance. Each instance measures its own workspace, and footprint cleanup runs for each instance.

Coverage and suitability follow [Repository configuration and policy](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.md#repository-configuration-and-policy).

- Every repository binding requires one `ssh` record. A binding without `credential` permits no platform action.
- Git operations use the private key of the `ssh` record and the pinned host key of the address host. The server reads no host SSH configuration, key or agent.
- Custody checks that the credential has platform `github`, under [suitability](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/custody.impl.md#suitability).
- These checks read no secret material and assert no narrower upstream scope.

### Run a mission on a feature branch

Use this recipe when a mission lands each node into a feature branch (`fix/x`) and the branch must stay current with `main` until the final pull request.
An agent cannot keep a merge commit, because each agent turn becomes one ordinary commit. Only the base refresh of the engine keeps a merge, so the binding names `main` as `upstream_branch`.

1. A human creates the branch from `origin/main` and keeps a permanent ruleset on `feat/*` and `fix/*`: no deletion, no force push and a required check.
2. The binding sets `base_branch` to the feature branch, `upstream_branch: main`, a `pull_request` action and `landing: kanthord`:

   ```json
   {
     "strategy": {
       "base_branch": "fix/x",
       "upstream_branch": "main",
       "action": {
         "name": "pull_request",
         "follows": { "type": "assessment_passed" },
         "landing": "kanthord"
       }
     }
   }
   ```

3. Each node merges `main` into its node branch at the claim and at the release, after it merges the feature branch. Each node lands into the feature branch.
4. One final `examine` node depends on every `implement` node. Its verifications are, each under the 600 s command limit:
   - `git merge-base --is-ancestor origin/main HEAD`. With two or more bindings, the root is the `checkouts` directory, so run `git -C <binding> merge-base --is-ancestor origin/main HEAD` for each binding.
   - The local CI commands of the repository, one command for each verification.
5. A defect that the examine node finds becomes a fix-node proposal. A human decides the proposal.
6. A human opens one pull request from the feature branch to `main` and merges it with squash after CI.
7. Nobody rebases or force-pushes the feature branch.

### Conversation configuration

A `conversation` binding names one external conversation source of its project, which a node follows through its links.
A project holds any number of conversation bindings.
This version supports the platforms `github`, `jira` and `slack`.
A `github` binding holds these fields:

- `available`: **required** boolean, with no default.
- `platform`: **required**, the value `github`.
- `repository`: **required**, `<owner>/<repo>` of the GitHub repository.
- `credential`: **required**, one `CredentialName` of platform `github`. Custody checks the platform at the write. The write makes no platform call.
- `reply_policy`: **optional**, `{ "follows": { "type": "assessment_passed" } }`. Another value refuses the write as a validation failure. A `reply_policy` gives the binding the action `reply` and the key `<binding name>.reply`. A node derives one `reply` action for each link of its pinned revision that names the binding, with the key `<binding name>.reply.<position>`.
- `link_trust`: **optional**, object `{ actor_ids }`. [Link trust](#link-trust) states the rules.
- `inbox`: **optional**, object `{ actor_id, handle }`; absent by default. [Inbox](#inbox) states the rules.

The resource identity of a `github` conversation binding is `conversation:github:<repository>`.

A `jira` binding names one Jira Cloud project. Its `config` holds these fields:

- `available`: **required** boolean, with no default.
- `platform`: **required**, the value `jira`.
- `site`: **required**, the Jira Cloud site. It ends with `.atlassian.net`: one host label of letters, digits and hyphens, then `.atlassian.net`. The match ignores case. Another domain refuses the write as a validation failure.
- `project_key`: **required**, the key of the Jira project. It matches `^[A-Z][A-Z0-9_]{1,9}$`. A lower-case key refuses the write as a validation failure.
- `credential`: **required**, one `CredentialName` of platform `jira`. Custody checks the platform at the write, so a credential of platform `github` refuses the write with the custody suitability code. The write makes no platform call.
- `reply_policy`: **optional**, as for `github`.
- `link_trust`: **optional**, object `{ actor_ids }`. [Link trust](#link-trust) states the rules.

The key `inbox` is no field of a `jira` binding. A `jira` binding that holds it refuses the write with 400 `project.bindings.inbox_invalid` and reason `platform_unsupported`.

The resource identity of a `jira` binding is `conversation:jira:<site>/<project_key>`, with the site in lower case and the key in upper case. The conversation resource that a link and an inbound name is `<site>/<project_key>`.

A `slack` binding names one Slack workspace. Its `config` holds these fields:

- `available`: **required** boolean, with no default.
- `platform`: **required**, the value `slack`.
- `team_id`: **required**, the id of the Slack workspace. It matches `^T[A-Z0-9]{2,31}$`. Another form refuses the write as a validation failure.
- `credential`: **required**, one `CredentialName` of platform `slack`, the user token `xoxp-` of the developer. Custody checks the platform at the write, so a credential of platform `github` refuses the write with the custody suitability code. The write makes no platform call.
- `reply_policy`: **optional**, as for `github`.
- `link_trust`: **optional**, object `{ actor_ids }`. [Link trust](#link-trust) states the rules.

The key `inbox` is no field of a `slack` binding. A `slack` binding that holds it refuses the write with 400 `project.bindings.inbox_invalid` and reason `platform_unsupported`.

The resource identity of a `slack` binding is `conversation:slack:<team_id>`. The conversation resource that a link and an inbound name is `<team_id>`.

```json
{
  "kind": "conversation",
  "config": {
    "available": true,
    "platform": "github",
    "repository": "acme/app",
    "credential": "github-acme",
    "reply_policy": { "follows": { "type": "assessment_passed" } },
    "link_trust": { "actor_ids": ["583231", "9919"] },
    "inbox": { "actor_id": "583231", "handle": "ulrich" }
  }
}
```

```json
{
  "kind": "conversation",
  "config": {
    "available": true,
    "platform": "jira",
    "site": "acme.atlassian.net",
    "project_key": "KD",
    "credential": "jira-acme",
    "reply_policy": { "follows": { "type": "assessment_passed" } },
    "link_trust": { "actor_ids": ["712020:0a1b2c3d-4e5f"] }
  }
}
```

```json
{
  "kind": "conversation",
  "config": {
    "available": true,
    "platform": "slack",
    "team_id": "T01ABCDEF",
    "credential": "slack-acme",
    "reply_policy": { "follows": { "type": "assessment_passed" } },
    "link_trust": { "actor_ids": ["U01ABCDEF"] }
  }
}
```

A node names a conversation binding beside its repository bindings. Both intents accept zero or more conversation bindings.

### Link trust

`link_trust` holds the accounts whose updates a node follows without a human decision. It is a key of a repository binding of platform `github` and of a conversation binding.

- `actor_ids`: a list of at most 32 distinct immutable account ids. A GitHub id matches `^[1-9][0-9]{0,15}$`. A login such as `octocat` is no id. A Jira id is an Atlassian account id and matches `^[A-Za-z0-9:_-]{1,128}$`. A Slack id is a user id and matches `^[UW][A-Z0-9]{2,31}$`. The platform of the binding picks the pattern.
- A key outside `actor_ids` refuses the write as a validation failure.
- An invalid value refuses the write with 400 `project.bindings.link_trust_invalid` and `details: { binding, field, reason, actor_id }`. `field` is `actor_ids`.
- `reason` is `type_invalid` for a value that is no object, an `actor_ids` that is no list of strings, or an id that is no string. It is `too_many` for more than 32 ids, `duplicate` for a repeated id, `id_invalid` for an id that does not match the pattern of its platform, and `platform_unsupported` for a repository binding of a platform other than `github`.
- `actor_id` holds the refused id for `duplicate` and `id_invalid`, and is null for the other reasons.

### Inbox

`inbox` names the developer whose threads the inbox of the project holds. It is a key of a conversation binding of platform `github`. A conversation binding of platform `jira` or `slack` refuses it with 400 `project.bindings.inbox_invalid` and reason `platform_unsupported`.

- `actor_id`: **required**, the numeric GitHub user id of the developer, as a string. It matches `^[1-9][0-9]{0,15}$`, the id form of `link_trust`. A login such as `octocat` is no id.
- `handle`: **required**, the GitHub login of the developer. It matches `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$`.
- A key outside `actor_id` and `handle` refuses the write as a validation failure.
- A repository binding refuses the key with 400 `project.bindings.inbox_invalid` and reason `platform_unsupported`.
- An invalid value refuses the write with 400 `project.bindings.inbox_invalid` and `details: { binding, field, reason }`. `field` is `inbox` for a value that is no object or a refused binding, `actor_id` or `handle` for the named member.
- `reason` is `type_invalid` for a value that is no object, or an `actor_id` or `handle` that is no string. It is `id_invalid` for an `actor_id` that does not match the pattern, `handle_invalid` for a `handle` that does not match the pattern, and `platform_unsupported` for a repository binding, a `jira` conversation binding or a `slack` conversation binding.
- A resource that a binding with `inbox` of another project names refuses the write with 409 `project.bindings.inbox_taken` and `details: { resource_identity, project_id }`. `project_id` is the other project. The same resource without `inbox` stores.
- A change of `inbox` creates the next binding revision, as every binding write does.

### Worker and agent configuration — proposed fields

A worker binding's `config` adds:

- `worker`: **required**, `WorkerName`; no default. It must name a registered
  static template. The native templates are `coder@1` and
  `reviewer@1`; examples involving `tdd@1` do not make that worker available.
- `worker_instances`: **required** for a native worker at every placement, a list of 0 to 64 unique names of live instances of the worker. The names can belong to different placements. The length of the list is the instance count of the binding, and a read answers it as `instance_count`. An empty list disables the binding for new claims. A revision to an empty list ends no registration: each removed instance drains, its live execution finishes, and the binding gets no new claim. A write without the field is refused with `project.bindings.worker.instances_required` and `details: { binding }`. A value that is no list of at most 64 unique names is refused with `project.bindings.worker.instances_invalid` and `details: { binding, instance }`. An unknown or archived name is refused with `project.bindings.worker.instance_unknown` and `details: { binding, instance }`. A name of an instance of another worker is refused with `project.bindings.worker.instance_worker_mismatch` and `details: { binding, instance, worker }`. A `container` instance is listed by at most one live worker binding over every project. A second listing is refused with `project.bindings.worker.instance_shared` and `details: { binding, instance, listed_by: { project_id, binding } }`. An external-harness worker forbids this field with `project.bindings.worker.field_forbidden`.
- `instance_count`: **required** for an external-harness worker, integer from 0 to 64; no default. The value 0 makes the binding unavailable and ends its registrations. An invalid value refuses the write with `project.bindings.worker.instance_count_range`. A native worker forbids this field and a write that carries it is refused with `project.bindings.worker.field_forbidden`.
- `placement`: a worker binding states no placement. The placement belongs to each instance. Every worker binding forbids this field, and a write that carries it is refused with `project.bindings.worker.field_forbidden`. A read answers no `placement`.
- `environment`: **optional** for a native worker, the name of a repository binding. A worker binding that lists a `container` instance names one repository binding through this key. An absent key names the only repository binding of the project. A key that names no repository binding refuses the write with `project.bindings.worker.environment_unknown` and `details: { binding, environment }`. An absent key on a binding that lists a `container` instance, with two or more repository bindings, refuses the write with `project.bindings.worker.environment_required` and `details: { binding }`. A binding that lists no `container` instance accepts the key and ignores it for the image. An external-harness worker forbids this field with `project.bindings.worker.field_forbidden`. The server stores the key as written. A read answers `environment` as the resource identity of the named repository binding when the binding lists a `container` instance, else `null`, and also `null` when the project holds no repository binding.
- `tags`: **optional** for every worker, a list of unique tags. Absence reads as `[]`. Each tag matches `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$` and holds at most 64 bytes. A nonlist value, a repeated tag or a malformed tag refuses the write with `project.bindings.worker.tags_invalid` and `details: { binding, tag }`. `tag` is `null` for a nonlist value or a nontext item. A change of `tags` creates the next revision of the binding.
- `resource_budget`: **optional** for a native worker, `{ turns, wall_time_ms }`.
  Both fields are required positive safe integers. Absence uses the template
  budget; presence overrides it. [Stop and budget](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/worker-service.impl.md#stop-and-budget)
  sets both native defaults to `{ turns: 200, wall_time_ms: 7200000 }`.
  External-harness workers declare no resource budget and reject this field.
- `entries`: **optional**, array of `AgentEntry`, absent by default, meaning
  every native agent uses its enabled global enablement's default configuration.
  Agent names must be unique. An external-harness worker forbids this field:
  its harness selects and authenticates inference.

Each `AgentEntry` has required `agent`, the exact `AgentName` declared by the
worker, and one of the two [entry forms](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/worker-service.vocabulary.md#entry):

- Tuning: `model_identifier`, `reasoning_effort` or both. It keeps the default
  agent provider and inherits each absent value from the enablement.
- Complete: `agent_provider`, `model_identifier` and `reasoning_effort`, all
  required. It inherits nothing. `agent_provider` names a provider of this
  agent's enablement, not an arbitrary credential.

An entry can also hold `fallback_configurations`, an array of at most 7 complete
`{ agent_provider, model_identifier, reasoning_effort }` entries. A named field
replaces the enablement tail whole. `[]` means no fallback. An omitted field
inherits the enablement tail. An entry with only `fallback_configurations` keeps
the default head. A duplicate `(agent_provider, model_identifier)` inside the
field, or an entry equal to the head of the entry, answers
`400 agent.configuration.fallback_duplicate`.

`model_identifier` is a nonblank string. `reasoning_effort` is one of `off`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`. An entry holds no `options`.
The write refuses nonempty `options`; the native option schemas are empty.

The [Worker validation contract](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/worker-service.impl.md#agent-configuration-validation)
checks the allowlist before the merge and the whole configuration after it.
The Project write calls `validateEntry` for every agent, including an agent
without an explicit entry, inside the transaction. A write is refused when an
agent of the worker has no enabled enablement; the refusal names the agent.
The proposed code is `agent.enablement.unavailable`. Model and reasoning
validation use the proposed Worker codes in [Worker](./worker.md#error-codes).
The Project Service holds entries and asks the Worker Service for effective
configuration; it resolves none itself. A later disablement refuses resolution
and leaves the worker binding in place.
Two bindings of one worker can have equal configuration and independent counts.

The [Scheduler match](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/scheduler-service.md#match) compares the tags of each worker binding with the tags of each node.
A binding-set write reads the unmatched pairs of the project before and after its change, in its transaction.
A pair that the after read holds and the before read lacks refuses the write with `409 project.bindings.worker.node_unmatched` and `details: { node_ids }`.
The refusal writes no row. An unmatched pair that exists before the write refuses no write.
Configure the worker bindings of a project before the first import, because a node write also refuses an unmatched pair.

### Storage configuration

A `storage` binding names one S3-compatible bucket for the object evidence of its project.
A project holds any number of storage bindings.
Its `config` holds `available` and these required fields, with no defaults:

- `endpoint`: URL of the S3-compatible service.
- `bucket`: nonblank bucket name, such as `atlas-evidence`.
- `region`: nonblank region.
- `prefix`: text for the server-generated object-key prefix.
- `credential`: `CredentialName` of a custody credential, never inline secret material.

`credential` names a credential of platform `s3` under the [storage configuration contract](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#storage-configuration).
The [credential record contract](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/custody.impl.md#the-credential-store-record) defines its key pair, suitability and session-token exclusion.
The service validates field types, the endpoint URL and the custody reference at write and resolution.
Its use check sends `{ credential, platform: s3 }` to custody and compares no
metadata. The endpoint, bucket, region and prefix here serve work; credential
metadata serves the healthcheck. A key for another S3 service can pass the use
check and fail at its first upload.
An absent field or an invalid value refuses the write.
The binding write probes no store capability.
kanthord enforces no object immutability; it records the object version when the store returns one.
A human who disables versioning accepts that choice.
A node without a storage binding accepts only inline evidence content.

The Intake Service signs a presigned grant with the material that custody releases, for one operation on one object.
A PUT grant expires after 1 hour; authorized readers receive a presigned GET through their kanthord component.
The URL is an API answer, never part of the credential handover or the agent context.
The storage credential stays inside the server process.
[Mission upload](./mission.md#host-local-evidence-upload) defines submit, direct PUT and asset complete.

### Write validation and effects

`binding apply` validates the whole submitted set before committing it in one
Project transaction. It compares the supplied version with the current
version and refuses a stale one. No network operation belongs in that
transaction. The target rules are:

- One binding per repository, per storage bucket and per conversation resource; any number per worker.
- Resource identity derives from configuration. A repository identity derives from the platform and from the owner and the repository of its SSH address, never from the host. A worker identity derives from its binding name, a storage identity derives from its endpoint host and its bucket, and a conversation identity derives from its platform and its resource: the repository of a `github` binding, the lower-case site with the upper-case project key of a `jira` binding, and the team id of a `slack` binding.
- A save checks only a new or a changed repository binding. A binding is new when the saved set at the submitted version has no binding of its name. A binding is changed when its kind or a field of its configuration differs from the saved binding.
- For each new or changed repository binding, the save checks that the address host is in the SSH host set of the platform. Another host refuses the write with `project.bindings.repository.address_invalid`.
- Then the save releases the key of the `ssh_credential` under the human identity. It performs one `git ls-remote` with that key and a 30 s deadline before the transaction.
- An address host with no pin refuses the write with `409 repository.host_key.unpinned` and `details: { host }`. No read runs.
- An `ssh` record that holds no generated key refuses the write with `409 repository.credential.ssh_key_legacy`. Rotate the key with `kanthord repository credential ssh-key-rotate`.
- An unchanged repository binding gets no host check, no key release and no SSH read. An unreachable unchanged binding does not block the save.
- A failed or timed-out read refuses the write with `project.bindings.repository.ssh_unreachable` and `details: { failure_reason }`. `failure_reason` is a git value of the [failure reason list](#binding-verify).
- A strategy with more than one action refuses the write.
- The write refuses a reference to an absent, removed, wrong-kind, or other-project
  binding. A reference names a binding in the submission. Constraints involving
  references that other services own need an explicit contract; the CLI does not
  silently rewrite mission nodes.
- The [binding-set write ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-write-of-a-binding-set)
  defines the revision comparison by binding name.
- The write refuses a change to the worker of an existing worker binding under
  the same binding name, under the [validation ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#validation).
  A human removes the old binding and adds a binding with another name in the
  same edit.
- Removal keeps the binding rows and every revision for the life of the project. No sweep deletes them.
- A write equal to the stored set inserts no row and keeps the binding-set
  version. Empty and no-change submissions are still mutations, not read or
  validation commands.

`binding apply` returns the committed `BindingSet` at its new version, and
`binding export` returns the current `BindingSet`, under the
[binding-set write ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-write-of-a-binding-set).
A stale `version` answers 409 `project.binding_set.version_conflict` with the
current version in `error.details`. Binding identities come from `binding list`
and `binding get`.

The answer of `binding apply` holds `stale_pins`, under the
[stale pin ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#stale-pins).
The CLI prints the list as a field of the answer line.

- `stale_pins` holds one item `{ node_id, binding_name, pinned_revision, current_revision }` for each pin of an older revision of a revised binding.
- An older revision is in the current lineage of the binding. It follows the latest tombstone of its group. A pin from before a removal adds no item.
- A pin counts when the node is not terminal and not retired, and the current node revision holds the pin. The pinned node revision of an open attempt does not count.
- `binding_name` and `current_revision` name the new revision. `pinned_revision` is the revision that the node pins.
- A removed binding and a binding with a new resource identity add no item.
- The list is in the order of `node_id`, then `binding_name`. An apply with no revised binding answers `[]`.
- The list is read only. No pin moves. Run `kanthord mission node rebind` to move a node to the current revision.
- A replay with the same idempotency key answers the stored answer, with the list of the first apply, until a restart of the daemon.
- `environment set` and `environment unset` answer the same list.

Use this one write operation to add repositories, add workers, configure
agent entries, change repository strategy, set resource budgets and instance
counts, enable/disable a binding,
replace a resource or remove a binding. There is no
separate partial-update route for each field. A future convenience command
would still need the same explicit version and atomic complete-set semantics.

### Binding verify

`binding verify` calls `project.binding.verify`, a read under `human` access, under the
[binding verify ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-binding-verify).
The required `ProjectId` and `BindingId` map to `params.project_id` and `params.binding_id`. Query is empty and body absent. The command takes no mutation key and rejects `--idempotency-key`.
It checks one repository binding and stores no result.

- It runs the host set check, the pin check and the SSH read of the address of the named revision with the deadline of the resource healthcheck. The SSH read uses the key of the `ssh_credential` that custody releases under the human identity.
- Then it calls the record verify of the `ssh_credential` and of the `credential` of that revision.

HTTP `200` answers `{ address, ssh_credential, credential }`. `credential` is null for a binding without a credential. Each value is the health entry `{ status, capability, failure_reason }`:

- `status` is `healthy`, `unhealthy` or `unknown`.
- The `address` entry has the capability `network git read`. A host outside the set, an unpinned host, a key that does not load or a failed read answers `unhealthy`. A check that exceeds its deadline answers `unknown`.
- `failure_reason` is null for a `healthy` entry only. Every other `address` entry carries a value of the list below. A git read that exceeds its deadline carries `deadline_exceeded`.
- The `ssh_credential` and `credential` entries are the answers of the record verify.

The failure reasons of the `address` entry:

| Value                  | Cause                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `address_invalid`      | The address is invalid, or its host is outside the SSH host set of the platform. No read runs.                                                                              |
| `host_key_unknown`     | The address host holds no pin, and no read runs. Or ssh writes "Host key verification failed".                                                                              |
| `host_key_changed`     | ssh writes "REMOTE HOST IDENTIFICATION HAS CHANGED". Compare the fingerprint with the published one, then pin again.                                                        |
| `identity_unavailable` | The `ssh` record holds no generated key, the key does not parse, or the SSH agent does not start or load the key. Rotate the key. If the fault stays, read the server log.  |
| `key_refused`          | ssh writes "Permission denied (publickey)".                                                                                                                                 |
| `repository_not_found` | The remote writes "Repository not found", or GitLab writes "The project you were looking for could not be found". A deploy key of another repository also gives this value. |
| `host_unreachable`     | ssh writes "Could not resolve hostname", "Connection timed out", "Connection refused", "Operation timed out", "No route to host" or "Network is unreachable".               |
| `deadline_exceeded`    | A git read exceeds its deadline. The host answers too slowly or not at all. Verify again.                                                                                   |
| `unclassified`         | Any other failure.                                                                                                                                                          |

The server reads only the lines of ssh and of the remote, because git translates its own lines. No remote text reaches the client.

A refusal of the record verify refuses the request with its own code.
A binding that is absent, belongs to another project, is removed or is no repository binding answers `404 project.binding.not_found`.

### Binding environment

`environment show` calls `project.binding.environment.get`, a read under `human` access. `environment set` calls `project.binding.environment.set`, a mutation under `human` access. `environment list` calls `project.environment.list`, a read. `environment rebuild` calls `project.binding.environment.rebuild`, a mutation with no body. `environment export` calls `project.binding.environment.get`. `environment unset` calls `project.binding.environment.set` with the body `{ environment: null }`. The required `ProjectId` and `BindingId` map to `params.project_id` and `params.binding_id`. `<binding-id>` names a revision of a repository binding. KanthorD never writes to the repository.

The environment of a repository binding comes from the first source that exists. The order depends on the placements of the instances that the worker binding lists. The worker binding names the repository binding:

- When the binding lists a `container` instance, the order is `stored`, `repository`, `detected`, `universal`.
- When the binding lists only `server` or `worker` instances, the order is `stored`, `detected`, `none`. `environment show` names a repository devcontainer in `reason`, and KanthorD runs none of its commands.

The sources are:

1. `stored`: the key `environment` of the repository binding configuration.
2. `repository`: the file `.devcontainer/devcontainer.json` of the repository at the head of the base branch.
3. `detected`: a document that KanthorD derives from the files of the repository at the head of the base branch.
4. `universal`: the fixed document of KanthorD for a repository with no manifest.
5. `none`: no environment.

KanthorD reads the detection files only when no earlier source exists. It reads these files: `.nvmrc`, `.node-version`, `package.json`, `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `.python-version`, `pyproject.toml`, `requirements.txt`, `uv.lock`, `poetry.lock`, `go.mod`, `Cargo.toml`, `rust-toolchain.toml`, `rust-toolchain`, `pom.xml`, `mvnw`, `build.gradle`, `build.gradle.kts`, `gradlew`, `.java-version`, `.tool-versions` and `flake.nix`. It also reads at most 20 files with the extension `.yml` or `.yaml` in `.github/workflows`, in path order. These files enter the digest of the environment. A manifest selects a stack: `package.json` for Node, `pyproject.toml` or `requirements.txt` for Python, `go.mod` for Go, `Cargo.toml` for Rust, and `pom.xml`, `build.gradle` or `build.gradle.kts` for Java. A repository with no manifest has no `detected` source. The first candidate of a stack that parses decides the version, in this order, and the default applies when no candidate parses:

- Node: `.nvmrc`, `.node-version`, `nodejs` of `.tool-versions`, `node-version` of a workflow, `engines.node` of `package.json`. The version is the major number. The default is `24`.
- Python: `.python-version`, `python` of `.tool-versions`, `python-version` of a workflow. The version is the major and minor number. The default is `3.12`.
- Go: `golang` of `.tool-versions`, `go-version` of a workflow, the `go` line of `go.mod`. The version is the major and minor number. The default is `1`.
- Rust: the `channel` of `rust-toolchain.toml`, the `channel` of `rust-toolchain`, the text of `rust-toolchain`, `rust` of `.tool-versions`. The version starts with a digit. The default is `1`.
- Java: `.java-version`, `java` of `.tool-versions`, `java-version` of a workflow. The version is the first number. The default is `21`.

A workflow value counts only for the actions `actions/setup-node`, `actions/setup-python`, `actions/setup-go` and `actions/setup-java`, and only when the value holds no `${{` expression. A repository with one stack gets the image of that stack. A repository with several stacks gets the base image `mcr.microsoft.com/devcontainers/base:bookworm` and one feature for each stack. The document holds the install command of the lock file in `updateContentCommand` and the version commands of the stack in `customizations.kanthord.checks`. A `detected` document of a binding that lists no `container` instance runs only its `checks`. It runs no `updateContentCommand` and no `postCreateCommand`.

The `universal` environment is the file `static/environment/universal.json` of KanthorD. It holds the image `mcr.microsoft.com/devcontainers/base:bookworm`, the features Node `24`, Python `3.12`, Go `1.25` and Java `21`, and the checks `node --version`, `python --version`, `go version` and `java -version`. It has no `updateContentCommand`, so it installs no project dependency. It applies only when the worker binding lists a `container` instance.

The environment accepts these keys: `image`, `build` with `dockerfile`, `context`, `args` and `target`, `features`, `containerEnv`, `remoteEnv`, `onCreateCommand`, `updateContentCommand` and `postCreateCommand`. The build drops these keys and does not use them: `$schema`, `name`, `forwardPorts`, `portsAttributes`, `otherPortsAttributes`, `hostRequirements`, `remoteUser`, `containerUser`, `updateRemoteUserUID`, `userEnvProbe`, `overrideCommand`, `shutdownAction`, `waitFor`, `postStartCommand`, `postAttachCommand`, `workspaceFolder`, `init`, `appPort` and `secrets`. The build also drops every key of `customizations` except `customizations.kanthord`. The only key of `customizations.kanthord` is `checks`, a list of 0 to 32 nonblank commands. KanthorD refuses every other key with `project.environment.key_refused`, for example `build.options`, `dockerComposeFile`, `runArgs`, `mounts` or `initializeCommand`. These rules also refuse a document with `project.environment.key_refused`:

- A value that holds `${localEnv:` or `${env:`.
- A `build.dockerfile`, a `build.context` or a local feature that leaves the checkout. Each path resolves from the `.devcontainer` directory.
- A `containerEnv` or `remoteEnv` name that does not match `[A-Za-z_][A-Za-z0-9_]*`, or a value with a control character.

The refusal names the key and the reason.

`environment show` answers `{ source, commit, environment, reason, suite_pass }`:

- `source` is `stored`, `repository`, `detected`, `universal` or `none`, under the order of the target.
- For `stored`, `commit` is null, and the command reads no repository.
- For the other sources, the service reads the files at the base branch. It checks that the address host is in the SSH host set of the platform and holds a pin, and custody releases the key of the `ssh_credential` under the service identity of the Project Service. The repository connector resolves the commit of the base branch with `ls-remote` and fetches that commit at depth 1 with no blobs. It then fetches the blobs of the read files. One deadline of 30 s bounds all reads of one request, and the route timeout is 36 s, the read deadline plus the 5 s SSH agent cleanup and 1 s. `commit` is the commit of the base branch. The devcontainer file accepts comments and trailing commas.
- `environment` is the document, or null.
- `reason` names the defect of a repository file that is no valid environment, or the refused key, else null. At a target with no `container` instance, `reason` also names the ignored repository devcontainer when the base commit holds it.
- `suite_pass` is the suite pass state of the repository: `present`, `absent` or null. The service reads `.kanthord/suite-pass.json` at the commit of the base branch, in the same SSH read as the environment files. The file is not part of the digest of the environment. `absent` means that the file does not exist. `present` means that the file exists, also when it is too large or is no UTF-8 text.
- For `stored`, the service reads only `.kanthord/suite-pass.json` at the base branch. When that read fails with a coded error, `suite_pass` is null and the answer keeps the stored environment. An error with no code fails the request. For the other sources, a failed read refuses the request.

`environment suite-pass plan` calls `project.binding.suite_pass.plan.get`, a read under `human` access. It gives the body of `mission.node.create` for the suite pass setup node of one repository binding. The command prints the answer as JSON indented by two spaces, with a final newline. The service reads no repository file.

- The answer is `{ filename, content, tasks, reason }`. `filename` is `suite-pass-setup-<binding name>.md`. `content` is the node file `static/plan/suite-pass-setup.md` of KanthorD, with `bindings` set to the `<binding-id>`. `tasks` is `[]`. `reason` is `Add the suite pass record to <binding name>.`
- The setup node writes `.kanthord/suite-pass.json`, the `.gitignore` exception `!/.kanthord/suite-pass.json`, the record steps and the CI change. With an affected test declaration, it adds `.kanthord/suite-pass.json`, the record steps and the CI workflow file to `gate_files`. Its verifications check the written files.
- Only a binding with a `pull_request` action with `landing: human` gets the proposal. An absent `landing` reads as `human`. Any other binding answers `409 project.suite_pass.not_proposed`.

To accept the proposal, do these steps:

1. Save the answer of `environment suite-pass plan` to a file, and add the key `expected_mission_version` with the current version of the mission.
2. Run `kanthord mission node create <mission-id> --file <path>`.

`environment set` reads a `devcontainer.json` file with `--file`. The file accepts comments and trailing commas. The command sends the body `{ environment }`. The service writes the current binding set again with the new `environment` key of the binding, so the change is a new revision of the binding at the next binding-set version. It answers the answer of `binding apply`. A change of `environment` alone runs no repository check. A node pins the binding revision at its import, but each claim takes the environment of the current revision of that binding, the same input as the image. A repair with `environment set` thus reaches the nodes that wait.

The environment has these effects:

- The Onboarding component of the server builds and proves the environment of each repository binding. It reads the source, computes the digest of the inputs and runs when no proof file exists for that digest. The proof file holds the outcome, the failure, the check results, the number of repairs and the commit of the base branch of the run. The component keeps one record for each repository binding and answers `environment list` from the records and the proof files. A read starts no build.
- The target of a record decides the run. The target is `image` when a worker binding lists a `container` instance and names the repository binding in `environment`, also through its default. The target is `remote` when every listed instance is at the `worker` placement or the project holds only external-harness bindings. In any other case the target is `host`. At `image`, the run builds one image with `devcontainer build` from the accepted keys, which it writes to its own `devcontainer.json` outside the checkout. The build gets only `PATH`, `HOME`, `TMPDIR`, the `XDG_*` variables and the container connection variables of the server. The run adds the KanthorD layer, checks the image, runs the setup commands and the checks, and tags the image only when the proof passes. At `host`, the run exports the base commit into a fresh directory on the server host and runs the setup commands and the checks there, also for a `detected` source. A `detected` setup runs the install scripts of the repository on the server host as the server user, with the `HOME` of that user. At `remote`, the server runs no host command and runs only the push probe.
- The status of a record is one of `none`, `pending`, `building`, `proving`, `ready` and `failed`:
  - `none`: the target has no environment source, or the target is `remote`, and the proof of the digest passed.
  - `pending`: no read of the source has succeeded since the last change of the binding or of its target, or a run waits.
  - `building`: a run builds the image.
  - `proving`: a run proves the setup commands and the checks.
  - `ready`: each proof of the digest passed.
  - `failed`: the proof file of the digest holds a failure at the commit of the last read. A failure at another commit does not count, so the component runs again.
- Each run makes three proofs in this order. The first failed proof ends the run and writes a failed proof file:
  1. The free disk. At `host` and `image`, the run measures the state directory of the server before it exports the base commit. When the free bytes are below `footprint.disk_free_ratio` times the total bytes, the run fails with the class `disk_low`. The `tail` reports `free_bytes`, `total_bytes` and `ratio`. A free disk equal to the limit passes. At `remote`, the run skips this proof.
  2. The push probe. The run starts an empty repository and fetches only the base commit with `git fetch --depth=1`. It runs no full clone. It pushes the base commit to the new branch `kanthord/preflight-<run_id>`, with no new commit and no file change, and then deletes the branch. The delete runs in a `finally` block after the push step starts, with its own deadline of 30 s. After a failed push, the run drops a failed delete, and the push error is the answer. `<run_id>` is the id of the onboarding run. A refusal of the push step by the remote fails the run with the class `push_refused`. The `tail` holds the redacted git error text. A push step error with a known failure reason, for example `deadline_exceeded` or `host_unreachable`, is not a refusal. Every other probe error fails the run with the class `probe_failed`. The `tail` of `probe_failed` is `<reason>: <text>`. `<reason>` is the failure reason of the error, for example `deadline_exceeded`, `host_unreachable` or `key_refused`. `<text>` is the redacted git error text. A refusal for the missing `workflow` scope has the tail "The binding credential has no workflow scope: <detail>", with the word `workflow` in backticks. The probe pushes no workflow file, so it cannot prove the `workflow` scope. The push of a node change to a workflow file proves it, and its refusal is a final refusal that names the `workflow` scope.
  3. The setup commands and the checks of the document, at `host` and `image`. At `remote` and for the source `none`, the run has no document to prove and runs no host command.
- A record is `none` or `ready` only after each proof of its digest passes with the current push credential. The proof file records the push credential of the proof: the `ssh_credential` name of the binding and its newest live revision. A proof file with no push credential, or with another name or revision, is stale for the push credential. A new live revision of the `ssh_credential` or another `ssh_credential` name starts a new run at the next commit read. That run runs the disk check, the push probe and the setup proof, and builds no image again. The digest and the image tag stay the same. A record whose proof file for the digest is absent is `proving` until its run ends. The 60 s commit read and `environment rebuild` start a new run after a failed proof, as for any failed proof. The repair by `pe@1` starts for no proof file of the class `disk_low`, `push_refused` or `probe_failed`.
- A slot starts on the image of the environment that its worker binding names. The slot waits until that environment is `ready`. A worker binding names the repository binding of its `environment` key, else the only repository binding of the project. A slot whose worker binding names no repository binding runs `<worker.container_image>:<version>`. A worker binding that lists a `container` instance claims only the nodes that name the repository binding of its `environment` key.
- The claim skips a node whose repository binding holds an environment that is not `none` or `ready`. The node waits.
- `environment rebuild` discards the proof file and the images of the digest, pulls the base image and runs the environment again. It answers the state of the group with the status of the new run. During an active run of the group, it answers `409 project.environment.run_active`.
- A stored environment wins over the devcontainer files of the other repository bindings. While one binding stores an environment, the worker runs no repository devcontainer setup for the other bindings.
- The component reads the commit of the base branch of a `failed` record each 60 s with `git ls-remote`. A changed commit reads the record again. The component treats the failed proof file of the old commit as absent and proves the environment again at the new commit. The file stays until the new run writes it. At `image`, the run builds only a missing image. The repair count stays with the digest across commits. An unchanged commit starts no read and no run. A repository fix thus applies after the next commit read. The component skips the commit read during a run, a computation or a repair session of the group, and after a change of its target.
- The component reads a `pending` record again each 60 s. A failed read logs `project.onboarding.read_failed` at the `error` level with `project_id`, `binding`, `resource_identity`, `reason` and `failure_reason`. `failure_reason` is null for a failure other than an SSH read. A failed commit read of a `failed` record logs the same record. A failed read with the `reason` of the last logged record of the group logs no record. A successful read, a successful commit read, a change of the binding, a change of its target and a removal of the binding clear the last logged record, so the next failed read logs again.
- When the read of the remote fails at a slot start, the slot uses the environment of the last read of the same binding revisions.
- The setup commands `updateContentCommand` and `postCreateCommand` of a stored or a `detected` document apply at every target. The keys `image`, `build`, `features`, `onCreateCommand`, `containerEnv` and `remoteEnv` still apply only at `image`. The repository devcontainer and the `universal` document apply only when the binding lists a `container` instance.
- The setup writes only inside the checkout, `$HOME` and `/tmp`, because the slot root is read-only. A system install belongs in `onCreateCommand`, which runs at the build as root.
- In each checkout and each clone, the worker runs the `updateContentCommand` and then the `postCreateCommand` of the environment before the agent or the verifications use it. A clone at any placement of a `detected` environment gets that document from the Onboarding record. A container slot of a `universal` environment gets that document from the record. The worker runs the setup commands of the document like the setup commands of a stored document.

`environment list` answers `{ items }`, one environment state for each current repository binding in binding name order. `environment rebuild` answers one environment state. An environment state holds these fields:

- `binding_id`: the identity of the repository binding revision.
- `binding_name`: the name of the repository binding.
- `resource_identity`: the resource identity of the environment group.
- `target`: `image`, `host` or `remote`.
- `source`: `stored`, `repository`, `detected`, `universal` or `none`, or null before the first successful read.
- `status`: `none`, `pending`, `building`, `proving`, `ready` or `failed`.
- `digest`: the digest of the inputs of the environment, or null.
- `tag`: the image tag of the digest at `image`, or null.
- `run_started_at`: the start time of the active run, or null.
- `step_started_at`: the start time of the active step of the run, or null.
- `reason`: the message of the last failed read or run, or null. The message of a failed SSH read ends with `The failure reason is <failure_reason>.`, where `<failure_reason>` is a git value of the [failure reason list](#binding-verify).
- `reason_started_at`: the time when `reason` changed from null to a message, or null when `reason` is null. A later message keeps the time.
- `failure`: the class, origin, execution, command, exit code, output tail, reproduce command and end time of a failed proof, or null.
- `checks`: the command and the exit code of each check of the last proof.
- `repairs`: the number of repairs that the proof file of the current digest records, or 0 when no proof file exists.
- `repairing`: `true` while a repair of the environment runs, else `false`.
- `review_flow`: `null` when the action of the binding is not `pull_request`. For a `pull_request` binding, `off` when `link_trust` holds no actor id, else `on`. `off` means that no pull request review sends a node back. Set `link_trust.actor_ids` of [Link trust](#link-trust) to turn it on. The field offers the flow, is no proof and does not change the status.

`environment export` prints only the `environment` of `environment show` as JSON indented by two spaces, with a final newline. A user who wants one file for KanthorD and the CI commits that output. KanthorD never commits it. A null `environment` stops the command with `cli.project.environment.export.environment_absent`.

`environment unset` sends `{ environment: null }` to the route of `environment set`. The service removes the key `environment` from the binding as a binding revision, so the source returns to the next source of the order of the target. It answers the answer of `binding apply`.

A binding that is absent, belongs to another project, is removed or is no repository binding answers `404 project.binding.not_found`. This also applies to `environment suite-pass plan`.
For `environment show`, a host outside the SSH host set answers `400 project.bindings.repository.address_invalid`. A host with no pin answers `409 repository.host_key.unpinned` with `details: { host }`. An `ssh` record that holds no generated key answers `409 repository.credential.ssh_key_legacy`. A failed or timed-out read answers `422 project.bindings.repository.ssh_unreachable` with `details: { failure_reason }`. A base branch that the remote does not hold answers `422 project.bindings.repository.base_branch_absent`.
A document that is no JSON object or holds a wrong type answers `400 project.environment.invalid` for `environment set`.
A refused key, path or variable answers `400 project.environment.key_refused` with the message `The environment key <key> is refused: <reason>.` and `details: { key, reason }` for `environment set` and `binding apply`. A file that is no valid document stops the command before any request with `cli.project.environment.set.file_invalid`.
For `environment set`, every code of `binding apply` applies.
An absent project answers `404 project.project.not_found`.

### The repair by pe@1

The agent `pe@1` repairs a failed environment. A human enables it with `kanthord agent enablement put pe@1`. The enablement takes a credential with the holder `server`. Without an enabled `pe@1`, a failure stays for the human.

The Onboarding component starts one session after a failed proof. The start follows a run that writes a failed proof file, or an execution that reports an environment failure. A session starts only when each condition holds:

- The target is `image`.
- The class of the failed proof is not `disk_low`, `push_refused` or `probe_failed`.
- The source is `detected`, `universal` or `none`. The source `stored` qualifies only when the last write of the stored environment came from a session of `pe@1`. A binding-set write from another caller clears that mark.
- No session of the group runs, and the failed run did not run for a session.
- The current binding set still gives the group the target of the failed run or execution.
- `pe@1` is enabled.
- `repairs` of the proof file of the current digest is below 3.

The component increments `repairs` before it starts the session. One digest gets at most 3 sessions. A session has at most 5 attempts and at most 64 tool calls. The server stop aborts each session.

A session has two tools:

- `probe` runs one read-only command in a throwaway container of the last image, or of its base image. The command must match the allowlist: `cat /etc/os-release`, `uname -a`, `command -v <word>`, `<word> --version`, `ls <path>`, `dpkg -l` and `apk info`.
- `environment_write` stores an environment document. Each call is one attempt. The write is a binding revision under the service identity of the Project Service. The answer holds `outcome`, `class`, `tail`, `checks` and `attempts_left` of the proof of the new digest.

`attempt_limit`, `tool_limit` and `write_refused` are reasons of a tool answer to the session. They are no codes of an operation, so the error table holds none of them.

The environment state shows the repair with two fields. `repairs` is the number of sessions that the proof file of the digest records. `repairing` is `true` while a session of the group runs.

A session that fails logs `project.onboarding.session_failed` with the binding and the digest. The error does not stop the server.

### Environment secrets

An environment secret is one custody credential of the platform `environment_secret`. Its secret has the shape `api_key`: `{ "key": "<text>" }`. The platform takes no metadata and has no probe. A create or an update with metadata other than `null` answers `400`. Verify and check answer `400 credential.check.unsupported`.

The route group `/api/project/credential` holds ten operations under `human` access, with the same inputs as `/api/storage/credential`:

| Operation                            | Route                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `project.credential.platform_list`   | `GET /api/project/credential/platform`                                    |
| `project.credential.create`          | `POST /api/project/credential`                                            |
| `project.credential.list`            | `GET /api/project/credential`                                             |
| `project.credential.get`             | `GET /api/project/credential/:credential_name`                            |
| `project.credential.rotate`          | `POST /api/project/credential/:credential_name/revision`                  |
| `project.credential.update_metadata` | `PUT /api/project/credential/:credential_name/metadata`                   |
| `project.credential.revoke`          | `POST /api/project/credential/:credential_name/revision/:revision/revoke` |
| `project.credential.archive`         | `POST /api/project/credential/:credential_name/archive`                   |
| `project.credential.verify`          | `POST /api/project/credential/:credential_name/verify`                    |
| `project.credential.check`           | `POST /api/project/credential/check`                                      |

A create with another platform answers `400 credential.platform.unsupported`. A name of a credential of another component answers `404 credential.credential.not_found`. The answer of `project.credential.get` lists the bindings that name the credential in `environment_secrets`.

`environment secret set <project-id> <binding-id> <variable> --credential <name> --file <path>` stores the text of the file as the secret and names it in the binding. The command runs these calls in order:

1. `project.credential.get` for the credential. An answer `404` means that the credential is absent.
2. `project.credential.create` with `platform: environment_secret`, `secret: { key: <file text> }` and `metadata: null` when the credential is absent. Else `project.credential.rotate` with `expected_revision` set to the newest revision of the credential.
3. `project.binding.get` to read the name of the binding.
4. `project.bindingSet.get` and `project.bindingSet.write`. The write adds `<variable>: <name>` to `environment_secrets` of the named repository binding and keeps every other binding and key.

The command prints the answer of the binding-set write and the idempotency key. It prints no secret text. The file keeps the text exactly, with its final newline. A file that cannot be read, or that holds only whitespace, stops the command with `cli.project.environment.secret.set.file_invalid`. A binding that is not a current repository binding stops the command with `cli.project.environment.secret.set.binding_not_found`. The credential change is not part of the binding-set transaction. When a later call fails, run the command again with the same arguments.

A secret reaches only the `onCreateCommand` steps of the image build. No other lifecycle command, no check and no execution receives it. The build sets each variable of `environment_secrets` for these steps only.

A secret that an `onCreateCommand` step prints appears as `[redacted]` in the failure tail.

Put the install of a private-registry package into `onCreateCommand`. A command must not write a secret to a file of the image. Every slot of the image holds that file. Pass the secret to one command with the form below. The shell expands `$<variable>` for that command only:

```sh
npm install -g @<scope>/<package> --@<scope>:registry=https://<registry>/ --//<registry>/:_authToken="$<variable>"
```

Do not use `npm config set`. It writes the token to the `.npmrc` file of the image and leaks the secret to every slot.

The write refuses an entry of `environment_secrets` that is not valid with `400 project.bindings.repository.environment_secret_invalid` and `details: { binding, variable, credential }`. `variable` names the entry that failed. For the limit, it names the seventeenth variable.

### Binding check

`binding check` calls `project.binding.check`, a read under `human` access, under the
[binding check ruling](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md#the-binding-check).
The required `ProjectId` maps to `params.project_id`. The required file supplies the body `{ kind: "repository", config }`, where `config` is a repository configuration of `binding apply`. The command takes no mutation key and rejects `--idempotency-key`.
It checks the unsaved configuration and stores nothing.

A complete file:

```json
{
  "kind": "repository",
  "config": {
    "available": true,
    "platform": "github",
    "address": "git@github.com:owner/repository.git",
    "strategy": {
      "base_branch": "main",
      "action": {
        "name": "pull_request",
        "follows": { "type": "assessment_passed" }
      }
    },
    "ssh_credential": "github-ssh",
    "credential": "github-main"
  }
}
```

- It refuses a static violation with the code of `binding apply`: `credential_required`, `action_unsupported`, `link_trust_invalid`, `inbox_invalid` and `address_invalid` for an address that does not have the form `git@<host>:<owner>/<repository>.git`, and the custody suitability codes of `ssh_credential` and `credential`.
- It refuses an invalid `prompts` text or path with `project.bindings.repository.prompt_invalid`.
- Then it runs the checks of `binding verify` on the configuration and answers the same `{ address, ssh_credential, credential }`. A host outside the SSH host set answers the `address` entry `unhealthy` with `failure_reason: address_invalid`. A host with no pin answers `host_key_unknown`.
- The answer also holds `instruction_file: { path, commit, state, reason }`, the state of the instruction file at the base head. It is null when the configuration names no instruction file. `state` is `present`, `absent`, `invalid` or `unreachable`. `reason` is null for `present` and `absent`. For `invalid`, `reason` is `too_large`, `not_utf8`, `unreadable` or `control_character`. For `unreachable`, `commit` is null and `reason` is `base_branch_absent` when the remote does not hold the base branch, else a value of the [failure reason list](#binding-verify), for example `address_invalid` for a host outside the SSH host set or `deadline_exceeded`.
- When the configuration names no instruction file, the check reads `AGENTS.md` at the base head with the same head read and the same 20 s deadline. When that file is present, the answer holds `instruction_file_hint: "AGENTS.md exists at the base head."`. Otherwise `instruction_file_hint` is null. A failed read gives no hint and does not refuse the request. `instruction_file_hint` is always null when the configuration names an instruction file.

An absent project answers `404 project.project.not_found`.

Write-time validation does not reserve future use. Every operation validates
its pinned revision again and authorizes one use only. A pinned revision
cannot bypass a later disablement, removal, revocation, or claim loss.

## Effective agent views

Inputs:

- `<project-id>`: required `ProjectId` on each command, no default; path
  `project_id`.
- `<worker-binding-id>`: required `BindingId` on both agent commands, no
  default; path `binding_id`. Must be a worker binding of this project.
- `<agent-name>`: required `AgentName` on agent `get`, no default; path
  `agent_name`. Must be declared by the selected native worker template.

No command here has a body or mutation/replay option.
Agent views propose read-only inspection of enablement defaults, binding
entries and the effective configuration that the Worker Service supplies. These
are not the global worker/agent catalogs, which belong to the Worker CLI.
The list pages the declared agents of the selected template; `get` selects
one. Proposed item fields are:

- `agent`, `worker`, `worker_binding_id`, and `binding_set_version`.
- `defaults`: the enablement's `agent_provider`, `model_identifier` and `reasoning_effort`, or `null` when no enablement exists.
- `entry`: the binding's tuning or complete entry, or `null` when absent.
- `effective`, present only when the Worker Service resolves and validates it:
  `agent_provider`, `provider`, `credential`, `model_identifier` and `reasoning_effort`.
  An invalid result permits no fallback.
- `chain`: the resolved fallback chain, or `[]` when the result is invalid. Each
  item holds `position`, `level` (`enablement` or `binding`), `agent_provider`,
  `provider`, `credential`, `model_identifier` and `reasoning_effort`. Position 0
  is the head.
- `revisions`: proposed object with `workerBinding`, `entry` and `enablement`
  revision values supplied by the Worker snapshot. `workerBinding` and `entry` are `BindingId` values.
  `entry` is the binding revision when an entry exists, otherwise `null`.
- `valid`, boolean; and `issues`, an array of proposed `{ path, code }` objects
  describing invalid configuration without secret values. `path` is an array
  of field-name strings and `code` is a nonempty diagnostic-code string.

The operation contracts must settle exact fields, consistent-read behavior,
and the handling of an unavailable or externally hosted worker. Proposed
external-harness behavior is refusal with a diagnostic that Project owns no
effective native-agent configuration for that binding. These views neither
mint an authorization grant nor authorize inference. They make no remote
healthcheck, reserve no capacity, and do not validate a live execution claim.

The [agent provider healthcheck](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/worker-service.impl.md#agent-provider-healthcheck)
belongs to the Worker Service and the Gateway health report. This page specifies
no healthcheck command.

## Service boundaries: effects that are not commands

- Authorization, `resolveWorkerBinding`, per-operation resolution,
  one-use grants, `release(grant)`, and credential-reference validation are
  runtime mechanisms. This page creates no `resolve`, `authorize`, `grant`,
  `release`, or generic execute-with-credential command from them.
- The holder of released material derives the remote destination from the authorized entity. The human provider check belongs to the LLM component and accepts only a credential reference.
- Git operations, platform actions and inference stay in their execution protocols. A local commit, branch and merge are not authenticated capabilities.
- A machine execution must satisfy binding and live-claim checks on each use.
  An external harness also needs the matching authenticated client, live
  registration, worker binding, instance, claim, and node. CLI-supplied IDs
  alone cannot prove that chain.
- The check of a request evidence by the Mission Service is not a human
  administration command. Its identity and association are service-owned; no
  `--service-identity` option exists.
- Webhook verification belongs to the [Intake Service](./intake.md#routes-without-a-command). No
  `project delivery verify` command or caller-supplied human mapping exists.
- Client identities are generated by the existing local `auth jwt generate --binding`
  command, and registration belongs to `worker register`. Project stores no
  client-identity secret or list. Project has no client-identity CRUD commands.
- Template installation, worker/agent catalogs, pools, registrations, and
  runtime lifecycle belong to Worker. Project owns bindings and their desired
  configuration; applying a binding does not itself claim work or register a
  caller's instance.

## Footprint deletes outside the CLI inventory

The Footprint Service calls two API-only Project operations for a human cleanup. No `kanthord project` command calls them. The CLI and the dashboard go through `footprint.cleanup.create`, see [footprint.md](footprint.md).

- `project.environment.delete` is a `human_or_service` mutation at `POST /api/project/environment/delete` with the body `{ keys, requested_by? }`. `keys` holds 1 to 20 keys. A key is `<identity path>@<digest>` or the id `sha256:<hex>` of an untagged image with the owner label. For an environment key, the operation removes the image tags of the digest, its `-base`, `-proved` and `-unchecked` tags, and the proof file `S/environments/<identity path>/<digest>.json` together. For an image id, it removes the image.
- `project.environment.cache_volume.delete` is a `human_or_service` mutation at `POST /api/project/environment/cache-volume/delete` with the body `{ names, requested_by? }`. `names` holds 1 to 20 names of the form `kanthord_cache_<24 characters>`. The operation removes each named cache volume.
- Each operation answers 200 with `{ removed, absent, refused: [{ key, reason }] }`. A key that is gone counts in `absent`. A live key counts in `refused` with the reason `live`. The bound current digest of a path is live. A bound pair of a cache volume is live. An image or a volume that a container uses is live.
- The route accepts a human JWT. The direct adapter accepts a human identity or the `footprint` service identity. Every other service identity answers `403 gateway.access.service_refused`.
- The Footprint service identity sends `requested_by`, the human who confirmed the cleanup. A human caller sends no `requested_by`. A human caller with `requested_by`, or a service caller without it, answers `400 gateway.request.validation_failed` with the field `requested_by`.
- Each call writes one log record with the operation, the account of the requester and the three counts. The record holds no key.

## Error codes

Every remote command can also answer the shared codes of [other.md](other.md#error-codes).

| HTTP  | Code                                                         | Condition                                                                                                                                                                                                                                                                                                                                                                                                                        | Commands                                                                                                                                                                                                                                    |
| ----- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 403   | `gateway.scope.refused`                                      | A scoped call names a global record or an operation with no project. A scoped call is a call under the read-only identity of a guest-started run.                                                                                                                                                                                                                                                                                |
| 404   | `gateway.scope.not_found`                                    | A scoped call names a record of another project or an absent record. Both answer the same body.                                                                                                                                                                                                                                                                                                                                  |
| local | `cli.project.agent.get.invalid_binding_id`                   | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | agent get                                                                                                                                                                                                                                   |
| local | `cli.project.agent.get.invalid_project_id`                   | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | agent get                                                                                                                                                                                                                                   |
| local | `cli.project.agent.list.invalid_binding_id`                  | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | agent list                                                                                                                                                                                                                                  |
| local | `cli.project.agent.list.invalid_project_id`                  | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | agent list                                                                                                                                                                                                                                  |
| local | `cli.project.binding.apply.invalid_project_id`               | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding apply                                                                                                                                                                                                                               |
| local | `cli.project.binding.check.invalid_project_id`               | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding check                                                                                                                                                                                                                               |
| local | `cli.project.binding.verify.invalid_binding_id`              | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding verify                                                                                                                                                                                                                              |
| local | `cli.project.binding.verify.invalid_project_id`              | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding verify                                                                                                                                                                                                                              |
| local | `cli.project.binding.export.invalid_project_id`              | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding export                                                                                                                                                                                                                              |
| local | `cli.project.binding.get.invalid_binding_id`                 | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding get                                                                                                                                                                                                                                 |
| local | `cli.project.binding.get.invalid_project_id`                 | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding get                                                                                                                                                                                                                                 |
| local | `cli.project.binding.list.invalid_kind`                      | The `--kind` value is not a declared binding kind.                                                                                                                                                                                                                                                                                                                                                                               | binding list                                                                                                                                                                                                                                |
| local | `cli.project.binding.list.invalid_project_id`                | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding list                                                                                                                                                                                                                                |
| local | `cli.project.binding.list.invalid_state`                     | The `--state` value is not a declared binding state.                                                                                                                                                                                                                                                                                                                                                                             | binding list                                                                                                                                                                                                                                |
| local | `cli.project.binding.revision.list.invalid_binding_id`       | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding revision list                                                                                                                                                                                                                       |
| local | `cli.project.binding.revision.list.invalid_project_id`       | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | binding revision list                                                                                                                                                                                                                       |
| local | `cli.project.create.invalid_name`                            | The name is not 1–63 characters starting with a lowercase letter and then lowercase letters, digits or hyphens. The message states this rule.                                                                                                                                                                                                                                                                                    | create                                                                                                                                                                                                                                      |
| local | `cli.project.environment.export.environment_absent`          | The binding holds no environment to export: `environment show` answers a null `environment`. The message is the `reason` of the answer when it holds one.                                                                                                                                                                                                                                                                        | environment export                                                                                                                                                                                                                          |
| local | `cli.project.environment.export.invalid_project_id`          | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment export                                                                                                                                                                                                                          |
| local | `cli.project.environment.export.invalid_binding_id`          | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment export                                                                                                                                                                                                                          |
| local | `cli.project.environment.list.invalid_project_id`            | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment list                                                                                                                                                                                                                            |
| local | `cli.project.environment.rebuild.invalid_project_id`         | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment rebuild                                                                                                                                                                                                                         |
| local | `cli.project.environment.rebuild.invalid_binding_id`         | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment rebuild                                                                                                                                                                                                                         |
| local | `cli.project.environment.unset.invalid_project_id`           | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment unset                                                                                                                                                                                                                           |
| local | `cli.project.environment.unset.invalid_binding_id`           | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment unset                                                                                                                                                                                                                           |
| local | `cli.project.environment.secret.set.binding_not_found`       | The binding is not a current repository binding of the project.                                                                                                                                                                                                                                                                                                                                                                  | environment secret set                                                                                                                                                                                                                      |
| local | `cli.project.environment.secret.set.file_invalid`            | The `--file` file cannot be read or holds no secret text. The message never holds the file text.                                                                                                                                                                                                                                                                                                                                 | environment secret set                                                                                                                                                                                                                      |
| local | `cli.project.environment.secret.set.invalid_binding_id`      | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment secret set                                                                                                                                                                                                                      |
| local | `cli.project.environment.secret.set.invalid_project_id`      | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment secret set                                                                                                                                                                                                                      |
| local | `cli.project.environment.secret.set.invalid_variable`        | The `<variable>` argument does not match `^[A-Z_][A-Z0-9_]*$`.                                                                                                                                                                                                                                                                                                                                                                   | environment secret set                                                                                                                                                                                                                      |
| local | `cli.project.environment.set.file_invalid`                   | The `--file` text is no valid `devcontainer.json` document: no JSON object, invalid JSON, or a lifecycle command of a wrong type. The message names the defect.                                                                                                                                                                                                                                                                  | environment set                                                                                                                                                                                                                             |
| local | `cli.project.environment.set.invalid_binding_id`             | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment set                                                                                                                                                                                                                             |
| local | `cli.project.environment.set.invalid_project_id`             | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment set                                                                                                                                                                                                                             |
| local | `cli.project.environment.show.invalid_binding_id`            | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment show                                                                                                                                                                                                                            |
| local | `cli.project.environment.show.invalid_project_id`            | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment show                                                                                                                                                                                                                            |
| local | `cli.project.environment.suite_pass.plan.invalid_binding_id` | The `<binding-id>` argument is not a canonical `binding_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment suite-pass plan                                                                                                                                                                                                                 |
| local | `cli.project.environment.suite_pass.plan.invalid_project_id` | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | environment suite-pass plan                                                                                                                                                                                                                 |
| local | `cli.project.get.invalid_project_id`                         | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | get                                                                                                                                                                                                                                         |
| local | `cli.project.pause.invalid_project_id`                       | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | pause                                                                                                                                                                                                                                       |
| local | `cli.project.rename.invalid_name`                            | The name is not 1–63 characters starting with a lowercase letter and then lowercase letters, digits or hyphens. The message states this rule.                                                                                                                                                                                                                                                                                    | rename                                                                                                                                                                                                                                      |
| local | `cli.project.rename.invalid_project_id`                      | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | rename                                                                                                                                                                                                                                      |
| local | `cli.project.resume.invalid_project_id`                      | The `<project-id>` argument is not a canonical `project_<ulid>` identity.                                                                                                                                                                                                                                                                                                                                                        | resume                                                                                                                                                                                                                                      |
| 404   | `project.binding.not_found`                                  | The binding is absent or belongs to another project. For agent list and agent get, it is not a worker binding. For binding verify, environment show, environment set, environment rebuild, environment export and environment unset, it is removed or is not a repository binding.                                                                                                                                               | binding get, binding revision list, binding verify, environment show, environment set, agent list, agent get                                                                                                                                |
| 409   | `project.binding_set.version_conflict`                       | The submitted binding-set version differs from the current version.                                                                                                                                                                                                                                                                                                                                                              | binding apply, environment set                                                                                                                                                                                                              |
| 400   | `project.environment.key_refused`                            | The stored environment holds a key, a path or a variable that the build does not allow. The message is `The environment key <key> is refused: <reason>.` and `details: { key, reason }`.                                                                                                                                                                                                                                         | binding apply, environment set                                                                                                                                                                                                              |
| 400   | `project.environment.invalid`                                | The submitted document is no JSON object or holds a wrong type.                                                                                                                                                                                                                                                                                                                                                                  | environment set                                                                                                                                                                                                                             |
| 409   | `project.environment.run_active`                             | A run of the environment of the group is active.                                                                                                                                                                                                                                                                                                                                                                                 | environment rebuild                                                                                                                                                                                                                         |
| 409   | `project.environment.not_ready`                              | `project resume` finds a repository binding whose environment is not `none` or `ready`. The details hold `environments`, one entry `{ binding_name, status, class }` for each such binding. `class` is the failure class of a `failed` record, else `null`.                                                                                                                                                                      | project resume                                                                                                                                                                                                                              |
| 409   | `project.suite_pass.not_proposed`                            | The binding gets no suite pass proposal: its configuration holds no `pull_request` action with `landing: human`. An absent `landing` reads as `human`.                                                                                                                                                                                                                                                                           | environment suite-pass plan                                                                                                                                                                                                                 |
| 400   | `project.bindings.duplicate_resource`                        | Two bindings use the same resource.                                                                                                                                                                                                                                                                                                                                                                                              | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.link_trust_invalid`                        | The `link_trust` of a binding is invalid, or a repository binding of a platform other than `github` holds it; `details: { binding, field, reason, actor_id }`. `reason` is `type_invalid`, `too_many`, `duplicate`, `id_invalid` or `platform_unsupported`.                                                                                                                                                                      | binding apply, binding check                                                                                                                                                                                                                |
| 400   | `project.bindings.inbox_invalid`                             | The `inbox` of a binding is invalid, or a repository binding, a `jira` conversation binding or a `slack` conversation binding holds it; `details: { binding, field, reason }`. `field` is `inbox`, `actor_id` or `handle`. `reason` is `type_invalid`, `id_invalid`, `handle_invalid` or `platform_unsupported`.                                                                                                                 | binding apply, binding check                                                                                                                                                                                                                |
| 409   | `project.bindings.inbox_taken`                               | A binding with `inbox` of another project names the same resource; `details: { resource_identity, project_id }`. `project_id` is the other project.                                                                                                                                                                                                                                                                              | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.repository.address_invalid`                | The repository address is invalid, or its host is outside the SSH host set of the platform. Binding check and binding verify answer a host outside the set as `failure_reason: address_invalid`.                                                                                                                                                                                                                                 | binding apply, binding check, environment show                                                                                                                                                                                              |
| 400   | `project.bindings.repository.action_unsupported`             | A binding of the git-only platform `gitlab` or `bitbucket` names a `credential` or the action `pull_request`.                                                                                                                                                                                                                                                                                                                    | binding apply, binding check                                                                                                                                                                                                                |
| 400   | `project.bindings.repository.environment_secret_invalid`     | An entry of `environment_secrets` holds a name that does not match `^[A-Z_][A-Z0-9_]*$`, is the seventeenth name, or names an absent, archived or non-`environment_secret` credential; `details: { binding, variable, credential }`.                                                                                                                                                                                             | binding apply, environment secret set                                                                                                                                                                                                       |
| 400   | `project.bindings.repository.credential_required`            | The action `pull_request` names no `credential`.                                                                                                                                                                                                                                                                                                                                                                                 | binding apply, binding check                                                                                                                                                                                                                |
| 409   | `repository.host_key.unpinned`                               | The address host of a new or changed repository binding holds no pin; `details: { host }`. Binding check and binding verify answer it as `failure_reason: host_key_unknown`.                                                                                                                                                                                                                                                     | binding apply, environment show                                                                                                                                                                                                             |
| 409   | `repository.credential.ssh_key_legacy`                       | The `ssh_credential` holds no generated key; `details: { credential }`. Binding check and binding verify answer it as `failure_reason: identity_unavailable`.                                                                                                                                                                                                                                                                    | binding apply, environment show                                                                                                                                                                                                             |
| 400   | `project.bindings.repository.prompt_invalid`                 | A text of `prompts.repository` or `prompts.agents` exceeds 32768 UTF-8 bytes or holds a control character, or the `prompts.instruction_file` path is invalid; `details: { prompt, reason }`. Binding apply also refuses an instruction file that is invalid at the base head. Binding check refuses only an invalid text or path, and answers an invalid head file as `instruction_file.state: invalid`.                         | binding apply, binding check                                                                                                                                                                                                                |
| 422   | `project.bindings.repository.base_branch_absent`             | The remote does not hold the base branch of the binding, or the upstream branch (`details: { branch }`). Every binding apply of a changed repository binding checks both branches, with or without an instruction file. For `worker.handover`, the binding names an instruction file.                                                                                                                                            | binding apply, environment show, `worker.handover` (first handover of an attempt that pins its prompt commits)                                                                                                                              |
| 422   | `project.bindings.repository.ssh_unreachable`                | The repository SSH read fails. For binding apply, the read of the instruction file at the base head also fails or exceeds its deadline. For `worker.handover`, the read of the base head of a binding that names an instruction file fails or exceeds its 20 s deadline. For environment show, the read of the commit or of the files fails or exceeds its deadline. `details: { failure_reason }` names the git failure reason. | binding apply, environment show, `worker.handover` (first handover of an attempt that pins its prompt commits)                                                                                                                              |
| 400   | `project.bindings.worker.agent_unknown`                      | An entry names an agent the worker does not declare.                                                                                                                                                                                                                                                                                                                                                                             | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.environment_required`               | A worker binding lists a `container` instance, states no `environment` and the project holds two or more repository bindings; details `{ binding }`.                                                                                                                                                                                                                                                                             | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.environment_unknown`                | The `environment` of a worker binding names no repository binding of the set; details `{ binding, environment }`.                                                                                                                                                                                                                                                                                                                | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.field_forbidden`                    | A native worker binding carries `placement` or `instance_count`. A known worker without an agent carries `entries`, `resource_budget`, `placement`, `worker_instances` or `environment`; details `{ binding, field }`. Worker validates the name first (`agent.configuration.invalid` for an unknown worker).                                                                                                                    | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.instance_count_range`               | The instance count of an external-harness worker is outside the worker limits.                                                                                                                                                                                                                                                                                                                                                   | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.instances_required`                 | A native worker binding states no `worker_instances`; details `{ binding }`.                                                                                                                                                                                                                                                                                                                                                     | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.instances_invalid`                  | `worker_instances` is no list of at most 64 unique names; details `{ binding, instance }`.                                                                                                                                                                                                                                                                                                                                       | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.instance_unknown`                   | `worker_instances` names an unknown or archived instance; details `{ binding, instance }`.                                                                                                                                                                                                                                                                                                                                       | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.instance_worker_mismatch`           | `worker_instances` names an instance of another worker; details `{ binding, instance, worker }`.                                                                                                                                                                                                                                                                                                                                 | binding apply                                                                                                                                                                                                                               |
| 409   | `project.bindings.worker.instance_shared`                    | Another live worker binding lists the same `container` instance; details `{ binding, instance, listed_by: { project_id, binding } }`.                                                                                                                                                                                                                                                                                            | binding apply                                                                                                                                                                                                                               |
| 409   | `project.bindings.worker.resource_changed`                   | An edit changes the worker resource of a binding.                                                                                                                                                                                                                                                                                                                                                                                | binding apply                                                                                                                                                                                                                               |
| 400   | `project.bindings.worker.tags_invalid`                       | A worker `tags` value is no list, repeats a tag or holds a malformed tag; details `{ binding, tag }`.                                                                                                                                                                                                                                                                                                                            | binding apply                                                                                                                                                                                                                               |
| 409   | `project.bindings.worker.node_unmatched`                     | The write adds a pair of a node and a claimable state that no current worker binding covers; details `{ node_ids }`.                                                                                                                                                                                                                                                                                                             | binding apply                                                                                                                                                                                                                               |
| 409   | `credential.credential.archived`                             | The credential of the binding is archived, or the credential of the rotate is archived.                                                                                                                                                                                                                                                                                                                                          | binding verify, binding check, environment secret set                                                                                                                                                                                       |
| 404   | `credential.credential.not_found`                            | The credential has no live revision, or it is not a credential of the Repository component or of the Project component.                                                                                                                                                                                                                                                                                                          | binding verify, binding check, project.credential.* (API only)                                                                                                                                                                              |
| 400   | `credential.check.unsupported`                               | The platform of the credential has `verifiable: false`.                                                                                                                                                                                                                                                                                                                                                                          | binding verify, binding check                                                                                                                                                                                                               |
| 400   | `credential.platform.unsupported`                            | The platform of a create is not `environment_secret`.                                                                                                                                                                                                                                                                                                                                                                            | environment secret set                                                                                                                                                                                                                      |
| 400   | `credential.input.invalid`                                   | Secret or metadata validation fails, or the name is reserved.                                                                                                                                                                                                                                                                                                                                                                    | environment secret set                                                                                                                                                                                                                      |
| 409   | `credential.name.conflict`                                   | A credential already has this name.                                                                                                                                                                                                                                                                                                                                                                                              | environment secret set                                                                                                                                                                                                                      |
| 409   | `credential.revision.conflict`                               | The expected revision is stale.                                                                                                                                                                                                                                                                                                                                                                                                  | environment secret set                                                                                                                                                                                                                      |
| 409   | `credential.revision.ended`                                  | The revision is already ended, by a revoke or by a drain.                                                                                                                                                                                                                                                                                                                                                                        | project.credential.revoke (API only)                                                                                                                                                                                                        |
| 409   | `credential.revision.newest_live`                            | The revoke names the newest live revision.                                                                                                                                                                                                                                                                                                                                                                                       | project.credential.revoke (API only)                                                                                                                                                                                                        |
| 404   | `credential.revision.not_found`                              | The revision does not exist, or the credential name is unknown.                                                                                                                                                                                                                                                                                                                                                                  | project.credential.revoke (API only)                                                                                                                                                                                                        |
| 409   | `credential.credential.in_use`                               | A dependent names the credential; `details` holds `agent_providers`, `bindings` and `inbounds`.                                                                                                                                                                                                                                                                                                                                  | project.credential.archive (API only)                                                                                                                                                                                                       |
| 409   | `project.name.conflict`                                      | Another project already uses the requested name.                                                                                                                                                                                                                                                                                                                                                                                 | create, rename                                                                                                                                                                                                                              |
| 404   | `project.project.not_found`                                  | The project identity does not exist.                                                                                                                                                                                                                                                                                                                                                                                             | get, rename, pause, resume, binding list, binding get, binding apply, agent list, agent get, binding verify, binding check, environment show, environment set, environment list, environment rebuild, environment export, environment unset |

## Design provenance

These optional links explain the target's origin; none is needed to resolve a
local engine source link or understand the contracts proposed above:

- [Project Service design](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.md)
- [Project vocabulary](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.vocabulary.md)
- [Project implementation rulings](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/project-service.impl.md)
- [Architecture implementation: command surface and invocation](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/architecture.impl.md)
- [Open HANDOFF decisions](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/HANDOFF.md)
- [Gateway implementation: human access and replay](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/gateway-service.impl.md)
- [Worker implementation: templates and prompt bounds](https://github.com/kanthorlabs/kanthord/blob/main/docs/brainstorm/worker-service.impl.md)
