import { fastifyRequestContext } from "@fastify/request-context";
import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import {
  newsletterWebhookReceipt,
  publisher,
  publisherSendgridAccount,
  publisherSuppression,
  sendingConnection,
} from "backend-lib/src/db/publisherSchema";
import {
  journey,
  workspace,
  workspaceMember,
  workspaceMemberRole,
} from "backend-lib/src/db/schema";
import { newsletterMailboxHash } from "backend-lib/src/newsletterDelivery";
import { createNewsletter, createPublisher } from "backend-lib/src/newsletters";
import { encrypt } from "backend-lib/src/secrets";
import { AuthMode, JourneyNodeType } from "backend-lib/src/types";
import { randomUUID } from "crypto";
import { eq, inArray } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { API_OPERATION_SCOPES } from "isomorphic-lib/src/apiOperations";
import { WORKSPACE_ID_HEADER } from "isomorphic-lib/src/constants";
import { NewsletterTrackingResponse } from "isomorphic-lib/src/publications";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";

// This fixture constructs Fastify directly; retain the real app's context types.
import type {} from "../buildApp";
import adminAuth from "../buildApp/adminAuth";
import publicationsController from "./publicationsController";

interface PublicationSummary {
  workspaceId: string;
  publisherId: string;
  name: string;
  slug: string;
}

let app: FastifyInstance;
let publisherId: string;
const workspaceIds: string[] = [];
let originalKey: string | undefined;
let originalEnvironmentKey: string | undefined;

beforeEach(async () => {
  originalKey = config().secretKey;
  originalEnvironmentKey = process.env.SECRET_KEY;
  process.env.SECRET_KEY = Buffer.alloc(32, 23).toString("base64");
  config().secretKey = process.env.SECRET_KEY;
  const parent = await createPublisher({
    name: `api-publisher-${randomUUID()}`,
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
});
afterEach(async () => {
  await app.close();
  if (workspaceIds.length)
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, workspaceIds.splice(0)));
  config().secretKey = originalKey;
  if (originalEnvironmentKey === undefined) delete process.env.SECRET_KEY;
  else process.env.SECRET_KEY = originalEnvironmentKey;
});

async function key(
  scopes: (typeof API_OPERATION_SCOPES)[number][],
  target = publisherId,
) {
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

describe("publication management API", () => {
  it("returns actual delivery summary totals for an empty publisher workspace", async () => {
    const result = await app.inject({
      method: "GET",
      url: `/api/admin/publications/delivery-summary?workspaceId=${publisherId}`,
      headers: headers(await key(["read"])),
    });
    expect(result.statusCode).toBe(200);
    const body = result.json<{
      data: { periodStart: string; periodEnd: string };
    }>();
    const stringMatcher: unknown = expect.any(String);
    expect(body).toEqual({
      data: {
        periodStart: stringMatcher,
        periodEnd: stringMatcher,
        observationsAvailable: true,
        summary: {
          sends: 0,
          delivered: 0,
          bounced: 0,
          dropped: 0,
          complaints: 0,
          resolvedOutcomes: 0,
          deliverabilityRate: null,
          observationsAvailable: true,
        },
      },
    });
    const periodStart = new Date(body.data.periodStart);
    const periodEnd = new Date(body.data.periodEnd);
    expect(periodStart.toISOString()).toBe(body.data.periodStart);
    expect(periodEnd.toISOString()).toBe(body.data.periodEnd);
    expect(periodEnd.getTime() - periodStart.getTime()).toBe(30 * 86400_000);
  });

  it("denies foreign credentials and missing read scope after warming the delivery summary cache", async () => {
    const url = `/api/admin/publications/delivery-summary?workspaceId=${publisherId}`;
    const warmed = await app.inject({
      method: "GET",
      url,
      headers: headers(await key(["read"])),
    });
    expect(warmed.statusCode).toBe(200);
    expect(warmed.json()).toMatchObject({ data: { summary: { sends: 0 } } });

    const foreign = await createPublisher({
      name: `foreign-summary-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const foreignAttempt = await app.inject({
      method: "GET",
      url,
      headers: headers(await key(["read"], foreign.id)),
    });
    expect(foreignAttempt.statusCode).toBe(401);
    expect(foreignAttempt.json()).not.toHaveProperty("data");

    const missingScopeAttempt = await app.inject({
      method: "GET",
      url,
      headers: headers(await key(["write"])),
    });
    expect(missingScopeAttempt.statusCode).toBe(403);
    expect(missingScopeAttempt.json()).not.toHaveProperty("data");
  });

  it("creates a separate workspace with membership for the authenticated manager", async () => {
    const email = `${randomUUID()}@example.test`;
    const [member] = await db()
      .insert(workspaceMember)
      .values({ email })
      .returning();
    if (!member) throw new Error("Missing member");
    try {
      await db().insert(workspaceMemberRole).values({
        workspaceId: publisherId,
        workspaceMemberId: member.id,
        role: "Admin",
      });
      app.addHook("onRequest", (request, _reply, done) => {
        request.requestContext.set("member", {
          id: member.id,
          email,
          createdAt: member.createdAt.toISOString(),
          emailVerified: member.emailVerified,
        });
        done();
      });
      const result = await app.inject({
        method: "POST",
        url: "/api/admin/publications/publisher",
        headers: headers(await key([...API_OPERATION_SCOPES])),
        payload: {
          workspaceId: publisherId,
          name: `new-workspace-${randomUUID()}`,
          createNewWorkspace: true,
        },
      });
      expect(result.statusCode).toBe(200);
      const created = result.json<{
        data: { workspaceId: string; type: string };
      }>().data;
      workspaceIds.push(created.workspaceId);
      expect(created.workspaceId).not.toBe(publisherId);
      expect(created.type).toBe("Parent");
      expect(
        await db()
          .select()
          .from(workspaceMemberRole)
          .where(eq(workspaceMemberRole.workspaceId, created.workspaceId)),
      ).toEqual([
        expect.objectContaining({
          workspaceMemberId: member.id,
          role: "Admin",
        }),
      ]);
    } finally {
      await db()
        .delete(workspaceMemberRole)
        .where(eq(workspaceMemberRole.workspaceMemberId, member.id));
      await db()
        .delete(workspaceMember)
        .where(eq(workspaceMember.id, member.id));
    }
  });

  it("does not let workspace-scoped bearer keys create another root workspace", async () => {
    const name = `denied-workspace-${randomUUID()}`;
    const result = await app.inject({
      method: "POST",
      url: "/api/admin/publications/publisher",
      headers: headers(await key([...API_OPERATION_SCOPES])),
      payload: { workspaceId: publisherId, name, createNewWorkspace: true },
    });
    expect(result.statusCode).toBe(403);
    expect(result.json()).toMatchObject({
      code: "workspace_creation_requires_session",
    });
    expect(
      await db().select().from(workspace).where(eq(workspace.name, name)),
    ).toEqual([]);
  });

  it("creates independent newsletter resources through the authenticated publisher", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/publications/",
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        name: "AI Stock News",
        slug: "aistocknews",
      },
    });
    expect(created.statusCode).toBe(200);
    const publication = created.json<{ data: PublicationSummary }>().data;
    expect(publication).toMatchObject({
      publisherId,
      slug: "aistocknews",
      name: "AI Stock News",
    });
    workspaceIds.push(publication.workspaceId);
    expect(publication.workspaceId).not.toBe(publisherId);
    const list = await app.inject({
      method: "GET",
      url: `/api/admin/publications/?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json<{ data: PublicationSummary[] }>().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workspaceId: publication.workspaceId }),
      ]),
    );
  });

  it("allows read-key contact queries but prevents credential administration and suppression removal", async () => {
    const apiKey = await key(["read"]);
    const search = await app.inject({
      method: "POST",
      url: "/api/admin/publications/contacts/search",
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        searchTerm: "nobody@example.com",
        limit: 10,
      },
    });
    expect(search.statusCode).toBe(200);
    expect(
      search.json<{ data: { contacts: unknown[] } }>().data.contacts,
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/admin/publications/infrastructure/accounts",
          headers: headers(apiKey),
          payload: {
            workspaceId: publisherId,
            name: "Unauthorized",
            provider: "SendGrid",
            managementApiKey: "not-authorized",
          },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/admin/publications/suppressions/deactivate",
          headers: headers(apiKey),
          payload: { workspaceId: publisherId, suppressionId: randomUUID() },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      await db()
        .select()
        .from(publisherSendgridAccount)
        .where(eq(publisherSendgridAccount.publisherId, publisherId)),
    ).toEqual([]);
  });

  it("requires all independent grants for stored management credentials and never returns the key", async () => {
    const partialGrants: (typeof API_OPERATION_SCOPES)[number][][] = [
      ["write"],
      ["sensitive"],
      ["read", "write", "sensitive"],
    ];
    await Promise.all(
      partialGrants.map(async (scopes) => {
        const apiKey = await key(scopes);
        expect(
          (
            await app.inject({
              method: "PUT",
              url: "/api/admin/publications/infrastructure/accounts",
              headers: headers(apiKey),
              payload: {
                workspaceId: publisherId,
                name: "Partial grant",
                provider: "SendGrid",
                managementApiKey: "partial-grant-must-not-be-stored",
              },
            })
          ).statusCode,
        ).toBe(403);
      }),
    );
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const value = "SG.management_test_id.management_test_secret";
    const configured = await app.inject({
      method: "PUT",
      url: "/api/admin/publications/infrastructure/accounts",
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        name: "First account",
        provider: "SendGrid",
        managementApiKey: value,
        region: "global",
      },
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.body).not.toContain(value);
    const read = await app.inject({
      method: "GET",
      url: `/api/admin/publications/infrastructure?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
    expect(read.statusCode).toBe(200);
    expect(read.body).not.toContain(value);
    expect(read.body).not.toContain("encryptedManagementKey");
    expect(read.body).not.toContain("encryptedApiKey");
  });

  it("supports two local accounts, optional defaults and newsletter-scoped redacted choices through authenticated HTTP", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const child = await createNewsletter({
      publisherId,
      name: "Selection newsletter",
      slug: "selection-newsletter",
    });
    workspaceIds.push(child.workspaceId);
    const childKey = await key(["read"], child.workspaceId);
    const create = async (name: string) => {
      const response = await app.inject({
        method: "PUT",
        url: "/api/admin/publications/infrastructure/accounts",
        headers: headers(apiKey),
        payload: {
          workspaceId: publisherId,
          name,
          provider: "SendGrid",
          managementApiKey: `SG.management_${name}.fixture_secret`,
          apiKey: `SG.runtime_${name}.fixture_secret`,
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json<{
        data: { id: string; connectionId: string; allowRealSends: boolean };
      }>().data;
    };
    const first = await create("first");
    const second = await create("second");
    expect(first.id).not.toBe(second.id);
    expect(first.allowRealSends).toBe(false);
    const choices = () =>
      app.inject({
        method: "GET",
        url: `/api/admin/publications/sending-options?workspaceId=${child.workspaceId}`,
        headers: headers(childKey, child.workspaceId),
      });
    const unconfigured = await choices();
    expect(unconfigured.statusCode).toBe(200);
    const { data: unconfiguredData } = unconfigured.json<{
      data: { routed: boolean; accounts: unknown[] };
    }>();
    expect(unconfiguredData.routed).toBe(false);
    expect(unconfiguredData.accounts).toEqual(expect.any(Array));
    expect(unconfigured.body).not.toMatch(
      /fixture_secret|allowRealSends|hasManagementKey|encrypted|callbackBaseUrl/,
    );
    const route = (entries: unknown[]) =>
      app.inject({
        method: "PUT",
        url: "/api/admin/publications/infrastructure/routing",
        headers: headers(apiKey),
        payload: {
          workspaceId: publisherId,
          newsletterId: child.workspaceId,
          replaceInherited: true,
          entries,
        },
      });
    const save = await route([
      { accountId: second.id, lane: { mode: "automatic" } },
    ]);
    expect(save.statusCode).toBe(200);
    expect(
      (await choices()).json<{ data: { routed: boolean } }>().data.routed,
    ).toBe(true);
    const clear = await app.inject({
      method: "PUT",
      url: "/api/admin/publications/infrastructure/routing",
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        newsletterId: child.workspaceId,
        entries: [],
      },
    });
    expect(clear.statusCode).toBe(200);
    expect(
      (await choices()).json<{ data: { routed: boolean } }>().data.routed,
    ).toBe(false);
    const removed = await app.inject({
      method: "PUT",
      url: "/api/admin/publications/infrastructure/defaults",
      headers: headers(apiKey),
      payload: { workspaceId: publisherId },
    });
    expect(removed.statusCode).toBe(404);
    const inventory = await app.inject({
      method: "GET",
      url: `/api/admin/publications/infrastructure?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
    const { data } = inventory.json<{ data: Record<string, unknown> }>();
    expect(data.accounts).toHaveLength(2);
    expect(data).not.toHaveProperty("account");
    expect(data).not.toHaveProperty("routes");
    const removedRoutes = await Promise.all(
      [
        "/infrastructure/account",
        "/infrastructure/routes",
        "/infrastructure/connections",
      ].map((path) =>
        app.inject({
          method: "PUT",
          url: `/api/admin/publications${path}`,
          headers: headers(apiKey),
          payload: { workspaceId: publisherId },
        }),
      ),
    );
    removedRoutes.forEach((response) => expect(response.statusCode).toBe(404));
    const closedGates = await app.inject({
      method: "PUT",
      url: "/api/admin/publications/infrastructure/accounts",
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        id: first.id,
        name: "Cannot enable sends",
        provider: "SendGrid",
        allowRealSends: true,
      },
    });
    expect(closedGates.statusCode).toBe(200);
    expect(
      closedGates.json<{ data: { allowRealSends: boolean } }>().data
        .allowRealSends,
    ).toBe(false);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/admin/publications/sends?workspaceId=${publisherId}&accountId=${second.id}&limit=25&offset=0`,
          headers: headers(apiKey),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/admin/publications/sends?workspaceId=${publisherId}&accountId=${randomUUID()}&limit=25`,
          headers: headers(apiKey),
        })
      ).statusCode,
    ).toBe(404);
  });
  it("saves, reads and clears a newsletter default sender without any email provider", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const child = await createNewsletter({
      publisherId,
      name: "Sender newsletter",
      slug: "sender-newsletter",
    });
    workspaceIds.push(child.workspaceId);
    const url = "/api/admin/publications/infrastructure/default-sender";
    const read = async () =>
      (
        await app.inject({
          method: "GET",
          url: `${url}?workspaceId=${publisherId}&newsletterId=${child.workspaceId}`,
          headers: headers(apiKey),
        })
      ).json<{ data: { sender: string | null } }>().data.sender;
    const save = (sender: string | null) =>
      app.inject({
        method: "PUT",
        url,
        headers: headers(apiKey),
        payload: {
          workspaceId: publisherId,
          newsletterId: child.workspaceId,
          sender,
        },
      });
    expect(await read()).toBeNull();
    expect((await save("Ronin Weekly <news@ronin.example>")).statusCode).toBe(
      200,
    );
    expect(await read()).toBe("Ronin Weekly <news@ronin.example>");
    const rejected = await save("not an address");
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json<{ code: string }>().code).toBe(
      "invalid_default_sender",
    );
    expect(await read()).toBe("Ronin Weekly <news@ronin.example>");
    expect((await save(null)).statusCode).toBe(200);
    expect(await read()).toBeNull();
    const foreign = await createPublisher({
      name: `foreign-publisher-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const denied = await app.inject({
      method: "PUT",
      url,
      headers: headers(
        await key([...API_OPERATION_SCOPES], foreign.id),
        foreign.id,
      ),
      payload: {
        workspaceId: foreign.id,
        newsletterId: child.workspaceId,
        sender: "a@ronin.example",
      },
    });
    expect(denied.statusCode).toBe(404);
    expect(await read()).toBeNull();
  });
  it("does not let a child credential become a publisher credential", async () => {
    const child = await createNewsletter({
      publisherId,
      name: "Scoped child",
      slug: "scoped-child",
    });
    workspaceIds.push(child.workspaceId);
    const childKey = await key([...API_OPERATION_SCOPES], child.workspaceId);
    const attempt = await app.inject({
      method: "GET",
      url: `/api/admin/publications/?workspaceId=${publisherId}`,
      headers: headers(childKey, publisherId),
    });
    expect(attempt.statusCode).toBe(401);
    const ownScopeAttempt = await app.inject({
      method: "GET",
      url: `/api/admin/publications/?workspaceId=${child.workspaceId}`,
      headers: headers(childKey, child.workspaceId),
    });
    expect(ownScopeAttempt.statusCode).toBe(404);
  });

  it("refuses to adopt a foreign root workspace even with a publisher administrator key", async () => {
    const foreign = await createPublisher({ name: `foreign-${randomUUID()}` });
    workspaceIds.push(foreign.id);
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const response = await app.inject({
      method: "POST",
      url: "/api/admin/publications/adopt",
      headers: headers(apiKey),
      payload: {
        workspaceId: publisherId,
        newsletterId: foreign.id,
        slug: "foreign",
      },
    });
    expect(response.statusCode).toBe(409);
    const [unchanged] = await db()
      .select()
      .from(workspace)
      .where(eq(workspace.id, foreign.id));
    expect(unchanged?.parentWorkspaceId).toBeNull();
  });

  it("keeps tracking domain setup local, redacted, pending and restricted to publisher managers", async () => {
    const child = await createNewsletter({
      publisherId,
      name: "Tracking child",
      slug: "tracking-child",
    });
    workspaceIds.push(child.workspaceId);
    const readKey = await key(["read"]);
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const payload = {
      workspaceId: publisherId,
      newsletterId: child.workspaceId,
      domain: `${randomUUID()}.example.com`,
    };
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/admin/publications/tracking-domains",
          headers: headers(readKey),
          payload,
        })
      ).statusCode,
    ).toBe(403);
    const configured = await app.inject({
      method: "PUT",
      url: "/api/admin/publications/tracking-domains",
      headers: headers(apiKey),
      payload,
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.json<NewsletterTrackingResponse>().data.domains).toEqual([
      expect.objectContaining({
        newsletterId: child.workspaceId,
        hostname: `dt.${payload.domain}`,
        status: "pending",
        isCurrent: true,
      }),
    ]);
    const list = await app.inject({
      method: "GET",
      url: `/api/admin/publications/tracking-domains?workspaceId=${publisherId}&newsletterId=${child.workspaceId}`,
      headers: headers(readKey),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json<NewsletterTrackingResponse>().data.domains).toHaveLength(
      1,
    );
    for (const forbidden of [
      "customHostnameId",
      "cloudflareTrackingApiToken",
      "openTrackingRelaySecret",
      "Authorization",
    ])
      expect(list.body).not.toContain(forbidden);
    const originalGate = config().cloudflareTrackingAllowProvisioning;
    config().cloudflareTrackingAllowProvisioning = false;
    try {
      const provision = await app.inject({
        method: "POST",
        url: "/api/admin/publications/tracking-domains/provision",
        headers: headers(apiKey),
        payload: { workspaceId: publisherId, newsletterId: child.workspaceId },
      });
      expect(provision.statusCode).toBe(409);
      expect(provision.json()).toEqual({
        code: "tracking_provisioning_disabled",
        message: "tracking provisioning disabled",
      });
    } finally {
      config().cloudflareTrackingAllowProvisioning = originalGate;
    }
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/admin/publications/tracking-domains/verify",
          headers: headers(readKey),
          payload: {
            workspaceId: publisherId,
            newsletterId: child.workspaceId,
          },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("does not let another publisher read or configure a newsletter's tracking hostname", async () => {
    const child = await createNewsletter({
      publisherId,
      name: "Isolated tracking child",
      slug: "isolated-tracking-child",
    });
    workspaceIds.push(child.workspaceId);
    const foreign = await createPublisher({
      name: `foreign-tracking-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const foreignKey = await key([...API_OPERATION_SCOPES], foreign.id);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/admin/publications/tracking-domains?workspaceId=${foreign.id}&newsletterId=${child.workspaceId}`,
          headers: headers(foreignKey, foreign.id),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/admin/publications/tracking-domains",
          headers: headers(foreignKey, foreign.id),
          payload: {
            workspaceId: foreign.id,
            newsletterId: child.workspaceId,
            domain: `${randomUUID()}.example.com`,
          },
        })
      ).statusCode,
    ).toBe(403);
  });
  it("lists only eligible welcome journeys inside the authorized workspace", async () => {
    const own = await createNewsletter({
      publisherId,
      name: "Welcome destination",
      slug: "welcome-destination",
    });
    workspaceIds.push(own.workspaceId);
    const foreign = await createPublisher({
      name: `foreign-welcome-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const sibling = await createNewsletter({
      publisherId: foreign.id,
      name: "Foreign",
      slug: "foreign",
    });
    workspaceIds.push(sibling.workspaceId);
    const eligibleId = randomUUID();
    const definition = {
      entryNode: {
        type: JourneyNodeType.EventEntryNode,
        event: "Welcome",
        child: JourneyNodeType.ExitNode,
      },
      nodes: [],
      exitNode: { type: JourneyNodeType.ExitNode },
    };
    await db()
      .insert(journey)
      .values([
        {
          id: eligibleId,
          workspaceId: own.workspaceId,
          name: "Eligible welcome",
          status: "Running",
          definition,
        },
        {
          workspaceId: own.workspaceId,
          name: "Draft welcome",
          status: "NotStarted",
          definition,
        },
        {
          workspaceId: own.workspaceId,
          name: "Keyed welcome",
          status: "Running",
          definition: {
            ...definition,
            entryNode: { ...definition.entryNode, key: "properties.key" },
          },
        },
        {
          workspaceId: own.workspaceId,
          name: "Wildcard welcome",
          status: "Running",
          definition: {
            ...definition,
            entryNode: { ...definition.entryNode, event: "Welcome*" },
          },
        },
        {
          workspaceId: sibling.workspaceId,
          name: "Foreign welcome",
          status: "Running",
          definition,
        },
      ]);
    const result = await app.inject({
      method: "GET",
      url: `/api/admin/publications/automations/options?workspaceId=${publisherId}`,
      headers: headers(await key(["read"])),
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      data: {
        welcomeJourneys: [
          {
            id: eligibleId,
            name: "Eligible welcome",
            newsletterId: own.workspaceId,
          },
        ],
      },
    });
  });

  describe("held mailbox routes", () => {
    const route = "/api/admin/publications/held-mailboxes";
    let accountId: string;
    let connectionId: string;
    beforeEach(async () => {
      accountId = randomUUID();
      connectionId = randomUUID();
      await db()
        .insert(publisherSendgridAccount)
        .values({ id: accountId, publisherId, name: "Held account" });
      await db().insert(sendingConnection).values({
        id: connectionId,
        publisherId,
        accountId,
        username: "held",
        administrativeEmail: "admin@example.com",
      });
    });
    afterEach(async () => {
      await db()
        .delete(newsletterWebhookReceipt)
        .where(eq(newsletterWebhookReceipt.connectionId, connectionId));
      await db()
        .delete(sendingConnection)
        .where(eq(sendingConnection.id, connectionId));
      await db()
        .delete(publisherSendgridAccount)
        .where(eq(publisherSendgridAccount.id, accountId));
    });
    async function hold() {
      const [row] = await db()
        .insert(newsletterWebhookReceipt)
        .values({
          connectionId,
          eventId: randomUUID(),
          mailboxHash: newsletterMailboxHash("reader@example.com"),
          negative: true,
          encryptedPayload: encrypt(
            JSON.stringify({
              event: "unsubscribe",
              email: "reader@example.com",
              timestamp: 1,
            }),
          ),
        })
        .returning();
      return row!.id;
    }
    const receiptState = async (id: string) =>
      (
        await db()
          .select()
          .from(newsletterWebhookReceipt)
          .where(eq(newsletterWebhookReceipt.id, id))
      )[0]!;
    const actions = (receiptId: string) =>
      [
        ["POST", `${route}/release`, { workspaceId: publisherId, receiptId }],
        ["POST", `${route}/suppress`, { workspaceId: publisherId, receiptId }],
        [
          "PUT",
          `${route}/settings`,
          { workspaceId: publisherId, mode: "suppress", afterHours: 24 },
        ],
      ] as const;
    const statuses = (apiKey: string, receiptId: string) =>
      Promise.all(
        actions(receiptId).map(
          async ([method, url, payload]) =>
            (
              await app.inject({
                method,
                url,
                headers: headers(apiKey),
                payload,
              })
            ).statusCode,
        ),
      );

    it("lists held mailboxes with a read key and never returns the address", async () => {
      const receiptId = await hold();
      const result = await app.inject({
        method: "GET",
        url: `${route}?workspaceId=${publisherId}`,
        headers: headers(await key(["read"])),
      });
      expect(result.statusCode).toBe(200);
      expect(result.json<{ data: unknown[] }>().data).toEqual([
        expect.objectContaining({
          receiptId,
          mailbox: "r***@example.com",
          reason: "unsubscribe",
          status: "unmatched",
          newsletterId: null,
        }),
      ]);
      expect(result.body).not.toContain("reader@example.com");
      const settings = await app.inject({
        method: "GET",
        url: `${route}/settings?workspaceId=${publisherId}`,
        headers: headers(await key(["read"])),
      });
      expect(settings.json()).toMatchObject({
        data: { mode: "off", afterHours: 24, newsletters: [] },
      });
    });

    it("requires the destructive grant for release, suppress and the setting, and the read grant for reads", async () => {
      const receiptId = await hold();
      const insufficient: (typeof API_OPERATION_SCOPES)[number][][] = [
        ["read"],
        ["write"],
        ["read", "write", "sensitive"],
      ];
      const results = await Promise.all(
        insufficient.map(async (scopes) =>
          statuses(await key(scopes), receiptId),
        ),
      );
      expect(results).toEqual(insufficient.map(() => [403, 403, 403]));
      expect((await receiptState(receiptId)).resolvedAt).toBeNull();
      const destructive = await key(["destructive"]);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `${route}?workspaceId=${publisherId}`,
            headers: headers(destructive),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `${route}/settings?workspaceId=${publisherId}`,
            headers: headers(destructive),
          })
        ).statusCode,
      ).toBe(403);
    });

    it("releases, suppresses and configures with a destructive key and records the key as the actor", async () => {
      const released = await hold();
      const suppressed = await hold();
      const apiKey = await key(["destructive"]);
      const [releaseAction, suppressAction, settingsAction] = actions(released);
      const release = await app.inject({
        method: releaseAction[0],
        url: releaseAction[1],
        headers: headers(apiKey),
        payload: releaseAction[2],
      });
      expect(release.statusCode).toBe(200);
      expect(release.json()).toMatchObject({
        data: { receiptId: released, resolution: "released" },
      });
      expect(await receiptState(released)).toMatchObject({
        resolution: "released",
      });
      expect((await receiptState(released)).resolvedBy).toMatch(/^api-key:/);
      const suppress = await app.inject({
        method: suppressAction[0],
        url: suppressAction[1],
        headers: headers(apiKey),
        payload: { ...suppressAction[2], receiptId: suppressed },
      });
      expect(suppress.statusCode).toBe(200);
      expect(
        await db()
          .select()
          .from(publisherSuppression)
          .where(eq(publisherSuppression.publisherId, publisherId)),
      ).toEqual([
        expect.objectContaining({
          reason: "manual",
          active: true,
          mailboxHash: newsletterMailboxHash("reader@example.com"),
        }),
      ]);
      const settings = await app.inject({
        method: settingsAction[0],
        url: settingsAction[1],
        headers: headers(apiKey),
        payload: settingsAction[2],
      });
      expect(settings.statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `${route}/settings?workspaceId=${publisherId}`,
            headers: headers(await key(["read"])),
          })
        ).json(),
      ).toMatchObject({ data: { mode: "suppress", afterHours: 24 } });
      const repeat = await app.inject({
        method: releaseAction[0],
        url: releaseAction[1],
        headers: headers(apiKey),
        payload: releaseAction[2],
      });
      expect(repeat.statusCode).toBe(404);
    });

    it("rejects out-of-range settings and refuses foreign publisher keys", async () => {
      const receiptId = await hold();
      const apiKey = await key(["destructive"]);
      const invalidHours = await Promise.all(
        [0, 721].map(
          async (afterHours) =>
            (
              await app.inject({
                method: "PUT",
                url: `${route}/settings`,
                headers: headers(apiKey),
                payload: {
                  workspaceId: publisherId,
                  mode: "release",
                  afterHours,
                },
              })
            ).statusCode,
        ),
      );
      expect(invalidHours).toEqual([400, 400]);
      const foreign = await createPublisher({
        name: `foreign-held-${randomUUID()}`,
      });
      workspaceIds.push(foreign.id);
      const foreignKey = await key(["read", "destructive"], foreign.id);
      expect(await statuses(foreignKey, receiptId)).toEqual([401, 401, 401]);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `${route}?workspaceId=${publisherId}`,
            headers: headers(foreignKey),
          })
        ).statusCode,
      ).toBe(401);
      expect((await receiptState(receiptId)).resolvedAt).toBeNull();
    });

    it.each([
      ["Viewer", 403],
      ["Author", 403],
      ["WorkspaceManager", 200],
      ["Admin", 200],
    ] as const)(
      "applies the %s browser role to a mutation made with a destructive key",
      async (role, status) => {
        const receiptId = await hold();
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
              workspaceName: "Held workspace",
              role,
            },
          ]);
          done();
        });
        const result = await app.inject({
          method: "POST",
          url: `${route}/release`,
          headers: headers(await key(["destructive"])),
          payload: { workspaceId: publisherId, receiptId },
        });
        expect(result.statusCode).toBe(status);
        expect((await receiptState(receiptId)).resolvedAt !== null).toBe(
          status === 200,
        );
      },
    );

    describe("history route", () => {
      const history = "/api/admin/publications/history";
      const read = async (apiKey: string, query = "") =>
        app.inject({
          method: "GET",
          url: `${history}?workspaceId=${publisherId}${query}`,
          headers: headers(apiKey),
        });
      async function change() {
        const receiptId = await hold();
        const apiKey = await key(["destructive"]);
        const [release, , settings] = actions(receiptId);
        const first = await app.inject({
          method: release[0],
          url: release[1],
          headers: headers(apiKey),
          payload: release[2],
        });
        const second = await app.inject({
          method: settings[0],
          url: settings[1],
          headers: headers(apiKey),
          payload: settings[2],
        });
        expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
        return receiptId;
      }

      it("returns recorded changes to a read key, newest first, without the mailbox address", async () => {
        const receiptId = await change();
        const result = await read(await key(["read"]));
        expect(result.statusCode).toBe(200);
        const { items, nextCursor } = result.json<{
          data: {
            items: { action: string; actor: string; targetId: string }[];
            nextCursor: string | null;
          };
        }>().data;
        expect(nextCursor).toBeNull();
        expect(items.map((item) => item.action)).toEqual([
          "held_mailbox.settings",
          "held_mailbox.release",
        ]);
        expect(items[1]).toMatchObject({ targetId: receiptId });
        expect(items.every((item) => item.actor.startsWith("api-key:"))).toBe(
          true,
        );
        expect(result.body).not.toContain("reader@example.com");
        const filtered = await read(
          await key(["read"]),
          "&action=held_mailbox.rel&limit=1",
        );
        expect(
          filtered.json<{ data: { items: unknown[] } }>().data.items,
        ).toHaveLength(1);
      });

      it("requires the read grant and rejects other grants", async () => {
        await change();
        const insufficient: (typeof API_OPERATION_SCOPES)[number][][] = [
          ["write"],
          ["sensitive"],
          ["destructive"],
          ["write", "sensitive", "destructive"],
        ];
        const statusesFor = await Promise.all(
          insufficient.map(
            async (scopes) => (await read(await key(scopes))).statusCode,
          ),
        );
        expect(statusesFor).toEqual([403, 403, 403, 403]);
        expect((await read(await key(["read"]))).statusCode).toBe(200);
      });

      it("rejects malformed filters and refuses a foreign publisher key", async () => {
        const apiKey = await key(["read"]);
        const malformed = await Promise.all(
          ["&action=Bad Action", "&before=nope", "&limit=101", "&limit=0"].map(
            async (query) => (await read(apiKey, query)).statusCode,
          ),
        );
        expect(malformed).toEqual([400, 400, 400, 400]);
        const foreign = await createPublisher({
          name: `foreign-history-${randomUUID()}`,
        });
        workspaceIds.push(foreign.id);
        expect((await read(await key(["read"], foreign.id))).statusCode).toBe(
          401,
        );
      });

      it.each([
        ["Viewer", 403],
        ["Author", 403],
        ["WorkspaceManager", 200],
        ["Admin", 200],
      ] as const)("applies the %s browser role", async (role, status) => {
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
              workspaceName: "Held workspace",
              role,
            },
          ]);
          done();
        });
        expect((await read(await key(["read"]))).statusCode).toBe(status);
      });
    });
  });
});

interface SessionUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
}

describe("publisher setup by browser session", () => {
  let sessionApp: FastifyInstance;
  let sessionMember: SessionUser | undefined;
  let originalAuthMode: AuthMode;

  beforeEach(async () => {
    originalAuthMode = config().authMode;
    sessionMember = undefined;
    sessionApp = fastify();
    TYPE_REFS.forEach((definition) => sessionApp.addSchema(definition));
    await sessionApp.register(fastifyRequestContext);
    // session member
    sessionApp.addHook("preHandler", (request, _reply, done) => {
      if (sessionMember) request.requestContext.set("member", sessionMember);
      done();
    });
    await sessionApp.register(publicationsController, {
      prefix: "/api/publications",
    });
  });
  afterEach(async () => {
    config().authMode = originalAuthMode;
    await sessionApp.close();
  });

  async function plainWorkspace() {
    const [row] = await db()
      .insert(workspace)
      .values({ name: `session-${randomUUID()}` })
      .returning();
    if (!row) throw new Error("Missing workspace");
    workspaceIds.push(row.id);
    return row;
  }

  async function memberWithRole(
    workspaceId: string,
    role?: "Admin" | "WorkspaceManager" | "Author" | "Viewer",
  ) {
    const [member] = await db()
      .insert(workspaceMember)
      .values({ email: `${randomUUID()}@example.test` })
      .returning();
    if (!member) throw new Error("Missing member");
    if (role)
      await db()
        .insert(workspaceMemberRole)
        .values({ workspaceId, workspaceMemberId: member.id, role });
    return member;
  }

  function sessionUser(id: string): SessionUser {
    return {
      id,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date().toISOString(),
    };
  }

  function setup(payload: Record<string, unknown>) {
    return sessionApp.inject({
      method: "POST",
      url: "/api/publications/publisher",
      payload,
    });
  }

  it("lets the single-tenant session opt in an existing workspace and create a new one", async () => {
    config().authMode = "single-tenant";
    sessionMember = sessionUser("anonymous");
    const existing = await plainWorkspace();
    const optIn = await setup({
      workspaceId: existing.id,
      name: existing.name,
    });
    expect(optIn.statusCode).toBe(200);
    expect(optIn.json()).toMatchObject({
      data: { workspaceId: existing.id, type: "Parent" },
    });
    const name = `single-tenant-new-${randomUUID()}`;
    const created = await setup({
      workspaceId: publisherId,
      name,
      createNewWorkspace: true,
    });
    expect(created.statusCode).toBe(200);
    const createdId = created.json<{ data: { id: string } }>().data.id;
    workspaceIds.push(createdId);
    expect(createdId).not.toBe(publisherId);
    expect(
      await db()
        .select()
        .from(workspaceMemberRole)
        .where(eq(workspaceMemberRole.workspaceId, createdId)),
    ).toHaveLength(0);
  });

  it("maps publisher setup rejections to their HTTP status", async () => {
    config().authMode = "single-tenant";
    sessionMember = sessionUser("anonymous");
    const existing = await plainWorkspace();
    const missing = await setup({ workspaceId: randomUUID(), name: "Missing" });
    expect(missing.statusCode).toBe(404);
    const taken = await setup({
      workspaceId: existing.id,
      name: existing.name,
      createNewWorkspace: true,
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: "workspace_name_taken" });
    const blank = await setup({ workspaceId: existing.id, name: "   " });
    expect(blank.statusCode).toBe(400);
  });

  it.each([undefined, "Viewer", "Author"] as const)(
    "refuses a google member with role %s with 403",
    async (role) => {
      config().authMode = "google";
      const target = await plainWorkspace();
      sessionMember = sessionUser((await memberWithRole(target.id, role)).id);
      const optIn = await setup({ workspaceId: target.id, name: target.name });
      expect(optIn.statusCode).toBe(403);
      const created = await setup({
        workspaceId: target.id,
        name: `denied-${randomUUID()}`,
        createNewWorkspace: true,
      });
      expect(created.statusCode).toBe(403);
      expect(
        await db()
          .select()
          .from(publisher)
          .where(eq(publisher.workspaceId, target.id)),
      ).toHaveLength(0);
    },
  );

  it.each(["Admin", "WorkspaceManager"] as const)(
    "lets a google %s member set up a publisher",
    async (role) => {
      config().authMode = "google";
      const target = await plainWorkspace();
      sessionMember = sessionUser((await memberWithRole(target.id, role)).id);
      const response = await setup({
        workspaceId: target.id,
        name: target.name,
      });
      expect(response.statusCode).toBe(200);
    },
  );

  it.each(["google", "multi-tenant", "anonymous"] as const)(
    "does not let the single-tenant member id bypass the check in %s mode",
    async (mode) => {
      config().authMode = mode;
      sessionMember = sessionUser("anonymous");
      const target = await plainWorkspace();
      const response = await setup({
        workspaceId: target.id,
        name: target.name,
      });
      expect(response.statusCode).toBe(403);
      expect(
        await db()
          .select()
          .from(publisher)
          .where(eq(publisher.workspaceId, target.id)),
      ).toHaveLength(0);
    },
  );
});
