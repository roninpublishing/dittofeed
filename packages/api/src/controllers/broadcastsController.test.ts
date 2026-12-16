import { db } from "backend-lib/src/db";
import { broadcast } from "backend-lib/src/db/schema";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";

import broadcastsController from "./broadcastsController";

describe("legacy broadcast rename tenant scope", () => {
  let app: FastifyInstance;
  let ownWorkspaceId: string;
  let foreignWorkspaceId: string;

  async function createBroadcast(workspaceId: string, name: string) {
    const [created] = await db()
      .insert(broadcast)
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
    TYPE_REFS.forEach((schema) => app.addSchema(schema));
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
      .from(broadcast)
      .where(eq(broadcast.id, foreign.id));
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
