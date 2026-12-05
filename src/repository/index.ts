import assert from "node:assert/strict";
import {
  type GrantFacts,
  type GrantKind,
  type GrantOf,
  type Material,
  sshKeySecretSchema,
} from "../custody/contract.ts";
import { background, type Context } from "../kernel/context.ts";
import { OperationError } from "../kernel/errors.ts";
import type {
  HealthRegistry,
  ResourceFailureReason,
} from "../kernel/health.ts";
import { HttpStatus } from "../kernel/http.ts";
import { type Healthcheck, HealthStatus } from "../kernel/service.ts";
import type { Transaction } from "../kernel/store.ts";
import { checkRepositoryTools, probeRepositoryTools } from "./check.ts";
import { gitFailureReason } from "./git-failure.ts";
import {
  changedGateFiles,
  clone,
  cloneSnapshot,
  fetchAndCheckout,
  fetchBase,
  gitLsRemote,
  type GitOrigin,
  gitOriginOf,
  landedOn,
  listFilesAtCommit,
  probePush,
  pushNodeBranch,
  pushSnapshotFresh,
  readFilesAtCommit,
  readObjectIds,
  refreshSnapshot,
  resolveBranchCommit,
  squashPushFresh,
} from "./connector.ts";
export {
  pushRefusalOf,
  PushRefusalKind,
  workflowScopeMessage,
} from "./git-failure.ts";
import { RepositoryErrorCode } from "./contract.ts";
import { GitHubPlatform } from "./github.ts";
import { knownHostsLine } from "./host-key.ts";
import { isPlatformSshHost, sshPortOf } from "./platform.ts";
import type { SshAccess, SshKeyAccess } from "./ssh-agent.ts";
import { refuseSignPayload, relayedSignature } from "./ssh-sign.ts";
import { sshPublicKeyBlob, sshPublicKeyOf } from "./ssh-key.ts";
import { ProjectErrorCode, RepositoryPlatform } from "../project/contract.ts";
export {
  RepositoryCredentials,
  type CredentialDependencies,
} from "./credential.ts";
export { REPOSITORY_PLATFORMS } from "./credential-platform.ts";
export {
  RepositoryHostKeys,
  type HostKeyDependencies,
  type HostKeySources,
} from "./host-key.ts";
export { repositoryMigrations } from "./migrations.ts";
export { checkServerRepositoryTools } from "./check.ts";
export type {
  SshAccess,
  SshKeyAccess,
  SshRelayAccess,
  SshSigner,
} from "./ssh-agent.ts";
export {
  decodeGitHubEvent,
  decodeGitHubLinkUpdate,
  describeGitHubEvent,
  githubConversationCheckpointSchema,
  type DecodedExternalLink,
  type DecodedLinkUpdate,
  type DescribedGitHubEvent,
  type GitHubConversationCheckpoint,
} from "./github.ts";
export {
  BaseMovedError,
  foldBranchPush,
  GIT_BASE_MOVED,
  GitStage,
  GATE_DECLARATION_INVALID,
  GitWriteError,
  type BranchCommitInput,
  type GateFilesInput,
  type Landing,
  type PushInput,
} from "./connector.ts";

export interface GitWriter {
  squashPushFresh: typeof squashPushFresh;
  pushSnapshotFresh: typeof pushSnapshotFresh;
  landedOn: typeof landedOn;
  changedGateFiles: typeof changedGateFiles;
  sshAccessOf(
    tx: Transaction,
    granted: SshGrantFacts,
    material: Material,
  ): SshKeyAccess;
}

export const platformImplementations = {
  [RepositoryPlatform.GitHub]: GitHubPlatform,
} as const;

export const repositoryFiles = {
  resolveBranchCommit,
  readFilesAtCommit,
  listFilesAtCommit,
  readObjectIds,
  cloneSnapshot,
  probePush,
};

export type KnownHostsOf = (tx: Transaction, address: string) => string;
export type PortOf = (address: string) => number;

export interface Dependencies {
  health?: HealthRegistry;
  checkTools?: () => void;
  knownHostsOf?: KnownHostsOf;
  portOf?: PortOf;
}

const ADDRESS_HOST_PATTERN =
  /^git@([A-Za-z0-9][A-Za-z0-9.-]*):[^/\s:]+\/[^/\s:]+\.git$/;
const LINE_END = "\n";

function addressInvalid(): OperationError {
  return new OperationError(
    HttpStatus.BadRequest,
    ProjectErrorCode.RepositoryAddressInvalid,
    "Repository address must have the form git@<host>:<owner>/<repository>.git with an SSH host of its platform.",
  );
}

function addressHost(address: string): string {
  const host = ADDRESS_HOST_PATTERN.exec(address)?.[1];
  if (host === undefined) throw addressInvalid();
  return host;
}

export function pinnedKnownHosts(tx: Transaction, address: string): string {
  return `${knownHostsLine(tx, addressHost(address))}${LINE_END}`;
}

export type SshGrantFacts = GrantFacts<GrantOf<typeof GrantKind.SshIdentity>>;

function legacyKey(credential: string): OperationError {
  return new OperationError(
    HttpStatus.Conflict,
    RepositoryErrorCode.SshKeyLegacy,
    "The SSH credential holds no generated key. Use Rotate SSH key.",
    { credential },
  );
}

export class RepositoryComponent implements GitWriter {
  clone = clone;
  cloneSnapshot = cloneSnapshot;
  refreshSnapshot = refreshSnapshot;
  fetchAndCheckout = fetchAndCheckout;
  fetchBase = fetchBase;
  pushNodeBranch = pushNodeBranch;
  squashPushFresh = squashPushFresh;
  pushSnapshotFresh = pushSnapshotFresh;
  landedOn = landedOn;
  changedGateFiles = changedGateFiles;
  private readonly knownHostsOf: KnownHostsOf;
  private readonly portOf: PortOf;

  constructor(dependencies: Dependencies = {}) {
    (dependencies.checkTools ?? checkRepositoryTools)();
    this.knownHostsOf = dependencies.knownHostsOf ?? pinnedKnownHosts;
    this.portOf = dependencies.portOf ?? RepositoryComponent.sshPortOfAddress;
    dependencies.health?.register("repository", (context) =>
      this.healthcheck(context),
    );
  }

  sshAccessOf(
    tx: Transaction,
    granted: SshGrantFacts,
    material: Material,
  ): SshKeyAccess {
    try {
      const { credential } = granted;
      assert(credential !== null);
      const known_hosts = this.knownHostsOf(tx, granted.facts.address);
      const port = this.portOf(granted.facts.address);
      const secret = sshKeySecretSchema.safeParse(material.value());
      if (!secret.success) throw legacyKey(credential);
      const { private_key } = secret.data;
      let public_key: string;
      try {
        public_key = sshPublicKeyOf(private_key);
      } catch {
        throw legacyKey(credential);
      }
      return { private_key, public_key, known_hosts, port };
    } finally {
      material.drop();
    }
  }

  sshSignatureOf(
    tx: Transaction,
    granted: SshGrantFacts,
    public_key: string | null,
    data: Buffer,
    release: () => Material,
  ): Buffer {
    const { credential } = granted;
    assert(credential !== null);
    if (public_key === null) throw legacyKey(credential);
    try {
      sshPublicKeyBlob(public_key);
    } catch {
      throw legacyKey(credential);
    }
    refuseSignPayload(
      { public_key, known_hosts: this.knownHostsOf(tx, granted.facts.address) },
      data,
    );
    return relayedSignature(this.sshAccessOf(tx, granted, release()), data);
  }

  static handedSshAccess(
    private_key: string,
    known_hosts: string,
    port: number,
  ): SshKeyAccess {
    return {
      private_key,
      public_key: sshPublicKeyOf(private_key),
      known_hosts,
      port,
    };
  }

  static sshPortOfAddress(address: string): number {
    return sshPortOf(addressHost(address));
  }

  static gitFailureReasonOf(error: unknown): ResourceFailureReason {
    return gitFailureReason(error);
  }

  static gitOriginOf(error: unknown): GitOrigin {
    return gitOriginOf(error);
  }

  sshHostKeysOf(tx: Transaction, platform: string, address: string): string {
    if (!isPlatformSshHost(platform, addressHost(address)))
      throw addressInvalid();
    return this.knownHostsOf(tx, address);
  }

  async healthcheck(context: Context = background): Promise<Healthcheck> {
    const available = await probeRepositoryTools(context);
    return {
      toolchain: available ? HealthStatus.Healthy : HealthStatus.Unavailable,
    };
  }

  gitLsRemote(
    sshUrl: string,
    context: Context,
    deadlineMs: number,
    ssh: SshAccess,
  ): Promise<void> {
    return gitLsRemote(sshUrl, context, deadlineMs, ssh);
  }
}
