# JWT acceptance checks

[Internal documentation home](README.md)

From the engine repository root, run:

```sh
pnpm run test:e2e:jwt
```

The runner requires Python 3 with POSIX PTY support. It builds the engine, starts a disposable loopback server, generates default and custom-username JWTs using the compiled CLI, and exercises API and CLI verification. Missing, tampered, expired, wrong-key, and malformed tokens must fail.

It also verifies an environment-supplied token without login, checks the published verification and worker-registration contracts, proves that redirected server startup prints no token, stops the server, and removes disposable state.

Sanitized proof is written under the workspace's `.dev/e2e/<YYMMdd>-jwt-verification/`, with a suffix for repeat runs. The proof includes decoded claims, status codes, exit codes, process provenance, and cleanup checks. The proof excludes raw JWTs, client secrets and master keys. The runner reads
the machine `token:` and `client_secret:` lines from a PTY. It checks that the
client secret has the canonical 32-byte base64 form. The sentinel sweep checks
every evidence file for both values.

Source: [acceptance runner](../scripts/e2e-jwt.py). Validation commands are in [AGENTS.md](../AGENTS.md).

## The suite pass record

CI skips each test file that passed before on the same inputs. The record steps are in [suite-pass.mjs](../scripts/suite-pass.mjs).

```sh
node scripts/suite-pass.mjs run --job <name> [--write] [--full] --concurrency <n> <test file>...
```

- The key of a test file is the SHA-256 of the Node.js version, the pnpm version, the blob ids of the global inputs and of `gate_files`, and the blob ids of the import closure of the test file.
- The global inputs are `GLOBAL_INPUTS` of [affected-tests.mjs](../scripts/affected-tests.mjs) and `static/pi-tools.json`. `gate_files` comes from `.kanthord/affected-tests.json`. The blob ids come from `git ls-tree -r HEAD`.
- The import closure comes from the graph of the affected test selector.
- The record store is `node_modules/.cache/suite-pass/records.json`. It maps each key to the file, its test time and the write time. A write keeps the 20000 newest records.
- A test file passes when the run ran it, records no failed test, records no skipped or todo test and records a test time. A skip depends on the environment, and the key holds no environment.
- The script runs each argument file with no matching record and each argument file of `always_run`. It exits 0 when every run file passes, 1 when a run file fails and 2 on an error.
- `always_run` in `.kanthord/suite-pass.json` lists each test file that bundles code, reaches the untracked build output `dist/`, or reads a path that it builds at run time. A tracked file in the import closure, for example `bin/kanthord.mjs`, is part of the key, so its test file needs no entry.
- With `--write`, the script writes one record for each passed file. It refuses the run with exit 2 when `git status --porcelain --untracked-files=all` prints a line before or after the tests.
- Without `--write`, a dirty or untracked work tree reads no record. The script runs every argument file and writes no record.
- `--full` runs every argument file and still writes records.

CI runs the `check` job and the `e2e` job through the script with `--write`. `actions/cache/restore` restores the newest record store of the job after `pnpm install --frozen-lockfile`. `actions/cache/save` saves the store after the tests, also when the tests fail. Each job keeps its own store. Each job uploads the store as the artifact `suite-pass-records-<job>-<attempt>`, also when the tests fail. `<attempt>` is the run attempt number. GitHub keeps the artifact for 7 days.

The job summary prints these lines:

- `Floor: <n> test files, <s> s`: the floor files among the argument files, and the test time of the floor files that ran.
- `Ran: <n> test files` and `Skipped: <n> test files`.
- `Saved share: <p>%`: the record time of the files that did not run, divided by the sum of that time and the test time of the files that ran.

The schedule trigger runs the workflow on `main` at 03:00 UTC each night with `--full`. That run catches a test that the import graph misses.

The record has two accepted limits:

- The test files that load the composed server reach every production file. They run for every production change.
- A push to `main` runs each test file again that has no record in the cache of `main`. The cache of a pull request never reaches `main`.

## The container live test

`pnpm run test:container` runs `src/apps/server/container-live.test.ts` against the live container runtime of the host. `KANTHORD_TEST_CONTAINER_IMAGE` names the test image with no tag. The test appends the package version as the tag.

The test image is the KanthorD image plus the package `bubblewrap`, so that the start probe of the tool sandbox finds `/usr/bin/bwrap`. Build it with Podman in two steps:

1. In the superrepo root, run `CONTAINER_ENGINE=podman IMAGE=localhost/kanthord-dev scripts/release/image.sh`. It builds `localhost/kanthord-dev:<version>`.
2. In the engine root, run `podman build --build-arg BASE_IMAGE=localhost/kanthord-dev:<version> --tag localhost/kanthord-dev-bwrap:<version> --file scripts/container-live.Containerfile scripts`.

Then run `KANTHORD_TEST_CONTAINER_IMAGE=localhost/kanthord-dev-bwrap pnpm run test:container`.

The probe case starts a container with the run arguments of a slot and runs the start probe of the tool sandbox in it. On rootless Podman, the probe must pass. On Docker and on rootful Podman, the probe must fail. The test log shows the result in the line `tool sandbox probe on <runtime>, rootless <true|false>: <result>`.

## Test commands

Every `node --test` command of the engine passes `--test-force-exit`: `test:files`, `test:container` and the run of [health.mjs](../scripts/health.mjs). A test file whose test leaves a live handle, for example a child process, ends at the end of its tests. A test file whose stop never settles still fails at the test timeout.

Each of these commands also passes `--import=./scripts/test-stdout.mjs`. In a test file process, [test-stdout.mjs](../scripts/test-stdout.mjs) makes stdout blocking. Without it, the forced exit can drop the test events that wait in the stdout pipe, and the run reports fewer tests with exit `0` ([nodejs/node#64833](https://github.com/nodejs/node/issues/64833)). In the main thread of a test file process, the module also replaces `process.reallyExit`, the last step of `process.exit`, with `replaceWithExit` of [exit.ts](../src/kernel/exit.ts). The forced exit then runs every `exit` listener and replaces the process with `/bin/sh -c "exit <code>"`. Without it, the forced exit can hang in the Node platform shutdown when a V8 background thread waits for a main-thread GC ([nodejs/node#54918](https://github.com/nodejs/node/issues/54918)). The `node --test` process itself does not load the module, so its own forced exit keeps this risk. The `--import` path is relative to the working directory. A worker thread with a file entry also loads the module, so a test that changes the working directory must not start a worker thread with a file entry.

`--test-force-exit` has three limits:

- An uncaught error or an unhandled rejection after the last test of a file does not fail the file.
- A child process that a test leaks stays alive after the file ends.
- A leaked child process that inherits the stdout of the test file keeps the run alive until the child ends. The runner waits for the end of the stdout pipe of the file.
