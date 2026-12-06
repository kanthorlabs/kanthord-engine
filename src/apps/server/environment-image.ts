import { randomBytes } from "node:crypto";
import {
  cpSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import {
  dirname,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import { isSea } from "node:sea";
import { z } from "zod";
import { background, type Context } from "../../kernel/context.ts";
import {
  buildDocument,
  devcontainerPath,
  type Environment,
  isLocalFeature,
  lifecycleCommandSchema,
  lifecycleScripts,
  variableRefusal,
} from "../../kernel/devcontainer.ts";
import { ensureDirectory } from "../../kernel/files.ts";
import { digest } from "../../kernel/json.ts";
import type { SlotEnvironment } from "../../project/contract.ts";
import {
  BASE_SUFFIX,
  type CommandResult,
  ENVIRONMENT_DIRECTORY,
  ENVIRONMENT_IMAGE_PREFIX,
  type EnvironmentFailureClass,
  type EnvironmentRuntime,
  type EnvironmentUsage,
  type ImageBuildInput,
  ImageBuildOutcome,
  type ImageBuildResult,
  type ProofInput,
  PROVED_SUFFIX,
  UNCHECKED_SUFFIX,
} from "../../project/environment-state.ts";
import { ContainerRuntime } from "../../worker/contract.ts";
import {
  buildEnvironment,
  endGroup,
  OUTPUT_TAIL_BYTES,
  type ProofContainers,
  proveInImage,
  runCommand,
} from "./environment-proof.ts";
import {
  absentImage,
  absentVolume,
  CACHE_MOUNT,
  cacheVolumeName,
  CONTAINER_UID,
  imageIdOf,
  inspectVolumeArguments,
  linesOf,
  ownedCacheVolumeArguments,
  ownedImageArguments,
  OWNER_LABEL,
  parseCacheVolumes,
  readSystemUsage,
  removeImageArguments,
  removeNamedVolumeArguments,
  type RuntimeHost,
  SLOT_HOME,
  SUCCESS_CODE,
} from "./container-runtime.ts";

export const EnvironmentImageFailure = {
  BuildFailed: "build_failed",
  ImageInvalid: "image_invalid",
} as const;
export type EnvironmentImageFailure =
  (typeof EnvironmentImageFailure)[keyof typeof EnvironmentImageFailure];
const IMAGE_CHECK_TIMEOUT_MS = 120000;
export const IMAGE_COMMAND_TIMEOUT_MS = 60000;
const RUN_DIRECTORY_PREFIX = "run-";
const BUILD_DOCUMENT = "devcontainer.json";
const IMAGE_LIST_FORMAT = "{{.Repository}}:{{.Tag}}";
const UNTAGGED = "<none>";
const LINE_BREAK = /\r?\n/;
const NO_SUCH_IMAGE = /no such image|image not known/i;
const RUNTIME_ORDER = [ContainerRuntime.Podman, ContainerRuntime.Docker];
const CHECK_NAME_PREFIX = "kanthord-env-check-";
const CHECK_NAME_BYTES = 8;
const LAYER_DIRECTORY = "layer";
const WORKSPACE_DIRECTORY = "workspace";
const CURRENT_DIRECTORY = ".";
const CREATE_ONLY = "wx";
const PATH_OUTSIDE = "the path leaves the checkout";
const PATH_ABSENT = "the path is absent";
const FEATURE_NOT_DIRECTORY = "the feature is not a directory";
const FEATURE_SYMLINK = "the feature holds a symbolic link";
const FLAKE_FILE = "flake.nix";
const FLAKE_DIRECTORY = "flake";
const FLAKE_TARGET = "/etc/kanthord-flake/";
const GIT_DIRECTORY = ".git";
const WORKSPACE_LINK_OUTSIDE =
  "the workspace holds a symbolic link that leaves the workspace";
const CONTAINERFILE = "Containerfile";
const METADATA_LABEL = "devcontainer.metadata";
const DEVCONTAINER_CLI = "@devcontainers/cli/package.json";
const DEVCONTAINER_ENTRY = "devcontainer.js";
const KANTHORD_PATH = "/usr/local/bin/kanthord";
const TINI_PATH = "/usr/bin/tini";
const TINI_STATIC_PATH = "/usr/bin/tini-static";
const SHELL = "/bin/sh";
const SECRETS_MOUNT = "/run/secrets";
const NO_SECRETS = 0;
const NO_VOLUMES = 0;
const ENVIRONMENT_ASSIGNMENT = "=";
const NOT_FOUND = -1;
const VARIABLE_REFERENCE =
  /\$\{(containerEnv|localEnv):([^}:]+)(?::([^}]*))?\}/g;
const CONTAINER_ENV_SCOPE = "containerEnv";
const DOLLAR = /\$/g;
const ESCAPED_DOLLAR = "\\$";

const metadataEntrySchema = z.looseObject({
  containerEnv: z.record(z.string(), z.string()).optional(),
  remoteEnv: z.record(z.string(), z.string().nullable()).optional(),
  onCreateCommand: lifecycleCommandSchema.optional(),
});
const imageInspectSchema = z
  .array(
    z.looseObject({
      Config: z.looseObject({
        Env: z.array(z.string()).nullable().optional(),
        Labels: z.record(z.string(), z.string()).nullable().optional(),
      }),
    }),
  )
  .min(1);

export const CACHE_DIRECTORY_SCRIPT = `mkdir -p ${CACHE_MOUNT} && chown ${CONTAINER_UID}:${CONTAINER_UID} ${CACHE_MOUNT}`;

export const CACHE_DEFAULTS = [
  ["npm_config_cache", "npm"],
  ["npm_config_store_dir", "pnpm-store"],
  ["PIP_CACHE_DIR", "pip"],
  ["GOMODCACHE", "go-mod"],
  ["CARGO_HOME", "cargo"],
] as const;

export const PASSWD_SCRIPT = [
  `getent passwd ${CONTAINER_UID} >/dev/null || echo 'kanthord:x:${CONTAINER_UID}:${CONTAINER_UID}::${SLOT_HOME}:/bin/sh' >> /etc/passwd`,
  `getent group ${CONTAINER_UID} >/dev/null || echo 'kanthord:x:${CONTAINER_UID}:' >> /etc/group`,
  `mkdir -p ${SLOT_HOME}`,
  `chown ${CONTAINER_UID}:${CONTAINER_UID} ${SLOT_HOME}`,
].join(" && ");

export const CHECK_SCRIPT = [
  'fail() { echo "$1" >&2; exit 1; }',
  'command -v bash >/dev/null 2>&1 || fail "bash is absent"',
  'getconf GNU_LIBC_VERSION >/dev/null 2>&1 || fail "glibc is absent"',
  'command -v git >/dev/null 2>&1 || fail "git is absent"',
  "set -- $(git --version | sed -n 's/^git version \\([0-9]*\\)\\.\\([0-9]*\\).*/\\1 \\2/p')",
  '[ "${1:-0}" -gt 2 ] || { [ "${1:-0}" -eq 2 ] && [ "${2:-0}" -ge 40 ]; } || fail "git 2.40 or later is absent"',
  'command -v ssh >/dev/null 2>&1 || fail "ssh is absent"',
  "set -- $(ssh -V 2>&1 | sed -n 's/^OpenSSH_\\([0-9]*\\)\\.\\([0-9]*\\).*/\\1 \\2/p')",
  '[ "${1:-0}" -ge 9 ] || fail "OpenSSH 9.0 or later is absent"',
  `getent passwd ${CONTAINER_UID} >/dev/null || fail "uid ${CONTAINER_UID} has no passwd entry"`,
  `${TINI_PATH} --version >/dev/null 2>&1 || fail "tini does not run"`,
  `${KANTHORD_PATH} --version >/dev/null 2>&1 || fail "kanthord does not run"`,
].join("\n");

export interface EnvironmentImageOptions extends ProofContainers {
  readonly host: RuntimeHost;
  readonly owner: string;
  readonly kanthordImage: string;
  readonly version: string;
  readonly stateDirectory: string;
  exportRepository(
    bindingId: string,
    commit: string,
    directory: string,
    context: Context,
  ): Promise<void>;
  readonly devcontainerCli?: () => string;
  readonly buildTimeoutMs: number;
  readonly environmentMemoryMb: number;
}

export interface LayerInput {
  readonly base: string;
  readonly kanthordImage: string;
  readonly environment: ReadonlyMap<string, string>;
  readonly onCreate: readonly string[];
  readonly owner: string;
  readonly secrets: ReadonlyArray<{ variable: string; file: string }>;
  readonly flake: boolean;
}

class BuildFailure extends Error {
  readonly failureClass: EnvironmentImageFailure;
  readonly tail: string;

  constructor(failureClass: EnvironmentImageFailure, tail: string) {
    super(tail);
    this.failureClass = failureClass;
    this.tail = tail;
  }
}

export function environmentDigest(
  environment: SlotEnvironment,
  kanthordImageId: string,
  version: string,
): string {
  return digest({
    resource_identity: environment.resource_identity,
    source: environment.source,
    document: environment.document,
    files: environment.files.map((file) => ({
      path: file.path,
      state: file.state,
      text: file.text,
    })),
    trees: environment.trees.map((tree) => ({
      path: tree.path,
      object: tree.object,
    })),
    kanthord_image: kanthordImageId,
    version,
  });
}

export function devcontainerCliPath(): string {
  if (isSea())
    throw new BuildFailure(
      EnvironmentImageFailure.BuildFailed,
      "The environment build needs the npm install of kanthord.",
    );
  return join(
    dirname(createRequire(import.meta.url).resolve(DEVCONTAINER_CLI)),
    DEVCONTAINER_ENTRY,
  );
}

export function devcontainerBuildArguments(input: {
  cli: string;
  runtime: ContainerRuntime;
  workspace: string;
  config: string;
  image: string;
  owner: string;
}): string[] {
  return [
    input.cli,
    "build",
    "--docker-path",
    input.runtime,
    "--workspace-folder",
    input.workspace,
    "--config",
    input.config,
    "--image-name",
    input.image,
    "--label",
    `${OWNER_LABEL}=${input.owner}`,
  ];
}

function containedPath(
  checkout: string,
  relative: string,
  key: string,
): string {
  let path: string;
  try {
    path = realpathSync(join(checkout, relative));
  } catch {
    throw new BuildFailure(
      EnvironmentImageFailure.BuildFailed,
      `${key}: ${PATH_ABSENT}`,
    );
  }
  if (path !== checkout && !path.startsWith(`${checkout}${sep}`))
    throw new BuildFailure(
      EnvironmentImageFailure.BuildFailed,
      `${key}: ${PATH_OUTSIDE}`,
    );
  return path;
}

function copyFeature(
  checkout: string,
  feature: string,
  directory: string,
): void {
  const key = `features.${feature}`;
  const source = containedPath(checkout, devcontainerPath(feature), key);
  const target = resolvePath(directory, feature);
  if (!target.startsWith(`${resolvePath(directory)}${sep}`))
    throw new BuildFailure(
      EnvironmentImageFailure.BuildFailed,
      `${key}: ${PATH_OUTSIDE}`,
    );
  if (!statSync(source).isDirectory())
    throw new BuildFailure(
      EnvironmentImageFailure.BuildFailed,
      `${key}: ${FEATURE_NOT_DIRECTORY}`,
    );
  const entries = readdirSync(source, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => entry.isSymbolicLink()))
    throw new BuildFailure(
      EnvironmentImageFailure.BuildFailed,
      `${key}: ${FEATURE_SYMLINK}`,
    );
  cpSync(source, target, { recursive: true });
}

export function serverConfig(
  environment: Environment,
  directory: string,
): string {
  const checkout = realpathSync(join(directory, WORKSPACE_DIRECTORY));
  const config = join(directory, BUILD_DOCUMENT);
  const document = buildDocument(environment);
  const build = document.build;
  if (build?.dockerfile !== undefined)
    document.build = {
      ...build,
      dockerfile: containedPath(
        checkout,
        devcontainerPath(build.dockerfile),
        "build.dockerfile",
      ),
      context: containedPath(
        checkout,
        devcontainerPath(build.context ?? CURRENT_DIRECTORY),
        "build.context",
      ),
    };
  for (const feature of Object.keys(document.features ?? {}))
    if (isLocalFeature(feature)) copyFeature(checkout, feature, directory);
  writeFileSync(config, JSON.stringify(document), { flag: CREATE_ONLY });
  return config;
}

function holdsFlake(workspace: string): boolean {
  return (
    lstatSync(join(workspace, FLAKE_FILE), {
      throwIfNoEntry: false,
    })?.isFile() === true
  );
}

function outsideGit(path: string): boolean {
  return path !== GIT_DIRECTORY && !path.startsWith(`${GIT_DIRECTORY}${sep}`);
}

function leavesWorkspace(root: string, link: string): boolean {
  try {
    const target = realpathSync(link);
    return target !== root && !target.startsWith(`${root}${sep}`);
  } catch {
    return true;
  }
}

function refuseOutsideLinks(workspace: string): void {
  const root = realpathSync(workspace);
  const entries = readdirSync(workspace, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    const relative = path.slice(workspace.length + sep.length);
    if (!entry.isSymbolicLink() || !outsideGit(relative)) continue;
    if (leavesWorkspace(root, path))
      throw new BuildFailure(
        EnvironmentImageFailure.BuildFailed,
        `${relative}: ${WORKSPACE_LINK_OUTSIDE}`,
      );
  }
}

function copyWorkspace(workspace: string, layer: string): void {
  refuseOutsideLinks(workspace);
  cpSync(workspace, join(layer, FLAKE_DIRECTORY), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => outsideGit(relative(workspace, source)),
  });
}

function substituted(value: string, current: ReadonlyMap<string, string>) {
  return value.replace(
    VARIABLE_REFERENCE,
    (_match, scope: string, name: string, fallback: string | undefined) =>
      (scope === CONTAINER_ENV_SCOPE ? current.get(name) : undefined) ??
      fallback ??
      "",
  );
}

function environmentOf(entries: readonly string[] | null | undefined) {
  const environment = new Map<string, string>();
  for (const entry of entries ?? []) {
    const index = entry.indexOf(ENVIRONMENT_ASSIGNMENT);
    if (index !== NOT_FOUND)
      environment.set(entry.slice(0, index), entry.slice(index + 1));
  }
  return environment;
}

function metadataEntriesOf(label: string | undefined) {
  const parsed: unknown = label === undefined ? [] : JSON.parse(label);
  return z
    .array(metadataEntrySchema)
    .parse(Array.isArray(parsed) ? parsed : [parsed]);
}

function applyVariables(
  entry: z.infer<typeof metadataEntrySchema>,
  environment: Map<string, string>,
  changed: Map<string, string>,
): void {
  for (const variables of [entry.containerEnv, entry.remoteEnv])
    for (const [name, value] of Object.entries(variables ?? {})) {
      if (value === null) continue;
      const next = substituted(value, environment);
      environment.set(name, next);
      changed.set(name, next);
    }
}

export function imageSettings(inspected: string): {
  environment: Map<string, string>;
  onCreate: string[];
} {
  const [image] = imageInspectSchema.parse(JSON.parse(inspected));
  const environment = environmentOf(image!.Config.Env);
  const entries = metadataEntriesOf(image!.Config.Labels?.[METADATA_LABEL]);
  const changed = new Map<string, string>();
  const onCreate: string[] = [];
  for (const entry of entries) {
    applyVariables(entry, environment, changed);
    onCreate.push(...lifecycleScripts(entry.onCreateCommand));
  }
  return { environment: changed, onCreate };
}

function shellStep(script: string): string {
  return `RUN ${JSON.stringify([SHELL, "-c", script])}`;
}

function bySecretVariable(
  first: { variable: string },
  second: { variable: string },
): number {
  return first.variable < second.variable ? -1 : 1;
}

function secretStep(
  script: string,
  secrets: ReadonlyArray<{ variable: string }>,
): string {
  if (secrets.length === NO_SECRETS) return shellStep(script);
  const mounts = secrets
    .map(({ variable }) => `--mount=type=secret,id=${variable}`)
    .join(" ");
  const exports = secrets.map(
    ({ variable }) =>
      `export ${variable}="$(cat ${SECRETS_MOUNT}/${variable})"`,
  );
  return `RUN ${mounts} ${JSON.stringify([SHELL, "-c", [...exports, script].join("; ")])}`;
}

export function layerContainerfile(input: LayerInput): string {
  const secrets = [...input.secrets].sort(bySecretVariable);
  const defaults = CACHE_DEFAULTS.filter(
    ([name]) => !input.environment.has(name),
  ).map(([name, directory]) => `ENV ${name}=${CACHE_MOUNT}/${directory}`);
  const variables = Array.from(
    input.environment,
    ([name, value]) =>
      `ENV ${name}=${JSON.stringify(value).replace(DOLLAR, ESCAPED_DOLLAR)}`,
  );
  return [
    `FROM ${input.kanthordImage} AS kanthord`,
    `FROM ${input.base}`,
    "USER root",
    ...defaults,
    ...variables,
    "WORKDIR /",
    ...(input.flake ? [`COPY ${FLAKE_DIRECTORY}/ ${FLAKE_TARGET}`] : []),
    ...input.onCreate.map((script) => secretStep(script, secrets)),
    `COPY --from=kanthord ${KANTHORD_PATH} ${KANTHORD_PATH}`,
    `COPY --from=kanthord ${TINI_STATIC_PATH} ${TINI_PATH}`,
    shellStep(PASSWD_SCRIPT),
    shellStep(CACHE_DIRECTORY_SCRIPT),
    `LABEL ${OWNER_LABEL}=${JSON.stringify(input.owner)}`,
    `USER ${CONTAINER_UID}`,
    `WORKDIR ${SLOT_HOME}`,
    "",
  ].join("\n");
}

function cacheListingFailure(stderr: string): Error {
  return new Error(
    `The cache volume listing failed: ${stderr.slice(-OUTPUT_TAIL_BYTES)}`,
  );
}

function imageFailure(
  failure: EnvironmentFailureClass,
  tag: string,
  detail: string,
): Error {
  return new Error(
    `The environment image ${tag} failed: ${failure}. ${detail}`,
  );
}

export class EnvironmentImages implements Omit<
  EnvironmentRuntime,
  "proveOnHost"
> {
  private readonly options: EnvironmentImageOptions;
  private readonly running = new Set<number>();
  private resolved: ContainerRuntime | null = null;

  constructor(options: EnvironmentImageOptions) {
    this.options = options;
    this.removeRuns();
  }

  get runtimeName(): ContainerRuntime {
    return this.runtime();
  }

  stop(): void {
    for (const leader of this.running) endGroup(leader);
  }

  removeStaleRuns(): Promise<void> {
    this.removeRuns();
    return Promise.resolve();
  }

  private runtime(): ContainerRuntime {
    this.resolved ??=
      RUNTIME_ORDER.find((candidate) =>
        this.options.host.resolves(candidate),
      ) ?? null;
    if (this.resolved === null)
      throw new Error("No container runtime is available.");
    return this.resolved;
  }

  private environmentRoot(): string {
    return join(this.options.stateDirectory, ENVIRONMENT_DIRECTORY);
  }

  private removeRuns(): void {
    const root = this.environmentRoot();
    ensureDirectory(root);
    for (const entry of readdirSync(root))
      if (entry.startsWith(RUN_DIRECTORY_PREFIX))
        rmSync(join(root, entry), { recursive: true, force: true });
  }

  private answer(args: readonly string[], signal?: AbortSignal) {
    return this.options.host.run(
      this.runtime(),
      args,
      IMAGE_COMMAND_TIMEOUT_MS,
      signal,
    );
  }

  async imageId(
    reference: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    signal.throwIfAborted();
    const inspected = await this.answer([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      reference,
    ]);
    const id = inspected.stdout.trim();
    return inspected.code === SUCCESS_CODE && id ? id : null;
  }

  async pullImage(reference: string, signal: AbortSignal): Promise<void> {
    const pulled = await runCommand(
      this.runtime(),
      ["pull", reference],
      buildEnvironment(this.options.host.environment),
      this.options.buildTimeoutMs,
      this.running,
      signal,
    );
    if (pulled.code !== SUCCESS_CODE)
      throw imageFailure(
        EnvironmentImageFailure.BuildFailed,
        reference,
        pulled.tail,
      );
  }

  async imageExists(tag: string): Promise<boolean> {
    const inspected = await this.answer([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      tag,
    ]);
    if (inspected.code === SUCCESS_CODE) return true;
    if (NO_SUCH_IMAGE.test(inspected.stderr)) return false;
    throw new Error(
      `The inspection of the image ${tag} failed: ${inspected.stderr.slice(-OUTPUT_TAIL_BYTES)}`,
    );
  }

  async cacheVolumes(): Promise<
    Array<{ project_id: string; resource_identity: string }>
  > {
    if (
      !RUNTIME_ORDER.some((candidate) => this.options.host.resolves(candidate))
    )
      return [];
    const listed = await this.answer(
      ownedCacheVolumeArguments(this.options.owner),
    );
    if (listed.code !== SUCCESS_CODE) throw cacheListingFailure(listed.stderr);
    const names = linesOf(listed.stdout);
    if (names.length === NO_VOLUMES) return [];
    const inspected = await this.answer(inspectVolumeArguments(names));
    if (inspected.code !== SUCCESS_CODE)
      throw cacheListingFailure(inspected.stderr);
    return parseCacheVolumes(inspected.stdout).map(
      ({ project_id, resource_identity }) => ({
        project_id,
        resource_identity,
      }),
    );
  }

  async footprintUsage(signal: AbortSignal): Promise<EnvironmentUsage> {
    signal.throwIfAborted();
    const runtime = this.runtime();
    const usage = await readSystemUsage(
      runtime,
      (args) => this.answer(args, signal),
      (stderr) =>
        new Error(
          `The runtime usage read failed: ${stderr.slice(-OUTPUT_TAIL_BYTES)}`,
        ),
    );
    const owned = await this.answer(
      ownedImageArguments(this.options.owner),
      signal,
    );
    if (owned.code !== SUCCESS_CODE)
      throw new Error(
        `The owned image listing failed: ${owned.stderr.slice(-OUTPUT_TAIL_BYTES)}`,
      );
    const listed = await this.answer(
      ownedCacheVolumeArguments(this.options.owner),
      signal,
    );
    if (listed.code !== SUCCESS_CODE) throw cacheListingFailure(listed.stderr);
    const names = linesOf(listed.stdout);
    let cacheVolumes: EnvironmentUsage["cache_volumes"] = [];
    if (names.length !== NO_VOLUMES) {
      const inspected = await this.answer(
        inspectVolumeArguments(names),
        signal,
      );
      if (inspected.code !== SUCCESS_CODE)
        throw cacheListingFailure(inspected.stderr);
      cacheVolumes = parseCacheVolumes(inspected.stdout);
    }
    return {
      usage,
      owned_image_ids: linesOf(owned.stdout).map(imageIdOf),
      cache_volumes: cacheVolumes,
    };
  }

  async removeImage(reference: string): Promise<boolean> {
    const removed = await this.answer(removeImageArguments(reference));
    if (removed.code === SUCCESS_CODE) return true;
    if (absentImage(removed)) return false;
    throw new Error(
      `The removal of the image ${reference} failed: ${removed.stderr.slice(-OUTPUT_TAIL_BYTES)}`,
    );
  }

  async removeCacheVolume(
    projectId: string,
    resourceIdentity: string,
  ): Promise<void> {
    const name = cacheVolumeName(
      this.options.owner,
      projectId,
      resourceIdentity,
    );
    const removed = await this.answer(removeNamedVolumeArguments(name));
    if (!absentVolume(removed))
      throw new Error(
        `The removal of the cache volume ${name} failed: ${removed.stderr.slice(-OUTPUT_TAIL_BYTES)}`,
      );
  }

  async tagProved(tag: string): Promise<void> {
    const proved = `${tag}${PROVED_SUFFIX}`;
    const tagged = await this.answer(["tag", tag, proved]);
    if (tagged.code !== SUCCESS_CODE)
      throw imageFailure(
        EnvironmentImageFailure.BuildFailed,
        proved,
        tagged.stderr.slice(-OUTPUT_TAIL_BYTES),
      );
  }

  async removeTags(tags: readonly string[]): Promise<void> {
    for (const tag of tags) await this.answer(["image", "rm", tag]);
  }

  async collect(identityPath: string, keepDigest: string): Promise<void> {
    const name = `${ENVIRONMENT_IMAGE_PREFIX}/${identityPath}`;
    const listed = await this.answer([
      "image",
      "ls",
      "--filter",
      `label=${OWNER_LABEL}=${this.options.owner}`,
      "--filter",
      `reference=${name}`,
      "--format",
      IMAGE_LIST_FORMAT,
    ]);
    if (listed.code !== SUCCESS_CODE)
      throw imageFailure(
        EnvironmentImageFailure.BuildFailed,
        name,
        listed.stderr.slice(-OUTPUT_TAIL_BYTES),
      );
    const kept = [
      keepDigest,
      `${keepDigest}${BASE_SUFFIX}`,
      `${keepDigest}${PROVED_SUFFIX}`,
    ];
    const prefix = `${name}:`;
    const stale = listed.stdout
      .split(LINE_BREAK)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.startsWith(prefix) &&
          !line.endsWith(`:${UNTAGGED}`) &&
          !kept.includes(line.slice(prefix.length)),
      );
    await this.removeTags(stale);
  }

  async build(
    input: ImageBuildInput,
    signal: AbortSignal,
  ): Promise<ImageBuildResult> {
    const directory = join(
      this.environmentRoot(),
      `${RUN_DIRECTORY_PREFIX}${input.run_id}`,
    );
    try {
      const base = `${input.tag}${BASE_SUFFIX}`;
      const staging = `${input.tag}${UNCHECKED_SUFFIX}`;
      await this.buildBase(input, directory, base, signal);
      await this.buildLayer(
        directory,
        base,
        staging,
        [...input.secrets].sort(bySecretVariable),
        signal,
      );
      await this.check(staging, signal);
      await this.promote(input.tag, staging);
      return { outcome: ImageBuildOutcome.Built };
    } catch (error) {
      if (!(error instanceof BuildFailure)) throw error;
      return {
        outcome: ImageBuildOutcome.Failed,
        class: error.failureClass,
        tail: error.tail,
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  prove(
    input: ProofInput & { tag: string },
    signal: AbortSignal,
  ): Promise<CommandResult[]> {
    return proveInImage(
      {
        host: this.options.host,
        runtime: this.runtime(),
        owner: this.options.owner,
        stateDirectory: this.options.stateDirectory,
        exportRepository: this.options.exportRepository,
        running: this.running,
        environmentMemoryMb: this.options.environmentMemoryMb,
        runtimeFacts: () => this.options.runtimeFacts(),
        shared: (run) => this.options.shared(run),
        prepareCacheVolume: (runtime, name, image, signal) =>
          this.options.prepareCacheVolume(runtime, name, image, signal),
      },
      input,
      signal,
    );
  }

  private async buildBase(
    input: ImageBuildInput,
    directory: string,
    base: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const workspace = join(directory, WORKSPACE_DIRECTORY);
    ensureDirectory(workspace);
    await this.options.exportRepository(
      input.binding_id,
      input.commit,
      workspace,
      background,
    );
    const config = serverConfig(input.document, directory);
    const cli = (this.options.devcontainerCli ?? devcontainerCliPath)();
    const built = await runCommand(
      process.execPath,
      devcontainerBuildArguments({
        cli,
        runtime: this.runtime(),
        workspace: directory,
        config,
        image: base,
        owner: this.options.owner,
      }),
      buildEnvironment(this.options.host.environment),
      this.options.buildTimeoutMs,
      this.running,
      signal,
    );
    if (built.code !== SUCCESS_CODE)
      throw new BuildFailure(EnvironmentImageFailure.BuildFailed, built.tail);
  }

  private async buildLayer(
    directory: string,
    base: string,
    staging: string,
    secrets: ReadonlyArray<{ variable: string; file: string }>,
    signal: AbortSignal,
  ): Promise<void> {
    const inspected = await this.answer(["image", "inspect", base]);
    if (inspected.code !== SUCCESS_CODE)
      throw new BuildFailure(
        EnvironmentImageFailure.BuildFailed,
        inspected.stderr.slice(-OUTPUT_TAIL_BYTES),
      );
    const settings = imageSettings(inspected.stdout);
    for (const [name, value] of settings.environment) {
      const reason = variableRefusal(name, value);
      if (reason !== null)
        throw new BuildFailure(
          EnvironmentImageFailure.BuildFailed,
          `containerEnv.${name}: ${reason}`,
        );
    }
    const layer = join(directory, LAYER_DIRECTORY);
    ensureDirectory(layer);
    const workspace = join(directory, WORKSPACE_DIRECTORY);
    const flake = holdsFlake(workspace);
    if (flake) copyWorkspace(workspace, layer);
    writeFileSync(
      join(layer, CONTAINERFILE),
      layerContainerfile({
        base,
        kanthordImage: this.options.kanthordImage,
        environment: settings.environment,
        onCreate: settings.onCreate,
        owner: this.options.owner,
        secrets,
        flake,
      }),
    );
    const built = await runCommand(
      this.runtime(),
      [
        "build",
        "--file",
        join(layer, CONTAINERFILE),
        "--tag",
        staging,
        ...secrets.flatMap(({ variable, file }) => [
          "--secret",
          `id=${variable},src=${file}`,
        ]),
        "--label",
        `${OWNER_LABEL}=${this.options.owner}`,
        "--memory",
        `${this.options.environmentMemoryMb}m`,
        layer,
      ],
      buildEnvironment(this.options.host.environment),
      this.options.buildTimeoutMs,
      this.running,
      signal,
    );
    if (built.code !== SUCCESS_CODE)
      throw new BuildFailure(EnvironmentImageFailure.BuildFailed, built.tail);
  }

  private async check(staging: string, signal: AbortSignal): Promise<void> {
    const name = `${CHECK_NAME_PREFIX}${randomBytes(CHECK_NAME_BYTES).toString("hex")}`;
    const checked = await runCommand(
      this.runtime(),
      [
        "run",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--label",
        `${OWNER_LABEL}=${this.options.owner}`,
        "--memory",
        `${this.options.environmentMemoryMb}m`,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--network=none",
        "--user",
        String(CONTAINER_UID),
        "--entrypoint",
        SHELL,
        staging,
        "-c",
        CHECK_SCRIPT,
      ],
      buildEnvironment(this.options.host.environment),
      IMAGE_CHECK_TIMEOUT_MS,
      this.running,
      signal,
    ).catch(async (error: unknown) => {
      await this.answer(["rm", "--force", name]);
      await this.removeTags([staging]);
      throw error;
    });
    if (checked.code === SUCCESS_CODE) return;
    await this.answer(["rm", "--force", name]);
    await this.removeTags([staging]);
    throw new BuildFailure(EnvironmentImageFailure.ImageInvalid, checked.tail);
  }

  private async promote(tag: string, staging: string): Promise<void> {
    const tagged = await this.answer(["tag", staging, tag]);
    if (tagged.code !== SUCCESS_CODE)
      throw new BuildFailure(
        EnvironmentImageFailure.BuildFailed,
        tagged.stderr.slice(-OUTPUT_TAIL_BYTES),
      );
    await this.removeTags([staging]);
  }
}
