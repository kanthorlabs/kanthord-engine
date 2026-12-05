import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type Attributes, SpanStatus } from "../../tracking/contract.ts";
import type { AgentSetup } from "../contract.ts";
import { providerFailureOf } from "../../scheduler/contract.ts";
import {
  type AgentEvent,
  AgentEventType,
  AgentMessageRole,
  type EntryEvent,
  type MessageEndEvent,
  type ToolEndEvent,
  type ToolStartEvent,
  type TurnEndEvent,
} from "../../agent/agent-contract.ts";
import { SpanOperation, type SpanRecorder } from "./telemetry.ts";
import { sessionEntryRecord } from "./session-entries.ts";
import type { TurnPrompt } from "./native-agent.ts";

const MESSAGE_ENTRY = "message";
const CHAT_OPERATION = "chat";
const TOOL_OPERATION = "execute_tool";
const ERROR_STOP = "error";
const TOOLS_OPEN_MAX = 1024;
const ToolOutcome = { Ok: "ok", Error: "error" } as const;
export const AgentErrorType = {
  ToolError: "tool_error",
  Stopped: "stopped",
} as const;
const PROMPT_TEMPLATE_ATTRIBUTE = "kanthord.prompt.template";
const PROMPT_TEMPLATE_DIGEST_ATTRIBUTE = "kanthord.prompt.template.digest";
const PROMPT_WORK_DIGEST_ATTRIBUTE = "kanthord.prompt.work.digest";
const WORKER_BINDING_ATTRIBUTE = "kanthord.worker_binding.id";
const AGENT_ENABLEMENT_ATTRIBUTE = "kanthord.agent_enablement.id";
const SESSION_ENTRY_ATTRIBUTE = "kanthord.session.entry_id";
const NO_ENTRIES = 0;

function assistantOf(entry: SessionEntry): AssistantMessage | null {
  if (entry.type !== MESSAGE_ENTRY) return null;
  return entry.message.role === AgentMessageRole.Assistant
    ? entry.message
    : null;
}

function usageAttributes(usage: AssistantMessage["usage"]): Attributes {
  return {
    "gen_ai.usage.input_tokens":
      usage.input + usage.cacheRead + usage.cacheWrite,
    "gen_ai.usage.output_tokens": usage.output,
    "gen_ai.usage.cache_read.input_tokens": usage.cacheRead,
    "gen_ai.usage.cache_creation.input_tokens": usage.cacheWrite,
    ...(Number.isFinite(usage.cost?.total)
      ? { "kanthord.usage.cost_usd": usage.cost.total }
      : {}),
  };
}

function turnOptionalAttributes(
  message: AssistantMessage,
  entryId: string | null,
): Attributes {
  const failure =
    message.stopReason === ERROR_STOP
      ? providerFailureOf(message.errorMessage ?? "")
      : null;
  return {
    ...(failure === null ? {} : { "error.type": failure }),
    ...(entryId === null ? {} : { [SESSION_ENTRY_ATTRIBUTE]: entryId }),
    ...(Number.isFinite(message.durationMs)
      ? { "kanthord.turn.model_duration_ms": message.durationMs }
      : {}),
  };
}

function turnAttributes(
  message: AssistantMessage,
  entryId: string | null,
): Attributes {
  assert.ok(message.usage);
  assert.equal(message.role, AgentMessageRole.Assistant);
  return {
    "gen_ai.response.model": message.responseModel ?? message.model,
    "gen_ai.provider.name": message.provider,
    ...usageAttributes(message.usage),
    "gen_ai.response.finish_reasons": [message.stopReason],
    ...turnOptionalAttributes(message, entryId),
  };
}

function promptAttributes(prompt: TurnPrompt | null): Attributes {
  if (prompt === null) return {};
  return {
    [PROMPT_TEMPLATE_ATTRIBUTE]: prompt.template,
    [PROMPT_TEMPLATE_DIGEST_ATTRIBUTE]: prompt.template_digest,
    [PROMPT_WORK_DIGEST_ATTRIBUTE]: prompt.work_digest,
  };
}

type TracedAgent = Pick<
  AgentSetup,
  | "agent_name"
  | "position"
  | "level"
  | "effective_configuration"
  | "enablement_id"
  | "worker_binding_id"
>;

export interface AgentTracing {
  sessionId: string;
  promptOf: () => TurnPrompt | null;
}

interface OpenTool {
  span: string;
  started: number;
}

class AgentTracer {
  private readonly spans: SpanRecorder;
  private readonly agentName: string;
  private readonly position: number;
  private readonly level: AgentSetup["level"];
  private readonly model: string;
  private readonly enablementId: string | null;
  private readonly workerBindingId: string;
  private turn: string | null = null;
  private reply: AssistantMessage | null = null;
  private replyEntryId: string | null = null;
  private readonly tools = new Map<string, OpenTool>();
  private readonly sessionId: string;
  private readonly promptOf: AgentTracing["promptOf"];
  private sent = NO_ENTRIES;

  constructor(spans: SpanRecorder, agent: TracedAgent, tracing: AgentTracing) {
    assert.ok(spans);
    assert.ok(agent.agent_name);
    assert.ok(tracing.sessionId);
    this.sessionId = tracing.sessionId;
    this.promptOf = tracing.promptOf;
    this.spans = spans;
    this.agentName = agent.agent_name;
    this.position = agent.position;
    this.level = agent.level;
    this.model = agent.effective_configuration.model_identifier;
    this.enablementId = agent.enablement_id;
    this.workerBindingId = agent.worker_binding_id;
  }

  observe(event: AgentEvent): void {
    assert.ok(event.type);
    assert.ok(this.tools.size <= TOOLS_OPEN_MAX);
    if (event.type === AgentEventType.Entry) this.entryAdded(event);
    else if (event.type === AgentEventType.TurnStart) this.turnStarted();
    else if (event.type === AgentEventType.MessageEnd) this.messageEnded(event);
    else if (event.type === AgentEventType.ToolStart) this.toolStarted(event);
    else if (event.type === AgentEventType.ToolEnd) this.toolEnded(event);
    else if (event.type === AgentEventType.TurnEnd) this.turnEnded(event);
  }

  sentCount(): number {
    return this.sent;
  }

  stop(): void {
    for (const tool of this.tools.values()) this.endStopped(tool.span);
    this.tools.clear();
    if (this.turn === null) return;
    const open = this.turn;
    this.turn = null;
    this.endStopped(
      open,
      this.reply === null ? {} : turnAttributes(this.reply, this.replyEntryId),
    );
  }

  private endStopped(spanId: string, attributes: Attributes = {}): void {
    this.spans.end(spanId, {
      status: SpanStatus.Error,
      attributes: { ...attributes, "error.type": AgentErrorType.Stopped },
    });
  }

  private entryAdded(event: EntryEvent): void {
    const { entry } = event;
    this.sent += 1;
    if (this.turn !== null) this.reply = assistantOf(entry) ?? this.reply;
    const record = this.entryRecord(entry, this.sent);
    if (record === null) {
      this.spans.fault();
      return;
    }
    this.spans.sessionEntries([record]);
  }

  private entryRecord(entry: SessionEntry, sequence: number) {
    try {
      return sessionEntryRecord({
        traceId: this.spans.traceId(),
        sessionId: this.sessionId,
        sequence,
        entry,
      });
    } catch {
      return null;
    }
  }

  private turnStarted(): void {
    assert.ok(this.agentName);
    if (this.turn !== null)
      this.spans.end(this.turn, { status: SpanStatus.Error });
    const index = this.spans.nextTurn();
    this.turn = this.spans.start({
      key: `turn:${index}`,
      operation: SpanOperation.Turn,
      attributes: {
        "kanthord.agent.name": this.agentName,
        "kanthord.agent.chain_position": this.position,
        "kanthord.agent.chain_level": this.level,
        "kanthord.turn.index": index,
        "gen_ai.operation.name": CHAT_OPERATION,
        "gen_ai.conversation.id": this.sessionId,
        "gen_ai.request.model": this.model,
        [WORKER_BINDING_ATTRIBUTE]: this.workerBindingId,
        ...(this.enablementId === null
          ? {}
          : { [AGENT_ENABLEMENT_ATTRIBUTE]: this.enablementId }),
        ...promptAttributes(this.promptOf()),
      },
    });
    this.reply = null;
    this.replyEntryId = null;
    assert.ok(this.turn);
  }

  private messageEnded(event: MessageEndEvent): void {
    if (this.turn === null || event.role !== AgentMessageRole.Assistant) return;
    this.replyEntryId = event.entryId;
  }

  private toolStarted(event: ToolStartEvent): void {
    assert.ok(this.tools.size <= TOOLS_OPEN_MAX);
    if (this.turn === null || !event.toolCallId) return;
    assert.ok(this.turn);
    this.tools.set(event.toolCallId, {
      started: Date.now(),
      span: this.spans.start({
        key: `tool:${this.turn}:${event.toolCallId}`,
        operation: SpanOperation.Tool,
        parent: this.turn,
        attributes: {
          "gen_ai.operation.name": TOOL_OPERATION,
          "gen_ai.conversation.id": this.sessionId,
          "gen_ai.tool.name": event.name,
          "gen_ai.tool.call.id": event.toolCallId,
          [SESSION_ENTRY_ATTRIBUTE]: event.entryId,
        },
      }),
    });
  }

  private toolEnded(event: ToolEndEvent): void {
    assert.ok(this.tools.size <= TOOLS_OPEN_MAX);
    const tool = this.tools.get(event.toolCallId);
    if (!tool) return;
    assert.ok(tool.span);
    this.tools.delete(event.toolCallId);
    this.spans.end(tool.span, {
      status: event.isError ? SpanStatus.Error : SpanStatus.Ok,
      attributes: {
        "kanthord.tool.outcome": event.isError
          ? ToolOutcome.Error
          : ToolOutcome.Ok,
        "kanthord.tool.duration_ms": Date.now() - tool.started,
        ...(event.isError ? { "error.type": AgentErrorType.ToolError } : {}),
      },
    });
  }

  private turnEnded(event: TurnEndEvent): void {
    const ended = this.turn;
    if (ended === null) return;
    const { reply, replyEntryId } = this;
    this.turn = null;
    this.reply = null;
    this.replyEntryId = null;
    this.spans.end(ended, {
      status:
        event.stopReason === ERROR_STOP ? SpanStatus.Error : SpanStatus.Ok,
      attributes: reply === null ? {} : turnAttributes(reply, replyEntryId),
    });
  }
}

export interface AgentTrace {
  observe(event: AgentEvent): void;
  stop(): number;
}

export function traceAgent(
  spans: SpanRecorder,
  agent: TracedAgent,
  tracing: AgentTracing,
): AgentTrace {
  assert.ok(agent.agent_name);
  const tracer = new AgentTracer(spans, agent, tracing);
  let stopped = false;
  return {
    observe(event) {
      if (stopped) return;
      try {
        tracer.observe(event);
      } catch {
        spans.fault();
      }
    },
    stop() {
      if (stopped) return tracer.sentCount();
      stopped = true;
      try {
        tracer.stop();
      } catch {
        spans.fault();
      }
      return tracer.sentCount();
    },
  };
}
