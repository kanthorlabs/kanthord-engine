import type { Writable } from "node:stream";
import type { MessagePort } from "node:worker_threads";
import type {
  PlacementStatus,
  PoolEntry,
  PoolInstance,
  PoolPlacement,
  RuntimeStoreInfo,
  RuntimeUsage,
  StopOrderEntry,
} from "../../worker/contract.ts";
import type { SlotControl } from "../worker/thread-data.ts";
import type { ToolSandbox } from "../../agent/agent-contract.ts";

export interface SlotEntry extends PoolEntry {
  readonly channel: MessagePort | null;
  readonly client_secret: string;
}

export interface SlotLaunch {
  readonly instance: PoolInstance;
  readonly entries: readonly SlotEntry[];
  readonly root: string;
  readonly output: Writable;
  readonly environment: NodeJS.ProcessEnv;
  readonly serverPlaces: ToolSandbox;
}

export interface SlotExit {
  readonly code: number;
  readonly error: Error | null;
}

export interface SlotInstance {
  control(kind: SlotControl["kind"]): void;
  bindings(entries: readonly SlotEntry[]): void;
  stopOrders(orders: readonly StopOrderEntry[]): void;
  terminate(): void;
  readonly exited: Promise<SlotExit>;
}

export interface SlotDriver {
  readonly placement: PoolPlacement;
  check(): Promise<PlacementStatus>;
  prepare(signal: AbortSignal): Promise<void>;
  removeVolume(instanceName: string): Promise<void>;
  sweepVolumes(
    archived: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<void>;
  launch(launch: SlotLaunch): SlotInstance;
  imageOf?(instanceName: string): string | null;
  runtimeUsage?(signal: AbortSignal): Promise<RuntimeUsage | null>;
  runtimeStore?(signal: AbortSignal): Promise<RuntimeStoreInfo | null>;
  removeImage?(reference: string): Promise<boolean>;
  stop?(): Promise<void>;
}
