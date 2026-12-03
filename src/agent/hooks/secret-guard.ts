import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { isObject, isString } from "../../kernel/values.ts";
import {
  type ProviderFailure,
  providerFailureOf,
} from "../../scheduler/contract.ts";
import { type FailureClass, providerFailureClass } from "../run-outcome.ts";
import {
  findSecret,
  type KnownSecrets,
  type SecretWarning,
} from "../secret-scan.ts";
import {
  findKnownText,
  knownMatcher,
  SCAN_FAILED,
  SensitiveRule,
  type SensitiveSpan,
} from "../sensitive-text.ts";

export type BlockedRule = SensitiveRule | typeof SCAN_FAILED;

export const TOOL_INPUT_BLOCKED_BEFORE =
  "blocked: the input holds a value of a known credential: ";
export const TOOL_INPUT_BLOCKED_AFTER = ". No tool receives this value.";
export const TOOL_RESULT_BLOCKED_BEFORE =
  "blocked: the tool ran, and its output contains possible sensitive data: ";
export const TOOL_RESULT_BLOCKED_AFTER = ". Do not read this content again.";
export const FAILURE_REASON_BLOCKED_BEFORE =
  "blocked: the failure reason contains possible sensitive data: ";
export const FAILURE_REASON_BLOCKED_AFTER = ".";

export const TOOL_INPUT_BLOCKED = (rule: BlockedRule): string =>
  `${TOOL_INPUT_BLOCKED_BEFORE}${rule}${TOOL_INPUT_BLOCKED_AFTER}`;
export const TOOL_RESULT_BLOCKED = (rule: BlockedRule): string =>
  `${TOOL_RESULT_BLOCKED_BEFORE}${rule}${TOOL_RESULT_BLOCKED_AFTER}`;
export const FAILURE_REASON_BLOCKED = (rule: BlockedRule): string =>
  `${FAILURE_REASON_BLOCKED_BEFORE}${rule}${FAILURE_REASON_BLOCKED_AFTER}`;

export interface GuardedFailure {
  message: AgentMessage;
  kind: ProviderFailure;
  class: FailureClass;
}

export interface SecretGuardState {
  warnings: SecretWarning[];
  failure: GuardedFailure | null;
}

interface EndScan {
  secrets: KnownSecrets;
  state: SecretGuardState;
  contextWindow: number;
}

const ASSISTANT_ROLE = "assistant";
const TOOL_RESULT_ROLE = "toolResult";
const TEXT_TYPE = "text";
const NO_CONTEXT_WINDOW = 0;

function everyString(value: unknown): string[] {
  if (isString(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(everyString);
  if (!isObject(value)) return [];
  return Object.values(value as Record<string, unknown>).flatMap(everyString);
}

async function knownSpans(
  value: unknown,
  secrets: KnownSecrets,
): Promise<SensitiveSpan[]> {
  const matcher = knownMatcher();
  for (const secret of await secrets()) matcher.addSecret(secret);
  return everyString(value).flatMap((text) => findKnownText(text, matcher));
}

export async function blockedRule(
  value: unknown,
  secrets: KnownSecrets,
): Promise<BlockedRule | null> {
  try {
    return (await findSecret(value, secrets))?.rule ?? null;
  } catch {
    return SCAN_FAILED;
  }
}

async function inputRule(
  input: unknown,
  secrets: KnownSecrets,
): Promise<BlockedRule | null> {
  try {
    return (await knownSpans(input, secrets))[0]?.rule ?? null;
  } catch {
    return SCAN_FAILED;
  }
}

function blockedResult(
  message: ToolResultMessage,
  rule: BlockedRule,
): ToolResultMessage {
  const { role, toolCallId, toolName, usage, durationMs, timestamp } = message;
  return {
    role,
    toolCallId,
    toolName,
    content: [{ type: TEXT_TYPE, text: TOOL_RESULT_BLOCKED(rule) }],
    details: {},
    ...(usage === undefined || everyString(usage).length ? {} : { usage }),
    isError: true,
    timestamp,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

async function recordWarning(
  message: AssistantMessage,
  secrets: KnownSecrets,
  state: SecretGuardState,
): Promise<void> {
  let count: number;
  try {
    count = (await knownSpans(message.content, secrets)).length;
  } catch {
    return;
  }
  if (count) state.warnings.push({ rule: SensitiveRule.LlmCredential, count });
}

function withoutDiagnostics(message: AssistantMessage): AssistantMessage {
  const kept = { ...message };
  delete kept.diagnostics;
  return kept;
}

async function guardedAssistant(
  message: AssistantMessage,
  scan: EndScan,
): Promise<AssistantMessage | undefined> {
  const { secrets, state, contextWindow } = scan;
  await recordWarning(message, secrets, state);
  const raw = message.errorMessage;
  if (raw !== undefined && !isString(raw))
    return {
      ...withoutDiagnostics(message),
      errorMessage: FAILURE_REASON_BLOCKED(SCAN_FAILED),
    };
  if (isString(raw)) {
    const rule = await blockedRule(raw, secrets);
    if (rule) {
      state.failure = {
        message,
        kind: providerFailureOf(raw),
        class: providerFailureClass(message, contextWindow),
      };
      return {
        ...withoutDiagnostics(message),
        errorMessage: FAILURE_REASON_BLOCKED(rule),
      };
    }
  }
  if (message.diagnostics === undefined) return undefined;
  const rule = await blockedRule(message.diagnostics, secrets);
  return rule ? withoutDiagnostics(message) : undefined;
}

async function guardedEnd(
  message: AgentMessage,
  scan: EndScan,
): Promise<AgentMessage | undefined> {
  if (message.role === TOOL_RESULT_ROLE) {
    const rule = await blockedRule(message, scan.secrets);
    return rule ? blockedResult(message, rule) : undefined;
  }
  if (message.role !== ASSISTANT_ROLE) return undefined;
  return guardedAssistant(message, scan);
}

function failedEnd(message: AgentMessage): AgentMessage | undefined {
  if (message.role === TOOL_RESULT_ROLE)
    return blockedResult(message, SCAN_FAILED);
  if (message.role !== ASSISTANT_ROLE) return undefined;
  if (message.errorMessage !== undefined)
    return {
      ...withoutDiagnostics(message),
      errorMessage: FAILURE_REASON_BLOCKED(SCAN_FAILED),
    };
  return message.diagnostics === undefined
    ? undefined
    : withoutDiagnostics(message);
}

export function secretGuard(
  secrets: KnownSecrets,
  state: SecretGuardState,
): InlineExtension {
  return (pi) => {
    pi.on("tool_call", async (event) => {
      const rule = await inputRule(event.input, secrets);
      return rule
        ? { block: true, reason: TOOL_INPUT_BLOCKED(rule) }
        : undefined;
    });
    pi.on("tool_result", async (event) => {
      const rule = await blockedRule(
        {
          content: event.content,
          details: event.details,
          structuredContent: event.structuredContent,
        },
        secrets,
      );
      return rule
        ? {
            content: [{ type: TEXT_TYPE, text: TOOL_RESULT_BLOCKED(rule) }],
            details: {},
            isError: true,
          }
        : undefined;
    });
    pi.on("message_end", async (event, ctx) => {
      let guarded: AgentMessage | undefined;
      try {
        guarded = await guardedEnd(event.message, {
          secrets,
          state,
          contextWindow: ctx.model?.contextWindow ?? NO_CONTEXT_WINDOW,
        });
      } catch {
        guarded = failedEnd(event.message);
      }
      return guarded ? { message: guarded } : undefined;
    });
  };
}
