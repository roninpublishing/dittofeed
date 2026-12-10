import { record, RecordValue, rows } from "../publications/settingsShared";
import {
  parseWebhookSync,
  WebhookMode,
  WebhookSync,
} from "./providerSettingsState";

// fleet types
export const OPERATOR_STATES = [
  "active",
  "paused",
  "draining",
  "retired",
] as const;
export type OperatorState = (typeof OPERATOR_STATES)[number];

export const HEALTH_STATES = [
  "ok",
  "degraded",
  "open",
  "half_open",
  "suspended",
] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

export type FleetAction = "pause" | "resume" | "drain" | "retire";
export type FleetBulkAction = "pause_all" | "resume_all";

export interface FleetScope {
  kind: string;
  key: string;
  health: HealthState;
  since: string | null;
  deferUntil: string | null;
  openUntil: string | null;
}

export interface FleetCapacityScope {
  kind: "ip" | "account" | "domain";
  key: string;
}

export interface FleetCapacity {
  window: "hourly" | "daily";
  limit: number;
  reserved: number;
  remaining: number;
  scope: FleetCapacityScope | null;
}

export interface FleetTruck {
  accountId: string;
  name: string;
  provider: string;
  sandbox: boolean;
  trial: boolean;
  state: OperatorState;
  pausedByFleet: boolean;
  readiness: {
    ready: boolean | null;
    fresh: boolean;
    inspectedAt: string | null;
  };
  health: FleetScope;
  scopes: FleetScope[];
  capacity: FleetCapacity | null;
  sent24h: number | null;
  refused24h: number | null;
  lastAcceptedAt: string | null;
  webhookMode: WebhookMode;
  allowProviderWrites: boolean;
  webhookSync: WebhookSync | null;
  warnings: string[];
}

export interface FleetView {
  generatedAt: string | null;
  trucks: FleetTruck[];
}

export interface FleetRow {
  id: string;
  name: string;
  provider: string;
  sandbox: boolean;
  trial: boolean;
  truck: FleetTruck | null;
  unrouted: number | null;
}

function numberOrNull(input: unknown): number | null {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function stringOrNull(input: unknown): string | null {
  return typeof input === "string" && input !== "" ? input : null;
}

function parseState(input: unknown): OperatorState {
  return OPERATOR_STATES.find((state) => state === input) ?? "active";
}

function parseHealth(input: unknown): HealthState {
  return HEALTH_STATES.find((state) => state === input) ?? "ok";
}

function parseScope(input: RecordValue): FleetScope {
  return {
    kind: typeof input.kind === "string" ? input.kind : "",
    key: typeof input.key === "string" ? input.key : "",
    health: parseHealth(input.health),
    since: stringOrNull(input.since),
    deferUntil: stringOrNull(input.deferUntil),
    openUntil: stringOrNull(input.openUntil),
  };
}

function parseCapacityScope(input: unknown): FleetCapacityScope | null {
  if (input === null || typeof input !== "object") return null;
  const scope = record(input);
  if (
    scope.kind !== "ip" &&
    scope.kind !== "account" &&
    scope.kind !== "domain"
  ) {
    return null;
  }
  return {
    kind: scope.kind,
    key: typeof scope.key === "string" ? scope.key : "",
  };
}

function parseCapacity(input: unknown): FleetCapacity | null {
  if (input === null || typeof input !== "object") return null;
  const capacity = record(input);
  const limit = numberOrNull(capacity.limit);
  const reserved = numberOrNull(capacity.reserved);
  const remaining = numberOrNull(capacity.remaining);
  const window =
    capacity.window === "hourly" || capacity.window === "daily"
      ? capacity.window
      : null;
  if (limit === null || remaining === null || window === null) return null;
  return {
    window,
    limit,
    reserved: reserved ?? 0,
    remaining,
    scope: parseCapacityScope(capacity.scope),
  };
}

function parseTruck(input: RecordValue): FleetTruck | null {
  if (typeof input.accountId !== "string") return null;
  const readiness = record(input.readiness);
  return {
    accountId: input.accountId,
    name: typeof input.name === "string" ? input.name : "",
    provider: typeof input.provider === "string" ? input.provider : "",
    sandbox: input.sandbox === true,
    trial: input.trial === true,
    state: parseState(input.operatorState),
    pausedByFleet: input.pausedByFleet === true,
    readiness: {
      ready: typeof readiness.ready === "boolean" ? readiness.ready : null,
      fresh: readiness.fresh === true,
      inspectedAt: stringOrNull(readiness.inspectedAt),
    },
    health: parseScope(record(input.health)),
    scopes: rows(input.scopes).map(parseScope),
    capacity: parseCapacity(input.capacity),
    sent24h: numberOrNull(input.sent24h),
    refused24h: numberOrNull(input.refused24h),
    lastAcceptedAt: stringOrNull(input.lastAcceptedAt),
    webhookMode: input.webhookMode === "automatic" ? "automatic" : "manual",
    allowProviderWrites: input.allowProviderWrites === true,
    webhookSync: parseWebhookSync(input.webhookSync),
    warnings: Array.isArray(readiness.warnings)
      ? readiness.warnings.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
  };
}

export function parseFleet(data: unknown): FleetView {
  const view = record(data);
  return {
    generatedAt: stringOrNull(view.generatedAt),
    trucks: rows(view.trucks).flatMap((item) => {
      const truck = parseTruck(item);
      return truck ? [truck] : [];
    }),
  };
}

// labels
export const stateLabels: Record<OperatorState, string> = {
  active: "Active",
  paused: "Paused",
  draining: "Draining",
  retired: "Retired",
};

export const FLEET_PAUSE_LABEL = "Fleet pause";

export function stateChip(truck: FleetTruck): {
  label: string;
  fleetPause: string | null;
} {
  return {
    label: stateLabels[truck.state],
    fleetPause: truck.pausedByFleet ? FLEET_PAUSE_LABEL : null,
  };
}

export const healthLabels: Record<HealthState, string> = {
  ok: "Ok",
  degraded: "Degraded",
  open: "Open",
  half_open: "Half open",
  suspended: "Suspended",
};

export const actionLabels: Record<FleetAction, string> = {
  pause: "Pause",
  resume: "Resume",
  drain: "Drain",
  retire: "Retire",
};

export const actionStates: Record<FleetAction, OperatorState> = {
  pause: "paused",
  resume: "active",
  drain: "draining",
  retire: "retired",
};

export const actionConfirmations: Record<FleetAction, string> = {
  pause: "Sends stop until resumed.",
  resume: "Sends resume.",
  drain: "No new sends; in-flight work finishes.",
  retire: "Removed from routing.",
};

export const bulkLabels: Record<FleetBulkAction, string> = {
  pause_all: "Pause all",
  resume_all: "Resume all",
};

export const bulkConfirmations: Record<FleetBulkAction, string> = {
  pause_all: "Sends stop on every active account.",
  resume_all: "Resumes only accounts paused by Pause all.",
};

export const FLEET_ACTIONS: FleetAction[] = [
  "pause",
  "resume",
  "drain",
  "retire",
];

export function availableActions(state: OperatorState): FleetAction[] {
  return FLEET_ACTIONS.filter((action) => actionStates[action] !== state);
}

export type ReadinessLabel = "Ready" | "Not ready" | "Stale" | "Unknown";

export function readinessLabel(truck: FleetTruck): ReadinessLabel {
  const { ready, fresh } = truck.readiness;
  if (ready === null) return "Unknown";
  if (!fresh) return "Stale";
  return ready ? "Ready" : "Not ready";
}

export function capacityLabel(capacity: FleetCapacity | null): string {
  if (!capacity) return "Unknown";
  const base = `${capacity.remaining.toLocaleString()} / ${capacity.limit.toLocaleString()} ${capacity.window}`;
  const { scope } = capacity;
  if (!scope) return base;
  if (scope.kind === "account" || scope.key === "")
    return `${base}, ${scope.kind}`;
  return `${base}, ${scope.kind} ${scope.key}`;
}

export function countLabel(value: number | null): string {
  return value === null ? "Unknown" : value.toLocaleString();
}

export function degradedScopeCount(truck: FleetTruck): number {
  return truck.scopes.filter((scope) => scope.health !== "ok").length;
}

export interface AccountStateBody {
  workspaceId: string;
  accountId: string;
  state: OperatorState;
  reason?: string;
}

export const REASON_MAX = 200;

export function buildAccountStateBody({
  workspaceId,
  accountId,
  action,
  reason,
}: {
  workspaceId: string;
  accountId: string;
  action: FleetAction;
  reason: string;
}): AccountStateBody {
  const trimmed = reason.trim();
  return {
    workspaceId,
    accountId,
    state: actionStates[action],
    ...(trimmed === "" ? {} : { reason: trimmed.slice(0, REASON_MAX) }),
  };
}

export interface FleetStateBody {
  workspaceId: string;
  action: FleetBulkAction;
  reason?: string;
}

export function buildFleetStateBody({
  workspaceId,
  action,
  reason,
}: {
  workspaceId: string;
  action: FleetBulkAction;
  reason: string;
}): FleetStateBody {
  const trimmed = reason.trim();
  return {
    workspaceId,
    action,
    ...(trimmed === "" ? {} : { reason: trimmed.slice(0, REASON_MAX) }),
  };
}

// rows
export function buildFleetRows(
  accounts: RecordValue[],
  fleet: FleetView | undefined,
  unrouted: number | null,
): FleetRow[] {
  const trucks = new Map(
    (fleet?.trucks ?? []).map((truck) => [truck.accountId, truck]),
  );
  const result: FleetRow[] = accounts.flatMap((account) => {
    if (typeof account.id !== "string") return [];
    return [
      {
        id: account.id,
        name: typeof account.name === "string" ? account.name : "",
        provider: typeof account.provider === "string" ? account.provider : "",
        sandbox:
          trucks.get(account.id)?.sandbox === true ||
          account.sandboxMode === true,
        trial:
          trucks.get(account.id)?.trial === true ||
          account.trialAccount === true,
        truck: trucks.get(account.id) ?? null,
        unrouted: null,
      },
    ];
  });
  if (unrouted !== null && unrouted > 0)
    result.push({
      id: "unrouted",
      name: "Unrouted",
      provider: "",
      sandbox: false,
      trial: false,
      truck: null,
      unrouted,
    });
  return result;
}

// filter
export interface FleetFilters {
  search: string;
  provider: string;
  state: "" | OperatorState;
}

export const noFilters: FleetFilters = { search: "", provider: "", state: "" };

export function filterFleetRows(
  data: FleetRow[],
  filters: FleetFilters,
): FleetRow[] {
  const search = filters.search.trim().toLowerCase();
  return data.filter((row) => {
    if (row.unrouted !== null)
      return search === "" && filters.provider === "" && filters.state === "";
    if (
      search !== "" &&
      !`${row.name} ${row.provider}`.toLowerCase().includes(search)
    )
      return false;
    if (filters.provider !== "" && row.provider !== filters.provider)
      return false;
    if (filters.state !== "" && row.truck?.state !== filters.state)
      return false;
    return true;
  });
}

export function providerOptions(data: FleetRow[]): string[] {
  return [
    ...new Set(
      data.flatMap((row) =>
        row.unrouted === null && row.provider !== "" ? [row.provider] : [],
      ),
    ),
  ].sort((a, b) => a.localeCompare(b));
}

// sort
export type FleetSortKey =
  | "name"
  | "provider"
  | "state"
  | "health"
  | "readiness"
  | "capacity"
  | "sent"
  | "refused"
  | "deferred"
  | "accepted";

export type SortDirection = "asc" | "desc";

type SortValue = string | number | null;

const readinessRank: Record<ReadinessLabel, number> = {
  Ready: 0,
  "Not ready": 1,
  Stale: 2,
  Unknown: 3,
};

function timeValue(input: string | null): number | null {
  if (input === null) return null;
  const parsed = Date.parse(input);
  return Number.isNaN(parsed) ? null : parsed;
}

export function sortValue(row: FleetRow, key: FleetSortKey): SortValue {
  const { truck } = row;
  switch (key) {
    case "name":
      return row.name.toLowerCase();
    case "provider":
      return row.provider.toLowerCase();
    case "state":
      return truck ? OPERATOR_STATES.indexOf(truck.state) : null;
    case "health":
      return truck ? HEALTH_STATES.indexOf(truck.health.health) : null;
    case "readiness": {
      if (!truck) return null;
      const rank = readinessRank[readinessLabel(truck)];
      return rank === readinessRank.Unknown ? null : rank;
    }
    case "capacity":
      return truck?.capacity?.remaining ?? null;
    case "sent":
      return truck?.sent24h ?? null;
    case "refused":
      return truck?.refused24h ?? null;
    case "deferred":
      return timeValue(truck?.health.deferUntil ?? null);
    case "accepted":
      return timeValue(truck?.lastAcceptedAt ?? null);
  }
}

function compareValues(a: SortValue, b: SortValue): number {
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  return 0;
}

export function sortFleetRows(
  data: FleetRow[],
  key: FleetSortKey,
  direction: SortDirection,
): FleetRow[] {
  const sign = direction === "asc" ? 1 : -1;
  return data
    .map((row, index) => ({ row, index, value: sortValue(row, key) }))
    .sort((a, b) => {
      const aPinned = a.row.unrouted !== null;
      const bPinned = b.row.unrouted !== null;
      if (aPinned !== bPinned) return aPinned ? 1 : -1;
      if (a.value === null && b.value !== null) return 1;
      if (b.value === null && a.value !== null) return -1;
      return sign * compareValues(a.value, b.value) || a.index - b.index;
    })
    .map((item) => item.row);
}
