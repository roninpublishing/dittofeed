import {
  compareInventoryValues,
  InventorySortDirection,
} from "../../lib/tableSorting";
import { record, rows } from "../publications/settingsShared";

// types
export interface Counts {
  attempts: number | null;
  sends: number | null;
  accepted: number | null;
  refused: number | null;
  deferred: number | null;
  failedOver: number | null;
  failed: number | null;
  unknown: number | null;
  delivered: number | null;
  bounced: number | null;
  dropped: number | null;
  complained: number | null;
  unsubscribed: number | null;
  clicked: number | null;
  opened: number | null;
}

export type CountKey = keyof Counts;

export interface TruckHealth {
  state: string;
  deferUntil: string | null;
  openUntil: string | null;
  ready: boolean | null;
  readinessFresh: boolean;
}

export interface TruckCapacity {
  scope: { kind: string; key: string } | null;
  window: "hourly" | "daily";
  limit: number;
  reserved: number;
  remaining: number | null;
}

export interface LaneReport {
  laneKey: string;
  counts: Counts;
}

export interface TruckReport {
  accountId: string;
  accountName: string;
  provider: string;
  operatorState: string;
  sandbox: boolean;
  trial: boolean;
  health: TruckHealth | null;
  capacity: TruckCapacity | null;
  counts: Counts;
  lanes: LaneReport[];
}

export interface TruckBreakdown {
  observationsAvailable: boolean;
  trucks: TruckReport[];
}

// lane names
export interface LaneNames {
  ips: { id: string; address: string }[];
  pools: { id: string; name: string }[];
}

export function laneName(laneKey: string, names: LaneNames): string {
  const [kind, ...rest] = laneKey.split(":");
  const id = rest.join(":").toLowerCase();
  if (kind === "pool") {
    const pool = names.pools.find((item) => item.id.toLowerCase() === id);
    if (pool) return `Pool - ${pool.name}`;
  }
  if (kind === "ip") {
    const ip = names.ips.find((item) => item.id.toLowerCase() === id);
    if (ip) return `IP - ${ip.address}`;
  }
  return laneKey;
}

export interface CapacityScopeReport {
  accountId: string;
  accountName: string;
  scopeKind: string;
  scopeKey: string;
  status: string;
  hourly: { limit: number; reserved: number } | null;
  daily: { limit: number; reserved: number } | null;
}

export type EspColumnKey =
  | "account"
  | "provider"
  | "state"
  | "health"
  | "capacity"
  | "accepted"
  | "refused"
  | "deferred"
  | "failedOver"
  | "unknownOutcome"
  | "delivered"
  | "bounced"
  | "complained"
  | "unsubscribed"
  | "opened"
  | "clicked";

type SortValue = string | number | null;

export interface EspReportRow {
  id: string;
  display: Record<EspColumnKey, string>;
  sort: Record<EspColumnKey, SortValue>;
}

export const UNKNOWN = "Unknown";

export const ESP_COLUMNS: { key: EspColumnKey; label: string }[] = [
  { key: "account", label: "ESP account" },
  { key: "provider", label: "Provider" },
  { key: "state", label: "State" },
  { key: "health", label: "Health" },
  { key: "capacity", label: "Capacity" },
  { key: "accepted", label: "Accepted" },
  { key: "refused", label: "Refused" },
  { key: "deferred", label: "Deferred" },
  { key: "failedOver", label: "Failed over" },
  { key: "unknownOutcome", label: "Unknown outcome" },
  { key: "delivered", label: "Delivered" },
  { key: "bounced", label: "Bounced" },
  { key: "complained", label: "Complained" },
  { key: "unsubscribed", label: "Unsubscribed" },
  { key: "opened", label: "Observed opens" },
  { key: "clicked", label: "Observed clicks" },
];

export const LANE_COLUMNS: { key: string; label: string }[] = [
  { key: "account", label: "ESP account" },
  { key: "lane", label: "Lane" },
  ...ESP_COLUMNS.slice(5),
];

const EVENT_KEYS: CountKey[] = [
  "delivered",
  "bounced",
  "dropped",
  "complained",
  "unsubscribed",
  "clicked",
  "opened",
];

const OPERATOR_ORDER = ["active", "draining", "paused", "retired"];
const HEALTH_ORDER = ["ok", "degraded", "half_open", "open", "suspended"];

const OPERATOR_LABELS: Record<string, string> = {
  active: "Active",
  paused: "Paused",
  draining: "Draining",
  retired: "Retired",
};

const HEALTH_LABELS: Record<string, string> = {
  ok: "OK",
  degraded: "Degraded",
  open: "Circuit open",
  half_open: "Half open",
  suspended: "Suspended",
};

// parse
function num(input: unknown): number | null {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function str(input: unknown): string | null {
  return typeof input === "string" && input !== "" ? input : null;
}

export function parseCounts(
  input: unknown,
  observationsAvailable: boolean,
): Counts {
  const value = record(input);
  const read = (key: CountKey) =>
    !observationsAvailable && EVENT_KEYS.includes(key) ? null : num(value[key]);
  return {
    attempts: read("attempts"),
    sends: read("sends"),
    accepted: read("accepted"),
    refused: read("refused"),
    deferred: read("deferred"),
    failedOver: read("failedOver"),
    failed: read("failed"),
    unknown: read("unknown"),
    delivered: read("delivered"),
    bounced: read("bounced"),
    dropped: read("dropped"),
    complained: read("complained"),
    unsubscribed: read("unsubscribed"),
    clicked: read("clicked"),
    opened: read("opened"),
  };
}

function parseHealth(input: unknown): TruckHealth | null {
  if (input === null || typeof input !== "object") return null;
  const value = record(input);
  const state = str(value.state);
  if (state === null) return null;
  return {
    state,
    deferUntil: str(value.deferUntil),
    openUntil: str(value.openUntil),
    ready: typeof value.ready === "boolean" ? value.ready : null,
    readinessFresh: value.readinessFresh === true,
  };
}

function parseCapacity(input: unknown): TruckCapacity | null {
  if (input === null || typeof input !== "object") return null;
  const value = record(input);
  const limit = num(value.limit);
  const reserved = num(value.reserved);
  if (
    (value.window !== "hourly" && value.window !== "daily") ||
    limit === null ||
    reserved === null
  )
    return null;
  const scope = record(value.scope);
  const kind = str(scope.kind);
  return {
    scope: kind ? { kind, key: str(scope.key) ?? "" } : null,
    window: value.window,
    limit,
    reserved,
    remaining: num(value.remaining),
  };
}

export function parseTruckBreakdown(health: unknown): TruckBreakdown | null {
  const source = record(record(health).truckBreakdown);
  if (!Array.isArray(source.trucks)) return null;
  const observationsAvailable = source.observationsAvailable !== false;
  return {
    observationsAvailable,
    trucks: rows(source.trucks).flatMap((item) => {
      const accountId = str(item.accountId);
      if (accountId === null) return [];
      return [
        {
          accountId,
          accountName: str(item.accountName) ?? accountId,
          provider: str(item.provider) ?? "",
          operatorState: str(item.operatorState) ?? "",
          sandbox: item.sandbox === true,
          trial: item.trial === true,
          health: parseHealth(item.health),
          capacity: parseCapacity(item.capacity),
          counts: parseCounts(item, observationsAvailable),
          lanes: rows(item.lanes).flatMap((lane) => {
            const laneKey = str(lane.laneKey);
            return laneKey === null
              ? []
              : [{ laneKey, counts: parseCounts(lane, observationsAvailable) }];
          }),
        },
      ];
    }),
  };
}

function parseWindow(
  windows: Record<string, unknown>[],
  name: "hourly" | "daily",
): { limit: number; reserved: number } | null {
  const found = windows.find((item) => item.window === name);
  const limit = num(found?.limit);
  const reserved = num(found?.reserved);
  return limit === null || reserved === null ? null : { limit, reserved };
}

export function parseCapacityScopeReports(
  health: unknown,
): CapacityScopeReport[] {
  return rows(record(health).capacityScopes).flatMap((item) => {
    const accountId = str(item.accountId);
    const scopeKind = str(item.scopeKind);
    if (accountId === null || scopeKind === null) return [];
    const windows = rows(item.windows);
    return [
      {
        accountId,
        accountName: str(item.accountName) ?? accountId,
        scopeKind,
        scopeKey: str(item.scopeKey) ?? "",
        status: str(item.status) ?? "",
        hourly: parseWindow(windows, "hourly"),
        daily: parseWindow(windows, "daily"),
      },
    ];
  });
}

// labels
export function countText(value: number | null): string {
  return value === null ? UNKNOWN : value.toLocaleString();
}

export function stateLabel(truck: {
  operatorState: string;
  sandbox: boolean;
  trial?: boolean;
}): string {
  const base =
    OPERATOR_LABELS[truck.operatorState] ?? (truck.operatorState || UNKNOWN);
  const flags = [truck.sandbox ? "Sandbox" : "", truck.trial ? "Trial" : ""];
  return [base, ...flags.filter(Boolean)].join(" · ");
}

export function healthLabel(health: TruckHealth | null): string {
  return health === null
    ? UNKNOWN
    : HEALTH_LABELS[health.state] ?? health.state;
}

export function capacityLabel(capacity: TruckCapacity | null): string {
  if (capacity === null) return UNKNOWN;
  let scope = "";
  if (capacity.scope?.kind === "domain") scope = `domain ${capacity.scope.key}`;
  else if (capacity.scope) scope = capacity.scope.kind;
  const base = `${capacity.reserved.toLocaleString()} / ${capacity.limit.toLocaleString()} ${capacity.window}`;
  return scope ? `${base} · ${scope}` : base;
}

export function capacitySortValue(
  capacity: TruckCapacity | null,
): number | null {
  if (capacity === null) return null;
  return capacity.limit > 0 ? capacity.reserved / capacity.limit : 1;
}

export function windowLabel(
  window: { limit: number; reserved: number } | null,
): string {
  return window === null
    ? UNKNOWN
    : `${window.reserved.toLocaleString()} / ${window.limit.toLocaleString()}`;
}

// rows
function countCells(counts: Counts) {
  return {
    accepted: counts.accepted,
    refused: counts.refused,
    deferred: counts.deferred,
    failedOver: counts.failedOver,
    unknownOutcome: counts.unknown,
    delivered: counts.delivered,
    bounced: counts.bounced,
    complained: counts.complained,
    unsubscribed: counts.unsubscribed,
    opened: counts.opened,
    clicked: counts.clicked,
  };
}

function countTexts(counts: Counts) {
  const cells = countCells(counts);
  return {
    accepted: countText(cells.accepted),
    refused: countText(cells.refused),
    deferred: countText(cells.deferred),
    failedOver: countText(cells.failedOver),
    unknownOutcome: countText(cells.unknownOutcome),
    delivered: countText(cells.delivered),
    bounced: countText(cells.bounced),
    complained: countText(cells.complained),
    unsubscribed: countText(cells.unsubscribed),
    opened: countText(cells.opened),
    clicked: countText(cells.clicked),
  };
}

export function buildEspRows(breakdown: TruckBreakdown | null): EspReportRow[] {
  if (breakdown === null) return [];
  return breakdown.trucks.map((truck) => {
    const numbers = countCells(truck.counts);
    const healthOrder = truck.health
      ? HEALTH_ORDER.indexOf(truck.health.state)
      : -1;
    const stateOrder = OPERATOR_ORDER.indexOf(truck.operatorState);
    return {
      id: truck.accountId,
      display: {
        account: truck.accountName,
        provider: truck.provider || UNKNOWN,
        state: stateLabel(truck),
        health: healthLabel(truck.health),
        capacity: capacityLabel(truck.capacity),
        ...countTexts(truck.counts),
      },
      sort: {
        account: truck.accountName,
        provider: truck.provider || null,
        state: stateOrder < 0 ? null : stateOrder,
        health: truck.health === null || healthOrder < 0 ? null : healthOrder,
        capacity: capacitySortValue(truck.capacity),
        ...numbers,
      },
    };
  });
}

export function isEspColumn(key: string): key is EspColumnKey {
  return ESP_COLUMNS.some((column) => column.key === key);
}

export function sortEspRows(
  data: EspReportRow[],
  key: EspColumnKey,
  direction: InventorySortDirection,
): EspReportRow[] {
  return [...data].sort(
    (left, right) =>
      compareInventoryValues(left.sort[key], right.sort[key], direction) ||
      compareInventoryValues(left.sort.account, right.sort.account, "asc"),
  );
}

export function tableData(data: EspReportRow[]): Record<string, unknown>[] {
  return data.map((item) => ({ id: item.id, ...item.display }));
}

export function buildLaneRows(
  breakdown: TruckBreakdown | null,
  names: LaneNames = { ips: [], pools: [] },
): Record<string, unknown>[] {
  if (breakdown === null) return [];
  return breakdown.trucks
    .flatMap((truck) =>
      truck.lanes
        .filter((lane) => lane.laneKey !== "automatic")
        .map((lane) => ({ truck, lane })),
    )
    .sort(
      (left, right) =>
        left.truck.accountName.localeCompare(right.truck.accountName) ||
        left.lane.laneKey.localeCompare(right.lane.laneKey),
    )
    .map(({ truck, lane }) => ({
      id: `${truck.accountId}:${lane.laneKey}`,
      account: truck.accountName,
      lane: laneName(lane.laneKey, names),
      ...Object.fromEntries(
        Object.entries(countCells(lane.counts)).map(([key, value]) => [
          key,
          countText(value),
        ]),
      ),
    }));
}

export function buildScopeRows(
  scopes: CapacityScopeReport[],
): Record<string, unknown>[] {
  return [...scopes]
    .sort(
      (left, right) =>
        left.accountName.localeCompare(right.accountName) ||
        left.scopeKind.localeCompare(right.scopeKind) ||
        left.scopeKey.localeCompare(right.scopeKey),
    )
    .map((scope) => ({
      id: `${scope.accountId}:${scope.scopeKind}:${scope.scopeKey}`,
      account: scope.accountName,
      kind: scope.scopeKind === "domain" ? "Domain" : "Account",
      key: scope.scopeKind === "domain" ? scope.scopeKey : "",
      status: scope.status === "paused" ? "Paused" : "Active",
      hourly: windowLabel(scope.hourly),
      daily: windowLabel(scope.daily),
    }));
}

// period
export interface ReportPeriod {
  days: number;
  label: string;
}

export const REPORT_PERIODS: ReportPeriod[] = [
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" },
  { days: 90, label: "Last 90 days" },
];

export const DEFAULT_PERIOD_DAYS = 30;

const DAY_MS = 86_400_000;

export function periodLabel(days: number): string {
  return (
    REPORT_PERIODS.find((period) => period.days === days)?.label ??
    `Last ${days} days`
  );
}

export function emailActivityHeading(days: number): string {
  const label = periodLabel(days);
  return `Email activity · ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

export function periodKeyPart(days: number): string {
  return days === DEFAULT_PERIOD_DAYS ? "" : `${days}d`;
}

export function periodParams(
  days: number,
  now: Date,
): { periodStart?: string; periodEnd?: string } {
  if (days === DEFAULT_PERIOD_DAYS) return {};
  return {
    periodStart: new Date(now.getTime() - days * DAY_MS).toISOString(),
    periodEnd: now.toISOString(),
  };
}
