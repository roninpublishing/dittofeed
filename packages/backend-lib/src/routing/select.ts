import { desc, eq } from "drizzle-orm";
import { EspSelection } from "isomorphic-lib/src/publications";

import { db } from "../db";
import {
  AttemptCharge,
  newsletterSendAttempt,
  publisherSendgridAccount,
  sendingConnection,
} from "../db/publisherSchema";
// eslint-disable-next-line import/no-cycle
import {
  ResolvedNewsletterSelection,
  selectionResources,
  verifyPinnedNewsletterSelection,
} from "../newsletterInfrastructure";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { reserveCapacity } from "../sendingAdapters/capacity";
// eslint-disable-next-line import/no-cycle
import {
  isSandboxAccount,
  isSendingProvider,
  isTrialAccount,
  sendingAdapterFor,
} from "../sendingAdapters/registry";
import {
  NeutralEnvelope,
  Send,
  SendingProviderKind,
  Tx,
} from "../sendingAdapters/types";
import {
  BreakerSettings,
  evaluateReadiness,
  evaluateScope,
  HealthRow,
} from "./breaker";
// eslint-disable-next-line import/no-cycle
import {
  ACCOUNT_SCOPE,
  claimProbes,
  domainScope,
  healthKey,
  loadHealth,
  recordVerificationFault,
  releaseProbes,
  ScopeRef,
} from "./health";
import {
  EffectiveEntry,
  orderEntries,
  rankEntries,
  selectionOf,
} from "./policy";
import { candidateHeadroom, ScopeHeadroom } from "./scopes";
import { loadEffectivePolicy } from "./store";

export const MAX_RECORDED_CANDIDATES = 20;
const RETRY_MS = 60_000;

export type SkipReason =
  | "attempt_limit"
  | "lane_unavailable"
  | "truck_paused"
  | "truck_draining"
  | "truck_retired"
  | "gate_closed"
  | "readiness_stale"
  | "readiness_failed"
  | "sender_not_authorized"
  | "deferred"
  | "suspended"
  | "circuit_open"
  | "verification_failed"
  | "sandbox"
  | "message_unsupported"
  | "capacity"
  | "domain_restricted"
  | "trial_account";

type Attempt = typeof newsletterSendAttempt.$inferSelect;
type Connection = typeof sendingConnection.$inferSelect;
type Account = typeof publisherSendgridAccount.$inferSelect;

export const DEFERRAL_MESSAGES: Record<SkipReason, string> = {
  attempt_limit: "No available route",
  lane_unavailable: "No available route",
  truck_paused: "No available route",
  truck_draining: "No available route",
  truck_retired: "No available route",
  readiness_stale: "No available route",
  readiness_failed: "No available route",
  sender_not_authorized: "No available route",
  deferred: "No available route",
  suspended: "No available route",
  circuit_open: "No available route",
  gate_closed: "Release gate closed or paused",
  verification_failed: "Pinned ESP selection not verified",
  capacity: "Capacity deferred",
  sandbox: "No available route",
  message_unsupported: "No available route",
  domain_restricted: "No available route",
  trial_account: "No available route",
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

function domainOf(from: string): string | null {
  return from.trim().toLowerCase().split("@")[1]?.replace(/\.$/, "") || null;
}

interface StoredDomain {
  limit?: string;
}

// stored inspection entry of a domain
export function storedDomain(
  connection: Pick<Connection, "provisioning">,
  domain: string,
): StoredDomain | null {
  const { domains } = connection.provisioning;
  if (!Array.isArray(domains)) return null;
  const list: unknown[] = domains;
  for (const item of list) {
    if (
      item &&
      typeof item === "object" &&
      "domain" in item &&
      typeof item.domain === "string" &&
      item.domain.toLowerCase() === domain
    )
      return {
        ...("limit" in item && typeof item.limit === "string"
          ? { limit: item.limit }
          : {}),
      };
  }
  return null;
}

// permanent blockers
export function permanentBlock(
  account: Pick<Account, "operatorState" | "provider" | "providerConfig">,
  connection: Pick<
    Connection,
    "senderEmails" | "senderDomains" | "provisioning"
  >,
  from: string,
): SkipReason | null {
  if (account.operatorState === "retired") return "truck_retired";
  if (isTrialAccount(account)) return "trial_account";
  if (!authorizesSender(connection, from)) return "sender_not_authorized";
  const domain = domainOf(from);
  if (domain && storedDomain(connection, domain)?.limit)
    return "domain_restricted";
  return null;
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

export interface HealthContext {
  health: Map<string, HealthRow>;
  now: Date;
  settings: BreakerSettings;
  sendId: string | null;
  envelope?: NeutralEnvelope;
}

export type StaticCheck =
  | { ok: true; resolved: ResolvedNewsletterSelection; probes: ScopeRef[] }
  | {
      ok: false;
      reason: SkipReason;
      resolved?: ResolvedNewsletterSelection;
      until?: Date | null;
    };

const STATE_REASONS = {
  paused: "truck_paused",
  draining: "truck_draining",
  retired: "truck_retired",
} as const;

export type TruckVerdict =
  | { ok: true; probes: ScopeRef[] }
  | { ok: false; reason: SkipReason; until?: Date | null };

// shared truck eligibility
export function evaluateTruck(input: {
  publisherId: string;
  account: Account;
  connection: Connection;
  context: HealthContext;
  from?: string;
}): TruckVerdict {
  const { publisherId, account, connection, context, from } = input;
  if (account.operatorState !== "active")
    return { ok: false, reason: STATE_REASONS[account.operatorState] };
  if (isSandboxAccount(account)) return { ok: false, reason: "sandbox" };
  if (isTrialAccount(account)) return { ok: false, reason: "trial_account" };
  if (!gateOpen(publisherId, account, connection))
    return { ok: false, reason: "gate_closed" };
  const readiness = evaluateReadiness(
    context.health.get(healthKey(account.id, ACCOUNT_SCOPE)),
    context.now,
    context.settings.readinessTtlSeconds,
  );
  if (!readiness.ok) return { ok: false, reason: readiness.reason };
  if (from) {
    const blocked = permanentBlock(account, connection, from);
    if (blocked) return { ok: false, reason: blocked };
  }
  if (
    context.envelope &&
    !sendingAdapterFor(account.provider).canSend(context.envelope, {
      account,
      connection,
    }).ok
  )
    return { ok: false, reason: "message_unsupported" };
  const domain = from ? domainOf(from) : null;
  const scopes = domain
    ? [ACCOUNT_SCOPE, domainScope(domain)]
    : [ACCOUNT_SCOPE];
  const probes: ScopeRef[] = [];
  for (const scope of scopes) {
    const verdict = evaluateScope(
      context.health.get(healthKey(account.id, scope)),
      context.sendId,
      context.now,
    );
    if (!verdict.ok)
      return { ok: false, reason: verdict.reason, until: verdict.until };
    if (verdict.probe) probes.push(scope);
  }
  return { ok: true, probes };
}

// static route checks
export async function staticCheck(
  publisherId: string,
  entry: EffectiveEntry,
  context: HealthContext,
  from?: string,
): Promise<StaticCheck> {
  const resolved = await resolveLane(publisherId, entry);
  if (!resolved) return { ok: false, reason: "lane_unavailable" };
  const verdict = evaluateTruck({
    publisherId,
    account: resolved.account,
    connection: resolved.connection,
    context,
    from,
  });
  return verdict.ok
    ? { ok: true, resolved, probes: verdict.probes }
    : { ...verdict, resolved };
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
  envelope?: NeutralEnvelope;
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
  const tried = new Set(
    history
      .filter((attempt) => attempt.state === "refused")
      .map((attempt) => attempt.accountId),
  );
  const ranked = rankEntries(effective.entries, {
    publisherId: row.publisherId,
    mailboxHash: row.mailboxHash,
    sendId: row.id,
    stickiness: effective.stickiness,
  });
  const context: HealthContext = {
    health: await loadHealth(
      tx,
      [...new Set(ranked.map((entry) => entry.accountId))],
      domainOf(input.from),
    ),
    now,
    settings: effective.breaker,
    sendId: row.id,
    envelope: input.envelope,
  };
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
    breaker: effective.breaker,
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
    if (
      !tried.has(entry.accountId) &&
      tried.size >= effective.maxTruckAttempts
    ) {
      record.result = "attempt_limit";
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const checked = await staticCheck(
      row.publisherId,
      entry,
      context,
      input.from,
    );
    if (!checked.ok) {
      record.result = checked.reason;
      if (checked.until && checked.until > now)
        wake = Math.min(
          wake ?? checked.until.getTime(),
          checked.until.getTime(),
        );
      continue;
    }
    const { resolved, probes } = checked;
    const { account, connection } = resolved;
    // probe slots
    if (
      probes.length &&
      // eslint-disable-next-line no-await-in-loop
      !(await claimProbes(tx, {
        accountId: account.id,
        scopes: probes,
        sendId: row.id,
        now,
      }))
    ) {
      record.result = "circuit_open";
      continue;
    }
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
    } catch (error) {
      // live check fault
      // eslint-disable-next-line no-await-in-loop
      await recordVerificationFault(tx, {
        accountId: account.id,
        sendId: row.id,
        code:
          error instanceof NewsletterInfrastructureError
            ? error.code
            : "verification_failed",
        settings: effective.breaker,
        now,
      });
      record.result = "verification_failed";
      continue;
    }
    // admission time
    const admittedAt = new Date();
    if (row.expiresAt <= admittedAt) {
      // eslint-disable-next-line no-await-in-loop
      await releaseProbes(tx, row.id);
      return { kind: "expired" };
    }
    const carried =
      prior?.state === "refused" &&
      (prior.failoverClass === "rate_limited" || prior.providerStatus === 429) &&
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
          fromDomain: domainOf(input.from),
          ...(input.share ? { share: input.share } : {}),
        },
        { account, connection },
        admittedAt,
        carried,
      ),
    );
    if (!charges) {
      // eslint-disable-next-line no-await-in-loop
      await releaseProbes(tx, row.id);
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
        ...(probes.length ? { probes } : {}),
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
      if (!permanentBlock(resolved.account, resolved.connection, input.from))
        return;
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
  until: Date | null;
  capacity: ScopeHeadroom[];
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
  const domain = input.senderDomain?.trim().toLowerCase() || null;
  const context: HealthContext = {
    health: await loadHealth(
      db(),
      [...new Set(ordered.map((entry) => entry.accountId))],
      domain,
    ),
    now: new Date(),
    settings: effective.breaker,
    sendId: null,
  };
  const candidates: RoutePreviewCandidate[] = [];
  for (const [index, entry] of ordered.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const checked = await staticCheck(
      input.publisherId,
      entry,
      context,
      domain ? `route@${domain}` : undefined,
    );
    // headroom per scope
    const capacity = checked.resolved
      ? // eslint-disable-next-line no-await-in-loop
        await candidateHeadroom(db(), {
          accountId: checked.resolved.account.id,
          candidateIps: checked.resolved.ips,
          fromDomain: domain,
          cost: 1,
          now: context.now,
        })
      : [];
    const full = checked.ok && capacity.some((scope) => scope.reason);
    let reason: SkipReason | null = null;
    if (!checked.ok) reason = checked.reason;
    else if (full) reason = "capacity";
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
      available: checked.ok && !full,
      reason,
      until: checked.ok ? null : checked.until ?? null,
      capacity,
    });
  }
  return {
    contactRanked: !!input.mailboxHash,
    stickiness: effective.stickiness,
    maxTruckAttempts: effective.maxTruckAttempts,
    breaker: effective.breaker,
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
