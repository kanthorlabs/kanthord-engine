import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { generateSshKey } from "../../repository/ssh-key.ts";
import {
  createBareRepository,
  TEST_SSHD_HOST,
  type TestSshd,
} from "../../repository/sshd-test-support.ts";

const PLATFORM_HOST = "gitlab.com";
const REPOSITORY_PATH = "owner/repo.git";
const ADDRESS = `git@${PLATFORM_HOST}:${REPOSITORY_PATH}`;
const SSH_KEY = "repo-ssh";
const PRIVATE_MODE = 0o700;
const EXECUTABLE_MODE = 0o755;
const PRIVATE_KEY_MODE = 0o600;
const RELAY_FREE_KEY = "relay-free-key";
const RELAY_FREE_DIRECTORY = "relay-free";

export type CliRead = (args: string[]) => Promise<string>;

export function writeExecutable(
  path: string,
  script: string,
  text: string,
): void {
  writeFileSync(script, text);
  writeFileSync(
    path,
    `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    {
      mode: EXECUTABLE_MODE,
    },
  );
}

interface FakeSsh {
  sshd: TestSshd;
  bare: string;
  identity: string | null;
}

function writeFakeSsh(directory: string, fake: FakeSsh): void {
  const { sshd, bare, identity } = fake;
  const systemSsh = execFileSync("which", ["ssh"]).toString().trim();
  assert.ok(existsSync(systemSsh));
  writeExecutable(
    join(directory, "bin", "ssh"),
    join(directory, "ssh.mjs"),
    `import { spawn } from "node:child_process";
const input = process.argv.slice(2);
const output = [];
const identity = ${JSON.stringify(identity)};
for (let index = 0; index < input.length; index++) {
  const value = input[index];
  if (value === "-o" && input[index + 1].startsWith("Port=")) {
    output.push("-o", "Port=${sshd.port}");
    index++;
  } else if (identity !== null && value === "-o" && /^Identity(Agent|File)=/.test(input[index + 1])) {
    output.push("-o", input[index + 1].startsWith("IdentityAgent=") ? "IdentityAgent=none" : "IdentityFile=" + identity);
    index++;
  } else if (value === ${JSON.stringify(`git@${PLATFORM_HOST}`)}) {
    output.push("-o", "HostKeyAlias=${PLATFORM_HOST}", ${JSON.stringify(`${sshd.user}@${TEST_SSHD_HOST}`)});
  } else {
    output.push(value.replace(${JSON.stringify(`'${REPOSITORY_PATH}'`)}, ${JSON.stringify(`'${bare}'`)}));
  }
}
const child = spawn(${JSON.stringify(systemSsh)}, output, { stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 1));
`,
  );
}

function writeFakeKeyscan(directory: string, sshd: TestSshd): void {
  const [, type, key] = sshd.known_hosts.trim().split(" ");
  writeExecutable(
    join(directory, "bin", "ssh-keyscan"),
    join(directory, "ssh-keyscan.mjs"),
    `process.stdout.write(${JSON.stringify(`# ${PLATFORM_HOST}:22 SSH-2.0-OpenSSH\n${PLATFORM_HOST} ${type} ${key}\n`)});
`,
  );
}

export async function repositoryFixture(
  t: TestContext,
  sshd: TestSshd,
  directory: string,
): Promise<string> {
  mkdirSync(join(directory, "bin"), { recursive: true, mode: PRIVATE_MODE });
  const bare = await createBareRepository(t);
  writeFakeSsh(directory, { sshd, bare, identity: null });
  writeFakeKeyscan(directory, sshd);
  return bare;
}

export interface RelayFreeRepository {
  bare: string;
  bin: string;
}

export async function relayFreeRepositoryFixture(
  t: TestContext,
  sshd: TestSshd,
  directory: string,
): Promise<RelayFreeRepository> {
  const bare = await repositoryFixture(t, sshd, directory);
  const relayFree = join(directory, RELAY_FREE_DIRECTORY);
  mkdirSync(join(relayFree, "bin"), { recursive: true, mode: PRIVATE_MODE });
  const key = generateSshKey(RELAY_FREE_KEY);
  const identity = join(relayFree, RELAY_FREE_KEY);
  writeFileSync(identity, key.private_key, { mode: PRIVATE_KEY_MODE });
  await sshd.authorize(key.public_key);
  writeFakeSsh(relayFree, { sshd, bare, identity });
  return { bare, bin: join(relayFree, "bin") };
}

export async function trustRepository(
  sshd: TestSshd,
  read: CliRead,
): Promise<void> {
  const created = JSON.parse(
    await read(["repository", "credential", "ssh-key-create", SSH_KEY]),
  ) as { revisions: { metadata: { public_key: string } }[] };
  await sshd.authorize(created.revisions[0]!.metadata.public_key);
  const scanned = JSON.parse(
    await read(["repository", "host-key", "scan", PLATFORM_HOST]),
  ) as { fingerprint: string };
  await read([
    "repository",
    "host-key",
    "pin",
    PLATFORM_HOST,
    "--fingerprint",
    scanned.fingerprint,
  ]);
}

export function repositoryBinding() {
  return {
    kind: "repository",
    config: {
      available: true,
      platform: "gitlab",
      address: ADDRESS,
      ssh_credential: SSH_KEY,
      strategy: {
        base_branch: "main",
        action: { name: "push", follows: { type: "assessment_passed" } },
      },
    },
  };
}
