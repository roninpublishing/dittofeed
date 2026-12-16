/** @group serial */
/* eslint-disable no-await-in-loop, no-underscore-dangle, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import ResponseError from "@sendgrid/helpers/classes/response-error";
import type { ClientResponse } from "@sendgrid/mail";
import { randomUUID } from "crypto";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { err, ok, Result } from "neverthrow";

import { endTruckDeferrals, seedReadiness } from "../../test/fleetFixture";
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
  newsletterMailboxHash,
  sendNewsletterEmail,
} from "../newsletterDelivery";
import * as infrastructure from "../newsletterInfrastructure";
import { listPublisherAudit } from "../publisherAudit";
import { encrypt } from "../secrets";
import { sendgridAdapter } from "../sendingAdapters/sendgrid";
import { ChannelType, EmailProviderType, InternalEventType } from "../types";
import { createWorkspace } from "../workspaces";
import { putFairnessSettings } from "./fairness";
import { previewRoute } from "./select";
import { getRoutingPolicies, putRoutingPolicy } from "./store";

type Behavior = () => Promise<Result<ClientResponse | null, ResponseError>>;
let order = 0;

jest.setTimeout(60_000);

describe("multi-truck routing", () => {
  let publisherId: string;
  let newsletterIds: string[];
  let accountIds: string[];
  let connectionIds: string[];
  let ipIds: string[];
  let extraIpId: string;
  let poolX: string;
  let poolY: string;
  let restoreSecret: () => void;
  let previousTracking: boolean;
  let provider: jest.SpyInstance;
  const behaviors = new Map<string, Behavior>();
  const accepted: Behavior = () =>
    Promise.resolve(
      ok({
        statusCode: 202,
        body: {},
        headers: { "x-message-id": `${randomUUID()}.filter0` },
      }),
    );
  const refuse =
    (code: number): Behavior =>
    () =>
      Promise.resolve(
        err(Object.assign(new ResponseError("refused"), { code })),
      );

  beforeEach(async () => {
    behaviors.clear();
    restoreSecret = installNewsletterSecretFixture();
    previousTracking = config().enableOpenTracking;
    config().enableOpenTracking = true;
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    newsletterIds = [];
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    for (let i = 0; i < 2; i++) {
      const { id } = await createWorkspace({ name: randomUUID() }).then(unwrap);
      newsletterIds.push(id);
      await db()
        .insert(tables.newsletter)
        .values({
          workspaceId: id,
          publisherId,
          slug: `routing-fixture-${i}`,
          status: "active" as const,
        });
      await db()
        .insert(tables.newsletterTrackingDomain)
        .values({
          newsletterId: id,
          domain: `${id}.example.com`,
          hostname: `dt.${id}.example.com`,
          status: "active" as const,
          cnameVerified: true,
          cloudflareStatus: "active",
          sslStatus: "active",
          verifiedAt: new Date(),
          customHostnameId: `fixture-routing-${i}`,
        });
    }
    accountIds = [randomUUID(), randomUUID(), randomUUID()];
    connectionIds = [randomUUID(), randomUUID(), randomUUID()];
    ipIds = [randomUUID(), randomUUID(), randomUUID()];
    extraIpId = randomUUID();
    poolX = randomUUID();
    poolY = randomUUID();
    const insertIp = (id: string, accountId: string, address: string) =>
      db().insert(tables.sendingIp).values({
        id,
        canonicalIpId: id,
        accountId,
        publisherId,
        address,
        status: "active",
        providerVerifiedAt: new Date(),
        verifiedAccountRevision: 1,
        hourlyLimit: 10,
        dailyLimit: 10,
      });
    for (let i = 0; i < 3; i++) {
      await db()
        .insert(tables.publisherSendgridAccount)
        .values({
          id: accountIds[i]!,
          publisherId,
          name: `Routing account ${i}`,
          allowRealSends: true,
          allTrafficControlled: true,
        });
      await db()
        .insert(tables.sendingConnection)
        .values({
          id: connectionIds[i]!,
          publisherId,
          accountId: accountIds[i]!,
          newsletterId: null,
          username: `subuser-routing-${i}`,
          administrativeEmail: `admin-${i}@example.com`,
          encryptedApiKey: encrypt(`routing-key-${i}`),
          senderDomains: ["example.com"],
          webhookKeys: [],
          status: "ready" as const,
        });
      await seedReadiness([accountIds[i]!]);
      await insertIp(ipIds[i]!, accountIds[i]!, `192.0.2.${100 + i}`);
    }
    await insertIp(extraIpId, accountIds[0]!, "192.0.2.110");
    await db()
      .insert(tables.sendingPool)
      .values([
        {
          id: poolX,
          accountId: accountIds[0]!,
          publisherId,
          name: "pool-x",
          providerPoolName: "physical-pool-x",
        },
        {
          id: poolY,
          accountId: accountIds[0]!,
          publisherId,
          name: "pool-y",
          providerPoolName: "physical-pool-y",
        },
      ]);
    await db()
      .insert(tables.sendingPoolIp)
      .values([
        { poolId: poolX, ipId: extraIpId },
        { poolId: poolY, ipId: ipIds[0]! },
      ]);
    jest
      .spyOn(infrastructure, "verifyPinnedNewsletterSelection")
      .mockResolvedValue(undefined);
    provider = jest
      .spyOn(sendgrid, "sendMail")
      .mockImplementation(({ apiKey }) =>
        (behaviors.get(apiKey) ?? accepted)(),
      );
    jest.spyOn(batch, "submitBatch").mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.useRealTimers();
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
    await db()
      .delete(tables.sendingPool)
      .where(inArray(tables.sendingPool.accountId, accountIds));
    await db()
      .delete(tables.sendingConnection)
      .where(inArray(tables.sendingConnection.accountId, accountIds));
    await db()
      .delete(tables.sendingIp)
      .where(inArray(tables.sendingIp.accountId, accountIds));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(inArray(tables.publisherSendgridAccount.id, accountIds));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, [...newsletterIds, publisherId]));
  });

  const automatic = (index: number, extra: Record<string, unknown> = {}) => ({
    accountId: accountIds[index]!,
    lane: { mode: "automatic" as const },
    ...extra,
  });
  const keyOf = (accountId: string) =>
    `routing-key-${accountIds.indexOf(accountId)}`;
  async function setDefault(
    entries: ReturnType<typeof automatic>[],
    extra: { maxTruckAttempts?: number; stickiness?: "contact" | "none" } = {},
  ) {
    await putRoutingPolicy({
      publisherId,
      entries,
      actor: "test",
      ...extra,
    });
  }

  async function enqueue(newsletterIndex: number, mailbox: string) {
    const logicalMessageId = randomUUID();
    const from = "editor@example.com";
    const html = "<p>Hello</p>";
    const result = await sendNewsletterEmail({
      workspaceId: newsletterIds[newsletterIndex]!,
      publisherId,
      userId: `contact-${mailbox}`,
      logicalMessageId,
      recipients: [mailbox],
      from,
      tags: { messageId: logicalMessageId, userId: `contact-${mailbox}` },
      mailData: { from, to: mailbox, subject: "Routing", html },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from,
          to: mailbox,
          body: html,
          subject: "Routing",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    expect(result.isOk()).toBe(true);
    const status = await getNewsletterSendStatusByMessageId({
      workspaceId: newsletterIds[newsletterIndex]!,
      messageId: logicalMessageId,
    });
    return status!.sendId;
  }
  async function sendRow(id: string) {
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, id));
    return row!;
  }
  async function attempts(sendId: string) {
    return db()
      .select()
      .from(tables.newsletterSendAttempt)
      .where(eq(tables.newsletterSendAttempt.sendId, sendId))
      .orderBy(asc(tables.newsletterSendAttempt.attemptNo));
  }
  async function budgets(ids: string[]) {
    return (
      await db()
        .select()
        .from(tables.sendingIpBudget)
        .where(inArray(tables.sendingIpBudget.ipId, ids))
    )
      .sort((a, b) => a.windowSeconds - b.windowSeconds)
      .map((row) => row.reserved);
  }
  async function due(id: string) {
    await db()
      .update(tables.newsletterSend)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, id));
  }
  async function endDeferral(id: string) {
    await db()
      .update(tables.newsletterSendAttempt)
      .set({ deferUntil: new Date(0) })
      .where(eq(tables.newsletterSendAttempt.sendId, id));
    await endTruckDeferrals(accountIds);
    await due(id);
  }
  async function ranked(newsletterIndex: number, mailbox: string) {
    const preview = await previewRoute({
      publisherId,
      newsletterId: newsletterIds[newsletterIndex]!,
      mailboxHash: newsletterMailboxHash(mailbox),
    });
    return preview.candidates.map((candidate) => candidate.accountId);
  }

  describe("selection", () => {
    it("routes two lanes of one account by tier and leaves no budget behind on a lane without headroom", async () => {
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 1, dailyLimit: 1 })
        .where(eq(tables.sendingIp.id, extraIpId));
      await putRoutingPolicy({
        publisherId,
        newsletterId: newsletterIds[0]!,
        replaceInherited: true,
        entries: [
          {
            accountId: accountIds[0]!,
            lane: { mode: "pool", poolId: poolX },
            tier: 0,
          },
          {
            accountId: accountIds[0]!,
            lane: { mode: "pool", poolId: poolY },
            tier: 1,
          },
        ],
        actor: "test",
      });
      const first = await enqueue(0, "tier-one@example.com");
      const second = await enqueue(0, "tier-two@example.com");
      await drainNewsletterSends();

      const [firstAttempt] = await attempts(first);
      const [secondAttempt] = await attempts(second);
      expect(firstAttempt).toMatchObject({
        accountId: accountIds[0],
        providerPoolName: "physical-pool-x",
        lane: { mode: "pool", poolId: poolX },
      });
      expect(secondAttempt).toMatchObject({
        accountId: accountIds[0],
        providerPoolName: "physical-pool-y",
        lane: { mode: "pool", poolId: poolY },
      });
      expect(secondAttempt!.routeDecision).toMatchObject({
        source: "policy",
        chosenLane: `pool:${poolY}`,
        candidates: [
          { laneKey: `pool:${poolX}`, tier: 0, result: "capacity" },
          { laneKey: `pool:${poolY}`, tier: 1, result: "chosen" },
        ],
      });
      expect(await budgets([extraIpId])).toEqual([1, 1]);
      expect(await budgets([ipIds[0]!])).toEqual([1, 1]);
    });

    it("gives a contact the same truck in every newsletter that shares the default, and re-evaluates the policy at each claim", async () => {
      await setDefault([automatic(0), automatic(1), automatic(2)]);
      for (let i = 0; i < 20; i++) {
        const mailbox = `reader-${i}@example.com`;
        expect(await ranked(0, mailbox)).toEqual(await ranked(1, mailbox));
      }
      const mailbox = "reader-3@example.com";
      const [first] = await ranked(0, mailbox);
      const sendId = await enqueue(0, mailbox);
      await setDefault(
        [automatic(0), automatic(1), automatic(2)].filter(
          (entry) => entry.accountId !== first,
        ),
      );
      await drainNewsletterSends();
      const [attempt] = await attempts(sendId);
      expect(attempt!.accountId).not.toBe(first);
      expect(attempt!.routeDecision).toMatchObject({
        source: "policy",
        policy: { publisher: 2, newsletter: null },
      });
    });

    it("applies a newsletter override over the workspace default, and a pin over both", async () => {
      await setDefault([automatic(0), automatic(1)]);
      await putRoutingPolicy({
        publisherId,
        newsletterId: newsletterIds[0]!,
        entries: [
          { ...automatic(0), state: "exclude" as const },
          automatic(2, { tier: 1 }),
        ],
        actor: "test",
      });
      const view = await getRoutingPolicies({
        publisherId,
        newsletterId: newsletterIds[0]!,
      });
      expect(
        view.effective.entries.map((entry) => [entry.accountId, entry.tier]),
      ).toEqual(
        expect.arrayContaining([
          [accountIds[1], 0],
          [accountIds[2], 1],
        ]),
      );
      expect(view.effective.entries).toHaveLength(2);
      const sendId = await enqueue(0, "override@example.com");
      await drainNewsletterSends();
      const [attempt] = await attempts(sendId);
      expect(attempt!.accountId).toBe(accountIds[1]);
    });

    it("never opens more distinct trucks than maxTruckAttempts and waits instead", async () => {
      await setDefault([automatic(0), automatic(1), automatic(2)], {
        maxTruckAttempts: 2,
      });
      const mailbox = "limit@example.com";
      const [r0, r1, r2] = await ranked(0, mailbox);
      behaviors.set(keyOf(r0!), refuse(429));
      behaviors.set(keyOf(r1!), refuse(429));
      const sendId = await enqueue(0, mailbox);
      await drainNewsletterSends();
      await due(sendId);
      await drainNewsletterSends();
      await due(sendId);
      await drainNewsletterSends();

      expect((await attempts(sendId)).map((row) => row.accountId)).toEqual([
        r0,
        r1,
      ]);
      expect(await sendRow(sendId)).toMatchObject({
        state: "queued",
        error: "No available route",
        attempts: 2,
      });
      expect(provider).toHaveBeenCalledTimes(2);

      behaviors.set(keyOf(r0!), accepted);
      await endDeferral(sendId);
      await drainNewsletterSends();
      const ledger = await attempts(sendId);
      expect(ledger.map((row) => [row.accountId, row.state])).toEqual([
        [r0, "refused"],
        [r1, "refused"],
        [r0, "accepted"],
      ]);
      expect(
        provider.mock.calls.some(([call]) => call.apiKey === keyOf(r2!)),
      ).toBe(false);
    });

    it("waits when no truck is available, consuming no attempt, and keeps the 24 hour expiry terminal", async () => {
      await setDefault([automatic(0), automatic(1)]);
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ allowRealSends: false })
        .where(inArray(tables.publisherSendgridAccount.id, accountIds));
      const sendId = await enqueue(0, "wait@example.com");
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({
        state: "queued",
        error: "Release gate closed or paused",
        attempts: 0,
      });
      expect(await attempts(sendId)).toEqual([]);
      expect(await budgets(ipIds)).toEqual([]);

      await db()
        .update(tables.newsletterSend)
        .set({
          expiresAt: new Date(Date.now() - 1000),
          nextAttemptAt: new Date(0),
        })
        .where(eq(tables.newsletterSend.id, sendId));
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({
        state: "suppressed",
        error: "Expired",
      });
    });

    it("defers a paused newsletter before any route is chosen", async () => {
      await setDefault([automatic(0), automatic(1)]);
      await db()
        .update(tables.newsletter)
        .set({ status: "paused" })
        .where(eq(tables.newsletter.workspaceId, newsletterIds[0]!));
      const sendId = await enqueue(0, "paused@example.com");
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({
        state: "queued",
        error: "Release gate closed or paused",
        attempts: 0,
      });
      expect(await attempts(sendId)).toEqual([]);
      expect(await budgets(ipIds)).toEqual([]);
    });

    it("fences a mailbox held on another truck's connection before any reservation", async () => {
      await setDefault([automatic(0), automatic(1)]);
      const mailbox = "fenced@example.com";
      const [first, second] = await ranked(0, mailbox);
      expect(first).not.toBe(second);
      await db()
        .insert(tables.newsletterWebhookReceipt)
        .values({
          connectionId: connectionIds[accountIds.indexOf(second!)]!,
          eventId: randomUUID(),
          mailboxHash: newsletterMailboxHash(mailbox),
          negative: true,
        });
      const sendId = await enqueue(0, mailbox);
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({
        state: "queued",
        error: "Pending negative consent receipt",
        attempts: 0,
      });
      expect(await attempts(sendId)).toEqual([]);
      expect(await budgets(ipIds)).toEqual([]);
      expect(provider).not.toHaveBeenCalled();
    });
  });

  describe("failover", () => {
    it.each([
      [429, "rate_limited", [1, 1]],
      [401, "refused_truck", [0, 0]],
      [403, "refused_scope", [0, 0]],
    ] as const)(
      "moves a %s refusal to the next truck and never retries the refusing one before it recovers",
      async (code, failoverClass, refusedBudget) => {
        await setDefault([automatic(0), automatic(1)]);
        const mailbox = `failover-${code}@example.com`;
        const [first, second] = await ranked(0, mailbox);
        behaviors.set(keyOf(first!), refuse(code));
        const sendId = await enqueue(0, mailbox);
        await drainNewsletterSends();

        expect(await sendRow(sendId)).toMatchObject({
          state: "queued",
          accountId: null,
          connectionId: null,
        });
        const [refused] = await attempts(sendId);
        expect(refused).toMatchObject({
          accountId: first,
          state: "refused",
          failoverClass,
          providerStatus: code,
        });
        expect(refused!.deferUntil!.getTime()).toBeGreaterThan(Date.now());
        expect(await budgets([ipIds[accountIds.indexOf(first!)]!])).toEqual(
          refusedBudget,
        );

        await due(sendId);
        await drainNewsletterSends();
        expect(await sendRow(sendId)).toMatchObject({
          state: "accepted",
          accountId: second,
        });
        expect(
          (await attempts(sendId)).map((row) => [row.accountId, row.state]),
        ).toEqual([
          [first, "refused"],
          [second, "accepted"],
        ]);
        expect(provider.mock.calls.map(([call]) => call.apiKey)).toEqual([
          keyOf(first!),
          keyOf(second!),
        ]);
      },
    );

    it("never fails over after an unknown outcome", async () => {
      await setDefault([automatic(0), automatic(1)]);
      const mailbox = "unknown@example.com";
      const [first, second] = await ranked(0, mailbox);
      behaviors.set(keyOf(first!), refuse(500));
      const sendId = await enqueue(0, mailbox);
      await drainNewsletterSends();
      await due(sendId);
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({
        state: "unknown",
        accountId: first,
      });
      expect(await attempts(sendId)).toHaveLength(1);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await budgets([ipIds[accountIds.indexOf(first!)]!])).toEqual([
        1, 1,
      ]);
      expect(await budgets([ipIds[accountIds.indexOf(second!)]!])).toEqual([]);
    });

    it.each([[400], [413], [422]])(
      "never fails over a %s message rejection and gives its reservation back",
      async (code) => {
        await setDefault([automatic(0), automatic(1)]);
        const mailbox = `reject-${code}@example.com`;
        const [first, second] = await ranked(0, mailbox);
        behaviors.set(keyOf(first!), refuse(code));
        const sendId = await enqueue(0, mailbox);
        await drainNewsletterSends();
        await due(sendId);
        await drainNewsletterSends();
        expect(await sendRow(sendId)).toMatchObject({
          state: "rejected",
          accountId: first,
        });
        expect(await attempts(sendId)).toMatchObject([
          { state: "rejected", failoverClass: "rejected_message" },
        ]);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(await budgets([ipIds[accountIds.indexOf(first!)]!])).toEqual([
          0, 0,
        ]);
        expect(await budgets([ipIds[accountIds.indexOf(second!)]!])).toEqual(
          [],
        );
      },
    );
  });

  describe("savepoint reservation", () => {
    it("releases row locks taken inside a rolled back savepoint", async () => {
      const probe = db().transaction(async (tx) => {
        await tx
          .transaction(async (scope) => {
            await scope
              .select()
              .from(tables.sendingIp)
              .where(eq(tables.sendingIp.id, ipIds[0]!))
              .for("update");
            throw new Error("rollback");
          })
          .catch(() => undefined);
        // outer transaction stays open
        await db().transaction(async (other) => {
          await other.execute(
            sql`select 1 from "SendingIp" where id = ${ipIds[0]!} for update nowait`,
          );
        });
        return "released";
      });
      await expect(probe).resolves.toBe("released");
    });

    it("lets two sessions try candidates in opposite orders without deadlock or a leaked budget", async () => {
      // full accounts
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 1, dailyLimit: 1 })
        .where(inArray(tables.sendingIp.id, [ipIds[0]!, ipIds[1]!]));
      const now = new Date();
      for (const ipId of [ipIds[0]!, ipIds[1]!]) {
        for (const seconds of [3600, 86400]) {
          await db()
            .insert(tables.sendingIpBudget)
            .values({
              ipId,
              windowStart: new Date(
                Math.floor(now.getTime() / (seconds * 1000)) * seconds * 1000,
              ),
              windowSeconds: seconds,
              reserved: 1,
            });
        }
      }
      await putRoutingPolicy({
        publisherId,
        newsletterId: newsletterIds[0]!,
        replaceInherited: true,
        entries: [
          automatic(0, { tier: 0 }),
          automatic(1, { tier: 1 }),
          automatic(2, { tier: 2 }),
        ],
        actor: "test",
      });
      await putRoutingPolicy({
        publisherId,
        newsletterId: newsletterIds[1]!,
        replaceInherited: true,
        entries: [
          automatic(1, { tier: 0 }),
          automatic(0, { tier: 1 }),
          automatic(2, { tier: 2 }),
        ],
        actor: "test",
      });
      const first = await enqueue(0, "opposite-a@example.com");
      const second = await enqueue(1, "opposite-b@example.com");

      // first candidate barrier
      const arrived = new Set<string>();
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const original = sendgridAdapter.capacityScopes.bind(sendgridAdapter);
      jest
        .spyOn(sendgridAdapter, "capacityScopes")
        .mockImplementation((row, truck, at) =>
          original(row, truck, at).map((scope) => ({
            ...scope,
            async check(tx, when, held) {
              const result = await scope.check(tx, when, held);
              const racing = [accountIds[0], accountIds[1]].includes(
                row.accountId,
              );
              if (racing && !arrived.has(row.accountId)) {
                arrived.add(row.accountId);
                if (arrived.size === 2) release();
                await gate;
              }
              return result;
            },
          })),
        );
      await Promise.all([drainNewsletterSends(), drainNewsletterSends()]);

      for (const sendId of [first, second]) {
        expect(await sendRow(sendId)).toMatchObject({
          state: "accepted",
          accountId: accountIds[2],
        });
        expect(await attempts(sendId)).toHaveLength(1);
      }
      // full accounts unchanged
      expect(await budgets([ipIds[0]!])).toEqual([1, 1]);
      expect(await budgets([ipIds[1]!])).toEqual([1, 1]);
      expect(await budgets([ipIds[2]!])).toEqual([2, 2]);
    }, 120_000);
  });

  describe("preview", () => {
    it("ranks routes with reasons using local reads only", async () => {
      await setDefault([
        automatic(0, { tier: 0 }),
        automatic(1, { tier: 1 }),
        automatic(2, { tier: 1 }),
      ]);
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ allowRealSends: false })
        .where(eq(tables.publisherSendgridAccount.id, accountIds[1]!));
      await db()
        .update(tables.sendingConnection)
        .set({ senderDomains: ["elsewhere.test"] })
        .where(eq(tables.sendingConnection.id, connectionIds[2]!));
      const preview = await previewRoute({
        publisherId,
        newsletterId: newsletterIds[0]!,
        mailboxHash: newsletterMailboxHash("preview@example.com"),
        senderDomain: "example.com",
      });
      expect(preview.contactRanked).toBe(true);
      expect(preview.candidates[0]).toMatchObject({
        rank: 1,
        accountId: accountIds[0],
        accountName: "Routing account 0",
        available: true,
        reason: null,
        sources: ["publisher"],
      });
      expect(
        Object.fromEntries(
          preview.candidates.map((row) => [row.accountId, row.reason]),
        ),
      ).toEqual({
        [accountIds[0]!]: null,
        [accountIds[1]!]: "gate_closed",
        [accountIds[2]!]: "sender_not_authorized",
      });
      expect(JSON.stringify(preview)).not.toContain("preview@example.com");
      expect(provider).not.toHaveBeenCalled();
      expect(
        infrastructure.verifyPinnedNewsletterSelection,
      ).not.toHaveBeenCalled();
      const unranked = await previewRoute({
        publisherId,
        newsletterId: newsletterIds[0]!,
      });
      expect(unranked.contactRanked).toBe(false);
      expect(unranked.candidates.map((row) => row.tier)).toEqual([0, 1, 1]);
    });
  });

  describe("history and validation", () => {
    it("records every routing and fairness change in the same transaction, and nothing for rejected or unchanged requests", async () => {
      await setDefault([automatic(0), automatic(1, { weight: 3 })]);
      await setDefault([automatic(0), automatic(1, { weight: 3 })]);
      await putRoutingPolicy({
        publisherId,
        newsletterId: newsletterIds[0]!,
        entries: [{ ...automatic(1), state: "exclude" as const }],
        actor: "member:one",
      });
      await putRoutingPolicy({
        publisherId,
        newsletterId: newsletterIds[0]!,
        entries: [],
        actor: "member:one",
      });
      await putFairnessSettings({
        publisherId,
        enabled: true,
        share: 80,
        priority: 40,
        actor: "member:two",
      });
      await putFairnessSettings({
        publisherId,
        newsletterId: newsletterIds[1]!,
        enabled: null,
        share: 25,
        priority: null,
        actor: "member:two",
      });
      await putFairnessSettings({
        publisherId,
        enabled: true,
        share: 80,
        priority: 40,
        actor: "member:two",
      });
      const rejected = [
        () =>
          putRoutingPolicy({
            publisherId,
            entries: [automatic(0), automatic(0)],
            actor: "test",
          }),
        () =>
          putRoutingPolicy({
            publisherId,
            entries: [automatic(0, { weight: 0 })],
            actor: "test",
          }),
        () =>
          putRoutingPolicy({
            publisherId,
            entries: [{ ...automatic(0), state: "exclude" as const }],
            actor: "test",
          }),
        () =>
          putRoutingPolicy({
            publisherId,
            entries: [
              {
                accountId: randomUUID(),
                lane: { mode: "automatic" as const },
              },
            ],
            actor: "test",
          }),
        () =>
          putRoutingPolicy({
            publisherId,
            maxTruckAttempts: 11,
            entries: [],
            actor: "test",
          }),
        () =>
          putFairnessSettings({
            publisherId,
            enabled: true,
            share: 0,
            priority: 1,
            actor: "test",
          }),
        () =>
          putFairnessSettings({
            publisherId,
            enabled: null,
            share: 50,
            priority: 1,
            actor: "test",
          }),
      ];
      for (const attempt of rejected) await expect(attempt()).rejects.toThrow();

      const { items } = await listPublisherAudit(publisherId, {
        action: "routing.",
        limit: 100,
      });
      expect(
        items
          .map((item) => [item.action, item.actor, item.targetType])
          .reverse(),
      ).toEqual([
        ["routing.policy.update", "test", "publisher_routing_policy"],
        ["routing.policy.update", "member:one", "newsletter_routing_policy"],
        ["routing.policy.update", "member:one", "newsletter_routing_policy"],
        [
          "routing.fairness.update",
          "member:two",
          "publisher_fairness_settings",
        ],
        [
          "routing.fairness.update",
          "member:two",
          "newsletter_fairness_settings",
        ],
      ]);
      const clear = items[2]!;
      expect(clear.next).toBeNull();
      expect(clear.previous).toMatchObject({ entries: [{ state: "exclude" }] });
      const view = await getRoutingPolicies({ publisherId });
      expect(view.publisher).toMatchObject({ revision: 1 });
      expect(view.newsletter).toBeNull();
      expect(JSON.stringify(items)).not.toMatch(/@example\.com|routing-key/);
    });
  });

  describe("fairness across newsletters", () => {
    async function capacity(limit: number) {
      await setDefault([automatic(0)]);
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: limit, dailyLimit: limit })
        .where(eq(tables.sendingIp.accountId, accountIds[0]!));
      await db()
        .delete(tables.sendingPoolIp)
        .where(eq(tables.sendingPoolIp.ipId, extraIpId));
      await db()
        .delete(tables.sendingIp)
        .where(eq(tables.sendingIp.id, extraIpId));
    }
    async function queue(
      newsletterIndex: number,
      prefix: string,
      count: number,
    ) {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const id = await enqueue(newsletterIndex, `${prefix}-${i}@example.com`);
        await db()
          .update(tables.newsletterSend)
          .set({ nextAttemptAt: new Date(Date.now() - 60_000 + order) })
          .where(eq(tables.newsletterSend.id, id));
        order += 1;
        ids.push(id);
      }
      return ids;
    }
    async function states(ids: string[]) {
      return (await Promise.all(ids.map(sendRow))).map((row) => row.state);
    }

    it("serves first come, first served when fairness is off, so a large broadcast starves a small newsletter", async () => {
      await capacity(4);
      const large = await queue(0, "large", 4);
      const small = await queue(1, "small", 2);
      await drainNewsletterSends();
      expect(await states(large)).toEqual(Array(4).fill("accepted"));
      expect(await states(small)).toEqual(["queued", "queued"]);
      expect((await sendRow(small[0]!)).error).toBe("Capacity deferred");
    });

    it("caps a large newsletter at its share so a small one still claims", async () => {
      await capacity(4);
      await putFairnessSettings({
        publisherId,
        newsletterId: newsletterIds[0]!,
        enabled: true,
        share: 50,
        priority: null,
        actor: "test",
      });
      const large = await queue(0, "large", 4);
      const small = await queue(1, "small", 2);
      await drainNewsletterSends();
      expect(await states(large)).toEqual([
        "accepted",
        "accepted",
        "queued",
        "queued",
      ]);
      expect(await states(small)).toEqual(["accepted", "accepted"]);
      const usage = await db()
        .select()
        .from(tables.newsletterCapacityUsage)
        .where(
          eq(tables.newsletterCapacityUsage.newsletterId, newsletterIds[0]!),
        );
      expect(usage.map((row) => row.reserved)).toEqual([2, 2]);
      expect(await budgets([ipIds[0]!])).toEqual([4, 4]);
    });

    it("gives a capped reservation back to the newsletter when the attempt is refused", async () => {
      await capacity(4);
      await putFairnessSettings({
        publisherId,
        newsletterId: newsletterIds[0]!,
        enabled: true,
        share: 50,
        priority: null,
        actor: "test",
      });
      behaviors.set(keyOf(accountIds[0]!), refuse(401));
      const [sendId] = await queue(0, "refused", 1);
      await drainNewsletterSends();
      expect((await attempts(sendId!))[0]).toMatchObject({ state: "refused" });
      const usage = await db()
        .select()
        .from(tables.newsletterCapacityUsage)
        .where(
          eq(tables.newsletterCapacityUsage.newsletterId, newsletterIds[0]!),
        );
      expect(usage.map((row) => row.reserved)).toEqual([0, 0]);
      expect(await budgets([ipIds[0]!])).toEqual([0, 0]);
    });

    it("claims in newsletter priority order when fairness is on, lower number first", async () => {
      await capacity(4);
      await putFairnessSettings({
        publisherId,
        enabled: true,
        share: 100,
        priority: 50,
        actor: "test",
      });
      await putFairnessSettings({
        publisherId,
        newsletterId: newsletterIds[1]!,
        enabled: null,
        share: null,
        priority: 10,
        actor: "test",
      });
      const large = await queue(0, "large", 4);
      const small = await queue(1, "small", 2);
      await drainNewsletterSends();
      expect(await states(small)).toEqual(["accepted", "accepted"]);
      expect(await states(large)).toEqual([
        "accepted",
        "accepted",
        "queued",
        "queued",
      ]);
    });
  });
});
