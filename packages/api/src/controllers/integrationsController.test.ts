import * as configModule from "backend-lib/src/config";
import { HUBSPOT_INTEGRATION_DEFINITION } from "backend-lib/src/constants";
import { db } from "backend-lib/src/db";
import { integration as dbIntegration } from "backend-lib/src/db/schema";
import { createWorkspace } from "backend-lib/src/workspaces";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import integrationsController from "./integrationsController";

describe("integrations upsert route", () => {
  let app: FastifyInstance;
  let workspaceId: string;
  const originalConfig = configModule.default;

  function setHubspotEnabled(hubspotEnabled: boolean) {
    jest
      .spyOn(configModule, "default")
      .mockImplementation(() => ({ ...originalConfig(), hubspotEnabled }));
  }

  function upsertHubspot() {
    return app.inject({
      method: "PUT",
      url: "/",
      payload: {
        workspaceId,
        name: HUBSPOT_INTEGRATION_DEFINITION.name,
        definition: HUBSPOT_INTEGRATION_DEFINITION.definition,
        enabled: true,
      },
    });
  }

  function findHubspot() {
    return db().query.integration.findFirst({
      where: eq(dbIntegration.workspaceId, workspaceId),
    });
  }

  beforeEach(async () => {
    const workspace = await createWorkspace({ name: randomUUID() }).then(
      unwrap,
    );
    workspaceId = workspace.id;
    app = fastify();
    await app.register(integrationsController);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  it("is unavailable for hubspot by default", async () => {
    const response = await upsertHubspot();
    expect(response.statusCode).toBe(404);
    expect(await findHubspot()).toBeUndefined();
  });

  it("is unavailable for hubspot when the flag is false", async () => {
    setHubspotEnabled(false);
    const response = await upsertHubspot();
    expect(response.statusCode).toBe(404);
    expect(await findHubspot()).toBeUndefined();
  });

  it("creates the hubspot integration when the flag is true", async () => {
    setHubspotEnabled(true);
    const response = await upsertHubspot();
    expect(response.statusCode).toBe(200);
    expect((await findHubspot())?.name).toBe(
      HUBSPOT_INTEGRATION_DEFINITION.name,
    );
  });
});
