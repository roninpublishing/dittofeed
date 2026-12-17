/** @group serial */
import { CommandResult } from "@clickhouse/client";
import { MailDataRequired } from "@sendgrid/mail";
import { createSign, generateKeyPairSync, randomUUID } from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { err, ok } from "neverthrow";

import * as batch from "./apps/batch";
import * as clickhouse from "./clickhouse";
import config from "./config";
import * as openTracking from "./messaging/openTracking";
import { db } from "./db";
import {
  workspace,
  journey,
  messageTemplate,
  subscriptionGroup,
  userProperty,
  userPropertyAssignment,
} from "./db/schema";
import * as tables from "./db/publisherSchema";
import * as sendgrid from "./destinations/sendgrid";
import * as infrastructure from "./newsletterInfrastructure";
import { sendEmail, testTemplate } from "./messaging";
import {
  newsletterContactHash,
  synchronizeNewsletterSubscriptionEvents,
} from "./newsletterSubscriptions";
import * as subscriptions from "./newsletterSubscriptions";
import { buildSubscriptionChangeEventInner } from "./subscriptionGroups";
import {
  deleteNewsletterDeliveryData,
  drainNewsletterSends,
  drainNewsletterWebhookReceipts,
  getNewsletterEmailContext,
  getNewsletterSendStatusByMessageId,
  getClickTrackingSettings,
  getHeldMailboxSettings,
  getNewsletterDeliveryHealth,
  listHeldMailboxes,
  listNewsletterSends,
  newsletterCapacityLimits,
  newsletterSuppressionReason,
  receiveNewsletterWebhook,
  releaseHeldMailbox,
  sendNewsletterEmail,
  suppressHeldMailbox,
  updateClickTrackingSettings,
  updateHeldMailboxSettings,
  upsertPublisherSuppression,
  verifyNewsletterWebhookSignature,
} from "./newsletterDelivery";
import { decrypt, encrypt } from "./secrets";
import * as audit from "./publisherAudit";
import { listPublisherAudit } from "./publisherAudit";
import {
  EspSelection,
  ChannelType,
  EmailContentsType,
  EmailProviderType,
  InternalEventType,
  SubscriptionChange,
} from "./types";
import { deleteUsers } from "./users";
import { createWorkspace } from "./workspaces";
import { endTruckDeferrals, seedReadiness } from "../test/fleetFixture";
import { installNewsletterSecretFixture } from "../test/newsletterSecretFixture";
import { readDefaultRoute, setDefaultRoute } from "../test/routingFixture";

const signingKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const callbackKey = signingKeys.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();

function signed(
  rawBody: Buffer,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  return {
    rawBody,
    timestamp,
    signature: createSign("sha256").update(timestamp)
      .update(new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength))
      .sign(signingKeys.privateKey, "base64"),
  };
}

describe("newsletter callback signature and suppression policies", () => {
  it("verifies exact raw bytes and bounded rotation keys, not expired keys or reserialized bodies", () => {
    const rawBody = Buffer.from('[ {"event":"processed"} ]');
    const signature = signed(rawBody);
    expect(
      verifyNewsletterWebhookSignature({
        ...signature,
        keys: [{ key: "bad" }, { key: callbackKey }],
      }),
    ).toBe(true);
    expect(
      verifyNewsletterWebhookSignature({
        ...signature,
        rawBody: Buffer.from('[{"event":"processed"}]'),
        keys: [{ key: callbackKey }],
      }),
    ).toBe(false);
    expect(
      verifyNewsletterWebhookSignature({
        ...signature,
        keys: [
          {
            key: callbackKey,
            validUntil: new Date(Date.now() - 1000).toISOString(),
          },
        ],
      }),
    ).toBe(false);
    expect(
      verifyNewsletterWebhookSignature({
        ...signature,
        keys: [{ key: callbackKey, validUntil: "invalid" }],
      }),
    ).toBe(false);
    expect(
      verifyNewsletterWebhookSignature({
        ...signature,
        now: Date.now() + 600_000,
        keys: [{ key: callbackKey }],
      }),
    ).toBe(false);
  });

  it("keeps ordinary unsubscribe local and never classifies transient/policy bounces as invalid mailboxes", () => {
    expect(newsletterSuppressionReason({ event: "spamreport" })).toBe(
      "complaint",
    );
    expect(newsletterSuppressionReason({ event: "unsubscribe" })).toBeNull();
    expect(
      newsletterSuppressionReason({ event: "group_unsubscribe" }),
    ).toBeNull();
    expect(
      newsletterSuppressionReason({ event: "bounce", status: "5.1.1" }),
    ).toBe("invalid_mailbox");
    expect(
      newsletterSuppressionReason({ event: "bounce", status: "5.7.1" }),
    ).toBeNull();
    expect(
      newsletterSuppressionReason({ event: "bounce", status: "4.2.2" }),
    ).toBeNull();
  });

  it("caps warmup by physical limits and refuses a future/not-started warmup", () => {
    const now = new Date("2026-11-20T12:00:00Z");
    const ip = {
      hourlyLimit: 20,
      dailyLimit: 100,
      warmupStartedAt: new Date("2026-11-19T12:00:00Z"),
      warmupSchedule: [
        { afterDays: 0, hourlyLimit: 2, dailyLimit: 5 },
        { afterDays: 2, hourlyLimit: 200, dailyLimit: 1000 },
      ],
    };
    expect(newsletterCapacityLimits(ip, now)).toEqual({ hourly: 2, daily: 5 });
    expect(
      newsletterCapacityLimits(ip, new Date("2026-11-22T12:00:00Z")),
    ).toEqual({ hourly: 20, daily: 100 });
    expect(
      newsletterCapacityLimits(ip, new Date("2026-11-18T12:00:00Z")),
    ).toEqual({ hourly: 0, daily: 0 });
  });
});

describe("durable newsletter sends and signed inbox", () => {
  let publisherId: string;
  let newsletterIds: string[];
  let connectionIds: string[];
  let accountIds: string[];
  let ipIds: string[];
  let poolIds: string[];
  let restoreSecret: () => void;
  let previousTracking: boolean;
  let poolId: string;
  let ipId: string;
  let provider: jest.SpyInstance;
  let projection: jest.SpyInstance;

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    previousTracking = config().enableOpenTracking;
    config().enableOpenTracking = true;
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    newsletterIds = await Promise.all(
      [0, 1].map(
        async () =>
          (await createWorkspace({ name: randomUUID() }).then(unwrap)).id,
      ),
    );
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    await db()
      .insert(tables.newsletter)
      .values(
        newsletterIds.map((id, i) => ({
          workspaceId: id,
          publisherId,
          slug: `publication-${i}`,
          status: "active" as const,
        })),
      );
    await db().insert(tables.newsletterTrackingDomain).values(
      newsletterIds.map((id, i) => ({
        newsletterId: id,
        domain: `${id}.example.com`,
        hostname: `dt.${id}.example.com`,
        status: "active" as const,
        cnameVerified: true,
        cloudflareStatus: "active",
        sslStatus: "active",
        verifiedAt: new Date(),
        customHostnameId: `fixture-${i}`,
      })),
    );
    accountIds = newsletterIds.map(() => randomUUID());
    await db()
      .insert(tables.publisherSendgridAccount)
      .values(accountIds.map((id, i) => ({
        id,
        publisherId,
        name: `ESP account ${i}`,
        allowRealSends: true,
        allTrafficControlled: true,
      })));
    connectionIds = newsletterIds.map(() => randomUUID());
    await db()
      .insert(tables.sendingConnection)
      .values(
        newsletterIds.map((id, i) => ({
          id: connectionIds[i],
          publisherId,
          accountId: accountIds[i]!,
          newsletterId: null,
          username: `subuser-${i}`,
          administrativeEmail: `admin-${i}@example.com`,
          encryptedApiKey: encrypt(`restricted-key-${i}`),
          senderDomains: ["example.com"],
          webhookKeys: [{ key: callbackKey }],
          status: "ready" as const,
        })),
      );
    await seedReadiness(accountIds);
    ipIds = accountIds.map(() => randomUUID());
    poolIds = accountIds.map(() => randomUUID());
    ipId = ipIds[0]!;
    poolId = poolIds[0]!;
    for (let i = 0; i < accountIds.length; i++) {
      await db()
        .insert(tables.sendingIp)
        .values({
          id: ipIds[i]!,
          canonicalIpId: ipId,
          accountId: accountIds[i]!,
          publisherId,
          address: "192.0.2.10",
          status: "active",
          providerVerifiedAt: new Date(),
          verifiedAccountRevision: 1,
          hourlyLimit: 3,
          dailyLimit: 3,
        });
      await db()
        .insert(tables.sendingPool)
        .values({
          id: poolIds[i]!,
          accountId: accountIds[i]!,
          publisherId,
          name: "shared-single-ip",
          providerPoolName: "physical-ip-one",
        });
      await db().insert(tables.sendingPoolIp).values({
        poolId: poolIds[i]!,
        ipId: ipIds[i]!,
      });
      await db().insert(tables.sendingPoolBinding).values({
        connectionId: connectionIds[i]!,
        poolId: poolIds[i]!,
        providerPoolName: "physical-ip-one",
      });
      await setDefaultRoute(newsletterIds[i]!, {
        accountId: accountIds[i]!,
        mode: "ip",
        ipId: ipIds[i]!,
      });
    }
    // Keep provider inspection outside this durable-delivery fixture. The
    // infrastructure suite exercises that boundary with read-only HTTP fixtures.
    jest.spyOn(infrastructure, "resolveNewsletterSelection").mockImplementation(
      async ({ publisherId: ownerId, newsletterId, selection: explicit }) => {
        const defaults = await readDefaultRoute(newsletterId);
        const selection = explicit === undefined ? defaults : explicit;
        if (!selection) throw new Error("esp_selection_required");
        const [account] = await db().select().from(tables.publisherSendgridAccount)
          .where(and(
            eq(tables.publisherSendgridAccount.id, selection.accountId),
            eq(tables.publisherSendgridAccount.publisherId, ownerId),
          ));
        const [connection] = await db().select().from(tables.sendingConnection)
          .where(eq(tables.sendingConnection.accountId, selection.accountId));
        if (!account || !connection) throw new Error("Account unavailable");
        const inventory = await db().select().from(tables.sendingIp)
          .where(eq(tables.sendingIp.accountId, account.id));
        const pools = await db().select().from(tables.sendingPool)
          .where(eq(tables.sendingPool.accountId, account.id));
        const pool = selection.mode === "automatic" ? undefined : pools.find(
          (value) => selection.mode === "pool" ? value.id === selection.poolId : true,
        );
        const members = pool ? await db().select().from(tables.sendingPoolIp)
          .where(eq(tables.sendingPoolIp.poolId, pool.id)) : [];
        const ips = selection.mode === "automatic" ? inventory : inventory.filter(
          (ip) => members.some((member) => member.ipId === ip.id) &&
            (selection.mode !== "ip" || selection.ipId === ip.id),
        );
        if (!ips.length) throw new Error("Inventory unavailable");
        return { selection, account, connection, ips, pool,
          providerPoolName: pool?.providerPoolName };
      },
    );
    jest
      .spyOn(infrastructure, "verifyPinnedNewsletterSelection")
      .mockResolvedValue(undefined);
    provider = jest
      .spyOn(sendgrid, "sendMail")
      .mockImplementation(async () =>
        ok({
          statusCode: 202,
          body: {},
          headers: { "x-message-id": randomUUID() },
        }),
      );
    projection = jest.spyOn(batch, "submitBatch").mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    restoreSecret();
    config().enableOpenTracking = previousTracking;
    await db()
      .delete(tables.newsletterWebhookReceipt)
      .where(
        inArray(tables.newsletterWebhookReceipt.connectionId, connectionIds),
      );
    await db()
      .delete(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId));
    await db()
      .delete(tables.routingPolicy)
      .where(eq(tables.routingPolicy.publisherId, publisherId));
    await db().delete(tables.sendingPool)
      .where(inArray(tables.sendingPool.accountId, accountIds));
    await db().delete(tables.sendingConnection)
      .where(inArray(tables.sendingConnection.accountId, accountIds));
    // Remove aliases before their shared root, preserving the global FK.
    await db().delete(tables.sendingIp)
      .where(and(
        inArray(tables.sendingIp.accountId, accountIds),
        sql`${tables.sendingIp.id} <> ${tables.sendingIp.canonicalIpId}`,
      ));
    await db().delete(tables.sendingIp)
      .where(inArray(tables.sendingIp.accountId, accountIds));
    await db().delete(tables.publisherSendgridAccount)
      .where(inArray(tables.publisherSendgridAccount.id, accountIds));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, [...newsletterIds, publisherId]));
  });

  async function enqueue(
    index = 0,
    logicalMessageId: string = randomUUID(),
    espSelection?: EspSelection | null,
    alwaysSend?: boolean,
  ) {
    const workspaceId = newsletterIds[index]!;
    const userId = `contact-${index}`;
    const recipients = ["subscriber@example.com"];
    const html =
      'https://example.com/?subscriber_email=subscriber%40example.com';
    const result = await sendNewsletterEmail({
      workspaceId,
      publisherId,
      userId,
      logicalMessageId,
      recipients,
      from: "editor@example.com",
      tags: {
        messageId: logicalMessageId,
        userId,
        ...(alwaysSend ? { alwaysSend: "true" } : {}),
      },
      alwaysSend,
      espSelection,
      mailData: {
        from: "editor@example.com",
        ipPoolName: "untrusted-caller-pool",
        to: recipients[0]!,
        html,
        subject: "Original subject",
        customArgs: { templateId: "original-template" },
      },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from: "editor@example.com",
          to: recipients[0]!,
          body: html,
          subject: "Original subject",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    expect(result.isOk()).toBe(true);
    const status = await getNewsletterSendStatusByMessageId({
      workspaceId,
      messageId: logicalMessageId,
    });
    if (!status) throw new Error("Missing durable send");
    return { ...status, workspaceId, userId, logicalMessageId };
  }

  it.each(["disabled", "unverified", "missing-key"] as const)(
    "refuses a new canonical send when open tracking is %s without leaving an orphan row",
    async (readiness) => {
      if (readiness === "disabled") config().enableOpenTracking = false;
      else if (readiness === "missing-key") config().secretKey = undefined;
      else await db().update(tables.newsletterTrackingDomain).set({ status: "pending" })
        .where(eq(tables.newsletterTrackingDomain.newsletterId, newsletterIds[0]!));
      const result = await sendNewsletterEmail({
        workspaceId: newsletterIds[0]!, publisherId, userId: "contact",
        logicalMessageId: randomUUID(), recipients: ["subscriber@example.com"],
        from: "editor@example.com",
        mailData: {
          from: "editor@example.com", to: "subscriber@example.com",
          html: "<p>New send</p>", subject: "No untracked send",
        },
        success: {
          type: InternalEventType.MessageSent,
          variant: {
            type: ChannelType.Email, from: "editor@example.com",
            to: "subscriber@example.com", body: "<p>New send</p>",
            subject: "No untracked send", provider: { type: EmailProviderType.SendGrid },
          },
        },
      });
      expect(result.isErr()).toBe(true);
      expect(provider).not.toHaveBeenCalled();
      expect(await db().select().from(tables.newsletterSend)
        .where(eq(tables.newsletterSend.publisherId, publisherId))).toHaveLength(0);
    },
  );

  it("persists one canonical pixel identity and reuses its encrypted transport without readiness resolution", async () => {
    const issuance = jest.spyOn(openTracking, "prepareEmailOpenTracking");
    const messageId = randomUUID();
    const [first, concurrent] = await Promise.all([
      enqueue(0, messageId),
      enqueue(0, messageId),
    ]);
    expect(first.sendId).toBe(concurrent.sendId);
    expect(issuance).toHaveBeenCalledTimes(1);
    const [saved] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, first.sendId));
    if (!saved?.encryptedOpenTrackingToken || !saved.encryptedPayload)
      throw new Error("Missing canonical tracked transport");
    const token = JSON.parse(decrypt(saved.encryptedOpenTrackingToken)!) as { id: string; token: string };
    expect(token.id).toBe(saved.id);
    const envelope = JSON.parse(decrypt(saved.encryptedPayload)!) as {
      mailData: { html: string }; success: { variant: { body: string } };
    };
    expect(envelope.mailData.html).toContain(`${saved.openTrackingOrigin}/api/public/email/open/${token.token}.gif`);
    expect(envelope.mailData.html.match(/data-df-open-tracking=/g)).toHaveLength(1);
    expect(envelope.success.variant.body).not.toContain("data-df-open-tracking");
    config().enableOpenTracking = false;
    await db().update(tables.newsletterTrackingDomain).set({ status: "pending" })
      .where(eq(tables.newsletterTrackingDomain.newsletterId, first.workspaceId));
    await setDefaultRoute(first.workspaceId, null);
    expect((await enqueue(0, messageId)).sendId).toBe(first.sendId);
    expect(issuance).toHaveBeenCalledTimes(1);
    const [retry] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, first.sendId));
    expect(retry?.encryptedPayload).toEqual(saved.encryptedPayload);
    expect(retry?.encryptedOpenTrackingToken).toEqual(saved.encryptedOpenTrackingToken);
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
  });

  it.each<Partial<MailDataRequired>>([
    { to: "invalid" },
    { to: "one@example.com,two@example.com" },
    { to: ["subscriber@example.com", "other@example.com"] },
    { to: "wrong@example.com" },
    { cc: "copy@example.com" },
    { bcc: "copy@example.com" },
    { personalizations: [{ to: [{ email: "other@example.com" }] }] },
    { isMultiple: true },
    { mailSettings: { bcc: { enable: true, email: "copy@example.com" } } },
    { headers: { Bcc: "copy@example.com" } },
    { templateId: "untracked-provider-template" },
  ])("rejects unsupported recipient payloads before issuance or queueing: %p", async (overrides) => {
    const issuance = jest.spyOn(openTracking, "prepareEmailOpenTracking");
    const result = await sendNewsletterEmail({
      workspaceId: newsletterIds[0]!, publisherId, userId: "contact",
      logicalMessageId: randomUUID(), recipients: ["subscriber@example.com"],
      from: "editor@example.com",
      mailData: {
        from: "editor@example.com", to: "subscriber@example.com",
        html: "<p>Untracked</p>", subject: "Invalid recipient", ...overrides,
      },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email, from: "editor@example.com",
          to: "subscriber@example.com", body: "<p>Untracked</p>",
          subject: "Invalid recipient", provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    expect(result.isErr()).toBe(true);
    expect(issuance).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
    expect(await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId))).toHaveLength(0);
  });

  it.each(["openTrackingTokenHash", "encryptedOpenTrackingToken", "openTrackingOrigin"] as const)(
    "blocks provider submission when canonical %s is missing",
    async (column) => {
      const queued = await enqueue();
      await db().update(tables.newsletterSend).set({ [column]: null })
        .where(eq(tables.newsletterSend.id, queued.sendId));
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      const [row] = await db().select().from(tables.newsletterSend)
        .where(eq(tables.newsletterSend.id, queued.sendId));
      expect(row).toMatchObject({ state: "queued", error: "Open tracking unavailable", attempts: 0 });
    },
  );

  async function callback(connectionIndex: number, events: unknown[]) {
    await receiveNewsletterWebhook({
      connectionId: connectionIds[connectionIndex]!,
      ...signed(Buffer.from(JSON.stringify(events))),
    });
  }

  it("deletes legacy non-newsletter contacts without writing newsletter erasure barriers", async () => {
    const [property] = await db()
      .select()
      .from(userProperty)
      .where(eq(userProperty.workspaceId, publisherId))
      .limit(1);
    if (!property) throw new Error("Expected default workspace property");
    const deletedUserId = randomUUID();
    const retainedUserId = randomUUID();
    await db().insert(userPropertyAssignment).values(
      [deletedUserId, retainedUserId].map((userId) => ({
        workspaceId: publisherId,
        userPropertyId: property.id,
        userId,
        value: JSON.stringify("legacy contact"),
      })),
    );

    // This assertion concerns native PostgreSQL erasure, not analytics deletion.
    jest.spyOn(clickhouse, "command").mockImplementation(async (): Promise<Promise<CommandResult>> => ({
      query_id: "fixture-deletion", response_headers: {},
    }));
    await deleteUsers({
      workspaceId: publisherId,
      userIds: [deletedUserId],
    });

    const assignments = await db()
      .select()
      .from(userPropertyAssignment)
      .where(eq(userPropertyAssignment.workspaceId, publisherId));
    expect(assignments.map((assignment) => assignment.userId)).toEqual([
      retainedUserId,
    ]);
    expect(
      await db()
        .select()
        .from(tables.newsletterErasure)
        .where(eq(tables.newsletterErasure.workspaceId, publisherId)),
    ).toHaveLength(0);
  });

  it("queues selected SendGrid tests and personalized sends after rendering without fallback", async () => {
    const workspaceId = newsletterIds[0]!;
    const templateId = randomUUID();
    await db()
      .insert(messageTemplate)
      .values({
        id: templateId,
        workspaceId,
        name: randomUUID(),
        definition: {
          type: ChannelType.Email,
          emailContentsType: EmailContentsType.Code,
          identifierKey: "destination",
          from: "{{user.sender}}",
          subject: "For {{user.edition}}",
          body: '<a href="https://example.com/?subscriber_email={{subscriber_email}}&edition={{user.edition | url_encode}}">Read</a>',
        },
      });
    const messageId = randomUUID();
    const result = await testTemplate({
      workspaceId,
      templateId,
      channel: ChannelType.Email,
      provider: EmailProviderType.SendGrid,
      tags: { messageId },
      userProperties: {
        id: "actual-test-contact",
        email: "wrong@example.com",
        destination: "real+reader@example.com",
        sender: "editor@example.com",
        edition: "one two",
      },
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toMatchObject({
      type: InternalEventType.MessageQueued,
    });
    expect(provider).not.toHaveBeenCalled();
    const [send] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.logicalMessageId, messageId));
    const envelope = JSON.parse(decrypt(send!.encryptedPayload!)!) as {
      mailData: Record<string, unknown>;
    };
    expect(envelope.mailData).toMatchObject({
      to: "real+reader@example.com",
      from: { email: "editor@example.com" },
      subject: "For one two",
    });
    const href = String(envelope.mailData.html).match(/href="([^"]+)"/)?.[1];
    if (!href) throw new Error("Queued email must retain its rendered destination");
    const destination = new URL(href);
    expect(destination.searchParams.get("subscriber_email")).toBe("real+reader@example.com");
    expect(destination.searchParams.get("edition")).toBe("one two");
    expect(send?.recipientCount).toBe(1);
    await setDefaultRoute(workspaceId, null);
    const noFallback = await sendEmail({
      workspaceId,
      templateId,
      userId: "actual-test-contact",
      useDraft: false,
      userPropertyAssignments: {
        destination: "real+reader@example.com",
        sender: "editor@example.com",
        edition: "one two",
      },
      messageTags: { messageId: randomUUID() },
      providerOverride: EmailProviderType.SendGrid,
    });
    expect(noFallback.isErr()).toBe(true);
    expect(provider).not.toHaveBeenCalled();
  });

  it("blocks publisher sending and resolves registered newsletters", async () => {
    await expect(getNewsletterEmailContext(publisherId)).rejects.toThrow(
      "Publisher workspaces cannot send email",
    );
    expect(await getNewsletterEmailContext(newsletterIds[0]!)).toEqual({
      publisherId,
    });
    expect(provider).not.toHaveBeenCalled();
  });

  it("serializes shared physical-IP budgets across concurrent single-recipient sends", async () => {
    await db().update(tables.sendingIp).set({ hourlyLimit: 1, dailyLimit: 1 })
      .where(inArray(tables.sendingIp.id, ipIds));
    const first = await enqueue(0);
    const second = await enqueue(1);
    expect(provider).not.toHaveBeenCalled();
    expect(projection).not.toHaveBeenCalled();
    await Promise.all([drainNewsletterSends(), drainNewsletterSends()]);
    const rows = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId));
    expect(rows.filter((row) => row.state === "accepted")).toHaveLength(1);
    expect(rows.filter((row) => row.state === "queued")).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(1);
    const budgets = await db()
      .select()
      .from(tables.sendingIpBudget)
      .where(eq(tables.sendingIpBudget.ipId, ipId));
    expect(budgets.map((row) => row.reserved)).toEqual([1, 1]);
    expect(new Set(rows.map((row) => row.id))).toEqual(
      new Set([first.sendId, second.sendId]),
    );
  });

  it("pins an explicit account/credentials/rendered attribution/pool and ignores later default changes", async () => {
    const queued = await enqueue(0, randomUUID(), { accountId: accountIds[0]!, mode: "ip", ipId });
    await setDefaultRoute(queued.workspaceId, {
      accountId: accountIds[1]!,
      mode: "ip",
      ipId: ipIds[1]!,
    });
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "restricted-key-0",
        mailData: expect.objectContaining({
          ipPoolName: "physical-ip-one",
          html: expect.stringContaining("subscriber%40example.com"),
        }),
      }),
    );
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(row).toMatchObject({
      accountId: accountIds[0],
      accountRevision: 1,
      senderDomain: "example.com",
      candidateIpIds: [ipId],
      selection: { accountId: accountIds[0], mode: "ip", ipId },
      connectionRevision: 1,
      state: "accepted",
    });
    expect(row?.acceptedEventAt).not.toBeNull();
    const raw = JSON.stringify(row);
    expect(raw).not.toContain("subscriber@example.com");
    expect(raw).not.toContain("Original subject");
    expect(raw).not.toContain("restricted-key");
    expect(projection).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: queued.workspaceId,
        data: expect.objectContaining({
          batch: [
            expect.objectContaining({
              event: InternalEventType.MessageSent,
              properties: expect.objectContaining({
                messageId: queued.logicalMessageId,
                templateId: "original-template",
                sendingIpId: ipId,
                sendingPoolId: poolId,
                senderDomain: "example.com",
                connectionId: connectionIds[0],
                variant: expect.objectContaining({
                  type: ChannelType.Email,
                  body: expect.stringContaining("subscriber%40example.com"),
                }),
              }),
            }),
          ],
        }),
      }),
      expect.anything(),
    );
    await drainNewsletterSends();
    expect(projection).toHaveBeenCalledTimes(1);
    await expect(db().update(tables.newsletterSend)
      .set({ senderDomain: "other.example.com" })
      .where(eq(tables.newsletterSend.id, queued.sendId)))
      .rejects.toThrow("Send sender domain is immutable");
  });

  it("uses an explicit account override and deduplicates without retargeting the confirmed attempt", async () => {
    const messageId = randomUUID();
    const selection: EspSelection = {
      accountId: accountIds[1]!, mode: "ip", ipId: ipIds[1]!,
    };
    const first = await enqueue(0, messageId, selection);
    const retry = await enqueue(0, messageId, {
      accountId: accountIds[0]!, mode: "ip", ipId,
    });
    expect(retry.sendId).toBe(first.sendId);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: "restricted-key-1",
    }));
    const [row] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, first.sendId));
    expect(row).toMatchObject({
      workspaceId: newsletterIds[0],
      accountId: accountIds[1],
      connectionId: connectionIds[1],
      selection,
      candidateIpIds: [ipIds[1]],
      actualIp: null,
    });
  });

  it("does not re-read a later default for a confirmed missing selection", async () => {
    const result = await sendNewsletterEmail({
      workspaceId: newsletterIds[0]!,
      publisherId,
      userId: "no-selection",
      logicalMessageId: randomUUID(),
      espSelection: null,
      recipients: ["subscriber@example.com"],
      from: "editor@example.com",
      mailData: {
        from: "editor@example.com", to: "subscriber@example.com",
        subject: "No selection", html: "Must not queue",
      },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email, from: "editor@example.com",
          to: "subscriber@example.com", subject: "No selection",
          body: "Must not queue", provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    expect(result.isErr()).toBe(true);
    expect(infrastructure.resolveNewsletterSelection).not.toHaveBeenCalled();
    expect(await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId))).toHaveLength(0);
  });

  it.each(["pool", "automatic"] as const)(
    "reserves each recipient against every possible %s IP, not summed capacity",
    async (mode) => {
      await db().update(tables.sendingIp).set({ hourlyLimit: 1, dailyLimit: 1 })
        .where(inArray(tables.sendingIp.id, ipIds));
      const secondIp = randomUUID();
      await db().insert(tables.sendingIp).values({
        id: secondIp, canonicalIpId: secondIp, accountId: accountIds[0]!,
        publisherId, address: "192.0.2.11", status: "active",
        providerVerifiedAt: new Date(), verifiedAccountRevision: 1,
        hourlyLimit: 3, dailyLimit: 3,
      });
      await db().insert(tables.sendingPoolIp).values({ poolId, ipId: secondIp });
      const selection: EspSelection = mode === "pool"
        ? { accountId: accountIds[0]!, mode, poolId }
        : { accountId: accountIds[0]!, mode };
      const first = await enqueue(0, randomUUID(), selection);
      const second = await enqueue(0, randomUUID(), selection);
      await Promise.all([drainNewsletterSends(), drainNewsletterSends()]);
      expect(provider).toHaveBeenCalledTimes(1);
      const rows = await db().select().from(tables.newsletterSend)
        .where(inArray(tables.newsletterSend.id, [first.sendId, second.sendId]));
      expect(rows.map((row) => row.state).sort()).toEqual(["accepted", "queued"]);
      for (const row of rows) {
        expect(row.candidateIpIds).toEqual(row.state === "accepted" ? [ipId, secondIp].sort() : null);
        expect(row.ipId).toBeNull();
        expect(row.actualIp).toBeNull();
      }
      const budgets = await db().select().from(tables.sendingIpBudget)
        .where(inArray(tables.sendingIpBudget.ipId, [ipId, secondIp]));
      expect(budgets).toHaveLength(4);
      expect(budgets.every((budget) => budget.reserved === 1)).toBe(true);
      const mail = provider.mock.calls[0]![0].mailData as Record<string, unknown>;
      if (mode === "automatic") expect(mail).not.toHaveProperty("ipPoolName");
      else expect(mail.ipPoolName).toBe("physical-ip-one");
    },
  );

  it("defers the entire candidate set without partial reservations when one IP lacks capacity", async () => {
    const constrained = randomUUID();
    await db().insert(tables.sendingIp).values({
      id: constrained, canonicalIpId: constrained, accountId: accountIds[0]!,
      publisherId, address: "192.0.2.12", status: "active",
      providerVerifiedAt: new Date(), verifiedAccountRevision: 1,
      hourlyLimit: 0, dailyLimit: 0,
    });
    await db().insert(tables.sendingPoolIp).values({ poolId, ipId: constrained });
    await enqueue(0, randomUUID(), {
      accountId: accountIds[0]!, mode: "pool", poolId,
    });
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await db().select().from(tables.sendingIpBudget)
      .where(inArray(tables.sendingIpBudget.ipId, [ipId, constrained]))).toHaveLength(0);
  });

  it("uses the strictest physical alias limits and pause across different accounts", async () => {
    await db().update(tables.sendingIp).set({ hourlyLimit: 0 })
      .where(eq(tables.sendingIp.id, ipIds[1]!));
    const queued = await enqueue(0);
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    await db().update(tables.sendingIp).set({ hourlyLimit: 3, status: "paused" })
      .where(eq(tables.sendingIp.id, ipIds[1]!));
    await db().update(tables.newsletterSend).set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, queued.sendId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await db().select().from(tables.sendingIpBudget)
      .where(eq(tables.sendingIpBudget.ipId, ipId))).toHaveLength(0);
  });

  it("ignores an unverified paused zero-limit alias until provider ownership is verified", async () => {
    await db().update(tables.sendingIp).set({
      status: "paused", hourlyLimit: 0, dailyLimit: 0,
      providerVerifiedAt: null, verifiedAccountRevision: null,
    }).where(eq(tables.sendingIp.id, ipIds[1]!));
    await enqueue(0);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    await db().update(tables.sendingIp).set({
      providerVerifiedAt: new Date(), verifiedAccountRevision: 1,
    }).where(eq(tables.sendingIp.id, ipIds[1]!));
    const blocked = await enqueue(0);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await getNewsletterSendStatusByMessageId({
      workspaceId: blocked.workspaceId, messageId: blocked.logicalMessageId,
    })).toMatchObject({ state: "queued", error: "Capacity deferred" });
  });

  it("does not admit an unverified candidate or stale account ownership verification", async () => {
    const queued = await enqueue(0);
    await db().update(tables.sendingIp).set({
      providerVerifiedAt: null, verifiedAccountRevision: null,
    }).where(eq(tables.sendingIp.id, ipId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    await db().update(tables.sendingIp).set({
      providerVerifiedAt: new Date(), verifiedAccountRevision: 0,
    }).where(eq(tables.sendingIp.id, ipId));
    await db().update(tables.newsletterSend).set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, queued.sendId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await db().select().from(tables.sendingIpBudget)
      .where(eq(tables.sendingIpBudget.ipId, ipId))).toHaveLength(0);
  });

  it("uses the selected account's release gate, not another account in the publisher", async () => {
    await db().update(tables.publisherSendgridAccount).set({ allowRealSends: false })
      .where(eq(tables.publisherSendgridAccount.id, accountIds[1]!));
    const queued = await enqueue(0, randomUUID(), {
      accountId: accountIds[1]!, mode: "ip", ipId: ipIds[1]!,
    });
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await getNewsletterSendStatusByMessageId({
      workspaceId: queued.workspaceId, messageId: queued.logicalMessageId,
    })).toMatchObject({ state: "queued", error: "Release gate closed or paused" });
  });

  it("rejects inventory drift at submission without fallback or changing the pinned attempt", async () => {
    const queued = await enqueue();
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("Provider pool membership changed"));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(infrastructure.verifyPinnedNewsletterSelection).toHaveBeenCalledTimes(2);
    const [row] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(row).toMatchObject({
      state: "queued", accountId: null, candidateIpIds: null,
      error: "Pinned ESP selection not verified",
    });
    expect(infrastructure.resolveNewsletterSelection).not.toHaveBeenCalled();
  });

  it("never broadens or resubmits a reserved singleton retry after pool membership changes", async () => {
    provider.mockResolvedValueOnce(err({ code: 429 }));
    const queued = await enqueue(0, randomUUID(), {
      accountId: accountIds[0]!, mode: "pool", poolId,
    });
    await drainNewsletterSends();
    const [before] = await db().select().from(tables.newsletterSend).where(eq(tables.newsletterSend.id, queued.sendId));
    expect(before).toMatchObject({ state: "queued", attempts: 1, candidateIpIds: null });
    expect(before!.reservedAt).not.toBeNull();
    const budgets = await db().select().from(tables.sendingIpBudget).where(eq(tables.sendingIpBudget.ipId, ipId));
    const addedIp = randomUUID();
    await db().insert(tables.sendingIp).values({
      id: addedIp, canonicalIpId: addedIp, accountId: accountIds[0]!, publisherId,
      address: "192.0.2.15", status: "active", providerVerifiedAt: new Date(), verifiedAccountRevision: 1,
      hourlyLimit: 100, dailyLimit: 1000,
    });
    await db().insert(tables.sendingPoolIp).values({ poolId, ipId: addedIp });
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection).mockRejectedValue(new Error("pinned_selection_changed"));
    provider.mockClear();
    await db().update(tables.newsletterSendAttempt).set({ deferUntil: new Date(0) })
      .where(eq(tables.newsletterSendAttempt.sendId, queued.sendId));
    await endTruckDeferrals(accountIds);
    await db().update(tables.newsletterSend).set({ nextAttemptAt: new Date(0) }).where(eq(tables.newsletterSend.id, queued.sendId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    const [after] = await db().select().from(tables.newsletterSend).where(eq(tables.newsletterSend.id, queued.sendId));
    expect(after).toMatchObject({
      state: "queued", attempts: 1, candidateIpIds: null, reservedAt: before!.reservedAt,
      error: "Pinned ESP selection not verified",
    });
    expect(await db().select().from(tables.sendingIpBudget).where(eq(tables.sendingIpBudget.ipId, ipId))).toEqual(budgets);
    expect(await db().select().from(tables.sendingIpBudget).where(eq(tables.sendingIpBudget.ipId, addedIp))).toEqual([]);
  });

  it("records only provider-observed actual IP without changing the selected candidates", async () => {
    const queued = await enqueue(0, randomUUID(), {
      accountId: accountIds[1]!, mode: "automatic",
    });
    await drainNewsletterSends();
    projection.mockClear();
    await callback(1, [{
      event: "open", email: "subscriber@example.com",
      newsletterSendId: queued.sendId, sg_event_id: "reader-ip",
      timestamp: Math.floor(Date.now() / 1000), ip: "198.51.100.55",
    }]);
    await drainNewsletterWebhookReceipts();
    const [opened] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(opened?.actualIp).toBeNull();
    await callback(1, [{
      event: "delivered", email: "subscriber@example.com",
      newsletterSendId: queued.sendId, sg_event_id: "observed-ip",
      timestamp: Math.floor(Date.now() / 1000), ip: "192.0.2.10",
      workspaceId: newsletterIds[1], userId: "forged",
      senderDomain: "forged.example.test",
    }]);
    await drainNewsletterWebhookReceipts();
    const [row] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(row).toMatchObject({
      workspaceId: newsletterIds[0], accountId: accountIds[1],
      candidateIpIds: [ipIds[1]], actualIp: "192.0.2.10", ipId: null,
    });
    expect(projection).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: newsletterIds[0],
      data: expect.objectContaining({
        batch: [expect.objectContaining({
          event: InternalEventType.EmailDelivered,
          properties: expect.objectContaining({
            senderDomain: "example.com",
            sendingAccountId: accountIds[1],
          }),
        })],
      }),
    }), expect.anything());
  });

  it("projects only the ledger's immutable pool identity on acceptance and callbacks", async () => {
    const queued = await enqueue(0, randomUUID(), {
      accountId: accountIds[0]!, mode: "pool", poolId,
    });
    await drainNewsletterSends();
    expect(projection).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        batch: [expect.objectContaining({
          event: InternalEventType.MessageSent,
          properties: expect.objectContaining({
            newsletterSendId: queued.sendId,
            sendingPoolId: poolId,
            sendingIpId: null,
            actualIp: null,
          }),
        })],
      }),
    }), expect.anything());
    projection.mockClear();
    await callback(0, [{
      event: "delivered", email: "subscriber@example.com",
      newsletterSendId: queued.sendId, sg_event_id: "pinned-pool",
      timestamp: Math.floor(Date.now() / 1000),
      sendingPoolId: poolIds[1], poolId: poolIds[1],
      sendingIpId: ipIds[1], actualIp: "192.0.2.99",
    }]);
    await drainNewsletterWebhookReceipts();
    expect(projection).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        batch: [expect.objectContaining({
          event: InternalEventType.EmailDelivered,
          properties: expect.objectContaining({
            newsletterSendId: queued.sendId,
            sendingPoolId: poolId,
            sendingIpId: null,
            actualIp: null,
          }),
        })],
      }),
    }), expect.anything());
  });

  it("reuses every same-window reservation on explicit non-accepting retries", async () => {
    const secondIp = randomUUID();
    await db().insert(tables.sendingIp).values({
      id: secondIp, canonicalIpId: secondIp, accountId: accountIds[0]!,
      publisherId, address: "192.0.2.13", status: "active",
      providerVerifiedAt: new Date(), verifiedAccountRevision: 1,
      hourlyLimit: 3, dailyLimit: 3,
    });
    provider.mockResolvedValueOnce(err({ code: 429 }));
    const queued = await enqueue(0, randomUUID(), {
      accountId: accountIds[0]!, mode: "automatic",
    });
    await drainNewsletterSends();
    await db().update(tables.newsletterSendAttempt).set({ deferUntil: new Date(0) })
      .where(eq(tables.newsletterSendAttempt.sendId, queued.sendId));
    await endTruckDeferrals(accountIds);
    await db().update(tables.newsletterSend).set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, queued.sendId));
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(2);
    const budgets = await db().select().from(tables.sendingIpBudget)
      .where(inArray(tables.sendingIpBudget.ipId, [ipId, secondIp]));
    expect(budgets).toHaveLength(4);
    expect(budgets.every((budget) => budget.reserved === 1)).toBe(true);
    const [row] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(row).toMatchObject({ state: "accepted", attempts: 2 });
  });

  it("cannot multiply a physical budget by registering the same IP in another publisher", async () => {
    const otherPublisher = (await createWorkspace({ name: randomUUID() }).then(unwrap)).id;
    const otherAccount = randomUUID();
    const aliasId = randomUUID();
    try {
      await db().insert(tables.publisher).values({ workspaceId: otherPublisher });
      await db().insert(tables.publisherSendgridAccount).values({
        id: otherAccount, publisherId: otherPublisher, name: "Other publisher ESP",
      });
      await db().insert(tables.sendingIp).values({
        id: aliasId, canonicalIpId: ipId, accountId: otherAccount,
        publisherId: otherPublisher, address: "192.0.2.10", status: "active",
        providerVerifiedAt: new Date(), verifiedAccountRevision: 1,
        hourlyLimit: 0, dailyLimit: 0,
      });
      await enqueue();
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await db().select().from(tables.sendingIpBudget)
        .where(eq(tables.sendingIpBudget.ipId, ipId))).toHaveLength(0);
      const [alias] = await db().select().from(tables.sendingIp)
        .where(eq(tables.sendingIp.id, aliasId));
      expect(alias?.canonicalIpId).toBe(ipId);
    } finally {
      await db().delete(tables.sendingIp).where(eq(tables.sendingIp.id, aliasId));
      await db().delete(tables.publisherSendgridAccount)
        .where(eq(tables.publisherSendgridAccount.id, otherAccount));
      await db().delete(workspace).where(eq(workspace.id, otherPublisher));
    }
  });

  it("reports account-scoped history and rejects a foreign account health query", async () => {
    await enqueue(0);
    await enqueue(1);
    expect((await getNewsletterDeliveryHealth(publisherId, accountIds[0])).states).toEqual([]);
    await drainNewsletterSends();
    const health = await getNewsletterDeliveryHealth(publisherId, accountIds[0]);
    expect(health.states).toEqual([{ state: "accepted", count: 1 }]);
    const rows = await listNewsletterSends({ publisherId, accountId: accountIds[1] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId: accountIds[1], candidateIpIds: [ipIds[1]], actualIp: null,
    });
    await expect(getNewsletterDeliveryHealth(publisherId, randomUUID()))
      .rejects.toThrow("ESP account not found");
  });

  it("picks up a rotated credential at claim time and keeps no credential snapshot when verification defers it", async () => {
    const queued = await enqueue();
    await db().update(tables.sendingConnection)
      .set({ encryptedApiKey: encrypt("rotated-key"), revision: 2 })
      .where(eq(tables.sendingConnection.id, connectionIds[0]!));
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockRejectedValue(new Error("pinned_credential_revision_changed"));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(infrastructure.verifyPinnedNewsletterSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: accountIds[0], accountRevision: 1,
        connectionId: connectionIds[0], connectionRevision: 2,
      }),
    );
    const [row] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(row?.state).toBe("queued");
    expect(row?.encryptedCredential).toBeNull();
  });

  it("erases one newsletter without discarding sibling receipts on the same account connection", async () => {
    const first = await enqueue(0);
    const sibling = await enqueue(1, randomUUID(), {
      accountId: accountIds[0]!, mode: "ip", ipId,
    });
    await drainNewsletterSends();
    projection.mockClear();
    const events = [first, sibling].map((send, i) => ({
      event: "open", email: "subscriber@example.com",
      timestamp: Math.floor(Date.now() / 1000),
      newsletterSendId: send.sendId, sg_event_id: `shared-account-open-${i}`,
    }));
    await callback(0, events);
    await deleteNewsletterDeliveryData({
      workspaceId: first.workspaceId, userIds: [first.userId],
    });
    const receipts = await db().select().from(tables.newsletterWebhookReceipt)
      .where(eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!));
    expect(receipts.find((receipt) => receipt.sendId === first.sendId)?.encryptedPayload)
      .toBeNull();
    expect(receipts.find((receipt) => receipt.sendId === sibling.sendId)?.encryptedPayload)
      .not.toBeNull();
    await drainNewsletterWebhookReceipts();
    expect(projection).toHaveBeenCalledTimes(1);
    expect(projection).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: sibling.workspaceId,
    }), expect.anything());
  });

  it("never resends after an ambiguous provider response or stale submitting claim", async () => {
    provider.mockRejectedValue(new Error("socket closed after request"));
    const queued = await enqueue();
    await drainNewsletterSends();
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId: queued.workspaceId,
        messageId: queued.logicalMessageId,
      }),
    ).toMatchObject({ state: "unknown", terminal: true });
    expect(projection).not.toHaveBeenCalled();
    const abandoned = await enqueue(1);
    await db()
      .update(tables.newsletterSend)
      .set({
        state: "submitting",
        attempts: 1,
        accountId: accountIds[1]!,
        accountRevision: 1,
        connectionId: connectionIds[1]!,
        connectionRevision: 1,
        selection: { accountId: accountIds[1]!, mode: "ip", ipId: ipIds[1]! },
        candidateIpIds: [ipIds[1]!],
        updatedAt: new Date(Date.now() - 700_000),
      })
      .where(eq(tables.newsletterSend.id, abandoned.sendId));
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId: abandoned.workspaceId,
        messageId: abandoned.logicalMessageId,
      }),
    ).toMatchObject({ state: "unknown" });
  });

  it("publisher suppressions block newsletter sends before submission without promoting policy failures", async () => {
    await enqueue(0);
    await enqueue(1);
    await upsertPublisherSuppression({
      publisherId,
      email: " Subscriber@Example.com ",
      reason: "manual",
    });
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    const rows = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId));
    expect(rows.map((row) => row.state)).toEqual(["suppressed", "suppressed"]);
  });

  it("deduplicates signed callbacks, ignores malicious metadata, learns SMTP correlation and preserves event time", async () => {
    const queued = await enqueue();
    await drainNewsletterSends();
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    projection.mockClear();
    const timestamp = Math.floor(Date.now() / 1000) - 120;
    const event = {
      event: "processed",
      timestamp,
      email: "subscriber@example.com",
      sg_event_id: "processed-one",
      sg_message_id: `${row!.providerMessageId}.filter`,
      "smtp-id": "<actual-provider-smtp-id>",
      workspaceId: newsletterIds[1],
      userId: "attacker",
      messageId: "attacker-message",
      templateId: "attacker-template",
    };
    await Promise.all([callback(0, [event]), callback(0, [event])]);
    await drainNewsletterWebhookReceipts();
    expect(projection).toHaveBeenCalledTimes(1);
    expect(projection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceId: queued.workspaceId,
        data: expect.objectContaining({
          batch: [
            expect.objectContaining({
              userId: queued.userId,
              timestamp: new Date(timestamp * 1000).toISOString(),
              properties: expect.objectContaining({
                messageId: queued.logicalMessageId,
                templateId: "original-template",
              }),
            }),
          ],
        }),
      }),
      expect.anything(),
    );
    await callback(0, [
      {
        event: "bounce",
        timestamp,
        email: "subscriber@example.com",
        sg_event_id: "bounce-one",
        "smtp-id": "<actual-provider-smtp-id>",
        status: "5.7.1",
      },
    ]);
    await drainNewsletterWebhookReceipts();
    expect(projection).toHaveBeenCalledTimes(2);
    expect(
      await db()
        .select()
        .from(tables.publisherSuppression)
        .where(eq(tables.publisherSuppression.publisherId, publisherId)),
    ).toHaveLength(0);
    await callback(1, [{ ...event, sg_event_id: "wrong-connection" }]);
    await drainNewsletterWebhookReceipts();
    expect(projection).toHaveBeenCalledTimes(2);
  });

  it("erases encrypted payloads/receipts and blocks late callbacks and stale logical retries", async () => {
    const queued = await enqueue();
    await drainNewsletterSends();
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    const event = {
      event: "open",
      email: "subscriber@example.com",
      timestamp: Math.floor(Date.now() / 1000),
      sg_event_id: "open-before-erasure",
      sg_message_id: row!.providerMessageId,
    };
    await callback(0, [event]);
    await deleteNewsletterDeliveryData({
      workspaceId: queued.workspaceId,
      userIds: [queued.userId],
    });
    await callback(0, [{ ...event, sg_event_id: "open-after-erasure" }]);
    projection.mockClear();
    await drainNewsletterWebhookReceipts();
    await drainNewsletterSends();
    expect(projection).not.toHaveBeenCalled();
    expect(provider).toHaveBeenCalledTimes(1);
    const [erased] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    expect(erased).toMatchObject({
      state: "suppressed",
      encryptedPayload: null,
      encryptedRecipient: null,
      encryptedCredential: null,
      openTrackingTokenHash: null,
      encryptedOpenTrackingToken: null,
      openTrackingOrigin: null,
    });
    expect(erased?.userId).not.toBe(queued.userId);
    const receipts = await db()
      .select()
      .from(tables.newsletterWebhookReceipt)
      .where(
        eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!),
      );
    expect(receipts.every((receipt) => receipt.encryptedPayload === null)).toBe(
      true,
    );
    const retry = await sendNewsletterEmail({
      workspaceId: queued.workspaceId,
      publisherId,
      userId: queued.userId,
      logicalMessageId: queued.logicalMessageId,
      recipients: ["subscriber@example.com"],
      from: "editor@example.com",
      mailData: {
        from: "editor@example.com",
        to: "subscriber@example.com",
        html: "must not resurrect",
        subject: "No",
      },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from: "editor@example.com",
          to: "subscriber@example.com",
          body: "No",
          subject: "No",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    expect(retry.isErr()).toBe(true);
  });

  it(
    "discards late signed receipts for erased immutable sends without assigning callback metadata",
    async () => {
      const queued = await enqueue();
      await drainNewsletterSends();
      const [sent] = await db()
        .select()
        .from(tables.newsletterSend)
        .where(eq(tables.newsletterSend.id, queued.sendId));
      if (!sent?.providerMessageId) throw new Error("Expected accepted send");
      await deleteNewsletterDeliveryData({
        workspaceId: queued.workspaceId,
        userIds: [queued.userId],
      });
      projection.mockClear();
      const events = [
        { sg_message_id: `${sent.providerMessageId}.filter` },
        { "smtp-id": `<${queued.sendId}>` },
        { newsletterSendId: queued.sendId },
      ].map((identity, index) => ({
        ...identity,
        event: "open",
        email: "subscriber@example.com",
        timestamp: Math.floor(Date.now() / 1000),
        sg_event_id: `late-copy-${index}`,
        workspaceId: newsletterIds[1],
        userId: "forged-contact",
        messageId: "forged-message",
      }));
      await callback(0, events);
      const receipts = await db()
        .select()
        .from(tables.newsletterWebhookReceipt)
        .where(
          eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!),
        );
      expect(receipts).toHaveLength(events.length);
      for (const receipt of receipts) {
        expect(receipt.encryptedPayload).toBeNull();
        expect(receipt.processedAt).toBeInstanceOf(Date);
        expect(receipt.sendId).toBeNull();
      }

      // The other signed connection cannot use these identities to assign a send.
      await callback(1, events);
      await drainNewsletterWebhookReceipts();
      expect(projection).not.toHaveBeenCalled();
      const unrelated = await db()
        .select()
        .from(tables.newsletterWebhookReceipt)
        .where(
          eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[1]!),
        );
      expect(unrelated).toHaveLength(events.length);
      expect(
        unrelated.every(
          (receipt) =>
            receipt.sendId === null &&
            receipt.encryptedPayload !== null &&
            receipt.processedAt === null,
        ),
      ).toBe(true);
    },
  );
  it("applies a signed complaint across newsletters while local unsubscribe never creates a publisher block", async () => {
    const queued = await enqueue(0);
    await drainNewsletterSends();
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    await enqueue(1);
    await callback(0, [
      {
        event: "spamreport",
        timestamp: Math.floor(Date.now() / 1000),
        email: "subscriber@example.com",
        sg_event_id: "complaint-one",
        sg_message_id: row!.providerMessageId,
      },
    ]);
    await drainNewsletterWebhookReceipts();
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    const blocks = await db()
      .select()
      .from(tables.publisherSuppression)
      .where(eq(tables.publisherSuppression.publisherId, publisherId));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.reason).toBe("complaint");
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId: queued.workspaceId,
        messageId: queued.logicalMessageId,
      }),
    ).toMatchObject({ state: "accepted" });
  });

  it("expires gated queued sends without reserving capacity or manufacturing acceptance", async () => {
    const queued = await enqueue();
    await db()
      .update(tables.publisherSendgridAccount)
      .set({ allowRealSends: false })
      .where(eq(tables.publisherSendgridAccount.publisherId, publisherId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    await db()
      .update(tables.newsletterSend)
      .set({
        expiresAt: new Date(Date.now() - 1),
        nextAttemptAt: new Date(Date.now() - 1),
      })
      .where(eq(tables.newsletterSend.id, queued.sendId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(projection).not.toHaveBeenCalled();
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId: queued.workspaceId,
        messageId: queued.logicalMessageId,
      }),
    ).toMatchObject({ state: "suppressed", error: "Expired" });
    expect(
      await db()
        .select()
        .from(tables.sendingIpBudget)
        .where(eq(tables.sendingIpBudget.ipId, ipId)),
    ).toHaveLength(0);
  });

  async function setNewsletterPaused(index: number, paused: boolean) {
    await db().update(workspace)
      .set({ status: paused ? "Paused" : "Active" })
      .where(eq(workspace.id, newsletterIds[index]!));
    await db().update(tables.newsletter)
      .set({ status: paused ? "paused" : "active" })
      .where(eq(tables.newsletter.workspaceId, newsletterIds[index]!));
  }
  async function sendRow(id: string) {
    const [row] = await db().select().from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, id));
    return row!;
  }
  async function makeDue(id: string) {
    await db().update(tables.newsletterSend).set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, id));
  }

  it("keeps queued mail queued while the newsletter is paused and sends it after resume", async () => {
    const queued = await enqueue();
    const before = await sendRow(queued.sendId);
    await setNewsletterPaused(0, true);
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    const paused = await sendRow(queued.sendId);
    expect(paused.state).toBe("queued");
    expect(paused.expiresAt).toEqual(before.expiresAt);
    await setNewsletterPaused(0, false);
    await makeDue(queued.sendId);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await sendRow(queued.sendId)).state).toBe("accepted");
  });

  it("returns a claimed send to the queue when a pause lands before submission", async () => {
    const queued = await enqueue();
    let calls = 0;
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) await setNewsletterPaused(0, true);
      });
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    const paused = await sendRow(queued.sendId);
    expect(paused.state).toBe("queued");
    expect(paused.reservedAt).not.toBeNull();
    await setNewsletterPaused(0, false);
    await makeDue(queued.sendId);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await sendRow(queued.sendId)).state).toBe("accepted");
  });

  it("treats a paused journey as a deferral, not a cancellation", async () => {
    const queued = await enqueue();
    const row = await sendRow(queued.sendId);
    const envelope: { tags: Record<string, string> } = JSON.parse(decrypt(row.encryptedPayload!)!);
    const journeyId = randomUUID();
    envelope.tags.journeyId = journeyId;
    await db().insert(journey).values({
      id: journeyId,
      workspaceId: queued.workspaceId,
      name: "paused journey",
      status: "Paused",
    });
    await db().update(tables.newsletterSend)
      .set({ encryptedPayload: encrypt(JSON.stringify(envelope)), journeyId })
      .where(eq(tables.newsletterSend.id, queued.sendId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect((await sendRow(queued.sendId)).state).toBe("queued");
    await db().update(journey).set({ status: "Running" }).where(eq(journey.id, journeyId));
    await makeDue(queued.sendId);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("still suppresses cancelled, expired and suppressed rows while the newsletter is paused", async () => {
    const cancelled = await enqueue(0);
    const expired = await enqueue(1);
    await setNewsletterPaused(0, true);
    await setNewsletterPaused(1, true);
    await db().update(workspace).set({ status: "Tombstoned" })
      .where(eq(workspace.id, newsletterIds[0]!));
    await db().update(tables.newsletterSend)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(tables.newsletterSend.id, expired.sendId));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await sendRow(cancelled.sendId)).toMatchObject({
      state: "suppressed",
      error: "Ineligible or suppressed",
    });
    expect(await sendRow(expired.sendId)).toMatchObject({
      state: "suppressed",
      error: "Expired",
    });
    const blocked = await enqueue(1);
    await upsertPublisherSuppression({
      publisherId,
      email: "subscriber@example.com",
      reason: "manual",
    });
    await makeDue(blocked.sendId);
    await drainNewsletterSends();
    expect(await sendRow(blocked.sendId)).toMatchObject({ state: "suppressed" });
  });

  it("applies expiry and cancellation to rows whose open tracking is unavailable", async () => {
    const expired = await enqueue(0);
    const cancelled = await enqueue(1);
    config().enableOpenTracking = false;
    await db().update(tables.newsletterSend)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(tables.newsletterSend.id, expired.sendId));
    await db().update(workspace).set({ status: "Tombstoned" })
      .where(eq(workspace.id, newsletterIds[1]!));
    await drainNewsletterSends();
    expect(await sendRow(expired.sendId)).toMatchObject({ state: "suppressed", error: "Expired" });
    expect(await sendRow(cancelled.sendId)).toMatchObject({ state: "suppressed" });
    expect(provider).not.toHaveBeenCalled();
    config().enableOpenTracking = true;
    const live = await enqueue(0);
    config().enableOpenTracking = false;
    await drainNewsletterSends();
    expect(await sendRow(live.sendId)).toMatchObject({
      state: "queued",
      error: "Open tracking unavailable",
    });
  });

  function fakeClockOnly() {
    jest.useFakeTimers({
      now: Date.now(),
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
  }

  it("does not admit a send that expires during provider inspection", async () => {
    const early = await enqueue();
    let calls = 0;
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) jest.setSystemTime(Date.now() + 25 * 3_600_000);
      });
    fakeClockOnly();
    try {
      await drainNewsletterSends();
    } finally {
      jest.useRealTimers();
    }
    expect(provider).not.toHaveBeenCalled();
    expect(await sendRow(early.sendId)).toMatchObject({ state: "suppressed", error: "Expired" });
    expect(await db().select().from(tables.sendingIpBudget)
      .where(eq(tables.sendingIpBudget.ipId, ipId))).toHaveLength(0);

    const late = await enqueue(0);
    calls = 0;
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 2) jest.setSystemTime(Date.now() + 25 * 3_600_000);
      });
    fakeClockOnly();
    try {
      await drainNewsletterSends();
    } finally {
      jest.useRealTimers();
    }
    expect(provider).not.toHaveBeenCalled();
    expect(await sendRow(late.sendId)).toMatchObject({ state: "suppressed", error: "Expired" });
  });

  it("requeues a claim whose reservation window ended before submission and reserves the actual window", async () => {
    const queued = await enqueue();
    const claimedAt = Date.now();
    let calls = 0;
    jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 2) jest.setSystemTime(claimedAt + 90 * 60_000);
      });
    fakeClockOnly();
    try {
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await sendRow(queued.sendId)).toMatchObject({
        state: "queued",
        error: "Capacity window advanced",
      });
      await seedReadiness(accountIds);
      await makeDue(queued.sendId);
      await drainNewsletterSends();
    } finally {
      jest.useRealTimers();
    }
    expect(provider).toHaveBeenCalledTimes(1);
    const budgets = await db().select().from(tables.sendingIpBudget)
      .where(and(
        eq(tables.sendingIpBudget.ipId, ipId),
        eq(tables.sendingIpBudget.windowSeconds, 3600),
      ));
    expect(budgets.map((budget) => budget.windowStart.getTime()).sort()).toEqual([
      Math.floor(claimedAt / 3_600_000) * 3_600_000,
      Math.floor((claimedAt + 90 * 60_000) / 3_600_000) * 3_600_000,
    ].sort());
  });

  it("keeps a verified physical-IP restriction after an unrelated revision change on its account", async () => {
    await db().update(tables.sendingIp).set({ status: "paused", hourlyLimit: 0 })
      .where(eq(tables.sendingIp.id, ipIds[1]!));
    await db().update(tables.publisherSendgridAccount).set({ revision: 2 })
      .where(eq(tables.publisherSendgridAccount.id, accountIds[1]!));
    const queued = await enqueue(0);
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await sendRow(queued.sendId)).toMatchObject({
      state: "queued",
      error: "Capacity deferred",
    });
  });

  describe("receipt isolation", () => {
    async function acceptedSend() {
      const queued = await enqueue();
      await drainNewsletterSends();
      const row = await sendRow(queued.sendId);
      projection.mockClear();
      return row;
    }
    async function receiptRow(eventId: string) {
      const [row] = await db().select().from(tables.newsletterWebhookReceipt)
        .where(and(
          eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!),
          eq(tables.newsletterWebhookReceipt.eventId, eventId),
        ));
      return row!;
    }

    it("defers an undecodable receipt without blocking later receipts", async () => {
      const row = await acceptedSend();
      await db().insert(tables.newsletterWebhookReceipt).values({
        connectionId: connectionIds[0]!,
        eventId: "poison",
        encryptedPayload: encrypt("{not json"),
        nextAttemptAt: new Date(0),
      });
      await callback(0, [{
        event: "processed",
        timestamp: Math.floor(Date.now() / 1000) - 60,
        email: "subscriber@example.com",
        sg_event_id: "valid-after-poison",
        sg_message_id: `${row.providerMessageId ?? ""}.filter`,
        "smtp-id": "<provider-smtp>",
      }]);
      await expect(drainNewsletterWebhookReceipts()).resolves.toBeUndefined();
      expect(projection).toHaveBeenCalledTimes(1);
      expect((await receiptRow("valid-after-poison")).processedAt).not.toBeNull();
      const poison = await receiptRow("poison");
      expect(poison.processedAt).toBeNull();
      expect(poison.attempts).toBe(1);
      expect(poison.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    });

    it("records retry bookkeeping after a SQL failure aborts the receipt transaction", async () => {
      const row = await acceptedSend();
      await callback(0, [{
        event: "unsubscribe",
        timestamp: Math.floor(Date.now() / 1000) - 60,
        email: "subscriber@example.com",
        sg_event_id: "unsubscribe-sql-failure",
        sg_message_id: `${row.providerMessageId ?? ""}.filter`,
      }]);
      jest.spyOn(subscriptions, "upsertNewsletterConsent")
        .mockImplementationOnce(async (tx) => {
          await tx.execute(sql`select 1/0`);
        });
      await expect(drainNewsletterWebhookReceipts()).resolves.toBeUndefined();
      const failed = await receiptRow("unsubscribe-sql-failure");
      expect(failed.processedAt).toBeNull();
      expect(failed.attempts).toBe(1);
      expect(failed.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
      await db().update(tables.newsletterWebhookReceipt).set({ nextAttemptAt: new Date(0) })
        .where(eq(tables.newsletterWebhookReceipt.id, failed.id));
      await drainNewsletterWebhookReceipts();
      expect((await receiptRow("unsubscribe-sql-failure")).processedAt).not.toBeNull();
    });
  });

  describe("negative consent fence", () => {
    const deferral = "Pending negative consent receipt";
    async function acceptedFirst() {
      const first = await enqueue();
      await drainNewsletterSends();
      const row = await sendRow(first.sendId);
      provider.mockClear();
      return row;
    }
    function callbackEvent(
      row: { providerMessageId: string | null },
      name: string,
      id: string,
      extra: Record<string, unknown> = {},
    ) {
      return {
        event: name,
        timestamp: Math.floor(Date.now() / 1000) - 60,
        email: "subscriber@example.com",
        sg_event_id: id,
        sg_message_id: `${row.providerMessageId ?? ""}.filter`,
        ...extra,
      };
    }

    it("defers a queued send behind an unprocessed unsubscribe receipt and suppresses it once processed", async () => {
      const row = await acceptedFirst();
      const next = await enqueue();
      await callback(0, [callbackEvent(row, "unsubscribe", "fence-unsubscribe")]);
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await sendRow(next.sendId)).toMatchObject({
        state: "queued",
        error: deferral,
      });
      expect(await getNewsletterDeliveryHealth(publisherId)).toMatchObject({
        pendingNegativeReceipts: 1,
        negativeReceiptDeferred: 1,
      });
      await drainNewsletterWebhookReceipts();
      await makeDue(next.sendId);
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await sendRow(next.sendId)).toMatchObject({ state: "suppressed" });
      expect(await getNewsletterDeliveryHealth(publisherId)).toMatchObject({
        pendingNegativeReceipts: 0,
        negativeReceiptDeferred: 0,
      });
    });

    it("persists the negative flag only for consent and suppression events", async () => {
      const row = await acceptedFirst();
      const cases: [string, string, Record<string, unknown>, boolean][] = [
        ["delivered", "flag-delivered", {}, false],
        ["open", "flag-open", {}, false],
        ["click", "flag-click", {}, false],
        ["group_resubscribe", "flag-resubscribe", {}, false],
        ["bounce", "flag-soft-bounce", { bounce_classification: "Technical" }, false],
        ["unsubscribe", "flag-unsubscribe", {}, true],
        ["group_unsubscribe", "flag-group-unsubscribe", {}, true],
        ["spamreport", "flag-spam", {}, true],
        ["bounce", "flag-invalid", { bounce_classification: "Invalid Address" }, true],
      ];
      await callback(
        0,
        cases.map(([name, id, extra]) => callbackEvent(row, name, id, extra)),
      );
      const receipts = await db().select().from(tables.newsletterWebhookReceipt)
        .where(eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!));
      for (const [, id, , negative] of cases)
        expect(receipts.find((receipt) => receipt.eventId === id)?.negative).toBe(negative);
    });

    it("does not defer a send behind delivered or open receipts", async () => {
      const row = await acceptedFirst();
      const next = await enqueue();
      await callback(0, [
        callbackEvent(row, "delivered", "benign-delivered"),
        callbackEvent(row, "open", "benign-open"),
      ]);
      await drainNewsletterSends();
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await sendRow(next.sendId)).state).toBe("accepted");
    });

    it("does not defer sends to a different mailbox", async () => {
      const row = await acceptedFirst();
      const next = await enqueue();
      await callback(0, [
        callbackEvent(row, "unsubscribe", "other-mailbox", { email: "other@example.com" }),
      ]);
      const [receipt] = await db().select().from(tables.newsletterWebhookReceipt)
        .where(eq(tables.newsletterWebhookReceipt.eventId, "other-mailbox"));
      expect(receipt).toMatchObject({ negative: true, processedAt: null });
      await drainNewsletterSends();
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await sendRow(next.sendId)).state).toBe("accepted");
    });

    it("defers a claimed send when a negative receipt lands before submission", async () => {
      const row = await acceptedFirst();
      const next = await enqueue();
      let calls = 0;
      jest.mocked(infrastructure.verifyPinnedNewsletterSelection)
        .mockImplementation(async () => {
          calls += 1;
          if (calls === 1)
            await callback(0, [callbackEvent(row, "spamreport", "late-spam")]);
        });
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await sendRow(next.sendId)).toMatchObject({
        state: "queued",
        error: deferral,
      });
    });
  });

  describe("held mailboxes", () => {
    const deferral = "Pending negative consent receipt";
    const actor = "member:operator";
    async function acceptedFirst() {
      const first = await enqueue();
      await drainNewsletterSends();
      const row = await sendRow(first.sendId);
      provider.mockClear();
      return row;
    }
    function negativeEvent(
      row: { providerMessageId: string | null },
      id: string,
      name = "unsubscribe",
    ) {
      return {
        event: name,
        timestamp: Math.floor(Date.now() / 1000) - 60,
        email: "subscriber@example.com",
        sg_event_id: id,
        sg_message_id: `${row.providerMessageId ?? ""}.filter`,
      };
    }
    async function receiptRow(eventId: string) {
      const [row] = await db().select().from(tables.newsletterWebhookReceipt)
        .where(and(
          eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!),
          eq(tables.newsletterWebhookReceipt.eventId, eventId),
        ));
      return row!;
    }
    async function ageReceipt(eventId: string, hours: number) {
      await db().update(tables.newsletterWebhookReceipt).set({
        receivedAt: new Date(Date.now() - hours * 3_600_000),
        nextAttemptAt: new Date(0),
      }).where(and(
        eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!),
        eq(tables.newsletterWebhookReceipt.eventId, eventId),
      ));
    }
    const invalidAddress = { bounce_classification: "Invalid Address" };
    async function failedHold(
      eventId = "held-unsubscribe",
      name = "unsubscribe",
      extra: Record<string, unknown> = {},
    ) {
      const row = await acceptedFirst();
      const next = await enqueue();
      if (name.endsWith("unsubscribe"))
        jest.spyOn(subscriptions, "upsertNewsletterConsent")
          .mockRejectedValue(new Error("consent store down"));
      else projection.mockRejectedValue(new Error("projection down"));
      await callback(0, [{ ...negativeEvent(row, eventId, name), ...extra }]);
      await drainNewsletterWebhookReceipts();
      expect(await receiptRow(eventId)).toMatchObject({
        attempts: 1,
        failedAt: null,
        lastErrorCode: "Error",
      });
      await ageReceipt(eventId, 25);
      await drainNewsletterWebhookReceipts();
      const failed = await receiptRow(eventId);
      expect(failed.failedAt).not.toBeNull();
      projection.mockResolvedValue(undefined);
      return { row, next, receiptId: failed.id, eventId };
    }
    async function dueSend(sendId: string) {
      await makeDue(sendId);
      await drainNewsletterSends();
      return sendRow(sendId);
    }
    async function activeBlocks() {
      return db().select().from(tables.publisherSuppression)
        .where(and(
          eq(tables.publisherSuppression.publisherId, publisherId),
          eq(tables.publisherSuppression.active, true),
        ));
    }

    it("marks a negative receipt failed after 24 hours of failures, stops retrying and keeps the mailbox held", async () => {
      const { next, receiptId, eventId } = await failedHold();
      expect(await receiptRow(eventId)).toMatchObject({
        processedAt: null,
        resolvedAt: null,
        attempts: 2,
        lastErrorCode: "Error",
      });
      await ageReceipt(eventId, 26);
      await drainNewsletterWebhookReceipts();
      expect((await receiptRow(eventId)).attempts).toBe(2);
      expect(await dueSend(next.sendId)).toMatchObject({
        state: "queued",
        error: deferral,
      });
      expect(provider).not.toHaveBeenCalled();
      expect(await getNewsletterDeliveryHealth(publisherId)).toMatchObject({
        failedReceipts: 1,
        heldMailboxes: 1,
        pendingReceipts: 0,
        pendingNegativeReceipts: 0,
        negativeReceiptDeferred: 1,
      });
      expect(await listHeldMailboxes(publisherId)).toEqual([
        expect.objectContaining({
          receiptId,
          mailbox: "s***@example.com",
          newsletterId: newsletterIds[0],
          reason: "unsubscribe",
          status: "failed",
          lastErrorCode: "Error",
        }),
      ]);
    });

    it("never marks a non-negative receipt failed", async () => {
      const row = await acceptedFirst();
      projection.mockRejectedValue(new Error("projection down"));
      await callback(0, [negativeEvent(row, "benign-delivered", "delivered")]);
      await drainNewsletterWebhookReceipts();
      await ageReceipt("benign-delivered", 30);
      await drainNewsletterWebhookReceipts();
      expect(await receiptRow("benign-delivered")).toMatchObject({
        attempts: 2,
        failedAt: null,
        processedAt: null,
      });
    });

    it("fences an unmatched negative receipt for one hour from receipt and still processes it once correlated", async () => {
      const next = await enqueue();
      await callback(0, [{
        event: "unsubscribe",
        timestamp: Math.floor(Date.now() / 1000) - 60,
        email: "subscriber@example.com",
        sg_event_id: "unmatched-unsubscribe",
        sg_message_id: "late-provider.filter",
      }]);
      expect(await receiptRow("unmatched-unsubscribe")).toMatchObject({
        sendId: null,
        negative: true,
      });
      expect(await dueSend(next.sendId)).toMatchObject({
        state: "queued",
        error: deferral,
      });
      expect(await listHeldMailboxes(publisherId)).toEqual([
        expect.objectContaining({ status: "unmatched", newsletterId: null }),
      ]);
      await ageReceipt("unmatched-unsubscribe", 59 / 60);
      expect(await dueSend(next.sendId)).toMatchObject({ error: deferral });
      expect(provider).not.toHaveBeenCalled();
      await ageReceipt("unmatched-unsubscribe", 61 / 60);
      expect(await dueSend(next.sendId)).toMatchObject({ state: "accepted" });
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await listHeldMailboxes(publisherId)).toEqual([]);
      expect((await receiptRow("unmatched-unsubscribe")).processedAt).toBeNull();
      await db().update(tables.newsletterSend)
        .set({ providerMessageId: "late-provider" })
        .where(eq(tables.newsletterSend.id, next.sendId));
      await drainNewsletterWebhookReceipts();
      expect(await receiptRow("unmatched-unsubscribe")).toMatchObject({
        sendId: next.sendId,
      });
      expect((await receiptRow("unmatched-unsubscribe")).processedAt).not.toBeNull();
      expect(
        await db().select().from(tables.newsletterSuppression).where(and(
          eq(tables.newsletterSuppression.newsletterId, newsletterIds[0]!),
          eq(tables.newsletterSuppression.active, true),
        )),
      ).toHaveLength(2);
    });

    it("releases a failed receipt so queued mail goes out, and rejects repeats and foreign publishers", async () => {
      const { next, receiptId, eventId } = await failedHold();
      await expect(
        releaseHeldMailbox({ publisherId: randomUUID(), receiptId, actor }),
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(await listHeldMailboxes(publisherId)).toHaveLength(1);
      await expect(
        releaseHeldMailbox({ publisherId, receiptId, actor }),
      ).resolves.toMatchObject({ receiptId, resolution: "released" });
      expect(await receiptRow(eventId)).toMatchObject({
        resolution: "released",
        resolvedBy: actor,
        encryptedPayload: null,
      });
      expect((await receiptRow(eventId)).processedAt).not.toBeNull();
      expect(await listHeldMailboxes(publisherId)).toEqual([]);
      expect(await dueSend(next.sendId)).toMatchObject({ state: "accepted" });
      expect(provider).toHaveBeenCalledTimes(1);
      await expect(
        releaseHeldMailbox({ publisherId, receiptId, actor }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it("releasing a still-retrying receipt lifts the fence but the receipt keeps applying its consent change", async () => {
      const row = await acceptedFirst();
      const next = await enqueue();
      const consent = jest.spyOn(subscriptions, "upsertNewsletterConsent")
        .mockRejectedValue(new Error("consent store down"));
      await callback(0, [negativeEvent(row, "retrying-unsubscribe")]);
      await drainNewsletterWebhookReceipts();
      const retrying = await receiptRow("retrying-unsubscribe");
      expect(retrying).toMatchObject({ failedAt: null, attempts: 1 });
      expect(await listHeldMailboxes(publisherId)).toEqual([
        expect.objectContaining({ status: "retrying" }),
      ]);
      await releaseHeldMailbox({ publisherId, receiptId: retrying.id, actor });
      expect(await receiptRow("retrying-unsubscribe")).toMatchObject({
        resolution: "released",
        processedAt: null,
      });
      expect(await dueSend(next.sendId)).toMatchObject({ state: "accepted" });
      consent.mockRestore();
      await ageReceipt("retrying-unsubscribe", 0);
      await drainNewsletterWebhookReceipts();
      expect((await receiptRow("retrying-unsubscribe")).processedAt).not.toBeNull();
      const later = await enqueue();
      expect(await dueSend(later.sendId)).toMatchObject({ state: "suppressed" });
    });

    it("suppresses a held mailbox manually and ends its queued mail", async () => {
      const { next, receiptId, eventId } = await failedHold();
      await expect(
        suppressHeldMailbox({ publisherId, receiptId, actor }),
      ).resolves.toMatchObject({ resolution: "suppressed" });
      expect(await activeBlocks()).toEqual([
        expect.objectContaining({
          reason: "manual",
          sourceNewsletterId: newsletterIds[0],
          sourceEventId: eventId,
        }),
      ]);
      expect(await receiptRow(eventId)).toMatchObject({
        resolution: "suppressed",
        resolvedBy: actor,
      });
      expect(await listHeldMailboxes(publisherId)).toEqual([]);
      expect(await dueSend(next.sendId)).toMatchObject({ state: "suppressed" });
      expect(provider).not.toHaveBeenCalled();
    });

    describe("automatic handling", () => {
      const configure = (
        mode: "off" | "suppress" | "release" | null,
        afterHours: number | null,
        newsletterId?: string,
      ) =>
        updateHeldMailboxSettings({
          publisherId,
          newsletterId,
          mode,
          afterHours,
          actor,
        });

      it("ships disabled with a 24 hour default and does nothing while off", async () => {
        expect(await getHeldMailboxSettings(publisherId)).toMatchObject({
          mode: "off",
          afterHours: 24,
          newsletters: [
            { mode: null, afterHours: null },
            { mode: null, afterHours: null },
          ],
        });
        const { eventId } = await failedHold();
        await ageReceipt(eventId, 1000);
        await drainNewsletterWebhookReceipts();
        expect((await receiptRow(eventId)).resolvedAt).toBeNull();
        expect(await listHeldMailboxes(publisherId)).toHaveLength(1);
      });

      it("auto-suppresses only after the configured hours", async () => {
        await configure("suppress", 48);
        const { next, eventId } = await failedHold();
        expect((await receiptRow(eventId)).resolvedAt).toBeNull();
        await ageReceipt(eventId, 49);
        await drainNewsletterWebhookReceipts();
        expect(await receiptRow(eventId)).toMatchObject({
          resolution: "auto_suppressed",
          resolvedBy: "automatic",
        });
        expect(await activeBlocks()).toEqual([
          expect.objectContaining({ reason: "manual" }),
        ]);
        expect(await dueSend(next.sendId)).toMatchObject({ state: "suppressed" });
        expect(provider).not.toHaveBeenCalled();
      });

      it("auto-releases an invalid address hold after the configured hours so queued mail goes out", async () => {
        await configure("release", 24);
        const { next, eventId } = await failedHold(
          "held-invalid",
          "bounce",
          invalidAddress,
        );
        expect(await receiptRow(eventId)).toMatchObject({
          resolution: "auto_released",
          resolvedBy: "automatic",
        });
        expect(await activeBlocks()).toEqual([]);
        expect(await dueSend(next.sendId)).toMatchObject({ state: "accepted" });
        expect(provider).toHaveBeenCalledTimes(1);
      });

      it.each([
        ["unsubscribe", "unsubscribe", {}],
        ["group_unsubscribe", "group_unsubscribe", {}],
        ["spamreport", "spamreport", {}],
      ])("never auto-releases a %s hold and writes no automatic audit row", async (_label, name, extra) => {
        await configure("release", 24);
        const { next, eventId, receiptId } = await failedHold(
          `held-${name}`,
          name,
          extra,
        );
        await ageReceipt(eventId, 1000);
        await drainNewsletterWebhookReceipts();
        expect(await receiptRow(eventId)).toMatchObject({
          resolvedAt: null,
          resolution: null,
        });
        expect(await listHeldMailboxes(publisherId)).toEqual([
          expect.objectContaining({ receiptId }),
        ]);
        const audit = await listPublisherAudit(publisherId, { limit: 100 });
        expect(
          audit.items.filter((item) => item.action.startsWith("held_mailbox.auto_")),
        ).toEqual([]);
        expect(await dueSend(next.sendId)).toMatchObject({ state: "queued" });
        expect(provider).not.toHaveBeenCalled();
      });

      it("does not auto-release a hold whose reason cannot be determined", async () => {
        await configure("release", 24);
        const { eventId, receiptId } = await failedHold();
        await db().update(tables.newsletterWebhookReceipt)
          .set({ encryptedPayload: null })
          .where(eq(tables.newsletterWebhookReceipt.id, receiptId));
        await ageReceipt(eventId, 1000);
        await drainNewsletterWebhookReceipts();
        expect(await receiptRow(eventId)).toMatchObject({ resolvedAt: null });
        expect(await listHeldMailboxes(publisherId)).toEqual([
          expect.objectContaining({ receiptId, reason: "unknown" }),
        ]);
      });

      it.each([
        ["unsubscribe", "unsubscribe", {}],
        ["group_unsubscribe", "group_unsubscribe", {}],
        ["spamreport", "spamreport", {}],
        ["invalid address", "bounce", invalidAddress],
      ])("auto-suppresses a %s hold in suppress mode", async (_label, name, extra) => {
        await configure("suppress", 24);
        const { eventId } = await failedHold(`suppress-${name}`, name, extra);
        expect(await receiptRow(eventId)).toMatchObject({
          resolution: "auto_suppressed",
          resolvedBy: "automatic",
        });
      });

      it("still lets an operator release a complaint hold that automatic release skips", async () => {
        await configure("release", 24);
        const { eventId, receiptId } = await failedHold("held-complaint", "spamreport");
        expect((await receiptRow(eventId)).resolvedAt).toBeNull();
        await expect(
          releaseHeldMailbox({ publisherId, receiptId, actor }),
        ).resolves.toMatchObject({ resolution: "released" });
        expect(await receiptRow(eventId)).toMatchObject({
          resolution: "released",
          resolvedBy: actor,
        });
        const audit = await listPublisherAudit(publisherId, { limit: 100 });
        expect(
          audit.items.filter((item) => item.action.startsWith("held_mailbox.")),
        ).toEqual([
          expect.objectContaining({
            actor,
            action: "held_mailbox.release",
            targetId: receiptId,
          }),
          expect.objectContaining({ action: "held_mailbox.settings" }),
        ]);
      });

      it("lets a newsletter override Off, then inherit the workspace default", async () => {
        await configure("suppress", 24);
        await configure("off", null, newsletterIds[0]);
        const { eventId } = await failedHold();
        await drainNewsletterWebhookReceipts();
        expect((await receiptRow(eventId)).resolvedAt).toBeNull();
        await configure(null, null, newsletterIds[0]);
        await drainNewsletterWebhookReceipts();
        expect(await receiptRow(eventId)).toMatchObject({
          resolution: "auto_suppressed",
        });
      });

      it("lets a newsletter override the hours and the mode over the workspace default", async () => {
        await configure("suppress", 24);
        await configure(null, 72, newsletterIds[0]);
        const { eventId } = await failedHold("override-invalid", "bounce", invalidAddress);
        await drainNewsletterWebhookReceipts();
        expect((await receiptRow(eventId)).resolvedAt).toBeNull();
        await configure("release", 24, newsletterIds[0]);
        await drainNewsletterWebhookReceipts();
        expect(await receiptRow(eventId)).toMatchObject({
          resolution: "auto_released",
        });
        expect(await activeBlocks()).toEqual([]);
      });

      it("validates bounds, inheritance and tenancy of the setting", async () => {
        for (const afterHours of [0, 721, 1.5])
          await expect(configure("suppress", afterHours)).rejects.toMatchObject({
            statusCode: 400,
          });
        await expect(configure(null, 24)).rejects.toMatchObject({ statusCode: 400 });
        await expect(configure("off", null)).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          configure("bogus" as "off", 24),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          configure("off", null, randomUUID()),
        ).rejects.toMatchObject({ statusCode: 404 });
        await expect(
          updateHeldMailboxSettings({
            publisherId: randomUUID(),
            mode: "off",
            afterHours: 24,
            actor,
          }),
        ).rejects.toMatchObject({ statusCode: 404 });
        await configure("release", 720);
        expect(await getHeldMailboxSettings(publisherId)).toMatchObject({
          mode: "release",
          afterHours: 720,
        });
      });
    });

    describe("publisher history", () => {
      const history = () => listPublisherAudit(publisherId, { limit: 100 });
      const allRows = () =>
        db().select().from(tables.publisherAuditEvent)
          .where(eq(tables.publisherAuditEvent.publisherId, publisherId));
      const configure = (
        mode: "off" | "suppress" | "release" | null,
        afterHours: number | null,
        newsletterId?: string,
      ) =>
        updateHeldMailboxSettings({ publisherId, newsletterId, mode, afterHours, actor });

      it("records a manual release with actor, receipt target and status change", async () => {
        const { receiptId } = await failedHold();
        await releaseHeldMailbox({ publisherId, receiptId, actor });
        expect((await history()).items).toEqual([
          expect.objectContaining({
            actor,
            action: "held_mailbox.release",
            targetType: "held_mailbox_receipt",
            targetId: receiptId,
            newsletterId: newsletterIds[0],
            previous: { status: "failed" },
            next: { resolution: "released" },
          }),
        ]);
      });

      it("records a manual suppression without the mailbox address", async () => {
        const { receiptId } = await failedHold();
        await suppressHeldMailbox({ publisherId, receiptId, actor });
        expect((await history()).items).toEqual([
          expect.objectContaining({
            actor,
            action: "held_mailbox.suppress",
            targetId: receiptId,
            previous: { status: "failed" },
            next: { resolution: "suppressed" },
          }),
        ]);
        expect(JSON.stringify(await allRows())).not.toContain("subscriber@example.com");
      });

      it("records automatic release and suppression with the automatic actor", async () => {
        await configure("release", 24);
        const released = await failedHold("auto-release-event", "bounce", invalidAddress);
        await configure("suppress", 24);
        const suppressed = await failedHold("auto-suppress-event");
        const { items } = await history();
        expect(items.filter((item) => item.action.startsWith("held_mailbox.auto_")).sort(
          (a, b) => a.action.localeCompare(b.action),
        )).toEqual([
          expect.objectContaining({
            actor: "automatic",
            action: "held_mailbox.auto_release",
            targetId: released.receiptId,
            previous: { status: "failed" },
            next: { resolution: "auto_released" },
          }),
          expect.objectContaining({
            actor: "automatic",
            action: "held_mailbox.auto_suppress",
            targetId: suppressed.receiptId,
            previous: { status: "failed" },
            next: { resolution: "auto_suppressed" },
          }),
        ]);
        expect(JSON.stringify(await allRows())).not.toContain("subscriber@example.com");
      });

      it("records workspace and newsletter setting changes with previous and next values", async () => {
        await configure("suppress", 48);
        await configure(null, 72, newsletterIds[0]);
        const { items } = await history();
        expect(items).toHaveLength(2);
        const byTarget = (type: string) => items.find((item) => item.targetType === type);
        expect(byTarget("publisher_held_mailbox_settings")).toMatchObject({
          actor,
          action: "held_mailbox.settings",
          newsletterId: null,
          targetId: publisherId,
          previous: { mode: "off", afterHours: 24 },
          next: { mode: "suppress", afterHours: 48 },
        });
        expect(byTarget("newsletter_held_mailbox_settings")).toMatchObject({
          action: "held_mailbox.settings",
          newsletterId: newsletterIds[0],
          targetId: newsletterIds[0],
          previous: { mode: null, afterHours: null },
          next: { mode: null, afterHours: 72 },
        });
      });

      it("writes nothing for rejected changes", async () => {
        await expect(configure("suppress", 0)).rejects.toMatchObject({ statusCode: 400 });
        await expect(configure("off", null, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
        const { receiptId } = await failedHold();
        await expect(
          releaseHeldMailbox({ publisherId: randomUUID(), receiptId, actor }),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(await allRows()).toEqual([]);
      });

      it("commits the change and its history row together, or neither", async () => {
        const record = audit.recordPublisherAudit;
        const failAfterInsert = jest.spyOn(audit, "recordPublisherAudit")
          .mockImplementation(async (tx, event) => {
            await record(tx, event);
            throw new Error("history commit failed");
          });
        const { receiptId, eventId } = await failedHold();
        await expect(
          suppressHeldMailbox({ publisherId, receiptId, actor }),
        ).rejects.toThrow("history commit failed");
        await expect(configure("suppress", 48)).rejects.toThrow("history commit failed");
        expect(failAfterInsert).toHaveBeenCalledTimes(2);
        expect(await allRows()).toEqual([]);
        expect((await receiptRow(eventId)).resolvedAt).toBeNull();
        expect(await activeBlocks()).toEqual([]);
        expect(await getHeldMailboxSettings(publisherId)).toMatchObject({
          mode: "off",
          afterHours: 24,
        });
        failAfterInsert.mockRestore();
        await suppressHeldMailbox({ publisherId, receiptId, actor });
        expect(await allRows()).toHaveLength(1);
      });

      it("filters by newsletter and action prefix, pages with a cursor and stays inside the publisher", async () => {
        const base = Date.now() - 60_000;
        const tied = new Date(base + 2000);
        const make = (
          owner: string,
          action: string,
          at: Date,
          newsletterId: string | null = null,
        ) => ({
          publisherId: owner,
          newsletterId,
          actor,
          action,
          targetType: "fixture",
          createdAt: at,
        });
        const otherPublisher = (await createWorkspace({ name: randomUUID() }).then(unwrap)).id;
        await db().insert(tables.publisher).values({ workspaceId: otherPublisher });
        await db().insert(tables.publisherAuditEvent).values([
          make(publisherId, "held_mailbox.release", new Date(base), newsletterIds[0]),
          make(publisherId, "held_mailbox.settings", new Date(base + 1000), newsletterIds[1]),
          make(publisherId, "routing.update", tied),
          make(publisherId, "held_mailbox.suppress", tied, newsletterIds[0]),
          make(publisherId, "held_mailbox.settings", new Date(base + 3000)),
          make(otherPublisher, "held_mailbox.release", new Date(base + 4000)),
        ]);
        const seen: string[] = [];
        let before: string | undefined;
        for (let page = 0; page < 5; page++) {
          // eslint-disable-next-line no-await-in-loop
          const result = await listPublisherAudit(publisherId, { limit: 2, before });
          expect(result.items.length).toBeLessThanOrEqual(2);
          seen.push(...result.items.map((item) => `${item.createdAt}|${item.action}`));
          if (!result.nextCursor) break;
          before = result.nextCursor;
        }
        expect(seen).toHaveLength(5);
        expect(new Set(seen).size).toBe(5);
        const stamps = seen.map((value) => value.split("|")[0]!);
        expect([...stamps].sort().reverse()).toEqual(stamps);
        expect(seen.some((value) => value.includes("held_mailbox.release") && value.startsWith(new Date(base + 4000).toISOString()))).toBe(false);
        const held = await listPublisherAudit(publisherId, { action: "held_mailbox", limit: 100 });
        expect(held.items.map((item) => item.action).sort()).toEqual([
          "held_mailbox.release",
          "held_mailbox.settings",
          "held_mailbox.settings",
          "held_mailbox.suppress",
        ]);
        expect(
          (await listPublisherAudit(publisherId, { action: "held-mailbox" })).items,
        ).toEqual([]);
        expect(
          (await listPublisherAudit(publisherId, { action: "held_mailbo_" })).items,
        ).toEqual([]);
        const scoped = await listPublisherAudit(publisherId, { newsletterId: newsletterIds[0] });
        expect(scoped.items.map((item) => item.action).sort()).toEqual([
          "held_mailbox.release",
          "held_mailbox.suppress",
        ]);
        expect(
          (await listPublisherAudit(otherPublisher, { limit: 100 })).items,
        ).toHaveLength(1);
        await expect(
          listPublisherAudit(publisherId, { before: "9999-99-99T99:99:99.999Z|00000000-0000-0000-0000-000000000000" }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await db().delete(workspace).where(eq(workspace.id, otherPublisher));
      });
    });
  });
  describe("click tracking", () => {
    const actor = "member:operator";
    const configure = (mode: "off" | "provider" | null, newsletterId?: string) =>
      updateClickTrackingSettings({ publisherId, newsletterId, mode, actor });
    const storedMode = async () => {
      const queued = await enqueue();
      const row = await sendRow(queued.sendId);
      const envelope: { clickTracking?: string } = JSON.parse(
        decrypt(row.encryptedPayload!)!,
      );
      return envelope.clickTracking;
    };

    it("leaves legacy publishers on the account default and stores the effective mode per email", async () => {
      expect(await getClickTrackingSettings(publisherId)).toMatchObject({
        mode: null,
        newsletters: [{ mode: null }, { mode: null }],
      });
      expect(await storedMode()).toBeUndefined();
      await configure("provider");
      expect(await storedMode()).toBe("provider");
      await configure("off", newsletterIds[0]);
      expect(await storedMode()).toBe("off");
      await configure(null, newsletterIds[0]);
      expect(await storedMode()).toBe("provider");
    });

    it("validates the mode and never returns the workspace to the account default", async () => {
      await expect(configure(null)).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        configure("bogus" as "off"),
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        configure("off", randomUUID()),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(configure(null, newsletterIds[0])).resolves.toMatchObject({
        mode: null,
      });
      await configure("off");
      expect(await getClickTrackingSettings(publisherId)).toMatchObject({
        mode: "off",
      });
    });

    it("records workspace and newsletter changes in the history", async () => {
      await configure("provider");
      await configure("off", newsletterIds[1]);
      const { items } = await listPublisherAudit(publisherId, {
        action: "click_tracking",
      });
      expect(items).toHaveLength(2);
      expect(items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          actor,
          action: "click_tracking.settings",
          targetType: "newsletter_click_tracking_settings",
          targetId: newsletterIds[1],
          previous: { mode: null },
          next: { mode: "off" },
        }),
        expect.objectContaining({
          action: "click_tracking.settings",
          targetType: "publisher_click_tracking_settings",
          targetId: publisherId,
          previous: { mode: null },
          next: { mode: "provider" },
        }),
      ]));
    });
  });
  it("synchronizes native unsubscribe before a first send and protects newer explicit resubscribe from late callbacks", async () => {
    const workspaceId = newsletterIds[0]!;
    const groupId = randomUUID();
    await db()
      .insert(subscriptionGroup)
      .values({
        id: groupId,
        workspaceId,
        name: "Newsletter",
        type: "OptOut",
        channel: "Email",
      });
    const change = async (
      action: SubscriptionChange,
      timestamp: string,
      eventId: string = randomUUID(),
    ) => {
      await synchronizeNewsletterSubscriptionEvents({
        workspaceId,
        userEvents: [
          {
            messageId: eventId,
            messageRaw: { ...buildSubscriptionChangeEventInner({
              messageId: eventId,
              userId: "contact-0",
              subscriptionGroupId: groupId,
              action,
              timestamp,
            }) },
          },
        ],
      });
    };
    await change(SubscriptionChange.Unsubscribe, "2026-11-20T10:00:00Z");
    const blocked = await enqueue(0);
    await enqueue(1);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId,
        messageId: blocked.logicalMessageId,
      }),
    ).toMatchObject({ state: "suppressed" });
    await change(SubscriptionChange.Subscribe, "2026-11-20T12:00:00Z");
    await change(SubscriptionChange.Unsubscribe, "2026-11-20T11:00:00Z");
    const resubscribed = await enqueue(0);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(2);
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId,
        messageId: resubscribed.logicalMessageId,
      }),
    ).toMatchObject({ state: "accepted" });
    await change(
      SubscriptionChange.Unsubscribe,
      "2026-11-20T12:00:00Z",
      "earlier-source-id",
    );
    await change(
      SubscriptionChange.Subscribe,
      "2026-11-20T12:00:00Z",
      "zz-later-source-id",
    );
    const tied = await enqueue(0);
    await drainNewsletterSends();
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId,
        messageId: tied.logicalMessageId,
      }),
    ).toMatchObject({ state: "suppressed" });
    await upsertPublisherSuppression({
      publisherId,
      email: "subscriber@example.com",
      reason: "manual",
    });
    await change(SubscriptionChange.Subscribe, "2026-11-20T13:00:00Z");
    const publisherBlocked = await enqueue(0);
    await drainNewsletterSends();
    expect(
      await getNewsletterSendStatusByMessageId({
        workspaceId,
        messageId: publisherBlocked.logicalMessageId,
      }),
    ).toMatchObject({ state: "suppressed" });
    expect(provider).toHaveBeenCalledTimes(2);
  });
  describe("always send", () => {
    async function unsubscribeContact(workspaceId: string) {
      const groupId = randomUUID();
      await db().insert(subscriptionGroup).values({
        id: groupId,
        workspaceId,
        name: "Newsletter",
        type: "OptOut",
        channel: "Email",
      });
      await db()
        .update(tables.newsletter)
        .set({ subscriptionGroupId: groupId })
        .where(eq(tables.newsletter.workspaceId, workspaceId));
      const eventId = randomUUID();
      await synchronizeNewsletterSubscriptionEvents({
        workspaceId,
        userEvents: [
          {
            messageId: eventId,
            messageRaw: {
              ...buildSubscriptionChangeEventInner({
                messageId: eventId,
                userId: "contact-0",
                subscriptionGroupId: groupId,
                action: SubscriptionChange.Unsubscribe,
                timestamp: "2026-11-20T10:00:00Z",
              }),
            },
          },
        ],
      });
      return groupId;
    }

    async function storedEnvelope(sendId: string) {
      const [stored] = await db()
        .select()
        .from(tables.newsletterSend)
        .where(eq(tables.newsletterSend.id, sendId));
      const text = stored?.encryptedPayload
        ? decrypt(stored.encryptedPayload)
        : null;
      if (!text) throw new Error("Missing stored envelope");
      return JSON.parse(text) as {
        alwaysSend?: boolean;
        subscriptionGroupId?: string;
        tags: Record<string, string>;
      };
    }

    async function state(workspaceId: string, messageId: string) {
      return (
        await getNewsletterSendStatusByMessageId({ workspaceId, messageId })
      )?.state;
    }

    it("passes the newsletter level unsubscribe without touching consent rows, unlike a normal send", async () => {
      const workspaceId = newsletterIds[0]!;
      const groupId = await unsubscribeContact(workspaceId);
      const consent = () =>
        db()
          .select()
          .from(tables.newsletterSuppression)
          .where(eq(tables.newsletterSuppression.newsletterId, workspaceId));
      const before = await consent();
      expect(before.some((row) => row.active)).toBe(true);
      const normal = await enqueue(0);
      const always = await enqueue(0, randomUUID(), undefined, true);
      expect((await storedEnvelope(normal.sendId)).subscriptionGroupId).toBe(
        groupId,
      );
      const envelope = await storedEnvelope(always.sendId);
      expect(envelope.alwaysSend).toBe(true);
      expect(envelope.subscriptionGroupId).toBeUndefined();
      expect(envelope.tags.alwaysSend).toBe("true");
      await drainNewsletterSends();
      expect(await state(workspaceId, normal.logicalMessageId)).toBe(
        "suppressed",
      );
      expect(await state(workspaceId, always.logicalMessageId)).toBe(
        "accepted",
      );
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await consent()).toEqual(before);
    });

    it("keeps the flag through a retried provider response", async () => {
      const workspaceId = newsletterIds[0]!;
      await unsubscribeContact(workspaceId);
      const always = await enqueue(0, randomUUID(), undefined, true);
      provider.mockImplementationOnce(async () => err({ code: 429 } as never));
      await drainNewsletterSends();
      expect(await state(workspaceId, always.logicalMessageId)).toBe("queued");
      await db()
        .update(tables.newsletterSendAttempt)
        .set({ deferUntil: new Date(0) })
        .where(eq(tables.newsletterSendAttempt.sendId, always.sendId));
      await endTruckDeferrals(accountIds);
      await makeDue(always.sendId);
      await drainNewsletterSends();
      expect(await state(workspaceId, always.logicalMessageId)).toBe(
        "accepted",
      );
      expect(provider).toHaveBeenCalledTimes(2);
    });

    it.each(["complaint", "invalid_mailbox", "manual"] as const)(
      "is still blocked by a publisher %s suppression",
      async (reason) => {
        const workspaceId = newsletterIds[0]!;
        await unsubscribeContact(workspaceId);
        const always = await enqueue(0, randomUUID(), undefined, true);
        await upsertPublisherSuppression({
          publisherId,
          email: "subscriber@example.com",
          reason,
        });
        await drainNewsletterSends();
        expect(await state(workspaceId, always.logicalMessageId)).toBe(
          "suppressed",
        );
        expect(provider).not.toHaveBeenCalled();
      },
    );

    it("is still blocked by contact erasure at the queue and at enqueue", async () => {
      const workspaceId = newsletterIds[0]!;
      const always = await enqueue(0, randomUUID(), undefined, true);
      await db()
        .insert(tables.newsletterErasure)
        .values({
          workspaceId,
          userHash: newsletterContactHash(workspaceId, always.userId),
        });
      await drainNewsletterSends();
      expect(await state(workspaceId, always.logicalMessageId)).toBe(
        "suppressed",
      );
      expect(provider).not.toHaveBeenCalled();
      const html = "<p>Receipt</p>";
      const retry = await sendNewsletterEmail({
        workspaceId,
        publisherId,
        userId: always.userId,
        logicalMessageId: randomUUID(),
        recipients: ["subscriber@example.com"],
        from: "editor@example.com",
        alwaysSend: true,
        mailData: {
          from: "editor@example.com",
          to: "subscriber@example.com",
          html,
          subject: "Receipt",
        },
        success: {
          type: InternalEventType.MessageSent,
          variant: {
            type: ChannelType.Email,
            from: "editor@example.com",
            to: "subscriber@example.com",
            body: html,
            subject: "Receipt",
            provider: { type: EmailProviderType.SendGrid },
          },
        },
      });
      expect(retry.isErr()).toBe(true);
    });

    it("is still deferred by a pending negative receipt and suppressed once it is processed", async () => {
      const workspaceId = newsletterIds[0]!;
      const first = await enqueue(0);
      await drainNewsletterSends();
      const row = await sendRow(first.sendId);
      provider.mockClear();
      const always = await enqueue(0, randomUUID(), undefined, true);
      await callback(0, [
        {
          event: "spamreport",
          timestamp: Math.floor(Date.now() / 1000) - 60,
          email: "subscriber@example.com",
          sg_event_id: "always-send-spam",
          sg_message_id: `${row.providerMessageId ?? ""}.filter`,
        },
      ]);
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await sendRow(always.sendId)).toMatchObject({
        state: "queued",
        error: "Pending negative consent receipt",
      });
      await drainNewsletterWebhookReceipts();
      await makeDue(always.sendId);
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await state(workspaceId, always.logicalMessageId)).toBe(
        "suppressed",
      );
    });
  });
  it("retains an early SMTP-only bounce until a processed callback supplies stored correlation", async () => {
    const queued = await enqueue();
    await drainNewsletterSends();
    const [send] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, queued.sendId));
    projection.mockClear();
    const timestamp = Math.floor(Date.now() / 1000) - 30;
    await callback(0, [
      {
        event: "bounce",
        email: "subscriber@example.com",
        timestamp,
        sg_event_id: "early-bounce",
        "smtp-id": "<delayed-smtp>",
        status: "5.1.1",
      },
      {
        event: "processed",
        email: "subscriber@example.com",
        timestamp,
        sg_event_id: "later-processed",
        "smtp-id": "<delayed-smtp>",
        sg_message_id: send!.providerMessageId,
      },
    ]);
    await drainNewsletterWebhookReceipts();
    await db()
      .update(tables.newsletterWebhookReceipt)
      .set({ nextAttemptAt: new Date(Date.now() - 1) })
      .where(eq(tables.newsletterWebhookReceipt.eventId, "early-bounce"));
    await drainNewsletterWebhookReceipts();
    expect(projection).toHaveBeenCalledTimes(2);
    const blocks = await db()
      .select()
      .from(tables.publisherSuppression)
      .where(eq(tables.publisherSuppression.publisherId, publisherId));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.reason).toBe("invalid_mailbox");
    const receipts = await db()
      .select()
      .from(tables.newsletterWebhookReceipt)
      .where(
        eq(tables.newsletterWebhookReceipt.connectionId, connectionIds[0]!),
      );
    expect(
      receipts.every(
        (receipt) => receipt.sendId === queued.sendId && receipt.processedAt,
      ),
    ).toBe(true);
  });
});
