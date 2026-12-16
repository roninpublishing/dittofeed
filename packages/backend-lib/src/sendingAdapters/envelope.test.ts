/** @group serial */
/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { MailDataRequired } from "@sendgrid/mail";
import { createHash, randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { ok } from "neverthrow";

import { seedReadiness } from "../../test/fleetFixture";
import { installNewsletterSecretFixture } from "../../test/newsletterSecretFixture";
import * as batch from "../apps/batch";
import config from "../config";
import { db } from "../db";
import * as tables from "../db/publisherSchema";
import { workspace } from "../db/schema";
import * as sendgrid from "../destinations/sendgrid";
import {
  drainNewsletterSends,
  getNewsletterSendStatusByMessageId,
  sendNewsletterEmail,
} from "../newsletterDelivery";
import * as infrastructure from "../newsletterInfrastructure";
import { decrypt, encrypt } from "../secrets";
import { ChannelType, EmailProviderType, InternalEventType } from "../types";
import { createWorkspace } from "../workspaces";
import { perSendTracking } from "./sendgrid";
import { EnvelopeV1, EnvelopeV2 } from "./types";

describe("stored newsletter envelopes", () => {
  let publisherId: string;
  let newsletterId: string;
  let accountId: string;
  let connectionId: string;
  let ipId: string;
  let poolId: string;
  let restoreSecret: () => void;
  let previousTracking: boolean;
  let provider: jest.SpyInstance;
  let projection: jest.SpyInstance;

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    previousTracking = config().enableOpenTracking;
    config().enableOpenTracking = true;
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    newsletterId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    accountId = randomUUID();
    connectionId = randomUUID();
    ipId = randomUUID();
    poolId = randomUUID();
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    await db()
      .insert(tables.newsletter)
      .values({
        workspaceId: newsletterId,
        publisherId,
        slug: "envelope-fixture",
        status: "active" as const,
      });
    await db()
      .insert(tables.newsletterTrackingDomain)
      .values({
        newsletterId,
        domain: `${newsletterId}.example.com`,
        hostname: `dt.${newsletterId}.example.com`,
        status: "active" as const,
        cnameVerified: true,
        cloudflareStatus: "active",
        sslStatus: "active",
        verifiedAt: new Date(),
        customHostnameId: "fixture-envelope",
      });
    await db().insert(tables.publisherSendgridAccount).values({
      id: accountId,
      publisherId,
      name: "Envelope account",
      allowRealSends: true,
      allTrafficControlled: true,
    });
    await db()
      .insert(tables.sendingConnection)
      .values({
        id: connectionId,
        publisherId,
        accountId,
        newsletterId: null,
        username: "subuser-envelope",
        administrativeEmail: "admin@example.com",
        encryptedApiKey: encrypt("restricted-key-envelope"),
        senderDomains: ["example.com"],
        webhookKeys: [],
        status: "ready" as const,
      });
    await seedReadiness([accountId]);
    await db().insert(tables.sendingIp).values({
      id: ipId,
      canonicalIpId: ipId,
      accountId,
      publisherId,
      address: "192.0.2.50",
      status: "active",
      providerVerifiedAt: new Date(),
      verifiedAccountRevision: 1,
      hourlyLimit: 10,
      dailyLimit: 10,
    });
    await db().insert(tables.sendingPool).values({
      id: poolId,
      accountId,
      publisherId,
      name: "envelope-pool",
      providerPoolName: "physical-ip-envelope",
    });
    await db().insert(tables.sendingPoolIp).values({ poolId, ipId });
    jest
      .spyOn(infrastructure, "resolveNewsletterSelection")
      .mockImplementation(async ({ selection }) => {
        if (!selection) throw new Error("esp_selection_required");
        const [account] = await db()
          .select()
          .from(tables.publisherSendgridAccount)
          .where(eq(tables.publisherSendgridAccount.id, accountId));
        const [connection] = await db()
          .select()
          .from(tables.sendingConnection)
          .where(eq(tables.sendingConnection.id, connectionId));
        const [ip] = await db()
          .select()
          .from(tables.sendingIp)
          .where(eq(tables.sendingIp.id, ipId));
        const [pool] = await db()
          .select()
          .from(tables.sendingPool)
          .where(eq(tables.sendingPool.id, poolId));
        return {
          selection,
          account: account!,
          connection: connection!,
          ips: [ip!],
          pool,
          providerPoolName: pool?.providerPoolName,
        };
      });
    jest
      .spyOn(infrastructure, "verifyPinnedNewsletterSelection")
      .mockResolvedValue(undefined);
    provider = jest.spyOn(sendgrid, "sendMail").mockImplementation(() =>
      Promise.resolve(
        ok({
          statusCode: 202,
          body: {},
          headers: { "x-message-id": `${randomUUID()}.filter0` },
        }),
      ),
    );
    projection = jest.spyOn(batch, "submitBatch").mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    restoreSecret();
    config().enableOpenTracking = previousTracking;
    await db()
      .delete(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId));
    await db()
      .delete(tables.sendingPool)
      .where(eq(tables.sendingPool.accountId, accountId));
    await db()
      .delete(tables.sendingConnection)
      .where(eq(tables.sendingConnection.accountId, accountId));
    await db()
      .delete(tables.sendingIp)
      .where(eq(tables.sendingIp.accountId, accountId));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.id, accountId));
    await db().delete(workspace).where(eq(workspace.id, newsletterId));
    await db().delete(workspace).where(eq(workspace.id, publisherId));
  });

  async function enqueue() {
    const logicalMessageId = randomUUID();
    const html = "<p>Hello</p>";
    const result = await sendNewsletterEmail({
      workspaceId: newsletterId,
      publisherId,
      userId: "envelope-contact",
      logicalMessageId,
      recipients: ["subscriber@example.com"],
      from: "editor@example.com",
      tags: { messageId: logicalMessageId, userId: "envelope-contact" },
      espSelection: { accountId, mode: "pool", poolId },
      mailData: {
        from: { email: "editor@example.com", name: "Editor" },
        to: "subscriber@example.com",
        subject: "Envelope subject",
        html,
        headers: { "List-Unsubscribe": "<https://example.com/unsubscribe>" },
        customArgs: { templateId: "envelope-template" },
      },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from: "editor@example.com",
          to: "subscriber@example.com",
          body: html,
          subject: "Envelope subject",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    expect(result.isOk()).toBe(true);
    const status = await getNewsletterSendStatusByMessageId({
      workspaceId: newsletterId,
      messageId: logicalMessageId,
    });
    if (!status) throw new Error("Missing durable send");
    return status.sendId;
  }
  async function sendRow(id: string) {
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, id));
    return row!;
  }

  it("stores a provider-neutral v2 envelope and lets the adapter add provider fields at submit", async () => {
    const sendId = await enqueue();
    const row = await sendRow(sendId);
    const stored = JSON.parse(decrypt(row.encryptedPayload!)!) as EnvelopeV2 &
      Record<string, unknown>;
    expect(stored.version).toBe(2);
    expect(stored.newsletterSendId).toBe(sendId);
    expect(stored).not.toHaveProperty("lane");
    expect(stored).not.toHaveProperty("region");
    expect(stored.mailData).not.toHaveProperty("ipPoolName");
    expect(stored.mailData).not.toHaveProperty("customArgs");
    expect(stored.mailData.headers).toEqual({
      "List-Unsubscribe": "<https://example.com/unsubscribe>",
    });
    expect(stored.success.variant).not.toHaveProperty("provider");
    expect(stored.tags).toMatchObject({
      templateId: "envelope-template",
      workspaceId: newsletterId,
    });

    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith({
      apiKey: "restricted-key-envelope",
      region: "global",
      mailData: expect.objectContaining({
        to: "subscriber@example.com",
        ipPoolName: "physical-ip-envelope",
        customArgs: expect.objectContaining({
          templateId: "envelope-template",
          newsletterSendId: sendId,
        }),
        headers: {
          "List-Unsubscribe": "<https://example.com/unsubscribe>",
          "X-Message-ID": sendId,
        },
      }),
    });
    const sent = await sendRow(sendId);
    expect(sent.state).toBe("accepted");
    const [attempt] = await db()
      .select()
      .from(tables.newsletterSendAttempt)
      .where(eq(tables.newsletterSendAttempt.sendId, sendId));
    expect(attempt?.providerPoolName).toBe("physical-ip-envelope");
    expect(sent.providerMessageId).not.toContain(".");
    expect(projection).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          batch: [
            expect.objectContaining({
              properties: expect.objectContaining({
                variant: expect.objectContaining({
                  provider: { type: EmailProviderType.SendGrid },
                }),
              }),
            }),
          ],
        }),
      }),
      expect.anything(),
    );
  });

  it("decodes a queued v1 envelope and sends the baked SendGrid request without rewriting the row", async () => {
    const sendId = await enqueue();
    const row = await sendRow(sendId);
    const v2 = JSON.parse(decrypt(row.encryptedPayload!)!) as EnvelopeV2;
    const baked: MailDataRequired = {
      to: "subscriber@example.com",
      from: { email: "editor@example.com", name: "Editor" },
      subject: "Envelope subject",
      html: v2.mailData.html,
      headers: {
        "List-Unsubscribe": "<https://example.com/unsubscribe>",
        "X-Message-ID": sendId,
      },
      ipPoolName: "physical-ip-envelope",
      customArgs: { ...v2.tags, newsletterSendId: sendId },
    };
    const v1: EnvelopeV1 = {
      mailData: baked,
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          ...v2.success.variant,
          provider: { type: EmailProviderType.SendGrid },
        },
      },
      tags: v2.tags,
      recipients: v2.recipients,
      providerPoolName: "physical-ip-envelope",
      region: "global",
    };
    const payload = JSON.stringify(v1);
    await db()
      .update(tables.newsletterSend)
      .set({
        encryptedPayload: encrypt(payload),
        payloadHash: createHash("sha256").update(payload).digest("hex"),
      })
      .where(eq(tables.newsletterSend.id, sendId));
    const queued = await sendRow(sendId);

    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith({
      apiKey: "restricted-key-envelope",
      region: "global",
      mailData: {
        ...JSON.parse(payload).mailData,
        trackingSettings: perSendTracking(undefined),
      },
    });
    const sent = await sendRow(sendId);
    expect(sent.state).toBe("accepted");
    expect(sent.encryptedPayload).toEqual(queued.encryptedPayload);
    expect(projection).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          batch: [
            expect.objectContaining({
              properties: expect.objectContaining({
                variant: expect.objectContaining({
                  type: ChannelType.Email,
                  body: v2.success.variant.body,
                  provider: { type: EmailProviderType.SendGrid },
                }),
              }),
            }),
          ],
        }),
      }),
      expect.anything(),
    );
  });
});
