/** @group serial */
/* eslint-disable no-await-in-loop, no-underscore-dangle, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import { generateKeyPairSync, randomUUID } from "crypto";
import { and, asc, eq } from "drizzle-orm";
import { ok } from "neverthrow";

import {
  telnyxAccepted,
  telnyxDomainEvent,
  telnyxEvent,
  TelnyxTruckFixture,
  TelnyxWorld,
} from "../../test/telnyxFixture";
import * as batch from "../apps/batch";
import { db } from "../db";
import * as tables from "../db/publisherSchema";
import * as sendgrid from "../destinations/sendgrid";
import {
  deleteNewsletterDeliveryData,
  drainNewsletterSends,
  drainNewsletterWebhookReceipts,
  listHeldMailboxes,
  NewsletterDeliveryError,
  newsletterMailboxHash,
  receiveNewsletterWebhook,
  suppressHeldMailbox,
  sweepProviderReceiptPayloads,
} from "../newsletterDelivery";
import { decrypt, encrypt } from "../secrets";
import { upsertSubscriptionGroup } from "../subscriptionGroups";
import { ChannelType, InternalEventType, SubscriptionGroupType } from "../types";
import { previewRoute } from "./select";
import { putRoutingPolicy } from "./store";

jest.mock("axios");

jest.setTimeout(60_000);

describe("telnyx inbound callbacks", () => {
  const world = new TelnyxWorld();
  let sendMail: jest.SpyInstance;

  beforeEach(async () => {
    await world.create();
    sendMail = jest.spyOn(sendgrid, "sendMail").mockImplementation(() =>
      Promise.resolve(
        ok({
          statusCode: 202,
          body: {},
          headers: { "x-message-id": `${randomUUID()}.filter0` },
        }),
      ),
    );
  });
  afterEach(() => world.destroy());

  const route = (...accountIds: string[]) =>
    putRoutingPolicy({
      publisherId: world.publisherId,
      entries: accountIds.map((accountId) => ({
        accountId,
        lane: { mode: "automatic" as const },
      })),
      actor: "test",
    });

  async function acceptedSend(
    mailbox: string,
    subscriptionGroupId?: string,
    newsletterIndex = 0,
  ) {
    await route(world.telnyx.accountId);
    const providerMessageId = randomUUID();
    world.http.behaviors.set(world.telnyx.key, () =>
      telnyxAccepted(providerMessageId),
    );
    const sendId = await world.enqueue(newsletterIndex, mailbox, {
      subscriptionGroupId,
    });
    await drainNewsletterSends();
    expect(await world.sendRow(sendId)).toMatchObject({ state: "accepted" });
    return { sendId, providerMessageId };
  }

  const deliver = (
    event: unknown,
    truck: TelnyxTruckFixture = world.telnyx,
    options: Parameters<TelnyxWorld["signed"]>[2] = {},
  ) =>
    receiveNewsletterWebhook({
      connectionId: truck.connectionId,
      provider: "Telnyx",
      ...world.signed(truck, event, options),
    });
  const receipts = (connectionId: string) =>
    db()
      .select()
      .from(tables.newsletterWebhookReceipt)
      .where(eq(tables.newsletterWebhookReceipt.connectionId, connectionId))
      .orderBy(asc(tables.newsletterWebhookReceipt.receivedAt));
  const projected = (event: string) =>
    jest
      .mocked(batch.submitBatch)
      .mock.calls.flatMap(([call]) =>
        call.data.batch.map((item) => ({ item, context: call.data.context })),
      )
      .filter(({ item }) => "event" in item && item.event === event);
  const rejection = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(NewsletterDeliveryError);
    return (error as NewsletterDeliveryError).statusCode;
  };
  const blocks = (mailbox: string) =>
    db()
      .select()
      .from(tables.publisherSuppression)
      .where(
        eq(
          tables.publisherSuppression.mailboxHash,
          newsletterMailboxHash(mailbox),
        ),
      );
  const consent = (newsletterIndex = 0) =>
    db()
      .select()
      .from(tables.newsletterSuppression)
      .where(
        eq(
          tables.newsletterSuppression.newsletterId,
          world.newsletterIds[newsletterIndex]!,
        ),
      );

  describe("ingestion", () => {
    it("stores the signed callback encrypted, correlated by provider message id, with the negative flag and mailbox hash set at ingestion", async () => {
      const mailbox = "Reader@Example.com";
      const { sendId, providerMessageId } = await acceptedSend(mailbox);
      const complaint = telnyxEvent(
        "email.complained",
        providerMessageId,
        mailbox,
      );
      await deliver(complaint);
      const [row] = await receipts(world.telnyx.connectionId);
      expect(row).toMatchObject({
        eventId: complaint.data.id,
        sendId,
        negative: true,
        mailboxHash: newsletterMailboxHash(mailbox),
        processedAt: null,
      });
      expect(JSON.stringify(row!.encryptedPayload)).not.toContain(
        "example.com",
      );
      expect(JSON.parse(decrypt(row!.encryptedPayload!)!)).toEqual(complaint);
      const delivered = telnyxEvent(
        "email.delivered",
        providerMessageId,
        mailbox,
      );
      await deliver(delivered);
      expect(
        (await receipts(world.telnyx.connectionId)).find(
          (receipt) => receipt.eventId === delivered.data.id,
        ),
      ).toMatchObject({ negative: false });
    });

    it("keeps one receipt for a provider retry of the same event id", async () => {
      const { providerMessageId } = await acceptedSend("retry@example.com");
      const event = telnyxEvent(
        "email.delivered",
        providerMessageId,
        "retry@example.com",
      );
      await deliver(event);
      await deliver(event);
      expect(await receipts(world.telnyx.connectionId)).toHaveLength(1);
    });

    it.each([
      ["a tampered body", (body: string) => ({ body: `${body} ` })],
      [
        "a signature by another key",
        () => ({
          privateKey: generateKeyPairSync("ed25519").privateKey,
        }),
      ],
      [
        "a timestamp 301 seconds old",
        () => ({ timestamp: Math.floor(Date.now() / 1000) - 301 }),
      ],
      [
        "a timestamp 301 seconds ahead",
        () => ({ timestamp: Math.floor(Date.now() / 1000) + 301 }),
      ],
    ])("rejects %s with 401 and stores nothing", async (_name, tweak) => {
      const { providerMessageId } = await acceptedSend("reject@example.com");
      const raw = JSON.stringify(
        telnyxEvent(
          "email.complained",
          providerMessageId,
          "reject@example.com",
        ),
      );
      const { body, ...options } = tweak(raw) as {
        body?: string;
        timestamp?: number;
        privateKey?: ReturnType<typeof generateKeyPairSync>["privateKey"];
      };
      const signed = world.signed(world.telnyx, raw, options);
      expect(
        await rejection(
          receiveNewsletterWebhook({
            connectionId: world.telnyx.connectionId,
            provider: "Telnyx",
            ...signed,
            rawBody: body ? Buffer.from(body) : signed.rawBody,
          }),
        ),
      ).toBe(401);
      expect(await receipts(world.telnyx.connectionId)).toEqual([]);
    });

    it("accepts a callback at the edge of the replay window", async () => {
      const { providerMessageId } = await acceptedSend("edge@example.com");
      await deliver(
        telnyxEvent("email.delivered", providerMessageId, "edge@example.com"),
        world.telnyx,
        { timestamp: Math.floor(Date.now() / 1000) - 290 },
      );
      expect(await receipts(world.telnyx.connectionId)).toHaveLength(1);
    });

    it("rejects a signed body that is not a Telnyx event with 400", async () => {
      expect(await rejection(deliver("{"))).toBe(400);
      expect(await rejection(deliver({ meta: {} }))).toBe(400);
      expect(
        await rejection(
          deliver(
            telnyxEvent(
              "email.delivered",
              randomUUID(),
              "a@example.com",
              {},
              { id: "nope" },
            ),
          ),
        ),
      ).toBe(400);
      expect(await receipts(world.telnyx.connectionId)).toEqual([]);
    });

    it("refuses a connection without a stored key, an unknown connection and a connection of another provider", async () => {
      await db()
        .update(tables.sendingConnection)
        .set({ webhookKeys: [] })
        .where(eq(tables.sendingConnection.id, world.sandbox.connectionId));
      const event = telnyxEvent(
        "email.delivered",
        randomUUID(),
        "a@example.com",
      );
      expect(await rejection(deliver(event, world.sandbox))).toBe(401);
      expect(
        await rejection(
          receiveNewsletterWebhook({
            connectionId: randomUUID(),
            provider: "Telnyx",
            ...world.signed(world.telnyx, event),
          }),
        ),
      ).toBe(401);
      expect(
        await rejection(
          receiveNewsletterWebhook({
            connectionId: world.sendgrid.connectionId,
            provider: "Telnyx",
            ...world.signed(world.telnyx, event),
          }),
        ),
      ).toBe(401);
      expect(
        await rejection(
          receiveNewsletterWebhook({
            connectionId: world.telnyx.connectionId,
            ...world.signed(world.telnyx, event),
          }),
        ),
      ).toBe(401);
    });
  });

  describe("event effects", () => {
    it("writes a publisher complaint suppression and projects a native complaint attributed to the stored send", async () => {
      const mailbox = "complaint@example.com";
      const { sendId, providerMessageId } = await acceptedSend(mailbox);
      const event = telnyxEvent("email.complained", providerMessageId, mailbox);
      await deliver(event);
      await drainNewsletterWebhookReceipts();
      expect(await blocks(mailbox)).toMatchObject([
        { reason: "complaint", active: true, sourceEventId: event.data.id },
      ]);
      const [spam] = projected(InternalEventType.EmailMarkedSpam);
      expect(spam!.context).toMatchObject({ provider: "Telnyx" });
      expect(spam!.item).toMatchObject({
        properties: {
          newsletterSendId: sendId,
          sendingAccountId: world.telnyx.accountId,
          connectionId: world.telnyx.connectionId,
          senderDomain: "example.com",
          providerMessageId,
        },
      });
      expect(
        (await receipts(world.telnyx.connectionId))[0]!.processedAt,
      ).not.toBeNull();
    });

    it("writes invalid_mailbox for a hard bounce on a missing mailbox and nothing for a policy bounce", async () => {
      const bounced = await acceptedSend("gone@example.com");
      await deliver(
        telnyxEvent(
          "email.bounced",
          bounced.providerMessageId,
          "gone@example.com",
          {
            error_evidence: { code: "30001", enhanced_code: "5.1.1" },
          },
        ),
      );
      const policy = await acceptedSend("policy@example.com");
      await deliver(
        telnyxEvent(
          "email.bounced",
          policy.providerMessageId,
          "policy@example.com",
          {
            error_evidence: { code: "30001", enhanced_code: "5.7.1" },
          },
        ),
      );
      await drainNewsletterWebhookReceipts();
      expect(await blocks("gone@example.com")).toMatchObject([
        { reason: "invalid_mailbox" },
      ]);
      expect(await blocks("policy@example.com")).toEqual([]);
      expect(projected(InternalEventType.EmailBounced)).toHaveLength(2);
    });

    it("applies an unsubscribe to the stored subscription group and to newsletter consent for the mailbox and the contact", async () => {
      const mailbox = "unsub@example.com";
      const created = (
        await upsertSubscriptionGroup({
          workspaceId: world.newsletterIds[0]!,
          name: randomUUID(),
          type: SubscriptionGroupType.OptOut,
          channel: ChannelType.Email,
        })
      )._unsafeUnwrap();
      const group = created.id;
      const { providerMessageId } = await acceptedSend(mailbox, group);
      const occurredAt = new Date(Date.now() - 5000).toISOString();
      await deliver(
        telnyxEvent(
          "email.unsubscribed",
          providerMessageId,
          mailbox,
          {},
          { occurredAt },
        ),
      );
      await drainNewsletterWebhookReceipts();
      const [change] = projected(InternalEventType.SubscriptionChange);
      expect(change!.item).toMatchObject({
        userId: `contact-${mailbox}`,
        timestamp: occurredAt,
        properties: {
          subscriptionId: group,
          action: "Unsubscribe",
          sendingAccountId: world.telnyx.accountId,
        },
      });
      const rows = await consent();
      expect(rows.map((row) => [row.kind, row.active]).sort()).toEqual([
        ["contact", true],
        ["mailbox", true],
      ]);
      expect(
        rows.every((row) => row.occurredAt.toISOString() === occurredAt),
      ).toBe(true);
      expect(await blocks(mailbox)).toEqual([]);
    });

    it("keeps consent when the send carries no subscription group, without a native event", async () => {
      const mailbox = "nogroup@example.com";
      const { providerMessageId } = await acceptedSend(mailbox);
      await deliver(
        telnyxEvent("email.unsubscribed", providerMessageId, mailbox),
      );
      await drainNewsletterWebhookReceipts();
      expect(await consent()).toHaveLength(2);
      expect(projected(InternalEventType.SubscriptionChange)).toEqual([]);
    });

    it("leaves a delivered callback as a native delivered event and moves an unknown send to accepted", async () => {
      const mailbox = "delivered@example.com";
      const { sendId, providerMessageId } = await acceptedSend(mailbox);
      await db()
        .update(tables.newsletterSend)
        .set({ state: "unknown" })
        .where(eq(tables.newsletterSend.id, sendId));
      await deliver(telnyxEvent("email.delivered", providerMessageId, mailbox));
      await drainNewsletterWebhookReceipts();
      expect(await world.sendRow(sendId)).toMatchObject({ state: "accepted" });
      expect(projected(InternalEventType.EmailDelivered)).toHaveLength(1);
    });

    it("projects provider clicks and keeps opens and deferrals raw only", async () => {
      const mailbox = "raw@example.com";
      const { providerMessageId } = await acceptedSend(mailbox);
      for (const type of ["email.opened", "email.clicked", "email.deferred"])
        await deliver(
          telnyxEvent(type, providerMessageId, mailbox, {
            url: "https://example.com",
          }),
        );
      await drainNewsletterWebhookReceipts();
      expect(projected(InternalEventType.EmailOpened)).toEqual([]);
      const clicks = projected(InternalEventType.EmailClicked);
      expect(clicks).toHaveLength(1);
      expect(clicks[0]!.item).toMatchObject({
        properties: { url: "https://example.com" },
      });
      expect(
        (await receipts(world.telnyx.connectionId)).every(
          (receipt) => receipt.processedAt,
        ),
      ).toBe(true);
    });

    it("retains a callback for a copy recipient as raw evidence without side effects", async () => {
      const { providerMessageId } = await acceptedSend("primary@example.com");
      await deliver(
        telnyxEvent(
          "email.complained",
          providerMessageId,
          "primary@example.com",
          {
            to: undefined,
            cc: { email: "primary@example.com" },
          },
        ),
      );
      await drainNewsletterWebhookReceipts();
      const [row] = await receipts(world.telnyx.connectionId);
      expect(row).toMatchObject({ mailboxHash: null, negative: false });
      expect(row!.processedAt).not.toBeNull();
      expect(await blocks("primary@example.com")).toEqual([]);
    });

    it("correlates a callback that arrived before the send was accepted", async () => {
      const mailbox = "early@example.com";
      await route(world.telnyx.accountId);
      const providerMessageId = randomUUID();
      world.http.behaviors.set(world.telnyx.key, () =>
        telnyxAccepted(providerMessageId),
      );
      await deliver(telnyxEvent("email.delivered", providerMessageId, mailbox));
      await drainNewsletterWebhookReceipts();
      let [row] = await receipts(world.telnyx.connectionId);
      expect(row).toMatchObject({ sendId: null, processedAt: null });
      const sendId = await world.enqueue(0, mailbox);
      await drainNewsletterSends();
      await db()
        .update(tables.newsletterWebhookReceipt)
        .set({ nextAttemptAt: new Date(0) });
      await drainNewsletterWebhookReceipts();
      [row] = await receipts(world.telnyx.connectionId);
      expect(row).toMatchObject({ sendId });
      expect(row!.processedAt).not.toBeNull();
      expect(projected(InternalEventType.EmailDelivered)).toHaveLength(1);
    });
  });

  describe("consent and held mailboxes", () => {
    it("blocks a queued send for the same mailbox on the other truck until the Telnyx unsubscribe is processed, then suppresses it", async () => {
      const mailbox = "fence@example.com";
      const { providerMessageId } = await acceptedSend(mailbox);
      await route(world.sendgrid.accountId, world.telnyx.accountId);
      const queued = await world.enqueue(0, mailbox);
      await deliver(
        telnyxEvent("email.unsubscribed", providerMessageId, mailbox),
      );

      await drainNewsletterSends();
      expect(await world.sendRow(queued)).toMatchObject({
        state: "queued",
        error: "Pending negative consent receipt",
        attempts: 0,
      });
      expect(await world.attempts(queued)).toEqual([]);
      expect(sendMail).not.toHaveBeenCalled();

      await drainNewsletterWebhookReceipts();
      await world.due(queued);
      await drainNewsletterSends();
      expect(await world.sendRow(queued)).toMatchObject({
        state: "suppressed",
      });
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("fences on a complaint receipt for a send that never correlated and lists it as a held mailbox", async () => {
      const mailbox = "held@example.com";
      await deliver(telnyxEvent("email.complained", randomUUID(), mailbox));
      await route(world.sendgrid.accountId);
      const queued = await world.enqueue(0, mailbox);
      await drainNewsletterSends();
      expect(await world.sendRow(queued)).toMatchObject({
        state: "queued",
        error: "Pending negative consent receipt",
      });
      const held = await listHeldMailboxes(world.publisherId);
      expect(held).toMatchObject([
        {
          mailbox: "h***@example.com",
          reason: "complaint",
          status: "unmatched",
        },
      ]);
      await suppressHeldMailbox({
        publisherId: world.publisherId,
        receiptId: held[0]!.receiptId,
        actor: "test-operator",
      });
      expect(await blocks(mailbox)).toMatchObject([{ reason: "manual" }]);
      await world.due(queued);
      await drainNewsletterSends();
      expect(await world.sendRow(queued)).toMatchObject({
        state: "suppressed",
      });
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("discards a callback for an erased contact and writes nothing from it", async () => {
      const mailbox = "erased@example.com";
      const { providerMessageId } = await acceptedSend(mailbox);
      await deleteNewsletterDeliveryData({
        workspaceId: world.newsletterIds[0]!,
        userIds: [`contact-${mailbox}`],
      });
      await deliver(
        telnyxEvent("email.complained", providerMessageId, mailbox),
      );
      const [row] = await receipts(world.telnyx.connectionId);
      expect(row!.encryptedPayload).toBeNull();
      expect(row!.processedAt).not.toBeNull();
      await drainNewsletterWebhookReceipts();
      expect(await blocks(mailbox)).toEqual([]);
      expect(projected(InternalEventType.EmailMarkedSpam)).toEqual([]);
    });
  });

  describe("connection isolation", () => {
    it("never lets a callback on one connection act on another connection's send", async () => {
      const mailbox = "isolated@example.com";
      const { sendId, providerMessageId } = await acceptedSend(mailbox);
      await deliver(
        telnyxEvent("email.complained", providerMessageId, mailbox),
        world.sandbox,
      );
      await drainNewsletterWebhookReceipts();
      const [row] = await receipts(world.sandbox.connectionId);
      expect(row).toMatchObject({ sendId: null, processedAt: null });
      expect(await blocks(mailbox)).toEqual([]);
      expect(await world.sendRow(sendId)).toMatchObject({ state: "accepted" });
      expect(projected(InternalEventType.EmailMarkedSpam)).toEqual([]);
    });

    it("rejects a callback signed with another connection's key", async () => {
      const event = telnyxEvent(
        "email.delivered",
        randomUUID(),
        "a@example.com",
      );
      expect(
        await rejection(
          receiveNewsletterWebhook({
            connectionId: world.sandbox.connectionId,
            provider: "Telnyx",
            ...world.signed(world.telnyx, event),
          }),
        ),
      ).toBe(401);
    });
  });

  describe("domain lifecycle events", () => {
    const domainHealth = async () =>
      (
        await db()
          .select()
          .from(tables.sendingTruckHealth)
          .where(
            and(
              eq(tables.sendingTruckHealth.accountId, world.telnyx.accountId),
              eq(tables.sendingTruckHealth.scopeKind, "domain"),
              eq(tables.sendingTruckHealth.scopeKey, "example.com"),
            ),
          )
      )[0];
    const lifecycle = (type: string, occurredAt: string) =>
      deliver(telnyxDomainEvent(type, "Example.com", occurredAt));

    it("suspends and recovers the sender domain from lifecycle events, ignoring an older event that arrives late", async () => {
      await route(world.telnyx.accountId);
      const base = Date.now();
      await lifecycle(
        "email_domain.suspended",
        new Date(base - 2000).toISOString(),
      );
      await drainNewsletterWebhookReceipts();
      expect(await domainHealth()).toMatchObject({
        state: "suspended",
        lastFaultClass: "domain_suspended",
      });
      const preview = await previewRoute({
        publisherId: world.publisherId,
        newsletterId: world.newsletterIds[0]!,
        senderDomain: "example.com",
      });
      expect(preview.candidates[0]).toMatchObject({
        available: false,
        reason: "suspended",
      });

      await lifecycle(
        "email_domain.verified",
        new Date(base - 5000).toISOString(),
      );
      await drainNewsletterWebhookReceipts();
      expect(await domainHealth()).toMatchObject({ state: "suspended" });

      await lifecycle(
        "email_domain.verified",
        new Date(base - 1000).toISOString(),
      );
      await drainNewsletterWebhookReceipts();
      expect(await domainHealth()).toMatchObject({
        state: "ok",
        lastFaultClass: "domain_verified",
      });
      expect(
        (await receipts(world.telnyx.connectionId)).every(
          (receipt) => receipt.processedAt,
        ),
      ).toBe(true);
    });

    it("blocks a degraded domain until it is verified again", async () => {
      await lifecycle(
        "email_domain.degraded",
        new Date(Date.now() - 1000).toISOString(),
      );
      await drainNewsletterWebhookReceipts();
      expect(await domainHealth()).toMatchObject({
        state: "suspended",
        lastFaultClass: "domain_degraded",
      });
    });

    it("does not clear an open circuit on a verified event", async () => {
      await db()
        .insert(tables.sendingTruckHealth)
        .values({
          accountId: world.telnyx.accountId,
          scopeKind: "domain",
          scopeKey: "example.com",
          state: "open",
          openUntil: new Date(Date.now() + 600_000),
        });
      await lifecycle("email_domain.verified", new Date().toISOString());
      await drainNewsletterWebhookReceipts();
      expect(await domainHealth()).toMatchObject({ state: "open" });
    });
  });

  describe("retention", () => {
    it("nulls processed Telnyx payloads after the retention window and keeps the row, leaving everything else alone", async () => {
      const old = new Date(Date.now() - 31 * 86_400_000);
      const row = (
        connectionId: string,
        processed: boolean,
        receivedAt: Date,
      ) => ({
        connectionId,
        eventId: randomUUID(),
        mailboxHash: "hash",
        encryptedPayload: encrypt('{"data":{}}'),
        receivedAt,
        processedAt: processed ? new Date() : null,
      });
      const inserted = await db()
        .insert(tables.newsletterWebhookReceipt)
        .values([
          row(world.telnyx.connectionId, true, old),
          row(world.telnyx.connectionId, false, old),
          row(world.telnyx.connectionId, true, new Date()),
          row(world.sendgrid.connectionId, true, old),
        ])
        .returning();
      await sweepProviderReceiptPayloads();
      const after = await db()
        .select()
        .from(tables.newsletterWebhookReceipt)
        .where(
          eq(
            tables.newsletterWebhookReceipt.connectionId,
            world.telnyx.connectionId,
          ),
        );
      const byId = new Map(after.map((entry) => [entry.id, entry]));
      expect(byId.get(inserted[0]!.id)!.encryptedPayload).toBeNull();
      expect(byId.get(inserted[1]!.id)!.encryptedPayload).not.toBeNull();
      expect(byId.get(inserted[2]!.id)!.encryptedPayload).not.toBeNull();
      const [other] = await db()
        .select()
        .from(tables.newsletterWebhookReceipt)
        .where(eq(tables.newsletterWebhookReceipt.id, inserted[3]!.id));
      expect(other!.encryptedPayload).not.toBeNull();
    });
  });
});
