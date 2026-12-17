import type {
  BreakerOverrides,
  sendingTruckHealth,
} from "../db/publisherSchema";

export type HealthRow = typeof sendingTruckHealth.$inferSelect;
export type BreakerSettings = Required<BreakerOverrides>;

export const BREAKER_DEFAULTS: BreakerSettings = {
  faultThreshold: 3,
  faultWindowSeconds: 600,
  cooldownSeconds: 300,
  maxCooldownSeconds: 3600,
  readinessTtlSeconds: 300,
  shortDeferSeconds: 60,
  refusalDeferSeconds: 120,
};

export const BREAKER_LIMITS: Record<
  keyof BreakerSettings,
  { min: number; max: number }
> = {
  faultThreshold: { min: 1, max: 20 },
  faultWindowSeconds: { min: 10, max: 86_400 },
  cooldownSeconds: { min: 10, max: 86_400 },
  maxCooldownSeconds: { min: 10, max: 86_400 },
  readinessTtlSeconds: { min: 30, max: 86_400 },
  shortDeferSeconds: { min: 1, max: 3600 },
  refusalDeferSeconds: { min: 1, max: 86_400 },
};

export const PROBE_HOLD_MS = 600_000;
export const MAX_RECORDED_FAULTS = 20;

const KEYS: (keyof BreakerSettings)[] = [
  "faultThreshold",
  "faultWindowSeconds",
  "cooldownSeconds",
  "maxCooldownSeconds",
  "readinessTtlSeconds",
  "shortDeferSeconds",
  "refusalDeferSeconds",
];

// breaker override validation
export function breakerError(
  value: BreakerOverrides | null | undefined,
): string | null {
  if (!value) return null;
  for (const key of KEYS) {
    const entry = value[key];
    if (entry === undefined) continue;
    const { min, max } = BREAKER_LIMITS[key];
    if (!Number.isInteger(entry) || entry < min || entry > max)
      return "invalid_breaker_setting";
  }
  if (
    value.cooldownSeconds !== undefined &&
    value.maxCooldownSeconds !== undefined &&
    value.cooldownSeconds > value.maxCooldownSeconds
  )
    return "invalid_breaker_setting";
  return null;
}

export function cleanBreaker(
  value: BreakerOverrides | null | undefined,
): BreakerOverrides | null {
  if (!value) return null;
  const clean: BreakerOverrides = {};
  for (const key of KEYS) {
    const entry = value[key];
    if (typeof entry === "number") clean[key] = entry;
  }
  return Object.keys(clean).length ? clean : null;
}

// breaker resolution
export function resolveBreaker(
  levels: readonly (BreakerOverrides | null | undefined)[],
): BreakerSettings {
  const merged: BreakerSettings = { ...BREAKER_DEFAULTS };
  for (const level of levels) {
    if (!level) continue;
    for (const key of KEYS) {
      const entry = level[key];
      if (typeof entry === "number") merged[key] = entry;
    }
  }
  merged.maxCooldownSeconds = Math.max(
    merged.maxCooldownSeconds,
    merged.cooldownSeconds,
  );
  return merged;
}

export type ScopeVerdict =
  | { ok: true; probe: boolean }
  | {
      ok: false;
      reason: "deferred" | "circuit_open" | "suspended";
      until: Date | null;
    };

function probeFree(row: HealthRow, sendId: string | null, now: Date): boolean {
  return (
    !row.probeSendId ||
    row.probeSendId === sendId ||
    !row.probeStartedAt ||
    row.probeStartedAt.getTime() + PROBE_HOLD_MS <= now.getTime()
  );
}

// scope availability
export function evaluateScope(
  row: HealthRow | null | undefined,
  sendId: string | null,
  now: Date,
): ScopeVerdict {
  if (!row) return { ok: true, probe: false };
  if (row.state === "suspended")
    return { ok: false, reason: "suspended", until: row.deferUntil };
  if (row.deferUntil && row.deferUntil > now)
    return { ok: false, reason: "deferred", until: row.deferUntil };
  if (row.state === "open" || row.state === "half_open") {
    if (row.state === "open" && row.openUntil && row.openUntil > now)
      return { ok: false, reason: "circuit_open", until: row.openUntil };
    if (probeFree(row, sendId, now)) return { ok: true, probe: true };
    return {
      ok: false,
      reason: "circuit_open",
      until: row.probeStartedAt
        ? new Date(row.probeStartedAt.getTime() + PROBE_HOLD_MS)
        : null,
    };
  }
  return { ok: true, probe: false };
}

// readiness freshness
export function evaluateReadiness(
  row: HealthRow | null | undefined,
  now: Date,
  ttlSeconds: number,
):
  | { ok: true }
  | { ok: false; reason: "readiness_stale" | "readiness_failed" } {
  if (!row?.lastInspectedAt || !row.readiness)
    return { ok: false, reason: "readiness_stale" };
  if (now.getTime() - row.lastInspectedAt.getTime() > ttlSeconds * 1000)
    return { ok: false, reason: "readiness_stale" };
  if (!row.readiness.ready) return { ok: false, reason: "readiness_failed" };
  return { ok: true };
}

export interface Fault {
  faultClass: string;
  code: string | null;
  deferMs: number;
}

export type HealthPatch = Partial<
  Pick<
    HealthRow,
    | "state"
    | "since"
    | "deferUntil"
    | "openUntil"
    | "cooldownSeconds"
    | "consecutiveFaults"
    | "faultTimes"
    | "probeSendId"
    | "probeStartedAt"
    | "lastFaultClass"
    | "lastFaultCode"
    | "lastFaultAt"
  >
>;

export type HealthValues = Pick<
  HealthRow,
  | "state"
  | "deferUntil"
  | "openUntil"
  | "cooldownSeconds"
  | "consecutiveFaults"
  | "faultTimes"
  | "probeSendId"
  | "probeStartedAt"
>;

export function emptyHealth(): HealthValues {
  return {
    state: "ok",
    deferUntil: null,
    openUntil: null,
    cooldownSeconds: 0,
    consecutiveFaults: 0,
    faultTimes: [],
    probeSendId: null,
    probeStartedAt: null,
  };
}

function isProbe(row: HealthValues, sendId: string | null): boolean {
  return (
    !!sendId &&
    (row.state === "open" || row.state === "half_open") &&
    row.probeSendId === sendId
  );
}

function reopen(
  now: Date,
  cooldownSeconds: number,
): Pick<
  HealthPatch,
  | "state"
  | "since"
  | "openUntil"
  | "cooldownSeconds"
  | "probeSendId"
  | "probeStartedAt"
> {
  return {
    state: "open",
    since: now,
    openUntil: new Date(now.getTime() + cooldownSeconds * 1000),
    cooldownSeconds,
    probeSendId: null,
    probeStartedAt: null,
  };
}

// fault transition
export function applyFault(
  row: HealthValues,
  input: { fault: Fault; sendId: string | null; now: Date },
  settings: BreakerSettings,
): HealthPatch {
  const { fault, sendId, now } = input;
  const cutoff = now.getTime() - settings.faultWindowSeconds * 1000;
  const faultTimes = [
    ...row.faultTimes.filter((time) => time > cutoff),
    now.getTime(),
  ].slice(-MAX_RECORDED_FAULTS);
  const until = new Date(now.getTime() + fault.deferMs);
  const patch: HealthPatch = {
    faultTimes,
    consecutiveFaults: row.consecutiveFaults + 1,
    lastFaultClass: fault.faultClass,
    lastFaultCode: fault.code,
    lastFaultAt: now,
    deferUntil:
      row.deferUntil && row.deferUntil > until ? row.deferUntil : until,
  };
  if (isProbe(row, sendId)) {
    return {
      ...patch,
      ...reopen(
        now,
        Math.min(
          Math.max(row.cooldownSeconds * 2, settings.cooldownSeconds),
          settings.maxCooldownSeconds,
        ),
      ),
    };
  }
  if (
    (row.state === "ok" || row.state === "degraded") &&
    faultTimes.length >= settings.faultThreshold
  )
    return { ...patch, ...reopen(now, settings.cooldownSeconds) };
  return patch;
}

// success transition
export function applySuccess(
  row: HealthValues,
  input: { sendId: string | null; now: Date },
): HealthPatch | null {
  if (isProbe(row, input.sendId))
    return {
      state: "ok",
      since: input.now,
      deferUntil: null,
      openUntil: null,
      cooldownSeconds: 0,
      consecutiveFaults: 0,
      faultTimes: [],
      probeSendId: null,
      probeStartedAt: null,
    };
  if (row.consecutiveFaults > 0) return { consecutiveFaults: 0 };
  return null;
}

// probe without verdict
export function applyProbeRelease(
  row: HealthValues,
  sendId: string | null,
): HealthPatch | null {
  if (!sendId || row.probeSendId !== sendId) return null;
  return { probeSendId: null, probeStartedAt: null };
}

// probe with unknown outcome
export function applyProbeUnknown(
  row: HealthValues,
  input: { sendId: string | null; now: Date },
  settings: BreakerSettings,
): HealthPatch | null {
  if (!isProbe(row, input.sendId)) return null;
  return reopen(
    input.now,
    Math.min(
      Math.max(row.cooldownSeconds, settings.cooldownSeconds),
      settings.maxCooldownSeconds,
    ),
  );
}

export function recentFaults(
  row: Pick<HealthRow, "faultTimes">,
  now: Date,
  windowSeconds: number,
): number {
  const cutoff = now.getTime() - windowSeconds * 1000;
  return row.faultTimes.filter((time) => time > cutoff).length;
}

function isBreakerKey(key: string): key is keyof BreakerSettings {
  return Object.hasOwn(BREAKER_DEFAULTS, key);
}

// stored decision settings
export function breakerFromJson(value: unknown): BreakerSettings {
  const overrides: BreakerOverrides = {};
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (isBreakerKey(key) && typeof entry === "number")
        overrides[key] = entry;
    }
  }
  return resolveBreaker([overrides]);
}
