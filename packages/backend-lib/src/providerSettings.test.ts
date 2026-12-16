/** @group serial */
/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await, @typescript-eslint/unbound-method */
import axios from "axios";
import { generateKeyPairSync, randomUUID } from "crypto";
import { asc, eq } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import { installNewsletterSecretFixture } from "../test/newsletterSecretFixture";
import { db } from "./db";
import * as tables from "./db/publisherSchema";
import { workspace } from "./db/schema";
import {
  configureEspAccount,
  inspectSendgridAccount,
} from "./newsletterInfrastructure";
import {
  authorizeProviderChange,
  getPublisherSettings,
  ProviderChangeCaller,
  setManagerProviderWrites,
  setProviderWrites,
} from "./providerChange";
import {
  applyProviderSettings,
  getProviderSettings,
  planProviderSettings,
} from "./providerSettings";
import {
  planWebhookMode,
  reconcileProviderWebhooks,
  setWebhookMode,
  syncAccountWebhooks,
} from "./providerWebhooks";
import { listPublisherAudit } from "./publisherAudit";
import { getFleet } from "./routing/fleet";
import { perSendTracking, sendgridAdapter } from "./sendingAdapters/sendgrid";
import { telnyxAdapter } from "./sendingAdapters/telnyx";
import { clearTelnyxLiveInspections } from "./sendingAdapters/telnyxInspect";
import { NeutralEnvelope } from "./sendingAdapters/types";
import { createWorkspace } from "./workspaces";

jest.mock("axios");
const request = jest.mocked(axios.request);

interface Call {
  method: string;
  url: string;
  key: string;
  onBehalfOf: string | undefined;
  body: Body | undefined;
}
interface Body {
  [key: string]: unknown;
  tracking?: Record<string, boolean>;
  events?: string[];
  enabled?: boolean;
  url?: string;
}
interface Hook {
  id: string;
  url?: string;
  events?: string[];
  enabled?: boolean;
  public_key?: string;
  [key: string]: unknown;
}
interface TelnyxDomain {
  id: string;
  dmarc_policy: { p: string; pct: number; rua: string };
  tracking: Record<string, boolean>;
  [key: string]: unknown;
}
type AccountRow = typeof tables.publisherSendgridAccount.$inferSelect;

const TELNYX = "https://api.telnyx.com/v2";
const SENDGRID = "https://api.sendgrid.com/v3";
const TELNYX_EVENTS = [
  "email.delivered",
  "email.bounced",
  "email.failed",
  "email.complained",
  "email.unsubscribed",
  "email_domain.verified",
  "email_domain.degraded",
  "email_domain.suspended",
];

// in-memory Telnyx and SendGrid
class Providers {
  calls: Call[] = [];

  onCall: ((call: Call) => Promise<void> | void) | undefined;

  failWhen: ((call: Call) => number | undefined) | undefined;

  domainId = randomUUID();

  telnyxDomain!: TelnyxDomain;

  telnyxHooks: Hook[] = [];

  sendgridTracking: Record<string, Record<string, boolean>> = {};

  sendgridHooks: Hook[] = [];

  reset() {
    this.calls = [];
    this.onCall = undefined;
    this.failWhen = undefined;
    this.domainId = randomUUID();
    this.telnyxDomain = {
      id: this.domainId,
      record_type: "email_domain",
      domain: "news.example.com",
      type: "custom",
      status: "verified",
      usable_for_sending: true,
      verification: { dmarc: "missing_optional" },
      inbound: { enabled: false },
      dmarc_policy: { p: "reject", pct: 100, rua: "mailto:dmarc@example.com" },
      tracking: {
        open_tracking: false,
        click_tracking: false,
        unsubscribe_tracking: true,
      },
    };
    this.telnyxHooks = [];
    this.sendgridTracking = {
      open: { enabled: false },
      click: { enabled: false, enable_text: false },
      subscription: { enabled: false },
      google_analytics: { enabled: false },
    };
    this.sendgridHooks = [];
  }

  writes() {
    return this.calls.filter((call) => call.method !== "GET");
  }

  install() {
    request.mockReset();
    request.mockImplementation(async (config) => {
      const headers = (config.headers ?? {}) as Record<string, string>;
      const call: Call = {
        method: String(config.method),
        url: String(config.url),
        key: (headers.Authorization ?? "").replace("Bearer ", ""),
        onBehalfOf: headers["on-behalf-of"],
        body:
          typeof config.data === "string"
            ? JSON.parse(config.data)
            : config.data,
      };
      this.calls.push(call);
      await this.onCall?.(call);
      const forced = this.failWhen?.(call);
      if (forced !== undefined) {
        if (call.url.startsWith(TELNYX))
          return { status: forced, data: {}, headers: {} } as never;
        throw new Error("provider failure");
      }
      return this.respond(call) as never;
    });
  }

  private respond(call: Call) {
    const ok = (data: unknown, status = 200) => ({
      status,
      data,
      headers: {},
    });
    if (call.url.startsWith(TELNYX)) {
      const path = call.url.slice(TELNYX.length);
      const hooks = new RegExp(
        `^/email_domains/${this.domainId}/webhooks(?:/(.+))?$`,
      ).exec(path);
      if (path === "/email_domains" && call.method === "GET")
        return ok({ data: [this.telnyxDomain], meta: { total_pages: 1 } });
      if (
        path === `/email_domains/${this.domainId}` &&
        call.method === "PATCH"
      ) {
        this.telnyxDomain.tracking = { ...call.body?.tracking };
        return ok({ data: this.telnyxDomain });
      }
      if (hooks && call.method === "GET") return ok({ data: this.telnyxHooks });
      if (hooks && call.method === "POST") {
        const hook = { id: randomUUID(), ...call.body };
        this.telnyxHooks.push(hook);
        return ok({ data: hook }, 201);
      }
      if (hooks?.[1] && call.method === "PATCH") {
        const hook = this.telnyxHooks.find((row) => row.id === hooks[1]);
        Object.assign(hook ?? {}, call.body);
        return ok({ data: hook });
      }
      return ok({ data: [] });
    }
    const path = call.url.slice(SENDGRID.length);
    const tracking = /^\/tracking_settings\/(.+)$/.exec(path);
    if (tracking?.[1] && call.method === "GET")
      return ok(this.sendgridTracking[tracking[1]]);
    if (tracking?.[1] && call.method === "PATCH") {
      Object.assign(this.sendgridTracking[tracking[1]]!, call.body);
      return ok(this.sendgridTracking[tracking[1]]);
    }
    if (path === "/user/webhooks/event/settings/all")
      return ok({ webhooks: this.sendgridHooks });
    if (path === "/user/webhooks/event/settings" && call.method === "POST") {
      const hook = { id: randomUUID(), ...call.body };
      this.sendgridHooks.push(hook);
      return ok(hook);
    }
    const signed = /^\/user\/webhooks\/event\/settings\/signed\/(.+)$/.exec(
      path,
    );
    if (signed?.[1] && call.method === "PATCH") {
      const hook = this.sendgridHooks.find((row) => row.id === signed[1]);
      if (hook) hook.public_key = "signing-public-key";
      return ok({});
    }
    const hookPath = /^\/user\/webhooks\/event\/settings\/(.+)$/.exec(path);
    if (hookPath?.[1] && call.method === "PATCH") {
      const hook = this.sendgridHooks.find((row) => row.id === hookPath[1]);
      Object.assign(hook ?? {}, call.body);
      return ok(hook);
    }
    return ok([]);
  }
}

const caller = (
  roles: string[],
  extra: Partial<ProviderChangeCaller> = {},
): ProviderChangeCaller => ({
  actor: "member:tester",
  hasMember: true,
  viaKey: false,
  roles,
  ...extra,
});
const admin = caller(["Admin"]);
const manager = caller(["WorkspaceManager"]);

function publicKey() {
  return generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
}

jest.setTimeout(60_000);

describe("provider settings", () => {
  const providers = new Providers();
  let publisherId: string;
  let restoreSecret: () => void;
  let sendgridId: string;
  let sendgridConnection: string;
  let telnyxId: string;
  let telnyxConnection: string;
  const keys = {
    sendgridManagement: "SG.mgmtkeyid.management-secret-value",
    sendgridRuntime: "SG.runtimekeyid.runtime-secret-value",
    telnyxManagement: "telnyx-management-secret-value",
    telnyxRuntime: "telnyx-runtime-secret-value",
  };

  const sendgridUrl = () =>
    `https://df.example.com/api/public/webhooks/sendgrid/connections/${sendgridConnection}`;
  const telnyxUrl = () =>
    `https://df.example.com/api/public/webhooks/telnyx/connections/${telnyxConnection}`;

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    providers.reset();
    providers.install();
    clearTelnyxLiveInspections();
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    const sendgrid = await configureEspAccount(
      {
        publisherId,
        name: "SendGrid main",
        provider: "SendGrid",
        managementApiKey: keys.sendgridManagement,
        apiKey: keys.sendgridRuntime,
        username: "ronin-sub",
        callbackBaseUrl: "https://df.example.com",
        senderDomains: ["news.example.com"],
      },
      "api-key:setup",
    );
    sendgridId = sendgrid.id;
    sendgridConnection = sendgrid.connectionId!;
    const telnyx = await configureEspAccount(
      {
        publisherId,
        name: "Telnyx main",
        provider: "Telnyx",
        managementApiKey: keys.telnyxManagement,
        apiKey: keys.telnyxRuntime,
        webhookPublicKey: publicKey(),
        callbackBaseUrl: "https://df.example.com",
        senderDomains: ["news.example.com"],
      },
      "api-key:setup",
    );
    telnyxId = telnyx.id;
    telnyxConnection = telnyx.connectionId!;
    providers.calls = [];
  });

  afterEach(async () => {
    restoreSecret();
    await db()
      .delete(tables.sendingConnection)
      .where(eq(tables.sendingConnection.publisherId, publisherId));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.publisherId, publisherId));
    await db().delete(workspace).where(eq(workspace.id, publisherId));
  });

  const account = async (id: string) =>
    (
      await db()
        .select()
        .from(tables.publisherSendgridAccount)
        .where(eq(tables.publisherSendgridAccount.id, id))
    )[0]!;
  const audit = () =>
    db()
      .select()
      .from(tables.publisherAuditEvent)
      .where(eq(tables.publisherAuditEvent.publisherId, publisherId))
      .orderBy(asc(tables.publisherAuditEvent.createdAt));
  const auditActions = async (prefix: string) =>
    (await audit()).filter((row) => row.action.startsWith(prefix));
  const enableWrites = (
    id: string,
    source: "operator" | "webhook_mode" | "legacy" | null = "operator",
  ) =>
    db()
      .update(tables.publisherSendgridAccount)
      .set({ allowProviderWrites: true, providerWritesSource: source })
      .where(eq(tables.publisherSendgridAccount.id, id));

  describe("reading and planning", () => {
    it("reads SendGrid and Telnyx settings from the provider without returning any secret", async () => {
      const sendgrid = await getProviderSettings({
        publisherId,
        accountId: sendgridId,
        caller: admin,
      });
      expect(sendgrid.groups.map((group) => group.key)).toEqual([
        "tracking",
        "event_webhook",
      ]);
      const tracking = sendgrid.groups[0]!;
      expect(tracking.items.map((item) => item.key)).toEqual([
        "open",
        "click",
        "subscription",
        "google_analytics",
      ]);
      expect(tracking.items[1]).toMatchObject({
        values: { enabled: false, enable_text: false },
        writable: ["enabled"],
      });
      expect(sendgrid.access).toMatchObject({
        allowProviderWrites: false,
        webhookMode: "manual",
        canChange: true,
      });
      // the subuser header is sent on every read
      const sendgridCalls = providers.calls.filter((call) =>
        call.url.startsWith(SENDGRID),
      );
      expect(sendgridCalls.length).toBeGreaterThan(0);
      expect(
        sendgridCalls.every((call) => call.onBehalfOf === "ronin-sub"),
      ).toBe(true);

      const telnyx = await getProviderSettings({
        publisherId,
        accountId: telnyxId,
        caller: manager,
      });
      expect(telnyx.groups.map((group) => group.key)).toEqual([
        "tracking",
        "domains",
      ]);
      expect(telnyx.groups[0]).toMatchObject({
        risk: "account_wide",
        warnings: ["account_wide", "unsubscribe_tracking_not_per_send"],
        items: [
          {
            key: "profile",
            values: {
              open_tracking: false,
              click_tracking: false,
              unsubscribe_tracking: true,
            },
          },
        ],
      });
      expect(telnyx.groups[1]!.items[0]).toMatchObject({
        label: "news.example.com",
        readOnly: true,
        writable: [],
        values: { dmarc_policy: "reject", inbound_enabled: false },
      });
      const serialized = JSON.stringify([sendgrid, telnyx]);
      for (const secret of Object.values(keys))
        expect(serialized).not.toContain(secret);
      expect(providers.writes()).toEqual([]);
    });

    it("shows foreign event webhooks without their query string and marks only the callback as managed", async () => {
      providers.sendgridHooks.push(
        { id: "ours", url: sendgridUrl(), enabled: true, public_key: "k" },
        {
          id: "theirs",
          url: "https://other.example.com/hook?token=very-secret-token",
          enabled: true,
        },
      );
      const { groups } = await getProviderSettings({
        publisherId,
        accountId: sendgridId,
        caller: admin,
      });
      const hooks = groups.find((group) => group.key === "event_webhook")!;
      expect(hooks.items.map((item) => [item.key, item.managed])).toEqual([
        ["ours", true],
        ["theirs", false],
      ]);
      expect(JSON.stringify(hooks)).not.toContain("very-secret-token");
      expect(hooks.items[1]!.values.url).toBe("https://other.example.com/hook");
    });

    it("plans old to new values, drops unchanged fields and hashes the plan", async () => {
      const changes = [
        { group: "tracking", item: "open", field: "enabled", value: true },
        { group: "tracking", item: "click", field: "enabled", value: false },
        {
          group: "tracking",
          item: "subscription",
          field: "enabled",
          value: true,
        },
      ];
      const plan = await planProviderSettings({
        publisherId,
        accountId: sendgridId,
        changes,
      });
      expect(plan.mutations).toEqual([
        {
          group: "tracking",
          item: "open",
          itemLabel: "open",
          field: "enabled",
          from: false,
          to: true,
        },
        {
          group: "tracking",
          item: "subscription",
          itemLabel: "subscription",
          field: "enabled",
          from: false,
          to: true,
        },
      ]);
      expect(plan.warnings).toEqual(["per_send_tracking_wins"]);
      expect(plan.planHash).toMatch(/^[a-f0-9]{64}$/);
      expect(
        (
          await planProviderSettings({
            publisherId,
            accountId: sendgridId,
            changes: [...changes].reverse(),
          })
        ).planHash,
      ).toBe(plan.planHash);
      expect(providers.writes()).toEqual([]);
      const nothing = await planProviderSettings({
        publisherId,
        accountId: sendgridId,
        changes: [
          { group: "tracking", item: "open", field: "enabled", value: false },
        ],
      });
      expect(nothing.mutations).toEqual([]);
    });

    it("never accepts DMARC, inbound routing or any read-only value, and sends nothing", async () => {
      await enableWrites(telnyxId);
      const domain = providers.domainId;
      for (const [group, item, field] of [
        ["domains", domain, "dmarc_policy"],
        ["domains", domain, "dmarc_status"],
        ["domains", domain, "inbound_enabled"],
        ["tracking", "profile", "dmarc_policy"],
        ["tracking", "profile", "nonsense"],
      ] as const) {
        await expect(
          planProviderSettings({
            publisherId,
            accountId: telnyxId,
            changes: [{ group, item, field, value: true }],
          }),
        ).rejects.toMatchObject({
          code: "setting_not_writable",
          statusCode: 400,
        });
      }
      await expect(
        planProviderSettings({
          publisherId,
          accountId: telnyxId,
          changes: [{ group: "dmarc", item: domain, field: "p", value: true }],
        }),
      ).rejects.toMatchObject({ code: "unknown_setting_group" });
      await expect(
        planProviderSettings({
          publisherId,
          accountId: telnyxId,
          changes: [
            {
              group: "tracking",
              item: "profile",
              field: "open_tracking",
              value: true,
            },
            {
              group: "tracking",
              item: "profile",
              field: "open_tracking",
              value: false,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "duplicate_setting_change" });
      expect(providers.writes()).toEqual([]);
      expect(await audit()).toHaveLength(2);
    });
  });

  describe("gated writes", () => {
    const openTracking = [
      { group: "tracking", item: "open", field: "enabled", value: true },
    ];
    const plan = (changes = openTracking) =>
      planProviderSettings({ publisherId, accountId: sendgridId, changes });
    const apply = async (
      callerValue = admin,
      changes = openTracking,
      hash?: string,
    ) =>
      applyProviderSettings({
        publisherId,
        accountId: sendgridId,
        changes,
        planHash: hash ?? (await plan(changes)).planHash,
        caller: callerValue,
      });

    it("still blocks every caller while provider writes are off, before any provider write", async () => {
      for (const callerValue of [admin, manager])
        await expect(apply(callerValue)).rejects.toMatchObject({
          code: "provider_writes_disabled",
          statusCode: 409,
        });
      expect(providers.writes()).toEqual([]);
      expect(await auditActions("provider.settings")).toEqual([]);
    });

    it("writes the audit row before the provider call and the result after it", async () => {
      await enableWrites(sendgridId);
      let atCall: { action: string; status: unknown }[] = [];
      providers.onCall = async (call) => {
        if (call.method !== "PATCH") return;
        atCall = (await auditActions("provider.settings")).map((row) => ({
          action: row.action,
          status: row.next!.status,
        }));
      };
      const result = await apply();
      expect(result).toMatchObject({ status: "applied" });
      expect(atCall).toEqual([
        { action: "provider.settings_apply", status: "started" },
      ]);
      expect(providers.sendgridTracking.open).toEqual({ enabled: true });
      const rows = await auditActions("provider.settings");
      expect(rows.map((row) => row.action)).toEqual([
        "provider.settings_apply",
        "provider.settings_result",
      ]);
      expect(rows[0]).toMatchObject({
        actor: "member:tester",
        targetType: "provider_account_settings",
        targetId: sendgridId,
        previous: {
          provider: "SendGrid",
          changes: [
            { group: "tracking", item: "open", field: "enabled", value: false },
          ],
        },
        next: {
          status: "started",
          actorRole: "Admin",
          changes: [
            { group: "tracking", item: "open", field: "enabled", value: true },
          ],
        },
      });
      expect(rows[1]!.next).toMatchObject({ status: "applied", applied: 1 });
      const serialized = JSON.stringify(rows);
      for (const secret of Object.values(keys))
        expect(serialized).not.toContain(secret);
    });

    it("answers a stale plan with 409 and writes nothing", async () => {
      await enableWrites(sendgridId);
      const stale = (await plan()).planHash;
      providers.sendgridTracking.open!.enabled = true;
      await expect(apply(admin, openTracking, stale)).rejects.toMatchObject({
        code: "plan_stale",
        statusCode: 409,
      });
      const changed = [
        { group: "tracking", item: "click", field: "enabled", value: true },
      ];
      const current = (await plan(changed)).planHash;
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ revision: 99 })
        .where(eq(tables.publisherSendgridAccount.id, sendgridId));
      await expect(apply(admin, changed, current)).rejects.toMatchObject({
        code: "plan_stale",
      });
      expect(providers.writes()).toEqual([]);
      expect(await auditActions("provider.settings")).toEqual([]);
    });

    it("records the failure when the provider rejects a write, with how much was applied", async () => {
      await enableWrites(sendgridId);
      const changes = [
        { group: "tracking", item: "click", field: "enabled", value: true },
        { group: "tracking", item: "open", field: "enabled", value: true },
      ];
      providers.failWhen = (call) =>
        call.method === "PATCH" && call.url.endsWith("/tracking_settings/open")
          ? 500
          : undefined;
      await expect(apply(admin, changes)).rejects.toMatchObject({
        statusCode: 502,
        code: "sendgrid_management_request_failed",
      });
      const rows = await auditActions("provider.settings");
      expect(rows.map((row) => row.action)).toEqual([
        "provider.settings_apply",
        "provider.settings_result",
      ]);
      expect(rows[1]!.next).toMatchObject({
        status: "failed",
        code: "sendgrid_management_request_failed",
        applied: 1,
        requested: 2,
      });
      expect(providers.sendgridTracking.click).toMatchObject({ enabled: true });
      expect(providers.sendgridTracking.open).toEqual({ enabled: false });
    });

    it("applies Telnyx tracking as one full object and never sends a DMARC field", async () => {
      await enableWrites(telnyxId);
      const changes = [
        {
          group: "tracking",
          item: "profile",
          field: "unsubscribe_tracking",
          value: false,
        },
        {
          group: "tracking",
          item: "profile",
          field: "open_tracking",
          value: true,
        },
      ];
      const planned = await planProviderSettings({
        publisherId,
        accountId: telnyxId,
        changes,
      });
      expect(planned.warnings).toEqual([
        "account_wide",
        "unsubscribe_tracking_not_per_send",
      ]);
      await applyProviderSettings({
        publisherId,
        accountId: telnyxId,
        changes,
        planHash: planned.planHash,
        caller: manager,
      });
      const [write] = providers.writes();
      expect(write).toMatchObject({
        method: "PATCH",
        url: `${TELNYX}/email_domains/${providers.domainId}`,
        key: keys.telnyxManagement,
        body: {
          tracking: {
            open_tracking: true,
            click_tracking: false,
            unsubscribe_tracking: false,
          },
        },
      });
      expect(Object.keys(write!.body ?? {})).toEqual(["tracking"]);
      expect(providers.telnyxDomain.dmarc_policy.p).toBe("reject");
      expect(providers.writes()).toHaveLength(1);
    });

    it("edits event webhook flags with the full current state and the provider's url", async () => {
      await enableWrites(sendgridId);
      providers.sendgridHooks.push({
        id: "hook-1",
        url: "https://other.example.com/hook?token=very-secret-token",
        enabled: true,
        delivered: true,
        bounce: true,
      });
      const changes = [
        { group: "event_webhook", item: "hook-1", field: "open", value: true },
      ];
      await apply(manager, changes);
      const [write] = providers.writes();
      expect(write).toMatchObject({
        method: "PATCH",
        url: `${SENDGRID}/user/webhooks/event/settings/hook-1`,
        body: {
          url: "https://other.example.com/hook?token=very-secret-token",
          enabled: true,
          delivered: true,
          bounce: true,
          open: true,
          click: false,
        },
      });
      expect(JSON.stringify(await audit())).not.toContain("very-secret-token");
    });
  });

  describe("per-send tracking", () => {
    const envelope = (): NeutralEnvelope =>
      ({
        version: 2,
        newsletterSendId: randomUUID(),
        mailData: {
          from: { email: "editor@news.example.com", name: "Editor" },
          to: "reader@example.com",
          subject: "Issue",
          html: "<p>Hi</p>",
          headers: { "List-Unsubscribe": "<https://df.example.com/u>" },
        },
        success: { type: "MessageSent", variant: { type: "Email" } },
        tags: { workspaceId: "w", userId: "u", messageId: "m" },
        recipients: ["reader@example.com"],
        clickTracking: "off",
      }) as unknown as NeutralEnvelope;
    const ctx = {
      sendId: "7f5f6a2c-7fa1-4f5e-9c0e-1b7a6c3f1c11",
      attemptId: "0e1f8c0e-8a0d-4a3e-9d6d-1a2b3c4d5e6f",
      lane: {},
      region: "global" as const,
    };
    const bytes = () =>
      JSON.stringify([
        sendgridAdapter.buildRequest(envelope(), ctx),
        telnyxAdapter.buildRequest(envelope(), ctx),
      ]);

    it("keeps every newsletter request unchanged and tracking off after the account defaults are turned on", async () => {
      await enableWrites(sendgridId);
      await enableWrites(telnyxId);
      const fixed = envelope();
      const before = JSON.stringify([
        sendgridAdapter.buildRequest(fixed, ctx),
        telnyxAdapter.buildRequest(fixed, ctx),
      ]);
      const sendgridChanges = [
        { group: "tracking", item: "open", field: "enabled", value: true },
        { group: "tracking", item: "click", field: "enabled", value: true },
        {
          group: "tracking",
          item: "subscription",
          field: "enabled",
          value: true,
        },
        {
          group: "tracking",
          item: "google_analytics",
          field: "enabled",
          value: true,
        },
      ];
      await applyProviderSettings({
        publisherId,
        accountId: sendgridId,
        changes: sendgridChanges,
        planHash: (
          await planProviderSettings({
            publisherId,
            accountId: sendgridId,
            changes: sendgridChanges,
          })
        ).planHash,
        caller: admin,
      });
      const telnyxChanges = [
        {
          group: "tracking",
          item: "profile",
          field: "open_tracking",
          value: true,
        },
        {
          group: "tracking",
          item: "profile",
          field: "click_tracking",
          value: true,
        },
      ];
      await applyProviderSettings({
        publisherId,
        accountId: telnyxId,
        changes: telnyxChanges,
        planHash: (
          await planProviderSettings({
            publisherId,
            accountId: telnyxId,
            changes: telnyxChanges,
          })
        ).planHash,
        caller: admin,
      });
      expect(providers.sendgridTracking.open).toEqual({ enabled: true });
      expect(providers.telnyxDomain.tracking).toMatchObject({
        open_tracking: true,
        click_tracking: true,
      });
      const after = JSON.stringify([
        sendgridAdapter.buildRequest(fixed, ctx),
        telnyxAdapter.buildRequest(fixed, ctx),
      ]);
      expect(after).toBe(before);
      const [sendgridRequest, telnyxRequest] = JSON.parse(after);
      expect(sendgridRequest.mailData.trackingSettings).toEqual(
        perSendTracking("off"),
      );
      expect(telnyxRequest.body.tracking_settings).toEqual({
        open_tracking: false,
        click_tracking: false,
      });
      expect(bytes()).toContain("trackingSettings");
    });
  });

  describe("authorization", () => {
    it.each<[string, ProviderChangeCaller, boolean, string]>([
      ["Admin", caller(["Admin"]), true, ""],
      ["Manager with the permission", caller(["WorkspaceManager"]), true, ""],
      ["Author", caller(["Author"]), false, "provider_change_forbidden"],
      ["Viewer", caller(["Viewer"]), false, "provider_change_forbidden"],
      [
        "no role in this workspace",
        caller([]),
        false,
        "provider_change_forbidden",
      ],
      [
        "delegated key owned by an Admin",
        caller(["Admin"], { viaKey: true, actor: "api-key:k" }),
        true,
        "",
      ],
      [
        "delegated key owned by a Manager",
        caller(["WorkspaceManager"], { viaKey: true, actor: "api-key:k" }),
        true,
        "",
      ],
      [
        "legacy key without an owner member",
        caller([], { hasMember: false, viaKey: true, actor: "api-key:legacy" }),
        false,
        "legacy_key_refused",
      ],
      [
        "no member and no key",
        caller([], { hasMember: false }),
        false,
        "provider_change_forbidden",
      ],
    ])("%s", async (_name, who, allowed, code) => {
      if (allowed)
        await expect(
          authorizeProviderChange(publisherId, who),
        ).resolves.toMatch(/Admin|WorkspaceManager/);
      else
        await expect(
          authorizeProviderChange(publisherId, who),
        ).rejects.toMatchObject({ code, statusCode: 403 });
    });

    it("lets an Admin switch the manager permission off, which blocks managers and keys they own but not Admins", async () => {
      await enableWrites(sendgridId);
      await expect(
        setManagerProviderWrites({
          publisherId,
          enabled: false,
          caller: manager,
        }),
      ).rejects.toMatchObject({ code: "admin_required" });
      await expect(
        setManagerProviderWrites({
          publisherId,
          enabled: false,
          caller: caller([], { hasMember: false, viaKey: true }),
        }),
      ).rejects.toMatchObject({ code: "legacy_key_refused" });
      expect(
        await setManagerProviderWrites({
          publisherId,
          enabled: false,
          caller: admin,
        }),
      ).toEqual({ managerProviderWrites: false, changed: true });
      expect(
        await setManagerProviderWrites({
          publisherId,
          enabled: false,
          caller: admin,
        }),
      ).toEqual({ managerProviderWrites: false, changed: false });
      const keyManager = caller(["WorkspaceManager"], { viaKey: true });
      for (const blocked of [manager, keyManager])
        await expect(
          authorizeProviderChange(publisherId, blocked),
        ).rejects.toMatchObject({ code: "manager_provider_changes_disabled" });
      await expect(
        setProviderWrites({
          publisherId,
          accountId: telnyxId,
          enabled: true,
          caller: manager,
        }),
      ).rejects.toMatchObject({ code: "manager_provider_changes_disabled" });
      await expect(authorizeProviderChange(publisherId, admin)).resolves.toBe(
        "Admin",
      );
      expect(await getPublisherSettings(publisherId, manager)).toEqual({
        managerProviderWrites: false,
        canChangeProvider: false,
        canChangePermission: false,
      });
      expect(await getPublisherSettings(publisherId, admin)).toEqual({
        managerProviderWrites: false,
        canChangeProvider: true,
        canChangePermission: true,
      });
      const rows = await auditActions("publisher.manager_provider_writes");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        previous: { managerProviderWrites: true },
        next: { managerProviderWrites: false, actorRole: "Admin" },
      });
      await setManagerProviderWrites({
        publisherId,
        enabled: true,
        caller: admin,
      });
      await expect(authorizeProviderChange(publisherId, manager)).resolves.toBe(
        "WorkspaceManager",
      );
    });
  });

  describe("provider writes switch", () => {
    const sw = (enabled: boolean, who = admin, id = sendgridId) =>
      setProviderWrites({ publisherId, accountId: id, enabled, caller: who });

    it("turns writes on and off with an audit row each and nothing for a repeat", async () => {
      expect(await sw(true, manager)).toEqual({
        allowProviderWrites: true,
        providerWritesSource: "operator",
        changed: true,
      });
      expect(await sw(true)).toMatchObject({ changed: false });
      expect(await sw(false)).toEqual({
        allowProviderWrites: false,
        providerWritesSource: null,
        changed: true,
      });
      expect(await sw(false)).toMatchObject({ changed: false });
      const rows = await auditActions("provider.writes");
      expect(rows.map((row) => [row.previous, row.next])).toEqual([
        [
          { allowProviderWrites: false, providerWritesSource: null },
          {
            allowProviderWrites: true,
            providerWritesSource: "operator",
            actorRole: "WorkspaceManager",
          },
        ],
        [
          { allowProviderWrites: true, providerWritesSource: "operator" },
          {
            allowProviderWrites: false,
            providerWritesSource: null,
            actorRole: "Admin",
          },
        ],
      ]);
      await expect(sw(true, caller(["Author"]))).rejects.toMatchObject({
        code: "provider_change_forbidden",
      });
      await expect(
        sw(true, caller([], { hasMember: false, viaKey: true })),
      ).rejects.toMatchObject({ code: "legacy_key_refused" });
      await expect(sw(true, admin, randomUUID())).rejects.toMatchObject({
        code: "esp_account_not_found",
        statusCode: 404,
      });
    });
  });

  describe("webhook mode", () => {
    const plan = (mode: "manual" | "automatic", id = sendgridId) =>
      planWebhookMode({ publisherId, accountId: id, mode });
    const setMode = async (
      mode: "manual" | "automatic",
      id = sendgridId,
      who = admin,
    ) =>
      setWebhookMode({
        publisherId,
        accountId: id,
        mode,
        planHash: (await plan(mode, id)).planHash,
        caller: who,
      });
    const registrations = () =>
      db()
        .select()
        .from(tables.providerWebhookRegistration)
        .where(eq(tables.providerWebhookRegistration.accountId, sendgridId));

    it("plans the webhooks to create, what is left alone and the provider-writes change", async () => {
      providers.sendgridHooks.push({
        id: "foreign",
        url: "https://other.example.com/hook",
        enabled: true,
      });
      const planned = await plan("automatic");
      expect(planned).toMatchObject({
        from: "manual",
        to: "automatic",
        unchanged: false,
        blocked: false,
        providerWrites: { from: false, to: true, source: "webhook_mode" },
        actions: [{ kind: "create", scope: "", events: 11 }],
        untouched: 1,
        scopes: [{ scope: "", state: "missing", managed: false }],
      });
      expect((await plan("manual")).unchanged).toBe(true);
      const telnyx = await plan("automatic", telnyxId);
      expect(telnyx).toMatchObject({
        actions: [{ kind: "create", scope: "news.example.com" }],
        providerWrites: { to: true },
      });
      expect(providers.writes()).toEqual([]);
    });

    it("is blocked when a precondition fails", async () => {
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ callbackBaseUrl: null })
        .where(eq(tables.publisherSendgridAccount.id, sendgridId));
      expect(await plan("automatic")).toMatchObject({
        blocked: true,
        preconditions: expect.arrayContaining([
          { code: "callback_origin_required", ok: false },
        ]),
      });
      await expect(setMode("automatic")).rejects.toMatchObject({
        code: "webhook_mode_preconditions_failed",
      });
      expect((await account(sendgridId)).webhookMode).toBe("manual");
    });

    it("switches to automatic with the mode, the writes flag and the audit row in one commit, then creates a signed SendGrid webhook", async () => {
      let during: AccountRow | undefined;
      providers.onCall = async (call) => {
        if (call.method !== "GET") during ??= await account(sendgridId);
      };
      const result = await setMode("automatic");
      expect(result).toMatchObject({
        webhookMode: "automatic",
        allowProviderWrites: true,
        providerWritesSource: "webhook_mode",
        sync: { state: "ok", actions: 1 },
      });
      // the first provider call already sees both fields committed
      expect(during).toMatchObject({
        webhookMode: "automatic",
        allowProviderWrites: true,
        providerWritesSource: "webhook_mode",
        webhookModeChangedBy: "member:tester",
      });
      const rows = await auditActions("webhook_mode.");
      expect(rows.map((row) => row.action)).toEqual([
        "webhook_mode.automatic",
        "webhook_mode.sync",
        "webhook_mode.sync",
      ]);
      expect(rows[0]).toMatchObject({
        previous: {
          webhookMode: "manual",
          allowProviderWrites: false,
          providerWritesSource: null,
        },
        next: {
          webhookMode: "automatic",
          allowProviderWrites: true,
          providerWritesSource: "webhook_mode",
          actorRole: "Admin",
        },
      });
      expect(rows[1]!.next).toMatchObject({ status: "started" });
      expect(rows[2]!.next).toMatchObject({ status: "applied" });
      expect(
        providers
          .writes()
          .map((call) => [
            call.method,
            call.url.slice(SENDGRID.length),
            call.body?.enabled,
          ]),
      ).toEqual([
        ["POST", "/user/webhooks/event/settings", false],
        [
          "PATCH",
          expect.stringMatching(/^\/user\/webhooks\/event\/settings\/signed\//),
          true,
        ],
        [
          "PATCH",
          expect.stringMatching(/^\/user\/webhooks\/event\/settings\/[^/]+$/),
          true,
        ],
      ]);
      expect(providers.sendgridHooks[0]).toMatchObject({
        url: sendgridUrl(),
        enabled: true,
        public_key: "signing-public-key",
        friendly_name: `ronin-${sendgridConnection}`,
      });
      expect(await registrations()).toMatchObject([
        { providerObjectId: providers.sendgridHooks[0]!.id, createdBy: "df" },
      ]);
      expect((await account(sendgridId)).webhookSync).toMatchObject({
        state: "ok",
      });
    });

    it("creates the Telnyx webhook on each sender domain with the events the receiver handles", async () => {
      const result = await setMode("automatic", telnyxId, manager);
      expect(result).toMatchObject({
        webhookMode: "automatic",
        sync: { state: "ok", actions: 1 },
      });
      const [write] = providers.writes();
      expect(write).toMatchObject({
        method: "POST",
        url: `${TELNYX}/email_domains/${providers.domainId}/webhooks`,
        key: keys.telnyxManagement,
        body: { url: telnyxUrl() },
      });
      expect(write!.body?.events).toEqual(
        expect.arrayContaining(TELNYX_EVENTS),
      );
      expect(providers.telnyxHooks).toHaveLength(1);
    });

    it("blocks an Author, a legacy key, and a Manager once the permission is off, without changing anything", async () => {
      await setManagerProviderWrites({
        publisherId,
        enabled: false,
        caller: admin,
      });
      for (const [who, code] of [
        [caller(["Author"]), "provider_change_forbidden"],
        [caller([], { hasMember: false, viaKey: true }), "legacy_key_refused"],
        [manager, "manager_provider_changes_disabled"],
      ] as const)
        await expect(
          setMode("automatic", sendgridId, who),
        ).rejects.toMatchObject({ code });
      expect(await account(sendgridId)).toMatchObject({
        webhookMode: "manual",
        allowProviderWrites: false,
      });
      expect(providers.writes()).toEqual([]);
    });

    it("rejects a stale plan without changing the account or the provider", async () => {
      const stale = (await plan("automatic")).planHash;
      providers.sendgridHooks.push({
        id: "late",
        url: "https://other.example.com/hook",
        enabled: true,
      });
      await expect(
        setWebhookMode({
          publisherId,
          accountId: sendgridId,
          mode: "automatic",
          planHash: stale,
          caller: admin,
        }),
      ).rejects.toMatchObject({ code: "plan_stale", statusCode: 409 });
      expect(await account(sendgridId)).toMatchObject({
        webhookMode: "manual",
        allowProviderWrites: false,
      });
      expect(providers.writes()).toEqual([]);
    });

    it("reverts the writes flag on manual only when automatic mode switched it on", async () => {
      // automatic turned writes on: manual turns them off
      await setMode("automatic");
      await expect(
        setProviderWrites({
          publisherId,
          accountId: sendgridId,
          enabled: false,
          caller: admin,
        }),
      ).rejects.toMatchObject({ code: "webhook_mode_automatic" });
      const back = await setMode("manual");
      expect(back).toMatchObject({
        webhookMode: "manual",
        allowProviderWrites: false,
        providerWritesSource: null,
        sync: null,
      });
      const manualRow = (await auditActions("webhook_mode.manual"))[0]!;
      expect(manualRow).toMatchObject({
        previous: {
          webhookMode: "automatic",
          allowProviderWrites: true,
          providerWritesSource: "webhook_mode",
        },
        next: {
          webhookMode: "manual",
          allowProviderWrites: false,
          providerWritesSource: null,
        },
      });

      // writes were already on from the operator: manual leaves them on
      await setProviderWrites({
        publisherId,
        accountId: telnyxId,
        enabled: true,
        caller: admin,
      });
      await setMode("automatic", telnyxId);
      expect(await account(telnyxId)).toMatchObject({
        allowProviderWrites: true,
        providerWritesSource: "operator",
      });
      expect(await setMode("manual", telnyxId)).toMatchObject({
        allowProviderWrites: true,
        providerWritesSource: "operator",
      });

      // an explicit enable during automatic mode takes over the source
      await setMode("automatic");
      expect(
        await setProviderWrites({
          publisherId,
          accountId: sendgridId,
          enabled: true,
          caller: admin,
        }),
      ).toMatchObject({ providerWritesSource: "operator", changed: true });
      expect(await setMode("manual")).toMatchObject({
        allowProviderWrites: true,
        providerWritesSource: "operator",
      });

      // legacy accounts are never reverted
      await db()
        .update(tables.publisherSendgridAccount)
        .set({
          allowProviderWrites: true,
          providerWritesSource: "legacy",
          webhookMode: "manual",
        })
        .where(eq(tables.publisherSendgridAccount.id, sendgridId));
      await setMode("automatic");
      expect(await setMode("manual")).toMatchObject({
        allowProviderWrites: true,
        providerWritesSource: "legacy",
      });
    });

    it("never modifies a foreign webhook and leaves an actionable state when one at the callback is incomplete", async () => {
      providers.telnyxHooks.push(
        {
          id: "foreign-1",
          url: "https://other.example.com/events",
          events: ["email.delivered"],
        },
        { id: "foreign-2", url: telnyxUrl(), events: ["email.delivered"] },
      );
      const result = await setMode("automatic", telnyxId);
      expect(result.sync).toMatchObject({
        state: "failed",
        code: "foreign_webhook_incomplete",
      });
      expect(providers.writes()).toEqual([]);
      expect(
        providers.telnyxHooks.map((hook) => [hook.id, hook.events]),
      ).toEqual([
        ["foreign-1", ["email.delivered"]],
        ["foreign-2", ["email.delivered"]],
      ]);
      expect((await account(telnyxId)).webhookSync).toMatchObject({
        state: "failed",
        code: "foreign_webhook_incomplete",
      });
      expect(
        (await getFleet(publisherId)).trucks.find(
          (truck) => truck.accountId === telnyxId,
        ),
      ).toMatchObject({
        webhookMode: "automatic",
        allowProviderWrites: true,
        webhookSync: { state: "failed", code: "foreign_webhook_incomplete" },
      });
    });

    it("leaves SendGrid webhooks that are not ours alone while it creates its own", async () => {
      providers.sendgridHooks.push({
        id: "foreign",
        url: "https://other.example.com/hook",
        enabled: false,
        delivered: true,
      });
      await setMode("automatic");
      expect(
        providers.writes().every((call) => !call.url.endsWith("/foreign")),
      ).toBe(true);
      expect(providers.sendgridHooks[0]).toEqual({
        id: "foreign",
        url: "https://other.example.com/hook",
        enabled: false,
        delivered: true,
      });
      expect(providers.sendgridHooks).toHaveLength(2);
    });

    it("keeps the mode and the flag and records a failed sync when the provider fails", async () => {
      providers.failWhen = (call) => (call.method === "POST" ? 503 : undefined);
      const result = await setMode("automatic", telnyxId);
      expect(result).toMatchObject({
        webhookMode: "automatic",
        allowProviderWrites: true,
        sync: { state: "failed", code: "telnyx_unavailable", actions: 0 },
      });
      expect(await account(telnyxId)).toMatchObject({
        webhookMode: "automatic",
        allowProviderWrites: true,
        webhookSync: { state: "failed", code: "telnyx_unavailable" },
      });
      const sync = await auditActions("webhook_mode.sync");
      expect(sync.map((row) => row.next!.status)).toEqual([
        "started",
        "failed",
      ]);
    });

    it("fails the sync with a precondition code when the Telnyx webhook key is missing", async () => {
      await setMode("automatic", telnyxId);
      await db()
        .update(tables.sendingConnection)
        .set({ webhookKeys: [] })
        .where(eq(tables.sendingConnection.id, telnyxConnection));
      providers.telnyxHooks.splice(0);
      providers.calls = [];
      const state = await syncAccountWebhooks({
        publisherId,
        accountId: telnyxId,
        actor: "automatic",
      });
      expect(state).toMatchObject({
        state: "failed",
        code: "webhook_key_required",
      });
      expect(providers.writes()).toEqual([]);
    });

    it("recreates a missing webhook from the cron step and does nothing when everything is in place", async () => {
      await setMode("automatic");
      await setMode("automatic", telnyxId);
      const settled = (await audit()).length;
      providers.calls = [];
      expect(await reconcileProviderWebhooks()).toEqual({
        checked: 2,
        failed: 0,
      });
      expect(providers.writes()).toEqual([]);
      expect((await audit()).length).toBe(settled);

      providers.sendgridHooks.splice(0);
      providers.telnyxHooks.splice(0);
      expect(await reconcileProviderWebhooks()).toEqual({
        checked: 2,
        failed: 0,
      });
      expect(providers.sendgridHooks).toHaveLength(1);
      expect(providers.telnyxHooks).toHaveLength(1);
      expect(
        (await auditActions("webhook_mode.sync"))
          .slice(-2)
          .map((row) => row.actor),
      ).toEqual(["automatic", "automatic"]);
    });

    it("repairs the events of a webhook it created and ignores manual accounts and retired ones", async () => {
      await setMode("automatic", telnyxId);
      providers.calls = [];
      providers.telnyxHooks[0]!.events = ["email.delivered"];
      expect(await reconcileProviderWebhooks()).toEqual({
        checked: 1,
        failed: 0,
      });
      expect(providers.telnyxHooks[0]!.events).toEqual(
        expect.arrayContaining(TELNYX_EVENTS),
      );
      expect(providers.writes()).toHaveLength(1);
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ operatorState: "retired" })
        .where(eq(tables.publisherSendgridAccount.id, telnyxId));
      providers.calls = [];
      expect(await reconcileProviderWebhooks()).toEqual({
        checked: 0,
        failed: 0,
      });
      expect(providers.calls).toEqual([]);
    });
  });

  describe("duplicate Telnyx receiver", () => {
    const legacy =
      "https://email.example.com/api/public/webhooks/telnyx?workspaceId=ws";

    it("warns on the report, the readiness snapshot and the fleet when both receivers are registered", async () => {
      providers.telnyxHooks.push(
        { id: "old", url: legacy, events: TELNYX_EVENTS },
        { id: "new", url: telnyxUrl(), events: TELNYX_EVENTS },
      );
      const report = await inspectSendgridAccount({
        publisherId,
        accountId: telnyxId,
      });
      expect(report).toMatchObject({
        ready: true,
        warnings: ["duplicate_telnyx_receiver"],
      });
      const truck = (await getFleet(publisherId)).trucks.find(
        (row) => row.accountId === telnyxId,
      )!;
      expect(truck.readiness).toMatchObject({
        ready: true,
        warnings: ["duplicate_telnyx_receiver"],
      });
      const settings = await getProviderSettings({
        publisherId,
        accountId: telnyxId,
        caller: admin,
      });
      expect(settings.webhooks.scopes).toMatchObject([
        { scope: "news.example.com", legacyReceiver: true },
      ]);
    });

    it("stays silent with only one receiver", async () => {
      providers.telnyxHooks.push({
        id: "old",
        url: legacy,
        events: TELNYX_EVENTS,
      });
      expect(
        await inspectSendgridAccount({ publisherId, accountId: telnyxId }),
      ).toMatchObject({
        warnings: [],
        findings: expect.arrayContaining(["webhook_not_ready"]),
      });
      providers.telnyxHooks.splice(0, 1, {
        id: "new",
        url: telnyxUrl(),
        events: TELNYX_EVENTS,
      });
      const clean = await inspectSendgridAccount({
        publisherId,
        accountId: telnyxId,
      });
      expect("warnings" in clean && clean.warnings).toEqual([]);
      expect(
        (await getFleet(publisherId)).trucks.find(
          (row) => row.accountId === telnyxId,
        )!.readiness.warnings,
      ).toEqual([]);
    });

    it("reports the DMARC policy of each sender domain from the stored inspection and never a SendGrid value", async () => {
      providers.telnyxHooks.push({
        id: "new",
        url: telnyxUrl(),
        events: TELNYX_EVENTS,
      });
      await inspectSendgridAccount({ publisherId, accountId: telnyxId });
      const [connection] = await db()
        .select()
        .from(tables.sendingConnection)
        .where(eq(tables.sendingConnection.id, telnyxConnection));
      expect(connection!.provisioning.domains).toMatchObject([
        {
          domain: "news.example.com",
          dmarc: { policy: "reject", pct: 100, status: "missing_optional" },
        },
      ]);
    });
  });

  describe("SendGrid account audit", () => {
    it("writes a provider.account_upsert row without secrets on create and on update", async () => {
      const rows = await auditActions("provider.account_upsert");
      const created = rows.find((row) => row.targetId === sendgridId)!;
      expect(created).toMatchObject({
        actor: "api-key:setup",
        targetType: "esp_account",
        previous: null,
        next: {
          provider: "SendGrid",
          name: "SendGrid main",
          revision: 1,
          region: "global",
          username: "ronin-sub",
          senderDomains: ["news.example.com"],
          hasApiKey: true,
          hasManagementKey: true,
        },
      });
      await configureEspAccount(
        {
          publisherId,
          id: sendgridId,
          name: "SendGrid renamed",
          provider: "SendGrid",
          senderDomains: ["news.example.com", "alerts.example.com"],
        },
        "member:editor",
      );
      const all = (await auditActions("provider.account_upsert")).filter(
        (row) => row.targetId === sendgridId,
      );
      expect(all).toHaveLength(2);
      expect(all[1]).toMatchObject({
        actor: "member:editor",
        previous: { name: "SendGrid main", revision: 1 },
        next: {
          name: "SendGrid renamed",
          revision: 2,
          senderDomains: ["news.example.com", "alerts.example.com"],
        },
      });
      const serialized = JSON.stringify(all);
      for (const secret of Object.values(keys))
        expect(serialized).not.toContain(secret);
      expect(
        (
          await listPublisherAudit(publisherId, {
            action: "provider.account_upsert",
          })
        ).items,
      ).toHaveLength(3);
    });
  });
});
