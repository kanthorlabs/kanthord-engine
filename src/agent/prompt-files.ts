import assert from "node:assert/strict";
import { join } from "node:path";
import type { Context } from "../kernel/context.ts";
import { OperationError } from "../kernel/errors.ts";
import { HttpStatus } from "../kernel/http.ts";
import { type AgentDeclaration, getAgentDeclaration } from "./declarations.ts";
import {
  AgentErrorCode,
  PromptOrigin,
  PromptPart,
  type PromptPartAnswer,
  PromptPartState,
  type PromptReference,
  type PromptTemplate,
} from "./contract.ts";
import {
  BASE_PROMPT,
  CODING_PROMPT,
  WORKBENCH_PROMPT,
} from "./prompt-assets.ts";
import { digest } from "./prompt-composer.ts";
import { framing, isFramingTemplate, promptPart } from "./prompt-render.ts";
import { readAgentFile, SourceState } from "./prompt-source.ts";
import {
  renderTemplate,
  SHIPPED_TEMPLATES,
  templateDirectory,
  type TemplateSet,
} from "./prompt-templates.ts";

const STANDARD_FILE = "base.md";
const CODING_FILE = "coding.md";
const ROLE_DIRECTORY = "role/";
const WORKBENCH_FILE = "workbench.md";
const MARKDOWN_EXTENSION = ".md";

interface PromptFile {
  part: PromptPart;
  name: string;
  shipped: string;
}

export interface AgentPromptInput {
  agent: AgentDeclaration;
  directory: string | null;
  workbench: boolean;
  context: Context;
}

function promptFileInvalid(
  file: string,
  path: string,
  reason: string,
): OperationError {
  return new OperationError(
    HttpStatus.Conflict,
    AgentErrorCode.PromptTemplateInvalid,
    `Prompt file ${file} is invalid: ${reason}`,
    { file, path, reason },
  );
}

function roleFiles(agent: AgentDeclaration, workbench: boolean): PromptFile[] {
  if (workbench || agent.role_prompt === null)
    return [
      {
        part: PromptPart.Role,
        name: `${agent.agent_name}${MARKDOWN_EXTENSION}`,
        shipped: agent.agent_prompt,
      },
    ];
  return [
    { part: PromptPart.Coding, name: CODING_FILE, shipped: CODING_PROMPT },
    {
      part: PromptPart.Role,
      name: `${ROLE_DIRECTORY}${agent.agent_name}${MARKDOWN_EXTENSION}`,
      shipped: agent.role_prompt,
    },
  ];
}

function promptFiles(
  agent: AgentDeclaration,
  workbench: boolean,
): PromptFile[] {
  return [
    { part: PromptPart.Standard, name: STANDARD_FILE, shipped: BASE_PROMPT },
    ...roleFiles(agent, workbench),
    ...(workbench
      ? [
          {
            part: PromptPart.Workbench,
            name: WORKBENCH_FILE,
            shipped: WORKBENCH_PROMPT,
          },
        ]
      : []),
  ];
}

function filePart(
  file: Pick<PromptFile, "part" | "name">,
  origin: PromptOrigin,
  path: string | null,
  text: string,
): PromptPartAnswer {
  return promptPart(
    {
      part: file.part,
      name: file.name,
      origin,
      path,
      binding_id: null,
      commit: null,
      digest: digest(text),
    },
    PromptPartState.Resolved,
    text,
  );
}

async function resolveFile(
  file: PromptFile,
  directory: string | null,
  context: Context,
): Promise<PromptPartAnswer> {
  const path = directory === null ? null : join(directory, file.name);
  const shipped = filePart(file, PromptOrigin.Binary, path, file.shipped);
  if (path === null) return shipped;
  const read = await readAgentFile(path, { context });
  if (read.state === SourceState.Absent) return shipped;
  if (read.state === SourceState.Invalid)
    throw promptFileInvalid(file.name, path, read.reason);
  return filePart(file, PromptOrigin.File, path, read.text);
}

export function framingPart(
  set: TemplateSet,
  name: PromptTemplate,
  directory: string | null,
): PromptPartAnswer {
  const templatesDirectory = templateDirectory(directory);
  return filePart(
    { part: PromptPart.Framing, name },
    set.origins[name],
    templatesDirectory === null
      ? null
      : join(templatesDirectory, `${name}${MARKDOWN_EXTENSION}`),
    framing(set.templates, name),
  );
}

function shippedRole(name: string): string | null {
  if (!name.endsWith(MARKDOWN_EXTENSION)) return null;
  const roleFile = name.startsWith(ROLE_DIRECTORY);
  const declaration = getAgentDeclaration(
    name.slice(
      roleFile ? ROLE_DIRECTORY.length : 0,
      -MARKDOWN_EXTENSION.length,
    ),
  );
  if (declaration === undefined) return null;
  return roleFile ? declaration.role_prompt : declaration.agent_prompt;
}

export function shippedText(
  reference: Pick<PromptReference, "part" | "name">,
): string | null {
  const { part, name } = reference;
  if (part === PromptPart.Framing)
    return isFramingTemplate(name)
      ? renderTemplate(SHIPPED_TEMPLATES, name, {})
      : null;
  if (part === PromptPart.Standard)
    return name === STANDARD_FILE ? BASE_PROMPT : null;
  if (part === PromptPart.Coding)
    return name === CODING_FILE ? CODING_PROMPT : null;
  if (part === PromptPart.Workbench)
    return name === WORKBENCH_FILE ? WORKBENCH_PROMPT : null;
  if (part !== PromptPart.Role) return null;
  return shippedRole(name);
}

export async function resolveAgentPrompt(
  input: AgentPromptInput,
): Promise<PromptPartAnswer[]> {
  assert.ok(input.agent.workbench || !input.workbench);
  const parts: PromptPartAnswer[] = [];
  for (const file of promptFiles(input.agent, input.workbench))
    parts.push(await resolveFile(file, input.directory, input.context));
  return parts;
}
