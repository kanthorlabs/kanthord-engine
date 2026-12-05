import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { canonicalJSON } from "../../../kernel/json.ts";
import { Diagnostic } from "../../../kernel/errors.ts";
import { WorkerTool } from "../../../agent/catalog.ts";
import {
  type HostTools,
  LINK_UPDATE_LIMIT_DEFAULT,
  type LinkUpdatePageQuery,
  type LinkUpdateRead,
} from "../../contract.ts";
import { unusedHostTools } from "../test-support.ts";
import { linkUpdates } from "./link-updates.ts";

const WORKSPACE = "/workspace/execution";
const PAGE: LinkUpdateRead = { items: [], next_cursor: null, total: 0 };

function registered(list: HostTools["linkUpdateList"]) {
  const workspaces: string[] = [];
  const tools: ToolDefinition[] = [];
  const api = {
    registerTool: (tool: ToolDefinition) => void tools.push(tool),
  } as unknown as ExtensionAPI;
  const extension = linkUpdates((workspace) => {
    workspaces.push(workspace);
    return { ...unusedHostTools, linkUpdateList: list };
  }) as (pi: ExtensionAPI) => void;
  extension(api);
  const [tool] = tools;
  assert.ok(tool);
  const run = (params: { cursor?: string }) =>
    tool.execute("call", params, undefined, undefined, {
      cwd: WORKSPACE,
    } as never);
  return { tools, tool, run, workspaces };
}

test("linkUpdates registers only the tool link_update_list, and a call reads the page through the host tools of the session cwd", async () => {
  const reads: LinkUpdatePageQuery[] = [];
  const h = registered(async (page) => {
    reads.push(page);
    return PAGE;
  });
  assert.deepEqual(
    h.tools.map((tool) => tool.name),
    [WorkerTool.LinkUpdateList],
  );
  const answer = await h.run({ cursor: "next_token" });
  assert.deepEqual(h.workspaces, [WORKSPACE]);
  assert.deepEqual(reads, [
    { cursor: "next_token", limit: LINK_UPDATE_LIMIT_DEFAULT },
  ]);
  assert.deepEqual(answer.content, [
    { type: "text", text: canonicalJSON(PAGE) },
  ]);
});

test("linkUpdates turns a refused read into the tool error with its code and message", async () => {
  const refused = new Diagnostic(
    "mission.authorization.refused",
    "The facility refuses the operation.",
  );
  const h = registered(async () => {
    throw refused;
  });
  await assert.rejects(
    h.run({}),
    new RegExp(`${refused.code}: ${refused.message}`),
  );
});
