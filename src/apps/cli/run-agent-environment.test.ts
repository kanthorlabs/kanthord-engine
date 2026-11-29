import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AMBIENT_CREDENTIAL_NAMES,
  PROXY_NAMES,
  START_ENVIRONMENT_NAMES,
  startEnvironment,
  toolChildEnvironment,
  withoutAmbientCredentials,
} from "./run-agent-environment.ts";

const AMBIENT_NAMES = [
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_SDK_LOAD_CONFIG",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CONFIG",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_CERTIFICATE_PATH",
  "AZURE_CLIENT_CERTIFICATE_PASSWORD",
  "AZURE_FEDERATED_TOKEN_FILE",
  "AZURE_USERNAME",
  "AZURE_PASSWORD",
  "AZURE_OPENAI_API_KEY",
  "XDG_CONFIG_HOME",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_BEDROCK",
  "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
  "AWS_BEDROCK_SKIP_AUTH",
  "AZURE_OPENAI_BASE_URL",
  "AZURE_OPENAI_RESOURCE_NAME",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  "GOOGLE_CLOUD_LOCATION",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_GATEWAY_ID",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_WORKSPACE_ID",
];
const EIGHT_PROXY_NAMES = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
];
const CHILD_NAMES = [
  "GIT_CONFIG_NOSYSTEM",
  "GIT_SSH_COMMAND",
  "HOME",
  "LANG",
  "PATH",
  "TMPDIR",
];
const SHELL_SSH_COMMAND = "ssh -i /old/key";
const AGENT_HOME = "/run/agent/home";
const AGENT_TMP = "/run/agent/tmp";
const AWS_CONFIG_PATH = "/run/agent/home/.aws/config";
const AWS_CREDENTIALS_PATH = "/run/agent/home/.aws/credentials";
const EC2_METADATA_VALUE = "true";
const METADATA_DETECTION_VALUE = "none";
const PATH_VALUE = "/usr/bin:/usr/local/bin";
const LANG_VALUE = "en_US.UTF-8";

describe("removal list", () => {
  it("equals the ambient credential names plus the eight proxy names", () => {
    assert.deepEqual(
      [...AMBIENT_CREDENTIAL_NAMES, ...PROXY_NAMES].sort(),
      [...AMBIENT_NAMES, ...EIGHT_PROXY_NAMES].sort(),
    );
  });
});

describe("withoutAmbientCredentials", () => {
  it("removes ambient credential names from env", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/old-home",
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      AWS_SECRET_ACCESS_KEY: "fixture-secret",
      GOOGLE_API_KEY: "fixture-google-key",
    };
    withoutAmbientCredentials(env, "/run/home", "/run/tmp");
    assert.equal(env["AWS_ACCESS_KEY_ID"], undefined);
    assert.equal(env["AWS_SECRET_ACCESS_KEY"], undefined);
    assert.equal(env["GOOGLE_API_KEY"], undefined);
  });

  it("removes proxy names from env", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HTTP_PROXY: "http://proxy.example:3128",
      http_proxy: "http://proxy.example:3128",
      HTTPS_PROXY: "http://proxy.example:3128",
      https_proxy: "http://proxy.example:3128",
      ALL_PROXY: "socks5://proxy.example:1080",
      all_proxy: "socks5://proxy.example:1080",
      NO_PROXY: "localhost",
      no_proxy: "localhost",
    };
    withoutAmbientCredentials(env, "/run/home", "/run/tmp");
    for (const name of [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ])
      assert.equal(env[name], undefined);
  });

  it("sets HOME and TMPDIR from given paths", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/old" };
    withoutAmbientCredentials(env, "/run/agent/home", "/run/agent/tmp");
    assert.equal(env["HOME"], AGENT_HOME);
    assert.equal(env["TMPDIR"], AGENT_TMP);
  });

  it("sets AWS config path variables under home", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    withoutAmbientCredentials(env, "/run/agent/home", "/run/agent/tmp");
    assert.equal(env["AWS_CONFIG_FILE"], AWS_CONFIG_PATH);
    assert.equal(env["AWS_SHARED_CREDENTIALS_FILE"], AWS_CREDENTIALS_PATH);
  });

  it("sets AWS_EC2_METADATA_DISABLED and METADATA_SERVER_DETECTION", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    withoutAmbientCredentials(env, "/run/agent/home", "/run/agent/tmp");
    assert.equal(env["AWS_EC2_METADATA_DISABLED"], EC2_METADATA_VALUE);
    assert.equal(env["METADATA_SERVER_DETECTION"], METADATA_DETECTION_VALUE);
  });

  it("keeps unrelated environment variables", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/usr/local/bin",
      LANG: "en_US.UTF-8",
    };
    withoutAmbientCredentials(env, "/run/agent/home", "/run/agent/tmp");
    assert.equal(env["PATH"], PATH_VALUE);
    assert.equal(env["LANG"], LANG_VALUE);
  });
});

describe("toolChildEnvironment", () => {
  it("gives only the shell names, the run directories and the fixed git names", () => {
    const env = toolChildEnvironment(
      {
        PATH: PATH_VALUE,
        LANG: LANG_VALUE,
        HOME: "/old",
        TMPDIR: "/old/tmp",
        USER: "someone",
        AWS_CONFIG_FILE: AWS_CONFIG_PATH,
        GIT_SSH_COMMAND: SHELL_SSH_COMMAND,
      },
      AGENT_HOME,
      AGENT_TMP,
    );
    assert.deepEqual(Object.keys(env).sort(), CHILD_NAMES);
    assert.equal(env["PATH"], PATH_VALUE);
    assert.equal(env["LANG"], LANG_VALUE);
    assert.equal(env["HOME"], AGENT_HOME);
    assert.equal(env["TMPDIR"], AGENT_TMP);
    assert.notEqual(env["GIT_SSH_COMMAND"], SHELL_SSH_COMMAND);
  });

  it("omits a shell name that the shell does not set", () => {
    const env = toolChildEnvironment(
      { PATH: PATH_VALUE },
      AGENT_HOME,
      AGENT_TMP,
    );
    assert.ok(!Object.hasOwn(env, "LANG"));
  });
});

const KEPT_VALUE = "/kept";
const UNKNOWN_NAME = "UNLISTED_TOKEN";
const ONLY_SHARED_NAME = ["XDG_CONFIG_HOME"];

function keptEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    START_ENVIRONMENT_NAMES.map((name) => [name, `${KEPT_VALUE}/${name}`]),
  );
}

describe("L2 unit-level rule 14: startEnvironment", () => {
  it("keeps each kept name and removes each other name, an unknown name included", () => {
    const env = {
      ...keptEnvironment(),
      [UNKNOWN_NAME]: "x",
      NODE_OPTIONS: "--max-old-space-size=512",
      AWS_SECRET_ACCESS_KEY: "x",
      HTTPS_PROXY: "http://127.0.0.1:1",
    };
    assert.deepEqual(startEnvironment(env), keptEnvironment());
  });

  it("sets no name", () => {
    assert.deepEqual(startEnvironment({ [UNKNOWN_NAME]: "x" }), {});
    assert.deepEqual(startEnvironment({ PATH: "/bin" }), { PATH: "/bin" });
  });

  it("gives an equal environment on a second call", () => {
    const env = { ...keptEnvironment(), [UNKNOWN_NAME]: "x" };
    const first = startEnvironment(env);
    assert.deepEqual(startEnvironment(first), first);
    assert.deepEqual(startEnvironment(env), first);
  });

  it("does not change its input", () => {
    const env = { ...keptEnvironment(), [UNKNOWN_NAME]: "x" };
    const before = { ...env };
    const output = startEnvironment(env);
    assert.deepEqual(env, before);
    assert.notEqual(output, env);
  });

  it("shares only XDG_CONFIG_HOME with the names that withoutAmbientCredentials deletes", () => {
    const env = keptEnvironment();
    withoutAmbientCredentials(env, "/run/home", "/run/tmp");
    const deleted = START_ENVIRONMENT_NAMES.filter((name) => !(name in env));
    assert.deepEqual(deleted, ONLY_SHARED_NAME);
    assert.deepEqual(
      START_ENVIRONMENT_NAMES.filter(
        (name) =>
          AMBIENT_CREDENTIAL_NAMES.includes(name) || PROXY_NAMES.includes(name),
      ),
      ONLY_SHARED_NAME,
    );
  });
});
