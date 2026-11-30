import multipart from "@fastify/multipart";
import { fastifyRequestContext } from "@fastify/request-context";
import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import { upsertSegment } from "backend-lib/src/segments";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import fastify, { FastifyInstance } from "fastify";
import type { ApiOperationScope } from "isomorphic-lib/src/apiOperations";
import {
  MANUAL_SEGMENT_APPEND_HEADER,
  SEGMENT_ID_HEADER,
  WORKSPACE_ID_HEADER,
} from "isomorphic-lib/src/constants";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";
import { SegmentNodeType } from "isomorphic-lib/src/types";

// request context types
import type {} from "../buildApp";
import adminAuth from "../buildApp/adminAuth";
import segmentsController from "./segmentsController";

describe("manual segment CSV workspace boundary", () => {
  it("does not import into a segment owned by another workspace", async () => {
    const caller = unwrap(await createWorkspace({ name: randomUUID() }));
    const owner = unwrap(await createWorkspace({ name: randomUUID() }));
    const segmentId = randomUUID();
    unwrap(
      await upsertSegment({
        id: segmentId,
        name: "Foreign manual segment",
        workspaceId: owner.id,
        definition: {
          entryNode: {
            id: randomUUID(),
            type: SegmentNodeType.Manual,
            version: 1,
          },
          nodes: [],
        },
      }),
    );
    const app = fastify();
    TYPE_REFS.forEach((schema) => app.addSchema(schema));
    await app.register(multipart);
    await app.register(segmentsController);
    try {
      const boundary = "csv-workspace-regression";
      const response = await app.inject({
        method: "POST",
        url: "/upload-csv",
        headers: {
          [WORKSPACE_ID_HEADER]: caller.id,
          [SEGMENT_ID_HEADER]: segmentId,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="contacts.csv"\r\nContent-Type: text/csv\r\n\r\nid,email\ncontact,person@example.com\n\r\n--${boundary}--\r\n`,
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ message: "Segment not found." });
    } finally {
      await app.close();
    }
  });
});

describe("manual segment replacement machine scope", () => {
  let app: FastifyInstance;
  let workspaceId: string;

  async function apiKey(scopes: ApiOperationScope[]) {
    return unwrap(
      await createAdminApiKey({ workspaceId, name: randomUUID(), scopes }),
    ).apiKey;
  }

  function csvRequest(token: string, append?: string) {
    const boundary = "csv-scope-regression";
    return app.inject({
      method: "POST",
      url: "/api/admin/segments/upload-csv",
      headers: {
        authorization: `Bearer ${token}`,
        [WORKSPACE_ID_HEADER]: workspaceId,
        [SEGMENT_ID_HEADER]: randomUUID(),
        ...(append === undefined
          ? {}
          : { [MANUAL_SEGMENT_APPEND_HEADER]: append }),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="contacts.csv"\r\nContent-Type: text/csv\r\n\r\nid\ncontact\n\r\n--${boundary}--\r\n`,
    });
  }

  beforeEach(async () => {
    workspaceId = unwrap(await createWorkspace({ name: randomUUID() })).id;
    app = fastify();
    TYPE_REFS.forEach((schema) => app.addSchema(schema));
    await app.register(multipart);
    await app.register(fastifyRequestContext);
    await app.register(adminAuth);
    await app.register(segmentsController, { prefix: "/api/admin/segments" });
  });

  afterEach(async () => {
    await app.close();
  });

  it.each([[{}], [{ append: false }]])(
    "denies a write-only key replacement update %j",
    async (extra) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/segments/manual-segment/update",
        headers: {
          authorization: `Bearer ${await apiKey(["write"])}`,
          [WORKSPACE_ID_HEADER]: workspaceId,
        },
        payload: {
          workspaceId,
          segmentId: randomUUID(),
          userIds: [],
          ...extra,
        },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ message: "API key scope not granted" });
    },
  );

  it("requires the destructive grant for replacement CSV uploads", async () => {
    const write = await apiKey(["write"]);
    const denied = await Promise.all(
      [undefined, "false"].map((append) => csvRequest(write, append)),
    );
    expect(denied.map((response) => response.statusCode)).toEqual([403, 403]);
    const destructive = await apiKey(["destructive"]);
    expect((await csvRequest(destructive)).statusCode).toBe(404);
  });

  it("keeps append CSV uploads at the write grant", async () => {
    const response = await csvRequest(await apiKey(["write"]), "true");
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ message: "Segment not found." });
  });
});
