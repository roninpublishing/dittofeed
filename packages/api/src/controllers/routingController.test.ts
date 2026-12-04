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
import { createNewsletter, createPublisher } from "backend-lib/src/newsletters";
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

describe("routing routes", () => {
  const route = "/api/admin/publications/infrastructure/routing";
  const workspaceIds: string[] = [];
  let app: FastifyInstance;
  let publisherId: string;
  let childId: string;
  let accountIds: string[];
  let connectionIds: string[];
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    process.env.SECRET_KEY = Buffer.alloc(32, 29).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    const parent = await createPublisher({
      name: `routing-publisher-${randomUUID()}`,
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
          name: `Routing ${index}`,
        })),
      );
    await db()
      .insert(sendingConnection)
      .values(
        accountIds.map((accountId, index) => ({
          id: connectionIds[index]!,
          publisherId,
          accountId,
          username: `routing-${index}`,
          administrativeEmail: "admin@example.com",
        })),
      );
    const child = await createNewsletter({
      publisherId,
      name: "Routing newsletter",
      slug: "routing-newsletter",
    });
    childId = child.workspaceId;
    workspaceIds.push(childId);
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
  const entries = () =>
    accountIds.map((accountId) => ({ accountId, lane: { mode: "automatic" } }));
  const put = (apiKey: string, payload: Record<string, unknown>, url = route) =>
    app.inject({
      method: "PUT",
      url,
      headers: headers(apiKey),
      payload: { workspaceId: publisherId, ...payload },
    });
  const read = (apiKey: string, query = "") =>
    app.inject({
      method: "GET",
      url: `${route}?workspaceId=${publisherId}${query}`,
      headers: headers(apiKey),
    });
  const preview = (apiKey: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: `${route}/preview`,
      headers: headers(apiKey),
      payload: { workspaceId: publisherId, newsletterId: childId, ...payload },
    });

  it("saves, reads, previews and records routing and fairness with independent grants", async () => {
    const writer = await key(["write"]);
    const reader = await key(["read"]);
    const saved = await put(writer, { entries: entries() });
    expect(saved.statusCode).toBe(200);
    expect(saved.json<{ data: unknown }>().data).toEqual({
      revision: 1,
      changed: true,
    });
    const override = await put(writer, {
      newsletterId: childId,
      entries: [{ ...entries()[0]!, state: "exclude" }],
    });
    expect(override.statusCode).toBe(200);

    const view = (await read(reader, `&newsletterId=${childId}`)).json<{
      data: {
        publisher: { entries: unknown[] };
        newsletter: { entries: unknown[] };
        effective: { entries: { accountId: string; sources: string[] }[] };
        fairness: {
          effective: { enabled: boolean; share: number; priority: number };
        };
      };
    }>().data;
    expect(view.publisher.entries).toHaveLength(2);
    expect(view.newsletter.entries).toHaveLength(1);
    expect(view.effective.entries).toEqual([
      expect.objectContaining({
        accountId: accountIds[1],
        sources: ["publisher"],
      }),
    ]);
    expect(view.fairness.effective).toEqual({
      enabled: false,
      share: 100,
      priority: 50,
    });

    const fairness = await put(
      writer,
      { enabled: true, share: 60, priority: 20 },
      `${route}/fairness`,
    );
    expect(fairness.statusCode).toBe(200);
    const after = (await read(reader)).json<{
      data: { fairness: { effective: unknown } };
    }>().data;
    expect(after.fairness.effective).toEqual({
      enabled: true,
      share: 60,
      priority: 20,
    });

    const ranked = await preview(reader, { mailbox: "reader@example.com" });
    expect(ranked.statusCode).toBe(200);
    const { data } = ranked.json<{
      data: {
        contactRanked: boolean;
        candidates: { accountId: string; available: boolean; reason: string }[];
      };
    }>();
    expect(data.contactRanked).toBe(true);
    expect(data.candidates).toEqual([
      expect.objectContaining({
        accountId: accountIds[1],
        available: false,
        reason: "gate_closed",
      }),
    ]);
    expect(ranked.body).not.toContain("reader@example.com");
    expect(
      (await preview(reader, { mailboxHash: "a".repeat(64) })).statusCode,
    ).toBe(200);

    const history = await app.inject({
      method: "GET",
      url: `/api/admin/publications/history?workspaceId=${publisherId}&action=routing.`,
      headers: headers(reader),
    });
    const { items } = history.json<{
      data: { items: { action: string; actor: string }[] };
    }>().data;
    expect(items.map((item) => item.action).sort()).toEqual([
      "routing.fairness.update",
      "routing.policy.update",
      "routing.policy.update",
    ]);
    expect(items.every((item) => item.actor.startsWith("api-key:"))).toBe(true);
  });

  it("requires the write grant to change routing and the read grant to read or preview", async () => {
    const body = { entries: entries() };
    const insufficientWrites: Scope[][] = [
      ["read"],
      ["sensitive"],
      ["destructive"],
      ["read", "sensitive", "destructive"],
    ];
    const mutating = await Promise.all(
      insufficientWrites.map(async (scopes) => [
        (await put(await key(scopes), body)).statusCode,
        (
          await put(
            await key(scopes),
            { enabled: true, share: 50, priority: 1 },
            `${route}/fairness`,
          )
        ).statusCode,
      ]),
    );
    expect(mutating).toEqual([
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
    const reading = await Promise.all(
      insufficientReads.map(async (scopes) => [
        (await read(await key(scopes))).statusCode,
        (await preview(await key(scopes), {})).statusCode,
      ]),
    );
    expect(reading).toEqual([
      [403, 403],
      [403, 403],
      [403, 403],
      [403, 403],
    ]);
    expect((await put(await key(["write"]), body)).statusCode).toBe(200);
  });

  it("rejects invalid routing and refuses foreign credentials and accounts", async () => {
    const writer = await key(["write"]);
    const [first] = entries();
    const rejected = await Promise.all(
      [
        { entries: [first, first] },
        { entries: [{ ...first, weight: 0 }] },
        { entries: [{ ...first, tier: 101 }] },
        { entries: [{ ...first, state: "exclude" }] },
        { entries: [], maxTruckAttempts: 11 },
        { entries: [{ accountId: randomUUID(), lane: { mode: "automatic" } }] },
        {
          entries: [
            {
              accountId: accountIds[0],
              lane: { mode: "pool", poolId: randomUUID() },
            },
          ],
        },
      ].map(async (payload) => (await put(writer, payload)).statusCode),
    );
    expect(rejected).toEqual([400, 400, 400, 400, 400, 404, 404]);
    expect(
      (await put(writer, { newsletterId: randomUUID(), entries: [] }))
        .statusCode,
    ).toBe(404);
    expect(
      (await put(writer, { share: 50, priority: 1 }, `${route}/fairness`))
        .statusCode,
    ).toBe(400);

    const foreign = await createPublisher({
      name: `foreign-routing-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const foreignWriter = await key(["write"], foreign.id);
    const foreignReader = await key(["read"], foreign.id);
    const attempts = await Promise.all([
      app.inject({
        method: "PUT",
        url: route,
        headers: headers(foreignWriter),
        payload: { workspaceId: publisherId, entries: [] },
      }),
      app.inject({
        method: "GET",
        url: `${route}?workspaceId=${publisherId}`,
        headers: headers(foreignReader),
      }),
      app.inject({
        method: "POST",
        url: `${route}/preview`,
        headers: headers(foreignReader),
        payload: { workspaceId: publisherId, newsletterId: childId },
      }),
    ]);
    expect(attempts.map((result) => result.statusCode)).toEqual([
      401, 401, 401,
    ]);

    // an account of another publisher
    const alien = randomUUID();
    const alienConnection = randomUUID();
    await db()
      .insert(publisherSendgridAccount)
      .values({ id: alien, publisherId: foreign.id, name: "Alien" });
    await db().insert(sendingConnection).values({
      id: alienConnection,
      publisherId: foreign.id,
      accountId: alien,
      username: "alien",
      administrativeEmail: "admin@example.com",
    });
    const crossed = await put(writer, {
      entries: [{ accountId: alien, lane: { mode: "automatic" } }],
    });
    await db()
      .delete(sendingConnection)
      .where(eq(sendingConnection.id, alienConnection));
    await db()
      .delete(publisherSendgridAccount)
      .where(eq(publisherSendgridAccount.id, alien));
    expect(crossed.statusCode).toBe(404);
  });

  it.each([
    ["Viewer", 403],
    ["Author", 403],
    ["WorkspaceManager", 200],
    ["Admin", 200],
  ] as const)(
    "applies the %s browser role to routing and fairness changes made with a write key",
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
            workspaceName: "Routing workspace",
            role,
          },
        ]);
        done();
      });
      const writer = await key(["write"]);
      const results = [
        (await put(writer, { entries: entries() })).statusCode,
        (
          await put(
            writer,
            { enabled: true, share: 70, priority: 30 },
            `${route}/fairness`,
          )
        ).statusCode,
      ];
      expect(results).toEqual([status, status]);
    },
  );
});
