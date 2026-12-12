import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { InitializeResult, ListToolsResult } from "@modelcontextprotocol/server";

type ToolReply = { isError: boolean; content: { type: "text"; text: string }[] };

const workspaceId = "6d38dd4e-781f-4ca0-8ee4-cf671721656b";
const broadcastId = "0b2c1c9e-2e0e-4a86-8e55-6b1f3c9f0a11";
const duplicated = { id: "9a0f7f2c-6e3b-4f3d-9f5d-3a3a2e0a9c11", name: "Next week", scheduleCopiedFrom: "Week 1" };

const document = {
  paths: {
    "/api/admin/broadcasts/duplicate": { post: {
      description: "Duplicate a broadcast",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: false, required: ["workspaceId", "broadcastId"],
        properties: { workspaceId: { type: "string" }, broadcastId: { type: "string" }, name: { type: "string" } },
      } } } },
    } },
    "/api/admin/broadcasts/separate-template": { post: {
      description: "Separate a broadcast template",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: false, required: ["workspaceId", "broadcastId"],
        properties: { workspaceId: { type: "string" }, broadcastId: { type: "string" } },
      } } } },
    } },
  },
};

test("MCP consumer duplicates a broadcast and separates its template inside the fixed workspace", async () => {
  const received: { url: string; body: Record<string, unknown> }[] = [];
  const api = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer test-private-key");
    assert.equal(request.headers["df-workspace-id"], workspaceId);
    response.setHeader("content-type", "application/json");
    if (request.url?.startsWith("/api/admin/openapi.json")) { response.end(JSON.stringify(document)); return; }
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      received.push({ url: request.url ?? "", body: JSON.parse(body) });
      if (request.url?.includes("/broadcasts/duplicate")) {
        response.end(JSON.stringify(duplicated));
        return;
      }
      response.statusCode = 400;
      response.end('{"type":"NoSharedTemplate","message":"Broadcast does not use a shared template"}');
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [require.resolve("../src/index")], { env: { ...process.env,
    DITTOFEED_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, DITTOFEED_WORKSPACE_ID: workspaceId,
    DITTOFEED_API_KEY: "test-private-key", DITTOFEED_MCP_SCOPES: "read,write" }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, (value: unknown) => void>();
  lines.on("line", (line) => {
    const value: unknown = JSON.parse(line);
    assert.ok(value && typeof value === "object" && "id" in value && typeof value.id === "number");
    if ("result" in value) pending.get(value.id)?.(value.result);
    else throw new Error("Unexpected MCP error response");
  });
  let id = 0;
  const rpc = <T,>(method: string, params?: object): Promise<T> => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 15_000);
    pending.set(requestId, (value) => {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve(value as T);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  try {
    await rpc<InitializeResult>("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "regression", version: "1" } });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const listed = await rpc<ListToolsResult>("tools/list");
    const duplicate = listed.tools.find((tool) => tool.description?.includes("POST /api/admin/broadcasts/duplicate"));
    const separate = listed.tools.find((tool) => tool.description?.includes("POST /api/admin/broadcasts/separate-template"));
    assert.ok(duplicate);
    assert.ok(separate);
    const copy = await rpc<ToolReply>("tools/call", { name: duplicate.name, arguments: { body: { broadcastId, name: "Next week" } } });
    assert.equal(copy.isError, false, copy.content[0]?.text);
    assert.deepEqual(JSON.parse(JSON.parse(copy.content[0]!.text).body), duplicated);
    assert.equal(received[0]?.body.workspaceId, workspaceId);
    assert.equal(received[0]?.body.broadcastId, broadcastId);
    const refused = await rpc<ToolReply>("tools/call", { name: separate.name, arguments: { body: { broadcastId } } });
    assert.equal(refused.isError, true);
    assert.equal(JSON.parse(refused.content[0]!.text).status, 400);
    assert.equal(received[1]?.body.workspaceId, workspaceId);
  } finally {
    lines.close(); child.kill(); api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  }
});
