import { fastifyRequestContext } from "@fastify/request-context";
import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import {
  publisherSendgridAccount,
  routingPolicy,
  sendingConnection,
} from "backend-lib/src/db/publisherSchema";
import { workspace } from "backend-lib/src/db/schema";
import { createPublisher } from "backend-lib/src/newsletters";
import { randomUUID } from "crypto";
import { eq, inArray } from "drizzle-orm";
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

describe("fleet routes", () => {
  const base = "/api/admin/publications/infrastructure";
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
      name: `fleet-publisher-${randomUUID()}`,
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
          name: `Fleet ${index}`,
        })),
      );
    await db()
      .insert(sendingConnection)
      .values(
        accountIds.map((accountId, index) => ({
          id: connectionIds[index]!,
          publisherId,
          accountId,
          username: `fleet-${index}`,
          administrativeEmail: "admin@example.com",
        })),
      );
  });

  afterEach(async () => {
    await app.close();
    await db()
      .delete(routingPolicy)
      .where(eq(routingPolicy.publisherId, publisherId));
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
  const list = (apiKey: string) =>
    app.inject({
      method: "GET",
      url: `${base}/fleet?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
  const setState = (
    apiKey: string,
    payload: Record<string, unknown> = {},
  ) =>
    app.inject({
      method: "PUT",
      url: `${base}/accounts/state`,
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        accountId: accountIds[0],
        state: "paused",
        ...payload,
      },
    });
  const setFleet = (apiKey: string, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: "PUT",
      url: `${base}/fleet/state`,
      headers: headers(apiKey),
      payload: { workspaceId: publisherId, action: "pause_all", ...payload },
    });

  it("lists trucks with state, readiness and unknown capacity, and changes state with the write grant and an audit row", async () => {
    const reader = await key(["read"]);
    const writer = await key(["write"]);
    const before = (await list(reader)).json<{
      data: {
        trucks: {
          accountId: string;
          operatorState: string;
          capacity: unknown;
          readiness: { ready: boolean | null };
          health: { health: string };
        }[];
      };
    }>().data;
    expect(before.trucks).toHaveLength(2);
    expect(before.trucks[0]).toMatchObject({
      operatorState: "active",
      capacity: null,
      readiness: { ready: null },
      health: { health: "ok" },
    });

    const changed = await setState(writer, { reason: "rotation" });
    expect(changed.statusCode).toBe(200);
    expect(changed.json<{ data: unknown }>().data).toEqual({
      accountId: accountIds[0],
      state: "paused",
      changed: true,
    });
    expect(
      (
        await setState(writer, { state: "paused" })
      ).json<{ data: { changed: boolean } }>().data.changed,
    ).toBe(false);
    const paused = await setFleet(writer);
    expect(paused.json<{ data: { affected: string[] } }>().data.affected).toEqual(
      [accountIds[1]],
    );
    const resumed = await setFleet(writer, { action: "resume_all" });
    expect(
      resumed.json<{ data: { affected: string[] } }>().data.affected,
    ).toEqual([accountIds[1]]);

    const after = (await list(reader)).json<{
      data: { trucks: { accountId: string; operatorState: string }[] };
    }>().data;
    expect(
      Object.fromEntries(
        after.trucks.map((truck) => [truck.accountId, truck.operatorState]),
      ),
    ).toEqual({ [accountIds[0]!]: "paused", [accountIds[1]!]: "active" });

    const history = await app.inject({
      method: "GET",
      url: `/api/admin/publications/history?workspaceId=${publisherId}&action=fleet.`,
      headers: headers(reader),
    });
    const { items } = history.json<{
      data: { items: { action: string; actor: string }[] };
    }>().data;
    expect(items.map((item) => item.action).sort()).toEqual([
      "fleet.pause_all",
      "fleet.resume_all",
      "fleet.truck_state",
    ]);
    expect(items.every((item) => item.actor.startsWith("api-key:"))).toBe(true);
  });

  it("requires the write grant for state changes and the read grant for the list", async () => {
    const insufficientWrites: Scope[][] = [
      ["read"],
      ["sensitive"],
      ["destructive"],
      ["read", "sensitive", "destructive"],
    ];
    const writes = await Promise.all(
      insufficientWrites.map(async (scopes) => [
        (await setState(await key(scopes))).statusCode,
        (await setFleet(await key(scopes))).statusCode,
      ]),
    );
    expect(writes).toEqual([
      [403, 403],
      [403, 403],
      [403, 403],
      [403, 403],
    ]);
    const insufficientReads: Scope[][] = [
      ["write"],
      ["sensitive"],
      ["destructive"],
      ["write", "sensitive", "destructive"],
    ];
    const reads = await Promise.all(
      insufficientReads.map(async (scopes) => (await list(await key(scopes))).statusCode),
    );
    expect(reads).toEqual([403, 403, 403, 403]);
    expect((await setState(await key(["write"]))).statusCode).toBe(200);
  });

  it("rejects invalid input and foreign credentials and accounts", async () => {
    const writer = await key(["write"]);
    expect((await setState(writer, { state: "broken" })).statusCode).toBe(400);
    expect((await setState(writer, { reason: "x".repeat(201) })).statusCode).toBe(
      400,
    );
    expect((await setFleet(writer, { action: "explode" })).statusCode).toBe(400);
    expect(
      (await setState(writer, { accountId: randomUUID() })).statusCode,
    ).toBe(404);

    const foreign = await createPublisher({
      name: `foreign-fleet-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const foreignWriter = await key(["write"], foreign.id);
    const foreignReader = await key(["read"], foreign.id);
    const attempts = await Promise.all([
      app.inject({
        method: "PUT",
        url: `${base}/accounts/state`,
        headers: headers(foreignWriter),
        payload: {
          workspaceId: publisherId,
          accountId: accountIds[0],
          state: "paused",
        },
      }),
      app.inject({
        method: "PUT",
        url: `${base}/fleet/state`,
        headers: headers(foreignWriter),
        payload: { workspaceId: publisherId, action: "pause_all" },
      }),
      app.inject({
        method: "GET",
        url: `${base}/fleet?workspaceId=${publisherId}`,
        headers: headers(foreignReader),
      }),
    ]);
    expect(attempts.map((result) => result.statusCode)).toEqual([401, 401, 401]);
  });

  it.each([
    ["Viewer", 403],
    ["Author", 403],
    ["WorkspaceManager", 200],
    ["Admin", 200],
  ] as const)(
    "applies the %s browser role to state changes made with a write key",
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
            workspaceName: "Fleet workspace",
            role,
          },
        ]);
        done();
      });
      const writer = await key(["write"]);
      expect([
        (await setState(writer)).statusCode,
        (await setFleet(writer)).statusCode,
      ]).toEqual([status, status]);
    },
  );
});
