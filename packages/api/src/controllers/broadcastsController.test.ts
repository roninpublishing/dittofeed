import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import { db } from "backend-lib/src/db";
import * as schema from "backend-lib/src/db/schema";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import {
  getBroadcastMessageTemplateId,
  getBroadcastSegmentId,
} from "isomorphic-lib/src/broadcasts";
import {
  DuplicateBroadcastResponse,
  SeparateBroadcastTemplateResponse,
} from "isomorphic-lib/src/broadcastWorkflow";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { schemaValidateWithErr } from "isomorphic-lib/src/resultHandling/schemaValidation";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";

import adminAuth from "../buildApp/adminAuth";
import broadcastsController from "./broadcastsController";

describe("broadcast duplicate API", () => {
  let app: FastifyInstance;
  let workspaceId: string;
  let authorization: string;
  let broadcastId: string;
  let namedTemplateId: string;
  let inlineTemplateId: string;
  let inlineSegmentId: string;

  async function createBroadcast({
    inline,
    scheduledAt,
  }: {
    inline: boolean;
    scheduledAt?: string;
  }) {
    const id = randomUUID();
    const messageTemplateId = inline
      ? getBroadcastMessageTemplateId({ workspaceId, broadcastId: id })
      : namedTemplateId;
    const segmentId = inline
      ? getBroadcastSegmentId({ workspaceId, broadcastId: id })
      : null;
    if (inline) {
      await db()
        .insert(schema.messageTemplate)
        .values({
          id: messageTemplateId,
          workspaceId,
          name: `Broadcast - ${id}`,
          resourceType: "Internal",
          definition: { type: "Email", subject: "Original", body: "<p>a</p>" },
        });
      await db()
        .insert(schema.segment)
        .values({
          id: segmentId!,
          workspaceId,
          name: `Broadcast - ${id}`,
          resourceType: "Internal",
          status: "NotStarted",
          definition: { entryNode: { type: "Everyone", id: "1" }, nodes: [] },
        });
    }
    await db()
      .insert(schema.broadcast)
      .values({
        id,
        workspaceId,
        name: `Week ${id}`,
        version: "V2",
        messageTemplateId,
        segmentId,
        scheduledAt,
        config: {
          type: "V2",
          message: { type: "Email" },
          defaultTimezone: "America/New_York",
        },
      });
    return id;
  }

  beforeEach(async () => {
    workspaceId = unwrap(await createWorkspace({ name: randomUUID() })).id;
    authorization = `Bearer ${
      unwrap(
        await createAdminApiKey({
          workspaceId,
          name: "broadcast-test",
          scopes: ["read", "write"],
        }),
      ).apiKey
    }`;
    namedTemplateId = randomUUID();
    await db()
      .insert(schema.messageTemplate)
      .values({
        id: namedTemplateId,
        workspaceId,
        name: `Named ${namedTemplateId}`,
        definition: { type: "Email", subject: "Named", body: "<p>n</p>" },
      });
    broadcastId = await createBroadcast({
      inline: true,
      scheduledAt: "2024-01-09 13:00:00",
    });
    inlineTemplateId = getBroadcastMessageTemplateId({
      workspaceId,
      broadcastId,
    });
    inlineSegmentId = getBroadcastSegmentId({ workspaceId, broadcastId });
    app = fastify();
    TYPE_REFS.forEach((typeRef) => app.addSchema(typeRef));
    await app.register(adminAuth);
    await app.register(broadcastsController, {
      prefix: "/api/broadcasts",
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("duplicates with an owned email and segment, a shifted schedule and the requested name", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/broadcasts/duplicate",
      headers: { authorization },
      payload: { workspaceId, broadcastId, name: "Next week" },
    });
    expect(response.statusCode).toBe(200);
    const copy = unwrap(
      schemaValidateWithErr(response.json(), DuplicateBroadcastResponse),
    );
    expect(copy.name).toBe("Next week");
    expect(copy.scheduleCopiedFrom).toMatch(/^Week /);

    const row = (await db().query.broadcast.findFirst({
      where: eq(schema.broadcast.id, copy.id),
    }))!;
    expect(row.statusV2).toBe("Draft");
    expect(row.messageTemplateId).not.toBe(inlineTemplateId);
    expect(row.messageTemplateId).toBe(
      getBroadcastMessageTemplateId({ workspaceId, broadcastId: copy.id }),
    );
    expect(row.segmentId).not.toBe(inlineSegmentId);
    expect(new Date(`${row.scheduledAt!.replace(" ", "T")}Z`).getUTCDay()).toBe(
      2,
    );
  });

  it("refuses a duplicate name, an unknown broadcast and another workspace's key", async () => {
    const taken = await app.inject({
      method: "POST",
      url: "/api/broadcasts/duplicate",
      headers: { authorization },
      payload: { workspaceId, broadcastId, name: `Week ${broadcastId}` },
    });
    expect(taken.statusCode).toBe(400);
    expect(taken.json()).toMatchObject({ type: "NameConflict" });

    const missing = await app.inject({
      method: "POST",
      url: "/api/broadcasts/duplicate",
      headers: { authorization },
      payload: { workspaceId, broadcastId: randomUUID() },
    });
    expect(missing.statusCode).toBe(404);

    const otherWorkspaceId = unwrap(
      await createWorkspace({ name: randomUUID() }),
    ).id;
    const crossTenant = await app.inject({
      method: "POST",
      url: "/api/broadcasts/duplicate",
      headers: { authorization },
      payload: { workspaceId: otherWorkspaceId, broadcastId },
    });
    expect(crossTenant.statusCode).toBeGreaterThanOrEqual(400);
    expect(crossTenant.statusCode).not.toBe(200);
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/broadcasts/duplicate",
      payload: { workspaceId, broadcastId },
    });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it("separates a shared template into the broadcast's own inline copy", async () => {
    const sharedId = await createBroadcast({ inline: false });
    const response = await app.inject({
      method: "POST",
      url: "/api/broadcasts/separate-template",
      headers: { authorization },
      payload: { workspaceId, broadcastId: sharedId },
    });
    expect(response.statusCode).toBe(200);
    const { messageTemplateId } = unwrap(
      schemaValidateWithErr(response.json(), SeparateBroadcastTemplateResponse),
    );
    expect(messageTemplateId).toBe(
      getBroadcastMessageTemplateId({ workspaceId, broadcastId: sharedId }),
    );
    const named = await db().query.messageTemplate.findFirst({
      where: eq(schema.messageTemplate.id, namedTemplateId),
    });
    expect(named?.resourceType).toBe("Declarative");

    const again = await app.inject({
      method: "POST",
      url: "/api/broadcasts/separate-template",
      headers: { authorization },
      payload: { workspaceId, broadcastId: sharedId },
    });
    expect(again.statusCode).toBe(400);
    expect(again.json()).toMatchObject({ type: "NoSharedTemplate" });
  });
});

describe("legacy broadcast rename tenant scope", () => {
  let app: FastifyInstance;
  let ownWorkspaceId: string;
  let foreignWorkspaceId: string;

  async function createBroadcast(workspaceId: string, name: string) {
    const [created] = await db()
      .insert(schema.broadcast)
      .values({ workspaceId, name })
      .returning();
    if (!created) throw new Error("broadcast fixture missing");
    return created;
  }

  beforeEach(async () => {
    ownWorkspaceId = (
      await createWorkspace({ name: randomUUID() }).then(unwrap)
    ).id;
    foreignWorkspaceId = (
      await createWorkspace({ name: randomUUID() }).then(unwrap)
    ).id;
    app = fastify();
    TYPE_REFS.forEach((typeRef) => app.addSchema(typeRef));
    await app.register(broadcastsController, { prefix: "/broadcasts" });
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns 404 and leaves a foreign broadcast unchanged", async () => {
    const foreign = await createBroadcast(foreignWorkspaceId, "foreign");
    const response = await app.inject({
      method: "PUT",
      url: "/broadcasts",
      payload: {
        workspaceId: ownWorkspaceId,
        id: foreign.id,
        name: "renamed",
      },
    });
    expect(response.statusCode).toBe(404);
    const [row] = await db()
      .select()
      .from(schema.broadcast)
      .where(eq(schema.broadcast.id, foreign.id));
    expect(row?.name).toBe("foreign");
  });

  it("renames a broadcast owned by the authorized workspace", async () => {
    const own = await createBroadcast(ownWorkspaceId, "own");
    const response = await app.inject({
      method: "PUT",
      url: "/broadcasts",
      payload: { workspaceId: ownWorkspaceId, id: own.id, name: "renamed" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: own.id, name: "renamed" });
  });
});
