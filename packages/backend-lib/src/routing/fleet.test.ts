/** @group serial */
/* eslint-disable @typescript-eslint/consistent-type-assertions, no-await-in-loop, no-underscore-dangle, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import ResponseError from "@sendgrid/helpers/classes/response-error";
import type { ClientResponse } from "@sendgrid/mail";
import { randomUUID } from "crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { err, ok, Result } from "neverthrow";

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
  newsletterMailboxHash,
  sendNewsletterEmail,
} from "../newsletterDelivery";
import * as infrastructure from "../newsletterInfrastructure";
import { listPublisherAudit } from "../publisherAudit";
import { encrypt } from "../secrets";
import { sendgridAdapter } from "../sendingAdapters/sendgrid";
import { ChannelType, EmailProviderType, InternalEventType } from "../types";
import { createWorkspace } from "../workspaces";
import { getFleet, setFleetState, setTruckState } from "./fleet";
import {
  ACCOUNT_SCOPE,
  claimProbes,
  domainScope,
  refreshTruckHealth,
} from "./health";
import { previewRoute } from "./select";
import { putRoutingPolicy } from "./store";

type Behavior = () => Promise<Result<ClientResponse | null, ResponseError>>;

// clock-only fake timers
const CLOCK_ONLY = [
  "hrtime",
  "nextTick",
  "performance",
  "queueMicrotask",
  "setImmediate",
  "clearImmediate",
  "setInterval",
  "clearInterval",
  "setTimeout",
  "clearTimeout",
] as const;

jest.setTimeout(60_000);

describe("truck state and health", () => {
  let publisherId: string;
  let newsletterId: string;
  let accountIds: string[];
  let connectionIds: string[];
  let ipIds: string[];
  let restoreSecret: () => void;
  let previousTracking: boolean;
  let provider: jest.SpyInstance;
  let verify: jest.SpyInstance;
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
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    const created = await createWorkspace({ name: randomUUID() }).then(unwrap);
    newsletterId = created.id;
    await db()
      .insert(tables.newsletter)
      .values({
        workspaceId: newsletterId,
        publisherId,
        slug: "fleet-fixture",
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
        customHostnameId: "fixture-fleet",
      });
    accountIds = [randomUUID(), randomUUID(), randomUUID()];
    connectionIds = [randomUUID(), randomUUID(), randomUUID()];
    ipIds = [randomUUID(), randomUUID(), randomUUID()];
    for (let i = 0; i < 3; i++) {
      await db()
        .insert(tables.publisherSendgridAccount)
        .values({
          id: accountIds[i]!,
          publisherId,
          name: `Fleet account ${i}`,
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
          username: `subuser-fleet-${i}`,
          administrativeEmail: `admin-${i}@example.com`,
          encryptedApiKey: encrypt(`fleet-key-${i}`),
          senderDomains: ["example.com"],
          webhookKeys: [],
          status: "ready" as const,
        });
      await db()
        .insert(tables.sendingIp)
        .values({
          id: ipIds[i]!,
          canonicalIpId: ipIds[i]!,
          accountId: accountIds[i]!,
          publisherId,
          address: `192.0.2.${150 + i}`,
          status: "active",
          providerVerifiedAt: new Date(),
          verifiedAccountRevision: 1,
          hourlyLimit: 10,
          dailyLimit: 10,
        });
    }
    await seedReadiness(accountIds);
    verify = jest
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
      .delete(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId));
    await db()
      .delete(tables.routingPolicy)
      .where(eq(tables.routingPolicy.publisherId, publisherId));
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

  const automatic = (index: number, extra: Record<string, unknown> = {}) => ({
    accountId: accountIds[index]!,
    lane: { mode: "automatic" as const },
    ...extra,
  });
  const keyOf = (accountId: string) =>
    `fleet-key-${accountIds.indexOf(accountId)}`;
  async function setDefault(
    entries: ReturnType<typeof automatic>[],
    extra: {
      breaker?: tables.BreakerOverrides;
      maxTruckAttempts?: number;
    } = {},
  ) {
    await putRoutingPolicy({ publisherId, entries, actor: "test", ...extra });
  }
  async function enqueue(mailbox: string) {
    const logicalMessageId = randomUUID();
    const from = "editor@example.com";
    const html = "<p>Hello</p>";
    const result = await sendNewsletterEmail({
      workspaceId: newsletterId,
      publisherId,
      userId: `contact-${mailbox}`,
      logicalMessageId,
      recipients: [mailbox],
      from,
      tags: { messageId: logicalMessageId, userId: `contact-${mailbox}` },
      mailData: { from, to: mailbox, subject: "Fleet", html },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from,
          to: mailbox,
          body: html,
          subject: "Fleet",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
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
  async function due(id: string) {
    await db()
      .update(tables.newsletterSend)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, id));
  }
  async function health(accountId: string, scope = ACCOUNT_SCOPE) {
    const [row] = await db()
      .select()
      .from(tables.sendingTruckHealth)
      .where(
        and(
          eq(tables.sendingTruckHealth.accountId, accountId),
          eq(tables.sendingTruckHealth.scopeKind, scope.kind),
          eq(tables.sendingTruckHealth.scopeKey, scope.key),
        ),
      );
    return row;
  }
  async function candidates(sendId: string) {
    const rows = await attempts(sendId);
    return rows.at(-1)?.routeDecision?.candidates as
      | { accountId: string; result: string }[]
      | undefined;
  }
  async function firstTwo(mailbox: string) {
    const preview = await previewRoute({
      publisherId,
      newsletterId,
      mailboxHash: newsletterMailboxHash(mailbox),
    });
    return preview.candidates.map((candidate) => candidate.accountId);
  }
  // advance the clock and keep readiness fresh
  async function advance(seconds: number) {
    jest.setSystemTime(new Date(Date.now() + seconds * 1000));
    await seedReadiness(accountIds, new Date());
  }

  describe("after a refusal", () => {
    it("makes the next send for a different contact skip the refused truck without spending an attempt on it", async () => {
      await setDefault([automatic(0), automatic(1)]);
      const [a, b] = await firstTwo("first@example.com");
      behaviors.set(keyOf(a!), refuse(401));
      const first = await enqueue("first@example.com");
      await drainNewsletterSends();
      await due(first);
      await drainNewsletterSends();
      expect((await attempts(first)).map((row) => row.accountId)).toEqual([
        a,
        b,
      ]);

      // a contact that ranks the same truck first
      let second: string | undefined;
      for (let i = 0; i < 200 && !second; i++) {
        const mailbox = `other-${i}@example.com`;
        if ((await firstTwo(mailbox))[0] === a) second = await enqueue(mailbox);
      }
      expect(second).toBeDefined();
      const calls = provider.mock.calls.length;
      await drainNewsletterSends();
      expect(await attempts(second!)).toMatchObject([
        { accountId: b, state: "accepted" },
      ]);
      expect(provider.mock.calls.length).toBe(calls + 1);
      expect(await candidates(second!)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ accountId: a, result: "deferred" }),
        ]),
      );
      expect(await health(a!)).toMatchObject({
        consecutiveFaults: 1,
        lastFaultClass: "refused_truck",
        lastFaultCode: "401",
      });
    });

    it("lets message-class rejections pass without counting a fault", async () => {
      await setDefault([automatic(0), automatic(1)]);
      const mailbox = "bad@example.com";
      const [a] = await firstTwo(mailbox);
      behaviors.set(keyOf(a!), refuse(422));
      const sendId = await enqueue(mailbox);
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({ state: "rejected" });
      expect(await health(a!)).toMatchObject({
        consecutiveFaults: 0,
        faultTimes: [],
        deferUntil: null,
      });
    });

    it("records a scope fault when the live check of the chosen truck fails, and routes on within the same claim", async () => {
      await setDefault([automatic(0), automatic(1)]);
      const mailbox = "verify@example.com";
      const [a, b] = await firstTwo(mailbox);
      verify.mockImplementation(({ accountId }) =>
        accountId === a
          ? Promise.reject(
              new infrastructure.NewsletterInfrastructureError(
                409,
                "esp_account_not_ready",
              ),
            )
          : Promise.resolve(undefined),
      );
      const sendId = await enqueue(mailbox);
      await drainNewsletterSends();
      expect(await attempts(sendId)).toMatchObject([
        { accountId: b, state: "accepted" },
      ]);
      expect(await health(a!)).toMatchObject({
        consecutiveFaults: 1,
        lastFaultClass: "verification_failed",
        lastFaultCode: "esp_account_not_ready",
      });
      expect((await health(a!))!.deferUntil!.getTime()).toBeGreaterThan(
        Date.now(),
      );
    });

    it("scopes a 403 to the sending domain and leaves the account scope clean", async () => {
      await setDefault([automatic(0), automatic(1)]);
      const mailbox = "scope@example.com";
      const [a] = await firstTwo(mailbox);
      behaviors.set(keyOf(a!), refuse(403));
      const sendId = await enqueue(mailbox);
      await drainNewsletterSends();
      expect(await health(a!, domainScope("example.com"))).toMatchObject({
        consecutiveFaults: 1,
        lastFaultCode: "403",
      });
      expect(await health(a!)).toBeDefined();
      expect((await health(a!))!.consecutiveFaults).toBe(0);
      expect(await sendRow(sendId)).toMatchObject({ state: "queued" });
    });
  });

  describe("circuit breaker with a fake clock", () => {
    it("opens after three truck faults, skips the truck, admits one probe after the cooldown, doubles on a failed probe and closes on an accepted one", async () => {
      jest.useFakeTimers({ now: new Date(), doNotFake: [...CLOCK_ONLY] });
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      const [a, b] = accountIds as [string, string];
      behaviors.set(keyOf(a), refuse(401));
      const run = async (mailbox: string) => {
        const id = await enqueue(mailbox);
        await drainNewsletterSends();
        await due(id);
        await drainNewsletterSends();
        return id;
      };

      for (const n of [1, 2, 3]) {
        const id = await run(`trip-${n}@example.com`);
        expect((await attempts(id)).map((row) => row.accountId)).toEqual([
          a,
          b,
        ]);
        await advance(121);
      }
      expect(await health(a)).toMatchObject({
        state: "open",
        cooldownSeconds: 300,
      });

      // open: skipped without an attempt
      const callsBefore = provider.mock.calls.length;
      const skipped = await run("skipped@example.com");
      expect((await attempts(skipped)).map((row) => row.accountId)).toEqual([
        b,
      ]);
      expect(provider.mock.calls.length).toBe(callsBefore + 1);
      expect(await candidates(skipped)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ accountId: a, result: "circuit_open" }),
        ]),
      );

      // half open: one probe, refused again, cooldown doubles
      await advance(400);
      const probe = await run("probe-1@example.com");
      expect((await attempts(probe)).map((row) => row.accountId)).toEqual([
        a,
        b,
      ]);
      expect(await health(a)).toMatchObject({
        state: "open",
        cooldownSeconds: 600,
        probeSendId: null,
      });

      // accepted probe closes
      behaviors.delete(keyOf(a));
      await advance(601);
      const closing = await run("probe-2@example.com");
      expect((await attempts(closing)).map((row) => row.accountId)).toEqual([
        a,
      ]);
      expect(await health(a)).toMatchObject({
        state: "ok",
        cooldownSeconds: 0,
        consecutiveFaults: 0,
        faultTimes: [],
        probeSendId: null,
      });
    });

    it("admits a single probe at a time and frees the slot for the next claim", async () => {
      const a = accountIds[0]!;
      const now = new Date();
      await db()
        .update(tables.sendingTruckHealth)
        .set({
          state: "open",
          openUntil: new Date(now.getTime() - 1000),
          cooldownSeconds: 300,
        })
        .where(eq(tables.sendingTruckHealth.accountId, a));
      const [s1, s2] = [randomUUID(), randomUUID()];
      expect(
        await db().transaction((tx) =>
          claimProbes(tx, {
            accountId: a,
            scopes: [ACCOUNT_SCOPE],
            sendId: s1,
            now,
          }),
        ),
      ).toBe(true);
      expect(
        await db().transaction((tx) =>
          claimProbes(tx, {
            accountId: a,
            scopes: [ACCOUNT_SCOPE],
            sendId: s2,
            now,
          }),
        ),
      ).toBe(false);
      expect(await health(a)).toMatchObject({
        state: "half_open",
        probeSendId: s1,
      });
      expect(
        await db().transaction((tx) =>
          claimProbes(tx, {
            accountId: a,
            scopes: [ACCOUNT_SCOPE],
            sendId: s2,
            now: new Date(now.getTime() + 601_000),
          }),
        ),
      ).toBe(true);
    });

    it("uses breaker overrides from the routing policy", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })], {
        breaker: { faultThreshold: 1, cooldownSeconds: 50 },
      });
      const a = accountIds[0]!;
      behaviors.set(keyOf(a), refuse(429));
      const id = await enqueue("override@example.com");
      await drainNewsletterSends();
      expect(await health(a)).toMatchObject({
        state: "open",
        cooldownSeconds: 50,
      });
      expect(id).toBeDefined();
    });
  });

  describe("availability", () => {
    it("honors an account or sending-domain deferral until it ends", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      const [a, b] = accountIds as [string, string];
      await db()
        .update(tables.sendingTruckHealth)
        .set({ deferUntil: new Date(Date.now() + 60_000) })
        .where(eq(tables.sendingTruckHealth.accountId, a));
      let id = await enqueue("defer-1@example.com");
      await drainNewsletterSends();
      expect((await attempts(id)).map((row) => row.accountId)).toEqual([b]);

      await db()
        .update(tables.sendingTruckHealth)
        .set({ deferUntil: null })
        .where(eq(tables.sendingTruckHealth.accountId, a));
      await db()
        .insert(tables.sendingTruckHealth)
        .values({
          accountId: a,
          scopeKind: "domain",
          scopeKey: "example.com",
          deferUntil: new Date(Date.now() + 60_000),
        });
      id = await enqueue("defer-2@example.com");
      await drainNewsletterSends();
      expect((await attempts(id)).map((row) => row.accountId)).toEqual([b]);

      await db()
        .update(tables.sendingTruckHealth)
        .set({ deferUntil: new Date(Date.now() - 1000) })
        .where(eq(tables.sendingTruckHealth.accountId, a));
      id = await enqueue("defer-3@example.com");
      await drainNewsletterSends();
      expect((await attempts(id)).map((row) => row.accountId)).toEqual([a]);
    });

    it("excludes a truck whose readiness snapshot is stale, missing or failed", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      const [a, b] = accountIds as [string, string];
      await seedReadiness([a], new Date(Date.now() - 301_000));
      let id = await enqueue("stale@example.com");
      await drainNewsletterSends();
      expect((await attempts(id)).map((row) => row.accountId)).toEqual([b]);
      expect(await candidates(id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ accountId: a, result: "readiness_stale" }),
        ]),
      );

      await db()
        .delete(tables.sendingTruckHealth)
        .where(eq(tables.sendingTruckHealth.accountId, a));
      id = await enqueue("missing@example.com");
      await drainNewsletterSends();
      expect(
        (await candidates(id))!.find((c) => c.accountId === a),
      ).toMatchObject({ result: "readiness_stale" });

      await seedReadiness([a], new Date(), false);
      id = await enqueue("failed@example.com");
      await drainNewsletterSends();
      expect(
        (await candidates(id))!.find((c) => c.accountId === a),
      ).toMatchObject({ result: "readiness_failed" });
      const preview = await previewRoute({ publisherId, newsletterId });
      expect(
        preview.candidates.find((candidate) => candidate.accountId === a),
      ).toMatchObject({ available: false, reason: "readiness_failed" });

      await seedReadiness([a]);
      id = await enqueue("fresh@example.com");
      await drainNewsletterSends();
      expect((await attempts(id)).map((row) => row.accountId)).toEqual([a]);
    });

    it("shows operator state and circuit reasons in the preview", async () => {
      await setDefault([automatic(0), automatic(1), automatic(2)]);
      await setTruckState({
        publisherId,
        accountId: accountIds[0]!,
        state: "paused",
        actor: "test",
      });
      await setTruckState({
        publisherId,
        accountId: accountIds[1]!,
        state: "draining",
        actor: "test",
      });
      await db()
        .update(tables.sendingTruckHealth)
        .set({ state: "open", openUntil: new Date(Date.now() + 60_000) })
        .where(eq(tables.sendingTruckHealth.accountId, accountIds[2]!));
      const preview = await previewRoute({ publisherId, newsletterId });
      const reasons = Object.fromEntries(
        preview.candidates.map((c) => [c.accountId, c.reason]),
      );
      expect(reasons).toEqual({
        [accountIds[0]!]: "truck_paused",
        [accountIds[1]!]: "truck_draining",
        [accountIds[2]!]: "circuit_open",
      });
    });
  });

  describe("operator state", () => {
    it("routes queued mail around a paused truck and returns to it when resumed", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      const [a, b] = accountIds as [string, string];
      const queued = await enqueue("paused-1@example.com");
      await setTruckState({
        publisherId,
        accountId: a,
        state: "paused",
        reason: "maintenance",
        actor: "test",
      });
      await drainNewsletterSends();
      expect((await attempts(queued)).map((row) => row.accountId)).toEqual([b]);
      expect(await candidates(queued)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ accountId: a, result: "truck_paused" }),
        ]),
      );
      await setTruckState({
        publisherId,
        accountId: a,
        state: "active",
        actor: "test",
      });
      const next = await enqueue("paused-2@example.com");
      await drainNewsletterSends();
      expect((await attempts(next)).map((row) => row.accountId)).toEqual([a]);
    });

    it("finishes an in-flight attempt on a truck that starts draining and sends nothing new to it", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      const [a, b] = accountIds as [string, string];
      behaviors.set(keyOf(a), async () => {
        await setTruckState({
          publisherId,
          accountId: a,
          state: "draining",
          actor: "test",
        });
        return accepted();
      });
      const inflight = await enqueue("drain-1@example.com");
      const later = await enqueue("drain-2@example.com");
      await drainNewsletterSends();
      expect(await sendRow(inflight)).toMatchObject({
        state: "accepted",
        accountId: a,
      });
      expect((await attempts(later)).map((row) => row.accountId)).toEqual([b]);
    });

    it("never chooses a retired truck", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      const [a, b] = accountIds as [string, string];
      await setTruckState({
        publisherId,
        accountId: a,
        state: "retired",
        actor: "test",
      });
      const id = await enqueue("retired@example.com");
      await drainNewsletterSends();
      expect((await attempts(id)).map((row) => row.accountId)).toEqual([b]);
      expect(await candidates(id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ accountId: a, result: "truck_retired" }),
        ]),
      );
    });

    it("pause all defers every send with no attempt consumed, keeps expiry terminal and resume all restores only what it paused", async () => {
      await setDefault([automatic(0), automatic(1), automatic(2)]);
      await setTruckState({
        publisherId,
        accountId: accountIds[2]!,
        state: "paused",
        actor: "operator",
      });
      const paused = await setFleetState({
        publisherId,
        action: "pause_all",
        reason: "provider incident",
        actor: "operator",
      });
      expect(paused.affected.sort()).toEqual(
        [accountIds[0]!, accountIds[1]!].sort(),
      );
      const id = await enqueue("pause-all@example.com");
      await drainNewsletterSends();
      expect(await sendRow(id)).toMatchObject({
        state: "queued",
        attempts: 0,
        error: "No available route",
      });
      expect(await attempts(id)).toEqual([]);
      expect(provider).not.toHaveBeenCalled();

      const expired = await enqueue("pause-all-expired@example.com");
      await db()
        .update(tables.newsletterSend)
        .set({
          expiresAt: new Date(Date.now() - 1000),
          nextAttemptAt: new Date(0),
        })
        .where(eq(tables.newsletterSend.id, expired));
      await drainNewsletterSends();
      expect(await sendRow(expired)).toMatchObject({
        state: "suppressed",
        error: "Expired",
      });

      const resumed = await setFleetState({
        publisherId,
        action: "resume_all",
        actor: "operator",
      });
      expect(resumed.affected.sort()).toEqual(
        [accountIds[0]!, accountIds[1]!].sort(),
      );
      const states = await db()
        .select({
          id: tables.publisherSendgridAccount.id,
          state: tables.publisherSendgridAccount.operatorState,
        })
        .from(tables.publisherSendgridAccount)
        .where(inArray(tables.publisherSendgridAccount.id, accountIds));
      expect(
        Object.fromEntries(states.map((row) => [row.id, row.state])),
      ).toEqual({
        [accountIds[0]!]: "active",
        [accountIds[1]!]: "active",
        [accountIds[2]!]: "paused",
      });
      await due(id);
      await drainNewsletterSends();
      expect(await sendRow(id)).toMatchObject({ state: "accepted" });
    });

    it("audits each state action in its own transaction, listing affected accounts once for fleet actions", async () => {
      await setTruckState({
        publisherId,
        accountId: accountIds[0]!,
        state: "paused",
        reason: "rotate key",
        actor: "member:1",
      });
      await setTruckState({
        publisherId,
        accountId: accountIds[0]!,
        state: "paused",
        actor: "member:1",
      });
      await setFleetState({
        publisherId,
        action: "pause_all",
        actor: "api-key:2",
      });
      await setFleetState({
        publisherId,
        action: "pause_all",
        actor: "api-key:2",
      });
      const { items } = await listPublisherAudit(publisherId, {
        action: "fleet.",
        limit: 20,
      });
      expect(items.map((item) => item.action).sort()).toEqual([
        "fleet.pause_all",
        "fleet.truck_state",
      ]);
      const single = items.find((item) => item.action === "fleet.truck_state")!;
      expect(single).toMatchObject({
        actor: "member:1",
        targetId: accountIds[0],
        previous: { state: "active" },
        next: { state: "paused", reason: "rotate key" },
      });
      const all = items.find((item) => item.action === "fleet.pause_all")!;
      expect(all.actor).toBe("api-key:2");
      expect((all.next as { accountIds: string[] }).accountIds.sort()).toEqual(
        [accountIds[1]!, accountIds[2]!].sort(),
      );
    });

    it("rejects a foreign account", async () => {
      await expect(
        setTruckState({
          publisherId,
          accountId: randomUUID(),
          state: "paused",
          actor: "test",
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe("fleet list", () => {
    it("reports unknown capacity as null, distinct from an exhausted zero", async () => {
      const lone = randomUUID();
      await db()
        .insert(tables.publisherSendgridAccount)
        .values({ id: lone, publisherId, name: "No IPs" });
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 1, dailyLimit: 1 })
        .where(eq(tables.sendingIp.id, ipIds[0]!));
      await setDefault([automatic(0)]);
      await enqueue("capacity@example.com");
      await drainNewsletterSends();
      const fleet = await getFleet(publisherId);
      const byId = Object.fromEntries(
        fleet.trucks.map((t) => [t.accountId, t]),
      );
      expect(byId[lone]!.capacity).toBeNull();
      expect(byId[accountIds[0]!]!.capacity).toMatchObject({
        reserved: 1,
        limit: 1,
        remaining: 0,
      });
      expect(byId[accountIds[1]!]!.capacity).toMatchObject({
        limit: 10,
        reserved: 0,
        remaining: 10,
      });
      expect(byId[accountIds[0]!]!.sent24h).toBe(1);
      expect(byId[accountIds[0]!]!.lastAcceptedAt).not.toBeNull();
      expect(byId[lone]!.lastAcceptedAt).toBeNull();
      expect(byId[lone]!.readiness).toMatchObject({
        ready: null,
        fresh: false,
      });
      await db()
        .delete(tables.publisherSendgridAccount)
        .where(eq(tables.publisherSendgridAccount.id, lone));
    });

    it("reports operator state, degraded health and recent fault counts", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      behaviors.set(keyOf(accountIds[0]!), refuse(401));
      await enqueue("fleet-fault@example.com");
      await drainNewsletterSends();
      await setTruckState({
        publisherId,
        accountId: accountIds[2]!,
        state: "draining",
        actor: "test",
      });
      const { trucks } = await getFleet(publisherId);
      const a = trucks.find((t) => t.accountId === accountIds[0])!;
      expect(a.health).toMatchObject({
        health: "degraded",
        recentFaults: 1,
        lastFaultCode: "401",
      });
      expect(a.health.deferUntil).not.toBeNull();
      expect(a.refused24h).toBe(1);
      expect(trucks.find((t) => t.accountId === accountIds[2])).toMatchObject({
        operatorState: "draining",
      });
    });
  });

  describe("readiness refresh", () => {
    it("records each truck's snapshot and survives one failing inspection", async () => {
      await db()
        .delete(tables.sendingTruckHealth)
        .where(inArray(tables.sendingTruckHealth.accountId, accountIds));
      jest
        .spyOn(sendgridAdapter, "inspect")
        .mockImplementation(async ({ account }) => {
          if (account.id === accountIds[1])
            throw new Error("provider unreachable");
          return account.id === accountIds[0]
            ? { ready: true, findings: [] }
            : { ready: false, findings: ["signed_webhook_not_ready"] };
        });
      const result = await refreshTruckHealth();
      expect(result).toMatchObject({ failed: 1 });
      expect((await health(accountIds[0]!))!.readiness).toEqual({
        ready: true,
        findings: [],
      });
      expect((await health(accountIds[1]!))!.readiness).toEqual({
        ready: false,
        findings: ["inspection_failed"],
      });
      expect((await health(accountIds[2]!))!.readiness).toEqual({
        ready: false,
        findings: ["signed_webhook_not_ready"],
      });
      expect((await health(accountIds[0]!))!.lastInspectedAt).not.toBeNull();
    });

    it("skips retired trucks", async () => {
      await setTruckState({
        publisherId,
        accountId: accountIds[0]!,
        state: "retired",
        actor: "test",
      });
      const inspect = jest
        .spyOn(sendgridAdapter, "inspect")
        .mockResolvedValue({ ready: true, findings: [] });
      await refreshTruckHealth();
      expect(
        inspect.mock.calls.some(
          ([truck]) => truck.account.id === accountIds[0],
        ),
      ).toBe(false);
    });
  });
});
