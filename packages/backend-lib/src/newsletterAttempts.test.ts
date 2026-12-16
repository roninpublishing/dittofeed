/** @group serial */
/* eslint-disable no-await-in-loop, no-underscore-dangle, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import { randomUUID } from "crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { err, ok } from "neverthrow";

import { endTruckDeferrals, seedReadiness } from "../test/fleetFixture";
import { installNewsletterSecretFixture } from "../test/newsletterSecretFixture";
import { setDefaultRoute } from "../test/routingFixture";
import * as batch from "./apps/batch";
import config from "./config";
import { db } from "./db";
import * as tables from "./db/publisherSchema";
import { workspace } from "./db/schema";
import * as sendgrid from "./destinations/sendgrid";
import {
  drainNewsletterSends,
  getNewsletterSendStatusByMessageId,
  sendNewsletterEmail,
} from "./newsletterDelivery";
import * as infrastructure from "./newsletterInfrastructure";
import { getPublisherDeliveryHealth } from "./newsletterReporting";
import { encrypt } from "./secrets";
import {
  BackendMessageSendResult,
  BadWorkspaceConfigurationType,
  ChannelType,
  EmailProviderType,
  EspSelection,
  InternalEventType,
} from "./types";
import { createWorkspace } from "./workspaces";

describe("send attempt ledger", () => {
  let publisherId: string;
  let newsletterId: string;
  let accountIds: string[];
  let connectionIds: string[];
  let ipIds: string[];
  let poolId: string;
  let restoreSecret: () => void;
  let previousTracking: boolean;
  let provider: jest.SpyInstance;

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    previousTracking = config().enableOpenTracking;
    config().enableOpenTracking = true;
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    newsletterId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    await db()
      .insert(tables.newsletter)
      .values({
        workspaceId: newsletterId,
        publisherId,
        slug: "attempt-fixture",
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
        customHostnameId: "fixture-attempts",
      });
    accountIds = [randomUUID(), randomUUID()];
    connectionIds = [randomUUID(), randomUUID()];
    ipIds = [randomUUID(), randomUUID()];
    poolId = randomUUID();
    for (let i = 0; i < 2; i++) {
      await db()
        .insert(tables.publisherSendgridAccount)
        .values({
          id: accountIds[i]!,
          publisherId,
          name: `Attempt account ${i}`,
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
          username: `subuser-attempt-${i}`,
          administrativeEmail: `admin-${i}@example.com`,
          encryptedApiKey: encrypt(`restricted-key-${i}`),
          senderDomains: ["example.com"],
          webhookKeys: [],
          status: "ready" as const,
        });
      await seedReadiness([accountIds[i]!]);
      await db()
        .insert(tables.sendingIp)
        .values({
          id: ipIds[i]!,
          canonicalIpId: ipIds[i]!,
          accountId: accountIds[i]!,
          publisherId,
          address: `192.0.2.${60 + i}`,
          status: "active",
          providerVerifiedAt: new Date(),
          verifiedAccountRevision: 1,
          hourlyLimit: 3,
          dailyLimit: 3,
        });
    }
    await db().insert(tables.sendingPool).values({
      id: poolId,
      accountId: accountIds[0]!,
      publisherId,
      name: "attempt-pool",
      providerPoolName: "physical-attempt-pool",
    });
    await db().insert(tables.sendingPoolIp).values({ poolId, ipId: ipIds[0]! });
    await setDefaultRoute(newsletterId, {
      accountId: accountIds[0]!,
      mode: "pool",
      poolId,
    });
    jest.spyOn(infrastructure, "resolveNewsletterSelection");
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
    jest.spyOn(batch, "submitBatch").mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    restoreSecret();
    config().enableOpenTracking = previousTracking;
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
      .where(inArray(workspace.id, [newsletterId, publisherId]));
  });

  async function enqueue(
    options: { espSelection?: EspSelection | null; from?: string } = {},
  ) {
    const logicalMessageId = randomUUID();
    const from = options.from ?? "editor@example.com";
    const html = "<p>Hello</p>";
    const result = await sendNewsletterEmail({
      workspaceId: newsletterId,
      publisherId,
      userId: "attempt-contact",
      logicalMessageId,
      recipients: ["subscriber@example.com"],
      from,
      tags: { messageId: logicalMessageId, userId: "attempt-contact" },
      espSelection: options.espSelection,
      mailData: {
        from,
        to: "subscriber@example.com",
        subject: "Attempt subject",
        html,
      },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from,
          to: "subscriber@example.com",
          body: html,
          subject: "Attempt subject",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    return { result, logicalMessageId };
  }
  async function queued(options: { espSelection?: EspSelection | null } = {}) {
    const { result, logicalMessageId } = await enqueue(options);
    expect(result.isOk()).toBe(true);
    const status = await getNewsletterSendStatusByMessageId({
      workspaceId: newsletterId,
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
  async function budgets(ids: string[] = [ipIds[0]!]) {
    return db()
      .select()
      .from(tables.sendingIpBudget)
      .where(inArray(tables.sendingIpBudget.ipId, ids));
  }
  async function makeDue(id: string) {
    await db()
      .update(tables.newsletterSendAttempt)
      .set({ deferUntil: null })
      .where(eq(tables.newsletterSendAttempt.sendId, id));
    await endTruckDeferrals(accountIds);
    await db()
      .update(tables.newsletterSend)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, id));
  }
  const unrouted = {
    accountId: null,
    accountRevision: null,
    selection: null,
    candidateIpIds: null,
    connectionId: null,
    connectionRevision: null,
    encryptedCredential: null,
  };
  // verification probe
  function probeSubmit(sendId: string) {
    const seen: {
      send?: typeof tables.newsletterSend.$inferSelect;
      attempts?: (typeof tables.newsletterSendAttempt.$inferSelect)[];
    } = {};
    let calls = 0;
    jest
      .mocked(infrastructure.verifyPinnedNewsletterSelection)
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 2) {
          seen.send = await sendRow(sendId);
          seen.attempts = await attempts(sendId);
        }
      });
    return seen;
  }

  it("records one attempt per claim, mirrored onto the send while it is in flight", async () => {
    const sendId = await queued();
    const idle = await sendRow(sendId);
    expect(idle).toMatchObject({
      ...unrouted,
      routingOverride: null,
      state: "queued",
      attempts: 0,
    });
    expect(await attempts(sendId)).toEqual([]);
    const seen = probeSubmit(sendId);
    await drainNewsletterSends();

    expect(seen.send).toMatchObject({
      state: "submitting",
      accountId: accountIds[0],
      connectionId: connectionIds[0],
      accountRevision: 1,
      connectionRevision: 1,
      selection: { accountId: accountIds[0], mode: "pool", poolId },
      candidateIpIds: [ipIds[0]],
      poolId,
      attempts: 1,
    });
    expect(seen.send?.encryptedCredential).not.toBeNull();
    expect(seen.attempts).toHaveLength(1);
    expect(seen.attempts![0]).toMatchObject({
      state: "submitting",
      attemptNo: 1,
      endedAt: null,
    });

    const done = await sendRow(sendId);
    expect(done).toMatchObject({ state: "accepted", accountId: accountIds[0] });
    const [attempt, ...rest] = await attempts(sendId);
    expect(rest).toEqual([]);
    expect(attempt).toMatchObject({
      attemptNo: 1,
      accountId: accountIds[0],
      connectionId: connectionIds[0],
      provider: "SendGrid",
      lane: { accountId: accountIds[0], mode: "pool", poolId },
      candidateIpIds: [ipIds[0]],
      providerPoolName: "physical-attempt-pool",
      state: "accepted",
      failoverClass: "accepted",
      providerStatus: 202,
      providerMessageId: done.providerMessageId,
      routeDecision: { source: "policy", chosenAccountId: accountIds[0] },
    });
    expect(attempt!.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(attempt!.endedAt).not.toBeNull();
    expect(attempt!.reservation).toHaveLength(2);
    expect(provider.mock.calls[0]![0].mailData.ipPoolName).toBe(
      "physical-attempt-pool",
    );
  });

  it("clears the mirror on a rate limit, keeps the reservation and lets the retry reuse it", async () => {
    provider.mockResolvedValueOnce(err({ code: 429 }));
    const sendId = await queued();
    await drainNewsletterSends();

    expect(await sendRow(sendId)).toMatchObject({
      ...unrouted,
      state: "queued",
      error: "Provider status 429",
      ipId: null,
      poolId: null,
      attempts: 1,
    });
    const [refused] = await attempts(sendId);
    expect(refused).toMatchObject({
      state: "refused",
      failoverClass: "rate_limited",
      providerStatus: 429,
    });
    expect((await budgets()).map((row) => row.reserved)).toEqual([1, 1]);

    await makeDue(sendId);
    await drainNewsletterSends();
    expect(await sendRow(sendId)).toMatchObject({
      state: "accepted",
      attempts: 2,
      accountId: accountIds[0],
    });
    const ledger = await attempts(sendId);
    expect(ledger.map((row) => [row.attemptNo, row.state])).toEqual([
      [1, "refused"],
      [2, "accepted"],
    ]);
    expect(ledger[1]!.reservation).toHaveLength(2);
    expect((await budgets()).map((row) => row.reserved)).toEqual([1, 1]);
  });

  it("freezes the mirror and keeps the reservation when acceptance is unknown, never retrying", async () => {
    provider.mockResolvedValue(err({ code: 500 }));
    const sendId = await queued();
    await drainNewsletterSends();

    expect(await sendRow(sendId)).toMatchObject({
      state: "unknown",
      accountId: accountIds[0],
      connectionId: connectionIds[0],
      candidateIpIds: [ipIds[0]],
    });
    const [attempt] = await attempts(sendId);
    expect(attempt).toMatchObject({
      state: "unknown",
      failoverClass: "unknown",
      providerStatus: 500,
      providerCode: "provider_status",
    });
    expect((await budgets()).map((row) => row.reserved)).toEqual([1, 1]);
    await makeDue(sendId);
    await drainNewsletterSends();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await attempts(sendId)).toHaveLength(1);
  });

  it("fails over from a credential refusal: reservation released, send unrouted and queued, truck excluded", async () => {
    provider.mockResolvedValue(err({ code: 401 }));
    const sendId = await queued();
    await drainNewsletterSends();
    expect(await sendRow(sendId)).toMatchObject({
      ...unrouted,
      state: "queued",
      error: "Provider status 401",
    });
    const [attempt] = await attempts(sendId);
    expect(attempt).toMatchObject({
      state: "refused",
      failoverClass: "refused_truck",
      providerStatus: 401,
    });
    expect(attempt!.deferUntil).not.toBeNull();
    expect((await budgets()).map((row) => row.reserved)).toEqual([0, 0]);
  });

  it("database rejects an in-flight send without a truck and a partial mirror", async () => {
    const sendId = await queued();
    await expect(
      db()
        .update(tables.newsletterSend)
        .set({ state: "submitting" })
        .where(eq(tables.newsletterSend.id, sendId)),
    ).rejects.toThrow();
    await expect(
      db()
        .update(tables.newsletterSend)
        .set({ accountId: accountIds[0] })
        .where(eq(tables.newsletterSend.id, sendId)),
    ).rejects.toThrow();
    expect(await sendRow(sendId)).toMatchObject({
      state: "queued",
      accountId: null,
    });
  });

  describe("release before the provider call", () => {
    it.each([
      [
        "a closed release gate",
        () =>
          db()
            .update(tables.publisherSendgridAccount)
            .set({ allowRealSends: false })
            .where(eq(tables.publisherSendgridAccount.id, accountIds[0]!)),
        () =>
          db()
            .update(tables.publisherSendgridAccount)
            .set({ allowRealSends: true })
            .where(eq(tables.publisherSendgridAccount.id, accountIds[0]!)),
        "Release gate closed or paused",
      ],
      [
        "a pause",
        () =>
          db()
            .update(tables.newsletter)
            .set({ status: "paused" })
            .where(eq(tables.newsletter.workspaceId, newsletterId)),
        () =>
          db()
            .update(tables.newsletter)
            .set({ status: "active" })
            .where(eq(tables.newsletter.workspaceId, newsletterId)),
        "Release gate closed or paused",
      ],
    ])(
      "gives the budget back and unroutes the send after %s",
      async (_label, close, reopen, error) => {
        const sendId = await queued();
        let calls = 0;
        jest
          .mocked(infrastructure.verifyPinnedNewsletterSelection)
          .mockImplementation(async () => {
            calls += 1;
            if (calls === 1) await close();
          });
        await drainNewsletterSends();

        expect(provider).not.toHaveBeenCalled();
        expect(await sendRow(sendId)).toMatchObject({
          ...unrouted,
          state: "queued",
          error,
        });
        const [released] = await attempts(sendId);
        expect(released).toMatchObject({ state: "released" });
        expect(released!.endedAt).not.toBeNull();
        expect((await budgets()).map((row) => row.reserved)).toEqual([0, 0]);

        await reopen();
        jest
          .mocked(infrastructure.verifyPinnedNewsletterSelection)
          .mockResolvedValue(undefined);
        await makeDue(sendId);
        await drainNewsletterSends();
        expect(await sendRow(sendId)).toMatchObject({
          state: "accepted",
          attempts: 2,
        });
        expect((await attempts(sendId)).map((row) => row.state)).toEqual([
          "released",
          "accepted",
        ]);
        expect((await budgets()).map((row) => row.reserved)).toEqual([1, 1]);
      },
    );

    it("gives the old window back when the window advances and charges the new one", async () => {
      const sendId = await queued();
      const claimedAt = Date.now();
      let calls = 0;
      jest
        .mocked(infrastructure.verifyPinnedNewsletterSelection)
        .mockImplementation(async () => {
          calls += 1;
          if (calls === 2) jest.setSystemTime(claimedAt + 90 * 60_000);
        });
      jest.useFakeTimers({
        now: claimedAt,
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
      await drainNewsletterSends();
      expect(provider).not.toHaveBeenCalled();
      expect(await sendRow(sendId)).toMatchObject({
        ...unrouted,
        state: "queued",
        error: "Capacity window advanced",
      });
      const hourly = async () =>
        (await budgets())
          .filter((row) => row.windowSeconds === 3600)
          .map((row) => [row.windowStart.getTime(), row.reserved])
          .sort();
      const firstHour = Math.floor(claimedAt / 3_600_000) * 3_600_000;
      expect(await hourly()).toEqual([[firstHour, 0]]);

      await seedReadiness(accountIds);
      await makeDue(sendId);
      await drainNewsletterSends();
      const laterHour =
        Math.floor((claimedAt + 90 * 60_000) / 3_600_000) * 3_600_000;
      expect(await hourly()).toEqual([
        [firstHour, 0],
        [laterHour, 1],
      ]);
      expect((await attempts(sendId)).map((row) => row.state)).toEqual([
        "released",
        "accepted",
      ]);
    });
  });

  it("does not inspect the provider or copy a credential at enqueue", async () => {
    const sendId = await queued();
    expect(infrastructure.resolveNewsletterSelection).not.toHaveBeenCalled();
    expect(
      infrastructure.verifyPinnedNewsletterSelection,
    ).not.toHaveBeenCalled();
    expect(await sendRow(sendId)).toMatchObject({
      ...unrouted,
      ipId: null,
      poolId: null,
      routingOverride: null,
    });
    const pinned = await queued({
      espSelection: { accountId: accountIds[1]!, mode: "automatic" },
    });
    expect(await sendRow(pinned)).toMatchObject({
      ...unrouted,
      routingOverride: { pin: { accountId: accountIds[1], mode: "automatic" } },
    });
  });

  it("keeps esp_selection_required and fails fast when no account authorizes the sender", async () => {
    const message = (result: BackendMessageSendResult) => {
      const failure = result._unsafeUnwrapErr();
      expect(failure).toMatchObject({
        type: InternalEventType.BadWorkspaceConfiguration,
        variant: {
          type: BadWorkspaceConfigurationType.MessageServiceProviderMisconfigured,
        },
      });
      return "message" in failure.variant ? failure.variant.message : undefined;
    };
    expect(message((await enqueue({ espSelection: null })).result)).toBe(
      "esp_selection_required",
    );
    await setDefaultRoute(newsletterId, null);
    expect(message((await enqueue()).result)).toBe("esp_selection_required");
    expect(
      message(
        (
          await enqueue({
            espSelection: { accountId: accountIds[1]!, mode: "automatic" },
            from: "editor@elsewhere.test",
          })
        ).result,
      ),
    ).toBe("no_route_for_sender");
    expect(
      await db()
        .select()
        .from(tables.newsletterSend)
        .where(eq(tables.newsletterSend.publisherId, publisherId)),
    ).toHaveLength(0);
  });

  it("routes a queued send's pin only to its account and floats unpinned sends with the default", async () => {
    const pinnedToFirst = await queued({
      espSelection: { accountId: accountIds[0]!, mode: "automatic" },
    });
    const unpinned = await queued();
    await setDefaultRoute(newsletterId, {
      accountId: accountIds[1]!,
      mode: "automatic",
    });
    await drainNewsletterSends();

    expect(await sendRow(pinnedToFirst)).toMatchObject({
      state: "accepted",
      accountId: accountIds[0],
    });
    expect(await sendRow(unpinned)).toMatchObject({
      state: "accepted",
      accountId: accountIds[1],
    });
    const [pinAttempt] = await attempts(pinnedToFirst);
    const [floatAttempt] = await attempts(unpinned);
    expect(pinAttempt).toMatchObject({
      accountId: accountIds[0],
      routeDecision: { source: "pin" },
    });
    expect(floatAttempt).toMatchObject({
      accountId: accountIds[1],
      routeDecision: { source: "policy" },
    });
    expect(provider.mock.calls.map(([call]) => call.apiKey).sort()).toEqual([
      "restricted-key-0",
      "restricted-key-1",
    ]);
  });

  it("defers with no route and no attempt when the pinned account cannot authorize the sender", async () => {
    const sendId = await queued();
    await db()
      .update(tables.sendingConnection)
      .set({ senderDomains: ["other.example.test"] })
      .where(eq(tables.sendingConnection.id, connectionIds[0]!));
    await drainNewsletterSends();
    expect(provider).not.toHaveBeenCalled();
    expect(await sendRow(sendId)).toMatchObject({
      ...unrouted,
      state: "queued",
      error: "No available route",
      attempts: 0,
    });
    expect(await attempts(sendId)).toEqual([]);
    expect(await budgets()).toEqual([]);
  });

  it("marks an abandoned in-flight attempt unknown together with its send", async () => {
    const sendId = await queued();
    await db()
      .insert(tables.newsletterSendAttempt)
      .values({
        sendId,
        attemptNo: 1,
        accountId: accountIds[0]!,
        connectionId: connectionIds[0]!,
        accountRevision: 1,
        connectionRevision: 1,
        provider: "SendGrid",
        lane: { accountId: accountIds[0]!, mode: "automatic" },
        candidateIpIds: [ipIds[0]!],
        state: "submitting",
      });
    await db()
      .update(tables.newsletterSend)
      .set({
        state: "submitting",
        accountId: accountIds[0]!,
        accountRevision: 1,
        connectionId: connectionIds[0]!,
        connectionRevision: 1,
        selection: { accountId: accountIds[0]!, mode: "automatic" },
        candidateIpIds: [ipIds[0]!],
        attempts: 1,
        updatedAt: new Date(Date.now() - 11 * 60_000),
      })
      .where(eq(tables.newsletterSend.id, sendId));
    await drainNewsletterSends();
    expect(await sendRow(sendId)).toMatchObject({
      state: "unknown",
      accountId: accountIds[0],
    });
    expect(await attempts(sendId)).toMatchObject([
      { state: "unknown", failoverClass: "unknown", providerCode: "abandoned" },
    ]);
    expect(provider).not.toHaveBeenCalled();
  });

  it("reports sends with no claimed account as Unrouted, distinct from zero and from an account scope", async () => {
    const sendId = await queued();
    const before = await getPublisherDeliveryHealth(publisherId);
    expect(before.unrouted).toBe(1);
    expect(before.summary.sends).toBe(1);
    expect(before.accounts.map((row) => row.sends)).toEqual([0, 0]);
    expect(
      before.domains.some((row) => row.accountId === null && row.senderDomain),
    ).toBe(false);
    expect(
      (await getPublisherDeliveryHealth(publisherId, accountIds[0])).unrouted,
    ).toBeNull();

    await drainNewsletterSends();
    expect(await sendRow(sendId)).toMatchObject({ state: "accepted" });
    const after = await getPublisherDeliveryHealth(publisherId);
    expect(after.unrouted).toBe(0);
    expect(
      after.accounts.find((row) => row.accountId === accountIds[0])?.sends,
    ).toBe(1);
  });

  it("charges a second send its own reservation while a rate-limited retry reuses the first", async () => {
    provider.mockResolvedValueOnce(err({ code: 429 }));
    const first = await queued();
    await drainNewsletterSends();
    const second = await queued();
    await makeDue(first);
    await drainNewsletterSends();
    const rows = await db()
      .select()
      .from(tables.newsletterSendAttempt)
      .where(
        and(inArray(tables.newsletterSendAttempt.sendId, [first, second])),
      );
    expect(rows).toHaveLength(3);
    expect((await budgets()).map((row) => row.reserved)).toEqual([2, 2]);
  });
});
