import { fastifyRequestContext } from "@fastify/request-context";
import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import {
  publisherSendgridAccount,
  sendingConnection,
} from "backend-lib/src/db/publisherSchema";
import { workspace } from "backend-lib/src/db/schema";
import { createPublisher } from "backend-lib/src/newsletters";
import { putScopePolicy } from "backend-lib/src/routing/scopes";
import { randomUUID } from "crypto";
import { inArray } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { API_OPERATION_SCOPES } from "isomorphic-lib/src/apiOperations";
import { WORKSPACE_ID_HEADER } from "isomorphic-lib/src/constants";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";

// This fixture constructs Fastify directly; retain the real app's context types.
import type {} from "../buildApp";
import adminAuth from "../buildApp/adminAuth";
import publicationsController from "./publicationsController";

type Scope = (typeof API_OPERATION_SCOPES)[number];

interface ScopeRow {
  accountId: string;
  scopeKind: string;
  scopeKey: string;
  status: string;
  hourlyLimit: number;
  warmupStartedAt: string | null;
  warmupSchedule: unknown[];
}

describe("capacity scope routes", () => {
  const base = "/api/admin/publications/infrastructure/capacity/scopes";
  const workspaceIds: string[] = [];
  let app: FastifyInstance;
  let publisherId: string;
  let accountIds: string[];
  let connectionIds: string[];
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    process.env.SECRET_KEY = Buffer.alloc(32, 31).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    const parent = await createPublisher({
      name: `capacity-publisher-${randomUUID()}`,
    });
    publisherId = parent.id;
    workspaceIds.push(parent.id);
    app = fastify();
    TYPE_REFS.forEach((definition) => app.addSchema(definition));
    await app.register(fastifyRequestContext);
    await app.register(adminAuth);
    await app.register(publicationsController, {
      prefix: "/api/admin/publications",
    });
    accountIds = [randomUUID(), randomUUID()];
    connectionIds = [randomUUID(), randomUUID()];
    await db()
      .insert(publisherSendgridAccount)
      .values(
        accountIds.map((id, index) => ({
          id,
          publisherId,
          name: `Capacity ${index}`,
        })),
      );
    await db()
      .insert(sendingConnection)
      .values(
        accountIds.map((accountId, index) => ({
          id: connectionIds[index]!,
          publisherId,
          accountId,
          username: `capacity-${index}`,
          administrativeEmail: "admin@example.com",
        })),
      );
  });

  afterEach(async () => {
    await app.close();
    await db()
      .delete(sendingConnection)
      .where(inArray(sendingConnection.id, connectionIds));
    await db()
      .delete(publisherSendgridAccount)
      .where(inArray(publisherSendgridAccount.id, accountIds));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, workspaceIds.splice(0)));
    config().secretKey = originalKey;
    if (originalEnvironmentKey === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = originalEnvironmentKey;
  });

  async function key(scopes: Scope[], target = publisherId) {
    return unwrap(
      await createAdminApiKey({
        workspaceId: target,
        name: randomUUID(),
        scopes,
      }),
    ).apiKey;
  }
  function headers(apiKey: string, target = publisherId) {
    return { authorization: `Bearer ${apiKey}`, [WORKSPACE_ID_HEADER]: target };
  }
  const list = (apiKey: string, query = "") =>
    app.inject({
      method: "GET",
      url: `${base}?workspaceId=${publisherId}${query}`,
      headers: headers(apiKey),
    });
  const put = (apiKey: string, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: "PUT",
      url: base,
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        accountId: accountIds[0],
        scopeKind: "account",
        hourlyLimit: 10,
        dailyLimit: 100,
        ...payload,
      },
    });
  const rows = async (apiKey: string, query = "") =>
    (await list(apiKey, query)).json<{ data: { scopes: ScopeRow[] } }>().data
      .scopes;

  it("creates a paused policy, updates it, clears warm-up with null and audits each change", async () => {
    const reader = await key(["read"]);
    const writer = await key(["write"]);
    expect(await rows(reader)).toEqual([]);

    const created = await put(writer);
    expect(created.statusCode).toBe(200);
    expect(created.json<{ data: unknown }>().data).toEqual({
      accountId: accountIds[0],
      scopeKind: "account",
      scopeKey: "",
      changed: true,
    });
    expect(await rows(reader)).toMatchObject([
      { status: "paused", hourlyLimit: 10, warmupStartedAt: null },
    ]);

    const warm = await put(writer, {
      scopeKind: "domain",
      scopeKey: "Example.COM",
      status: "active",
      warmupStartedAt: "2026-12-01T00:00:00.000Z",
      warmupSchedule: [{ afterDays: 0, hourlyLimit: 1, dailyLimit: 5 }],
    });
    expect(warm.statusCode).toBe(200);
    const domain = (await rows(reader, `&accountId=${accountIds[0]!}`)).find(
      (row) => row.scopeKind === "domain",
    );
    expect(domain).toMatchObject({
      scopeKey: "example.com",
      status: "active",
      warmupStartedAt: "2026-12-01T00:00:00.000Z",
      warmupSchedule: [{ afterDays: 0, hourlyLimit: 1, dailyLimit: 5 }],
    });

    const cleared = await put(writer, {
      scopeKind: "domain",
      scopeKey: "example.com",
      warmupStartedAt: null,
      warmupSchedule: [],
    });
    expect(cleared.json<{ data: { changed: boolean } }>().data.changed).toBe(
      true,
    );
    const after = (await rows(reader)).find(
      (row) => row.scopeKind === "domain",
    );
    expect(after).toMatchObject({
      status: "active",
      warmupStartedAt: null,
      warmupSchedule: [],
    });
    expect(
      (await put(writer, { hourlyLimit: 10 })).json<{
        data: { changed: boolean };
      }>().data.changed,
    ).toBe(false);

    const history = await app.inject({
      method: "GET",
      url: `/api/admin/publications/history?workspaceId=${publisherId}&action=capacity.`,
      headers: headers(reader),
    });
    const { items } = history.json<{
      data: { items: { action: string; actor: string }[] };
    }>().data;
    expect(items.map((item) => item.action)).toEqual([
      "capacity.scope_policy",
      "capacity.scope_policy",
      "capacity.scope_policy",
    ]);
    expect(items.every((item) => item.actor.startsWith("api-key:"))).toBe(true);
  });

  it("requires the write grant to change a policy and the read grant to list", async () => {
    const insufficientWrites: Scope[][] = [
      ["read"],
      ["sensitive"],
      ["destructive"],
      ["read", "sensitive", "destructive"],
    ];
    expect(
      await Promise.all(
        insufficientWrites.map(
          async (scopes) => (await put(await key(scopes))).statusCode,
        ),
      ),
    ).toEqual([403, 403, 403, 403]);
    const insufficientReads: Scope[][] = [
      ["write"],
      ["sensitive"],
      ["destructive"],
      ["write", "sensitive", "destructive"],
    ];
    expect(
      await Promise.all(
        insufficientReads.map(
          async (scopes) => (await list(await key(scopes))).statusCode,
        ),
      ),
    ).toEqual([403, 403, 403, 403]);
    expect((await put(await key(["write"]))).statusCode).toBe(200);
  });

  it("rejects invalid input, unknown accounts and foreign credentials", async () => {
    const writer = await key(["write"]);
    const invalid: Record<string, unknown>[] = [
      { scopeKind: "pool" },
      { scopeKind: "account", scopeKey: "example.com" },
      { scopeKind: "domain" },
      { scopeKind: "domain", scopeKey: "not a domain" },
      { hourlyLimit: 0 },
      { dailyLimit: 1.5 },
      { status: "open" },
      { warmupStartedAt: "yesterday" },
      {
        warmupSchedule: [
          { afterDays: 2, hourlyLimit: 1, dailyLimit: 1 },
          { afterDays: 1, hourlyLimit: 1, dailyLimit: 1 },
        ],
      },
    ];
    expect(
      await Promise.all(
        invalid.map(async (payload) => (await put(writer, payload)).statusCode),
      ),
    ).toEqual(invalid.map(() => 400));
    expect((await put(writer, { accountId: randomUUID() })).statusCode).toBe(
      404,
    );
    expect(
      (await list(await key(["read"]), `&accountId=${randomUUID()}`))
        .statusCode,
    ).toBe(404);

    const foreign = await createPublisher({
      name: `foreign-capacity-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const foreignWriter = await key(["write"], foreign.id);
    const foreignReader = await key(["read"], foreign.id);
    const attempts = await Promise.all([
      app.inject({
        method: "PUT",
        url: base,
        headers: headers(foreignWriter),
        payload: {
          workspaceId: publisherId,
          accountId: accountIds[0],
          scopeKind: "account",
          hourlyLimit: 1,
          dailyLimit: 1,
        },
      }),
      app.inject({
        method: "GET",
        url: `${base}?workspaceId=${publisherId}`,
        headers: headers(foreignReader),
      }),
    ]);
    expect(attempts.map((result) => result.statusCode)).toEqual([401, 401]);
    expect(await rows(await key(["read"]))).toEqual([]);
  });

  it.each([
    ["Viewer", 403],
    ["Author", 403],
    ["WorkspaceManager", 200],
    ["Admin", 200],
  ] as const)(
    "applies the %s browser role to policy changes made with a write key",
    async (role, status) => {
      app.addHook("onRequest", (request, _reply, done) => {
        request.requestContext.set("member", {
          id: randomUUID(),
          email: "role@example.test",
          createdAt: new Date().toISOString(),
          emailVerified: true,
        });
        request.requestContext.set("memberRoles", [
          {
            workspaceId: publisherId,
            workspaceMemberId: randomUUID(),
            workspaceName: "Capacity workspace",
            role,
          },
        ]);
        done();
      });
      const writer = await key(["write"]);
      expect((await put(writer)).statusCode).toBe(status);
    },
  );

  const remove = (apiKey: string, query = "scopeKind=account") =>
    app.inject({
      method: "DELETE",
      url: `${base}?workspaceId=${publisherId}&accountId=${accountIds[0] ?? ""}&${query}`,
      headers: headers(apiKey),
    });

  it("deletes a policy only with the destructive grant, audits it and returns the scope to no limit", async () => {
    const writer = await key(["write"]);
    const reader = await key(["read"]);
    expect((await put(writer)).statusCode).toBe(200);
    expect(
      (await put(writer, { scopeKind: "domain", scopeKey: "example.com" }))
        .statusCode,
    ).toBe(200);
    const insufficient: Scope[][] = [
      ["write"],
      ["read"],
      ["sensitive"],
      ["read", "write", "sensitive"],
    ];
    const refused = await Promise.all(
      insufficient.map(async (scopes) => remove(await key(scopes))),
    );
    expect(refused.map((result) => result.statusCode)).toEqual([
      403, 403, 403, 403,
    ]);
    expect(await rows(reader)).toHaveLength(2);

    const destroyer = await key(["destructive"]);
    const deleted = await remove(destroyer);
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json<{ data: unknown }>().data).toEqual({
      accountId: accountIds[0],
      scopeKind: "account",
      scopeKey: "",
      deleted: true,
    });
    expect((await rows(reader)).map((row) => row.scopeKind)).toEqual([
      "domain",
    ]);
    const again = await remove(destroyer);
    expect(again.statusCode).toBe(404);
    expect(again.json<{ code: string }>().code).toBe("scope_policy_not_found");
    expect(
      (await remove(destroyer, "scopeKind=domain&scopeKey=Example.com."))
        .statusCode,
    ).toBe(200);
    expect(await rows(reader)).toEqual([]);
    expect(
      (await remove(destroyer, "scopeKind=account&scopeKey=example.com"))
        .statusCode,
    ).toBe(400);
    expect((await remove(destroyer, "scopeKind=pool")).statusCode).toBe(400);
    const foreign = await createPublisher({
      name: `foreign-capacity-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    expect(
      (await remove(await key(["destructive"], foreign.id))).statusCode,
    ).toBe(401);

    const history = await app.inject({
      method: "GET",
      url: `/api/admin/publications/history?workspaceId=${publisherId}&action=capacity.scope_policy_delete`,
      headers: headers(reader),
    });
    const { items } = history.json<{
      data: { items: { action: string; actor: string; next: unknown }[] };
    }>().data;
    expect(items).toHaveLength(2);
    expect(
      items.every(
        (item) => item.actor.startsWith("api-key:") && item.next === null,
      ),
    ).toBe(true);
  });

  it.each([
    ["Viewer", 403],
    ["Author", 403],
    ["WorkspaceManager", 200],
    ["Admin", 200],
  ] as const)(
    "applies the %s browser role to policy deletes made with a destructive key",
    async (role, status) => {
      await putScopePolicy({
        publisherId,
        accountId: accountIds[0]!,
        scopeKind: "account",
        hourlyLimit: 5,
        dailyLimit: 50,
        actor: "test",
      });
      app.addHook("onRequest", (request, _reply, done) => {
        request.requestContext.set("member", {
          id: randomUUID(),
          email: "role@example.test",
          createdAt: new Date().toISOString(),
          emailVerified: true,
        });
        request.requestContext.set("memberRoles", [
          {
            workspaceId: publisherId,
            workspaceMemberId: randomUUID(),
            workspaceName: "Capacity workspace",
            role,
          },
        ]);
        done();
      });
      expect((await remove(await key(["destructive"]))).statusCode).toBe(
        status,
      );
    },
  );
});
