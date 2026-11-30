import { db } from "backend-lib/src/db";
import { subscriptionGroup } from "backend-lib/src/db/schema";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";
import { ChannelType, SubscriptionGroupType } from "isomorphic-lib/src/types";

import subscriptionGroupsController from "./subscriptionGroupsController";

describe("subscription group deletion tenant scope", () => {
  let app: FastifyInstance;
  let ownWorkspaceId: string;
  let foreignWorkspaceId: string;

  async function createGroup(workspaceId: string) {
    const [created] = await db()
      .insert(subscriptionGroup)
      .values({
        workspaceId,
        name: randomUUID(),
        type: SubscriptionGroupType.OptOut,
        channel: ChannelType.Email,
      })
      .returning();
    if (!created) throw new Error("group fixture missing");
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
    TYPE_REFS.forEach((schema) => app.addSchema(schema));
    await app.register(subscriptionGroupsController);
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns 404 and keeps a group owned by another workspace", async () => {
    const foreign = await createGroup(foreignWorkspaceId);
    const response = await app.inject({
      method: "DELETE",
      url: "/",
      payload: { workspaceId: ownWorkspaceId, id: foreign.id },
    });
    expect(response.statusCode).toBe(404);
    const rows = await db()
      .select()
      .from(subscriptionGroup)
      .where(eq(subscriptionGroup.id, foreign.id));
    expect(rows).toHaveLength(1);
  });

  it("deletes a group owned by the authorized workspace", async () => {
    const own = await createGroup(ownWorkspaceId);
    const response = await app.inject({
      method: "DELETE",
      url: "/",
      payload: { workspaceId: ownWorkspaceId, id: own.id },
    });
    expect(response.statusCode).toBe(204);
    const rows = await db()
      .select()
      .from(subscriptionGroup)
      .where(eq(subscriptionGroup.id, own.id));
    expect(rows).toEqual([]);
  });
});
