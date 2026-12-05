import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { canonicalJSON } from "../../../kernel/json.ts";
import { Diagnostic } from "../../../kernel/errors.ts";
import { WorkerTool } from "../../../agent/catalog.ts";
import type { HostTools } from "../../contract.ts";
import { unusedHostTools } from "../test-support.ts";
import { executionEvidence } from "./execution-evidence.ts";

const WORKSPACE = "/workspace/execution";
const UPLOADED = {
  evidence_id: "evidence_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  asset_id: "evidence_asset_01ARZ3NDEKTSV4RRFFQ69G5FAA",
  uri: "s3://test-bucket/a.txt",
};

function registered(upload: HostTools["evidenceUpload"]) {
  const workspaces: string[] = [];
  const tools: ToolDefinition[] = [];
  const api = {
    registerTool: (tool: ToolDefinition) => void tools.push(tool),
  } as unknown as ExtensionAPI;
  const extension = executionEvidence((workspace) => {
    workspaces.push(workspace);
    return { ...unusedHostTools, evidenceUpload: upload };
  }) as (pi: ExtensionAPI) => void;
  extension(api);
  const [tool] = tools;
  assert.ok(tool);
  const run = (path: string) =>
    tool.execute("call", { path }, undefined, undefined, {
      cwd: WORKSPACE,
    } as never);
  return { tools, tool, run, workspaces };
}

test("executionEvidence registers only the tool evidence-upload, and a call uploads the path through the host tools of the session cwd", async () => {
  const paths: string[] = [];
  const h = registered(async (path) => {
    paths.push(path);
    return UPLOADED;
  });
  assert.deepEqual(
    h.tools.map((tool) => tool.name),
    [WorkerTool.EvidenceUpload],
  );
  const answer = await h.run("a.txt");
  assert.deepEqual(h.workspaces, [WORKSPACE]);
  assert.deepEqual(paths, ["a.txt"]);
  assert.deepEqual(answer.content, [
    { type: "text", text: canonicalJSON(UPLOADED) },
  ]);
  assert.deepEqual(answer.details, UPLOADED);
});

test("executionEvidence turns a refused upload into the tool error with its code and message", async () => {
  const refused = new Diagnostic(
    "worker.evidence_upload.path_refused",
    "The path leaves the workspace.",
  );
  const h = registered(async () => {
    throw refused;
  });
  await assert.rejects(
    h.run("../a.txt"),
    new RegExp(`${refused.code}: ${refused.message}`),
  );
});
