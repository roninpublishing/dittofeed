/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/unbound-method */
import axios from "axios";
import { generateKeyPairSync, randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import { installNewsletterSecretFixture } from "../test/newsletterSecretFixture";
import { db } from "./db";
import * as tables from "./db/publisherSchema";
import { workspace } from "./db/schema";
import {
  configureEspAccount,
  configureSendgridAccount,
  ConfigureTelnyxAccountInput,
  getNewsletterSendingOptions,
  getSendingInfrastructure,
  inspectSendgridAccount,
  inspectSendgridConnection,
  reconcileSendgridDomain,
} from "./newsletterInfrastructure";
import { decryptNewsletterSecret } from "./newsletterSecrets";
import { listPublisherAudit } from "./publisherAudit";
import {
  clearTelnyxLiveInspections,
  TELNYX_REQUIRED_EVENTS,
} from "./sendingAdapters/telnyxInspect";
import { createWorkspace } from "./workspaces";

jest.mock("axios");
const request = jest.mocked(axios.request);

function publicKey() {
  return generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
}

describe("telnyx ESP accounts", () => {
  let publisherId: string;
  let newsletterId: string;
  let restoreSecret: () => void;
  const secrets = {
    apiKey: "telnyx-runtime-secret-value",
    managementApiKey: "telnyx-management-secret-value",
  };
  let webhookPublicKey: string;

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    webhookPublicKey = publicKey();
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    newsletterId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db()
      .insert(tables.newsletter)
      .values({
        workspaceId: newsletterId,
        publisherId,
        slug: "telnyx-accounts",
        status: "active" as const,
      });
    request.mockReset();
    clearTelnyxLiveInspections();
  });

  afterEach(async () => {
    restoreSecret();
    await db()
      .delete(tables.sendingConnection)
      .where(eq(tables.sendingConnection.publisherId, publisherId));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.publisherId, publisherId));
    await db().delete(workspace).where(eq(workspace.id, newsletterId));
    await db().delete(workspace).where(eq(workspace.id, publisherId));
  });

  const create = (overrides: Partial<ConfigureTelnyxAccountInput> = {}) =>
    configureEspAccount(
      {
        publisherId,
        name: "Telnyx main",
        provider: "Telnyx",
        ...secrets,
        webhookPublicKey,
        callbackBaseUrl: "https://df.example.com",
        senderDomains: ["News.Example.com"],
        senderEmails: ["editor@news.example.com"],
        ...overrides,
      },
      "api-key:test",
    );
  const history = () =>
    listPublisherAudit(publisherId, { action: "provider.account_upsert" });

  it("creates a sandbox account with encrypted keys, no subuser and no IPs, and a history row without secrets", async () => {
    const created = await create();
    expect(created).toMatchObject({
      provider: "Telnyx",
      name: "Telnyx main",
      sandboxMode: true,
      hasApiKey: true,
      hasManagementKey: true,
      hasWebhookKey: true,
      region: "global",
      status: "draft",
      revision: 1,
      senderDomains: ["news.example.com"],
      senderEmails: ["editor@news.example.com"],
      allowRealSends: false,
      allowProviderWrites: false,
      capabilities: { automatic: true, pool: false, ip: false },
    });
    expect(created.username).toBeUndefined();
    expect(created.callbackUrl).toBe(
      `https://df.example.com/api/public/webhooks/telnyx/connections/${created.connectionId!}`,
    );
    const serialized = JSON.stringify(created);
    for (const secret of [...Object.values(secrets), webhookPublicKey])
      expect(serialized).not.toContain(secret);

    const [account] = await db()
      .select()
      .from(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.id, created.id));
    const [connection] = await db()
      .select()
      .from(tables.sendingConnection)
      .where(eq(tables.sendingConnection.accountId, created.id));
    expect(account).toMatchObject({
      provider: "Telnyx",
      providerConfig: { sandboxMode: true },
    });
    expect(connection).toMatchObject({
      username: "",
      status: "draft",
      webhookKeys: [{ key: webhookPublicKey }],
    });
    expect(decryptNewsletterSecret(connection!.encryptedApiKey!)).toBe(
      secrets.apiKey,
    );
    expect(decryptNewsletterSecret(account!.encryptedManagementKey!)).toBe(
      secrets.managementApiKey,
    );
    const stored = JSON.stringify([account, connection]);
    for (const secret of Object.values(secrets))
      expect(stored).not.toContain(secret);
    expect(
      await db()
        .select()
        .from(tables.sendingIp)
        .where(eq(tables.sendingIp.accountId, created.id)),
    ).toEqual([]);

    const { items } = await history();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      actor: "api-key:test",
      action: "provider.account_upsert",
      targetType: "esp_account",
      targetId: created.id,
      previous: null,
      next: {
        provider: "Telnyx",
        sandboxMode: true,
        hasApiKey: true,
        hasManagementKey: true,
        hasWebhookKey: true,
        senderDomains: ["news.example.com"],
      },
    });
    const audit = JSON.stringify(items);
    for (const secret of [...Object.values(secrets), webhookPublicKey])
      expect(audit).not.toContain(secret);
  });

  it("offers the account to newsletters with Telnyx capabilities", async () => {
    await create();
    const options = await getNewsletterSendingOptions(newsletterId);
    expect(options.accounts).toMatchObject([
      {
        provider: "Telnyx",
        capabilities: { automatic: true, pool: false, ip: false },
      },
    ]);
    const inventory = await getSendingInfrastructure(publisherId);
    expect(inventory.accounts[0]).toMatchObject({
      provider: "Telnyx",
      sandboxMode: true,
    });
  });

  it("bumps the revision and resets readiness when sandbox mode or a key changes, keeps unsent keys, and audits previous and next", async () => {
    const created = await create();
    await db()
      .update(tables.sendingConnection)
      .set({ status: "ready" })
      .where(eq(tables.sendingConnection.accountId, created.id));
    const unchanged = await create({
      id: created.id,
      apiKey: undefined,
      managementApiKey: undefined,
      webhookPublicKey: undefined,
    });
    expect(unchanged).toMatchObject({
      revision: 1,
      status: "ready",
      hasApiKey: true,
    });

    const rotated = publicKey();
    const edited = await create({
      id: created.id,
      name: "Renamed",
      sandboxMode: false,
      webhookPublicKey: rotated,
      apiKey: undefined,
      managementApiKey: undefined,
    });
    expect(edited).toMatchObject({
      name: "Renamed",
      sandboxMode: false,
      revision: 2,
      status: "draft",
      hasApiKey: true,
      hasManagementKey: true,
    });
    const [connection] = await db()
      .select()
      .from(tables.sendingConnection)
      .where(eq(tables.sendingConnection.accountId, created.id));
    expect(connection!.revision).toBe(2);
    expect(connection!.webhookKeys[0]).toEqual({ key: rotated });
    expect(connection!.webhookKeys[1]).toMatchObject({ key: webhookPublicKey });
    expect(
      Date.parse(connection!.webhookKeys[1]!.validUntil!) - Date.now(),
    ).toBeGreaterThan(23 * 3_600_000);
    expect(decryptNewsletterSecret(connection!.encryptedApiKey!)).toBe(
      secrets.apiKey,
    );

    const { items } = await history();
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      previous: { sandboxMode: true, revision: 1, name: "Telnyx main" },
      next: { sandboxMode: false, revision: 2, name: "Renamed" },
    });
    expect(JSON.stringify(items)).not.toContain(rotated);
  });

  it("stores the trial flag, defaults it to false, keeps readiness and revision, and audits previous and next", async () => {
    const created = await create();
    expect(created).toMatchObject({ trialAccount: false, revision: 1 });
    await db()
      .update(tables.sendingConnection)
      .set({ status: "ready" })
      .where(eq(tables.sendingConnection.accountId, created.id));
    const flagged = await create({
      id: created.id,
      apiKey: undefined,
      managementApiKey: undefined,
      webhookPublicKey: undefined,
      trialAccount: true,
    });
    expect(flagged).toMatchObject({
      trialAccount: true,
      sandboxMode: true,
      revision: 1,
      status: "ready",
    });
    const [account] = await db()
      .select()
      .from(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.id, created.id));
    expect(account!.providerConfig).toEqual({
      sandboxMode: true,
      trialAccount: true,
    });
    const kept = await create({
      id: created.id,
      apiKey: undefined,
      managementApiKey: undefined,
      webhookPublicKey: undefined,
    });
    expect(kept).toMatchObject({ trialAccount: true });
    const cleared = await create({
      id: created.id,
      apiKey: undefined,
      managementApiKey: undefined,
      webhookPublicKey: undefined,
      trialAccount: false,
    });
    expect(cleared).toMatchObject({ trialAccount: false });
    const { items } = await history();
    expect(items).toHaveLength(4);
    // newest first
    expect(items[0]).toMatchObject({
      previous: { trialAccount: true },
      next: { trialAccount: false },
    });
    expect(items[1]).toMatchObject({
      previous: { trialAccount: true },
      next: { trialAccount: true },
    });
    expect(items[2]).toMatchObject({
      previous: { trialAccount: false },
      next: { trialAccount: true },
    });
    expect(items[3]).toMatchObject({
      previous: null,
      next: { trialAccount: false },
    });
  });

  it.each<[string, Partial<ConfigureTelnyxAccountInput>, string]>([
    [
      "a short public key",
      { webhookPublicKey: "AAAA" },
      "invalid_telnyx_public_key",
    ],
    [
      "a public key that is not canonical base64",
      { webhookPublicKey: `${publicKey().slice(0, 42)}!=` },
      "invalid_telnyx_public_key",
    ],
    [
      "an insecure callback origin",
      { callbackBaseUrl: "http://df.example.com" },
      "invalid_callback_origin",
    ],
    [
      "a callback path",
      { callbackBaseUrl: "https://df.example.com/x" },
      "invalid_callback_origin",
    ],
    ["an empty name", { name: " " }, "invalid_account_name"],
    ["an empty key", { apiKey: " " }, "invalid_telnyx_api_key"],
    [
      "the same key for management and sending",
      { managementApiKey: secrets.apiKey },
      "management_and_runtime_keys_must_differ",
    ],
    [
      "an invalid sender domain",
      { senderDomains: ["not a domain"] },
      "invalid_sender_domain",
    ],
  ])("rejects %s", async (_name, overrides, code) => {
    await expect(create(overrides)).rejects.toMatchObject({ code });
    expect(
      await db()
        .select()
        .from(tables.publisherSendgridAccount)
        .where(eq(tables.publisherSendgridAccount.publisherId, publisherId)),
    ).toEqual([]);
    expect((await history()).items).toEqual([]);
  });

  it("never changes an account's provider through either upsert and never edits another publisher's account", async () => {
    const telnyx = await create();
    const sendgrid = await configureSendgridAccount({
      publisherId,
      name: "SendGrid",
      provider: "SendGrid",
    });
    await expect(
      configureSendgridAccount({
        publisherId,
        id: telnyx.id,
        name: "x",
        provider: "SendGrid",
      }),
    ).rejects.toMatchObject({ code: "provider_is_immutable" });
    await expect(create({ id: sendgrid.id })).rejects.toMatchObject({
      code: "provider_is_immutable",
    });
    const other = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db().insert(tables.publisher).values({ workspaceId: other });
    await expect(
      configureEspAccount({
        publisherId: other,
        id: telnyx.id,
        name: "x",
        provider: "Telnyx",
      }),
    ).rejects.toMatchObject({ code: "esp_account_not_found" });
    await db().delete(workspace).where(eq(workspace.id, other));
  });

  it("refuses SendGrid-only operations for a Telnyx connection without marking it failed", async () => {
    const created = await create();
    await expect(
      inspectSendgridConnection({
        publisherId,
        connectionId: created.connectionId!,
      }),
    ).rejects.toMatchObject({ code: "provider_operation_unsupported" });
    await expect(
      reconcileSendgridDomain({
        publisherId,
        connectionId: created.connectionId!,
        domain: "news.example.com",
      }),
    ).rejects.toMatchObject({ code: "provider_operation_unsupported" });
    const [connection] = await db()
      .select()
      .from(tables.sendingConnection)
      .where(eq(tables.sendingConnection.id, created.connectionId!));
    expect(connection).toMatchObject({ status: "draft", provisioning: {} });
    expect(request).not.toHaveBeenCalled();
  });

  describe("inspection", () => {
    let connectionId: string;
    const reply = (status: number, data: unknown = {}) =>
      Promise.resolve({ status, data, headers: {} } as never);
    function remote(status: string, webhooksStatus = 200) {
      request.mockImplementation((config) => {
        const url = String(config.url);
        if (url.endsWith("/email_domains"))
          return reply(200, {
            data: [
              {
                id: "dom-1",
                domain: "news.example.com",
                status,
                usable_for_sending: status === "verified",
              },
            ],
            meta: { total_pages: 1 },
          });
        return reply(webhooksStatus, {
          data: [
            {
              url: `https://df.example.com/api/public/webhooks/telnyx/connections/${connectionId}`,
              events: [...TELNYX_REQUIRED_EVENTS],
            },
          ],
        });
      });
    }
    const snapshot = async (accountId: string) =>
      (
        await db()
          .select()
          .from(tables.sendingTruckHealth)
          .where(
            and(
              eq(tables.sendingTruckHealth.accountId, accountId),
              eq(tables.sendingTruckHealth.scopeKind, "account"),
            ),
          )
      )[0];

    it("records a ready connection, the domain list and a fresh readiness snapshot", async () => {
      const created = await create();
      connectionId = created.connectionId!;
      remote("verified");
      const report = await inspectSendgridAccount({
        publisherId,
        accountId: created.id,
      });
      expect(report).toMatchObject({
        ready: true,
        findings: [],
        domains: [{ domain: "news.example.com", valid: true }],
        webhook: { ready: true, signed: true },
      });
      const [connection] = await db()
        .select()
        .from(tables.sendingConnection)
        .where(eq(tables.sendingConnection.accountId, created.id));
      expect(connection).toMatchObject({ status: "ready" });
      expect(await snapshot(created.id)).toMatchObject({
        readiness: { ready: true, findings: [], source: "telnyx" },
      });
      const inventory = await getSendingInfrastructure(publisherId);
      expect(inventory.accounts[0]).toMatchObject({
        status: "ready",
        provisioning: {
          ready: true,
          domains: [{ domain: "news.example.com", valid: true }],
        },
      });
    });

    it("keeps a connection with a degraded domain out of ready and lists the findings", async () => {
      const created = await create();
      connectionId = created.connectionId!;
      remote("degraded");
      const report = await inspectSendgridAccount({
        publisherId,
        accountId: created.id,
      });
      expect(report.ready).toBe(false);
      expect(report.findings).toEqual(
        expect.arrayContaining([
          "domain_degraded",
          "sender_identity_not_verified",
        ]),
      );
      const [connection] = await db()
        .select()
        .from(tables.sendingConnection)
        .where(eq(tables.sendingConnection.accountId, created.id));
      expect(connection).toMatchObject({ status: "provisioning" });
      expect(await snapshot(created.id)).toMatchObject({
        readiness: { ready: false },
      });
    });

    it("records an error with a coded finding when Telnyx rejects the credentials", async () => {
      const created = await create();
      connectionId = created.connectionId!;
      request.mockImplementation(() => reply(401));
      const report = await inspectSendgridAccount({
        publisherId,
        accountId: created.id,
      });
      expect(report).toMatchObject({
        ready: false,
        findings: ["telnyx_credentials_rejected"],
      });
      const [connection] = await db()
        .select()
        .from(tables.sendingConnection)
        .where(eq(tables.sendingConnection.accountId, created.id));
      expect(connection).toMatchObject({ status: "error" });
      expect(JSON.stringify(connection!.provisioning)).not.toContain(
        secrets.apiKey,
      );
    });
  });
});
