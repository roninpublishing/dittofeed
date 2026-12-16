/** @group serial */
/* eslint-disable no-await-in-loop, no-underscore-dangle, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-enum-comparison, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import ResponseError from "@sendgrid/helpers/classes/response-error";
import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import { err, ok } from "neverthrow";

import {
  telnyxAccepted,
  telnyxError,
  TelnyxWorld,
} from "../../test/telnyxFixture";
import * as batch from "../apps/batch";
import { db } from "../db";
import * as tables from "../db/publisherSchema";
import * as sendgrid from "../destinations/sendgrid";
import {
  drainNewsletterSends,
  newsletterMailboxHash,
} from "../newsletterDelivery";
import * as infrastructure from "../newsletterInfrastructure";
import { encrypt } from "../secrets";
import {
  clearTelnyxLiveInspections,
  TELNYX_REQUIRED_EVENTS,
} from "../sendingAdapters/telnyxInspect";
import { InternalEventType } from "../types";
import { getFleet } from "./fleet";
import { previewRoute } from "./select";
import { putRoutingPolicy } from "./store";

jest.mock("axios");

const refuseSendgrid = (code: number) =>
  Promise.resolve(err(Object.assign(new ResponseError("refused"), { code })));
const acceptSendgrid = () =>
  Promise.resolve(
    ok({
      statusCode: 202,
      body: {},
      headers: { "x-message-id": `${randomUUID()}.filter0` },
    }),
  );

jest.setTimeout(60_000);

describe("telnyx as a truck type", () => {
  const world = new TelnyxWorld();
  let sendMail: jest.SpyInstance;

  beforeEach(async () => {
    await world.create();
    sendMail = jest
      .spyOn(sendgrid, "sendMail")
      .mockImplementation(acceptSendgrid);
  });
  afterEach(() => world.destroy());

  const entry = (accountId: string) => ({
    accountId,
    lane: { mode: "automatic" as const },
  });
  const route = (...accountIds: string[]) =>
    putRoutingPolicy({
      publisherId: world.publisherId,
      entries: accountIds.map(entry),
      actor: "test",
    });
  async function health(accountId: string, domain: string | null = null) {
    const [row] = await db()
      .select()
      .from(tables.sendingTruckHealth)
      .where(
        and(
          eq(tables.sendingTruckHealth.accountId, accountId),
          eq(
            tables.sendingTruckHealth.scopeKind,
            domain ? "domain" : "account",
          ),
          eq(tables.sendingTruckHealth.scopeKey, domain ?? ""),
        ),
      );
    return row;
  }
  const nextMidnight = () => {
    const now = new Date();
    return Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
    );
  };

  describe("failover between a SendGrid truck and a Telnyx truck", () => {
    it.each([
      [429, "10011", "refused_truck"],
      [401, "10006", "refused_truck"],
    ] as const)(
      "moves a Telnyx %s to the SendGrid truck and keeps the Telnyx truck out until it recovers",
      async (status, code, failoverClass) => {
        await route(world.sendgrid.accountId, world.telnyx.accountId);
        const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
        world.http.behaviors.set(world.telnyx.key, () =>
          telnyxError(status, code),
        );
        const sendId = await world.enqueue(0, mailbox);
        await drainNewsletterSends();

        expect(await world.sendRow(sendId)).toMatchObject({
          state: "queued",
          accountId: null,
        });
        const [refused] = await world.attempts(sendId);
        expect(refused).toMatchObject({
          accountId: world.telnyx.accountId,
          provider: "Telnyx",
          state: "refused",
          failoverClass,
          providerStatus: status,
          providerCode: code,
        });
        const deferral = (await health(world.telnyx.accountId))!.deferUntil!;
        if (status === 429) expect(deferral.getTime()).toBe(nextMidnight());
        else expect(deferral.getTime()).toBeGreaterThan(Date.now());

        await drainNewsletterSends();
        expect(await world.sendRow(sendId)).toMatchObject({
          state: "accepted",
          accountId: world.sendgrid.accountId,
        });
        expect(
          (await world.attempts(sendId)).map((row) => [
            row.provider,
            row.state,
          ]),
        ).toEqual([
          ["Telnyx", "refused"],
          ["SendGrid", "accepted"],
        ]);
        expect(world.http.posts()).toHaveLength(1);
        expect(sendMail).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      [429, "rate_limited"],
      [401, "refused_truck"],
    ] as const)(
      "moves a SendGrid %s to the Telnyx truck, which accepts under the attempt id and projects a Telnyx accepted event",
      async (status, failoverClass) => {
        await route(world.sendgrid.accountId, world.telnyx.accountId);
        const mailbox = await world.mailboxPreferring(world.sendgrid.accountId);
        sendMail.mockImplementation(() => refuseSendgrid(status));
        const messageId = randomUUID();
        world.http.behaviors.set(world.telnyx.key, () =>
          telnyxAccepted(messageId),
        );
        const sendId = await world.enqueue(0, mailbox);
        await drainNewsletterSends();
        await drainNewsletterSends();

        const [first, second] = await world.attempts(sendId);
        expect(first).toMatchObject({
          provider: "SendGrid",
          state: "refused",
          failoverClass,
        });
        expect(second).toMatchObject({
          provider: "Telnyx",
          accountId: world.telnyx.accountId,
          state: "accepted",
          providerMessageId: messageId,
        });
        expect(await world.sendRow(sendId)).toMatchObject({
          state: "accepted",
          accountId: world.telnyx.accountId,
          connectionId: world.telnyx.connectionId,
          providerMessageId: messageId,
        });
        const [post] = world.http.posts();
        expect(post!.idempotencyKey).toBe(second!.id);
        expect(JSON.parse(post!.data!)).toMatchObject({
          metadata: { newsletterSendId: sendId },
          tracking_settings: { open_tracking: false, click_tracking: false },
        });
        const sent = jest
          .mocked(batch.submitBatch)
          .mock.calls.flatMap(([call]) => call.data.batch)
          .find(
            (item) =>
              "event" in item && item.event === InternalEventType.MessageSent,
          );
        expect(sent).toMatchObject({
          properties: {
            newsletterSendId: sendId,
            sendingAccountId: world.telnyx.accountId,
            providerMessageId: messageId,
            variant: { provider: { type: "Telnyx", messageId } },
          },
        });
      },
    );

    it("moves a message the Telnyx truck cannot carry to the SendGrid truck without calling Telnyx", async () => {
      await route(world.sendgrid.accountId, world.telnyx.accountId);
      const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
      const sendId = await world.enqueue(0, mailbox, {
        html: `<p>${"x".repeat(1_100_000)}</p>`,
      });
      await drainNewsletterSends();
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "accepted",
        accountId: world.sendgrid.accountId,
      });
      expect(world.http.posts()).toEqual([]);
      const [only] = await world.attempts(sendId);
      expect(
        (
          only!.routeDecision!.candidates as {
            accountId: string;
            result: string;
          }[]
        ).find((candidate) => candidate.accountId === world.telnyx.accountId)
          ?.result,
      ).toBe("message_unsupported");
    });
  });

  describe("sandbox accounts", () => {
    it("never routes a sandbox truck and shows the reason in the preview and the fleet", async () => {
      await route(world.sandbox.accountId, world.sendgrid.accountId);
      const preview = await previewRoute({
        publisherId: world.publisherId,
        newsletterId: world.newsletterIds[0]!,
        mailboxHash: newsletterMailboxHash("any@example.com"),
      });
      expect(
        preview.candidates.find(
          (candidate) => candidate.accountId === world.sandbox.accountId,
        ),
      ).toMatchObject({
        provider: "Telnyx",
        available: false,
        reason: "sandbox",
      });
      for (const mailbox of [
        "a@example.com",
        "b@example.com",
        "c@example.com",
      ]) {
        const sendId = await world.enqueue(0, mailbox);
        await drainNewsletterSends();
        expect(await world.sendRow(sendId)).toMatchObject({
          state: "accepted",
          accountId: world.sendgrid.accountId,
        });
      }
      expect(world.http.calls).toEqual([]);
      const fleet = await getFleet(world.publisherId);
      expect(
        fleet.trucks.map((truck) => [truck.provider, truck.sandbox]).sort(),
      ).toEqual([
        ["SendGrid", false],
        ["Telnyx", false],
        ["Telnyx", true],
      ]);
    });

    it("waits with no attempt when the sandbox truck is the only route", async () => {
      await route(world.sandbox.accountId);
      const sendId = await world.enqueue(0, "only@example.com");
      await drainNewsletterSends();
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "queued",
        error: "No available route",
        attempts: 0,
      });
      expect(await world.attempts(sendId)).toEqual([]);
      expect(world.http.calls).toEqual([]);
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("treats a Telnyx truck without an explicit sandbox setting as sandbox", async () => {
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ providerConfig: {} })
        .where(eq(tables.publisherSendgridAccount.id, world.telnyx.accountId));
      await route(world.telnyx.accountId);
      const preview = await previewRoute({
        publisherId: world.publisherId,
        newsletterId: world.newsletterIds[0]!,
      });
      expect(preview.candidates[0]).toMatchObject({ reason: "sandbox" });
    });
  });

  describe("same truck replay of unknown acceptance", () => {
    const messageId = randomUUID();
    async function unknownSend() {
      await route(world.telnyx.accountId, world.sendgrid.accountId);
      let posts = 0;
      world.http.behaviors.set(world.telnyx.key, (call) => {
        if (call.method === "GET") return { status: 200, data: { data: [] } };
        posts += 1;
        return posts === 1
          ? new Error("socket hang up")
          : telnyxAccepted(messageId);
      });
      const target = await world.mailboxPreferring(world.telnyx.accountId);
      const sendId = await world.enqueue(0, target);
      await drainNewsletterSends();
      return { sendId, mailbox: target };
    }

    it("replays on the same attempt id with identical bytes, never moves to another truck and never counts as a fault", async () => {
      const { sendId } = await unknownSend();
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "unknown",
        accountId: world.telnyx.accountId,
      });
      const [first] = await world.attempts(sendId);
      expect(first).toMatchObject({ state: "unknown", provider: "Telnyx" });
      expect(await health(world.telnyx.accountId)).toMatchObject({
        consecutiveFaults: 0,
        lastFaultClass: null,
        deferUntil: null,
      });

      await drainNewsletterSends();
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "accepted",
        accountId: world.telnyx.accountId,
        providerMessageId: messageId,
      });
      const attempts = await world.attempts(sendId);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        id: first!.id,
        state: "accepted",
        providerMessageId: messageId,
      });
      const posts = world.http.posts();
      expect(posts).toHaveLength(2);
      expect(posts.map((post) => post.idempotencyKey)).toEqual([
        first!.id,
        first!.id,
      ]);
      expect(posts[1]!.data).toBe(posts[0]!.data);
      expect(sendMail).not.toHaveBeenCalled();
      const record = await health(world.telnyx.accountId);
      expect(record?.consecutiveFaults ?? 0).toBe(0);
      expect(record?.lastFaultClass ?? null).toBeNull();
    });

    it("looks the message up first and accepts it without posting again when Telnyx has it", async () => {
      await route(world.telnyx.accountId);
      let posts = 0;
      world.http.behaviors.set(world.telnyx.key, (call) => {
        if (call.method === "POST") {
          posts += 1;
          return new Error("socket hang up");
        }
        const sendId = String(call.params?.["filter[metadata]"]).split("=")[1];
        return {
          status: 200,
          data: {
            data: [
              {
                id: messageId,
                status: "queued",
                metadata: { newsletterSendId: sendId },
              },
            ],
          },
        };
      });
      const sendId = await world.enqueue(0, "found@example.com");
      await drainNewsletterSends();
      await drainNewsletterSends();
      expect(posts).toBe(1);
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "accepted",
        providerMessageId: messageId,
      });
      expect(await world.attempts(sendId)).toMatchObject([
        { state: "accepted", providerCode: "reconciled" },
      ]);
    });

    it("keeps a replay that Telnyx reports in flight unknown and retries it later on the same key", async () => {
      await route(world.telnyx.accountId);
      const script = [
        new Error("down"),
        telnyxError(409, "10036"),
        telnyxAccepted(messageId),
      ];
      world.http.behaviors.set(world.telnyx.key, (call) =>
        call.method === "GET"
          ? { status: 200, data: { data: [] } }
          : script.shift()!,
      );
      const sendId = await world.enqueue(0, "inflight@example.com");
      await drainNewsletterSends();
      await drainNewsletterSends();
      const stalled = await world.sendRow(sendId);
      expect(stalled).toMatchObject({ state: "unknown" });
      expect(stalled.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
      expect((await world.attempts(sendId))[0]).toMatchObject({
        state: "unknown",
        providerCode: "in_flight",
      });
      await world.due(sendId);
      await drainNewsletterSends();
      expect(await world.sendRow(sendId)).toMatchObject({ state: "accepted" });
      expect(
        new Set(world.http.posts().map((post) => post.idempotencyKey)).size,
      ).toBe(1);
    });

    it("defers a replay refused with a daily limit on the same truck instead of rerouting", async () => {
      await route(world.telnyx.accountId, world.sendgrid.accountId);
      const script = [new Error("down"), telnyxError(429, "10011")];
      world.http.behaviors.set(world.telnyx.key, (call) =>
        call.method === "GET"
          ? { status: 200, data: { data: [] } }
          : script.shift()!,
      );
      const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
      const sendId = await world.enqueue(0, mailbox);
      await drainNewsletterSends();
      await drainNewsletterSends();
      const row = await world.sendRow(sendId);
      expect(row).toMatchObject({
        state: "unknown",
        accountId: world.telnyx.accountId,
      });
      expect(row.nextAttemptAt.getTime()).toBe(nextMidnight());
      expect(await world.attempts(sendId)).toHaveLength(1);
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("never replays an attempt whose key was reused for a different body and only looks it up", async () => {
      await route(world.telnyx.accountId);
      const script = [new Error("down"), telnyxError(422, "10027")];
      world.http.behaviors.set(world.telnyx.key, (call) =>
        call.method === "GET"
          ? { status: 200, data: { data: [] } }
          : script.shift()!,
      );
      const sendId = await world.enqueue(0, "conflict@example.com");
      await drainNewsletterSends();
      await drainNewsletterSends();
      expect((await world.attempts(sendId))[0]).toMatchObject({
        state: "unknown",
        providerCode: "idempotency_conflict",
      });
      await world.due(sendId);
      await drainNewsletterSends();
      expect(world.http.posts()).toHaveLength(2);
      expect(await world.sendRow(sendId)).toMatchObject({ state: "unknown" });
    });

    it("stops replaying after the 24 hour key window and stops looking after 72 hours", async () => {
      const { sendId } = await unknownSend();
      await db()
        .update(tables.newsletterSendAttempt)
        .set({ startedAt: new Date(Date.now() - 25 * 3_600_000) })
        .where(eq(tables.newsletterSendAttempt.sendId, sendId));
      await drainNewsletterSends();
      expect(world.http.posts()).toHaveLength(1);
      expect(world.http.calls.some((call) => call.method === "GET")).toBe(true);
      expect(await world.sendRow(sendId)).toMatchObject({ state: "unknown" });

      world.http.calls.length = 0;
      await db()
        .update(tables.newsletterSendAttempt)
        .set({ startedAt: new Date(Date.now() - 73 * 3_600_000) })
        .where(eq(tables.newsletterSendAttempt.sendId, sendId));
      await world.due(sendId);
      await drainNewsletterSends();
      expect(world.http.calls).toEqual([]);
    });

    it("does not replay a message whose contact was suppressed meanwhile", async () => {
      const { sendId, mailbox } = await unknownSend();
      await db()
        .insert(tables.publisherSuppression)
        .values({
          publisherId: world.publisherId,
          mailboxHash: newsletterMailboxHash(mailbox),
          encryptedMailbox: encrypt(mailbox),
          reason: "manual",
        });
      await drainNewsletterSends();
      expect(world.http.posts()).toHaveLength(1);
      expect(await world.sendRow(sendId)).toMatchObject({ state: "unknown" });
    });

    it("leaves an unknown SendGrid send alone, however often the queue drains", async () => {
      await route(world.sendgrid.accountId);
      sendMail.mockImplementation(() => refuseSendgrid(500));
      const sendId = await world.enqueue(0, "sendgrid-unknown@example.com");
      for (let i = 0; i < 3; i++) {
        await world.due(sendId);
        await drainNewsletterSends();
      }
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "unknown",
        accountId: world.sendgrid.accountId,
      });
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(world.http.calls).toEqual([]);
    });
  });

  describe("message outcomes", () => {
    it.each([
      ["hard_bounce", "invalid_mailbox"],
      ["spam_complaint", "complaint"],
    ] as const)(
      "ends a %s suppression as suppressed, writes the publisher block and never fails over",
      async (reason, stored) => {
        await route(world.telnyx.accountId, world.sendgrid.accountId);
        const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
        world.http.behaviors.set(world.telnyx.key, () => ({
          ...telnyxError(422, "recipient_suppressed"),
          data: {
            errors: [{ code: "recipient_suppressed", detail: "" }],
            suppressed: [
              { to: mailbox, reason, scope: "global", override_allowed: false },
            ],
          },
        }));
        const sendId = await world.enqueue(0, mailbox);
        await drainNewsletterSends();
        expect(await world.sendRow(sendId)).toMatchObject({
          state: "suppressed",
          error: "Recipient suppressed by provider",
        });
        expect(await world.attempts(sendId)).toMatchObject([
          { state: "rejected", providerCode: "recipient_suppressed" },
        ]);
        const blocks = await db()
          .select()
          .from(tables.publisherSuppression)
          .where(
            eq(
              tables.publisherSuppression.mailboxHash,
              newsletterMailboxHash(mailbox),
            ),
          );
        expect(blocks).toMatchObject([{ reason: stored, active: true }]);
        expect(sendMail).not.toHaveBeenCalled();
      },
    );

    it("turns a provider unsubscribe suppression into newsletter consent for the mailbox and the contact", async () => {
      await route(world.telnyx.accountId);
      const mailbox = "unsub@example.com";
      world.http.behaviors.set(world.telnyx.key, () => ({
        status: 422,
        data: {
          errors: [{ code: "recipient_suppressed", detail: "" }],
          suppressed: [{ to: mailbox, reason: "unsubscribe" }],
        },
      }));
      const sendId = await world.enqueue(0, mailbox);
      await drainNewsletterSends();
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "suppressed",
      });
      const consent = await db()
        .select()
        .from(tables.newsletterSuppression)
        .where(
          eq(
            tables.newsletterSuppression.newsletterId,
            world.newsletterIds[0]!,
          ),
        );
      expect(consent.map((row) => [row.kind, row.active]).sort()).toEqual([
        ["contact", true],
        ["mailbox", true],
      ]);
      expect(
        await db()
          .select()
          .from(tables.publisherSuppression)
          .where(
            eq(tables.publisherSuppression.publisherId, world.publisherId),
          ),
      ).toEqual([]);
    });

    it.each([400, 413, 422])(
      "ends a %s as rejected without failover",
      async (status) => {
        await route(world.telnyx.accountId, world.sendgrid.accountId);
        const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
        world.http.behaviors.set(world.telnyx.key, () =>
          telnyxError(status, "10015"),
        );
        const sendId = await world.enqueue(0, mailbox);
        await drainNewsletterSends();
        expect(await world.sendRow(sendId)).toMatchObject({
          state: "rejected",
        });
        expect(sendMail).not.toHaveBeenCalled();
      },
    );
  });

  describe("health signals", () => {
    it("marks a domain degraded on the reputation warning header and clears it on a later clean accept", async () => {
      await route(world.telnyx.accountId);
      world.http.behaviors.set(world.telnyx.key, () =>
        telnyxAccepted(randomUUID(), "queued", {
          "x-telnyx-reputation-warning": "warn",
        }),
      );
      await world.enqueue(0, "warn@example.com");
      await drainNewsletterSends();
      expect(await health(world.telnyx.accountId, "example.com")).toMatchObject(
        {
          state: "degraded",
          lastFaultClass: "reputation_warning",
        },
      );
      world.http.behaviors.set(world.telnyx.key, () => telnyxAccepted());
      await world.enqueue(0, "clean@example.com");
      await drainNewsletterSends();
      expect(await health(world.telnyx.accountId, "example.com")).toMatchObject(
        {
          state: "ok",
        },
      );
    });

    it("opens the domain until the next UTC midnight on reputation suspension and routes around it", async () => {
      await route(world.telnyx.accountId, world.sendgrid.accountId);
      const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
      world.http.behaviors.set(world.telnyx.key, () =>
        telnyxError(429, "reputation_suspended"),
      );
      const sendId = await world.enqueue(0, mailbox);
      await drainNewsletterSends();
      expect(await health(world.telnyx.accountId, "example.com")).toMatchObject(
        {
          state: "open",
          lastFaultCode: "reputation_suspended",
        },
      );
      expect(
        (await health(
          world.telnyx.accountId,
          "example.com",
        ))!.openUntil!.getTime(),
      ).toBe(nextMidnight());
      expect(await health(world.telnyx.accountId)).toMatchObject({
        consecutiveFaults: 0,
        lastFaultClass: null,
        deferUntil: null,
      });
      await drainNewsletterSends();
      expect(await world.sendRow(sendId)).toMatchObject({
        state: "accepted",
        accountId: world.sendgrid.accountId,
      });
      expect(world.http.posts()).toHaveLength(1);
    });

    it("defers only the sender domain until Retry-After on a graduation limit", async () => {
      await route(world.telnyx.accountId, world.sendgrid.accountId);
      const mailbox = await world.mailboxPreferring(world.telnyx.accountId);
      world.http.behaviors.set(world.telnyx.key, () =>
        telnyxError(
          429,
          "domain_graduation_limit_exceeded",
          {},
          { "retry-after": "3600" },
        ),
      );
      await world.enqueue(0, mailbox);
      await drainNewsletterSends();
      const domain = (await health(world.telnyx.accountId, "example.com"))!;
      expect(domain.deferUntil!.getTime() - Date.now()).toBeGreaterThan(
        3_500_000,
      );
      expect(domain.deferUntil!.getTime() - Date.now()).toBeLessThanOrEqual(
        3_600_000,
      );
      expect(await health(world.telnyx.accountId)).toMatchObject({
        consecutiveFaults: 0,
        lastFaultClass: null,
        deferUntil: null,
      });
    });
  });

  describe("selection and verification", () => {
    it("rejects a pool or IP lane for a Telnyx account", async () => {
      await expect(
        putRoutingPolicy({
          publisherId: world.publisherId,
          entries: [
            {
              accountId: world.telnyx.accountId,
              lane: { mode: "pool", poolId: randomUUID() },
            },
          ],
          actor: "test",
        }),
      ).rejects.toMatchObject({ code: "unsupported_esp_selection" });
    });

    describe("live verification", () => {
      const callbackUrl = () =>
        `https://df.example.com/api/public/webhooks/telnyx/connections/${world.telnyx.connectionId}`;
      const pin = () => ({
        publisherId: world.publisherId,
        accountId: world.telnyx.accountId,
        accountRevision: 1,
        connectionId: world.telnyx.connectionId,
        connectionRevision: 1,
        selection: {
          accountId: world.telnyx.accountId,
          mode: "automatic" as const,
        },
        candidateIpIds: [],
      });
      function remote(status: string) {
        world.http.behaviors.set(world.telnyx.key, (call) =>
          call.url.endsWith("/email_domains")
            ? {
                status: 200,
                data: {
                  data: [
                    {
                      id: "dom-1",
                      domain: "example.com",
                      status,
                      usable_for_sending: status === "verified",
                    },
                  ],
                  meta: { total_pages: 1 },
                },
              }
            : {
                status: 200,
                data: {
                  data: [
                    { url: callbackUrl(), events: [...TELNYX_REQUIRED_EVENTS] },
                  ],
                },
              },
        );
      }
      beforeEach(() => {
        jest
          .mocked(infrastructure.verifyPinnedNewsletterSelection)
          .mockRestore();
        clearTelnyxLiveInspections();
      });

      it("needs no IP inventory and passes for a verified domain, reading Telnyx once per short window", async () => {
        remote("verified");
        await infrastructure.verifyPinnedNewsletterSelection(pin());
        await infrastructure.verifyPinnedNewsletterSelection(pin());
        expect(
          world.http.calls.filter((call) =>
            call.url.endsWith("/email_domains"),
          ),
        ).toHaveLength(1);
      });

      it("fails when the sender domain is degraded", async () => {
        remote("degraded");
        await expect(
          infrastructure.verifyPinnedNewsletterSelection(pin()),
        ).rejects.toMatchObject({ code: "esp_account_not_ready" });
      });

      it("detects a pinned revision change before reading Telnyx", async () => {
        remote("verified");
        await expect(
          infrastructure.verifyPinnedNewsletterSelection({
            ...pin(),
            connectionRevision: 9,
          }),
        ).rejects.toMatchObject({ code: "pinned_credential_revision_changed" });
        expect(world.http.calls).toEqual([]);
      });
    });
  });
});
