import { and, eq, exists, gt, gte, lte, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { ClickHouseQueryBuilder, query as chQuery } from "./clickhouse";
import { db } from "./db";
import {
  newsletterSend,
  newsletterSendAttempt,
  publisherSendgridAccount,
} from "./db/publisherSchema";
import { getFleet } from "./routing/fleet";
import { InternalEventType } from "./types";

export interface LedgerCounts {
  attempts: number;
  sends: number;
  accepted: number;
  refused: number;
  deferred: number;
  failedOver: number;
  failed: number;
  unknown: number;
}

export interface EventCounts {
  delivered: number | null;
  bounced: number | null;
  dropped: number | null;
  complained: number | null;
  unsubscribed: number | null;
  clicked: number | null;
  opened: number | null;
}

export type TruckCounts = LedgerCounts & EventCounts;

const noEvents = (): EventCounts => ({
  delivered: null,
  bounced: null,
  dropped: null,
  complained: null,
  unsubscribed: null,
  clicked: null,
  opened: null,
});

const emptyLedger = (): LedgerCounts => ({
  attempts: 0,
  sends: 0,
  accepted: 0,
  refused: 0,
  deferred: 0,
  failedOver: 0,
  failed: 0,
  unknown: 0,
});

const zeroEvents = (): EventCounts => ({
  delivered: 0,
  bounced: 0,
  dropped: 0,
  complained: 0,
  unsubscribed: 0,
  clicked: 0,
  opened: 0,
});

// additive counts
const LEDGER_SUM_KEYS = [
  "attempts",
  "accepted",
  "refused",
  "deferred",
  "failedOver",
  "failed",
  "unknown",
] as const;

// lane key of one attempt
const attemptLane = sql<string>`case ${newsletterSendAttempt.lane}->>'mode' when 'pool' then 'pool:' || lower(${newsletterSendAttempt.lane}->>'poolId') when 'ip' then 'ip:' || lower(${newsletterSendAttempt.lane}->>'ipId') else 'automatic' end`;

const laterAttempt = alias(newsletterSendAttempt, "later_attempt");

// ledger counts of one grouping
function ledgerSelect() {
  const failover = exists(
    db()
      .select({ one: sql`1` })
      .from(laterAttempt)
      .where(
        and(
          eq(laterAttempt.sendId, newsletterSendAttempt.sendId),
          gt(laterAttempt.attemptNo, newsletterSendAttempt.attemptNo),
          ne(laterAttempt.accountId, newsletterSendAttempt.accountId),
        ),
      ),
  );
  return {
    attempts: sql<number>`count(*)::int`,
    sends: sql<number>`count(distinct ${newsletterSendAttempt.sendId})::int`,
    accepted: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'accepted'))::int`,
    refused: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'refused' and coalesce(${newsletterSendAttempt.failoverClass}, '') <> 'rate_limited'))::int`,
    deferred: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'refused' and ${newsletterSendAttempt.failoverClass} = 'rate_limited'))::int`,
    failedOver: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'refused' and ${failover}))::int`,
    failed: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'rejected'))::int`,
    unknown: sql<number>`(count(*) filter (where ${newsletterSendAttempt.state} = 'unknown'))::int`,
  };
}

interface EventRow {
  newsletterId: string;
  accountId: string;
  laneKey: string;
  delivered: number;
  bounced: number;
  dropped: number;
  complained: number;
  unsubscribed: number;
  clicked: number;
  opened: number;
}

// provider outcomes per accepted truck
async function loadEventRows(input: {
  newsletterIds: string[];
  accountId?: string;
  periodStart: Date;
  periodEnd: Date;
}): Promise<EventRow[]> {
  const qb = new ClickHouseQueryBuilder();
  const terminal = [
    InternalEventType.EmailDelivered,
    InternalEventType.EmailBounced,
    InternalEventType.EmailDropped,
  ];
  const result = await chQuery({
    query: `WITH window_events AS (
      SELECT workspace_id, message_id, event_time, event,
        JSONExtractString(properties, 'sendingAccountId') AS accountId,
        multiIf(JSONExtractString(properties, 'sendingIpId') != '', concat('ip:', lowerUTF8(JSONExtractString(properties, 'sendingIpId'))),
          JSONExtractString(properties, 'sendingPoolId') != '', concat('pool:', lowerUTF8(JSONExtractString(properties, 'sendingPoolId'))),
          'automatic') AS laneKey,
        JSONExtractString(properties, 'action') AS action,
        JSONExtractString(properties, 'newsletterSendId') AS nativeSendId,
        JSONExtractString(properties, 'messageId') AS logicalMessageId,
        nativeSendId != '' OR logicalMessageId != '' AS hasSendIdentity,
        if(nativeSendId != '',
          tuple('native', nativeSendId, ''),
          tuple('message', if(logicalMessageId = '', message_id, logicalMessageId), user_or_anonymous_id)) AS sendIdentity,
        multiIf(event = '${InternalEventType.EmailDropped}', 3, event = '${InternalEventType.EmailBounced}', 2, 1) AS terminalPriority
      FROM user_events_v2
      WHERE workspace_id IN ${qb.addQueryValue(input.newsletterIds, "Array(String)")}
        AND event_time >= parseDateTime64BestEffort(${qb.addQueryValue(input.periodStart.toISOString(), "String")}, 3, 'UTC')
        AND event_time <= parseDateTime64BestEffort(${qb.addQueryValue(input.periodEnd.toISOString(), "String")}, 3, 'UTC')
        AND (event IN ${qb.addQueryValue([...terminal, InternalEventType.EmailMarkedSpam, InternalEventType.EmailClicked, InternalEventType.EmailOpened], "Array(String)")}
          OR (event = '${InternalEventType.SubscriptionChange}' AND action = 'Unsubscribe'))
    ), per_send AS (
      SELECT workspace_id, sendIdentity,
        argMaxIf(tuple(accountId, laneKey), event_time, accountId != '') AS attribution,
        argMaxIf(event, tuple(event_time, terminalPriority, message_id), event IN ${qb.addQueryValue(terminal, "Array(String)")}) AS outcome,
        maxIf(1, event = '${InternalEventType.EmailMarkedSpam}') AS complained,
        maxIf(1, event = '${InternalEventType.EmailClicked}') AS clicked,
        maxIf(1, event = '${InternalEventType.EmailOpened}') AS opened,
        maxIf(1, event = '${InternalEventType.SubscriptionChange}') AS unsubscribed
      FROM window_events
      WHERE hasSendIdentity
      GROUP BY workspace_id, sendIdentity
    )
    SELECT workspace_id AS newsletterId, tupleElement(attribution, 1) AS accountId, tupleElement(attribution, 2) AS laneKey,
      countIf(outcome = '${InternalEventType.EmailDelivered}') AS delivered,
      countIf(outcome = '${InternalEventType.EmailBounced}') AS bounced,
      countIf(outcome = '${InternalEventType.EmailDropped}') AS dropped,
      sum(complained) AS complained, sum(unsubscribed) AS unsubscribed, sum(clicked) AS clicked, sum(opened) AS opened
    FROM per_send
    ${input.accountId ? `WHERE accountId = ${qb.addQueryValue(input.accountId, "String")}` : ""}
    GROUP BY newsletterId, accountId, laneKey`,
    query_params: qb.getQueries(),
    format: "JSONEachRow",
  });
  const raw = await result.json<Record<keyof EventRow, string | number>>();
  return raw.map((row) => ({
    newsletterId: String(row.newsletterId),
    accountId: String(row.accountId),
    laneKey: String(row.laneKey),
    delivered: Number(row.delivered),
    bounced: Number(row.bounced),
    dropped: Number(row.dropped),
    complained: Number(row.complained),
    unsubscribed: Number(row.unsubscribed),
    clicked: Number(row.clicked),
    opened: Number(row.opened),
  }));
}

function sumEvents(rows: EventRow[], available: boolean): EventCounts {
  if (!available) return noEvents();
  return rows.reduce<EventCounts>(
    (total, row) => ({
      delivered: (total.delivered ?? 0) + row.delivered,
      bounced: (total.bounced ?? 0) + row.bounced,
      dropped: (total.dropped ?? 0) + row.dropped,
      complained: (total.complained ?? 0) + row.complained,
      unsubscribed: (total.unsubscribed ?? 0) + row.unsubscribed,
      clicked: (total.clicked ?? 0) + row.clicked,
      opened: (total.opened ?? 0) + row.opened,
    }),
    zeroEvents(),
  );
}

// truck breakdown
export async function getTruckBreakdown(input: {
  publisherId: string;
  accountId?: string;
  newsletterIds: string[];
  periodStart: Date;
  periodEnd: Date;
  now?: Date;
}) {
  const { publisherId, accountId, periodStart, periodEnd } = input;
  const range = and(
    eq(newsletterSend.publisherId, publisherId),
    accountId ? eq(newsletterSendAttempt.accountId, accountId) : undefined,
    gte(newsletterSendAttempt.startedAt, periodStart),
    lte(newsletterSendAttempt.startedAt, periodEnd),
  );
  const counts = ledgerSelect();
  const [accountLanes, newsletterAccounts, totalRows, accounts, fleet] =
    await Promise.all([
      db()
        .select({
          accountId: newsletterSendAttempt.accountId,
          laneKey: attemptLane,
          ...counts,
        })
        .from(newsletterSendAttempt)
        .innerJoin(
          newsletterSend,
          eq(newsletterSend.id, newsletterSendAttempt.sendId),
        )
        .where(range)
        .groupBy(newsletterSendAttempt.accountId, attemptLane),
      db()
        .select({
          newsletterId: newsletterSend.workspaceId,
          accountId: newsletterSendAttempt.accountId,
          ...counts,
        })
        .from(newsletterSendAttempt)
        .innerJoin(
          newsletterSend,
          eq(newsletterSend.id, newsletterSendAttempt.sendId),
        )
        .where(range)
        .groupBy(newsletterSend.workspaceId, newsletterSendAttempt.accountId),
      db()
        .select(counts)
        .from(newsletterSendAttempt)
        .innerJoin(
          newsletterSend,
          eq(newsletterSend.id, newsletterSendAttempt.sendId),
        )
        .where(range),
      db()
        .select({
          id: publisherSendgridAccount.id,
          name: publisherSendgridAccount.name,
          provider: publisherSendgridAccount.provider,
        })
        .from(publisherSendgridAccount)
        .where(
          and(
            eq(publisherSendgridAccount.publisherId, publisherId),
            accountId ? eq(publisherSendgridAccount.id, accountId) : undefined,
          ),
        )
        .orderBy(publisherSendgridAccount.name, publisherSendgridAccount.id),
      getFleet(publisherId, input.now),
    ]);
  let events: EventRow[] | null = null;
  if (input.newsletterIds.length) {
    try {
      events = await loadEventRows(input);
    } catch {
      events = null;
    }
  } else events = [];
  const observationsAvailable = events !== null;
  const withEvents = <T extends LedgerCounts>(ledger: T, rows: EventRow[]) => ({
    ...ledger,
    ...sumEvents(rows, observationsAvailable),
  });
  const known = new Set(accounts.map((account) => account.id));
  const attributed = (events ?? []).filter((row) => known.has(row.accountId));
  const fleetById = new Map(
    fleet.trucks.map((truck) => [truck.accountId, truck]),
  );
  const trucks = accounts.map((account) => {
    const lanes = accountLanes.filter((row) => row.accountId === account.id);
    const own = attributed.filter((row) => row.accountId === account.id);
    const truck = fleetById.get(account.id);
    const sum: LedgerCounts = {
      ...emptyLedger(),
      ...Object.fromEntries(
        LEDGER_SUM_KEYS.map((key) => [
          key,
          lanes.reduce((total, lane) => total + lane[key], 0),
        ]),
      ),
      sends: newsletterAccounts
        .filter((row) => row.accountId === account.id)
        .reduce((total, row) => total + row.sends, 0),
    };
    const laneKeys = new Set([
      ...lanes.map((lane) => lane.laneKey),
      ...own.map((row) => row.laneKey),
    ]);
    return {
      accountId: account.id,
      accountName: account.name,
      provider: account.provider,
      operatorState: truck?.operatorState ?? null,
      sandbox: truck?.sandbox ?? false,
      trial: truck?.trial ?? false,
      health: truck
        ? {
            state: truck.health.health,
            deferUntil: truck.health.deferUntil,
            openUntil: truck.health.openUntil,
            ready: truck.readiness.ready,
            readinessFresh: truck.readiness.fresh,
          }
        : null,
      capacity: truck?.capacity ?? null,
      ...withEvents(sum, own),
      lanes: [...laneKeys].sort().map((laneKey) => ({
        laneKey,
        ...withEvents(
          lanes.find((lane) => lane.laneKey === laneKey) ?? {
            ...emptyLedger(),
          },
          own.filter((row) => row.laneKey === laneKey),
        ),
      })),
    };
  });
  const newsletters = newsletterAccounts.map((row) => ({
    ...withEvents(
      row,
      attributed.filter(
        (event) =>
          event.newsletterId === row.newsletterId &&
          event.accountId === row.accountId,
      ),
    ),
  }));
  const [ledgerTotals] = totalRows;
  return {
    observationsAvailable,
    totals: withEvents(ledgerTotals ?? emptyLedger(), events ?? []),
    trucks,
    newsletters,
  };
}
