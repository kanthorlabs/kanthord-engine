import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import boundaries from "eslint-plugin-boundaries";

const element = (types, extra = {}) => ({ element: { types, ...extra } });
const file = (categories) => ({ file: { categories } });
const allow = (...types) => types.map((type) => ({ to: element(type) }));
const serviceEntry = (fileInternalPath) =>
  element("service", { fileInternalPath });
const applicationEntry = (type) =>
  element(type, { fileInternalPath: "index.ts" });

const workerFiles = ["src/worker/unit/**/*.ts", "src/apps/worker/**/*.ts"];
const workerTestFiles = [
  "src/worker/unit/**/*.test.ts",
  "src/apps/worker/**/*.test.ts",
  "src/worker/unit/**/*.linux-test.ts",
  "src/apps/worker/**/*.linux-test.ts",
  "src/worker/unit/**/test-support.ts",
  "src/apps/worker/**/test-support.ts",
  "src/apps/worker/**/*-test-support.ts",
];
const workerWrapperEntry = "src/apps/worker/index.ts";
const workerThreadEntry = "src/apps/worker/thread.ts";
const workerThreadStart = "src/apps/worker/thread-start.ts";
const workerSlotEntry = "src/apps/worker/slot.ts";
const workerPaths = (threads) => [
  { name: "node:sqlite", message: "A worker unit reaches no database." },
  ...(threads
    ? ["node:worker_threads", "worker_threads"].map((name) => ({
        name,
        allowTypeImports: true,
        message:
          "Only src/apps/worker/thread.ts, thread-start.ts and slot.ts use worker threads.",
      }))
    : []),
  ...["node:process", "process"].map((name) => ({
    name,
    message: "A worker unit reads no process state and signals no process.",
  })),
  ...["node:module", "module"].map((name) => ({
    name,
    message: "A worker unit loads no module by name.",
  })),
];
const workerPatterns = (production) => [
  {
    group: ["**/kernel/store.ts"],
    allowTypeImports: true,
    message: "A worker unit reaches no store.",
  },
  {
    group: ["**/repository/index.ts"],
    allowImportNames: ["RepositoryComponent"],
    message: "A worker unit uses only RepositoryComponent of the repository.",
  },
  ...(production
    ? [
        {
          group: ["**/test-support.ts", "**/*-test-support.ts"],
          message: "Only test files may import a test support file.",
        },
      ]
    : []),
];
const workerImportRule = ({ threads, production }) => [
  "error",
  { paths: workerPaths(threads), patterns: workerPatterns(production) },
];

const repositoryPathPrefixes = ["static/", "docs/", "src/", "scripts/", "bin/"];
const cwdReadFunctions = new Set([
  "readFileSync",
  "readFile",
  "existsSync",
  "resolve",
  "join",
]);
const cwdReadMessage =
  "Read a repository file through new URL(<relative path>, import.meta.url).";

const calleeName = (callee) => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed) {
    return callee.property.name;
  }
  return undefined;
};

const constStringValue = (scope, name) => {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (!variable) continue;
    const definition = variable.defs[0];
    if (
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.init?.type !== "Literal" ||
      typeof definition.node.init.value !== "string"
    ) {
      return undefined;
    }
    return definition.node.init.value;
  }
  return undefined;
};

const pathText = (context, argument) => {
  if (argument.type === "Literal") {
    return typeof argument.value === "string" ? argument.value : undefined;
  }
  if (argument.type === "TemplateLiteral") {
    return argument.quasis[0].value.cooked;
  }
  if (argument.type === "Identifier") {
    return constStringValue(
      context.sourceCode.getScope(argument),
      argument.name,
    );
  }
  return undefined;
};

const noCwdDataRead = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    CallExpression: (node) => {
      if (!cwdReadFunctions.has(calleeName(node.callee))) return;
      const [argument] = node.arguments;
      if (!argument) return;
      const text = pathText(context, argument);
      if (!text) return;
      if (!repositoryPathPrefixes.some((prefix) => text.startsWith(prefix))) {
        return;
      }
      context.report({ node: argument, message: cwdReadMessage });
    },
  }),
};

const repositoryRoot = fileURLToPath(new URL(".", import.meta.url));
const allowedComments = JSON.parse(
  readFileSync(new URL(".kanthord/comments.json", import.meta.url), "utf8"),
);
const commentKey = (path, text) => JSON.stringify([path, text]);
const allowedCommentKeys = new Set(
  allowedComments.map(({ path, text }) => commentKey(path, text)),
);
const noCommentsMessage =
  "Write no comment. Only a human adds a comment to .kanthord/comments.json.";

const noComments = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    Program: () => {
      const path = relative(repositoryRoot, context.filename);
      for (const comment of context.sourceCode.getAllComments()) {
        if (comment.type === "Shebang") continue;
        const text = context.sourceCode.getText(comment);
        if (allowedCommentKeys.has(commentKey(path, text))) continue;
        context.report({ loc: comment.loc, message: noCommentsMessage });
      }
    },
  }),
};

const inlineParamTypeMessage =
  "Give the options object a named interface or type.";
const inlineParamTypeSelectors = [
  ":function > :matches(Identifier, ObjectPattern) > TSTypeAnnotation > TSTypeLiteral",
  ":function > AssignmentPattern > :matches(Identifier, ObjectPattern) > TSTypeAnnotation > TSTypeLiteral",
  "TSMethodSignature > :matches(Identifier, ObjectPattern) > TSTypeAnnotation > TSTypeLiteral",
];

const noInlineParamType = {
  meta: { type: "problem", schema: [] },
  create: (context) =>
    Object.fromEntries(
      inlineParamTypeSelectors.map((selector) => [
        selector,
        (node) => context.report({ node, message: inlineParamTypeMessage }),
      ]),
    ),
};

const inlineObjectTypeMessage =
  "Give the object type a named interface, and give a kind a const object.";
const inlineObjectTypeSelectors = [
  "TSUnionType > TSTypeLiteral",
  "TSPropertySignature > TSTypeAnnotation > TSTypeLiteral",
  "TSPropertySignature > TSTypeAnnotation > TSLiteralType[literal.value=type(string)]",
  "TSPropertySignature > TSTypeAnnotation > TSUnionType > TSLiteralType[literal.value=type(string)]",
];

const noInlineObjectType = {
  meta: { type: "problem", schema: [] },
  create: (context) =>
    Object.fromEntries(
      inlineObjectTypeSelectors.map((selector) => [
        selector,
        (node) => context.report({ node, message: inlineObjectTypeMessage }),
      ]),
    ),
};

const noInlineObjectTypeFiles = [
  "src/agent/known-secrets.ts",
  "src/agent/agent-session.ts",
  "src/agent/redaction.ts",
  "src/agent/hooks/marker-restore.ts",
  "src/agent/hooks/input-redaction.ts",
  "src/agent/hooks/assistant-redaction.ts",
  "src/agent/secret-scan.ts",
  "src/agent/hooks/secret-guard.ts",
  "src/worker/contract.ts",
  "src/agent/catalog.ts",
  "src/agent/declarations.ts",
  "src/agent/prompt-assets.ts",
  "src/agent/prompt-chain.ts",
  "src/agent/prompt-render.ts",
  "src/workbench/service.ts",
  "src/agent/run-budget.ts",
  "src/agent/run-outcome.ts",
  "src/agent/agent-contract.ts",
  "src/project/environment-agent.ts",
  "src/agent/start-preconditions.ts",
  "src/agent/tool-table.ts",
  "src/agent/pinned-layers.ts",
  "src/agent/path-resolution.ts",
  "src/agent/hooks/denied-places.ts",
  "src/agent/hooks/checkout-confinement.ts",
  "src/agent/tool-sandbox.ts",
  "src/apps/cli/run-agent-places.ts",
  "src/apps/cli/run-agent-paths.ts",
  "src/apps/cli/run-agent-start.ts",
  "src/apps/cli/run-agent-budget.ts",
  "src/apps/cli/run-agent-environment.ts",
  "src/apps/cli/run-agent-digest.ts",
  "src/apps/cli/run-agent-session.ts",
  "src/apps/cli/run-agent-output.ts",
  "src/apps/cli/run-agent-pi.ts",
  "src/apps/cli/run-agent-auth.ts",
  "src/apps/cli/run-agent-model.ts",
  "src/apps/cli/run-agent-input.ts",
  "src/apps/cli/run-agent-options.ts",
  "src/apps/cli/run-agent.ts",
  "src/apps/cli/run-agent-exit.ts",
  "src/apps/cli/run-agent-signal.ts",
  "src/worker/unit/chain-runner.ts",
  "src/worker/unit/chain.ts",
  "src/worker/unit/native-method.ts",
  "src/apps/server/thread-driver.ts",
  "src/apps/server/container-runtime.ts",
  "src/worker/service.ts",
  "src/apps/worker/execution.ts",
  "src/worker/unit/foundry.ts",
  "src/worker/unit/chain-evaluation.ts",
  "src/worker/unit/chain-examine.ts",
  "src/worker/unit/foundry-evaluation.ts",
  "src/worker/unit/foundry-examine.ts",
  "src/worker/unit/foundry-implement.ts",
  "src/worker/unit/environment-setup.ts",
  "src/worker/unit/local-git.ts",
  "src/worker/unit/step-setup-entries.ts",
  "src/worker/unit/step-setup-entries-host.ts",
  "src/worker/unit/worker-ports.ts",
  "src/kernel/process-group.ts",
  "src/kernel/kill-grace.ts",
  "src/kernel/git-environment.ts",
  "src/worker/unit/affected.ts",
  "src/worker/unit/evaluation-input.ts",
  "src/worker/unit/step-affected-declaration.ts",
  "src/worker/unit/step-support.ts",
  "src/worker/unit/step-workspace-node.ts",
  "src/worker/unit/step-workspace-review.ts",
  "src/worker/unit/tree-pool.ts",
  "src/worker/unit/workspace.ts",
  "src/repository/connector.ts",
  "src/repository/contract.ts",
  "src/agent/contract.ts",
  "src/agent/prompt-files.ts",
  "src/agent/service.ts",
  "src/worker/execution-setup.ts",
  "src/apps/server/index.ts",
  "src/agent/config.ts",
  "src/agent/environment.ts",
  "src/worker/unit/session-directory.ts",
  "src/worker/unit/agent-port.ts",
  "src/worker/unit/index.ts",
  "src/apps/worker/unit.ts",
  "src/apps/worker/thread.ts",
  "src/apps/worker/thread-data.ts",
  "src/apps/worker/frames.ts",
  "src/apps/worker/slot.ts",
  "src/apps/cli/index.ts",
  "src/apps/server/slot-driver.ts",
  "src/apps/server/worker-pool.ts",
  "src/apps/server/container-driver.ts",
  "src/apps/server/environment-image.ts",
  "src/worker/unit/agent-open.ts",
  "src/worker/unit/agent-telemetry.ts",
  "src/worker/unit/base-refresh.ts",
  "src/worker/unit/budget.ts",
  "src/worker/unit/judgement.ts",
  "src/worker/unit/native-agent-session.ts",
  "src/worker/unit/native-agent.ts",
  "src/worker/unit/release-gate.ts",
  "src/worker/unit/session-entries.ts",
  "src/worker/unit/step-agent-open.ts",
  "src/worker/unit/step-base-refresh.ts",
  "src/worker/unit/step-branch-push.ts",
  "src/worker/unit/step-checkpoint-gate.ts",
  "src/worker/unit/step-env-setup-host.ts",
  "src/worker/unit/step-examine-turn.ts",
  "src/worker/unit/step-judgement.ts",
  "src/worker/unit/step-unit-turn.ts",
  "src/worker/unit/step-verify-own.ts",
  "src/worker/unit/steps-implement.ts",
  "src/worker/unit/turn-gate.ts",
  "src/worker/unit/capabilities/execution-evidence.ts",
  "src/worker/unit/capabilities/link-updates.ts",
  "src/tracking/service.ts",
  "src/apps/worker/pull-loop.ts",
  "src/apps/worker/one-claim.ts",
  "src/apps/worker/index.ts",
  "src/apps/cli/run-worker.ts",
  "src/project/onboarding.ts",
  "scripts/evaluation/shared/evaluation.mjs",
  "scripts/evaluation/agent/evaluation.mjs",
  "scripts/evaluation/worker/evaluation.mjs",
  "src/kernel/exit.ts",
  "src/kernel/fatal.ts",
  "scripts/test-stdout.mjs",
];

export const kanthordPlugin = {
  rules: {
    "no-cwd-data-read": noCwdDataRead,
    "no-comments": noComments,
    "no-inline-param-type": noInlineParamType,
    "no-inline-object-type": noInlineObjectType,
  },
};

const productionImportPatterns = [
  {
    group: ["**/repository/sshd-test-support.ts"],
    importNames: ["startTestSshd"],
    message:
      "Only a test file imports startTestSshd, so the affected test selector sees each sshd test.",
  },
  {
    group: ["**/test-identity.ts"],
    message: "Only test files may import test-identity.ts.",
  },
  {
    group: ["**/caller.ts"],
    importNames: ["callerProvenance"],
    message:
      "Only caller-mint.ts and service-mint.ts may access caller provenance.",
  },
];
const slotTokenPattern = {
  group: ["**/auth/jwt.ts"],
  importNames: [
    "generateSlotJWT",
    "generateWorkerJWT",
    "generateInstanceClientJWT",
  ],
  message: "Only src/apps/server/ mints a slot token or an instance token.",
};

const comparisonLiteral =
  ':matches(Literal[value=type(string)], Literal[value=type(number)], TemplateLiteral[expressions.length=0], UnaryExpression[operator="-"][argument.type="Literal"][argument.value=type(number)])';
const valueNamePattern =
  "/^(ZERO|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN|FIRST|SECOND|THIRD|FOURTH|EMPTY|NONE)$/";
const valueNameMessage =
  "Name a constant for its domain role, not for the English word of its value.";
const comparisonMessage =
  "Use a meaningfully named enum member or constant instead of a string or numeric literal in a comparison.";

const sqlCheckPattern = String.raw`/\bCHECK\s*\(/`;
const sqlIndexPattern = String.raw`/CREATE\s+INDEX/i`;
const sqlCheckMessage =
  "Declare no SQL CHECK constraint. The owning service validates the closed value set.";
const sqlIndexMessage = "Declare only a unique index.";

const syntaxRules = [
  ...[
    [sqlCheckPattern, sqlCheckMessage],
    [sqlIndexPattern, sqlIndexMessage],
  ].flatMap(([pattern, message]) => [
    { selector: `Literal[value=${pattern}]`, message },
    { selector: `TemplateElement[value.raw=${pattern}]`, message },
  ]),
  {
    selector: `BinaryExpression[operator=/^(===|!==|==|!=|<|<=|>|>=)$/] > ${comparisonLiteral}`,
    message: comparisonMessage,
  },
  {
    selector: `SwitchCase > ${comparisonLiteral}.test`,
    message: comparisonMessage,
  },
  ...[1, 2].map((position) => ({
    selector: `CallExpression[callee.object.name="assert"][callee.property.name=/^(equal|notEqual|strictEqual|notStrictEqual|deepEqual|notDeepEqual|deepStrictEqual|notDeepStrictEqual)$/] > ${comparisonLiteral}.arguments:nth-child(${position})`,
    message: comparisonMessage,
  })),
  {
    selector: `VariableDeclarator[id.name=${valueNamePattern}][init.type="Literal"]`,
    message: valueNameMessage,
  },
  {
    selector: "ImportExpression[source.type!='Literal']",
    message:
      "Import a module by a literal specifier, so that the boundaries rule sees the import.",
  },
];

const providerReachBan = ["modelRegistry", "registerProvider"].flatMap((name) =>
  [
    `MemberExpression[property.name='${name}']`,
    `MemberExpression[property.value='${name}']`,
    `Property[key.name='${name}']`,
    `Property[key.value='${name}']`,
  ].map((selector) => ({
    selector,
    message:
      "A capability or a hook reads no model registry and registers no provider.",
  })),
);

const consumerEventBan = [
  "tool_result",
  "message_end",
  "context",
  "before_agent_start",
].map((event) => ({
  selector: `CallExpression[callee.property.name='on'][arguments.0.value='${event}']`,
  message:
    "A capability or a consumer hook handles no tool_result, message_end, context or before_agent_start event.",
}));

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**", ".data/**"] },
  {
    files: ["**/*.{ts,js,mjs}"],
    plugins: { kanthord: kanthordPlugin },
    rules: {
      "kanthord/no-comments": "error",
      "sort-imports": [
        "error",
        { ignoreDeclarationSort: true, ignoreCase: true },
      ],
    },
  },
  { linterOptions: { noInlineConfig: true } },
  {
    files: ["bin/**/*.mjs", "scripts/**/*.mjs", "eslint.config.js"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["src/**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    plugins: { boundaries },
    settings: {
      "boundaries/root-path": repositoryRoot,
      "boundaries/elements": [
        { type: "kernel", pattern: "src/kernel" },
        { type: "worker-unit", pattern: "src/worker/unit" },
        {
          type: "component",
          pattern: "src/(repository|llm|storage|agent)",
          capture: ["name"],
        },
        {
          type: "service",
          pattern:
            "src/(custody|project|mission|scheduler|worker|workbench|tracking|gateway|intake|footprint)",
          capture: ["name"],
        },
        { type: "apps-server", pattern: "src/apps/server" },
        { type: "apps-cli", pattern: "src/apps/cli" },
        { type: "apps-worker", pattern: "src/apps/worker" },
      ],
      "boundaries/files": [
        { category: "config-global", pattern: "src/config/global.ts" },
        {
          category: "config",
          pattern:
            "src/config/{index.ts,index.test.ts,path.ts,convict.d.ts,steps.ts,upgrade.ts,upgrade.test.ts}",
        },
        { category: "main", pattern: "src/main.ts" },
      ],
    },
    rules: {
      "boundaries/no-unknown-files": "error",
      "boundaries/no-unknown-dependencies": "error",
      "boundaries/dependencies": [
        "error",
        {
          default: "disallow",
          checkInternals: true,
          policies: [
            { allow: [{ dependency: { relationship: { to: "internal" } } }] },
            { from: element("kernel"), allow: allow("kernel") },
            {
              from: element("component"),
              allow: [...allow("kernel"), { to: serviceEntry("contract.ts") }],
            },
            {
              from: element("component", {
                fileInternalPath: "{*.test.ts,*.linux-test.ts}",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "custody" },
                    fileInternalPath: "{index,envelope}.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "agent" },
                    fileInternalPath: "pi.ts",
                  }),
                },
                { to: element("component", { fileInternalPath: "index.ts" }) },
              ],
            },
            { from: file("config-global"), allow: allow("kernel") },
            {
              from: file("config"),
              allow: [
                ...allow("kernel"),
                { to: file({ anyOf: ["config-global", "config"] }) },
                { to: serviceEntry("{index,config}.ts") },
                {
                  to: element("component", {
                    fileInternalPath: "{index,config}.ts",
                  }),
                },
              ],
            },
            {
              from: element("service"),
              allow: [
                ...allow("kernel"),
                { to: element("component") },
                { to: file("config-global") },
                { to: serviceEntry("contract.ts") },
              ],
            },
            {
              from: element("apps-server"),
              allow: [
                ...allow("kernel"),
                { to: element("component") },
                { to: file("config") },
                { to: serviceEntry("{index,contract}.ts") },
                {
                  to: element("service", {
                    captured: { name: "gateway" },
                    fileInternalPath: "{client.ts,local.ts,auth/jwt.ts}",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "project" },
                    fileInternalPath: "environment-state.ts",
                  }),
                },
                {
                  to: element("worker-unit", {
                    fileInternalPath: "{budget,session-store}.ts",
                  }),
                },
                {
                  to: element("apps-worker", {
                    fileInternalPath: "{thread-data,thread-start,frames}.ts",
                  }),
                },
              ],
            },
            {
              from: element("apps-server", {
                fileInternalPath:
                  "{test-support.ts,*-test-support.ts,*.test.ts,*.linux-test.ts}",
              }),
              allow: [
                { to: applicationEntry("apps-worker") },
                {
                  to: element("apps-worker", {
                    fileInternalPath:
                      "{transport,thread-data,evidence-upload,unit,handover}.ts",
                  }),
                },
                {
                  to: element("worker-unit", {
                    fileInternalPath: "{index,test-support}.ts",
                  }),
                },
                {
                  to: element("apps-cli", {
                    fileInternalPath: "e2e-llm-stub-test-support.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "{worker,mission}" },
                    fileInternalPath: "test-support.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "intake" },
                    fileInternalPath: "jira-test-support.ts",
                  }),
                },
              ],
            },
            {
              from: element("apps-server", {
                fileInternalPath: "cli-test-support.ts",
              }),
              allow: [
                {
                  to: element("apps-cli", {
                    fileInternalPath: "test-support.ts",
                  }),
                },
              ],
            },
            {
              from: element("apps-cli"),
              allow: [
                ...allow("kernel"),
                { to: file("config") },
                { to: applicationEntry("apps-server") },
                { to: applicationEntry("apps-worker") },
                {
                  to: element("apps-worker", {
                    fileInternalPath: "{slot.ts,instance-config.ts}",
                  }),
                },
                { to: serviceEntry("contract.ts") },
                {
                  to: element("component", { fileInternalPath: "contract.ts" }),
                },
                {
                  to: element("service", {
                    captured: { name: "gateway" },
                    fileInternalPath: "{client.ts,local.ts,auth/jwt.ts}",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "mission" },
                    fileInternalPath: "parser.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "agent" },
                    fileInternalPath:
                      "{pi,pi-tools,environment,agent-contract}.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "llm" },
                    fileInternalPath: "{model-connector,platforms}.ts",
                  }),
                },
              ],
            },
            {
              from: element("apps-cli", {
                fileInternalPath:
                  "{*.test.ts,*.linux-test.ts,*-test-support.ts}",
              }),
              allow: [
                {
                  to: element("worker-unit", {
                    fileInternalPath: "test-support.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "agent" },
                    fileInternalPath: "{pi,pi-tools}.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "{llm,repository,storage}" },
                    fileInternalPath: "index.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "intake" },
                    fileInternalPath: "configuration.ts",
                  }),
                },
              ],
            },
            {
              from: element({ anyOf: ["worker-unit", "apps-worker"] }),
              allow: [
                ...allow("kernel"),
                { to: serviceEntry("contract.ts") },
                {
                  to: element("component", { fileInternalPath: "contract.ts" }),
                },
                {
                  to: element("component", {
                    captured: { name: "agent" },
                    fileInternalPath: `{${[
                      "pi",
                      "pi-tools",
                      "agent-contract",
                      "bash-process",
                      "agent-session",
                      "tool-table",
                      "environment",
                      "catalog",
                      "prompt-composer",
                      "prompt-render",
                      "prompt-templates",
                      "pinned-layers",
                      "sensitive-text",
                      "hooks/checkout-confinement",
                      "redaction",
                      "hooks/tool-allowlist",
                      "known-secrets",
                      "secret-scan",
                    ].join(",")}}.ts`,
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "llm" },
                    fileInternalPath:
                      "{model-connector,platforms,provider,login,sessions,refresh-watch}.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "repository" },
                    fileInternalPath: "index.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "custody" },
                    fileInternalPath: "client.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "gateway" },
                    fileInternalPath: "{client,client-result}.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "worker" },
                    fileInternalPath: "catalog.ts",
                  }),
                },
              ],
            },
            {
              from: element("apps-worker"),
              allow: [
                {
                  to: element("worker-unit", { fileInternalPath: "index.ts" }),
                },
              ],
            },
            {
              from: element(
                { anyOf: ["worker-unit", "apps-worker"] },
                {
                  fileInternalPath:
                    "{test-support.ts,*.test.ts,*.linux-test.ts}",
                },
              ),
              allow: [
                {
                  to: element("worker-unit", {
                    fileInternalPath: "test-support.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "agent" },
                    fileInternalPath: "test-support.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "repository" },
                    fileInternalPath:
                      "{connector,node-branch,ssh-key,sshd-test-support}.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "worker" },
                    fileInternalPath: "test-support.ts",
                  }),
                },
              ],
            },
            {
              from: element({ anyOf: ["worker-unit", "apps-worker"] }),
              disallow: [
                {
                  to: element("kernel", {
                    fileInternalPath: "{test-identity,fatal}.ts",
                  }),
                },
              ],
            },
            {
              from: file("main"),
              allow: [
                ...allow("kernel"),
                { to: applicationEntry("apps-cli") },
                { to: applicationEntry("apps-server") },
              ],
            },
            {
              to: element("kernel", { fileInternalPath: "caller-mint.ts" }),
              disallow: [
                {
                  from: element({
                    anyOf: [
                      "apps-server",
                      "apps-cli",
                      "apps-worker",
                      "worker-unit",
                    ],
                  }),
                },
                {
                  from: element("kernel", {
                    fileInternalPath: "!test-identity.ts",
                  }),
                },
                { from: file({ anyOf: ["config", "config-global", "main"] }) },
                { from: element("component") },
                {
                  from: element("service", {
                    captured: { name: "!(gateway)" },
                  }),
                },
              ],
            },
            {
              to: element("kernel", { fileInternalPath: "service-mint.ts" }),
              disallow: [
                {
                  from: element({
                    anyOf: [
                      "component",
                      "service",
                      "apps-cli",
                      "apps-worker",
                      "worker-unit",
                    ],
                  }),
                },
                {
                  from: element("kernel", {
                    fileInternalPath: "!test-identity.ts",
                  }),
                },
                { from: file({ anyOf: ["config", "config-global", "main"] }) },
              ],
            },
            {
              from: serviceEntry("contract.ts"),
              disallow: [
                {
                  to: element({
                    anyOf: [
                      "service",
                      "apps-server",
                      "apps-cli",
                      "apps-worker",
                    ],
                  }),
                },
                { to: file({ anyOf: ["config-global", "config", "main"] }) },
                {
                  to: element("component", {
                    fileInternalPath: "!contract.ts",
                  }),
                },
              ],
            },
            {
              from: element("component", { fileInternalPath: "contract.ts" }),
              disallow: [
                {
                  to: element({
                    anyOf: ["apps-server", "apps-cli", "apps-worker"],
                  }),
                },
                {
                  to: element("service", { fileInternalPath: "!contract.ts" }),
                },
                {
                  to: element("component", {
                    fileInternalPath: "!contract.ts",
                  }),
                },
                { to: file({ anyOf: ["config-global", "config", "main"] }) },
              ],
            },
            {
              from: element("service", {
                captured: { name: "project" },
                fileInternalPath: "contract.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "custody" },
                    fileInternalPath: "contract.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "worker" },
                fileInternalPath: "contract.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "mission" },
                    fileInternalPath: "contract.ts",
                  }),
                },
                {
                  to: element("component", {
                    captured: { name: "agent" },
                    fileInternalPath: "catalog.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "tracking" },
                fileInternalPath: "contract.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "worker" },
                    fileInternalPath: "contract.ts",
                  }),
                  dependency: { kind: "type" },
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "footprint" },
                fileInternalPath: "contract.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "{tracking,worker}" },
                    fileInternalPath: "contract.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "footprint" },
                fileInternalPath: "test-support.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "{gateway,tracking}" },
                    fileInternalPath: "index.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "footprint" },
                fileInternalPath: "service.test.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "tracking" },
                    fileInternalPath: "index.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "project" },
                fileInternalPath: "onboarding.test.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "custody" },
                    fileInternalPath: "index.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "scheduler" },
                fileInternalPath: "claim.test.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "project" },
                    fileInternalPath: "onboarding.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "worker" },
                fileInternalPath: "execution-setup.test.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "project" },
                    fileInternalPath: "onboarding.ts",
                  }),
                },
              ],
            },
            {
              from: element("service", {
                captured: { name: "project" },
                fileInternalPath: "environment-secret.test.ts",
              }),
              allow: [
                {
                  to: element("service", {
                    captured: { name: "custody" },
                    fileInternalPath: "index.ts",
                  }),
                },
                {
                  to: element("service", {
                    captured: { name: "gateway" },
                    fileInternalPath: "test-support.ts",
                  }),
                },
              ],
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...syntaxRules],
      "no-control-regex": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-else-return": "error",
      "no-param-reassign": "error",
      "no-lonely-if": "error",
      "prefer-object-spread": "error",
      "no-throw-literal": "error",
      "no-useless-rename": "error",
      "no-console": "error",
      "object-shorthand": "error",
      "no-useless-return": "error",
      "@typescript-eslint/no-extraneous-class": "error",
      "@typescript-eslint/no-useless-constructor": "error",
      "@typescript-eslint/prefer-literal-enum-member": "error",
      "@typescript-eslint/unified-signatures": "error",
      "@typescript-eslint/no-non-null-asserted-nullish-coalescing": "error",
      "@typescript-eslint/no-confusing-non-null-assertion": "error",
      "@typescript-eslint/adjacent-overload-signatures": "error",
      "@typescript-eslint/ban-tslint-comment": "error",
      "@typescript-eslint/class-literal-property-style": "error",
      "@typescript-eslint/consistent-type-assertions": "error",
      "@typescript-eslint/prefer-function-type": "error",
      "@typescript-eslint/consistent-indexed-object-style": "error",
      "@typescript-eslint/consistent-generic-constructors": "error",
      "@typescript-eslint/no-inferrable-types": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { disallowTypeAnnotations: false },
      ],
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { ignoreUsingDeclarations: true },
      ],
    },
    languageOptions: { ecmaVersion: "latest", sourceType: "module" },
  },
  {
    files: ["src/**/*.test.ts", "src/**/*.linux-test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/caller.ts"],
              importNames: ["callerProvenance"],
              message:
                "Only caller-mint.ts and service-mint.ts may access caller provenance.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "src/**/*.test.ts",
      "src/**/*.linux-test.ts",
      "src/**/*-support.ts",
      "src/**/test-support.ts",
    ],
    plugins: { kanthord: kanthordPlugin },
    rules: { "kanthord/no-cwd-data-read": "error" },
  },
  {
    files: ["src/**/*.ts"],
    ignores: [
      "src/**/*.test.ts",
      "src/**/*.linux-test.ts",
      "src/kernel/caller-mint.ts",
      "src/kernel/service-mint.ts",
      "src/apps/server/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [...productionImportPatterns, slotTokenPattern] },
      ],
    },
  },
  {
    files: ["src/apps/server/**/*.ts"],
    ignores: ["src/**/*.test.ts", "src/**/*.linux-test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: productionImportPatterns },
      ],
    },
  },
  {
    files: workerFiles,
    ignores: [
      workerThreadEntry,
      workerThreadStart,
      workerSlotEntry,
      ...workerTestFiles,
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": workerImportRule({
        threads: true,
        production: true,
      }),
    },
  },
  {
    files: [workerThreadEntry, workerThreadStart, workerSlotEntry],
    rules: {
      "@typescript-eslint/no-restricted-imports": workerImportRule({
        threads: false,
        production: true,
      }),
    },
  },
  {
    files: workerTestFiles,
    rules: {
      "@typescript-eslint/no-restricted-imports": workerImportRule({
        threads: true,
        production: false,
      }),
    },
  },
  {
    files: workerFiles,
    rules: {
      "no-restricted-syntax": [
        "error",
        ...syntaxRules,
        {
          selector: "ImportExpression",
          message: "A worker unit imports its modules statically.",
        },
      ],
    },
  },
  {
    files: ["src/worker/unit/capabilities/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...syntaxRules,
        {
          selector: "ImportExpression",
          message: "A worker unit imports its modules statically.",
        },
        ...providerReachBan,
        ...consumerEventBan,
      ],
    },
  },
  {
    files: ["src/agent/hooks/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...syntaxRules, ...providerReachBan],
    },
  },
  {
    files: ["src/agent/hooks/tool-approval.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...syntaxRules,
        ...providerReachBan,
        ...consumerEventBan,
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "**/*.linux-test.ts",
      "**/*test-support.ts",
      "**/__fixtures__/**",
      "src/kernel/exit.ts",
    ],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "exit",
          message:
            "Call forceExit of src/kernel/exit.ts. process.exit can deadlock in the Node platform shutdown.",
        },
      ],
    },
  },
  {
    files: workerFiles,
    ignores: [workerWrapperEntry, workerThreadEntry, workerSlotEntry],
    rules: {
      "no-restricted-properties": [
        "error",
        ...[
          "env",
          "exit",
          "exitCode",
          "on",
          "once",
          "addListener",
          "kill",
          "abort",
          "dlopen",
        ].map((property) => ({
          object: "process",
          property,
          message:
            "A worker unit reads no process state and signals no process.",
        })),
      ],
    },
  },
  {
    files: workerFiles,
    ignores: [
      workerWrapperEntry,
      workerThreadEntry,
      workerSlotEntry,
      ...workerTestFiles,
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["process", "globalThis", "global"].map((name) => ({
          name,
          message:
            "A worker unit reads no process state and signals no process.",
        })),
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: [
      "src/**/*.test.ts",
      "src/**/*.linux-test.ts",
      "src/**/*test-support.ts",
    ],
    rules: {
      "@typescript-eslint/no-magic-numbers": [
        "error",
        {
          ignore: [0, 1, -1],
          ignoreEnums: true,
          ignoreArrayIndexes: true,
          ignoreDefaultValues: true,
          ignoreClassFieldInitialValues: true,
          ignoreNumericLiteralTypes: true,
          ignoreReadonlyClassProperties: true,
          ignoreTypeIndexes: true,
        },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "**/*.linux-test.ts",
      "**/*test-support.ts",
      "**/__fixtures__/**",
    ],
    rules: {
      complexity: ["error", 10],
      "@typescript-eslint/max-params": ["error", { max: 3 }],
      "kanthord/no-inline-param-type": "error",
    },
  },
  {
    files: noInlineObjectTypeFiles,
    ignores: [
      "**/*.test.ts",
      "**/*.linux-test.ts",
      "**/*test-support.ts",
      "**/__fixtures__/**",
    ],
    rules: { "kanthord/no-inline-object-type": "error" },
  },
);
