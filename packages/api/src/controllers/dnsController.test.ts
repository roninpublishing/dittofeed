/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import fastifyCookie from "@fastify/cookie";
import { fastifyRequestContext } from "@fastify/request-context";
import {
  createAdminApiKey,
  provisionOwnerAdminApiKey,
} from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import * as tables from "backend-lib/src/db/publisherSchema";
import * as schema from "backend-lib/src/db/schema";
import { createPublisher } from "backend-lib/src/newsletters";
import { CloudflareFixture } from "backend-lib/test/cloudflareFixture";
import { randomUUID } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { API_OPERATION_SCOPES } from "isomorphic-lib/src/apiOperations";
import { WORKSPACE_ID_HEADER } from "isomorphic-lib/src/constants";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";

// This fixture constructs Fastify directly; retain the real app's context types.
import type {} from "../buildApp";
import adminAuth from "../buildApp/adminAuth";
import dnsOauthController from "./dnsOauthController";
import publicationsController from "./publicationsController";

jest.mock("axios");

type Scope = (typeof API_OPERATION_SCOPES)[number];
type Role = "Admin" | "WorkspaceManager" | "Author" | "Viewer";

const ACCOUNT = { id: "a".repeat(32), name: "Account A" };
const TOKEN = "cf_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const DOMAIN = "news.example.com";
const TRACKING = `dt.${DOMAIN}`;

describe("dns routes", () => {
  const base = "/api/admin/publications/infrastructure";
  const workspaceIds: string[] = [];
  let app: FastifyInstance;
  let publisherId: string;
  let newsletterId: string;
  let ownerId: string;
  let ownerKey: string;
  let cf: CloudflareFixture;
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;
  let originalOauth: string | undefined;
  const target = () => ({ source: "tracking", domain: DOMAIN, newsletterId });

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    originalOauth = config().cloudflareOauthClientId;
    process.env.SECRET_KEY = Buffer.alloc(32, 33).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    const parent = await createPublisher({ name: `dns-${randomUUID()}` });
    publisherId = parent.id;
    workspaceIds.push(parent.id);
    newsletterId = randomUUID();
    await db()
      .insert(schema.workspace)
      .values({ id: newsletterId, name: `dns-news-${newsletterId}` });
    workspaceIds.push(newsletterId);
    await db()
      .insert(tables.newsletter)
      .values({ workspaceId: newsletterId, publisherId, slug: "dns-news" });
    await db()
      .insert(tables.newsletterTrackingDomain)
      .values({
        newsletterId,
        domain: DOMAIN,
        hostname: TRACKING,
        dnsRecords: [
          { type: "CNAME", name: TRACKING, value: "dt.dittotrx.com" },
        ],
      });
    ownerId = randomUUID();
    await db()
      .insert(schema.workspaceMember)
      .values({
        id: ownerId,
        email: `${ownerId}@example.test`,
        emailVerified: true,
      });
    await db()
      .insert(schema.googleAccount)
      .values({
        memberId: ownerId,
        googleSubject: ownerId,
        normalizedEmail: `${ownerId}@example.test`,
        isInstanceAdmin: true,
      });
    await db().insert(schema.workspaceMemberRole).values({
      workspaceId: publisherId,
      workspaceMemberId: ownerId,
      role: "Admin",
    });
    ownerKey = unwrap(
      await provisionOwnerAdminApiKey(
        {
          workspaceId: publisherId,
          name: randomUUID(),
          scopes: [...API_OPERATION_SCOPES],
        },
        ownerId,
      ),
    ).apiKey;
    app = fastify();
    TYPE_REFS.forEach((definition) => app.addSchema(definition));
    await app.register(fastifyCookie);
    await app.register(fastifyRequestContext);
    await app.register(dnsOauthController, { prefix: "/api/public" });
    await app.register(async (scoped) => {
      await scoped.register(adminAuth);
      await scoped.register(publicationsController, {
        prefix: "/api/admin/publications",
      });
    });
    cf = new CloudflareFixture();
    cf.install();
    cf.tokens.set(TOKEN, [ACCOUNT]);
    cf.addZone("example.com", ACCOUNT.id);
  });

  afterEach(async () => {
    await app.close();
    await db()
      .delete(schema.workspace)
      .where(inArray(schema.workspace.id, workspaceIds.splice(0)));
    await db()
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.id, ownerId));
    config().secretKey = originalKey;
    config().cloudflareOauthClientId = originalOauth;
    if (originalEnvironmentKey === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = originalEnvironmentKey;
  });

  const headers = (apiKey: string) => ({
    authorization: `Bearer ${apiKey}`,
    [WORKSPACE_ID_HEADER]: publisherId,
  });
  const legacyKey = async (scopes: Scope[]) =>
    unwrap(
      await createAdminApiKey({
        workspaceId: publisherId,
        name: randomUUID(),
        scopes,
      }),
    ).apiKey;
  const setRole = (role: Role) =>
    db()
      .update(schema.workspaceMemberRole)
      .set({ role })
      .where(
        and(
          eq(schema.workspaceMemberRole.workspaceId, publisherId),
          eq(schema.workspaceMemberRole.workspaceMemberId, ownerId),
        ),
      );
  const call = (
    method: "GET" | "PUT" | "POST",
    path: string,
    apiKey: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method,
      url:
        method === "GET"
          ? `${base}${path}${path.includes("?") ? "&" : "?"}workspaceId=${publisherId}`
          : `${base}${path}`,
      headers: headers(apiKey),
      ...(payload ? { payload: { workspaceId: publisherId, ...payload } } : {}),
    });
  const connect = (apiKey = ownerKey, name = "Main") =>
    call("POST", "/dns/connections", apiKey, { name, token: TOKEN });
  const plan = async (apiKey = ownerKey) =>
    (await call("POST", "/dns/plan", apiKey, { target: target() })).json<{
      data: {
        status: string;
        planHash: string | null;
        records: { action: string }[];
      };
    }>().data;
  const apply = async (apiKey = ownerKey, planHash?: string) =>
    call("PUT", "/dns", apiKey, {
      target: target(),
      confirm: true,
      planHash: planHash ?? (await plan()).planHash,
    });

  it("lists connections on the read grant without credentials and reports whether the caller may change them", async () => {
    expect((await connect()).statusCode).toBe(200);
    const reader = await legacyKey(["read"]);
    const read = await call("GET", "/dns/connections", reader);
    expect(read.statusCode).toBe(200);
    expect(read.json().data).toMatchObject({
      oauthAvailable: false,
      canChange: false,
      requiredPermissions: ["Account: Read", "Zone: Read", "DNS: Edit"],
      connections: [
        {
          name: "Main",
          method: "token",
          status: "active",
          accountName: ACCOUNT.name,
          last4: TOKEN.slice(-4),
        },
      ],
    });
    expect(JSON.stringify(read.json())).not.toContain(TOKEN);
    expect(
      (await call("GET", "/dns/connections", ownerKey)).json().data.canChange,
    ).toBe(true);
    expect((await call("GET", "/dns/records", reader)).json().data).toEqual({
      records: [],
    });
  });

  it("never returns the token from any route and never writes it to the history", async () => {
    const created = await connect();
    expect(JSON.stringify(created.json())).not.toContain(TOKEN);
    const id = created.json().data.id as string;
    const renamed = await call("PUT", "/dns/connections", ownerKey, {
      connectionId: id,
      name: "Renamed",
    });
    const tested = await call("POST", "/dns/connections/test", ownerKey, {
      connectionId: id,
    });
    expect(tested.json().data).toMatchObject({
      ok: true,
      accounts: 1,
      zones: 1,
    });
    const rejected = await call("POST", "/dns/connections", ownerKey, {
      name: "Bad",
      token: "y".repeat(40),
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().code).toBe("token_rejected");
    for (const response of [renamed, tested, rejected])
      expect(JSON.stringify(response.json())).not.toContain(TOKEN);
    const history = await db()
      .select()
      .from(tables.publisherAuditEvent)
      .where(eq(tables.publisherAuditEvent.publisherId, publisherId));
    expect(JSON.stringify(history)).not.toContain(TOKEN);
    const disconnected = await call(
      "POST",
      "/dns/connections/disconnect",
      ownerKey,
      { connectionId: id, confirm: true },
    );
    expect(disconnected.json().data).toEqual({ disconnected: true });
    expect(
      (
        await call("POST", "/dns/connections/disconnect", ownerKey, {
          connectionId: id,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("needs every independent grant for the changing routes and refuses a legacy key even then", async () => {
    const threeOfFour = unwrap(
      await provisionOwnerAdminApiKey(
        {
          workspaceId: publisherId,
          name: randomUUID(),
          scopes: ["read", "write", "sensitive"],
        },
        ownerId,
      ),
    ).apiKey;
    const legacyAll = await legacyKey([...API_OPERATION_SCOPES]);
    const id = (await connect()).json().data.id as string;
    for (const [method, path, payload] of [
      ["POST", "/dns/connections", { name: "Two", token: TOKEN }],
      ["PUT", "/dns/connections", { connectionId: id, name: "Three" }],
      [
        "POST",
        "/dns/connections/disconnect",
        { connectionId: id, confirm: true },
      ],
      ["POST", "/dns/oauth/start", { name: "Cloud" }],
      [
        "PUT",
        "/dns",
        { target: target(), confirm: true, planHash: "a".repeat(64) },
      ],
    ] as const) {
      expect((await call(method, path, threeOfFour, payload)).statusCode).toBe(
        403,
      );
      const refused = await call(method, path, legacyAll, payload);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().code).toBe("legacy_key_refused");
    }
    // read-only plans
    const planner = await legacyKey(["read"]);
    cf.calls.length = 0;
    expect(
      (await call("POST", "/dns/plan", planner, { target: target() }))
        .statusCode,
    ).toBe(200);
    expect(cf.calls.every((entry) => entry.method === "GET")).toBe(true);
    expect(
      (
        await call("POST", "/dns/connections/test", planner, {
          connectionId: id,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await db()
          .select()
          .from(tables.publisherAuditEvent)
          .where(eq(tables.publisherAuditEvent.publisherId, publisherId))
      ).map((row) => row.action),
    ).toEqual(["dns.connection_create"]);
  });

  it.each([
    ["Admin", 200],
    ["WorkspaceManager", 200],
    ["Author", 403],
    ["Viewer", 403],
  ] as const)(
    "applies the %s role of the key owner to connecting and publishing",
    async (role, status) => {
      await connect();
      const planned = await plan();
      await setRole(role);
      const applied = await apply(ownerKey, planned.planHash!);
      expect(applied.statusCode).toBe(status);
      const connected = await connect(ownerKey, `By ${role}`);
      expect(connected.statusCode).toBe(status);
      expect(cf.zones[0]!.records).toHaveLength(status === 200 ? 1 : 0);
    },
  );

  it("blocks managers once the permission is off and keeps Admin working", async () => {
    await connect();
    const planned = await plan();
    await setRole("Admin");
    await call("PUT", "/publisher-settings", ownerKey, {
      managerProviderWrites: false,
      confirm: true,
    });
    await setRole("WorkspaceManager");
    const blocked = await apply(ownerKey, planned.planHash!);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("manager_provider_changes_disabled");
    expect(cf.writes()).toHaveLength(0);
    await setRole("Admin");
    expect((await apply(ownerKey, planned.planHash!)).statusCode).toBe(200);
  });

  it("plans, applies, rejects a stale plan with 409 and lists what it created", async () => {
    expect((await plan()).status).toBe("no_connections");
    await connect();
    const planned = await plan();
    expect(planned).toMatchObject({
      status: "ready",
      records: [{ action: "create" }],
    });
    for (const payload of [
      { target: target(), planHash: planned.planHash },
      { target: target(), confirm: false, planHash: planned.planHash },
      { target: target(), confirm: true, planHash: "short" },
      {
        target: { ...target(), source: "zone" },
        confirm: true,
        planHash: planned.planHash,
      },
    ])
      expect((await call("PUT", "/dns", ownerKey, payload)).statusCode).toBe(
        400,
      );
    cf.zones[0]!.records.push({
      id: "f".repeat(32),
      type: "A",
      name: TRACKING,
      content: "192.0.2.1",
      ttl: 1,
    });
    const stale = await apply(ownerKey, planned.planHash!);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe("plan_stale");
    cf.zones[0]!.records.pop();
    const done = await apply(ownerKey, planned.planHash!);
    expect(done.statusCode).toBe(200);
    expect(done.json().data).toMatchObject({
      status: "applied",
      applied: [{ type: "CNAME", name: TRACKING, action: "create" }],
    });
    expect(cf.zones[0]!.records[0]).toMatchObject({
      type: "CNAME",
      name: TRACKING,
      content: "dt.dittotrx.com",
      proxied: false,
    });
    const created = await call("GET", "/dns/records", ownerKey);
    expect(created.json().data.records).toMatchObject([
      {
        type: "CNAME",
        name: TRACKING,
        connectionName: "Main",
        zoneName: "example.com",
      },
    ]);
    expect((await apply(ownerKey, (await plan()).planHash!)).json().code).toBe(
      "no_changes",
    );
  });

  it("surfaces a Cloudflare failure as 502 with a code and records the failed result", async () => {
    await connect();
    const planned = await plan();
    cf.failWrite = () => 500;
    const failed = await apply(ownerKey, planned.planHash!);
    expect(failed.statusCode).toBe(502);
    expect(failed.json().code).toBe("dns_provider_unavailable");
    const results = (
      await db()
        .select()
        .from(tables.publisherAuditEvent)
        .where(eq(tables.publisherAuditEvent.publisherId, publisherId))
    ).filter((row) => row.action === "dns.publish_result");
    expect(results[0]!.next).toMatchObject({ status: "failed", applied: 0 });
  });

  describe("oauth", () => {
    const ACCESS = "oauth_access_token_00000000000000000001";

    it("is refused without a server client and starts an unbound flow for a key when one exists", async () => {
      const refused = await call("POST", "/dns/oauth/start", ownerKey, {
        name: "Cloud",
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().code).toBe("oauth_not_configured");
      config().cloudflareOauthClientId = "df-client";
      const started = await call("POST", "/dns/oauth/start", ownerKey, {
        name: "Cloud",
        returnTo: "/dashboard/workspace/domains",
      });
      expect(started.statusCode).toBe(200);
      expect(started.headers["set-cookie"]).toBeUndefined();
      expect(started.json().data.authorizeUrl).toContain(
        "https://dash.cloudflare.com/oauth2/auth?",
      );
      expect(
        (
          await call("POST", "/dns/oauth/start", ownerKey, {
            name: "Cloud",
            returnTo: "https://evil.example/",
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await call("POST", "/dns/oauth/start", ownerKey, {
            name: "Cloud",
            returnTo: "/dashboard//evil",
          })
        ).statusCode,
      ).toBe(400);
    });

    it("completes through the public callback with a redirect and rejects replays, denials and unknown states", async () => {
      config().cloudflareOauthClientId = "df-client";
      cf.tokens.set(ACCESS, [ACCOUNT]);
      cf.codes.set("code-1", {
        access: ACCESS,
        refresh: "oauth_refresh_token_0000000000000000001",
        expiresIn: 3600,
      });
      const start = async () => {
        const started = await call("POST", "/dns/oauth/start", ownerKey, {
          name: `Cloud ${randomUUID().slice(0, 8)}`,
        });
        return new URL(
          started.json().data.authorizeUrl as string,
        ).searchParams.get("state")!;
      };
      const state = await start();
      const done = await app.inject({
        method: "GET",
        url: `/api/public/dns/cloudflare/oauth/callback?code=code-1&state=${state}`,
      });
      expect(done.statusCode).toBe(302);
      expect(done.headers.location).toBe(
        "/dashboard/workspace/domains?dns=connected",
      );
      expect(done.headers["cache-control"]).toBe("no-store");
      expect(done.headers["referrer-policy"]).toBe("no-referrer");
      const listed = (await call("GET", "/dns/connections", ownerKey)).json()
        .data.connections as { method: string; last4: string }[];
      expect(listed).toMatchObject([
        { method: "oauth", last4: ACCESS.slice(-4) },
      ]);
      const replay = await app.inject({
        method: "GET",
        url: `/api/public/dns/cloudflare/oauth/callback?code=code-1&state=${state}`,
      });
      expect(replay.headers.location).toBe(
        "/dashboard/workspace/domains?dns=failed&reason=expired",
      );
      const denied = await app.inject({
        method: "GET",
        url: `/api/public/dns/cloudflare/oauth/callback?error=access_denied&state=${await start()}`,
      });
      expect(denied.headers.location).toBe(
        "/dashboard/workspace/domains?dns=failed&reason=denied",
      );
      const unknown = await app.inject({
        method: "GET",
        url: `/api/public/dns/cloudflare/oauth/callback?code=code-1&state=${"z".repeat(43)}`,
      });
      expect(unknown.headers.location).toBe(
        "/dashboard/workspace/domains?dns=failed&reason=expired",
      );
      expect(cf.calls.filter((entry) => entry.form)).toHaveLength(1);
    });
  });
});
