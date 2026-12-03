import { desc, eq } from "drizzle-orm";
import { EspSelection } from "isomorphic-lib/src/publications";

import { db } from "../db";
import {
  AttemptCharge,
  newsletterSendAttempt,
  publisherSendgridAccount,
  sendingConnection,
} from "../db/publisherSchema";
import {
  ResolvedNewsletterSelection,
  selectionResources,
  verifyPinnedNewsletterSelection,
} from "../newsletterInfrastructure";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { reserveCapacity } from "../sendingAdapters/capacity";
// eslint-disable-next-line import/no-cycle
import {
  isSendingProvider,
  sendingAdapterFor,
} from "../sendingAdapters/registry";
import { Send, SendingProviderKind, Tx } from "../sendingAdapters/types";
import {
  EffectiveEntry,
  orderEntries,
  rankEntries,
  selectionOf,
} from "./policy";
import { loadEffectivePolicy } from "./store";

export const MAX_RECORDED_CANDIDATES = 20;
const RETRY_MS = 60_000;

export type SkipReason =
  | "refused_by_send"
  | "attempt_limit"
  | "lane_unavailable"
  | "gate_closed"
  | "sender_not_authorized"
  | "verification_failed"
  | "capacity";

type Attempt = typeof newsletterSendAttempt.$inferSelect;
type Connection = typeof sendingConnection.$inferSelect;
type Account = typeof publisherSendgridAccount.$inferSelect;

export const DEFERRAL_MESSAGES: Record<SkipReason, string> = {
  refused_by_send: "No available route",
  attempt_limit: "No available route",
  lane_unavailable: "No available route",
  sender_not_authorized: "No available route",
  gate_closed: "Release gate closed or paused",
  verification_failed: "Pinned ESP selection not verified",
  capacity: "Capacity deferred",
};

export function authorizesSender(
  connection: Pick<Connection, "senderEmails" | "senderDomains">,
  from: string,
): boolean {
  const address = from.trim().toLowerCase();
  return (
    connection.senderEmails.some((e) => e.toLowerCase() === address) ||
    connection.senderDomains.some(
      (d) => d.toLowerCase() === address.split("@")[1],
    )
  );
}

function gateOpen(
  publisherId: string,
  account: Account,
  connection: Connection,
): boolean {
  return (
    account.allowRealSends &&
    account.allTrafficControlled &&
    connection.status === "ready" &&
    !!connection.encryptedApiKey &&
    connection.accountId === account.id &&
    connection.publisherId === publisherId
  );
}

async function resolveLane(
  publisherId: string,
  entry: EffectiveEntry,
): Promise<ResolvedNewsletterSelection | null> {
  try {
    return await selectionResources(publisherId, selectionOf(entry));
  } catch (error) {
    if (error instanceof NewsletterInfrastructureError) return null;
    throw error;
  }
}

// static route checks
async function staticCheck(
  publisherId: string,
  entry: EffectiveEntry,
  from?: string,
): Promise<
  | { ok: true; resolved: ResolvedNewsletterSelection }
  | { ok: false; reason: SkipReason; resolved?: ResolvedNewsletterSelection }
> {
  const resolved = await resolveLane(publisherId, entry);
  if (!resolved) return { ok: false, reason: "lane_unavailable" };
  if (!gateOpen(publisherId, resolved.account, resolved.connection))
    return { ok: false, reason: "gate_closed", resolved };
  if (from && !authorizesSender(resolved.connection, from))
    return { ok: false, reason: "sender_not_authorized", resolved };
  return { ok: true, resolved };
}

class SavepointRollback extends Error {
  constructor() {
    super("savepoint rollback");
    Object.setPrototypeOf(this, SavepointRollback.prototype);
  }
}

// savepoint reservation
async function reserveInSavepoint(
  tx: Tx,
  run: (scope: Tx) => Promise<AttemptCharge[] | null>,
): Promise<AttemptCharge[] | null> {
  try {
    return await tx.transaction(async (scope) => {
      const charges = await run(scope);
      if (!charges) throw new SavepointRollback();
      return charges;
    });
  } catch (error) {
    if (error instanceof SavepointRollback) return null;
    throw error;
  }
}

export interface RecordedCandidate {
  accountId: string;
  laneKey: string;
  tier: number;
  weight: number;
  result: SkipReason | "chosen" | "not_evaluated";
}

export type ClaimRoute =
  | {
      kind: "chosen";
      resolved: ResolvedNewsletterSelection;
      charges: AttemptCharge[];
      carried: AttemptCharge[];
      prior: Attempt | undefined;
      admittedAt: Date;
      routeDecision: Record<string, unknown>;
    }
  | { kind: "deferred"; error: string; nextAttemptAt: Date }
  | { kind: "expired" };

// claim route
export async function selectClaimRoute(input: {
  tx: Tx;
  row: Send;
  from: string;
  now: Date;
  share: { newsletterId: string; percent: number } | null;
}): Promise<ClaimRoute> {
  const { tx, row, now } = input;
  const policy = await loadEffectivePolicy({
    publisherId: row.publisherId,
    newsletterId: row.workspaceId,
    pin: row.routingOverride?.pin,
  });
  const { effective } = policy;
  const history = await tx
    .select()
    .from(newsletterSendAttempt)
    .where(eq(newsletterSendAttempt.sendId, row.id))
    .orderBy(desc(newsletterSendAttempt.attemptNo));
  const prior = history[0];
  const refused = history.filter((attempt) => attempt.state === "refused");
  const tried = new Set(refused.map((attempt) => attempt.accountId));
  const deferUntil = new Map<string, Date>();
  for (const attempt of refused) {
    const current = deferUntil.get(attempt.accountId);
    if (attempt.deferUntil && (!current || current < attempt.deferUntil))
      deferUntil.set(attempt.accountId, attempt.deferUntil);
  }
  const ranked = rankEntries(effective.entries, {
    publisherId: row.publisherId,
    mailboxHash: row.mailboxHash,
    sendId: row.id,
    stickiness: effective.stickiness,
  });
  const records: RecordedCandidate[] = ranked.map((entry) => ({
    accountId: entry.accountId,
    laneKey: entry.laneKey,
    tier: entry.tier,
    weight: entry.weight,
    result: "not_evaluated",
  }));
  const decision = (chosen?: EffectiveEntry) => ({
    source: policy.source,
    policy: policy.revisions,
    stickiness: effective.stickiness,
    maxTruckAttempts: effective.maxTruckAttempts,
    ...(chosen
      ? { chosenAccountId: chosen.accountId, chosenLane: chosen.laneKey }
      : {}),
    candidates: records.slice(0, MAX_RECORDED_CANDIDATES),
    ...(records.length > MAX_RECORDED_CANDIDATES
      ? { omitted: records.length - MAX_RECORDED_CANDIDATES }
      : {}),
  });
  let wake: number | null = null;
  for (const [index, entry] of ranked.entries()) {
    const record = records[index]!;
    const until = deferUntil.get(entry.accountId);
    if (until && until > now) {
      record.result = "refused_by_send";
      wake = Math.min(wake ?? until.getTime(), until.getTime());
      continue;
    }
    if (
      !tried.has(entry.accountId) &&
      tried.size >= effective.maxTruckAttempts
    ) {
      record.result = "attempt_limit";
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const checked = await staticCheck(row.publisherId, entry, input.from);
    if (!checked.ok) {
      record.result = checked.reason;
      continue;
    }
    const { resolved } = checked;
    const { account, connection } = resolved;
    const candidateIpIds = resolved.ips.map((ip) => ip.id).sort();
    try {
      // eslint-disable-next-line no-await-in-loop
      await verifyPinnedNewsletterSelection({
        publisherId: row.publisherId,
        accountId: account.id,
        accountRevision: account.revision,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        selection: resolved.selection,
        candidateIpIds,
        providerPoolName: resolved.providerPoolName,
      });
    } catch {
      record.result = "verification_failed";
      continue;
    }
    // admission time
    const admittedAt = new Date();
    if (row.expiresAt <= admittedAt) return { kind: "expired" };
    const carried =
      prior?.state === "refused" &&
      prior.failoverClass === "rate_limited" &&
      prior.accountId === account.id
        ? prior.reservation
        : [];
    // eslint-disable-next-line no-await-in-loop
    const charges = await reserveInSavepoint(tx, (scope) =>
      reserveCapacity(
        scope,
        sendingAdapterFor(account.provider),
        {
          publisherId: row.publisherId,
          recipientCount: row.recipientCount,
          accountId: account.id,
          candidateIpIds,
          ...(input.share ? { share: input.share } : {}),
        },
        { account, connection },
        admittedAt,
        carried,
      ),
    );
    if (!charges) {
      record.result = "capacity";
      continue;
    }
    record.result = "chosen";
    return {
      kind: "chosen",
      resolved,
      charges,
      carried,
      prior,
      admittedAt,
      routeDecision: {
        ...decision(entry),
        ...(carried.length && prior ? { carriedFrom: prior.id } : {}),
      },
    };
  }
  const reasons = new Set(
    records.flatMap((record) =>
      record.result === "chosen" || record.result === "not_evaluated"
        ? []
        : [DEFERRAL_MESSAGES[record.result]],
    ),
  );
  return {
    kind: "deferred",
    error: reasons.size === 1 ? [...reasons][0]! : "No available route",
    nextAttemptAt: new Date(
      Math.min(now.getTime() + RETRY_MS, wake ?? Number.POSITIVE_INFINITY),
    ),
  };
}

// enqueue routability
export async function requireRoutable(input: {
  publisherId: string;
  newsletterId: string;
  pin?: EspSelection | null;
  from: string;
}): Promise<void> {
  const { effective } = await loadEffectivePolicy(input);
  if (!effective.entries.length)
    throw new NewsletterInfrastructureError(400, "esp_selection_required");
  let resolvedAny = false;
  let failure: Error | undefined;
  for (const entry of effective.entries) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const resolved = await selectionResources(
        input.publisherId,
        selectionOf(entry),
      );
      resolvedAny = true;
      if (authorizesSender(resolved.connection, input.from)) return;
    } catch (error) {
      if (error instanceof Error) failure ??= error;
    }
  }
  if (!resolvedAny && failure) throw failure;
  throw new NewsletterInfrastructureError(409, "no_route_for_sender");
}

export interface RoutePreviewCandidate {
  rank: number;
  accountId: string;
  accountName: string | null;
  provider: string | null;
  lane: EffectiveEntry["lane"];
  laneKey: string;
  tier: number;
  weight: number;
  sources: string[];
  available: boolean;
  reason: SkipReason | null;
}

// route preview
export async function previewRoute(input: {
  publisherId: string;
  newsletterId: string;
  mailboxHash?: string;
  senderDomain?: string;
}) {
  const policy = await loadEffectivePolicy({
    publisherId: input.publisherId,
    newsletterId: input.newsletterId,
  });
  const { effective } = policy;
  const ordered = input.mailboxHash
    ? rankEntries(effective.entries, {
        publisherId: input.publisherId,
        mailboxHash: input.mailboxHash,
        stickiness: effective.stickiness,
      })
    : orderEntries(effective.entries);
  const candidates: RoutePreviewCandidate[] = [];
  for (const [index, entry] of ordered.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const checked = await staticCheck(
      input.publisherId,
      entry,
      input.senderDomain ? `route@${input.senderDomain}` : undefined,
    );
    candidates.push({
      rank: index + 1,
      accountId: entry.accountId,
      accountName: checked.resolved?.account.name ?? null,
      provider: checked.resolved?.account.provider ?? null,
      lane: entry.lane,
      laneKey: entry.laneKey,
      tier: entry.tier,
      weight: entry.weight,
      sources: entry.sources,
      available: checked.ok,
      reason: checked.ok ? null : checked.reason,
    });
  }
  return {
    contactRanked: !!input.mailboxHash,
    stickiness: effective.stickiness,
    maxTruckAttempts: effective.maxTruckAttempts,
    revisions: policy.revisions,
    candidates,
  };
}

// provider of a send
export async function resolveSendProvider(
  row: Send,
): Promise<SendingProviderKind | null> {
  const [last] = await db()
    .select({ provider: newsletterSendAttempt.provider })
    .from(newsletterSendAttempt)
    .where(eq(newsletterSendAttempt.sendId, row.id))
    .orderBy(desc(newsletterSendAttempt.attemptNo))
    .limit(1);
  if (last) return isSendingProvider(last.provider) ? last.provider : null;
  const { effective } = await loadEffectivePolicy({
    publisherId: row.publisherId,
    newsletterId: row.workspaceId,
    pin: row.routingOverride?.pin,
  });
  const [first] = rankEntries(effective.entries, {
    publisherId: row.publisherId,
    mailboxHash: row.mailboxHash,
    sendId: row.id,
    stickiness: effective.stickiness,
  });
  if (!first) return null;
  const resolved = await resolveLane(row.publisherId, first);
  return resolved?.account.provider ?? null;
}
