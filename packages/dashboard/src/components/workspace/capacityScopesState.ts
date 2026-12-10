import {
  compareInventoryValues,
  InventorySortDirection,
} from "../../lib/tableSorting";
import { record, rows } from "../publications/settingsShared";
import type { BuildResult } from "./routingEditorState";

// types
export type ScopeKind = "account" | "domain";
export type ScopeStatus = "active" | "paused";
export type CapacityWindowName = "hourly" | "daily";

export interface WarmupStep {
  afterDays: number;
  hourlyLimit: number;
  dailyLimit: number;
}

export interface CapacityWindow {
  window: CapacityWindowName;
  windowStart: string | null;
  limit: number;
  reserved: number;
  remaining: number;
}

export interface ScopePolicy {
  accountId: string;
  accountName: string;
  scopeKind: ScopeKind;
  scopeKey: string;
  status: ScopeStatus;
  hourlyLimit: number;
  dailyLimit: number;
  warmupStartedAt: string | null;
  warmupSchedule: WarmupStep[];
  effective: { hourly: number; daily: number };
  windows: CapacityWindow[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CapacityScopesView {
  generatedAt: string | null;
  scopes: ScopePolicy[];
}

export const MAX_LIMIT = 2_147_483_647;
export const MAX_WARMUP_STEPS = 366;
export const DENIED_LABEL = "Admin or Workspace Manager only";

// parse
function num(input: unknown): number | null {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function str(input: unknown): string | null {
  return typeof input === "string" && input !== "" ? input : null;
}

function parseStep(input: unknown): WarmupStep | null {
  if (input === null || typeof input !== "object") return null;
  const step = record(input);
  const afterDays = num(step.afterDays);
  const hourlyLimit = num(step.hourlyLimit);
  const dailyLimit = num(step.dailyLimit);
  if (afterDays === null || hourlyLimit === null || dailyLimit === null)
    return null;
  return { afterDays, hourlyLimit, dailyLimit };
}

function parseWindow(input: unknown): CapacityWindow | null {
  if (input === null || typeof input !== "object") return null;
  const item = record(input);
  const limit = num(item.limit);
  const remaining = num(item.remaining);
  if (
    (item.window !== "hourly" && item.window !== "daily") ||
    limit === null ||
    remaining === null
  )
    return null;
  return {
    window: item.window,
    windowStart: str(item.windowStart),
    limit,
    reserved: num(item.reserved) ?? 0,
    remaining,
  };
}

export function parseScopePolicy(input: unknown): ScopePolicy | null {
  if (input === null || typeof input !== "object") return null;
  const item = record(input);
  const accountId = str(item.accountId);
  const hourlyLimit = num(item.hourlyLimit);
  const dailyLimit = num(item.dailyLimit);
  if (
    accountId === null ||
    hourlyLimit === null ||
    dailyLimit === null ||
    (item.scopeKind !== "account" && item.scopeKind !== "domain") ||
    (item.status !== "active" && item.status !== "paused")
  )
    return null;
  const scopeKey = item.scopeKind === "account" ? "" : str(item.scopeKey) ?? "";
  if (item.scopeKind === "domain" && scopeKey === "") return null;
  const effective = record(item.effective);
  return {
    accountId,
    accountName: typeof item.accountName === "string" ? item.accountName : "",
    scopeKind: item.scopeKind,
    scopeKey: scopeKey.toLowerCase(),
    status: item.status,
    hourlyLimit,
    dailyLimit,
    warmupStartedAt: str(item.warmupStartedAt),
    warmupSchedule: rows(item.warmupSchedule).flatMap((step) => {
      const parsed = parseStep(step);
      return parsed ? [parsed] : [];
    }),
    effective: {
      hourly: num(effective.hourly) ?? hourlyLimit,
      daily: num(effective.daily) ?? dailyLimit,
    },
    windows: rows(item.windows).flatMap((window) => {
      const parsed = parseWindow(window);
      return parsed ? [parsed] : [];
    }),
    createdAt: str(item.createdAt),
    updatedAt: str(item.updatedAt),
  };
}

export function parseCapacityScopes(data: unknown): CapacityScopesView {
  const view = record(data);
  return {
    generatedAt: str(view.generatedAt),
    scopes: rows(view.scopes).flatMap((item) => {
      const parsed = parseScopePolicy(item);
      return parsed ? [parsed] : [];
    }),
  };
}

// lookup
export function normalizeScopeKey(input: string): string {
  return input.trim().toLowerCase().replace(/\.$/, "");
}

export function findScope(
  scopes: ScopePolicy[],
  accountId: string,
  kind: ScopeKind,
  key: string,
): ScopePolicy | undefined {
  const scopeKey = kind === "account" ? "" : normalizeScopeKey(key);
  return scopes.find(
    (item) =>
      item.accountId === accountId &&
      item.scopeKind === kind &&
      item.scopeKey === scopeKey,
  );
}

// labels
export const statusLabels: Record<ScopeStatus, string> = {
  active: "Active",
  paused: "Paused",
};

export function scopeLabel(policy: ScopePolicy): string {
  return policy.scopeKind === "account"
    ? "Account"
    : `Domain ${policy.scopeKey}`;
}

export function windowFor(
  policy: ScopePolicy,
  name: CapacityWindowName,
): CapacityWindow | undefined {
  return policy.windows.find((item) => item.window === name);
}

export function usageLabel(
  policy: ScopePolicy,
  name: CapacityWindowName,
): string {
  const window = windowFor(policy, name);
  if (!window) return "Unknown";
  return `${window.reserved.toLocaleString()} / ${window.limit.toLocaleString()}`;
}

const DAY_MS = 86_400_000;

export function warmupStage(policy: ScopePolicy, now: number): number | null {
  if (!policy.warmupStartedAt || !policy.warmupSchedule.length) return null;
  const started = Date.parse(policy.warmupStartedAt);
  if (Number.isNaN(started)) return null;
  const days = Math.floor((now - started) / DAY_MS);
  return policy.warmupSchedule.filter((step) => step.afterDays <= days).length;
}

export function warmupLabel(policy: ScopePolicy, now: number): string {
  const stage = warmupStage(policy, now);
  if (stage === null) return "Off";
  const total = policy.warmupSchedule.length;
  return stage >= total ? "Complete" : `Stage ${stage} of ${total}`;
}

export function domainCapacityLabel(policy: ScopePolicy | undefined): string {
  if (!policy) return "Unknown";
  if (policy.status === "paused") return "Paused";
  const hourly = windowFor(policy, "hourly");
  const daily = windowFor(policy, "daily");
  if (!hourly && !daily) return "Active";
  return [
    hourly ? `${hourly.remaining.toLocaleString()} hourly` : "",
    daily ? `${daily.remaining.toLocaleString()} daily` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

export function domainCapacitySortValue(
  policy: ScopePolicy | undefined,
): number | null {
  if (!policy) return null;
  if (policy.status === "paused") return 0;
  const remaining = policy.windows.map((item) => item.remaining);
  return remaining.length ? Math.min(...remaining) : null;
}

// rows
export interface CapacityRow {
  id: string;
  policy: ScopePolicy;
  scope: string;
}

export function buildCapacityRows(
  scopes: ScopePolicy[],
  accountId: string,
): CapacityRow[] {
  return scopes
    .filter((item) => item.accountId === accountId)
    .map((policy) => ({
      id: `${policy.accountId}|${policy.scopeKind}|${policy.scopeKey}`,
      policy,
      scope: scopeLabel(policy),
    }));
}

export interface CapacityFilters {
  search: string;
  status: ScopeStatus | "";
}

export const noCapacityFilters: CapacityFilters = { search: "", status: "" };

export function filterCapacityRows(
  data: CapacityRow[],
  filters: CapacityFilters,
): CapacityRow[] {
  const search = filters.search.trim().toLowerCase();
  return data.filter(
    (row) =>
      (!filters.status || row.policy.status === filters.status) &&
      (!search || row.scope.toLowerCase().includes(search)),
  );
}

export type CapacitySortKey =
  | "scope"
  | "status"
  | "hourly"
  | "daily"
  | "warmup";

function sortValue(
  row: CapacityRow,
  key: CapacitySortKey,
  now: number,
): string | number | null {
  switch (key) {
    case "scope":
      return row.policy.scopeKind === "account" ? "" : row.policy.scopeKey;
    case "status":
      return row.policy.status;
    case "hourly":
      return windowFor(row.policy, "hourly")?.remaining ?? null;
    case "daily":
      return windowFor(row.policy, "daily")?.remaining ?? null;
    case "warmup":
      return warmupStage(row.policy, now);
  }
}

export function sortCapacityRows(
  data: CapacityRow[],
  key: CapacitySortKey,
  direction: InventorySortDirection,
  now: number,
): CapacityRow[] {
  return data
    .map((row, index) => ({ row, index, value: sortValue(row, key, now) }))
    .sort(
      (a, b) =>
        compareInventoryValues(a.value, b.value, direction) ||
        a.index - b.index,
    )
    .map((item) => item.row);
}

// draft
export interface StepDraft {
  id: string;
  afterDays: string;
  hourlyLimit: string;
  dailyLimit: string;
}

export interface CapacityDraft {
  accountId: string;
  scopeKind: ScopeKind;
  scopeKey: string;
  existing: boolean;
  status: ScopeStatus;
  hourlyLimit: string;
  dailyLimit: string;
  warmupStartedAt: string;
  steps: StepDraft[];
  warmupDirty: boolean;
}

export function newCapacityDraft(
  accountId: string,
  scopeKind: ScopeKind,
  scopeKey = "",
): CapacityDraft {
  return {
    accountId,
    scopeKind,
    scopeKey: scopeKind === "account" ? "" : scopeKey,
    existing: false,
    status: "paused",
    hourlyLimit: "",
    dailyLimit: "",
    warmupStartedAt: "",
    steps: [],
    warmupDirty: false,
  };
}

export function warmupInputValue(iso: string | null): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime())
    ? ""
    : parsed.toISOString().slice(0, 16);
}

export function draftFromScope(policy: ScopePolicy): CapacityDraft {
  return {
    accountId: policy.accountId,
    scopeKind: policy.scopeKind,
    scopeKey: policy.scopeKey,
    existing: true,
    status: policy.status,
    hourlyLimit: String(policy.hourlyLimit),
    dailyLimit: String(policy.dailyLimit),
    warmupStartedAt: warmupInputValue(policy.warmupStartedAt),
    steps: policy.warmupSchedule.map((step, index) => ({
      id: `step-${index}`,
      afterDays: String(step.afterDays),
      hourlyLimit: String(step.hourlyLimit),
      dailyLimit: String(step.dailyLimit),
    })),
    warmupDirty: false,
  };
}

export function updateWarmupStart(
  draft: CapacityDraft,
  warmupStartedAt: string,
): CapacityDraft {
  return { ...draft, warmupStartedAt, warmupDirty: true };
}

export function addWarmupStep(draft: CapacityDraft, id: string): CapacityDraft {
  const last = draft.steps[draft.steps.length - 1];
  const lastDays = last ? Number(last.afterDays) : Number.NaN;
  return {
    ...draft,
    warmupDirty: true,
    steps: [
      ...draft.steps,
      {
        id,
        afterDays: Number.isInteger(lastDays) ? String(lastDays + 1) : "0",
        hourlyLimit: "",
        dailyLimit: "",
      },
    ],
  };
}

export function updateWarmupStep(
  draft: CapacityDraft,
  id: string,
  patch: Partial<Omit<StepDraft, "id">>,
): CapacityDraft {
  return {
    ...draft,
    warmupDirty: true,
    steps: draft.steps.map((step) =>
      step.id === id ? { ...step, ...patch } : step,
    ),
  };
}

export function removeWarmupStep(
  draft: CapacityDraft,
  id: string,
): CapacityDraft {
  return {
    ...draft,
    warmupDirty: true,
    steps: draft.steps.filter((step) => step.id !== id),
  };
}

// validation
const DOMAIN_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function validDomainKey(input: string): boolean {
  return DOMAIN_NAME.test(normalizeScopeKey(input));
}

export function parseLimit(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_LIMIT
    ? value
    : null;
}

export function parseAfterDays(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

// ISO string, or null when the text is not a real UTC date and time
export function parseWarmupStart(input: string): string | null {
  const trimmed = input.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().startsWith(trimmed) ? parsed.toISOString() : null;
}

export interface CapacityPutBody {
  workspaceId: string;
  accountId: string;
  scopeKind: ScopeKind;
  scopeKey?: string;
  status?: ScopeStatus;
  hourlyLimit: number;
  dailyLimit: number;
  warmupStartedAt?: string | null;
  warmupSchedule?: WarmupStep[];
}

const limitError = `Limits are whole numbers from 1 to ${MAX_LIMIT.toLocaleString()}`;

export function buildWarmupSchedule(
  steps: StepDraft[],
): BuildResult<WarmupStep[]> {
  if (steps.length > MAX_WARMUP_STEPS)
    return { ok: false, error: `At most ${MAX_WARMUP_STEPS} steps` };
  const result: WarmupStep[] = [];
  for (const step of steps) {
    const afterDays = parseAfterDays(step.afterDays);
    const hourlyLimit = parseLimit(step.hourlyLimit);
    const dailyLimit = parseLimit(step.dailyLimit);
    if (afterDays === null)
      return { ok: false, error: "Step days are whole numbers from 0" };
    if (hourlyLimit === null || dailyLimit === null)
      return { ok: false, error: limitError };
    const previous = result[result.length - 1];
    if (previous && afterDays <= previous.afterDays)
      return { ok: false, error: "Step days must increase" };
    result.push({ afterDays, hourlyLimit, dailyLimit });
  }
  return { ok: true, body: result };
}

export function buildCapacityBody({
  workspaceId,
  draft,
}: {
  workspaceId: string;
  draft: CapacityDraft;
}): BuildResult<CapacityPutBody> {
  const scopeKey = normalizeScopeKey(draft.scopeKey);
  if (draft.scopeKind === "domain" && !DOMAIN_NAME.test(scopeKey))
    return { ok: false, error: "Enter a valid domain" };
  const hourlyLimit = parseLimit(draft.hourlyLimit);
  const dailyLimit = parseLimit(draft.dailyLimit);
  if (hourlyLimit === null || dailyLimit === null)
    return { ok: false, error: limitError };
  const warmup: Pick<CapacityPutBody, "warmupStartedAt" | "warmupSchedule"> =
    {};
  if (draft.warmupDirty) {
    const schedule = buildWarmupSchedule(draft.steps);
    if (!schedule.ok) return schedule;
    let startedAt: string | null = null;
    if (draft.warmupStartedAt.trim() !== "") {
      startedAt = parseWarmupStart(draft.warmupStartedAt);
      if (startedAt === null)
        return { ok: false, error: "Enter a valid warm-up start" };
    }
    warmup.warmupStartedAt = startedAt;
    warmup.warmupSchedule = schedule.body;
  }
  return {
    ok: true,
    body: {
      workspaceId,
      accountId: draft.accountId,
      scopeKind: draft.scopeKind,
      ...(draft.scopeKind === "domain" ? { scopeKey } : {}),
      status: draft.status,
      hourlyLimit,
      dailyLimit,
      ...warmup,
    },
  };
}

// limit warning
export function capacityLimitWarning(draft: CapacityDraft): string | null {
  const pairs = [
    { label: "", hourly: draft.hourlyLimit, daily: draft.dailyLimit },
    ...draft.steps.map((step) => ({
      label: ` on warm-up day ${step.afterDays}`,
      hourly: step.hourlyLimit,
      daily: step.dailyLimit,
    })),
  ];
  for (const pair of pairs) {
    const hourly = parseLimit(pair.hourly);
    const daily = parseLimit(pair.daily);
    if (hourly !== null && daily !== null && daily < hourly)
      return `Daily limit is below the hourly limit${pair.label}, so the hourly limit never applies`;
  }
  return null;
}
