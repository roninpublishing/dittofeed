import { RoutingLane } from "isomorphic-lib/src/publications";

import { record, RecordValue, rows } from "../publications/settingsShared";

export const MAX_ROUTING_ENTRIES = 50;

export const ROUTING_RANGES = {
  tier: { min: 0, max: 100 },
  weight: { min: 1, max: 1000 },
  attempts: { min: 1, max: 10 },
  share: { min: 1, max: 100 },
  priority: { min: 0, max: 100 },
} as const;

export type Stickiness = "contact" | "none";

export interface PolicyEntry {
  accountId: string;
  lane: RoutingLane;
  tier: number | null;
  weight: number | null;
  state: "include" | "exclude";
}

export const BREAKER_KEYS = [
  "faultThreshold",
  "faultWindowSeconds",
  "cooldownSeconds",
  "maxCooldownSeconds",
  "readinessTtlSeconds",
  "shortDeferSeconds",
  "refusalDeferSeconds",
] as const;

export type BreakerOverride = Partial<
  Record<(typeof BREAKER_KEYS)[number], number>
>;

export interface Policy {
  revision: number;
  stickiness: Stickiness | null;
  maxTruckAttempts: number | null;
  replaceInherited: boolean;
  breaker: BreakerOverride | null;
  entries: PolicyEntry[];
}

export interface RoutingDefaults {
  tier: number;
  weight: number;
  stickiness: Stickiness;
  maxTruckAttempts: number;
}

export interface FairnessValues {
  enabled: boolean;
  share: number;
  priority: number;
}

export interface FairnessOverride {
  enabled: boolean | null;
  share: number | null;
  priority: number | null;
}

export interface RoutingView {
  publisher: Policy | null;
  newsletter: Policy | null;
  defaults: RoutingDefaults;
  fairness: {
    publisher: FairnessValues;
    newsletter: FairnessOverride | null;
  };
}

const fallbackDefaults: RoutingDefaults = {
  tier: 0,
  weight: 1,
  stickiness: "contact",
  maxTruckAttempts: 3,
};

const fallbackFairness: FairnessValues = {
  enabled: false,
  share: 100,
  priority: 50,
};

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function stickinessOrNull(value: unknown): Stickiness | null {
  return value === "contact" || value === "none" ? value : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function parseLane(value: unknown): RoutingLane | null {
  const candidate = record(value);
  if (candidate.mode === "automatic") return { mode: "automatic" };
  if (candidate.mode === "pool" && typeof candidate.poolId === "string")
    return { mode: "pool", poolId: candidate.poolId };
  if (candidate.mode === "ip" && typeof candidate.ipId === "string")
    return { mode: "ip", ipId: candidate.ipId };
  return null;
}

export function laneValue(lane: RoutingLane): string {
  if (lane.mode === "pool") return `pool:${lane.poolId}`;
  if (lane.mode === "ip") return `ip:${lane.ipId}`;
  return "automatic";
}

export function parseLaneValue(value: string): RoutingLane | null {
  if (value === "automatic") return { mode: "automatic" };
  if (value.startsWith("pool:") && value.length > 5)
    return { mode: "pool", poolId: value.slice(5) };
  if (value.startsWith("ip:") && value.length > 3)
    return { mode: "ip", ipId: value.slice(3) };
  return null;
}

function draftKey(accountId: string, lane: string): string {
  return `${accountId}|${lane}`;
}

export function entryKey(accountId: string, lane: RoutingLane): string {
  return draftKey(accountId, laneValue(lane));
}

function parseBreaker(value: unknown): BreakerOverride | null {
  if (value === null || typeof value !== "object") return null;
  const source = record(value);
  const breaker: BreakerOverride = {};
  for (const key of BREAKER_KEYS) {
    const parsed = numberOrNull(source[key]);
    if (parsed !== null) breaker[key] = parsed;
  }
  return Object.keys(breaker).length ? breaker : null;
}

function parsePolicy(value: unknown): Policy | null {
  if (value === null || typeof value !== "object") return null;
  const policy = record(value);
  return {
    revision: numberOrNull(policy.revision) ?? 0,
    stickiness: stickinessOrNull(policy.stickiness),
    maxTruckAttempts: numberOrNull(policy.maxTruckAttempts),
    replaceInherited: policy.replaceInherited === true,
    breaker: parseBreaker(policy.breaker),
    entries: rows(policy.entries).flatMap((item) => {
      const lane = parseLane(item.lane);
      if (!lane || typeof item.accountId !== "string") return [];
      return [
        {
          accountId: item.accountId,
          lane,
          tier: numberOrNull(item.tier),
          weight: numberOrNull(item.weight),
          state: item.state === "exclude" ? "exclude" : "include",
        } satisfies PolicyEntry,
      ];
    }),
  };
}

export function parseRoutingView(data: unknown): RoutingView {
  const view = record(data);
  const defaults = record(view.defaults);
  const fairness = record(view.fairness);
  const publisherFairness = record(fairness.publisher);
  const newsletterFairness =
    fairness.newsletter === null || typeof fairness.newsletter !== "object"
      ? null
      : record(fairness.newsletter);
  return {
    publisher: parsePolicy(view.publisher),
    newsletter: parsePolicy(view.newsletter),
    defaults: {
      tier: numberOrNull(defaults.tier) ?? fallbackDefaults.tier,
      weight: numberOrNull(defaults.weight) ?? fallbackDefaults.weight,
      stickiness:
        stickinessOrNull(defaults.stickiness) ?? fallbackDefaults.stickiness,
      maxTruckAttempts:
        numberOrNull(defaults.maxTruckAttempts) ??
        fallbackDefaults.maxTruckAttempts,
    },
    fairness: {
      publisher: {
        enabled:
          booleanOrNull(publisherFairness.enabled) ?? fallbackFairness.enabled,
        share: numberOrNull(publisherFairness.share) ?? fallbackFairness.share,
        priority:
          numberOrNull(publisherFairness.priority) ?? fallbackFairness.priority,
      },
      newsletter: newsletterFairness && {
        enabled: booleanOrNull(newsletterFairness.enabled),
        share: numberOrNull(newsletterFairness.share),
        priority: numberOrNull(newsletterFairness.priority),
      },
    },
  };
}

// inventory
export interface RoutingInventory {
  accounts: {
    id: string;
    name: string;
    provider: string;
    automatic: boolean;
    pool: boolean;
    ip: boolean;
  }[];
  pools: { id: string; accountId: string; name: string }[];
  ips: { id: string; accountId: string; address: string; eligible: boolean }[];
}

export function buildRoutingInventory(
  infrastructure: RecordValue,
): RoutingInventory {
  const members = new Map<string, string[]>();
  for (const membership of rows(infrastructure.memberships)) {
    const poolId = str(membership.poolId);
    const ids = members.get(poolId) ?? [];
    ids.push(str(membership.ipId));
    members.set(poolId, ids);
  }
  const singletons = new Set<string>();
  for (const ids of members.values()) {
    if (ids.length === 1 && ids[0]) singletons.add(ids[0]);
  }
  return {
    accounts: rows(infrastructure.accounts).map((account) => {
      const capabilities = record(account.capabilities);
      return {
        id: str(account.id),
        name: str(account.name),
        provider: str(account.provider),
        automatic: capabilities.automatic === true,
        pool: capabilities.pool === true,
        ip: capabilities.ip === true,
      };
    }),
    pools: rows(infrastructure.pools).map((pool) => ({
      id: str(pool.id),
      accountId: str(pool.accountId),
      name: str(pool.name),
    })),
    ips: rows(infrastructure.ips).map((ip) => ({
      id: str(ip.id),
      accountId: str(ip.accountId),
      address: str(ip.address),
      eligible: singletons.has(str(ip.id)),
    })),
  };
}

export function accountLabel(
  inventory: RoutingInventory,
  accountId: string,
): string {
  return (
    inventory.accounts.find((account) => account.id === accountId)?.name ??
    "Unavailable account"
  );
}

export function laneLabel(
  lane: RoutingLane,
  inventory: RoutingInventory,
): string {
  if (lane.mode === "pool") {
    const pool = inventory.pools.find((item) => item.id === lane.poolId);
    return `Pool - ${pool ? pool.name : "unavailable"}`;
  }
  if (lane.mode === "ip") {
    const ip = inventory.ips.find((item) => item.id === lane.ipId);
    return `IP - ${ip ? ip.address : "unavailable"}`;
  }
  return "Automatic";
}

export function laneOptions(
  inventory: RoutingInventory,
  accountId: string,
): { value: string; label: string }[] {
  const account = inventory.accounts.find((item) => item.id === accountId);
  if (!account) return [];
  const options: { value: string; label: string }[] = [];
  if (account.automatic)
    options.push({ value: "automatic", label: "Automatic" });
  if (account.pool) {
    for (const pool of inventory.pools) {
      if (pool.accountId === accountId)
        options.push({
          value: `pool:${pool.id}`,
          label: `Pool - ${pool.name}`,
        });
    }
  }
  if (account.ip) {
    for (const ip of inventory.ips) {
      if (ip.accountId === accountId && ip.eligible)
        options.push({ value: `ip:${ip.id}`, label: `IP - ${ip.address}` });
    }
  }
  return options;
}

// field parsing
export type Parsed = { valid: true; value: number | null } | { valid: false };

function parseRange(
  input: string,
  range: { min: number; max: number },
): Parsed {
  const trimmed = input.trim();
  if (trimmed === "") return { valid: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { valid: false };
  const value = Number(trimmed);
  return value >= range.min && value <= range.max
    ? { valid: true, value }
    : { valid: false };
}

export const parseTier = (input: string): Parsed =>
  parseRange(input, ROUTING_RANGES.tier);
export const parseWeight = (input: string): Parsed =>
  parseRange(input, ROUTING_RANGES.weight);
export const parseMaxAttempts = (input: string): Parsed =>
  parseRange(input, ROUTING_RANGES.attempts);
export const parseShare = (input: string): Parsed =>
  parseRange(input, ROUTING_RANGES.share);
export const parsePriority = (input: string): Parsed =>
  parseRange(input, ROUTING_RANGES.priority);

export function rangeText(range: { min: number; max: number }): string {
  return `${range.min}-${range.max}`;
}

// routing draft
export interface DraftEntry {
  id: string;
  accountId: string;
  lane: string;
  tier: string;
  weight: string;
}

export interface DraftOverride {
  mode: "inherit" | "exclude";
  tier: string;
  weight: string;
}

export interface RoutingDraft {
  entries: DraftEntry[];
  overrides: Record<string, DraftOverride>;
  replaceInherited: boolean;
  stickiness: "inherit" | Stickiness;
  maxAttempts: string;
  breaker: BreakerOverride | null;
}

const noOverride: DraftOverride = { mode: "inherit", tier: "", weight: "" };

function numberText(value: number | null): string {
  return value === null ? "" : String(value);
}

export function inheritedEntries(publisher: Policy | null): PolicyEntry[] {
  return (publisher?.entries ?? []).filter(
    (entry) => entry.state === "include",
  );
}

export function draftFromPolicy(
  policy: Policy | null,
  inherited: PolicyEntry[],
  scoped: boolean,
): RoutingDraft {
  const replaceInherited = scoped && (policy?.replaceInherited ?? false);
  const inheritedKeys = new Set(
    scoped && !replaceInherited
      ? inherited.map((entry) => entryKey(entry.accountId, entry.lane))
      : [],
  );
  const overrides: Record<string, DraftOverride> = {};
  const entries: DraftEntry[] = [];
  for (const entry of policy?.entries ?? []) {
    const key = entryKey(entry.accountId, entry.lane);
    if (inheritedKeys.has(key)) {
      overrides[key] = {
        mode: entry.state === "exclude" ? "exclude" : "inherit",
        tier: numberText(entry.tier),
        weight: numberText(entry.weight),
      };
    } else if (entry.state === "include") {
      entries.push({
        id: `stored-${entries.length}`,
        accountId: entry.accountId,
        lane: laneValue(entry.lane),
        tier: numberText(entry.tier),
        weight: numberText(entry.weight),
      });
    }
  }
  return {
    entries,
    overrides,
    replaceInherited,
    stickiness: policy?.stickiness ?? "inherit",
    maxAttempts: numberText(policy?.maxTruckAttempts ?? null),
    breaker: policy?.breaker ?? null,
  };
}

export interface InheritedRow {
  key: string;
  accountId: string;
  lane: RoutingLane;
  baseTier: number;
  baseWeight: number;
  override: DraftOverride;
}

export function inheritedRows(
  inherited: PolicyEntry[],
  draft: RoutingDraft,
  defaults: RoutingDefaults,
): InheritedRow[] {
  if (draft.replaceInherited) return [];
  return inherited.map((entry) => {
    const key = entryKey(entry.accountId, entry.lane);
    return {
      key,
      accountId: entry.accountId,
      lane: entry.lane,
      baseTier: entry.tier ?? defaults.tier,
      baseWeight: entry.weight ?? defaults.weight,
      override: draft.overrides[key] ?? noOverride,
    };
  });
}

export function addDraftEntry(draft: RoutingDraft, id: string): RoutingDraft {
  return {
    ...draft,
    entries: [
      ...draft.entries,
      { id, accountId: "", lane: "", tier: "", weight: "" },
    ],
  };
}

export function removeDraftEntry(
  draft: RoutingDraft,
  id: string,
): RoutingDraft {
  return { ...draft, entries: draft.entries.filter((item) => item.id !== id) };
}

export function updateDraftEntry(
  draft: RoutingDraft,
  id: string,
  patch: Partial<Omit<DraftEntry, "id">>,
): RoutingDraft {
  return {
    ...draft,
    entries: draft.entries.map((item) =>
      item.id === id ? { ...item, ...patch } : item,
    ),
  };
}

export function selectDraftAccount(
  draft: RoutingDraft,
  id: string,
  accountId: string,
  inventory: RoutingInventory,
): RoutingDraft {
  return updateDraftEntry(draft, id, {
    accountId,
    lane: laneOptions(inventory, accountId)[0]?.value ?? "",
  });
}

export function updateDraftOverride(
  draft: RoutingDraft,
  key: string,
  patch: Partial<DraftOverride>,
): RoutingDraft {
  return {
    ...draft,
    overrides: {
      ...draft.overrides,
      [key]: { ...(draft.overrides[key] ?? noOverride), ...patch },
    },
  };
}

export interface RoutingBodyEntry {
  accountId: string;
  lane: RoutingLane;
  tier?: number;
  weight?: number;
  state?: "exclude";
}

export interface RoutingPutBody {
  workspaceId: string;
  newsletterId?: string;
  replaceInherited?: boolean;
  stickiness?: Stickiness;
  maxTruckAttempts?: number;
  breaker?: BreakerOverride;
  entries: RoutingBodyEntry[];
}

export type BuildResult<T> =
  | { ok: true; body: T }
  | { ok: false; error: string };

const tierError = `Tier ${rangeText(ROUTING_RANGES.tier)}`;
const weightError = `Weight ${rangeText(ROUTING_RANGES.weight)}`;

function withNumbers(
  base: RoutingBodyEntry,
  tier: Parsed,
  weight: Parsed,
): RoutingBodyEntry {
  return {
    ...base,
    ...(tier.valid && tier.value !== null ? { tier: tier.value } : {}),
    ...(weight.valid && weight.value !== null ? { weight: weight.value } : {}),
  };
}

export function buildRoutingBody({
  workspaceId,
  newsletterId,
  draft,
  inherited,
}: {
  workspaceId: string;
  newsletterId?: string;
  draft: RoutingDraft;
  inherited: PolicyEntry[];
}): BuildResult<RoutingPutBody> {
  const scoped = newsletterId !== undefined;
  const replaceInherited = scoped && draft.replaceInherited;
  const attempts = parseMaxAttempts(draft.maxAttempts);
  if (!attempts.valid)
    return {
      ok: false,
      error: `Max attempts ${rangeText(ROUTING_RANGES.attempts)}`,
    };
  const entries: RoutingBodyEntry[] = [];
  const seen = new Set<string>();
  if (scoped && !replaceInherited) {
    for (const entry of inherited) {
      const key = entryKey(entry.accountId, entry.lane);
      seen.add(key);
      const override = draft.overrides[key] ?? noOverride;
      const base = { accountId: entry.accountId, lane: entry.lane };
      if (override.mode === "exclude") {
        entries.push({ ...base, state: "exclude" });
        continue;
      }
      const tier = parseTier(override.tier);
      const weight = parseWeight(override.weight);
      if (!tier.valid) return { ok: false, error: tierError };
      if (!weight.valid) return { ok: false, error: weightError };
      if (tier.value !== null || weight.value !== null)
        entries.push(withNumbers(base, tier, weight));
    }
  }
  for (const item of draft.entries) {
    const lane = parseLaneValue(item.lane);
    if (!item.accountId || !lane)
      return { ok: false, error: "Select an account and lane" };
    const key = draftKey(item.accountId, item.lane);
    if (seen.has(key))
      return { ok: false, error: "Duplicate account and lane" };
    seen.add(key);
    const tier = parseTier(item.tier);
    const weight = parseWeight(item.weight);
    if (!tier.valid) return { ok: false, error: tierError };
    if (!weight.valid) return { ok: false, error: weightError };
    entries.push(
      withNumbers({ accountId: item.accountId, lane }, tier, weight),
    );
  }
  if (entries.length > MAX_ROUTING_ENTRIES)
    return { ok: false, error: `At most ${MAX_ROUTING_ENTRIES} entries` };
  return {
    ok: true,
    body: {
      workspaceId,
      ...(scoped ? { newsletterId, replaceInherited } : {}),
      ...(draft.stickiness === "inherit"
        ? {}
        : { stickiness: draft.stickiness }),
      ...(attempts.value === null ? {} : { maxTruckAttempts: attempts.value }),
      ...(draft.breaker === null ? {} : { breaker: draft.breaker }),
      entries,
    },
  };
}

// fairness draft
export interface FairnessDraft {
  enabled: "inherit" | "on" | "off";
  share: string;
  priority: string;
}

export function draftFromFairness(
  fairness: RoutingView["fairness"],
  scoped: boolean,
): FairnessDraft {
  if (!scoped) {
    const { enabled, share, priority } = fairness.publisher;
    return {
      enabled: enabled ? "on" : "off",
      share: String(share),
      priority: String(priority),
    };
  }
  const override = fairness.newsletter;
  let enabled: FairnessDraft["enabled"] = "inherit";
  if (override?.enabled === true) enabled = "on";
  else if (override?.enabled === false) enabled = "off";
  return {
    enabled,
    share: numberText(override?.share ?? null),
    priority: numberText(override?.priority ?? null),
  };
}

export interface FairnessPutBody {
  workspaceId: string;
  newsletterId?: string;
  enabled?: boolean;
  share?: number;
  priority?: number;
}

export function buildFairnessBody({
  workspaceId,
  newsletterId,
  draft,
}: {
  workspaceId: string;
  newsletterId?: string;
  draft: FairnessDraft;
}): BuildResult<FairnessPutBody> {
  const scoped = newsletterId !== undefined;
  const share = parseShare(draft.share);
  const priority = parsePriority(draft.priority);
  if (!share.valid)
    return { ok: false, error: `Share ${rangeText(ROUTING_RANGES.share)}` };
  if (!priority.valid)
    return {
      ok: false,
      error: `Priority ${rangeText(ROUTING_RANGES.priority)}`,
    };
  if (!scoped && (share.value === null || priority.value === null))
    return { ok: false, error: "Share and priority are required" };
  return {
    ok: true,
    body: {
      workspaceId,
      ...(scoped ? { newsletterId } : {}),
      ...(draft.enabled === "inherit"
        ? {}
        : { enabled: draft.enabled === "on" }),
      ...(share.value === null ? {} : { share: share.value }),
      ...(priority.value === null ? {} : { priority: priority.value }),
    },
  };
}

// preview
const previewReasons: Record<string, string> = {
  attempt_limit: "Attempt limit reached",
  lane_unavailable: "Lane unavailable",
  truck_paused: "Paused",
  truck_draining: "Draining",
  truck_retired: "Retired",
  gate_closed: "Gate closed",
  readiness_stale: "Readiness stale",
  readiness_failed: "Not ready",
  sender_not_authorized: "Sender not authorized",
  deferred: "Deferred",
  suspended: "Suspended",
  circuit_open: "Circuit open",
  verification_failed: "Verification failed",
  capacity: "At capacity",
  sandbox: "Sandbox",
  message_unsupported: "Message unsupported",
  domain_restricted: "Shared domain",
  trial_account: "Trial account",
};

export function previewStatusLabel(
  available: boolean,
  reason: unknown,
): string {
  if (available) return "Available";
  return typeof reason === "string"
    ? previewReasons[reason] ?? reason
    : "Unavailable";
}

export interface PreviewRequestBody {
  workspaceId: string;
  newsletterId: string;
  mailbox?: string;
  senderDomain?: string;
}

export function buildPreviewBody({
  workspaceId,
  newsletterId,
  mailbox,
  senderDomain,
}: {
  workspaceId: string;
  newsletterId: string;
  mailbox: string;
  senderDomain: string;
}): BuildResult<PreviewRequestBody> {
  const address = mailbox.trim();
  const domain = senderDomain.trim();
  if (address !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))
    return { ok: false, error: "Enter a valid mailbox" };
  if (domain !== "" && (domain.length > 253 || !/^[^\s@/]+$/.test(domain)))
    return { ok: false, error: "Enter a valid sender domain" };
  return {
    ok: true,
    body: {
      workspaceId,
      newsletterId,
      ...(address !== "" ? { mailbox: address } : {}),
      ...(domain !== "" ? { senderDomain: domain } : {}),
    },
  };
}

export interface PreviewCapacityReason {
  kind: "ip" | "account" | "domain";
  key: string;
  label: string | null;
  window: "hourly" | "daily" | null;
  reason: "paused" | "full";
}

export interface PreviewCandidate {
  rank: number;
  accountName: string;
  lane: RoutingLane;
  tier: number | null;
  weight: number | null;
  status: string;
  until: string | null;
  capacity: PreviewCapacityReason[];
}

function parseCapacityReasons(value: unknown): PreviewCapacityReason[] {
  return rows(value).flatMap((item) => {
    const { kind, reason } = item;
    if (kind !== "ip" && kind !== "account" && kind !== "domain") return [];
    if (reason !== "paused" && reason !== "full") return [];
    const window =
      item.window === "hourly" || item.window === "daily" ? item.window : null;
    return [
      {
        kind,
        key: str(item.key),
        label:
          typeof item.label === "string" && item.label !== ""
            ? item.label
            : null,
        window,
        reason,
      },
    ];
  });
}

export function capacityReasonText(reasons: PreviewCapacityReason[]): string {
  return reasons
    .map((item) => {
      const name = item.kind === "account" ? "" : item.label ?? item.key;
      return [item.kind, name, item.window ?? "", item.reason]
        .filter((part) => part !== "")
        .join(" ");
    })
    .join(", ");
}

export function parsePreview(data: unknown): {
  contactRanked: boolean;
  candidates: PreviewCandidate[];
} {
  const preview = record(data);
  return {
    contactRanked: preview.contactRanked === true,
    candidates: rows(preview.candidates).flatMap((item, index) => {
      const lane = parseLane(item.lane);
      if (!lane) return [];
      return [
        {
          rank: numberOrNull(item.rank) ?? index + 1,
          accountName:
            typeof item.accountName === "string"
              ? item.accountName
              : "Unavailable account",
          lane,
          tier: numberOrNull(item.tier),
          weight: numberOrNull(item.weight),
          status: previewStatusLabel(item.available === true, item.reason),
          until:
            typeof item.until === "string" && item.until !== ""
              ? item.until
              : null,
          capacity: parseCapacityReasons(item.capacity),
        },
      ];
    }),
  };
}
