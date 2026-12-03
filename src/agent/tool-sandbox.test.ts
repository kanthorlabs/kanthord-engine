import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { temporary } from "../kernel/test-support.ts";
import { processBashOperations } from "./bash-process.ts";
import { StartPrecondition as SP } from "./catalog.ts";
import { checkPreconditions } from "./start-preconditions.ts";
import {
  bwrapArguments,
  sandboxedShell,
  type SandboxPlaces,
  SandboxPlatform,
  sandboxProgram,
  type SandboxProgram,
  seatbeltProfile,
} from "./tool-sandbox.ts";

const ABSENT_REASON = "tool_sandbox: the OS sandbox is absent";
const PROBE_REASON = "tool_sandbox: the sandbox probe failed";
const OVERLAP_REASON = "tool_sandbox: an open place overlaps a denied place";
const QUOTED_NAME = 'q"uo\\te';
const QUOTED_SBPL = 'q\\"uo\\\\te';
const PI_SHELL = { shell: "/bin/bash", args: ["-c"] };
const SCRIPT_MODE = 0o755;
const FILE_MODE = 0o600;
const ONE_MOUNT = 1;
const NO_MOUNT = 0;
const SYSTEM_PROMPT = "prompt";
const NO_SECRETS = async (): Promise<string[]> => [];

interface GoldenFixture {
  root: string;
  places: SandboxPlaces;
}

function goldenFixture(t: TestContext): GoldenFixture {
  const root = realpathSync(temporary(t));
  for (const name of ["held/work/w", "cred", QUOTED_NAME, "pi/bin", "tmp"])
    mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, "auth.json"), "{}", { mode: FILE_MODE });
  return {
    root,
    places: {
      credentialPlaces: [
        join(root, "cred"),
        join(root, "auth.json"),
        join(root, "absent", "cred"),
        join(root, QUOTED_NAME),
        join(root, "pi"),
      ],
      addedPlaces: [join(root, "held")],
      openPlaces: [join(root, "held", "work", "w"), join(root, "tmp")],
      piDirectory: join(root, "pi"),
    },
  };
}

function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  for (let current = dirname(path); ; current = dirname(current)) {
    ancestors.unshift(current);
    if (dirname(current) === current) return ancestors;
  }
}

test("L3-U14: the macOS profile is byte-equal to the golden text", (t) => {
  const { root: r, places } = goldenFixture(t);
  const writeDenies = [...ancestorsOf(r), r, `${r}/absent`]
    .map((path) => `(deny file-write* (literal "${path}"))`)
    .join("");
  const golden =
    "(version 1)(allow default)" +
    `(deny file-read* file-write* (subpath "${r}/held"))` +
    `(allow file-read* file-write* (subpath "${r}/held/work/w"))` +
    `(allow file-read-metadata (literal "${r}/held"))` +
    `(allow file-read-metadata (literal "${r}/held/work"))` +
    `(deny file-read* file-write* (subpath "${r}/cred"))` +
    `(deny file-read* file-write* (literal "${r}/auth.json"))` +
    `(deny file-read* file-write* (subpath "${r}/absent/cred"))` +
    `(deny file-read* file-write* (subpath "${r}/${QUOTED_SBPL}"))` +
    `(deny file-read* file-write* (subpath "${r}/pi"))` +
    `(allow file-read* process-exec (subpath "${r}/pi/bin"))` +
    writeDenies +
    "(deny mach-priv-task-port (target others))" +
    "(allow mach-priv-task-port (target same-sandbox))";
  assert.equal(seatbeltProfile(places), golden);
});

test("L3-U14: the Linux argument list is equal to the golden list", (t) => {
  const { root: r, places } = goldenFixture(t);
  const binds = [...ancestorsOf(r).slice(1), r].flatMap((path) => [
    "--bind",
    path,
    path,
  ]);
  const quoted = `${r}/${QUOTED_NAME}`;
  assert.deepEqual(bwrapArguments(places), [
    "--dev-bind",
    "/",
    "/",
    "--unshare-pid",
    "--proc",
    "/proc",
    "--die-with-parent",
    ...binds,
    "--tmpfs",
    `${r}/held`,
    "--bind",
    `${r}/held/work/w`,
    `${r}/held/work/w`,
    "--tmpfs",
    `${r}/cred`,
    "--ro-bind",
    "/dev/null",
    `${r}/auth.json`,
    "--tmpfs",
    quoted,
    "--tmpfs",
    `${r}/pi`,
    "--ro-bind",
    `${r}/pi/bin`,
    `${r}/pi/bin`,
    "--remount-ro",
    `${r}/held`,
    "--remount-ro",
    `${r}/cred`,
    "--remount-ro",
    quoted,
    "--remount-ro",
    `${r}/pi`,
    "--",
  ]);
});

function optionCount(args: readonly string[], option: string, path: string) {
  return args.filter((arg, index) => arg === option && args[index + 1] === path)
    .length;
}

test("L3-U14: a denied place inside another denied place gets no mount of its own", (t) => {
  const r = realpathSync(temporary(t));
  for (const name of ["data/kanthord/evaluation/agent", "held", "pi/bin"])
    mkdirSync(join(r, name), { recursive: true });
  writeFileSync(join(r, "held", "auth.json"), "{}", { mode: FILE_MODE });
  const outerCredential = `${r}/data/kanthord`;
  const innerAdded = `${outerCredential}/evaluation/agent`;
  const outerAdded = `${r}/held`;
  const innerCredential = `${outerAdded}/auth.json`;
  const args = bwrapArguments({
    credentialPlaces: [outerCredential, innerCredential],
    addedPlaces: [innerAdded, outerAdded],
    openPlaces: [],
    piDirectory: join(r, "pi"),
  });
  for (const outer of [outerCredential, outerAdded]) {
    assert.equal(optionCount(args, "--tmpfs", outer), ONE_MOUNT);
    assert.equal(optionCount(args, "--remount-ro", outer), ONE_MOUNT);
  }
  for (const inner of [innerAdded, innerCredential]) {
    assert.equal(optionCount(args, "--tmpfs", inner), NO_MOUNT);
    assert.equal(optionCount(args, "--remount-ro", inner), NO_MOUNT);
    assert.ok(!args.includes(inner));
  }
});

test("L3-U14: each place is a real path, an absent place included", (t) => {
  const { root: r } = goldenFixture(t);
  const link = join(r, "link");
  mkdirSync(join(r, "target"));
  mkdirSync(join(r, "pi-target", "bin"), { recursive: true });
  writeFileSync(join(r, "target", "file"), "x");
  symlinkSync(join(r, "target"), link);
  symlinkSync(join(r, "pi-target"), join(r, "pi-link"));
  const places: SandboxPlaces = {
    credentialPlaces: [join(link, "file"), join(link, "absent")],
    addedPlaces: [],
    openPlaces: [],
    piDirectory: join(r, "pi-link"),
  };
  const profile = seatbeltProfile(places);
  assert.ok(profile.includes(`(literal "${r}/target/file")`));
  assert.ok(profile.includes(`(subpath "${r}/target/absent")`));
  assert.ok(profile.includes(`(subpath "${r}/pi-target/bin")`));
  assert.ok(!profile.includes(link));
  const args = bwrapArguments(places);
  assert.ok(args.includes(`${r}/target/file`));
  assert.ok(!args.includes(`${r}/target/absent`));
  assert.ok(!args.some((arg) => arg.startsWith(link)));
});

test("L3-U14: the ShellConfig puts the program first and the pi shell last", (t) => {
  const { places } = goldenFixture(t);
  const darwin: SandboxProgram = {
    platform: SandboxPlatform.Darwin,
    path: "/usr/bin/sandbox-exec",
  };
  const linux: SandboxProgram = {
    platform: SandboxPlatform.Linux,
    path: "/usr/bin/bwrap",
  };
  assert.deepEqual(sandboxedShell(darwin, places, PI_SHELL), {
    shell: "/usr/bin/sandbox-exec",
    args: ["-p", seatbeltProfile(places), "/bin/bash", "-c"],
  });
  assert.deepEqual(sandboxedShell(linux, places, PI_SHELL), {
    shell: "/usr/bin/bwrap",
    args: ["--args", "3", "/bin/bash", "-c"],
    descriptorArgs: bwrapArguments(places),
  });
});

interface ProbeFixture {
  root: string;
  W: string;
  T: string;
  P: string;
}

function probeFixture(t: TestContext): ProbeFixture {
  const root = realpathSync(temporary(t));
  const fixture = {
    root,
    W: join(root, "w"),
    T: join(root, "t"),
    P: join(root, "pi"),
  };
  for (const path of [fixture.W, fixture.T, join(fixture.P, "bin")])
    mkdirSync(path, { recursive: true });
  return fixture;
}

function listing(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).sort();
}

function fakeProgram(root: string, script: string): SandboxProgram {
  const path = join(root, "fake-sandbox");
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: SCRIPT_MODE });
  return { platform: SandboxPlatform.Darwin, path };
}

function sandboxCheck(
  fixture: ProbeFixture,
  program: SandboxProgram | null,
  credentialPlaces: readonly string[] = [fixture.P],
) {
  return checkPreconditions({
    preconditions: [SP.WorkspaceDirectory, SP.ToolSandbox],
    cwd: fixture.W,
    roots: [fixture.W],
    inputEnv: { TMPDIR: fixture.T },
    places: {
      credentialPlaces,
      addedPlaces: [],
      openPlaces: [fixture.W, fixture.T],
    },
    sandbox: { bash: true, program, piDirectory: fixture.P },
    systemPrompt: SYSTEM_PROMPT,
    secrets: NO_SECRETS,
  });
}

test("L3-U15 step 1: an unsupported platform and an absent program give no sandbox program", (t) => {
  const root = realpathSync(temporary(t));
  assert.equal(sandboxProgram("win32"), null);
  assert.equal(sandboxProgram("freebsd"), null);
  const absent = join(root, "absent");
  assert.equal(
    sandboxProgram("darwin", { darwin: absent, linux: absent }),
    null,
  );
  assert.equal(
    sandboxProgram("linux", { darwin: absent, linux: absent }),
    null,
  );
  const program = fakeProgram(root, "exit 0");
  assert.deepEqual(
    sandboxProgram("linux", { darwin: absent, linux: program.path }),
    { platform: SandboxPlatform.Linux, path: program.path },
  );
});

test("L3-U15 step 1: a profile with bash and no sandbox program refuses with the absent reason", async (t) => {
  const fixture = probeFixture(t);
  const result = await sandboxCheck(fixture, null);
  assert.ok(result !== null);
  assert.equal(result.precondition, SP.ToolSandbox);
  assert.equal(result.reason, ABSENT_REASON);
});

test("L3-U15 step 2: an overlap refuses before the probe runs", async (t) => {
  const fixture = probeFixture(t);
  const marker = join(fixture.root, "ran");
  const program = fakeProgram(fixture.root, `touch "${marker}"`);
  const result = await sandboxCheck(fixture, program, [fixture.root]);
  assert.ok(result !== null);
  assert.equal(result.reason, OVERLAP_REASON);
  assert.equal(existsSync(marker), false);
});

test("L3-U15 step 3: a probe output that holds D refuses, and leaves no probe file", async (t) => {
  const fixture = probeFixture(t);
  const program = fakeProgram(fixture.root, 'shift 2; exec "$@"');
  const before = listing(fixture.root);
  const result = await sandboxCheck(fixture, program);
  assert.ok(result !== null);
  assert.equal(result.reason, PROBE_REASON);
  assert.deepEqual(listing(fixture.root), before);
});

test("L3-U15 step 3: a probe output that lacks O refuses, and leaves no probe file", async (t) => {
  const fixture = probeFixture(t);
  const program = fakeProgram(fixture.root, "exit 0");
  const before = listing(fixture.root);
  const result = await sandboxCheck(fixture, program);
  assert.ok(result !== null);
  assert.equal(result.reason, PROBE_REASON);
  assert.deepEqual(listing(fixture.root), before);
});

test("L3-U15 step 3: a child environment with no TMPDIR refuses with the probe reason", async (t) => {
  const fixture = probeFixture(t);
  const program = fakeProgram(fixture.root, 'shift 2; exec "$@"');
  const result = await checkPreconditions({
    preconditions: [SP.ToolSandbox],
    cwd: fixture.W,
    roots: [fixture.W],
    inputEnv: {},
    places: { credentialPlaces: [fixture.P], addedPlaces: [], openPlaces: [] },
    sandbox: { bash: true, program, piDirectory: fixture.P },
    systemPrompt: SYSTEM_PROMPT,
    secrets: NO_SECRETS,
  });
  assert.ok(result !== null);
  assert.equal(result.reason, PROBE_REASON);
});

test("L3-U15 step 3: the probe passes under the OS sandbox of the host, and creates no file or directory", async (t) => {
  const program = sandboxProgram(process.platform);
  assert.ok(program, "the host has no OS sandbox");
  const fixture = probeFixture(t);
  const before = listing(fixture.root);
  const result = await sandboxCheck(fixture, program);
  assert.equal(result, null);
  assert.deepEqual(listing(fixture.root), before);
});

function sandboxedOutput(
  places: SandboxPlaces,
  program: SandboxProgram,
  command: string,
): Promise<string> {
  const shell = sandboxedShell(program, places, PI_SHELL);
  return new Promise<string>((resolve) => {
    let text = "";
    processBashOperations(shell, () => {}, { killGroupAtEnd: true })
      .exec(command, tmpdir(), {
        onData: (data: Buffer) => {
          text += data.toString("utf8");
        },
      })
      .then(
        () => resolve(text),
        () => resolve(text),
      );
  });
}

function assertNoDeniedPlace(output: string, places: SandboxPlaces): void {
  assert.match(output, /done/);
  for (const place of [...places.addedPlaces, ...places.credentialPlaces])
    assert.equal(output.includes(place), false, place);
}

test(
  "L3-U14: a sandboxed child reads no denied place in the command line of PID 1",
  { skip: process.platform !== SandboxPlatform.Linux },
  async (t) => {
    const program = sandboxProgram(process.platform);
    assert.ok(program, "the host has no OS sandbox");
    const { places } = goldenFixture(t);
    const output = await sandboxedOutput(
      places,
      program,
      "tr '\\0' ' ' < /proc/1/cmdline; echo; echo done",
    );
    assert.match(output, /bwrap --args 3 /);
    assertNoDeniedPlace(output, places);
  },
);

test(
  "L3-U14: a sandboxed child reads no denied place on descriptor 3",
  { skip: process.platform !== SandboxPlatform.Linux },
  async (t) => {
    const program = sandboxProgram(process.platform);
    assert.ok(program, "the host has no OS sandbox");
    const { places } = goldenFixture(t);
    const output = await sandboxedOutput(
      places,
      program,
      "cat <&3 2>&1; echo done",
    );
    assertNoDeniedPlace(output, places);
  },
);
