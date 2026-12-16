import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  max,
} from "drizzle-orm";

import { db } from "../db";
import {
  newsletter,
  newsletterSend,
  publisherSendgridAccount,
  sendingConnection,
  sendingTruckHealth,
  TruckOperatorState,
} from "../db/publisherSchema";
import { workspace } from "../db/schema";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import {
  isSandboxAccount,
  isTrialAccount,
  ProviderCapabilities,
  providerCapabilities,
} from "../sendingAdapters/registry";
import { resolveBreaker } from "./breaker";
import { healthKey, loadHealth } from "./health";
import { orderEntries } from "./policy";
import {
  evaluateTruck,
  HealthContext,
  SkipReason,
  staticCheck,
} from "./select";
import { loadEffectivePolicy, loadPolicyViews } from "./store";

const USAGE_DAYS = 90;
const MAX_NEWSLETTER_DOMAINS = 10;
const DAY_MS = 86_400_000;

export type CellState =
  | "verified"
  | "pending"
  | "failed"
  | "missing"
  | "not_applicable";

export interface MatrixCell {
  accountId: string;
  state: CellState;
  authorizedBy: "domain" | "address" | null;
  checkedAt: Date | null;
  eligible: boolean;
  blocker: SkipReason | null;
  until: Date | null;
}

export interface MatrixTruck {
  accountId: string;
  name: string;
  provider: string;
  sandbox: boolean;
  trial: boolean;
  operatorState: TruckOperatorState;
  capabilities: ProviderCapabilities;
}

export interface MatrixNewsletter {
  newsletterId: string;
  name: string;
  sends: number;
  lastSendAt: Date | null;
}

export interface MatrixDmarc {
  accountId: string;
  policy: string | null;
  pct: number | null;
  status: string | null;
}

export interface MatrixRow {
  domain: string;
  newsletters: MatrixNewsletter[];
  dmarc: MatrixDmarc[];
  cells: MatrixCell[];
}

type Account = typeof publisherSendgridAccount.$inferSelect;
type Connection = typeof sendingConnection.$inferSelect;

// normalized domain name
export function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

function domainOfAddress(address: string): string {
  return normalizeDomain(address.split("@")[1] ?? "");
}

interface StoredDmarc {
  policy: string | null;
  pct: number | null;
  status: string | null;
}

interface StoredEntry {
  domain: string;
  valid: boolean;
  status: string | null;
  limit: string | null;
  dmarc: StoredDmarc | null;
}

// stored DMARC report
function storedDmarc(value: unknown): StoredDmarc | null {
  if (!value || typeof value !== "object") return null;
  return {
    policy:
      "policy" in value && typeof value.policy === "string"
        ? value.policy
        : null,
    pct: "pct" in value && typeof value.pct === "number" ? value.pct : null,
    status:
      "status" in value && typeof value.status === "string"
        ? value.status
        : null,
  };
}

// stored inspection entries
function storedEntries(connection: Connection): StoredEntry[] {
  const { domains } = connection.provisioning;
  if (!Array.isArray(domains)) return [];
  const list: unknown[] = domains;
  const entries: StoredEntry[] = [];
  for (const item of list) {
    if (
      !item ||
      typeof item !== "object" ||
      !("domain" in item) ||
      typeof item.domain !== "string"
    )
      continue;
    entries.push({
      domain: normalizeDomain(item.domain),
      valid: "valid" in item && item.valid === true,
      status:
        "status" in item && typeof item.status === "string"
          ? item.status
          : null,
      limit:
        "limit" in item && typeof item.limit === "string" ? item.limit : null,
      dmarc: "dmarc" in item ? storedDmarc(item.dmarc) : null,
    });
  }
  return entries;
}

function inspectedAt(connection: Connection): Date | null {
  const { inspectedAt: stamp } = connection.provisioning;
  if (typeof stamp !== "string") return null;
  const at = new Date(stamp);
  return Number.isNaN(at.getTime()) ? null : at;
}

function authorizedBy(
  connection: Connection,
  domain: string,
): "domain" | "address" | null {
  if (connection.senderDomains.some((item) => normalizeDomain(item) === domain))
    return "domain";
  if (
    connection.senderEmails.some((email) => domainOfAddress(email) === domain)
  )
    return "address";
  return null;
}

// authorization state
export function authorizationState(
  connection: Connection,
  domain: string,
  entries: StoredEntry[] = storedEntries(connection),
): { state: CellState; authorizedBy: "domain" | "address" | null } {
  const by = authorizedBy(connection, domain);
  const entry = entries.find((item) => item.domain === domain);
  if (entry?.limit) return { state: "not_applicable", authorizedBy: by };
  if (entry && entry.status !== "missing") {
    if (entry.valid) return { state: "verified", authorizedBy: by };
    if (["failed", "degraded", "suspended"].includes(entry.status ?? ""))
      return { state: "failed", authorizedBy: by };
    return { state: "pending", authorizedBy: by };
  }
  if (by === null) return { state: "missing", authorizedBy: by };
  if (connection.status === "error")
    return { state: "failed", authorizedBy: by };
  const at = inspectedAt(connection);
  if (!at) return { state: "pending", authorizedBy: by };
  if (by === "address")
    return {
      state: connection.provisioning.ready === true ? "verified" : "pending",
      authorizedBy: by,
    };
  return { state: "missing", authorizedBy: by };
}

interface TruckRecord {
  account: Account;
  connection: Connection | null;
}

async function loadTrucks(publisherId: string): Promise<TruckRecord[]> {
  const rows = await db()
    .select({
      account: publisherSendgridAccount,
      connection: sendingConnection,
    })
    .from(publisherSendgridAccount)
    .leftJoin(
      sendingConnection,
      eq(sendingConnection.accountId, publisherSendgridAccount.id),
    )
    .where(eq(publisherSendgridAccount.publisherId, publisherId))
    .orderBy(publisherSendgridAccount.name, publisherSendgridAccount.id);
  return rows;
}

// domains observed in sends
async function sendUsage(publisherId: string, now: Date) {
  const since = new Date(now.getTime() - USAGE_DAYS * DAY_MS);
  return db()
    .select({
      newsletterId: newsletterSend.workspaceId,
      name: workspace.name,
      domain: newsletterSend.senderDomain,
      sends: count(),
      lastSendAt: max(newsletterSend.createdAt),
    })
    .from(newsletterSend)
    .innerJoin(workspace, eq(workspace.id, newsletterSend.workspaceId))
    .where(
      and(
        eq(newsletterSend.publisherId, publisherId),
        gte(newsletterSend.createdAt, since),
        isNotNull(newsletterSend.senderDomain),
      ),
    )
    .groupBy(
      newsletterSend.workspaceId,
      workspace.name,
      newsletterSend.senderDomain,
    );
}

// domain and sender matrix
export async function getDomainMatrix(
  publisherId: string,
  now: Date = new Date(),
) {
  const trucks = await loadTrucks(publisherId);
  const ids = trucks.map(({ account }) => account.id);
  const [healthRows, usage, views] = await Promise.all([
    ids.length
      ? db()
          .select()
          .from(sendingTruckHealth)
          .where(inArray(sendingTruckHealth.accountId, ids))
      : [],
    sendUsage(publisherId, now),
    loadPolicyViews(publisherId),
  ]);
  const health = new Map(
    healthRows.map((row) => [
      healthKey(row.accountId, { kind: row.scopeKind, key: row.scopeKey }),
      row,
    ]),
  );
  const context: HealthContext = {
    health,
    now,
    settings: resolveBreaker([views.publisher?.breaker]),
    sendId: null,
  };
  const entries = new Map(
    trucks.map(({ connection }) => [
      connection?.id ?? "",
      connection ? storedEntries(connection) : [],
    ]),
  );
  const names = new Set<string>();
  for (const { connection } of trucks) {
    if (!connection) continue;
    for (const item of connection.senderDomains)
      names.add(normalizeDomain(item));
    for (const email of connection.senderEmails)
      names.add(domainOfAddress(email));
    for (const entry of entries.get(connection.id) ?? [])
      names.add(entry.domain);
  }
  for (const row of usage)
    if (row.domain) names.add(normalizeDomain(row.domain));
  names.delete("");
  const rows: MatrixRow[] = [...names].sort().map((domain) => {
    const newsletters = new Map<string, MatrixNewsletter>();
    for (const row of usage) {
      if (!row.domain || normalizeDomain(row.domain) !== domain) continue;
      const current = newsletters.get(row.newsletterId);
      newsletters.set(row.newsletterId, {
        newsletterId: row.newsletterId,
        name: row.name,
        sends: (current?.sends ?? 0) + row.sends,
        lastSendAt:
          current?.lastSendAt &&
          row.lastSendAt &&
          current.lastSendAt > row.lastSendAt
            ? current.lastSendAt
            : row.lastSendAt,
      });
    }
    const dmarc: MatrixDmarc[] = [];
    const cells = trucks.map(({ account, connection }): MatrixCell => {
      if (!connection)
        return {
          accountId: account.id,
          state: "not_applicable",
          authorizedBy: null,
          checkedAt: null,
          eligible: false,
          blocker: "lane_unavailable",
          until: null,
        };
      const stored = entries.get(connection.id) ?? [];
      const found = stored.find((item) => item.domain === domain);
      if (found?.dmarc) dmarc.push({ accountId: account.id, ...found.dmarc });
      const authorization = authorizationState(connection, domain, stored);
      const verdict = evaluateTruck({
        publisherId,
        account,
        connection,
        context,
        from: `route@${domain}`,
      });
      return {
        accountId: account.id,
        state: authorization.state,
        authorizedBy: authorization.authorizedBy,
        checkedAt: inspectedAt(connection),
        eligible: verdict.ok,
        blocker: verdict.ok ? null : verdict.reason,
        until:
          !verdict.ok && verdict.until && verdict.until > now
            ? verdict.until
            : null,
      };
    });
    return {
      domain,
      newsletters: [...newsletters.values()].sort(
        (a, b) => b.sends - a.sends || a.name.localeCompare(b.name),
      ),
      dmarc,
      cells,
    };
  });
  return {
    generatedAt: now,
    trucks: trucks.map(
      ({ account }): MatrixTruck => ({
        accountId: account.id,
        name: account.name,
        provider: account.provider,
        sandbox: isSandboxAccount(account),
        trial: isTrialAccount(account),
        operatorState: account.operatorState,
        capabilities: providerCapabilities(account.provider),
      }),
    ),
    domains: rows,
  };
}

export interface EligibleRoute {
  accountId: string;
  accountName: string | null;
  provider: string | null;
  laneKey: string;
  tier: number;
  weight: number;
  eligible: boolean;
  reason: SkipReason | null;
  until: Date | null;
}

export interface EligibilityDomain {
  domain: string;
  source: "sends" | "requested";
  sends: number | null;
  lastSendAt: Date | null;
  eligibleCount: number;
  routes: EligibleRoute[];
}

// newsletter eligibility
export async function getNewsletterEligibility(input: {
  publisherId: string;
  newsletterId: string;
  senderDomain?: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const [owned] = await db()
    .select({ id: newsletter.workspaceId })
    .from(newsletter)
    .where(
      and(
        eq(newsletter.workspaceId, input.newsletterId),
        eq(newsletter.publisherId, input.publisherId),
      ),
    );
  if (!owned)
    throw new NewsletterInfrastructureError(404, "newsletter_not_found");
  const { effective } = await loadEffectivePolicy({
    publisherId: input.publisherId,
    newsletterId: input.newsletterId,
  });
  const ordered = orderEntries(effective.entries);
  const observed = input.senderDomain
    ? []
    : await db()
        .select({
          domain: newsletterSend.senderDomain,
          sends: count(),
          lastSendAt: max(newsletterSend.createdAt),
        })
        .from(newsletterSend)
        .where(
          and(
            eq(newsletterSend.publisherId, input.publisherId),
            eq(newsletterSend.workspaceId, input.newsletterId),
            gte(
              newsletterSend.createdAt,
              new Date(now.getTime() - USAGE_DAYS * DAY_MS),
            ),
            isNotNull(newsletterSend.senderDomain),
          ),
        )
        .groupBy(newsletterSend.senderDomain)
        .orderBy(desc(max(newsletterSend.createdAt)))
        .limit(MAX_NEWSLETTER_DOMAINS);
  const targets = input.senderDomain
    ? [
        {
          domain: normalizeDomain(input.senderDomain),
          source: "requested" as const,
          sends: null,
          lastSendAt: null,
        },
      ]
    : observed.flatMap((row) =>
        row.domain
          ? [
              {
                domain: normalizeDomain(row.domain),
                source: "sends" as const,
                sends: row.sends,
                lastSendAt: row.lastSendAt,
              },
            ]
          : [],
      );
  const domains: EligibilityDomain[] = [];
  for (const target of targets) {
    const context: HealthContext = {
      // eslint-disable-next-line no-await-in-loop
      health: await loadHealth(
        db(),
        [...new Set(ordered.map((entry) => entry.accountId))],
        target.domain,
      ),
      now,
      settings: effective.breaker,
      sendId: null,
    };
    const routes: EligibleRoute[] = [];
    for (const entry of ordered) {
      // eslint-disable-next-line no-await-in-loop
      const checked = await staticCheck(
        input.publisherId,
        entry,
        context,
        `route@${target.domain}`,
      );
      routes.push({
        accountId: entry.accountId,
        accountName: checked.resolved?.account.name ?? null,
        provider: checked.resolved?.account.provider ?? null,
        laneKey: entry.laneKey,
        tier: entry.tier,
        weight: entry.weight,
        eligible: checked.ok,
        reason: checked.ok ? null : checked.reason,
        until: !checked.ok && checked.until ? checked.until : null,
      });
    }
    domains.push({
      ...target,
      eligibleCount: routes.filter((route) => route.eligible).length,
      routes,
    });
  }
  return {
    newsletterId: input.newsletterId,
    generatedAt: now,
    routed: ordered.length,
    domains,
  };
}
