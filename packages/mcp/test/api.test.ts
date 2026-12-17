import assert from "node:assert/strict";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { once } from "node:events";
import type { InitializeResult, ListToolsResult, ReadResourceResult } from "@modelcontextprotocol/server";

type ToolReply = { isError: boolean; content: { type: "text"; text: string }[] };
import { API_OPERATION_SCOPES, requiredApiScopes } from "isomorphic-lib/src/apiOperations";
import {
  ConfigureEspAccountRequest,
  DnsApplyRequest,
  DnsConnectionDisconnectRequest,
  DnsConnectionRequest,
  DnsConnectionTestRequest,
  DnsConnectionUpdateRequest,
  DnsOauthStartRequest,
  DnsPlanRequest,
  ProviderSettingsApplyRequest,
  ProviderSettingsPlanRequest,
  ProviderWritesRequest,
  PublisherSettingsRequest,
  WebhookModePlanRequest,
  WebhookModeRequest,
} from "isomorphic-lib/src/publications";
import { ApiBridge, ApiDocument, BridgeConfig, createOperations, loadBridgeConfig } from "../src/api";

const workspaceId = "6d38dd4e-781f-4ca0-8ee4-cf671721656b";
const config: BridgeConfig = { baseUrl: new URL("http://127.0.0.1:3000"), workspaceId, apiKey: "test-private-key", scopes: ["read"] };
const document: ApiDocument = {
  paths: {
    "/api/admin/users/": { post: {
      description: "Query contacts", requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: false, required: ["workspaceId", "limit"],
        properties: { workspaceId: { type: "string" }, limit: { type: "integer", minimum: 1 }, filter: { $ref: "#/components/schemas/Filter" } },
      } } } },
    } },
    "/api/admin/segments/": { put: { requestBody: { required: true, content: { "application/json": { schema: {
      allOf: [
        { type: "object", required: ["workspaceId"], properties: { workspaceId: { type: "string" } } },
        { anyOf: [
          { type: "object", required: ["name"], properties: { name: { type: "string" } } },
          { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        ] },
      ],
    } } } } } },
    "/api/admin/users/v2": { delete: {} },
    "/api/admin/secrets/": { get: {} },
    "/api/admin/events/": { get: { parameters: [
      { name: "workspaceId", in: "query", required: true, schema: { type: "string" } },
      { name: "event", in: "query", schema: { type: "array", items: { type: "string" } } },
    ] } },
    "/api/admin/segments/upload-csv": { post: { parameters: [{ name: "df-segment-id", in: "header", required: true, schema: { type: "string" } }] } },
  },
  components: { schemas: {
    Filter: { type: "object", properties: { child: { $ref: "#/components/schemas/Filter" } } },
    Unused: { type: "string" },
  } },
};

function operation(path: string, scopes = config.scopes) {
  const value = [...createOperations(document, scopes).values()].find((item) => item.path === path);
  assert.ok(value, `Missing operation ${path}`);
  return value;
}

test("read-only keys can query POST contacts but cannot discover writes, deletion or secret access", () => {
  assert.deepEqual([...createOperations(document, ["read"]).values()].map((item) => item.path).sort(), ["/api/admin/events/", "/api/admin/users/"]);
  assert.equal(createOperations(document, ["sensitive"]).size, 0, "sensitive alone must not expose credentials");
});

test("JSON calls inject only the fixed workspace, retain recursive schema and reject invalid consumer input", async () => {
  let received: { url: URL; init: RequestInit } | undefined;
  const bridge = new ApiBridge(config, async (input, init) => {
    received = { url: new URL(String(input)), init: init! };
    return new Response('{"users":[],"nextCursor":"next"}', { headers: { "content-type": "application/json" } });
  });
  const query = operation("/api/admin/users/");
  assert.deepEqual(Object.keys(query.tool.inputSchema.$defs as object), ["Filter"]);
  const result = await bridge.invoke(query, { body: { limit: 3, filter: { child: {} } } });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).nextCursor, "next");
  assert.equal(new Headers(received!.init.headers).get("df-workspace-id"), workspaceId);
  assert.equal(new Headers(received!.init.headers).get("authorization"), `Bearer ${config.apiKey}`);
  assert.deepEqual(JSON.parse(String(received!.init.body)), { limit: 3, filter: { child: {} }, workspaceId });
  assert.equal(received!.init.redirect, "error");
  await assert.rejects(bridge.invoke(query, { body: { limit: 0 } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(query, { body: { limit: 3, workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  await assert.rejects(bridge.invoke(query, { headers: { authorization: "Bearer attacker" }, body: { limit: 3 } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(operation("/api/admin/segments/", ["write"]), { body: {} }), /not granted/);
});

test("union/intersection request bodies inject workspace without weakening consumer fields", async () => {
  const bridge = new ApiBridge({ ...config, scopes: ["write"] }, async (_input, init) => {
    assert.deepEqual(JSON.parse(String(init!.body)), { name: "Audience", workspaceId });
    return new Response('{"id":"segment-created"}', { headers: { "content-type": "application/json" } });
  });
  const upsert = operation("/api/admin/segments/", ["write"]);
  assert.equal((await bridge.invoke(upsert, { body: { name: "Audience" } })).status, 200);
  await assert.rejects(bridge.invoke(upsert, { body: {} }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(upsert, { body: { name: "Audience", workspaceId: "other" } }), /configured workspace/);
});

test("query arrays round-trip through API qs format and downloads are not coerced into JSON", async () => {
  const bridge = new ApiBridge(config, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("event[0]"), "DFEmailOpened");
    assert.equal(url.searchParams.get("event[1]"), "DFEmailClicked");
    assert.equal(url.searchParams.get("workspaceId"), workspaceId);
    return new Response("id,email\nu1,one@example.com\n", { headers: { "content-type": "text/csv" } });
  });
  const result = await bridge.invoke(operation("/api/admin/events/"), { query: { event: ["DFEmailOpened", "DFEmailClicked"] } });
  assert.equal(result.encoding, "utf8");
  assert.equal(result.body, "id,email\nu1,one@example.com\n");
});

test("multipart uploads accept declared application headers, never a caller-selected tenant or credential", async () => {
  const bridge = new ApiBridge({ ...config, scopes: ["write"] }, async (_input, init) => {
    const form = init!.body as FormData;
    const file = form.get("file") as File;
    assert.equal(await file.text(), "id\nu1\n");
    assert.equal(new Headers(init!.headers).get("df-segment-id"), "segment-1");
    assert.equal(new Headers(init!.headers).get("df-workspace-id"), workspaceId);
    return new Response(null, { status: 204 });
  });
  const upload = operation("/api/admin/segments/upload-csv", ["write"]);
  const input = { headers: { "df-segment-id": "segment-1" }, file: { filename: "contacts.csv", contentBase64: Buffer.from("id\nu1\n").toString("base64") } };
  assert.equal((await bridge.invoke(upload, input)).status, 204);
  await assert.rejects(bridge.invoke(upload, { ...input, headers: { ...input.headers, "df-workspace-id": "other" } }), /Invalid tool arguments/);
});

test("configured endpoint requires TLS off loopback and catalogs cannot select an arbitrary route", () => {
  const env = { DITTOFEED_API_URL: "http://example.com", DITTOFEED_WORKSPACE_ID: workspaceId, DITTOFEED_API_KEY: config.apiKey };
  assert.throws(() => loadBridgeConfig(env), /HTTPS/);
  assert.throws(() => loadBridgeConfig({ ...env, DITTOFEED_API_URL: "https://user:pass@example.com" }), /credentials/);
  assert.throws(() => createOperations({ paths: { "https://attacker.test/": { get: {} } } }, ["read"]), /outside the machine API/);
  assert.throws(() => createOperations({ paths: { "/api/admin/../public/": { get: {} } } }, ["read"]), /outside the machine API/);
});

test("redirects cannot forward the bearer key to a second server", async () => {
  let leaked = false;
  const destination = createServer((_request, response) => { leaked = true; response.end("unexpected"); });
  await new Promise<void>((resolve) => destination.listen(0, "127.0.0.1", resolve));
  const origin = createServer((_request, response) => { response.writeHead(307, { location: `http://127.0.0.1:${(destination.address() as AddressInfo).port}/` }); response.end(); });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  try {
    const bridge = new ApiBridge({ ...config, baseUrl: new URL(`http://127.0.0.1:${(origin.address() as AddressInfo).port}`) });
    await assert.rejects(bridge.discover());
    assert.equal(leaked, false);
  } finally { origin.closeAllConnections(); destination.closeAllConnections(); await Promise.all([new Promise<void>((resolve) => origin.close(() => resolve())), new Promise<void>((resolve) => destination.close(() => resolve()))]); }
});

test("real stdio MCP initialization, typed tool call, API failure and contract resource", async () => {
  const api = createServer((request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${config.apiKey}`);
    assert.equal(request.headers["df-workspace-id"], workspaceId);
    response.setHeader("content-type", "application/json");
    if (request.url?.startsWith("/api/admin/openapi.json")) { response.end(JSON.stringify(document)); return; }
    if (request.method === "POST" && request.url?.startsWith("/api/admin/users/")) {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        assert.equal(JSON.parse(body).workspaceId, workspaceId);
        response.end('{"users":[{"id":"contact-1"}]}');
      });
      return;
    }
    response.statusCode = 401;
    response.end('{"message":"revoked"}');
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [require.resolve("../src/index")], { env: { ...process.env,
    DITTOFEED_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, DITTOFEED_WORKSPACE_ID: workspaceId,
    DITTOFEED_API_KEY: config.apiKey, DITTOFEED_MCP_SCOPES: "read" }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, (value: unknown) => void>();
  lines.on("line", (line) => {
    const value: unknown = JSON.parse(line);
    assert.ok(value && typeof value === "object" && "id" in value && typeof value.id === "number");
    if ("result" in value) pending.get(value.id)?.(value.result);
    else throw new Error("Unexpected MCP error response");
  });
  let id = 0;
  // Node 20 support precludes Promise.withResolvers. This deadline bounds real child-process I/O, not a timing assertion.
  const rpc = <T,>(method: string, params?: object): Promise<T> => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 15_000);
    pending.set(requestId, (value) => {
      clearTimeout(timer);
      pending.delete(requestId);
      // The protocol operation fixes T; assertions below verify the returned consumer contract.
      resolve(value as T);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  try {
    const initialize = await rpc<InitializeResult>("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "regression", version: "1" } });
    assert.equal(initialize.serverInfo.name, "ronin-dittofeed");
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const listed = await rpc<ListToolsResult>("tools/list");
    const query = listed.tools.find((tool) => tool.description?.includes("POST /api/admin/users/"));
    assert.ok(query);
    const success = await rpc<ToolReply>("tools/call", { name: query.name, arguments: { body: { limit: 1 } } });
    assert.equal(success.isError, false);
    assert.equal(JSON.parse(JSON.parse(success.content[0]!.text).body).users[0].id, "contact-1");
    const events = listed.tools.find((tool) => tool.description?.includes("GET /api/admin/events/"));
    assert.ok(events);
    const revoked = await rpc<ToolReply>("tools/call", { name: events.name, arguments: {} });
    assert.equal(revoked.isError, true);
    assert.equal(JSON.parse(revoked.content[0]!.text).status, 401);
    const resource = await rpc<ReadResourceResult>("resources/read", { uri: "dittofeed://api/openapi" });
    const contract = resource.contents[0];
    assert.ok(contract && "text" in contract);
    assert.ok(JSON.parse(contract.text).paths["/api/admin/users/"]);
    const denied = await rpc<ToolReply>("tools/call", { name: "unknown", arguments: {} });
    assert.equal(denied.isError, true);
  } finally {
    lines.close(); child.kill(); api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  }
});

test("publisher tools scope native operations only to server-verified child newsletters", async () => {
  const childId = "7bb3105f-5dcf-4d49-a2e2-3585b5795261";
  const foreignId = "73dd2ee3-d001-4b36-b4cb-66b16f079747";
  const nativeCalls: { workspace: string | undefined; body: Record<string, unknown> }[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/api/admin/publications/context") {
      const requested = url.searchParams.get("workspaceId");
      assert.equal(request.headers["df-workspace-id"], requested);
      response.end(JSON.stringify({ data: { workspaceId: requested, publisherId: requested === childId ? workspaceId : foreignId } }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    nativeCalls.push({ workspace: request.headers["df-workspace-id"] as string | undefined, body: JSON.parse(raw) });
    assert.equal(request.headers.authorization, `Bearer ${config.apiKey}`);
    assert.equal(url.searchParams.get("workspaceId"), childId);
    response.end(JSON.stringify({ users: [{ id: "independent-child-contact" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address() as AddressInfo;
    const bridge = new ApiBridge({ ...config, baseUrl: new URL(`http://127.0.0.1:${address.port}`) });
    const query = operation("/api/admin/users/");
    const result = await bridge.invoke(query, { newsletterId: childId, body: { limit: 3 } });
    assert.equal(result.status, 200);
    assert.deepEqual(nativeCalls, [{ workspace: childId, body: { limit: 3, workspaceId: childId } }]);
    await assert.rejects(bridge.invoke(query, { newsletterId: foreignId, body: { limit: 3 } }), /not an authorized direct child/);
    assert.equal(nativeCalls.length, 1, "foreign scope must not execute the native operation");
    const childConfigured = new ApiBridge({ ...config, workspaceId: childId, baseUrl: new URL(`http://127.0.0.1:${address.port}`) });
    await assert.rejects(childConfigured.invoke(query, { newsletterId: childId, body: { limit: 3 } }), /not an authorized direct child/);
    assert.equal(nativeCalls.length, 1, "a child-bound process must not inherit a publisher-bound process's selectors");
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

test("publisher management operations cannot be redirected into a newsletter", async () => {
  const catalog: ApiDocument = { paths: { "/api/admin/publications/": { get: {} } } };
  const management = [...createOperations(catalog, ["read"]).values()][0]!;
  const bridge = new ApiBridge(config, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(bridge.invoke(management, { newsletterId: "7bb3105f-5dcf-4d49-a2e2-3585b5795261" }), /Invalid tool arguments/);
});

const heldPath = "/api/admin/publications/held-mailboxes";
const heldAction = { post: { requestBody: { required: true, content: { "application/json": { schema: {
  type: "object", additionalProperties: false, required: ["workspaceId", "receiptId"],
  properties: { workspaceId: { type: "string" }, receiptId: { type: "string" } },
} } } } } };
const heldDocument: ApiDocument = { paths: {
  [heldPath]: { get: { parameters: [{ name: "workspaceId", in: "query", required: true, schema: { type: "string" } }] } },
  [`${heldPath}/release`]: heldAction,
  [`${heldPath}/suppress`]: heldAction,
  [`${heldPath}/settings`]: {
    get: { parameters: [{ name: "workspaceId", in: "query", required: true, schema: { type: "string" } }] },
    put: { requestBody: { required: true, content: { "application/json": { schema: {
      type: "object", additionalProperties: false, required: ["workspaceId", "mode", "afterHours"],
      properties: {
        workspaceId: { type: "string" },
        mode: { anyOf: [{ type: "string", enum: ["off", "suppress", "release"] }, { type: "null" }] },
        afterHours: { anyOf: [{ type: "integer", minimum: 1, maximum: 720 }, { type: "null" }] },
      },
    } } } } },
  },
} };

test("held mailbox tools follow the independent read and destructive grants and send workspace-scoped bodies", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(heldDocument, scopes).values()].map((item) => `${item.method} ${item.path.slice(heldPath.length)}`).sort();
  assert.deepEqual(listed(["read"]), ["GET ", "GET /settings"]);
  assert.deepEqual(listed(["write", "sensitive"]), []);
  assert.deepEqual(listed(["destructive"]), ["POST /release", "POST /suppress", "PUT /settings"]);
  const calls: { method: string; path: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: ["destructive"] }, async (input, init) => {
    calls.push({ method: init!.method!, path: new URL(String(input)).pathname, body: JSON.parse(String(init!.body)) });
    return new Response('{"data":{"resolution":"released"}}', { headers: { "content-type": "application/json" } });
  });
  const find = (suffix: string) => {
    const value = [...createOperations(heldDocument, ["destructive"]).values()].find((item) => item.path === `${heldPath}${suffix}`);
    assert.ok(value);
    return value;
  };
  const receiptId = "0f6a4a5e-0b7e-4b8e-9a43-1b1f2c5a7d10";
  assert.equal((await bridge.invoke(find("/release"), { body: { receiptId } })).status, 200);
  assert.equal((await bridge.invoke(find("/settings"), { body: { mode: "suppress", afterHours: 24 } })).status, 200);
  assert.deepEqual(calls, [
    { method: "POST", path: `${heldPath}/release`, body: { receiptId, workspaceId } },
    { method: "PUT", path: `${heldPath}/settings`, body: { mode: "suppress", afterHours: 24, workspaceId } },
  ]);
  await assert.rejects(bridge.invoke(find("/settings"), { body: { mode: "suppress", afterHours: 0 } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("/release"), { body: { receiptId, workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  const readOnly = new ApiBridge(config, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(readOnly.invoke(find("/release"), { body: { receiptId } }), /not granted/);
  assert.equal(calls.length, 2);
});

const historyPath = "/api/admin/publications/history";
const historyDocument: ApiDocument = { paths: {
  [historyPath]: { get: { parameters: ["workspaceId", "newsletterId", "action", "before", "limit"].map((name) => ({
    name, in: "query", required: name === "workspaceId", schema: name === "limit" ? { type: "integer", minimum: 1, maximum: 100 } : { type: "string" },
  })) } },
} };

test("history tool needs the read grant and sends filters under the configured workspace", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) => [...createOperations(historyDocument, scopes).values()].map((item) => item.path);
  assert.deepEqual(listed(["read"]), [historyPath]);
  assert.deepEqual(listed(["write", "sensitive", "destructive"]), []);
  const urls: URL[] = [];
  const bridge = new ApiBridge(config, async (input) => {
    urls.push(new URL(String(input)));
    return new Response('{"data":{"items":[],"nextCursor":null}}', { headers: { "content-type": "application/json" } });
  });
  const operation = [...createOperations(historyDocument, ["read"]).values()][0]!;
  const newsletterId = "7bb3105f-5dcf-4d49-a2e2-3585b5795261";
  assert.equal((await bridge.invoke(operation, { query: { newsletterId, action: "held_mailbox", limit: 10 } })).status, 200);
  assert.equal(urls.length, 1);
  assert.deepEqual(Object.fromEntries(urls[0]!.searchParams), { workspaceId, newsletterId, action: "held_mailbox", limit: "10" });
  await assert.rejects(bridge.invoke(operation, { query: { limit: 101 } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(operation, { query: { workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  assert.equal(urls.length, 1);
});

const routingPath = "/api/admin/publications/infrastructure/routing";
const laneSchema = { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["automatic", "pool", "ip"] }, poolId: { type: "string" }, ipId: { type: "string" } } };
const routingDocument: ApiDocument = { paths: {
  [routingPath]: {
    get: { parameters: ["workspaceId", "newsletterId"].map((name) => ({ name, in: "query", required: name === "workspaceId", schema: { type: "string" } })) },
    put: { requestBody: { required: true, content: { "application/json": { schema: {
      type: "object", additionalProperties: false, required: ["workspaceId", "entries"],
      properties: {
        workspaceId: { type: "string" },
        newsletterId: { type: "string" },
        replaceInherited: { type: "boolean" },
        entries: { type: "array", maxItems: 50, items: {
          type: "object", additionalProperties: false, required: ["accountId", "lane"],
          properties: {
            accountId: { type: "string" }, lane: laneSchema,
            weight: { type: "integer", minimum: 1, maximum: 1000 },
            state: { type: "string", enum: ["include", "exclude"] },
          },
        } },
      },
    } } } } },
  },
  [`${routingPath}/preview`]: { post: { requestBody: { required: true, content: { "application/json": { schema: {
    type: "object", additionalProperties: false, required: ["workspaceId", "newsletterId"],
    properties: { workspaceId: { type: "string" }, newsletterId: { type: "string" }, mailbox: { type: "string" }, mailboxHash: { type: "string", pattern: "^[0-9a-fA-F]{64}$" } },
  } } } } } },
  [`${routingPath}/fairness`]: { put: { requestBody: { required: true, content: { "application/json": { schema: {
    type: "object", additionalProperties: false, required: ["workspaceId"],
    properties: {
      workspaceId: { type: "string" },
      enabled: { type: "boolean" },
      share: { type: "integer", minimum: 1, maximum: 100 },
      priority: { type: "integer", minimum: 0, maximum: 100 },
    },
  } } } } } },
} };

test("routing tools follow the independent read and write grants and send workspace-scoped bodies", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(routingDocument, scopes).values()].map((item) => `${item.method} ${item.path.slice(routingPath.length)}`).sort();
  assert.deepEqual(listed(["read"]), ["GET ", "POST /preview"]);
  assert.deepEqual(listed(["write"]), ["PUT ", "PUT /fairness"]);
  assert.deepEqual(listed(["sensitive", "destructive"]), []);
  const calls: { method: string; path: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: ["read", "write"] }, async (input, init) => {
    calls.push({ method: init!.method!, path: new URL(String(input)).pathname, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{"revision":1,"changed":true}}', { headers: { "content-type": "application/json" } });
  });
  const find = (method: string, suffix: string) => {
    const value = [...createOperations(routingDocument, ["read", "write"]).values()].find((item) => item.method === method && item.path === `${routingPath}${suffix}`);
    assert.ok(value);
    return value;
  };
  const accountId = "0f6a4a5e-0b7e-4b8e-9a43-1b1f2c5a7d10";
  const newsletterId = "7bb3105f-5dcf-4d49-a2e2-3585b5795261";
  const entries = [{ accountId, lane: { mode: "automatic" }, weight: 3 }];
  assert.equal((await bridge.invoke(find("PUT", ""), { body: { entries } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", ""), { body: { newsletterId, replaceInherited: true, entries: [{ accountId, lane: { mode: "automatic" }, state: "exclude" }] } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/preview"), { body: { newsletterId, mailbox: "reader@example.com" } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/fairness"), { body: { enabled: true, share: 50, priority: 10 } })).status, 200);
  assert.deepEqual(calls.map((call) => [call.method, call.path.slice(routingPath.length)]), [["PUT", ""], ["PUT", ""], ["POST", "/preview"], ["PUT", "/fairness"]]);
  assert.deepEqual(calls[0]!.body, { entries, workspaceId });
  assert.deepEqual(calls[3]!.body, { enabled: true, share: 50, priority: 10, workspaceId });
  await assert.rejects(bridge.invoke(find("PUT", ""), { body: { entries: [{ accountId, lane: { mode: "automatic" }, weight: 0 }] } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", "/fairness"), { body: { enabled: true, share: 101, priority: 10 } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("POST", "/preview"), { body: { newsletterId, mailboxHash: "short" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", ""), { body: { workspaceId: "other", entries } }), /Invalid tool arguments|configured workspace/);
  const readOnly = new ApiBridge(config, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(readOnly.invoke(find("PUT", ""), { body: { entries } }), /not granted/);
  assert.equal(calls.length, 4);
});

const fleetBase = "/api/admin/publications/infrastructure";
const fleetDocument: ApiDocument = { paths: {
  [`${fleetBase}/fleet`]: { get: { parameters: [{ name: "workspaceId", in: "query", required: true, schema: { type: "string" } }] } },
  [`${fleetBase}/accounts/state`]: { put: { requestBody: { required: true, content: { "application/json": { schema: {
    type: "object", additionalProperties: false, required: ["workspaceId", "accountId", "state"],
    properties: {
      workspaceId: { type: "string" }, accountId: { type: "string" },
      state: { type: "string", enum: ["active", "paused", "draining", "retired"] },
      reason: { type: "string", maxLength: 200 },
    },
  } } } } } },
  [`${fleetBase}/fleet/state`]: { put: { requestBody: { required: true, content: { "application/json": { schema: {
    type: "object", additionalProperties: false, required: ["workspaceId", "action"],
    properties: { workspaceId: { type: "string" }, action: { type: "string", enum: ["pause_all", "resume_all"] }, reason: { type: "string", maxLength: 200 } },
  } } } } } },
} };

test("fleet tools list with the read grant and change truck state only with the write grant", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(fleetDocument, scopes).values()].map((item) => `${item.method} ${item.path.slice(fleetBase.length)}`).sort();
  assert.deepEqual(listed(["read"]), ["GET /fleet"]);
  assert.deepEqual(listed(["write"]), ["PUT /accounts/state", "PUT /fleet/state"]);
  assert.deepEqual(listed(["sensitive", "destructive"]), []);
  const calls: { method: string; path: string; search: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: ["read", "write"] }, async (input, init) => {
    const url = new URL(String(input));
    calls.push({ method: init!.method!, path: url.pathname, search: url.search, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{}}', { headers: { "content-type": "application/json" } });
  });
  const find = (method: string, suffix: string) => {
    const value = [...createOperations(fleetDocument, ["read", "write"]).values()].find((item) => item.method === method && item.path === `${fleetBase}${suffix}`);
    assert.ok(value);
    return value;
  };
  const accountId = "0f6a4a5e-0b7e-4b8e-9a43-1b1f2c5a7d10";
  assert.equal((await bridge.invoke(find("GET", "/fleet"), {})).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/accounts/state"), { body: { accountId, state: "draining", reason: "rotation" } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/fleet/state"), { body: { action: "pause_all" } })).status, 200);
  assert.equal(new URLSearchParams(calls[0]!.search).get("workspaceId"), workspaceId);
  assert.deepEqual(calls[1]!.body, { accountId, state: "draining", reason: "rotation", workspaceId });
  assert.deepEqual(calls[2]!.body, { action: "pause_all", workspaceId });
  await assert.rejects(bridge.invoke(find("PUT", "/accounts/state"), { body: { accountId, state: "exploded" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", "/fleet/state"), { body: { action: "pause_all", workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  const readOnly = new ApiBridge(config, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(readOnly.invoke(find("PUT", "/fleet/state"), { body: { action: "pause_all" } }), /not granted/);
  assert.equal(calls.length, 3);
});

const capacityDocument: ApiDocument = { paths: {
  [`${fleetBase}/capacity/scopes`]: {
    get: { parameters: [
      { name: "workspaceId", in: "query", required: true, schema: { type: "string" } },
      { name: "accountId", in: "query", required: false, schema: { type: "string" } },
    ] },
    put: { requestBody: { required: true, content: { "application/json": { schema: {
      type: "object", additionalProperties: false, required: ["workspaceId", "accountId", "scopeKind", "hourlyLimit", "dailyLimit"],
      properties: {
        workspaceId: { type: "string" }, accountId: { type: "string" },
        scopeKind: { type: "string", enum: ["account", "domain"] },
        scopeKey: { type: "string", minLength: 1, maxLength: 253 },
        status: { type: "string", enum: ["active", "paused"] },
        hourlyLimit: { type: "integer", minimum: 1 }, dailyLimit: { type: "integer", minimum: 1 },
      },
    } } } } },
  },
} };

test("capacity scope tools list with the read grant and change policies only with the write grant", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(capacityDocument, scopes).values()].map((item) => `${item.method} ${item.path.slice(fleetBase.length)}`).sort();
  assert.deepEqual(listed(["read"]), ["GET /capacity/scopes"]);
  assert.deepEqual(listed(["write"]), ["PUT /capacity/scopes"]);
  assert.deepEqual(listed(["sensitive", "destructive"]), []);
  const calls: { method: string; search: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: ["read", "write"] }, async (input, init) => {
    const url = new URL(String(input));
    calls.push({ method: init!.method!, search: url.search, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{}}', { headers: { "content-type": "application/json" } });
  });
  const find = (method: string) => {
    const value = [...createOperations(capacityDocument, ["read", "write"]).values()].find((item) => item.method === method);
    assert.ok(value);
    return value;
  };
  const accountId = "0f6a4a5e-0b7e-4b8e-9a43-1b1f2c5a7d10";
  assert.equal((await bridge.invoke(find("GET"), { query: { accountId } })).status, 200);
  const policy = { accountId, scopeKind: "domain", scopeKey: "example.com", status: "active", hourlyLimit: 50, dailyLimit: 500 };
  assert.equal((await bridge.invoke(find("PUT"), { body: policy })).status, 200);
  assert.equal(new URLSearchParams(calls[0]!.search).get("workspaceId"), workspaceId);
  assert.equal(new URLSearchParams(calls[0]!.search).get("accountId"), accountId);
  assert.deepEqual(calls[1]!.body, { ...policy, workspaceId });
  await assert.rejects(bridge.invoke(find("PUT"), { body: { ...policy, scopeKind: "pool" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT"), { body: { ...policy, workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  const readOnly = new ApiBridge(config, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(readOnly.invoke(find("PUT"), { body: policy }), /not granted/);
  assert.equal(calls.length, 2);
});

const matrixDocument: ApiDocument = { paths: {
  [`${fleetBase}/domains/matrix`]: { get: { parameters: [{ name: "workspaceId", in: "query", required: true, schema: { type: "string" } }] } },
  [`${fleetBase}/routing/eligibility`]: { get: { parameters: [
    { name: "workspaceId", in: "query", required: true, schema: { type: "string" } },
    { name: "newsletterId", in: "query", required: true, schema: { type: "string" } },
    { name: "senderDomain", in: "query", required: false, schema: { type: "string" } },
  ] } },
  "/api/admin/publications/delivery-health": { get: { parameters: [
    { name: "workspaceId", in: "query", required: true, schema: { type: "string" } },
    { name: "accountId", in: "query", required: false, schema: { type: "string" } },
    { name: "periodStart", in: "query", required: false, schema: { type: "string", format: "date-time" } },
    { name: "periodEnd", in: "query", required: false, schema: { type: "string", format: "date-time" } },
    { name: "includeTrucks", in: "query", required: false, schema: { type: "boolean" } },
  ] } },
} };

test("domain matrix, eligibility and per-account report tools are read-only and keep the configured workspace", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(matrixDocument, scopes).values()].map((item) => item.path).sort();
  assert.deepEqual(listed(["read"]), [
    "/api/admin/publications/delivery-health",
    `${fleetBase}/domains/matrix`,
    `${fleetBase}/routing/eligibility`,
  ]);
  assert.deepEqual(listed(["write", "sensitive", "destructive"]), []);
  const calls: { path: string; search: string }[] = [];
  const bridge = new ApiBridge(config, async (input) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, search: url.search });
    return new Response('{"data":{}}', { headers: { "content-type": "application/json" } });
  });
  const find = (suffix: string) => {
    const value = [...createOperations(matrixDocument, ["read"]).values()].find((item) => item.path.endsWith(suffix));
    assert.ok(value);
    return value;
  };
  const newsletterId = "7bb3105f-5dcf-4d49-a2e2-3585b5795261";
  assert.equal((await bridge.invoke(find("/domains/matrix"), {})).status, 200);
  assert.equal((await bridge.invoke(find("/routing/eligibility"), { query: { newsletterId, senderDomain: "example.com" } })).status, 200);
  assert.equal((await bridge.invoke(find("/delivery-health"), { query: { periodStart: "2026-12-01T00:00:00.000Z", periodEnd: "2026-12-08T00:00:00.000Z", includeTrucks: true } })).status, 200);
  assert.equal(new URLSearchParams(calls[0]!.search).get("workspaceId"), workspaceId);
  assert.equal(new URLSearchParams(calls[1]!.search).get("newsletterId"), newsletterId);
  assert.equal(new URLSearchParams(calls[1]!.search).get("senderDomain"), "example.com");
  assert.equal(new URLSearchParams(calls[2]!.search).get("periodStart"), "2026-12-01T00:00:00.000Z");
  assert.equal(new URLSearchParams(calls[2]!.search).get("includeTrucks"), "true");
  assert.equal(new URLSearchParams(calls[2]!.search).get("workspaceId"), workspaceId);
  await assert.rejects(bridge.invoke(find("/routing/eligibility"), { query: { senderDomain: "example.com" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("/domains/matrix"), { query: { workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  assert.equal(calls.length, 3);
});

const accountsPath = `${fleetBase}/accounts`;
const accountsDocument: ApiDocument = { paths: {
  [accountsPath]: { put: { requestBody: { required: true, content: { "application/json": { schema: JSON.parse(JSON.stringify(ConfigureEspAccountRequest)) } } } } },
} };

test("ESP account upsert needs every independent grant, accepts a Telnyx body and rejects the other provider's fields", async () => {
  assert.deepEqual([...requiredApiScopes("PUT", accountsPath)].sort(), [...API_OPERATION_SCOPES].sort());
  for (const scopes of [["write"], ["read", "write", "sensitive"]] as BridgeConfig["scopes"][]) {
    assert.equal(createOperations(accountsDocument, scopes).size, 0, `${scopes.join(",")} must not discover the upsert`);
  }
  const full = [...API_OPERATION_SCOPES] as BridgeConfig["scopes"];
  const operations = [...createOperations(accountsDocument, full).values()];
  assert.equal(operations.length, 1);
  const upsert = operations[0]!;
  const calls: { method: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: full }, async (_input, init) => {
    calls.push({ method: init!.method!, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{}}', { headers: { "content-type": "application/json" } });
  });
  const publicKey = "A".repeat(43) + "=";
  const telnyx = { name: "Telnyx", provider: "Telnyx", apiKey: "runtime-secret", webhookPublicKey: publicKey, sandboxMode: true, callbackBaseUrl: "https://df.example.com", senderDomains: ["news.example.com"] };
  assert.equal((await bridge.invoke(upsert, { body: telnyx })).status, 200);
  assert.deepEqual(calls[0]!.body, { ...telnyx, workspaceId });
  const sendgrid = { name: "SendGrid", provider: "SendGrid", managementApiKey: "SG.a.b" };
  assert.equal((await bridge.invoke(upsert, { body: sendgrid })).status, 200);
  await assert.rejects(bridge.invoke(upsert, { body: { ...telnyx, region: "eu" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(upsert, { body: { ...telnyx, username: "subuser" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(upsert, { body: { ...sendgrid, sandboxMode: true } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(upsert, { body: { ...telnyx, webhookPublicKey: "short" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(upsert, { body: { ...telnyx, workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  const partial = new ApiBridge({ ...config, scopes: ["read", "write", "sensitive"] }, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(partial.invoke(upsert, { body: telnyx }), /not granted/);
  assert.equal(calls.length, 2);
});

test("ESP account upsert round trips the Telnyx trial flag and rejects it for SendGrid or as a non-boolean", async () => {
  const full = [...API_OPERATION_SCOPES] as BridgeConfig["scopes"];
  const upsert = [...createOperations(accountsDocument, full).values()][0]!;
  const calls: { body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: full }, async (_input, init) => {
    calls.push({ body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{"trialAccount":true}}', { headers: { "content-type": "application/json" } });
  });
  const publicKey = "A".repeat(43) + "=";
  const telnyx = { name: "Telnyx", provider: "Telnyx", apiKey: "runtime-secret", webhookPublicKey: publicKey, sandboxMode: false };
  for (const trialAccount of [true, false]) {
    const response = await bridge.invoke(upsert, { body: { ...telnyx, trialAccount } });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.at(-1)!.body, { ...telnyx, trialAccount, workspaceId });
  }
  const sendgrid = { name: "SendGrid", provider: "SendGrid", managementApiKey: "SG.a.b" };
  await assert.rejects(bridge.invoke(upsert, { body: { ...sendgrid, trialAccount: true } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(upsert, { body: { ...telnyx, trialAccount: "yes" } }), /Invalid tool arguments/);
  assert.equal(calls.length, 2);
});

const queryParameters = (...names: string[]) => names.map((name) => ({ name, in: "query", required: name !== "scopeKey", schema: { type: "string" } }));
const settingsBody = (schema: unknown) => ({ requestBody: { required: true, content: { "application/json": { schema: JSON.parse(JSON.stringify(schema)) } } } });
const providerDocument: ApiDocument = { paths: {
  [`${fleetBase}/accounts/settings`]: {
    get: { parameters: queryParameters("workspaceId", "accountId") },
    put: settingsBody(ProviderSettingsApplyRequest),
  },
  [`${fleetBase}/accounts/settings/plan`]: { post: settingsBody(ProviderSettingsPlanRequest) },
  [`${fleetBase}/accounts/provider-writes`]: { put: settingsBody(ProviderWritesRequest) },
  [`${fleetBase}/accounts/webhook-mode/plan`]: { post: settingsBody(WebhookModePlanRequest) },
  [`${fleetBase}/accounts/webhook-mode`]: { put: settingsBody(WebhookModeRequest) },
  [`${fleetBase}/publisher-settings`]: {
    get: { parameters: queryParameters("workspaceId") },
    put: settingsBody(PublisherSettingsRequest),
  },
  [`${fleetBase}/capacity/scopes`]: { delete: { parameters: queryParameters("workspaceId", "accountId", "scopeKind", "scopeKey") } },
} };

test("provider settings tools plan with the read grant, change with every grant and delete policies with the destructive grant", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(providerDocument, scopes).values()].map((item) => `${item.method} ${item.path.slice(fleetBase.length)}`).sort();
  assert.deepEqual(listed(["read"]), [
    "GET /accounts/settings", "GET /publisher-settings", "POST /accounts/settings/plan", "POST /accounts/webhook-mode/plan",
  ]);
  assert.deepEqual(listed(["destructive"]), ["DELETE /capacity/scopes"]);
  for (const scopes of [["write"], ["read", "write", "sensitive"], ["write", "destructive", "sensitive"]] as BridgeConfig["scopes"][])
    assert.equal(listed(scopes).some((name) => name.startsWith("PUT ")), false, `${scopes.join(",")} must not discover the changing routes`);
  const full = [...API_OPERATION_SCOPES] as BridgeConfig["scopes"];
  assert.deepEqual(listed(full).filter((name) => name.startsWith("PUT ")), [
    "PUT /accounts/provider-writes", "PUT /accounts/settings", "PUT /accounts/webhook-mode", "PUT /publisher-settings",
  ]);
  const calls: { method: string; search: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: full }, async (input, init) => {
    calls.push({ method: init!.method!, search: new URL(String(input)).search, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{}}', { headers: { "content-type": "application/json" } });
  });
  const find = (method: string, suffix: string) => {
    const value = [...createOperations(providerDocument, full).values()].find((item) => item.method === method && item.path === `${fleetBase}${suffix}`);
    assert.ok(value);
    return value;
  };
  const accountId = "0f6a4a5e-0b7e-4b8e-9a43-1b1f2c5a7d10";
  const planHash = "a".repeat(64);
  const changes = [{ group: "tracking", item: "open", field: "enabled", value: true }];
  assert.equal((await bridge.invoke(find("GET", "/accounts/settings"), { query: { accountId } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/accounts/settings/plan"), { body: { accountId, changes } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/accounts/provider-writes"), { body: { accountId, enabled: true, confirm: true } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/accounts/settings"), { body: { accountId, changes, confirm: true, planHash } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/accounts/webhook-mode/plan"), { body: { accountId, mode: "automatic" } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/accounts/webhook-mode"), { body: { accountId, mode: "automatic", confirm: true, planHash } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/publisher-settings"), { body: { managerProviderWrites: false, confirm: true } })).status, 200);
  assert.equal((await bridge.invoke(find("DELETE", "/capacity/scopes"), { query: { accountId, scopeKind: "account" } })).status, 200);
  assert.equal(new URLSearchParams(calls[0]!.search).get("workspaceId"), workspaceId);
  assert.deepEqual(calls[3]!.body, { accountId, changes, confirm: true, planHash, workspaceId });
  assert.deepEqual(calls[6]!.body, { managerProviderWrites: false, confirm: true, workspaceId });
  assert.equal(calls[7]!.method, "DELETE");
  assert.equal(new URLSearchParams(calls[7]!.search).get("scopeKind"), "account");
  await assert.rejects(bridge.invoke(find("PUT", "/accounts/provider-writes"), { body: { accountId, enabled: true } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", "/accounts/provider-writes"), { body: { accountId, enabled: true, confirm: false } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", "/accounts/settings"), { body: { accountId, changes, confirm: true, planHash: "short" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", "/accounts/webhook-mode"), { body: { accountId, mode: "both", confirm: true, planHash } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", "/publisher-settings"), { body: { managerProviderWrites: false, confirm: true, workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  const partial = new ApiBridge({ ...config, scopes: ["read", "write", "sensitive"] }, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(partial.invoke(find("PUT", "/accounts/provider-writes"), { body: { accountId, enabled: true, confirm: true } }), /not granted/);
  assert.equal(calls.length, 8);
});

const dnsBase = `${fleetBase}/dns`;
const dnsDocument: ApiDocument = { paths: {
  [`${dnsBase}/connections`]: {
    get: { parameters: queryParameters("workspaceId") },
    post: settingsBody(DnsConnectionRequest),
    put: settingsBody(DnsConnectionUpdateRequest),
  },
  [`${dnsBase}/connections/test`]: { post: settingsBody(DnsConnectionTestRequest) },
  [`${dnsBase}/connections/disconnect`]: { post: settingsBody(DnsConnectionDisconnectRequest) },
  [`${dnsBase}/oauth/start`]: { post: settingsBody(DnsOauthStartRequest) },
  [`${dnsBase}/plan`]: { post: settingsBody(DnsPlanRequest) },
  [dnsBase]: { put: settingsBody(DnsApplyRequest) },
  [`${dnsBase}/records`]: { get: { parameters: queryParameters("workspaceId") } },
} };

test("dns tools plan with the read grant and connect, publish and disconnect only with every grant", async () => {
  const listed = (scopes: BridgeConfig["scopes"]) =>
    [...createOperations(dnsDocument, scopes).values()].map((item) => `${item.method} ${item.path.slice(dnsBase.length)}`).sort();
  assert.deepEqual(listed(["read"]), ["GET /connections", "GET /records", "POST /connections/test", "POST /plan"]);
  for (const scopes of [["write"], ["read", "write", "sensitive"], ["write", "destructive", "sensitive"]] as BridgeConfig["scopes"][]) {
    const changing = listed(scopes).filter((name) => ["PUT ", "POST /connections", "POST /oauth", "PUT"].some((prefix) => name.startsWith(prefix)) && !name.endsWith("/test") && !name.endsWith("/plan"));
    assert.deepEqual(changing, [], `${scopes.join(",")} must not discover the changing routes`);
  }
  const full = [...API_OPERATION_SCOPES] as BridgeConfig["scopes"];
  assert.deepEqual(listed(full).filter((name) => !listed(["read"]).includes(name)), [
    "POST /connections", "POST /connections/disconnect", "POST /oauth/start", "PUT ", "PUT /connections",
  ]);
  const calls: { method: string; search: string; body: unknown }[] = [];
  const bridge = new ApiBridge({ ...config, scopes: full }, async (input, init) => {
    calls.push({ method: init!.method!, search: new URL(String(input)).search, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return new Response('{"data":{}}', { headers: { "content-type": "application/json" } });
  });
  const find = (method: string, suffix: string) => {
    const value = [...createOperations(dnsDocument, full).values()].find((item) => item.method === method && item.path === `${dnsBase}${suffix}`);
    assert.ok(value);
    return value;
  };
  const connectionId = "0f6a4a5e-0b7e-4b8e-9a43-1b1f2c5a7d10";
  const planHash = "a".repeat(64);
  const target = { source: "domain", domain: "news.example.com" };
  const token = "cf_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
  assert.equal((await bridge.invoke(find("GET", "/connections"), {})).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/connections"), { body: { name: "Main", token } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", "/connections"), { body: { connectionId, name: "Primary" } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/connections/test"), { body: { connectionId } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/oauth/start"), { body: { name: "Cloud" } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/plan"), { body: { target } })).status, 200);
  assert.equal((await bridge.invoke(find("PUT", ""), { body: { target, connectionId, confirm: true, planHash } })).status, 200);
  assert.equal((await bridge.invoke(find("POST", "/connections/disconnect"), { body: { connectionId, confirm: true } })).status, 200);
  assert.equal((await bridge.invoke(find("GET", "/records"), {})).status, 200);
  assert.equal(new URLSearchParams(calls[0]!.search).get("workspaceId"), workspaceId);
  assert.deepEqual(calls[1]!.body, { name: "Main", token, workspaceId });
  assert.deepEqual(calls[5]!.body, { target, workspaceId });
  assert.deepEqual(calls[6]!.body, { target, connectionId, confirm: true, planHash, workspaceId });
  await assert.rejects(bridge.invoke(find("PUT", ""), { body: { target, planHash } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", ""), { body: { target, confirm: false, planHash } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("PUT", ""), { body: { target, confirm: true, planHash: "short" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("POST", "/plan"), { body: { target: { source: "zone", domain: "news.example.com" } } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("POST", "/connections/disconnect"), { body: { connectionId } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("POST", "/connections"), { body: { name: "Main", token: "short" } }), /Invalid tool arguments/);
  await assert.rejects(bridge.invoke(find("POST", "/plan"), { body: { target, workspaceId: "other" } }), /Invalid tool arguments|configured workspace/);
  const partial = new ApiBridge({ ...config, scopes: ["read", "write", "sensitive"] }, async () => { throw new Error("must not issue a request"); });
  await assert.rejects(partial.invoke(find("PUT", ""), { body: { target, confirm: true, planHash } }), /not granted/);
  assert.equal(calls.length, 9);
});
