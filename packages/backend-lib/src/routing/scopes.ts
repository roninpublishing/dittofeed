import { and, eq, inArray, sql } from "drizzle-orm";

import { Db, db } from "../db";
import {
  newsletterScopeUsage,
  publisherSendgridAccount,
  sendingIp,
  sendingIpBudget,
  sendingScopeBudget,
  SendingScopeKind,
  sendingScopePolicy,
} from "../db/publisherSchema";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { recordPublisherAudit } from "../publisherAudit";
import {
  newsletterCapacityLimits,
  normalizeScopeDomain,
  SCOPE_WINDOWS,
  windowStart,
} from "../sendingAdapters/capacity";
import { physicalWindows } from "../sendingAdapters/ipCapacity";

export const SCOPE_KINDS: readonly SendingScopeKind[] = ["account", "domain"];
export const MAX_WARMUP_STEPS = 366;

const DOMAIN_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function fail(code: string, status = 400): never {
  throw new NewsletterInfrastructureError(status, code);
}

type Policy = typeof sendingScopePolicy.$inferSelect;
type Reader = Pick<Db, "select">;

export interface ScopeWindow {
  window: "hourly" | "daily";
  windowStart: Date;
  limit: number;
  reserved: number;
  remaining: number;
}

export interface ScopePolicyView {
  accountId: string;
  accountName: string;
  scopeKind: SendingScopeKind;
  scopeKey: string;
  status: "active" | "paused";
  hourlyLimit: number;
  dailyLimit: number;
  warmupStartedAt: Date | null;
  warmupSchedule: Policy["warmupSchedule"];
  effective: { hourly: number; daily: number };
  windows: ScopeWindow[];
  createdAt: Date;
  updatedAt: Date;
}

const windowName = (seconds: number) =>
  seconds === 3600 ? ("hourly" as const) : ("daily" as const);

// current windows of one policy
export function policyWindows(
  policy: Policy,
  now: Date,
  budgets: Pick<
    typeof sendingScopeBudget.$inferSelect,
    | "accountId"
    | "scopeKind"
    | "scopeKey"
    | "windowStart"
    | "windowSeconds"
    | "reserved"
  >[],
): ScopeWindow[] {
  const limits = newsletterCapacityLimits(policy, now);
  return SCOPE_WINDOWS.map((seconds) => {
    const start = windowStart(now, seconds);
    const limit = seconds === 3600 ? limits.hourly : limits.daily;
    const reserved =
      budgets.find(
        (budget) =>
          budget.accountId === policy.accountId &&
          budget.scopeKind === policy.scopeKind &&
          budget.scopeKey === policy.scopeKey &&
          budget.windowSeconds === seconds &&
          budget.windowStart.getTime() === start.getTime(),
      )?.reserved ?? 0;
    return {
      window: windowName(seconds),
      windowStart: start,
      limit,
      reserved,
      remaining: policy.status === "active" ? Math.max(0, limit - reserved) : 0,
    };
  });
}

// current budgets of policies
export async function loadScopeBudgets(
  reader: Reader,
  accountIds: string[],
  now: Date,
) {
  if (!accountIds.length) return [];
  return reader
    .select()
    .from(sendingScopeBudget)
    .where(
      and(
        inArray(sendingScopeBudget.accountId, accountIds),
        inArray(
          sendingScopeBudget.windowStart,
          SCOPE_WINDOWS.map((seconds) => windowStart(now, seconds)),
        ),
      ),
    );
}

// list policies with usage
export async function listScopePolicies(
  publisherId: string,
  input: { accountId?: string } = {},
  now: Date = new Date(),
) {
  const accounts = await db()
    .select({
      id: publisherSendgridAccount.id,
      name: publisherSendgridAccount.name,
    })
    .from(publisherSendgridAccount)
    .where(
      and(
        eq(publisherSendgridAccount.publisherId, publisherId),
        input.accountId
          ? eq(publisherSendgridAccount.id, input.accountId)
          : undefined,
      ),
    );
  if (input.accountId && !accounts.length) fail("esp_account_not_found", 404);
  const ids = accounts.map((account) => account.id);
  if (!ids.length) return { generatedAt: now, scopes: [] };
  const [policies, budgets] = await Promise.all([
    db()
      .select()
      .from(sendingScopePolicy)
      .where(inArray(sendingScopePolicy.accountId, ids))
      .orderBy(
        sendingScopePolicy.accountId,
        sendingScopePolicy.scopeKind,
        sendingScopePolicy.scopeKey,
      ),
    loadScopeBudgets(db(), ids, now),
  ]);
  const names = new Map(accounts.map((account) => [account.id, account.name]));
  const scopes: ScopePolicyView[] = policies
    .map((policy) => ({
      accountId: policy.accountId,
      accountName: names.get(policy.accountId) ?? "",
      scopeKind: policy.scopeKind,
      scopeKey: policy.scopeKey,
      status: policy.status,
      hourlyLimit: policy.hourlyLimit,
      dailyLimit: policy.dailyLimit,
      warmupStartedAt: policy.warmupStartedAt,
      warmupSchedule: policy.warmupSchedule,
      effective: newsletterCapacityLimits(policy, now),
      windows: policyWindows(policy, now, budgets),
      createdAt: policy.createdAt,
      updatedAt: policy.updatedAt,
    }))
    .sort(
      (a, b) =>
        a.accountName.localeCompare(b.accountName) ||
        a.accountId.localeCompare(b.accountId) ||
        a.scopeKind.localeCompare(b.scopeKind) ||
        a.scopeKey.localeCompare(b.scopeKey),
    );
  return { generatedAt: now, scopes };
}

export interface ScopePolicyInput {
  publisherId: string;
  accountId: string;
  scopeKind: SendingScopeKind;
  scopeKey?: string;
  status?: "active" | "paused";
  hourlyLimit: number;
  dailyLimit: number;
  warmupStartedAt?: string | null;
  warmupSchedule?: Policy["warmupSchedule"];
  actor: string;
}

const validLimit = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;

function snapshot(policy: Policy) {
  return {
    scopeKind: policy.scopeKind,
    scopeKey: policy.scopeKey,
    status: policy.status,
    hourlyLimit: policy.hourlyLimit,
    dailyLimit: policy.dailyLimit,
    warmupStartedAt: policy.warmupStartedAt?.toISOString() ?? null,
    warmupSchedule: policy.warmupSchedule,
  };
}

// upsert policy with audit
export async function putScopePolicy(input: ScopePolicyInput) {
  if (!SCOPE_KINDS.includes(input.scopeKind)) fail("invalid_scope_kind");
  let scopeKey = "";
  if (input.scopeKind === "account") {
    if (input.scopeKey) fail("invalid_scope_key");
  } else {
    scopeKey = normalizeScopeDomain(input.scopeKey ?? "");
    if (!DOMAIN_NAME.test(scopeKey)) fail("invalid_scope_key");
  }
  if (
    (input.status !== undefined &&
      !["active", "paused"].includes(input.status)) ||
    !validLimit(input.hourlyLimit) ||
    !validLimit(input.dailyLimit)
  )
    fail("invalid_scope_capacity");
  const { warmupSchedule } = input;
  if (
    warmupSchedule &&
    (warmupSchedule.length > MAX_WARMUP_STEPS ||
      warmupSchedule.some(
        (step, index) =>
          !Number.isInteger(step.afterDays) ||
          step.afterDays < 0 ||
          !validLimit(step.hourlyLimit) ||
          !validLimit(step.dailyLimit) ||
          (index > 0 && step.afterDays <= warmupSchedule[index - 1]!.afterDays),
      ))
  )
    fail("invalid_warmup_schedule");
  const warmupStartedAt =
    typeof input.warmupStartedAt === "string"
      ? new Date(input.warmupStartedAt)
      : input.warmupStartedAt;
  if (warmupStartedAt && !Number.isFinite(warmupStartedAt.getTime()))
    fail("invalid_warmup_start");
  return db().transaction(async (tx) => {
    const [account] = await tx
      .select({ id: publisherSendgridAccount.id })
      .from(publisherSendgridAccount)
      .where(
        and(
          eq(publisherSendgridAccount.id, input.accountId),
          eq(publisherSendgridAccount.publisherId, input.publisherId),
        ),
      );
    if (!account) fail("esp_account_not_found", 404);
    // one writer per account
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${input.accountId}), hashtext('capacity-scope'))`,
    );
    const [existing] = await tx
      .select()
      .from(sendingScopePolicy)
      .where(
        and(
          eq(sendingScopePolicy.accountId, input.accountId),
          eq(sendingScopePolicy.scopeKind, input.scopeKind),
          eq(sendingScopePolicy.scopeKey, scopeKey),
        ),
      )
      .for("update");
    const next = {
      status: input.status ?? existing?.status ?? "paused",
      hourlyLimit: input.hourlyLimit,
      dailyLimit: input.dailyLimit,
      warmupStartedAt:
        warmupStartedAt === undefined
          ? existing?.warmupStartedAt ?? null
          : warmupStartedAt,
      warmupSchedule: warmupSchedule ?? existing?.warmupSchedule ?? [],
    };
    const key = { scopeKind: input.scopeKind, scopeKey };
    if (
      existing &&
      JSON.stringify(snapshot(existing)) ===
        JSON.stringify(snapshot({ ...existing, ...next }))
    )
      return { accountId: input.accountId, ...key, changed: false };
    const now = new Date();
    const [row] = existing
      ? await tx
          .update(sendingScopePolicy)
          .set({ ...next, updatedAt: now })
          .where(
            and(
              eq(sendingScopePolicy.accountId, input.accountId),
              eq(sendingScopePolicy.scopeKind, input.scopeKind),
              eq(sendingScopePolicy.scopeKey, scopeKey),
            ),
          )
          .returning()
      : await tx
          .insert(sendingScopePolicy)
          .values({ accountId: input.accountId, ...key, ...next })
          .returning();
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.actor,
      action: "capacity.scope_policy",
      targetType: "capacity_scope",
      targetId: input.accountId,
      previous: existing ? snapshot(existing) : null,
      next: snapshot(row!),
    });
    return { accountId: input.accountId, ...key, changed: true };
  });
}

// policy delete
export async function deleteScopePolicy(input: {
  publisherId: string;
  accountId: string;
  scopeKind: SendingScopeKind;
  scopeKey?: string;
  actor: string;
}) {
  if (!SCOPE_KINDS.includes(input.scopeKind)) fail("invalid_scope_kind");
  let scopeKey = "";
  if (input.scopeKind === "account") {
    if (input.scopeKey) fail("invalid_scope_key");
  } else {
    scopeKey = normalizeScopeDomain(input.scopeKey ?? "");
    if (!DOMAIN_NAME.test(scopeKey)) fail("invalid_scope_key");
  }
  return db().transaction(async (tx) => {
    const [account] = await tx
      .select({ id: publisherSendgridAccount.id })
      .from(publisherSendgridAccount)
      .where(
        and(
          eq(publisherSendgridAccount.id, input.accountId),
          eq(publisherSendgridAccount.publisherId, input.publisherId),
        ),
      );
    if (!account) fail("esp_account_not_found", 404);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${input.accountId}), hashtext('capacity-scope'))`,
    );
    const key = {
      accountId: input.accountId,
      scopeKind: input.scopeKind,
      scopeKey,
    };
    const [existing] = await tx
      .select()
      .from(sendingScopePolicy)
      .where(
        and(
          eq(sendingScopePolicy.accountId, key.accountId),
          eq(sendingScopePolicy.scopeKind, key.scopeKind),
          eq(sendingScopePolicy.scopeKey, key.scopeKey),
        ),
      )
      .for("update");
    if (!existing) return fail("scope_policy_not_found", 404);
    await tx
      .delete(newsletterScopeUsage)
      .where(
        and(
          eq(newsletterScopeUsage.accountId, key.accountId),
          eq(newsletterScopeUsage.scopeKind, key.scopeKind),
          eq(newsletterScopeUsage.scopeKey, key.scopeKey),
        ),
      );
    await tx
      .delete(sendingScopeBudget)
      .where(
        and(
          eq(sendingScopeBudget.accountId, key.accountId),
          eq(sendingScopeBudget.scopeKind, key.scopeKind),
          eq(sendingScopeBudget.scopeKey, key.scopeKey),
        ),
      );
    await tx
      .delete(sendingScopePolicy)
      .where(
        and(
          eq(sendingScopePolicy.accountId, key.accountId),
          eq(sendingScopePolicy.scopeKind, key.scopeKind),
          eq(sendingScopePolicy.scopeKey, key.scopeKey),
        ),
      );
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.actor,
      action: "capacity.scope_policy_delete",
      targetType: "capacity_scope",
      targetId: input.accountId,
      previous: snapshot(existing),
      next: null,
    });
    return {
      accountId: input.accountId,
      scopeKind: key.scopeKind,
      scopeKey,
      deleted: true,
    };
  });
}

export type HeadroomReason = "paused" | "full";

export interface ScopeHeadroom {
  kind: "ip" | SendingScopeKind;
  key: string;
  label: string | null;
  window: "hourly" | "daily" | null;
  limit: number;
  reserved: number;
  remaining: number;
  reason: HeadroomReason | null;
}

// read-only headroom of one candidate
export async function candidateHeadroom(
  reader: Reader,
  input: {
    accountId: string;
    candidateIps: { id: string; canonicalIpId: string }[];
    fromDomain: string | null;
    cost: number;
    now: Date;
  },
): Promise<ScopeHeadroom[]> {
  const { now, cost } = input;
  const rows: ScopeHeadroom[] = [];
  const roots = [
    ...new Set(input.candidateIps.map((ip) => ip.canonicalIpId)),
  ].sort();
  if (roots.length) {
    const peers = await reader
      .select()
      .from(sendingIp)
      .where(
        and(
          inArray(sendingIp.canonicalIpId, roots),
          sql`${sendingIp.providerVerifiedAt} is not null`,
        ),
      );
    const addresses = await reader
      .select({ id: sendingIp.id, address: sendingIp.address })
      .from(sendingIp)
      .where(inArray(sendingIp.id, roots));
    const budgets = await reader
      .select()
      .from(sendingIpBudget)
      .where(
        and(
          inArray(sendingIpBudget.ipId, roots),
          inArray(
            sendingIpBudget.windowStart,
            SCOPE_WINDOWS.map((seconds) => windowStart(now, seconds)),
          ),
        ),
      );
    for (const root of roots) {
      const physical = peers.filter((ip) => ip.canonicalIpId === root);
      const label =
        addresses.find((ip) => ip.id === root)?.address ??
        physical[0]?.address ??
        null;
      if (!physical.length || physical.some((ip) => ip.status !== "active")) {
        rows.push({
          kind: "ip",
          key: root,
          label,
          window: null,
          limit: 0,
          reserved: 0,
          remaining: 0,
          reason: "paused",
        });
        continue;
      }
      for (const { seconds, limit } of physicalWindows(physical, now)) {
        const start = windowStart(now, seconds).getTime();
        const reserved =
          budgets.find(
            (budget) =>
              budget.ipId === root &&
              budget.windowSeconds === seconds &&
              budget.windowStart.getTime() === start,
          )?.reserved ?? 0;
        const remaining = Math.max(0, limit - reserved);
        rows.push({
          kind: "ip",
          key: root,
          label,
          window: windowName(seconds),
          limit,
          reserved,
          remaining,
          reason: remaining < cost ? "full" : null,
        });
      }
    }
  }
  const domain = input.fromDomain ? normalizeScopeDomain(input.fromDomain) : "";
  const policies = await reader
    .select()
    .from(sendingScopePolicy)
    .where(eq(sendingScopePolicy.accountId, input.accountId));
  const budgets = await loadScopeBudgets(reader, [input.accountId], now);
  for (const policy of policies.sort(
    (a, b) =>
      a.scopeKind.localeCompare(b.scopeKind) ||
      a.scopeKey.localeCompare(b.scopeKey),
  )) {
    if (policy.scopeKind === "domain" && policy.scopeKey !== domain) continue;
    if (policy.status !== "active") {
      rows.push({
        kind: policy.scopeKind,
        key: policy.scopeKey,
        label: null,
        window: null,
        limit: 0,
        reserved: 0,
        remaining: 0,
        reason: "paused",
      });
      continue;
    }
    for (const window of policyWindows(policy, now, budgets))
      rows.push({
        kind: policy.scopeKind,
        key: policy.scopeKey,
        label: null,
        window: window.window,
        limit: window.limit,
        reserved: window.reserved,
        remaining: window.remaining,
        reason: window.remaining < cost ? "full" : null,
      });
  }
  return rows;
}
