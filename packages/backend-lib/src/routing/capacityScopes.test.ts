/** @group serial */
/* eslint-disable no-await-in-loop, no-underscore-dangle, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import ResponseError from "@sendgrid/helpers/classes/response-error";
import type { ClientResponse } from "@sendgrid/mail";
import { randomUUID } from "crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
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
  sendNewsletterEmail,
} from "../newsletterDelivery";
import * as infrastructure from "../newsletterInfrastructure";
import { listPublisherAudit } from "../publisherAudit";
import { encrypt } from "../secrets";
import {
  newsletterCapacityLimits,
  releaseCharges,
  reserveCapacity,
} from "../sendingAdapters/capacity";
import { sendgridAdapter } from "../sendingAdapters/sendgrid";
import { ChannelType, EmailProviderType, InternalEventType } from "../types";
import { createWorkspace } from "../workspaces";
import { getFleet } from "./fleet";
import {
  candidateHeadroom,
  deleteScopePolicy,
  listScopePolicies,
  putScopePolicy,
} from "./scopes";
import { previewRoute } from "./select";
import { putRoutingPolicy } from "./store";

type Behavior = () => Promise<Result<ClientResponse | null, ResponseError>>;

jest.setTimeout(60_000);

describe("capacity scopes", () => {
  let publisherId: string;
  let newsletterIds: string[];
  let accountIds: string[];
  let connectionIds: string[];
  let ipIds: string[];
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
          slug: `scope-fixture-${i}`,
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
          customHostnameId: `fixture-scope-${i}`,
        });
    }
    accountIds = [randomUUID(), randomUUID(), randomUUID()];
    connectionIds = [randomUUID(), randomUUID(), randomUUID()];
    ipIds = [randomUUID(), randomUUID(), randomUUID()];
    for (let i = 0; i < 3; i++) {
      await db()
        .insert(tables.publisherSendgridAccount)
        .values({
          id: accountIds[i]!,
          publisherId,
          name: `Scope account ${i}`,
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
          username: `subuser-scope-${i}`,
          administrativeEmail: `admin-${i}@example.com`,
          encryptedApiKey: encrypt(`scope-key-${i}`),
          senderDomains: ["example.com", "other.example"],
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
          address: `192.0.2.${120 + i}`,
          status: "active",
          providerVerifiedAt: new Date(),
          verifiedAccountRevision: 1,
          hourlyLimit: 10,
          dailyLimit: 10,
        });
    }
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
      .where(inArray(workspace.id, [...newsletterIds, publisherId]));
  });

  const keyOf = (accountId: string) =>
    `scope-key-${accountIds.indexOf(accountId)}`;
  interface Entry {
    accountId: string;
    lane: { mode: "automatic" };
    tier?: number;
  }
  const automatic = (index: number, extra: { tier?: number } = {}): Entry => ({
    accountId: accountIds[index]!,
    lane: { mode: "automatic" },
    ...extra,
  });
  const setDefault = (entries: Entry[]) =>
    putRoutingPolicy({ publisherId, entries, actor: "test" });

  const policy = (
    index: number,
    scopeKind: "account" | "domain",
    extra: Partial<Parameters<typeof putScopePolicy>[0]> = {},
  ) =>
    putScopePolicy({
      publisherId,
      accountId: accountIds[index]!,
      scopeKind,
      ...(scopeKind === "domain" ? { scopeKey: "example.com" } : {}),
      status: "active",
      hourlyLimit: 100,
      dailyLimit: 1000,
      actor: "test",
      ...extra,
    });

  async function truck(index: number) {
    const [account] = await db()
      .select()
      .from(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.id, accountIds[index]!));
    const [connection] = await db()
      .select()
      .from(tables.sendingConnection)
      .where(eq(tables.sendingConnection.id, connectionIds[index]!));
    return { account: account!, connection: connection! };
  }
  async function reserve(
    index: number,
    now: Date,
    extra: {
      count?: number;
      fromDomain?: string | null;
      ips?: string[];
      held?: tables.AttemptCharge[];
      share?: { newsletterId: string; percent: number };
    } = {},
  ) {
    const value = await truck(index);
    return db().transaction((tx) =>
      reserveCapacity(
        tx,
        sendgridAdapter,
        {
          publisherId,
          recipientCount: extra.count ?? 1,
          accountId: accountIds[index]!,
          candidateIpIds: extra.ips ?? [ipIds[index]!],
          fromDomain:
            extra.fromDomain === undefined ? "example.com" : extra.fromDomain,
          ...(extra.share ? { share: extra.share } : {}),
        },
        value,
        now,
        extra.held ?? [],
      ),
    );
  }
  async function scopeBudgets() {
    return (
      await db()
        .select()
        .from(tables.sendingScopeBudget)
        .where(inArray(tables.sendingScopeBudget.accountId, accountIds))
    )
      .sort(
        (a, b) =>
          accountIds.indexOf(a.accountId) - accountIds.indexOf(b.accountId) ||
          a.scopeKind.localeCompare(b.scopeKind) ||
          a.windowStart.getTime() - b.windowStart.getTime() ||
          a.windowSeconds - b.windowSeconds,
      )
      .map((row) => [
        accountIds.indexOf(row.accountId),
        row.scopeKind,
        row.windowStart.toISOString(),
        row.windowSeconds,
        row.reserved,
      ]);
  }
  const reservedOf = async () => (await scopeBudgets()).map((row) => row[4]);
  async function ipBudgets(ids: string[]) {
    return (
      await db()
        .select()
        .from(tables.sendingIpBudget)
        .where(inArray(tables.sendingIpBudget.ipId, ids))
    )
      .sort((a, b) => a.windowSeconds - b.windowSeconds)
      .map((row) => row.reserved);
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
      mailData: { from, to: mailbox, subject: "Scopes", html },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from,
          to: mailbox,
          body: html,
          subject: "Scopes",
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
  async function due(id: string) {
    await db()
      .update(tables.newsletterSend)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, id));
  }

  const NOON = new Date("2026-12-03T12:00:00.000Z");

  describe("reservation", () => {
    it("charges nothing anywhere when one scope is full", async () => {
      await policy(0, "account", { hourlyLimit: 5, dailyLimit: 50 });
      await policy(0, "domain", { hourlyLimit: 1, dailyLimit: 50 });
      const first = await reserve(0, NOON);
      expect(first).toHaveLength(6);
      expect(new Set(first!.map((charge) => charge.scopeKind))).toEqual(
        new Set(["ip", "account", "domain"]),
      );
      const before = await scopeBudgets();
      expect(before.map((row) => row[4])).toEqual([1, 1, 1, 1]);
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);

      // domain hourly full, account and IP have room
      expect(await reserve(0, NOON)).toBeNull();
      expect(await scopeBudgets()).toEqual(before);
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);

      // account full, domain and IP have room
      await policy(0, "domain", { hourlyLimit: 100, dailyLimit: 1000 });
      await policy(0, "account", { hourlyLimit: 1, dailyLimit: 50 });
      expect(await reserve(0, NOON)).toBeNull();
      expect(await scopeBudgets()).toEqual(before);
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);
    });

    it("charges no scope when the IP is full", async () => {
      await policy(0, "account", { hourlyLimit: 5, dailyLimit: 50 });
      await policy(0, "domain");
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 1, dailyLimit: 1 })
        .where(eq(tables.sendingIp.id, ipIds[0]!));
      expect(await reserve(0, NOON)).toHaveLength(6);
      const before = await scopeBudgets();
      expect(await reserve(0, NOON)).toBeNull();
      expect(await scopeBudgets()).toEqual(before);
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);
    });

    it("counts whole days and hours in UTC and rolls over at midnight", async () => {
      await policy(0, "account", { hourlyLimit: 100, dailyLimit: 1 });
      expect(
        await reserve(0, new Date("2026-12-03T23:59:00.000Z")),
      ).toHaveLength(4);
      expect(await reserve(0, new Date("2026-12-03T23:59:30.000Z"))).toBeNull();
      expect(
        await reserve(0, new Date("2026-12-04T00:00:01.000Z")),
      ).toHaveLength(4);
      expect(await reserve(0, new Date("2026-12-04T00:30:00.000Z"))).toBeNull();
      expect(await scopeBudgets()).toEqual([
        [0, "account", "2026-12-03T00:00:00.000Z", 86400, 1],
        [0, "account", "2026-12-03T23:00:00.000Z", 3600, 1],
        [0, "account", "2026-12-04T00:00:00.000Z", 3600, 1],
        [0, "account", "2026-12-04T00:00:00.000Z", 86400, 1],
      ]);
    });

    it("never admits a paused scope, which is the default for a new policy", async () => {
      await putScopePolicy({
        publisherId,
        accountId: accountIds[0]!,
        scopeKind: "account",
        hourlyLimit: 100,
        dailyLimit: 1000,
        actor: "test",
      });
      const [created] = (await listScopePolicies(publisherId)).scopes;
      expect(created).toMatchObject({ status: "paused" });
      expect(await reserve(0, NOON)).toBeNull();
      expect(await scopeBudgets()).toEqual([]);
      expect(await ipBudgets([ipIds[0]!])).toEqual([]);
      await policy(0, "account");
      expect(await reserve(0, NOON)).not.toBeNull();
    });

    it("pauses a domain scope for its own domain only", async () => {
      await policy(0, "domain", { status: "paused" });
      expect(await reserve(0, NOON)).toBeNull();
      expect(
        await reserve(0, NOON, { fromDomain: "other.example" }),
      ).toHaveLength(2);
      expect(await reserve(0, NOON, { fromDomain: null })).toHaveLength(2);
    });

    it("does not limit a truck without IPs and without policies, and limits it by its account policy once one exists", async () => {
      const ipless = { ...sendgridAdapter, capacityScopes: () => [] };
      const value = await truck(0);
      const run = () =>
        db().transaction((tx) =>
          reserveCapacity(
            tx,
            ipless,
            {
              publisherId,
              recipientCount: 1,
              accountId: accountIds[0]!,
              candidateIpIds: [],
              fromDomain: "example.com",
            },
            value,
            NOON,
          ),
        );
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      expect(await scopeBudgets()).toEqual([]);
      await policy(0, "account", { hourlyLimit: 1, dailyLimit: 5 });
      expect(await run()).toHaveLength(2);
      expect(await run()).toBeNull();
    });

    it("leaves an account without policies exactly as before", async () => {
      const charges = await reserve(0, NOON);
      expect(charges!.map((charge) => charge.scopeKind)).toEqual(["ip", "ip"]);
      expect(await scopeBudgets()).toEqual([]);
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);
      // another account's policy does not apply
      await policy(1, "account", { status: "paused" });
      expect(await reserve(0, NOON)).toHaveLength(2);
    });

    it("keeps one canonical IP budget shared by two trucks while scopes stay per account", async () => {
      const alias = randomUUID();
      await db().insert(tables.sendingIp).values({
        id: alias,
        canonicalIpId: ipIds[0]!,
        accountId: accountIds[1]!,
        publisherId,
        address: "192.0.2.120",
        status: "active",
        providerVerifiedAt: new Date(),
        verifiedAccountRevision: 1,
        hourlyLimit: 10,
        dailyLimit: 10,
      });
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 1, dailyLimit: 5 })
        .where(eq(tables.sendingIp.id, alias));
      await policy(0, "account");
      await policy(1, "account");
      expect(await reserve(0, NOON)).not.toBeNull();
      // the peer's stricter limit applies to the shared root
      expect(await reserve(1, NOON, { ips: [alias] })).toBeNull();
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);
      expect((await scopeBudgets()).filter((row) => row[0] === 1)).toEqual([]);
      expect(await ipBudgets([alias])).toEqual([]);
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 10 })
        .where(eq(tables.sendingIp.id, alias));
      expect(await reserve(1, NOON, { ips: [alias] })).not.toBeNull();
      expect(await ipBudgets([ipIds[0]!])).toEqual([2, 2]);
      expect((await scopeBudgets()).map((row) => [row[0], row[4]])).toEqual([
        [0, 1],
        [0, 1],
        [1, 1],
        [1, 1],
      ]);
    });

    it("returns every scope when the reservation is released, and keeps held windows uncharged twice", async () => {
      const [newsletterId] = newsletterIds;
      await policy(0, "account", { hourlyLimit: 10, dailyLimit: 100 });
      await policy(0, "domain");
      const share = { newsletterId: newsletterId!, percent: 50 };
      const charges = await reserve(0, NOON, { count: 2, share });
      expect(charges).toHaveLength(6);
      expect(charges!.filter((charge) => charge.newsletterId)).toHaveLength(6);
      expect(await reservedOf()).toEqual([2, 2, 2, 2]);
      const usage = await db()
        .select()
        .from(tables.newsletterScopeUsage)
        .where(eq(tables.newsletterScopeUsage.newsletterId, newsletterId!));
      expect(usage.map((row) => row.reserved)).toEqual([2, 2, 2, 2]);

      // held windows are reused
      expect(
        await reserve(0, NOON, { count: 2, share, held: charges! }),
      ).toEqual([]);
      expect(await reservedOf()).toEqual([2, 2, 2, 2]);

      await db().transaction((tx) => releaseCharges(tx, charges!));
      expect(await reservedOf()).toEqual([0, 0, 0, 0]);
      expect(await ipBudgets([ipIds[0]!])).toEqual([0, 0]);
      const after = await db()
        .select()
        .from(tables.newsletterScopeUsage)
        .where(eq(tables.newsletterScopeUsage.newsletterId, newsletterId!));
      expect(after.map((row) => row.reserved)).toEqual([0, 0, 0, 0]);
    });

    it("shares a scope window between newsletters by percent", async () => {
      await policy(0, "account", { hourlyLimit: 10, dailyLimit: 100 });
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 100, dailyLimit: 100 })
        .where(eq(tables.sendingIp.id, ipIds[0]!));
      const [large, small] = newsletterIds;
      const share = (id: string) => ({ newsletterId: id, percent: 50 });
      const admitted: boolean[] = [];
      for (let i = 0; i < 6; i++)
        admitted.push(!!(await reserve(0, NOON, { share: share(large!) })));
      expect(admitted).toEqual([true, true, true, true, true, false]);
      expect(await reserve(0, NOON, { share: share(small!) })).not.toBeNull();
    });

    it("applies the warm-up schedule to a domain scope", async () => {
      const start = new Date("2026-12-01T12:00:00.000Z");
      await db()
        .update(tables.sendingIp)
        .set({ hourlyLimit: 1000, dailyLimit: 1000 })
        .where(eq(tables.sendingIp.id, ipIds[0]!));
      await policy(0, "domain", {
        hourlyLimit: 100,
        dailyLimit: 1000,
        warmupStartedAt: start.toISOString(),
        warmupSchedule: [
          { afterDays: 0, hourlyLimit: 1, dailyLimit: 3 },
          { afterDays: 2, hourlyLimit: 100, dailyLimit: 1000 },
        ],
      });
      const [stored] = (await listScopePolicies(publisherId)).scopes;
      expect(stored!.warmupSchedule).toHaveLength(2);
      const dayZero = new Date("2026-12-01T13:00:00.000Z");
      expect(newsletterCapacityLimits(stored as never, dayZero)).toEqual({
        hourly: 1,
        daily: 3,
      });
      // first stage: one per hour, three per day
      expect(await reserve(0, dayZero)).not.toBeNull();
      expect(await reserve(0, new Date("2026-12-01T13:30:00.000Z"))).toBeNull();
      expect(
        await reserve(0, new Date("2026-12-01T14:30:00.000Z")),
      ).not.toBeNull();
      expect(
        await reserve(0, new Date("2026-12-01T15:30:00.000Z")),
      ).not.toBeNull();
      expect(await reserve(0, new Date("2026-12-01T16:30:00.000Z"))).toBeNull();
      // third day: second stage
      for (let i = 0; i < 5; i++)
        expect(
          await reserve(0, new Date(`2026-12-03T14:00:0${i}.000Z`)),
        ).not.toBeNull();
      // before the first stage nothing is admitted
      await policy(0, "domain", {
        warmupStartedAt: "2026-12-10T00:00:00.000Z",
      });
      expect(await reserve(0, NOON)).toBeNull();
    });
  });

  describe("claim", () => {
    // mid-hour clock, behind the database
    beforeEach(async () => {
      const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
      jest.useFakeTimers({
        now: new Date(hour - 1_800_000),
        doNotFake: [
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
        ],
      });
      await seedReadiness(accountIds, new Date());
    });

    it("fails over to the next truck in the same tick when an account scope is full", async () => {
      await setDefault([automatic(0, { tier: 0 }), automatic(1, { tier: 1 })]);
      await policy(0, "account", { hourlyLimit: 1, dailyLimit: 10 });
      const first = await enqueue(0, "first@example.com");
      const second = await enqueue(0, "second@example.com");
      await drainNewsletterSends();
      expect((await attempts(first)).map((row) => row.accountId)).toEqual([
        accountIds[0],
      ]);
      const [secondAttempt] = await attempts(second);
      expect(secondAttempt).toMatchObject({
        accountId: accountIds[1],
        state: "accepted",
      });
      expect(secondAttempt!.routeDecision).toMatchObject({
        chosenAccountId: accountIds[1],
        candidates: [
          { accountId: accountIds[0], result: "capacity" },
          { accountId: accountIds[1], result: "chosen" },
        ],
      });
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);
      expect(await ipBudgets([ipIds[1]!])).toEqual([1, 1]);
      expect(await reservedOf()).toEqual([1, 1]);
    });

    it("defers on a paused scope with a capacity reason, then admits once it is active", async () => {
      await setDefault([automatic(0)]);
      await putScopePolicy({
        publisherId,
        accountId: accountIds[0]!,
        scopeKind: "domain",
        scopeKey: "Example.COM.",
        hourlyLimit: 10,
        dailyLimit: 100,
        actor: "test",
      });
      const sendId = await enqueue(0, "paused@example.com");
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({
        state: "queued",
        error: "Capacity deferred",
        attempts: 0,
      });
      expect(await attempts(sendId)).toEqual([]);
      expect(provider).not.toHaveBeenCalled();
      expect(await ipBudgets([ipIds[0]!])).toEqual([]);

      const preview = await previewRoute({
        publisherId,
        newsletterId: newsletterIds[0]!,
        senderDomain: "example.com",
      });
      expect(preview.candidates[0]).toMatchObject({
        available: false,
        reason: "capacity",
      });
      expect(
        preview.candidates[0]!.capacity.map((row) => [
          row.kind,
          row.key,
          row.window,
          row.reason,
        ]),
      ).toEqual([
        ["ip", ipIds[0], "hourly", null],
        ["ip", ipIds[0], "daily", null],
        ["domain", "example.com", null, "paused"],
      ]);

      await policy(0, "domain");
      await endTruckDeferrals(accountIds);
      await due(sendId);
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({ state: "accepted" });
      expect(await reservedOf()).toEqual([1, 1]);
    });

    it("shows capacity per scope in the preview, including full scopes", async () => {
      await setDefault([automatic(0)]);
      await policy(0, "account", { hourlyLimit: 1, dailyLimit: 10 });
      const sendId = await enqueue(0, "preview@example.com");
      await drainNewsletterSends();
      expect(await sendRow(sendId)).toMatchObject({ state: "accepted" });
      const preview = await previewRoute({
        publisherId,
        newsletterId: newsletterIds[0]!,
      });
      const [candidate] = preview.candidates;
      expect(candidate).toMatchObject({ available: false, reason: "capacity" });
      expect(
        candidate!.capacity
          .filter((row) => row.kind === "account")
          .map((row) => [row.window, row.limit, row.reserved, row.reason]),
      ).toEqual([
        ["hourly", 1, 1, "full"],
        ["daily", 10, 1, null],
      ]);
    });

    it("labels an unverified IP with its stored address", async () => {
      await db()
        .update(tables.sendingIp)
        .set({ providerVerifiedAt: null })
        .where(eq(tables.sendingIp.id, ipIds[0]!));
      const rows = await candidateHeadroom(db(), {
        accountId: accountIds[0]!,
        candidateIps: [{ id: ipIds[0]!, canonicalIpId: ipIds[0]! }],
        fromDomain: "example.com",
        cost: 1,
        now: new Date(),
      });
      expect(
        rows
          .filter((row) => row.kind === "ip")
          .map((row) => [row.key, row.label, row.reason]),
      ).toEqual([[ipIds[0], "192.0.2.120", "paused"]]);
    });

    it("returns every scope when a credential refusal releases the attempt, and keeps them after a rate limit", async () => {
      await setDefault([automatic(0)]);
      await policy(0, "account", { hourlyLimit: 10, dailyLimit: 100 });
      await policy(0, "domain");
      behaviors.set(keyOf(accountIds[0]!), refuse(401));
      const released = await enqueue(0, "refused@example.com");
      await drainNewsletterSends();
      expect((await attempts(released))[0]).toMatchObject({ state: "refused" });
      expect(await reservedOf()).toEqual([0, 0, 0, 0]);
      expect(await ipBudgets([ipIds[0]!])).toEqual([0, 0]);

      await endTruckDeferrals(accountIds);
      behaviors.set(keyOf(accountIds[0]!), refuse(429));
      await due(released);
      await drainNewsletterSends();
      expect((await attempts(released)).map((row) => row.state)).toEqual([
        "refused",
        "refused",
      ]);
      expect(await reservedOf()).toEqual([1, 1, 1, 1]);
      expect(await ipBudgets([ipIds[0]!])).toEqual([1, 1]);
    });
  });

  describe("policies", () => {
    it("audits each change in the same transaction and records nothing for an identical write", async () => {
      await policy(0, "account", { hourlyLimit: 5, dailyLimit: 50 });
      expect(
        await policy(0, "account", { hourlyLimit: 5, dailyLimit: 50 }),
      ).toMatchObject({ changed: false });
      expect(
        await policy(0, "account", {
          hourlyLimit: 8,
          dailyLimit: 50,
          status: "paused",
        }),
      ).toMatchObject({ changed: true });
      // omitted status and warm-up keep the stored values
      await putScopePolicy({
        publisherId,
        accountId: accountIds[0]!,
        scopeKind: "account",
        hourlyLimit: 9,
        dailyLimit: 50,
        actor: "other",
      });
      const { items } = await listPublisherAudit(publisherId, {
        action: "capacity.",
      });
      expect(items.map((item) => item.action)).toEqual([
        "capacity.scope_policy",
        "capacity.scope_policy",
        "capacity.scope_policy",
      ]);
      const newest = items[0]!;
      expect(newest).toMatchObject({
        actor: "other",
        targetType: "capacity_scope",
        targetId: accountIds[0],
        previous: { status: "paused", hourlyLimit: 8, scopeKind: "account" },
        next: { status: "paused", hourlyLimit: 9, scopeKind: "account" },
      });
      const oldest = items[2]!;
      expect(oldest.previous).toBeNull();
      expect(oldest.next).toMatchObject({ status: "active", hourlyLimit: 5 });
    });

    it("deletes a policy with its budgets and usage in one transaction, audits it and returns the scope to no limit", async () => {
      const [newsletterId] = newsletterIds;
      const ipless = { ...sendgridAdapter, capacityScopes: () => [] };
      const run = async () =>
        db().transaction(async (tx) =>
          reserveCapacity(
            tx,
            ipless,
            {
              publisherId,
              recipientCount: 1,
              accountId: accountIds[0]!,
              candidateIpIds: [],
              fromDomain: "example.com",
            },
            await truck(0),
            NOON,
          ),
        );
      await policy(0, "account", { hourlyLimit: 1, dailyLimit: 5 });
      await policy(0, "domain", { hourlyLimit: 50, dailyLimit: 500 });
      await reserve(0, NOON, {
        share: { newsletterId: newsletterId!, percent: 50 },
      });
      expect(await run()).toBeNull();
      const usageRows = () =>
        db()
          .select()
          .from(tables.newsletterScopeUsage)
          .where(eq(tables.newsletterScopeUsage.accountId, accountIds[0]!));
      expect(
        (await usageRows()).some((row) => row.scopeKind === "account"),
      ).toBe(true);

      await expect(
        deleteScopePolicy({
          publisherId,
          accountId: accountIds[0]!,
          scopeKind: "account",
          actor: "member:remover",
        }),
      ).resolves.toMatchObject({ deleted: true, scopeKind: "account" });
      expect(
        (await listScopePolicies(publisherId)).scopes.map(
          (row) => row.scopeKind,
        ),
      ).toEqual(["domain"]);
      expect(
        (await scopeBudgets()).filter((row) => row[1] === "account"),
      ).toEqual([]);
      expect(
        (await usageRows()).filter((row) => row.scopeKind === "account"),
      ).toEqual([]);
      expect((await scopeBudgets()).length).toBeGreaterThan(0);
      expect((await usageRows()).length).toBeGreaterThan(0);
      const { items } = await listPublisherAudit(publisherId, {
        action: "capacity.scope_policy_delete",
      });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        actor: "member:remover",
        targetId: accountIds[0],
        previous: { scopeKind: "account", hourlyLimit: 1, dailyLimit: 5 },
        next: null,
      });

      await deleteScopePolicy({
        publisherId,
        accountId: accountIds[0]!,
        scopeKind: "domain",
        scopeKey: "Example.com.",
        actor: "member:remover",
      });
      // no policy and no IP scope: not limited
      expect(await run()).toEqual([]);
      expect(await scopeBudgets()).toEqual([]);
      expect(await usageRows()).toEqual([]);
      await expect(
        deleteScopePolicy({
          publisherId,
          accountId: accountIds[0]!,
          scopeKind: "account",
          actor: "member:remover",
        }),
      ).rejects.toMatchObject({ code: "scope_policy_not_found" });
      await expect(
        deleteScopePolicy({
          publisherId: randomUUID(),
          accountId: accountIds[0]!,
          scopeKind: "account",
          actor: "member:remover",
        }),
      ).rejects.toMatchObject({ code: "esp_account_not_found" });
    });

    it("validates scope keys, limits and schedules, and the account owner", async () => {
      const bad: Partial<Parameters<typeof putScopePolicy>[0]>[] = [
        { scopeKind: "account", scopeKey: "example.com" },
        { scopeKind: "domain" },
        { scopeKind: "domain", scopeKey: "not a domain" },
        { scopeKind: "domain", scopeKey: "localhost" },
        { scopeKind: "pool" as never },
        { scopeKind: "account", hourlyLimit: -1 },
        { scopeKind: "account", dailyLimit: 1.5 },
        {
          scopeKind: "account",
          warmupSchedule: [
            { afterDays: 1, hourlyLimit: 1, dailyLimit: 1 },
            { afterDays: 1, hourlyLimit: 2, dailyLimit: 2 },
          ],
        },
        { scopeKind: "account", warmupStartedAt: "not a date" },
      ];
      for (const extra of bad)
        await expect(policy(0, "account", extra)).rejects.toMatchObject({
          statusCode: 400,
        });
      await expect(
        putScopePolicy({
          publisherId,
          accountId: randomUUID(),
          scopeKind: "account",
          hourlyLimit: 1,
          dailyLimit: 1,
          actor: "test",
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
      // another workspace's account
      const foreign = await createWorkspace({ name: randomUUID() }).then(
        unwrap,
      );
      await db().insert(tables.publisher).values({ workspaceId: foreign.id });
      await expect(
        putScopePolicy({
          publisherId: foreign.id,
          accountId: accountIds[0]!,
          scopeKind: "account",
          hourlyLimit: 1,
          dailyLimit: 1,
          actor: "test",
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        listScopePolicies(foreign.id, { accountId: accountIds[0]! }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await db().delete(workspace).where(eq(workspace.id, foreign.id));
      expect(
        (
          await db()
            .select()
            .from(tables.sendingScopePolicy)
            .where(
              and(
                eq(tables.sendingScopePolicy.accountId, accountIds[0]!),
                eq(tables.sendingScopePolicy.scopeKind, "domain"),
              ),
            )
        ).length,
      ).toBe(0);
    });

    it("lists each policy with its effective limits and current usage", async () => {
      await policy(1, "account", { hourlyLimit: 5, dailyLimit: 50 });
      await policy(0, "domain", { scopeKey: "Other.Example." });
      await reserve(1, new Date(), { fromDomain: "example.com" });
      const { scopes } = await listScopePolicies(publisherId);
      expect(
        scopes.map((row) => [row.accountName, row.scopeKind, row.scopeKey]),
      ).toEqual([
        ["Scope account 0", "domain", "other.example"],
        ["Scope account 1", "account", ""],
      ]);
      expect(scopes[1]).toMatchObject({
        status: "active",
        effective: { hourly: 5, daily: 50 },
      });
      expect(
        scopes[1]!.windows.map((w) => [w.window, w.reserved, w.remaining]),
      ).toEqual([
        ["hourly", 1, 4],
        ["daily", 1, 49],
      ]);
      const single = await listScopePolicies(publisherId, {
        accountId: accountIds[0]!,
      });
      expect(single.scopes).toHaveLength(1);
    });
  });

  describe("fleet", () => {
    it("reports the tightest window across IPs and scopes, with unknown distinct from zero", async () => {
      const lone = randomUUID();
      const policyOnly = randomUUID();
      await db()
        .insert(tables.publisherSendgridAccount)
        .values([
          { id: lone, publisherId, name: "No IPs, no policy" },
          { id: policyOnly, publisherId, name: "Policy only" },
        ]);
      await policy(0, "account", { hourlyLimit: 4, dailyLimit: 50 });
      await putScopePolicy({
        publisherId,
        accountId: policyOnly,
        scopeKind: "domain",
        scopeKey: "example.com",
        status: "active",
        hourlyLimit: 7,
        dailyLimit: 70,
        actor: "test",
      });
      await policy(1, "account", { status: "paused" });
      await reserve(0, new Date());
      const fleet = await getFleet(publisherId);
      const byId = Object.fromEntries(
        fleet.trucks.map((t) => [t.accountId, t]),
      );
      expect(byId[lone]!.capacity).toBeNull();
      expect(byId[policyOnly]!.capacity).toMatchObject({
        scope: { kind: "domain", key: "example.com" },
        window: "hourly",
        limit: 7,
        reserved: 0,
        remaining: 7,
      });
      expect(byId[accountIds[0]!]!.capacity).toMatchObject({
        scope: { kind: "account", key: "" },
        window: "hourly",
        limit: 4,
        reserved: 1,
        remaining: 3,
      });
      expect(byId[accountIds[1]!]!.capacity).toMatchObject({
        scope: { kind: "account", key: "" },
        remaining: 0,
      });
      expect(byId[accountIds[2]!]!.capacity).toMatchObject({
        scope: { kind: "ip" },
        limit: 10,
      });
      await db()
        .delete(tables.publisherSendgridAccount)
        .where(inArray(tables.publisherSendgridAccount.id, [lone, policyOnly]));
    });
  });
});
