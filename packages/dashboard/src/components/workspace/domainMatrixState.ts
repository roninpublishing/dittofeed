import {
  compareInventoryValues,
  InventorySortDirection,
} from "../../lib/tableSorting";
import { record, rows } from "../publications/settingsShared";

// types
export type MatrixCellState =
  | "verified"
  | "pending"
  | "failed"
  | "missing"
  | "not_applicable";

export interface MatrixTruck {
  accountId: string;
  name: string;
  provider: string;
  sandbox: boolean;
  trial: boolean;
  operatorState: string;
}

export interface MatrixCell {
  accountId: string;
  state: MatrixCellState | null;
  authorizedBy: "domain" | "address" | null;
  checkedAt: string | null;
  eligible: boolean | null;
  blocker: string | null;
  until: string | null;
}

export interface MatrixNewsletter {
  newsletterId: string;
  name: string;
  sends: number | null;
  lastSendAt: string | null;
}

export interface MatrixDmarc {
  accountId: string;
  policy: string | null;
  pct: number | null;
  status: string | null;
}

export interface MatrixDomain {
  domain: string;
  newsletters: MatrixNewsletter[];
  dmarc: MatrixDmarc[];
  cells: MatrixCell[];
}

export interface DomainMatrix {
  generatedAt: string | null;
  trucks: MatrixTruck[];
  domains: MatrixDomain[];
}

export type MatrixSortKey = "domain" | "eligible";

export interface MatrixFilters {
  search: string;
  provider: string;
}

export const emptyMatrixFilters: MatrixFilters = { search: "", provider: "" };

export const NEWSLETTER_LIMIT = 3;

// labels
export const SKIP_REASON_LABELS: Record<string, string> = {
  attempt_limit: "Attempt limit",
  lane_unavailable: "Lane unavailable",
  truck_paused: "Paused",
  truck_draining: "Draining",
  truck_retired: "Retired",
  gate_closed: "Sends off",
  readiness_stale: "Check overdue",
  readiness_failed: "Not ready",
  sender_not_authorized: "Not authorized",
  deferred: "Deferred",
  suspended: "Suspended",
  circuit_open: "Circuit open",
  verification_failed: "Verification failed",
  sandbox: "Sandbox",
  message_unsupported: "Unsupported",
  capacity: "At capacity",
  domain_restricted: "Shared domain",
  trial_account: "Trial account",
};

export function skipReasonLabel(reason: unknown): string {
  if (typeof reason !== "string" || reason === "") return "";
  return SKIP_REASON_LABELS[reason] ?? reason.replace(/_/g, " ");
}

export const CELL_STATE_LABELS: Record<MatrixCellState, string> = {
  verified: "Verified",
  pending: "Pending",
  failed: "Failed",
  missing: "Missing",
  not_applicable: "N/A",
};

export function cellStateLabel(state: MatrixCellState | null): string {
  return state === null ? "Unknown" : CELL_STATE_LABELS[state];
}

export type CellColor = "success" | "warning" | "error" | "default";

export function cellStateColor(state: MatrixCellState | null): CellColor {
  if (state === "verified") return "success";
  if (state === "pending") return "warning";
  if (state === "failed") return "error";
  return "default";
}

// parse
function str(input: unknown): string | null {
  return typeof input === "string" && input !== "" ? input : null;
}

function num(input: unknown): number | null {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function parseState(input: unknown): MatrixCellState | null {
  switch (input) {
    case "verified":
    case "pending":
    case "failed":
    case "missing":
    case "not_applicable":
      return input;
    default:
      return null;
  }
}

function parseTruck(input: Record<string, unknown>): MatrixTruck | null {
  const accountId = str(input.accountId);
  if (accountId === null) return null;
  return {
    accountId,
    name: str(input.name) ?? accountId,
    provider: str(input.provider) ?? "",
    sandbox: input.sandbox === true,
    trial: input.trial === true,
    operatorState: str(input.operatorState) ?? "",
  };
}

function parseCell(input: Record<string, unknown>): MatrixCell | null {
  const accountId = str(input.accountId);
  if (accountId === null) return null;
  const authorizedBy =
    input.authorizedBy === "domain" || input.authorizedBy === "address"
      ? input.authorizedBy
      : null;
  return {
    accountId,
    state: parseState(input.state),
    authorizedBy,
    checkedAt: str(input.checkedAt),
    eligible: typeof input.eligible === "boolean" ? input.eligible : null,
    blocker: str(input.blocker),
    until: str(input.until),
  };
}

function unknownCell(accountId: string): MatrixCell {
  return {
    accountId,
    state: null,
    authorizedBy: null,
    checkedAt: null,
    eligible: null,
    blocker: null,
    until: null,
  };
}

function parseDomain(
  input: Record<string, unknown>,
  trucks: MatrixTruck[],
): MatrixDomain | null {
  const domain = str(input.domain);
  if (domain === null) return null;
  const cells = new Map<string, MatrixCell>();
  for (const item of rows(input.cells)) {
    const cell = parseCell(item);
    if (cell) cells.set(cell.accountId, cell);
  }
  return {
    domain,
    newsletters: rows(input.newsletters).flatMap((item) => {
      const newsletterId = str(item.newsletterId);
      if (newsletterId === null) return [];
      return [
        {
          newsletterId,
          name: str(item.name) ?? newsletterId,
          sends: num(item.sends),
          lastSendAt: str(item.lastSendAt),
        },
      ];
    }),
    dmarc: rows(input.dmarc).flatMap((item) => {
      const accountId = str(item.accountId);
      if (accountId === null) return [];
      return [
        {
          accountId,
          policy: str(item.policy),
          pct: num(item.pct),
          status: str(item.status),
        },
      ];
    }),
    cells: trucks.map(
      (truck) => cells.get(truck.accountId) ?? unknownCell(truck.accountId),
    ),
  };
}

export function parseDomainMatrix(input: unknown): DomainMatrix {
  const value = record(input);
  const trucks = rows(value.trucks).flatMap((item) => {
    const truck = parseTruck(item);
    return truck ? [truck] : [];
  });
  return {
    generatedAt: str(value.generatedAt),
    trucks,
    domains: rows(value.domains).flatMap((item) => {
      const domain = parseDomain(item, trucks);
      return domain ? [domain] : [];
    }),
  };
}

// filters
export function providerOptions(trucks: MatrixTruck[]): string[] {
  return [
    ...new Set(trucks.map((truck) => truck.provider).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
}

export function visibleTrucks(
  trucks: MatrixTruck[],
  provider: string,
): MatrixTruck[] {
  return provider === ""
    ? trucks
    : trucks.filter((truck) => truck.provider === provider);
}

export function visibleCells(
  matrix: DomainMatrix,
  domain: MatrixDomain,
  provider: string,
): MatrixCell[] {
  if (provider === "") return domain.cells;
  const ids = new Set(
    visibleTrucks(matrix.trucks, provider).map((truck) => truck.accountId),
  );
  return domain.cells.filter((cell) => ids.has(cell.accountId));
}

export function eligibleCount(cells: MatrixCell[]): number | null {
  if (!cells.some((cell) => cell.eligible !== null)) return null;
  return cells.filter((cell) => cell.eligible === true).length;
}

export function selectMatrixDomains(
  matrix: DomainMatrix,
  filters: MatrixFilters,
  sort: MatrixSortKey,
  direction: InventorySortDirection,
): MatrixDomain[] {
  const search = filters.search.trim().toLowerCase();
  const keyed = matrix.domains
    .filter(
      (domain) => search === "" || domain.domain.toLowerCase().includes(search),
    )
    .map((domain) => ({
      domain,
      eligible: eligibleCount(visibleCells(matrix, domain, filters.provider)),
    }));
  return keyed
    .sort((left, right) => {
      const order =
        sort === "eligible"
          ? compareInventoryValues(left.eligible, right.eligible, direction)
          : compareInventoryValues(
              left.domain.domain,
              right.domain.domain,
              direction,
            );
      return (
        order ||
        compareInventoryValues(left.domain.domain, right.domain.domain, "asc")
      );
    })
    .map((item) => item.domain);
}

// cell text
export function cellTitle(cell: MatrixCell): string {
  const parts = [cellStateLabel(cell.state)];
  if (cell.authorizedBy)
    parts.push(
      cell.authorizedBy === "domain"
        ? "Domain authorized"
        : "Address authorized",
    );
  parts.push(cell.checkedAt ? `Checked ${cell.checkedAt}` : "Not checked");
  if (cell.eligible === false && cell.blocker)
    parts.push(skipReasonLabel(cell.blocker));
  if (cell.until) parts.push(`Until ${cell.until}`);
  return parts.join(" · ");
}

export function blockerLabel(cell: MatrixCell): string {
  if (cell.eligible !== false) return "";
  return cell.blocker ? skipReasonLabel(cell.blocker) : "Ineligible";
}

// newsletters
export function newsletterSummary(newsletters: MatrixNewsletter[]): {
  shown: MatrixNewsletter[];
  more: number;
} {
  return {
    shown: newsletters.slice(0, NEWSLETTER_LIMIT),
    more: Math.max(0, newsletters.length - NEWSLETTER_LIMIT),
  };
}

// dmarc
export function dmarcLabel(entry: MatrixDmarc): string {
  const parts = [entry.policy ?? "Unknown"];
  if (entry.pct !== null) parts.push(`${entry.pct}%`);
  if (entry.status) parts.push(entry.status);
  return parts.join(" ");
}

export function dmarcEntries(
  domain: MatrixDomain,
  trucks: MatrixTruck[],
): { accountId: string; name: string; label: string }[] {
  const names = new Map(trucks.map((truck) => [truck.accountId, truck.name]));
  return domain.dmarc.flatMap((entry) =>
    entry.policy === null && entry.pct === null && entry.status === null
      ? []
      : [
          {
            accountId: entry.accountId,
            name: names.get(entry.accountId) ?? entry.accountId,
            label: dmarcLabel(entry),
          },
        ],
  );
}
