import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PromptOrigin,
  PromptPart,
  type PromptPartAnswer,
  PromptPartState,
  PromptTemplate,
} from "./contract.ts";
import { digest } from "./prompt-composer.ts";
import {
  bindingParts,
  finalPrompt,
  framing,
  framingPartFromTemplates,
  framingTemplate,
  PromptConsumer,
  promptPart,
} from "./prompt-render.ts";
import { SHIPPED_TEMPLATES } from "./prompt-templates.ts";
import { background } from "../kernel/context.ts";
import { getAgentDeclaration } from "./declarations.ts";
import {
  BASE_PROMPT,
  CODING_PROMPT,
  RE_ROLE_PROMPT,
  SWE_ROLE_PROMPT,
} from "./prompt-assets.ts";
import { resolveAgentPrompt } from "./prompt-files.ts";

const STANDARD_TEXT = "Standard text.";
const ROLE_TEXT = "Role text.";
const WORKBENCH_TEXT = "Workbench text.";
const FILE_TEXT = "Instruction file text.\n";
const REPOSITORY_TEXT = "Repository text.";
const BINDING_TEXT = "Binding text.";
const AGENT = "swe@1";

function binaryPart(part: PromptPart, text: string): PromptPartAnswer {
  return promptPart(
    {
      part,
      name: part,
      origin: PromptOrigin.Binary,
      path: null,
      binding_id: null,
      commit: null,
      digest: digest(text),
    },
    PromptPartState.Resolved,
    text,
  );
}

function workerParts(fileText: string): PromptPartAnswer[] {
  return [
    binaryPart(PromptPart.Standard, STANDARD_TEXT),
    binaryPart(PromptPart.Role, ROLE_TEXT),
    ...bindingParts(
      [
        {
          binding_id: "binding",
          name: "repo",
          prompts: {
            repository: REPOSITORY_TEXT,
            agents: { [AGENT]: BINDING_TEXT },
          },
        },
      ],
      AGENT,
      new Map([
        [
          "binding",
          {
            state: PromptPartState.Resolved,
            path: "AGENTS.md",
            commit: "commit",
            text: fileText,
          },
        ],
      ]),
    ),
    framingPartFromTemplates(SHIPPED_TEMPLATES, PromptTemplate.FramingWorker),
  ];
}

test("finalPrompt joins the golden worker parts as the join of today", () => {
  assert.equal(
    finalPrompt(workerParts(FILE_TEXT)),
    `${STANDARD_TEXT}\n\n${ROLE_TEXT}\n\nRepository prompt of repository repo, file AGENTS.md:\n\n${FILE_TEXT}\n\nRepository prompt of repository repo, set in KanthorD:\n\n${REPOSITORY_TEXT}\n\nBinding prompt of repository repo:\n\n${BINDING_TEXT}\n\n${framing(SHIPPED_TEMPLATES, PromptTemplate.FramingWorker)}`,
  );
});

test("finalPrompt joins the Workbench parts and the Workbench framing as the join of today", () => {
  assert.equal(
    finalPrompt([
      binaryPart(PromptPart.Standard, STANDARD_TEXT),
      binaryPart(PromptPart.Role, ROLE_TEXT),
      binaryPart(PromptPart.Workbench, WORKBENCH_TEXT),
      framingPartFromTemplates(
        SHIPPED_TEMPLATES,
        PromptTemplate.FramingWorkbench,
      ),
    ]),
    `${STANDARD_TEXT}\n\n${ROLE_TEXT}\n\n${WORKBENCH_TEXT}\n\n${framing(SHIPPED_TEMPLATES, PromptTemplate.FramingWorkbench)}`,
  );
});

test("finalPrompt gives null for an unresolved part", () => {
  const parts = workerParts(FILE_TEXT);
  parts[2] = { ...parts[2]!, state: PromptPartState.Unreachable, text: null };
  assert.equal(finalPrompt(parts), null);
});

test("regression: finalPrompt keeps an empty instruction file as its heading", () => {
  assert.equal(
    finalPrompt(workerParts("")),
    `${STANDARD_TEXT}\n\n${ROLE_TEXT}\n\nRepository prompt of repository repo, file AGENTS.md:\n\n\n\nRepository prompt of repository repo, set in KanthorD:\n\n${REPOSITORY_TEXT}\n\nBinding prompt of repository repo:\n\n${BINDING_TEXT}\n\n${framing(SHIPPED_TEMPLATES, PromptTemplate.FramingWorker)}`,
  );
});

const PROTOCOL_SENTENCES = [
  "The worker runs the verifications after the turn.",
  "The worker merges the base branch itself.",
  "An unrequested change to a gate input is a blocker.",
  "Present every blocker and every suggestion only in the findings array of the judgement line.",
];

async function shippedWorkerParts(
  agentName: string,
): Promise<PromptPartAnswer[]> {
  return [
    ...(await resolveAgentPrompt({
      agent: getAgentDeclaration(agentName)!,
      directory: null,
      workbench: false,
      context: background,
    })),
    ...bindingParts(
      [
        {
          binding_id: "binding",
          name: "repo",
          prompts: {
            repository: REPOSITORY_TEXT,
            agents: { [agentName]: BINDING_TEXT },
          },
        },
      ],
      agentName,
      new Map([
        [
          "binding",
          {
            state: PromptPartState.Resolved,
            path: "AGENTS.md",
            commit: "commit",
            text: FILE_TEXT,
          },
        ],
      ]),
    ),
    framingPartFromTemplates(
      SHIPPED_TEMPLATES,
      framingTemplate(PromptConsumer.Worker, agentName),
    ),
  ];
}

test("finalPrompt of a worker execution holds the Standard, the coding text, the Role and the worker instructions in that order", async () => {
  for (const [agentName, role, template] of [
    ["swe@1", SWE_ROLE_PROMPT, PromptTemplate.FramingWorker],
    ["re@1", RE_ROLE_PROMPT, PromptTemplate.FramingReviewer],
  ] as const) {
    const parts = await shippedWorkerParts(agentName);
    assert.deepEqual(
      parts.map(({ part }) => part),
      [
        PromptPart.Standard,
        PromptPart.Coding,
        PromptPart.Role,
        PromptPart.InstructionFile,
        PromptPart.Repository,
        PromptPart.Binding,
        PromptPart.Framing,
      ],
    );
    assert.equal(
      finalPrompt(parts),
      `${BASE_PROMPT}\n\n${CODING_PROMPT}\n\n${role}\n\nRepository prompt of repository repo, file AGENTS.md:\n\n${FILE_TEXT}\n\nRepository prompt of repository repo, set in KanthorD:\n\n${REPOSITORY_TEXT}\n\nBinding prompt of repository repo:\n\n${BINDING_TEXT}\n\n${framing(SHIPPED_TEMPLATES, template)}`,
    );
    for (const sentence of PROTOCOL_SENTENCES)
      assert.ok(!parts[2]!.text!.includes(sentence));
  }
});
