import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Diagnostic } from "../../kernel/errors.ts";
import { temporary } from "../../kernel/test-support.ts";
import { addedPlaces, credentialPlaces } from "./run-agent-places.ts";

const OPTION_INVALID = "cli.run.agent.option_invalid";

function shellEnvironment(root: string): NodeJS.ProcessEnv {
  return {
    XDG_CONFIG_HOME: join(root, "xc"),
    XDG_DATA_HOME: join(root, "xd"),
    XDG_STATE_HOME: join(root, "xs"),
  };
}

function basePlaces(config: string, data: string, state: string): string[] {
  return [
    join(config, "kanthord"),
    join(data, "kanthord"),
    join(state, "kanthord", "workers"),
    join(state, "kanthord", "projects"),
    join(state, "kanthord", "environments"),
    join(state, "kanthord", "kanthord.log"),
  ];
}

test("the credential places hold both bases and the --auth file, with KANTHORD_CONFIG unset", (t) => {
  const root = realpathSync(temporary(t));
  const home = join(root, "home");
  const authPath = join(root, "auth.json");
  const places = credentialPlaces({
    env: shellEnvironment(root),
    userHome: home,
    authPath,
  });
  assert.deepEqual(places, [
    ...basePlaces(join(root, "xc"), join(root, "xd"), join(root, "xs")),
    ...basePlaces(
      join(home, ".config"),
      join(home, ".local", "share"),
      join(home, ".local", "state"),
    ),
    authPath,
  ]);
});

test("the credential places hold the KANTHORD_CONFIG file when the variable holds a path", (t) => {
  const root = realpathSync(temporary(t));
  const configFile = join(root, "other", "kanthord.yaml");
  const authPath = join(root, "auth.json");
  const places = credentialPlaces({
    env: { ...shellEnvironment(root), KANTHORD_CONFIG: configFile },
    userHome: null,
    authPath,
  });
  assert.deepEqual(places, [
    ...basePlaces(join(root, "xc"), join(root, "xd"), join(root, "xs")),
    configFile,
    authPath,
  ]);
});

test("the credential place of --auth is its real path through a symbolic link of its directory", (t) => {
  const root = realpathSync(temporary(t));
  const real = join(root, "real");
  mkdirSync(real);
  writeFileSync(join(real, "auth.json"), "{}", { mode: 0o600 });
  symlinkSync(real, join(root, "link"));
  const places = credentialPlaces({
    env: shellEnvironment(root),
    userHome: null,
    authPath: join(root, "link", "auth.json"),
  });
  assert.equal(places.at(-1), join(real, "auth.json"));
  assert.ok(!places.includes(join(root, "link", "auth.json")));
});

test("each --deny value is a real path, resolved against the current directory", (t) => {
  const root = realpathSync(temporary(t));
  const held = join(root, "held");
  mkdirSync(held);
  writeFileSync(join(root, "file.txt"), "x");
  symlinkSync(held, join(root, "alias"));
  assert.deepEqual(
    addedPlaces(["held", join(root, "alias"), "file.txt"], root),
    [held, held, join(root, "file.txt")],
  );
});

test("an absent --deny path is refused with option_invalid", (t) => {
  const root = realpathSync(temporary(t));
  assert.throws(
    () => addedPlaces([join(root, "absent")], root),
    (error: unknown) =>
      error instanceof Diagnostic && error.code === OPTION_INVALID,
  );
});
