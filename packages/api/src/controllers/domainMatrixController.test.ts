/* eslint-disable no-await-in-loop */
import { fastifyRequestContext } from "@fastify/request-context";
import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import {
  publisherSendgridAccount,
  sendingConnection,
} from "backend-lib/src/db/publisherSchema";
import { workspace } from "backend-lib/src/db/schema";
import { createNewsletter, createPublisher } from "backend-lib/src/newsletters";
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

describe("domain matrix and per-account report routes", () => {
  const base = "/api/admin/publications";
  const workspaceIds: string[] = [];
  let app: FastifyInstance;
  let publisherId: string;
  let newsletterId: string;
  let accountIds: string[];
  let connectionIds: string[];
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    process.env.SECRET_KEY = Buffer.alloc(32, 37).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    const parent = await createPublisher({
      name: `matrix-publisher-${randomUUID()}`,
    });
    publisherId = parent.id;
    workspaceIds.push(parent.id);
    const child = await createNewsletter({
      publisherId,
      name: "Matrix newsletter",
      slug: "matrix-newsletter",
    });
    newsletterId = child.workspaceId;
    workspaceIds.push(newsletterId);
    app = fastify();
    TYPE_REFS.forEach((definition) => app.addSchema(definition));
    await app.register(fastifyRequestContext);
    await app.register(adminAuth);
    await app.register(publicationsController, { prefix: base });
    accountIds = [randomUUID(), randomUUID()];
    connectionIds = [randomUUID(), randomUUID()];
    await db()
      .insert(publisherSendgridAccount)
      .values([
        { id: accountIds[0]!, publisherId, name: "Alpha" },
        {
          id: accountIds[1]!,
          publisherId,
          name: "Beta",
          provider: "Telnyx" as const,
        },
      ]);
    await db()
      .insert(sendingConnection)
      .values(
        accountIds.map((accountId, index) => ({
          id: connectionIds[index]!,
          publisherId,
          accountId,
          username: index === 0 ? "matrix-0" : "",
          administrativeEmail: "admin@example.com",
          senderDomains: ["news.example.com"],
          provisioning: {
            inspectedAt: "2026-12-01T10:00:00.000Z",
            ready: index === 0,
            domains: [
              {
                domain: "news.example.com",
                subdomain: "",
                valid: index === 0,
                status: index === 0 ? "verified" : "pending",
                dns: [],
              },
            ],
          },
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
  function get(apiKey: string, path: string, target = publisherId) {
    return app.inject({
      method: "GET",
      url: `${base}${path}`,
      headers: {
        authorization: `Bearer ${apiKey}`,
        [WORKSPACE_ID_HEADER]: target,
      },
    });
  }
  const matrixPath = () =>
    `/infrastructure/domains/matrix?workspaceId=${publisherId}`;

  it("serves the matrix with capabilities and per-account states to a read key only", async () => {
    const reader = await key(["read"]);
    const result = await get(reader, matrixPath());
    expect(result.statusCode).toBe(200);
    const { data } = result.json<{
      data: {
        trucks: {
          name: string;
          provider: string;
          capabilities: Record<string, unknown>;
        }[];
        domains: {
          domain: string;
          cells: { accountId: string; state: string; eligible: boolean }[];
        }[];
      };
    }>();
    expect(data.trucks.map((truck) => [truck.name, truck.provider])).toEqual([
      ["Alpha", "SendGrid"],
      ["Beta", "Telnyx"],
    ]);
    expect(data.trucks[0]!.capabilities).toMatchObject({
      pool: true,
      ip: true,
      domainAuthentication: true,
      webhookManagement: "api",
    });
    expect(data.trucks[1]!.capabilities).toMatchObject({
      pool: false,
      ip: false,
      domainAuthentication: false,
      webhookManagement: "manual_only",
      idempotency: "key_24h",
    });
    expect(data.domains).toHaveLength(1);
    expect(
      data.domains[0]!.cells.map((item) => [item.accountId, item.state]),
    ).toEqual([
      [accountIds[0], "verified"],
      [accountIds[1], "pending"],
    ]);
    const insufficient: Scope[][] = [["write"], ["sensitive"], ["destructive"]];
    const statuses = await Promise.all(
      insufficient.map(
        async (scopes) =>
          (await get(await key(scopes), matrixPath())).statusCode,
      ),
    );
    expect(statuses).toEqual([403, 403, 403]);
  });

  it("refuses another workspace's credential and an invalid or foreign newsletter", async () => {
    const foreign = await createPublisher({
      name: `foreign-matrix-${randomUUID()}`,
    });
    workspaceIds.push(foreign.id);
    const foreignReader = await key(["read"], foreign.id);
    expect((await get(foreignReader, matrixPath())).statusCode).toBe(401);
    const reader = await key(["read"]);
    expect(
      (
        await get(
          reader,
          `/infrastructure/routing/eligibility?workspaceId=${publisherId}&newsletterId=${randomUUID()}`,
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await get(
          reader,
          `/infrastructure/routing/eligibility?workspaceId=${publisherId}`,
        )
      ).statusCode,
    ).toBe(400);
  });

  it("lists the eligible routes of a newsletter for a requested From domain", async () => {
    const reader = await key(["read"]);
    const result = await get(
      reader,
      `/infrastructure/routing/eligibility?workspaceId=${publisherId}&newsletterId=${newsletterId}&senderDomain=News.Example.com.`,
    );
    expect(result.statusCode).toBe(200);
    expect(result.json<{ data: unknown }>().data).toMatchObject({
      newsletterId,
      routed: 0,
      domains: [
        {
          domain: "news.example.com",
          source: "requested",
          eligibleCount: 0,
          routes: [],
        },
      ],
    });
  });

  it("reports the truck breakdown for a custom period and rejects an invalid one", async () => {
    const reader = await key(["read"]);
    const ok = await get(
      reader,
      `/delivery-health?workspaceId=${publisherId}&periodStart=2026-12-01T00:00:00.000Z&periodEnd=2026-12-02T00:00:00.000Z&includeTrucks=true`,
    );
    expect(ok.statusCode).toBe(200);
    const { data } = ok.json<{
      data: {
        periodStart: string;
        truckBreakdown: { trucks: { accountId: string; attempts: number }[] };
        capacityScopes: unknown[];
      };
    }>();
    expect(data.periodStart).toBe("2026-12-01T00:00:00.000Z");
    expect(data.truckBreakdown.trucks.map((item) => item.accountId)).toEqual(
      accountIds,
    );
    expect(data.capacityScopes).toEqual([]);
    // the breakdown is opt in
    const plain = await get(
      reader,
      `/delivery-health?workspaceId=${publisherId}`,
    );
    expect(
      plain.json<{ data: { truckBreakdown: unknown } }>().data.truckBreakdown,
    ).toBeNull();
    for (const query of [
      "periodStart=2026-12-02T00:00:00.000Z&periodEnd=2026-12-01T00:00:00.000Z",
      "periodStart=2024-01-01T00:00:00.000Z&periodEnd=2026-12-01T00:00:00.000Z",
    ]) {
      const bad = await get(
        reader,
        `/delivery-health?workspaceId=${publisherId}&${query}`,
      );
      expect(bad.statusCode).toBe(400);
      expect(bad.json<{ code: string }>().code).toBe("invalid_report_period");
    }
    expect(
      (
        await get(
          reader,
          `/delivery-health?workspaceId=${publisherId}&periodStart=yesterday`,
        )
      ).statusCode,
    ).toBe(400);
  });

  it("exposes adapter capabilities on every fleet truck and account", async () => {
    const reader = await key(["read"]);
    const fleet = await get(
      reader,
      `/infrastructure/fleet?workspaceId=${publisherId}`,
    );
    const { trucks } = fleet.json<{
      data: { trucks: { name: string; capabilities: { pool: boolean } }[] };
    }>().data;
    expect(
      trucks.map((truck) => [truck.name, truck.capabilities.pool]),
    ).toEqual([
      ["Alpha", true],
      ["Beta", false],
    ]);
    const infrastructure = await get(
      reader,
      `/infrastructure?workspaceId=${publisherId}`,
    );
    const { accounts } = infrastructure.json<{
      data: {
        accounts: {
          name: string;
          capabilities: {
            domainAuthentication: boolean;
            settingsGroups: string[];
          };
        }[];
      };
    }>().data;
    expect(
      accounts.map((item) => [
        item.name,
        item.capabilities.domainAuthentication,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["Alpha", true],
        ["Beta", false],
      ]),
    );
    expect(
      accounts.every((item) => item.capabilities.settingsGroups.length > 0),
    ).toBe(true);
  });
});
