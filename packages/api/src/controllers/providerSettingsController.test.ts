/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import { fastifyRequestContext } from "@fastify/request-context";
import {
  createAdminApiKey,
  provisionOwnerAdminApiKey,
} from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import * as tables from "backend-lib/src/db/publisherSchema";
import * as schema from "backend-lib/src/db/schema";
import { configureEspAccount } from "backend-lib/src/newsletterInfrastructure";
import { createPublisher } from "backend-lib/src/newsletters";
import {
  NewsletterInfrastructureError,
  NewsletterSendgridClient,
} from "backend-lib/src/newsletterSendgrid";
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
import publicationsController from "./publicationsController";

type Scope = (typeof API_OPERATION_SCOPES)[number];
type Role = "Admin" | "WorkspaceManager" | "Author" | "Viewer";

describe("provider settings routes", () => {
  const base = "/api/admin/publications/infrastructure";
  const workspaceIds: string[] = [];
  let app: FastifyInstance;
  let publisherId: string;
  let accountId: string;
  let ownerId: string;
  let ownerKey: string;
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;
  let tracking: Record<string, { enabled: boolean }>;
  let providerCalls: { method: string; url: string }[];
  let failProvider: boolean;
  const hooks: { id: string; [key: string]: unknown }[] = [];

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    process.env.SECRET_KEY = Buffer.alloc(32, 31).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    const parent = await createPublisher({
      name: `provider-settings-${randomUUID()}`,
    });
    publisherId = parent.id;
    workspaceIds.push(parent.id);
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
    await app.register(fastifyRequestContext);
    await app.register(adminAuth);
    await app.register(publicationsController, {
      prefix: "/api/admin/publications",
    });
    tracking = {
      open: { enabled: false },
      click: { enabled: false },
      subscription: { enabled: false },
      google_analytics: { enabled: false },
    };
    providerCalls = [];
    hooks.splice(0);
    failProvider = false;
    jest.restoreAllMocks();
    jest
      .spyOn(NewsletterSendgridClient.prototype, "request")
      .mockImplementation(async (method, path, body) => {
        providerCalls.push({ method, url: path });
        const name = /^\/tracking_settings\/(.+)$/.exec(path)?.[1];
        if (name && method === "PATCH") {
          if (failProvider)
            throw new NewsletterInfrastructureError(
              502,
              "sendgrid_management_request_failed",
            );
          Object.assign(tracking[name]!, body);
        }
        if (name) return tracking[name] as never;
        if (path === "/user/webhooks/event/settings/all")
          return { webhooks: hooks } as never;
        if (path === "/user/webhooks/event/settings" && method === "POST") {
          const hook = { id: randomUUID(), ...(body as object) };
          hooks.push(hook);
          return hook as never;
        }
        const hook = hooks.find((row) => path.endsWith(`/${row.id}`));
        if (hook && method === "PATCH") {
          if (path.includes("/signed/"))
            Object.assign(hook, { public_key: "k" });
          else Object.assign(hook, body);
        }
        return {} as never;
      });
    const account = await configureEspAccount(
      {
        publisherId,
        name: "Settings account",
        provider: "SendGrid",
        managementApiKey: "SG.mgmtkeyid.management-secret-value",
        apiKey: "SG.runtimekeyid.runtime-secret-value",
        username: "settings-sub",
        callbackBaseUrl: "https://df.example.com",
        senderDomains: ["news.example.com"],
      },
      "api-key:setup",
    );
    accountId = account.id;
    providerCalls = [];
  });

  afterEach(async () => {
    await app.close();
    await db()
      .delete(tables.sendingConnection)
      .where(eq(tables.sendingConnection.publisherId, publisherId));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.publisherId, publisherId));
    await db()
      .delete(schema.workspace)
      .where(inArray(schema.workspace.id, workspaceIds.splice(0)));
    await db()
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.id, ownerId));
    config().secretKey = originalKey;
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
    method: "GET" | "PUT" | "POST" | "DELETE",
    path: string,
    apiKey: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method,
      url:
        method === "GET" || method === "DELETE"
          ? `${base}${path}${path.includes("?") ? "&" : "?"}workspaceId=${publisherId}`
          : `${base}${path}`,
      headers: headers(apiKey),
      ...(payload ? { payload: { workspaceId: publisherId, ...payload } } : {}),
    });
  const changes = [
    { group: "tracking", item: "open", field: "enabled", value: true },
  ];
  const plan = async (apiKey = ownerKey) =>
    (
      await call("POST", "/accounts/settings/plan", apiKey, {
        accountId,
        changes,
      })
    ).json<{ data: { planHash: string; mutations: unknown[] } }>().data;
  const writes = (apiKey = ownerKey, enabled = true) =>
    call("PUT", "/accounts/provider-writes", apiKey, {
      accountId,
      enabled,
      confirm: true,
    });
  const apply = async (apiKey = ownerKey, planHash?: string) =>
    call("PUT", "/accounts/settings", apiKey, {
      accountId,
      changes,
      confirm: true,
      planHash: planHash ?? (await plan()).planHash,
    });
  const history = async () =>
    (await call("GET", "/../history?limit=100", ownerKey)).json<{
      data: { items: { action: string; next: unknown }[] };
    }>().data.items;

  it("reads provider settings with the read grant and reports that a legacy key cannot change them", async () => {
    const reader = await legacyKey(["read"]);
    const read = await call(
      "GET",
      `/accounts/settings?accountId=${accountId}`,
      reader,
    );
    expect(read.statusCode).toBe(200);
    expect(read.json().data).toMatchObject({
      accountId,
      provider: "SendGrid",
      access: {
        allowProviderWrites: false,
        webhookMode: "manual",
        canChange: false,
      },
    });
    expect(
      read
        .json<{ data: { groups: { key: string }[] } }>()
        .data.groups.map((group) => group.key),
    ).toEqual(["tracking", "event_webhook"]);
    expect(JSON.stringify(read.json())).not.toContain("secret-value");
    const owner = await call(
      "GET",
      `/accounts/settings?accountId=${accountId}`,
      ownerKey,
    );
    expect(owner.json().data.access.canChange).toBe(true);
    const settings = await call("GET", "/publisher-settings", reader);
    expect(settings.json().data).toEqual({
      managerProviderWrites: true,
      canChangeProvider: false,
      canChangePermission: false,
    });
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
    for (const [path, payload] of [
      [
        "/accounts/provider-writes",
        { accountId, enabled: true, confirm: true },
      ],
      [
        "/accounts/webhook-mode",
        { accountId, mode: "manual", confirm: true, planHash: "a".repeat(64) },
      ],
      [
        "/accounts/settings",
        { accountId, changes, confirm: true, planHash: "a".repeat(64) },
      ],
      ["/publisher-settings", { managerProviderWrites: false, confirm: true }],
    ] as const) {
      expect((await call("PUT", path, threeOfFour, payload)).statusCode).toBe(
        403,
      );
      const refused = await call("PUT", path, legacyAll, payload);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().code).toBe("legacy_key_refused");
    }
    // plans only read the provider
    const planner = await legacyKey(["read"]);
    expect(
      (
        await call("POST", "/accounts/settings/plan", planner, {
          accountId,
          changes,
        })
      ).statusCode,
    ).toBe(200);
    expect(providerCalls.every((entry) => entry.method === "GET")).toBe(true);
    expect(
      (
        await db()
          .select()
          .from(tables.publisherAuditEvent)
          .where(eq(tables.publisherAuditEvent.publisherId, publisherId))
      ).filter((row) => row.action !== "provider.account_upsert"),
    ).toEqual([]);
  });

  it.each([
    ["Admin", 200],
    ["WorkspaceManager", 200],
    ["Author", 403],
    ["Viewer", 403],
  ] as const)(
    "applies the %s role of the key owner to the provider writes switch",
    async (role, status) => {
      await setRole(role);
      const result = await writes();
      expect(result.statusCode).toBe(status);
      const row = await db()
        .select()
        .from(tables.publisherSendgridAccount)
        .where(eq(tables.publisherSendgridAccount.id, accountId));
      expect(row[0]!.allowProviderWrites).toBe(status === 200);
    },
  );

  it("lets only an Admin switch the manager permission and blocks managers once it is off", async () => {
    await setRole("WorkspaceManager");
    const denied = await call("PUT", "/publisher-settings", ownerKey, {
      managerProviderWrites: false,
      confirm: true,
    });
    expect(denied.statusCode).toBe(403);
    expect((await writes()).statusCode).toBe(200);
    await setRole("Admin");
    const off = await call("PUT", "/publisher-settings", ownerKey, {
      managerProviderWrites: false,
      confirm: true,
    });
    expect(off.json().data).toEqual({
      managerProviderWrites: false,
      changed: true,
    });
    await setRole("WorkspaceManager");
    const blocked = await writes(ownerKey, false);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("manager_provider_changes_disabled");
    const read = await call("GET", "/publisher-settings", ownerKey);
    expect(read.json().data).toEqual({
      managerProviderWrites: false,
      canChangeProvider: false,
      canChangePermission: false,
    });
    await setRole("Admin");
    expect((await writes(ownerKey, false)).statusCode).toBe(200);
    expect(
      (
        await call("PUT", "/publisher-settings", ownerKey, {
          managerProviderWrites: true,
          confirm: true,
        })
      ).json().data.changed,
    ).toBe(true);
  });

  it("requires confirm=true and a well-formed plan hash", async () => {
    for (const payload of [
      { accountId, enabled: true },
      { accountId, enabled: true, confirm: false },
    ])
      expect(
        (await call("PUT", "/accounts/provider-writes", ownerKey, payload))
          .statusCode,
      ).toBe(400);
    expect(
      (
        await call("PUT", "/accounts/settings", ownerKey, {
          accountId,
          changes,
          confirm: true,
          planHash: "short",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call("PUT", "/accounts/settings", ownerKey, {
          accountId,
          changes,
          planHash: "a".repeat(64),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call("PUT", "/accounts/webhook-mode", ownerKey, {
          accountId,
          mode: "automatic",
          planHash: "a".repeat(64),
        })
      ).statusCode,
    ).toBe(400);
  });

  it("keeps provider_writes_disabled in force, plans, applies and audits a change, and rejects a stale plan with 409", async () => {
    const blocked = await apply();
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe("provider_writes_disabled");
    expect(providerCalls.filter((entry) => entry.method !== "GET")).toEqual([]);

    expect((await writes()).statusCode).toBe(200);
    const planned = await plan();
    expect(planned.mutations).toEqual([
      {
        group: "tracking",
        item: "open",
        itemLabel: "open",
        field: "enabled",
        from: false,
        to: true,
      },
    ]);
    tracking.open!.enabled = true;
    const stale = await apply(ownerKey, planned.planHash);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe("plan_stale");

    tracking.open!.enabled = false;
    const done = await apply(ownerKey, planned.planHash);
    expect(done.statusCode).toBe(200);
    expect(done.json().data).toMatchObject({ status: "applied" });
    expect(tracking.open!.enabled).toBe(true);
    expect((await history()).map((row) => row.action)).toEqual(
      expect.arrayContaining([
        "provider.writes",
        "provider.settings_apply",
        "provider.settings_result",
      ]),
    );
  });

  it("surfaces a provider failure as 502 with its code and records it", async () => {
    await writes();
    const planned = await plan();
    failProvider = true;
    const failed = await apply(ownerKey, planned.planHash);
    expect(failed.statusCode).toBe(502);
    expect(failed.json().code).toBe("sendgrid_management_request_failed");
    const results = (await history()).filter(
      (row) => row.action === "provider.settings_result",
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.next).toMatchObject({ status: "failed", applied: 0 });
  });

  it("switches the webhook mode with a confirmed plan and the writes flag together, and back", async () => {
    const planned = (
      await call("POST", "/accounts/webhook-mode/plan", ownerKey, {
        accountId,
        mode: "automatic",
      })
    ).json<{
      data: {
        planHash: string;
        providerWrites: { from: boolean; to: boolean };
        actions: unknown[];
      };
    }>().data;
    expect(planned).toMatchObject({
      providerWrites: { from: false, to: true },
      actions: [{ kind: "create", scope: "", events: 11 }],
    });
    const stale = await call("PUT", "/accounts/webhook-mode", ownerKey, {
      accountId,
      mode: "automatic",
      confirm: true,
      planHash: "b".repeat(64),
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe("plan_stale");
    const set = await call("PUT", "/accounts/webhook-mode", ownerKey, {
      accountId,
      mode: "automatic",
      confirm: true,
      planHash: planned.planHash,
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().data).toMatchObject({
      webhookMode: "automatic",
      allowProviderWrites: true,
      providerWritesSource: "webhook_mode",
    });
    const off = await writes(ownerKey, false);
    expect(off.statusCode).toBe(409);
    expect(off.json().code).toBe("webhook_mode_automatic");
    const back = (
      await call("POST", "/accounts/webhook-mode/plan", ownerKey, {
        accountId,
        mode: "manual",
      })
    ).json<{ data: { planHash: string } }>().data;
    const manual = await call("PUT", "/accounts/webhook-mode", ownerKey, {
      accountId,
      mode: "manual",
      confirm: true,
      planHash: back.planHash,
    });
    expect(manual.json().data).toMatchObject({
      webhookMode: "manual",
      allowProviderWrites: false,
      providerWritesSource: null,
      sync: null,
    });
  });
});
