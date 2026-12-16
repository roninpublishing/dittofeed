/* eslint-disable @typescript-eslint/no-non-null-assertion, no-await-in-loop */
import { randomUUID } from "crypto";
import { eq, inArray } from "drizzle-orm";
import { EspSelection } from "isomorphic-lib/src/publications";

import { installNewsletterSecretFixture } from "../test/newsletterSecretFixture";
import { submitBatch } from "./apps/batch";
import * as clickhouse from "./clickhouse";
import { db } from "./db";
import {
  newsletterSend,
  newsletterSendAttempt,
  sendingConnection,
} from "./db/publisherSchema";
import { workspace } from "./db/schema";
import { configureSendgridAccount } from "./newsletterInfrastructure";
import { getPublisherDeliveryHealth } from "./newsletterReporting";
import { createNewsletter, createPublisher } from "./newsletters";
import { putScopePolicy } from "./routing/scopes";
import { BatchTrackData, EventType, InternalEventType } from "./types";

type AttemptState = "accepted" | "refused" | "rejected" | "unknown";

jest.setTimeout(60_000);

describe("delivery report by ESP account", () => {
  let restoreSecret: () => void;
  beforeEach(() => {
    restoreSecret = installNewsletterSecretFixture();
  });
  afterEach(() => {
    restoreSecret();
    jest.restoreAllMocks();
  });

  async function world() {
    const parent = await createPublisher({
      name: `truck-report-${randomUUID()}`,
    });
    const child = await createNewsletter({
      publisherId: parent.id,
      name: "Trucks",
      slug: "trucks",
    });
    const [a, b] = await Promise.all(
      ["Truck A", "Truck B"].map((name) =>
        configureSendgridAccount({
          publisherId: parent.id,
          name,
          provider: "SendGrid",
        }),
      ),
    );
    const connections = await db()
      .select()
      .from(sendingConnection)
      .where(inArray(sendingConnection.accountId, [a!.id, b!.id]));
    const connectionOf = (accountId: string) =>
      connections.find((item) => item.accountId === accountId)!.id;
    const now = Date.now();
    // one send with its ordered attempts
    async function send(
      state: "accepted" | "unknown" | "rejected",
      attempts: {
        accountId: string;
        state: AttemptState;
        failoverClass?: string;
        lane?: EspSelection;
        at: Date;
      }[],
    ) {
      const mirror = attempts.at(-1)!.accountId;
      const id = randomUUID();
      await db()
        .insert(newsletterSend)
        .values({
          id,
          publisherId: parent.id,
          workspaceId: child.workspaceId,
          state,
          logicalMessageId: randomUUID(),
          userId: "reader",
          mailboxHash: "synthetic-truck-report",
          payloadHash: "synthetic-truck-report",
          ...(state === "rejected"
            ? {}
            : {
                accountId: mirror,
                accountRevision: 1,
                connectionId: connectionOf(mirror),
                connectionRevision: 1,
                selection: { accountId: mirror, mode: "automatic" as const },
                candidateIpIds: [],
              }),
        });
      for (const [index, attempt] of attempts.entries()) {
        await db()
          .insert(newsletterSendAttempt)
          .values({
            sendId: id,
            attemptNo: index + 1,
            accountId: attempt.accountId,
            connectionId: connectionOf(attempt.accountId),
            accountRevision: 1,
            connectionRevision: 1,
            provider: "SendGrid",
            lane: attempt.lane ?? {
              accountId: attempt.accountId,
              mode: "automatic" as const,
            },
            candidateIpIds: [],
            state: attempt.state,
            failoverClass: attempt.failoverClass ?? null,
            startedAt: attempt.at,
          });
      }
      return id;
    }
    const event = (
      sendId: string,
      name: InternalEventType,
      accountId: string,
      at: Date,
      properties: Record<string, string> = {},
    ): BatchTrackData => ({
      type: EventType.Track,
      event: name,
      userId: "reader",
      messageId: randomUUID(),
      timestamp: at.toISOString(),
      properties: {
        newsletterSendId: sendId,
        sendingAccountId: accountId,
        ...properties,
      },
    });
    async function emit(batch: BatchTrackData[]) {
      await submitBatch(
        { workspaceId: child.workspaceId, data: { batch } },
        { writeModeOverride: "ch-sync" },
      );
    }
    return { parent, child, a: a!.id, b: b!.id, now, send, event, emit };
  }

  async function trucksReport(
    publisherId: string,
    accountId?: string,
    period: { periodStart?: Date; periodEnd?: Date } = {},
  ) {
    const report = await getPublisherDeliveryHealth(publisherId, accountId, {
      ...period,
      trucks: true,
    });
    if (!report.truckBreakdown) throw new Error("breakdown missing");
    return { ...report, truckBreakdown: report.truckBreakdown };
  }

  async function cleanup(...ids: string[]) {
    await db()
      .delete(newsletterSend)
      .where(inArray(newsletterSend.workspaceId, ids));
    await db().delete(workspace).where(inArray(workspace.id, ids));
  }

  it("counts a failover on both trucks, the send once in totals, and attributes outcomes to the accepting truck", async () => {
    const w = await world();
    const minute = 60_000;
    const hour = 3_600_000;
    const at = (offset: number) => new Date(w.now - hour + offset * minute);
    try {
      // refused on A, accepted on B
      const failedOver = await w.send("accepted", [
        {
          accountId: w.a,
          state: "refused",
          failoverClass: "refused_truck",
          at: at(0),
        },
        {
          accountId: w.b,
          state: "accepted",
          failoverClass: "accepted",
          at: at(1),
        },
      ]);
      // rate limited on A, then accepted on A
      const slowed = await w.send("accepted", [
        {
          accountId: w.a,
          state: "refused",
          failoverClass: "rate_limited",
          at: at(2),
        },
        {
          accountId: w.a,
          state: "accepted",
          failoverClass: "accepted",
          at: at(3),
        },
      ]);
      await w.send("unknown", [
        {
          accountId: w.b,
          state: "unknown",
          failoverClass: "unknown",
          at: at(4),
        },
      ]);
      await w.send("rejected", [
        {
          accountId: w.b,
          state: "rejected",
          failoverClass: "rejected_message",
          at: at(5),
        },
      ]);
      const pooled = randomUUID();
      await w.send("accepted", [
        {
          accountId: w.b,
          state: "accepted",
          failoverClass: "accepted",
          lane: { accountId: w.b, mode: "pool", poolId: pooled },
          at: at(6),
        },
      ]);
      // outside the default window
      await w.send("accepted", [
        {
          accountId: w.a,
          state: "accepted",
          failoverClass: "accepted",
          at: new Date(w.now - 40 * 24 * hour),
        },
      ]);
      await w.emit([
        w.event(failedOver, InternalEventType.EmailDelivered, w.b, at(10)),
        w.event(failedOver, InternalEventType.EmailClicked, w.b, at(11)),
        w.event(failedOver, InternalEventType.EmailClicked, w.b, at(12)),
        w.event(slowed, InternalEventType.EmailBounced, w.a, at(10)),
        w.event(slowed, InternalEventType.EmailMarkedSpam, w.a, at(11)),
        w.event(slowed, InternalEventType.SubscriptionChange, w.a, at(12), {
          action: "Unsubscribe",
        }),
        // subscribe ignored
        w.event(failedOver, InternalEventType.SubscriptionChange, w.b, at(13), {
          action: "Subscribe",
        }),
      ]);
      const report = await trucksReport(w.parent.id);
      const { truckBreakdown } = report;
      expect(truckBreakdown.observationsAvailable).toBe(true);
      expect(truckBreakdown.totals).toMatchObject({
        attempts: 7,
        sends: 5,
        accepted: 3,
        refused: 1,
        deferred: 1,
        failedOver: 1,
        failed: 1,
        unknown: 1,
        delivered: 1,
        bounced: 1,
        complained: 1,
        unsubscribed: 1,
        clicked: 1,
      });
      const truck = (accountId: string) =>
        truckBreakdown.trucks.find((item) => item.accountId === accountId)!;
      expect(truck(w.a)).toMatchObject({
        accountName: "Truck A",
        provider: "SendGrid",
        attempts: 3,
        sends: 2,
        accepted: 1,
        refused: 1,
        deferred: 1,
        failedOver: 1,
        failed: 0,
        unknown: 0,
        delivered: 0,
        bounced: 1,
        complained: 1,
        unsubscribed: 1,
        clicked: 0,
      });
      expect(truck(w.b)).toMatchObject({
        attempts: 4,
        sends: 4,
        accepted: 2,
        refused: 0,
        deferred: 0,
        failedOver: 0,
        failed: 1,
        unknown: 1,
        delivered: 1,
        bounced: 0,
        complained: 0,
        unsubscribed: 0,
        clicked: 1,
      });
      expect(truck(w.b).lanes.map((lane) => lane.laneKey)).toEqual([
        "automatic",
        `pool:${pooled}`,
      ]);
      expect(
        truck(w.b).lanes.find((lane) => lane.laneKey === `pool:${pooled}`),
      ).toMatchObject({ attempts: 1, accepted: 1 });
      expect(truckBreakdown.newsletters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            newsletterId: w.child.workspaceId,
            accountId: w.a,
            attempts: 3,
            accepted: 1,
          }),
          expect.objectContaining({
            newsletterId: w.child.workspaceId,
            accountId: w.b,
            attempts: 4,
            accepted: 2,
            delivered: 1,
          }),
        ]),
      );
      // scoped to one account
      const scoped = await trucksReport(w.parent.id, w.a);
      expect(
        scoped.truckBreakdown.trucks.map((item) => item.accountId),
      ).toEqual([w.a]);
      expect(scoped.truckBreakdown.totals).toMatchObject({
        attempts: 3,
        accepted: 1,
        sends: 2,
      });
    } finally {
      await cleanup(w.child.workspaceId, w.parent.id);
    }
  });

  it("counts observed opens once per send on the accepting truck, not on a refused one, and ignores opens without an account", async () => {
    const w = await world();
    const minute = 60_000;
    const at = (offset: number) =>
      new Date(w.now - 3_600_000 + offset * minute);
    try {
      // refused on A, accepted on B
      const failedOver = await w.send("accepted", [
        {
          accountId: w.a,
          state: "refused",
          failoverClass: "refused_truck",
          at: at(0),
        },
        {
          accountId: w.b,
          state: "accepted",
          failoverClass: "accepted",
          at: at(1),
        },
      ]);
      const onlyA = await w.send("accepted", [
        {
          accountId: w.a,
          state: "accepted",
          failoverClass: "accepted",
          at: at(2),
        },
      ]);
      await w.emit([
        w.event(failedOver, InternalEventType.EmailOpened, w.b, at(10)),
        w.event(failedOver, InternalEventType.EmailOpened, w.b, at(11)),
        w.event(failedOver, InternalEventType.EmailOpened, w.b, at(12)),
        w.event(onlyA, InternalEventType.EmailOpened, w.a, at(13)),
        // unstamped open
        w.event(failedOver, InternalEventType.EmailOpened, w.b, at(14), {
          newsletterSendId: "",
          sendingAccountId: "",
          messageId: randomUUID(),
        }),
      ]);
      const { truckBreakdown } = await trucksReport(w.parent.id);
      const truck = (accountId: string) =>
        truckBreakdown.trucks.find((item) => item.accountId === accountId)!;
      expect(truck(w.b)).toMatchObject({ opened: 1, clicked: 0 });
      expect(truck(w.a)).toMatchObject({ opened: 1, clicked: 0 });
      expect(
        truckBreakdown.newsletters.find((row) => row.accountId === w.b),
      ).toMatchObject({ opened: 1 });
      expect(
        truckBreakdown.newsletters.find((row) => row.accountId === w.a),
      ).toMatchObject({ opened: 1 });
      const scoped = await trucksReport(w.parent.id, w.b);
      expect(scoped.truckBreakdown.trucks).toHaveLength(1);
      expect(scoped.truckBreakdown.trucks[0]).toMatchObject({ opened: 1 });
    } finally {
      await cleanup(w.child.workspaceId, w.parent.id);
    }
  });

  it("honors the report range at both boundaries for attempts and events", async () => {
    const w = await world();
    const periodStart = new Date(w.now - 3 * 3_600_000);
    const periodEnd = new Date(w.now - 2 * 3_600_000);
    const shift = (base: Date, ms: number) => new Date(base.getTime() + ms);
    try {
      const inside = [
        await w.send("accepted", [
          { accountId: w.a, state: "accepted", at: periodStart },
        ]),
        await w.send("accepted", [
          { accountId: w.a, state: "accepted", at: periodEnd },
        ]),
      ];
      await w.send("accepted", [
        { accountId: w.a, state: "accepted", at: shift(periodStart, -1000) },
      ]);
      await w.send("accepted", [
        { accountId: w.a, state: "accepted", at: shift(periodEnd, 1000) },
      ]);
      await w.emit([
        w.event(inside[0]!, InternalEventType.EmailDelivered, w.a, periodStart),
        w.event(inside[1]!, InternalEventType.EmailDelivered, w.a, periodEnd),
        w.event(
          randomUUID(),
          InternalEventType.EmailDelivered,
          w.a,
          shift(periodStart, -1000),
        ),
        w.event(
          randomUUID(),
          InternalEventType.EmailDelivered,
          w.a,
          shift(periodEnd, 1000),
        ),
      ]);
      const report = await trucksReport(w.parent.id, undefined, {
        periodStart,
        periodEnd,
      });
      expect(report.periodStart).toBe(periodStart.toISOString());
      expect(report.truckBreakdown.totals).toMatchObject({
        attempts: 2,
        sends: 2,
        accepted: 2,
        delivered: 2,
      });
      // default window
      const wide = await trucksReport(w.parent.id);
      expect(wide.truckBreakdown.totals).toMatchObject({
        attempts: 4,
        accepted: 4,
      });
      await expect(
        getPublisherDeliveryHealth(w.parent.id, undefined, {
          periodStart: periodEnd,
          periodEnd: periodStart,
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "invalid_report_period",
      });
      await expect(
        getPublisherDeliveryHealth(w.parent.id, undefined, {
          periodStart: new Date(w.now - 400 * 86_400_000),
          periodEnd: new Date(w.now),
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "invalid_report_period",
      });
    } finally {
      await cleanup(w.child.workspaceId, w.parent.id);
    }
  });

  it("keeps an uncertain send on its truck and reports unknown event counts when observations are unavailable", async () => {
    const w = await world();
    try {
      await w.send("unknown", [
        {
          accountId: w.b,
          state: "unknown",
          failoverClass: "unknown",
          at: new Date(w.now - 60_000),
        },
      ]);
      jest
        .spyOn(clickhouse, "query")
        .mockRejectedValueOnce(new Error("unavailable"));
      const report = await trucksReport(w.parent.id);
      expect(report.truckBreakdown.observationsAvailable).toBe(false);
      const truck = report.truckBreakdown.trucks.find(
        (item) => item.accountId === w.b,
      )!;
      expect(truck).toMatchObject({
        attempts: 1,
        unknown: 1,
        accepted: 0,
        delivered: null,
        bounced: null,
        clicked: null,
        opened: null,
      });
      const idle = report.truckBreakdown.trucks.find(
        (item) => item.accountId === w.a,
      )!;
      expect(idle).toMatchObject({ attempts: 0, accepted: 0, lanes: [] });
    } finally {
      await cleanup(w.child.workspaceId, w.parent.id);
    }
  });

  it("reports account and domain capacity scopes with their current usage beside IP and pool capacity", async () => {
    const w = await world();
    try {
      await putScopePolicy({
        publisherId: w.parent.id,
        accountId: w.a,
        scopeKind: "account",
        status: "active",
        hourlyLimit: 10,
        dailyLimit: 100,
        actor: "test",
      });
      await putScopePolicy({
        publisherId: w.parent.id,
        accountId: w.b,
        scopeKind: "domain",
        scopeKey: "News.Example.com.",
        hourlyLimit: 5,
        dailyLimit: 50,
        actor: "test",
      });
      const report = await getPublisherDeliveryHealth(w.parent.id);
      expect(report.truckBreakdown).toBeNull();
      expect(report.ips).toEqual([]);
      expect(
        report.capacityScopes.map((scope) => [
          scope.accountId,
          scope.scopeKind,
          scope.scopeKey,
          scope.status,
        ]),
      ).toEqual([
        [w.a, "account", "", "active"],
        [w.b, "domain", "news.example.com", "paused"],
      ]);
      const account = report.capacityScopes.find(
        (scope) => scope.scopeKind === "account",
      )!;
      expect(account.windows).toMatchObject([
        { window: "hourly", limit: 10, reserved: 0, remaining: 10 },
        { window: "daily", limit: 100, reserved: 0, remaining: 100 },
      ]);
      const scoped = await getPublisherDeliveryHealth(w.parent.id, w.b);
      expect(scoped.capacityScopes.map((scope) => scope.accountId)).toEqual([
        w.b,
      ]);
    } finally {
      await db()
        .delete(newsletterSend)
        .where(eq(newsletterSend.publisherId, w.parent.id));
      await cleanup(w.child.workspaceId, w.parent.id);
    }
  });
});
