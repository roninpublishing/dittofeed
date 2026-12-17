import axios from "axios";

import { record, rows } from "../publications/settingsShared";
import { errorCodeOf } from "./providerSettingsState";

// types
export type DnsTarget =
  | { source: "domain"; domain: string }
  | { source: "tracking"; newsletterId: string; domain: string }
  | { source: "esp_account"; accountId: string; domain: string };

export type DnsConnectionStatus = "active" | "needs_reconnect";
export type DnsConnectionMethod = "token" | "oauth";

export interface DnsConnection {
  id: string;
  name: string;
  provider: string;
  method: DnsConnectionMethod;
  status: DnsConnectionStatus;
  accountId: string | null;
  accountName: string | null;
  last4: string;
  connectedAt: string | null;
  connectedBy: string;
  expiresAt: string | null;
  lastError: string | null;
}

export interface DnsConnectionsView {
  connections: DnsConnection[];
  oauthAvailable: boolean;
  canChange: boolean;
  requiredPermissions: string[];
}

export interface DnsAccount {
  id: string;
  name: string;
}

export interface DnsTestResult {
  ok: boolean;
  accounts: number;
  account: DnsAccount | null;
  accountList: DnsAccount[];
  zones: number | null;
  error: string | null;
}

export type DnsPlanStatus =
  | "ready"
  | "choose_connection"
  | "no_zone"
  | "no_connections"
  | "no_records";

export type DnsRecordAction = "create" | "update" | "unchanged" | "blocked";

export interface DnsPlanRecord {
  id: string;
  source: string;
  purpose: string;
  type: string;
  name: string;
  current: string | null;
  proposed: string | null;
  action: DnsRecordAction;
  reason: string | null;
}

export interface DnsPlanCandidate {
  connectionId: string;
  name: string;
  accountName: string | null;
  zoneName: string | null;
}

export interface DnsSkippedConnection {
  connectionId: string;
  name: string;
  code: string;
}

export interface DnsPlan {
  status: DnsPlanStatus;
  domain: string;
  connection: {
    id: string;
    name: string;
    accountId: string | null;
    accountName: string | null;
  } | null;
  candidates: DnsPlanCandidate[];
  skippedConnections: DnsSkippedConnection[];
  zone: { id: string; name: string } | null;
  records: DnsPlanRecord[];
  warnings: string[];
  planHash: string | null;
}

export interface DnsAppliedRecord {
  type: string;
  name: string;
  action: "create" | "update";
  purpose: string;
}

export interface DnsApplyResult {
  status: string;
  connectionId: string | null;
  zone: { id: string; name: string } | null;
  applied: DnsAppliedRecord[];
  unchanged: number;
  blocked: number;
}

export interface DnsCreatedRecord {
  id: string;
  connectionId: string | null;
  connectionName: string;
  zoneName: string;
  type: string;
  name: string;
  content: string;
  purpose: string;
  createdBy: string;
  createdAt: string | null;
}

// parse
function str(input: unknown): string | null {
  return typeof input === "string" && input !== "" ? input : null;
}

function num(input: unknown): number | null {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function strList(input: unknown): string[] {
  return Array.isArray(input)
    ? input.filter((item): item is string => typeof item === "string")
    : [];
}

function parseAccount(input: unknown): DnsAccount | null {
  const value = record(input);
  const id = str(value.id);
  if (id === null) return null;
  return { id, name: str(value.name) ?? id };
}

function parseAccounts(input: unknown): DnsAccount[] {
  const accounts: DnsAccount[] = [];
  for (const item of Array.isArray(input) ? input : []) {
    const account = parseAccount(item);
    if (account) accounts.push(account);
  }
  return accounts;
}

export function parseDnsConnection(input: unknown): DnsConnection | null {
  const value = record(input);
  const id = str(value.id);
  if (id === null) return null;
  return {
    id,
    name: str(value.name) ?? id,
    provider: str(value.provider) ?? "cloudflare",
    method: value.method === "oauth" ? "oauth" : "token",
    status: value.status === "needs_reconnect" ? "needs_reconnect" : "active",
    accountId: str(value.accountId),
    accountName: str(value.accountName),
    last4: str(value.last4) ?? "",
    connectedAt: str(value.connectedAt),
    connectedBy: str(value.connectedBy) ?? "",
    expiresAt: str(value.expiresAt),
    lastError: str(value.lastError),
  };
}

export function parseDnsConnections(data: unknown): DnsConnectionsView {
  const value = record(data);
  const connections: DnsConnection[] = [];
  for (const item of Array.isArray(value.connections)
    ? value.connections
    : []) {
    const connection = parseDnsConnection(item);
    if (connection) connections.push(connection);
  }
  return {
    connections,
    oauthAvailable: value.oauthAvailable === true,
    canChange: value.canChange === true,
    requiredPermissions: strList(value.requiredPermissions),
  };
}

export function parseDnsTest(data: unknown): DnsTestResult {
  const value = record(data);
  return {
    ok: value.ok === true,
    accounts: num(value.accounts) ?? 0,
    account: parseAccount(value.account),
    accountList: parseAccounts(value.accountList),
    zones: num(value.zones),
    error: str(value.error),
  };
}

const planStatuses: readonly DnsPlanStatus[] = [
  "ready",
  "choose_connection",
  "no_zone",
  "no_connections",
  "no_records",
];

const recordActions: readonly DnsRecordAction[] = [
  "create",
  "update",
  "unchanged",
  "blocked",
];

function parsePlanRecord(input: unknown): DnsPlanRecord | null {
  const value = record(input);
  const name = str(value.name);
  const type = str(value.type);
  if (name === null || type === null) return null;
  const action = recordActions.find((item) => item === value.action);
  return {
    id: str(value.id) ?? `${type}:${name}`,
    source: str(value.source) ?? "",
    purpose: str(value.purpose) ?? "",
    type,
    name,
    current: str(value.current),
    proposed: str(value.proposed),
    action: action ?? "blocked",
    reason: str(value.reason),
  };
}

function parseZone(input: unknown): { id: string; name: string } | null {
  const value = record(input);
  const id = str(value.id);
  return id === null ? null : { id, name: str(value.name) ?? id };
}

export function parseDnsPlan(data: unknown): DnsPlan {
  const value = record(data);
  const status = planStatuses.find((item) => item === value.status);
  const connection = record(value.connection);
  const connectionId = str(connection.id);
  const records: DnsPlanRecord[] = [];
  for (const item of Array.isArray(value.records) ? value.records : []) {
    const parsed = parsePlanRecord(item);
    if (parsed) records.push(parsed);
  }
  return {
    status: status ?? "no_records",
    domain: str(value.domain) ?? "",
    connection:
      connectionId === null
        ? null
        : {
            id: connectionId,
            name: str(connection.name) ?? connectionId,
            accountId: str(connection.accountId),
            accountName: str(connection.accountName),
          },
    candidates: rows(value.candidates).flatMap((item) => {
      const id = str(item.connectionId);
      return id === null
        ? []
        : [
            {
              connectionId: id,
              name: str(item.name) ?? id,
              accountName: str(item.accountName),
              zoneName: str(item.zoneName),
            },
          ];
    }),
    skippedConnections: rows(value.skippedConnections).flatMap((item) => {
      const id = str(item.connectionId);
      return id === null
        ? []
        : [
            {
              connectionId: id,
              name: str(item.name) ?? id,
              code: str(item.code) ?? "",
            },
          ];
    }),
    zone: parseZone(value.zone),
    records,
    warnings: strList(value.warnings),
    planHash: str(value.planHash),
  };
}

export function parseDnsApply(data: unknown): DnsApplyResult {
  const value = record(data);
  return {
    status: str(value.status) ?? "",
    connectionId: str(value.connectionId),
    zone: parseZone(value.zone),
    applied: rows(value.applied).flatMap((item) => {
      const type = str(item.type);
      const name = str(item.name);
      if (type === null || name === null) return [];
      return [
        {
          type,
          name,
          action:
            item.action === "update"
              ? ("update" as const)
              : ("create" as const),
          purpose: str(item.purpose) ?? "",
        },
      ];
    }),
    unchanged: num(value.unchanged) ?? 0,
    blocked: num(value.blocked) ?? 0,
  };
}

export function parseDnsCreatedRecords(data: unknown): DnsCreatedRecord[] {
  return rows(record(data).records).flatMap((item) => {
    const id = str(item.id);
    const name = str(item.name);
    if (id === null || name === null) return [];
    return [
      {
        id,
        connectionId: str(item.connectionId),
        connectionName: str(item.connectionName) ?? "",
        zoneName: str(item.zoneName) ?? "",
        type: str(item.type) ?? "",
        name,
        content: str(item.content) ?? "",
        purpose: str(item.purpose) ?? "",
        createdBy: str(item.createdBy) ?? "",
        createdAt: str(item.createdAt),
      },
    ];
  });
}

// targets
interface DomainTargetSource {
  kind: "sending" | "tracking";
  ownerId: string;
  hostname: string;
  evidence: Record<string, unknown>;
}

const TRACKING_PREFIX = "dt.";

export function targetForDomain(domain: DomainTargetSource): DnsTarget {
  if (domain.kind === "sending") {
    return { source: "domain", domain: domain.hostname };
  }
  const base =
    str(domain.evidence.domain) ??
    (domain.hostname.startsWith(TRACKING_PREFIX)
      ? domain.hostname.slice(TRACKING_PREFIX.length)
      : domain.hostname);
  return { source: "tracking", newsletterId: domain.ownerId, domain: base };
}

export function targetForAccountDomain(
  accountId: string,
  domain: string,
): DnsTarget {
  return { source: "esp_account", accountId, domain };
}

export function targetForMatrixDomain(domain: string): DnsTarget {
  return { source: "domain", domain };
}

export function dnsPlanBody(
  workspaceId: string,
  target: DnsTarget,
  connectionId: string | null,
) {
  return {
    workspaceId,
    target,
    ...(connectionId === null ? {} : { connectionId }),
  };
}

export function dnsApplyBody(
  workspaceId: string,
  target: DnsTarget,
  plan: DnsPlan,
) {
  return {
    workspaceId,
    target,
    ...(plan.connection ? { connectionId: plan.connection.id } : {}),
    confirm: true as const,
    planHash: plan.planHash ?? "",
  };
}

// plan model
export type DnsPlanView =
  | "records"
  | "choose_connection"
  | "no_zone"
  | "no_connections"
  | "no_records";

export interface DnsPlanModel {
  view: DnsPlanView;
  canConfirm: boolean;
}

export function planActionable(plan: DnsPlan): boolean {
  return plan.records.some(
    (item) => item.action === "create" || item.action === "update",
  );
}

export function canConfirmDnsPlan(plan: DnsPlan): boolean {
  return (
    plan.status === "ready" && plan.planHash !== null && planActionable(plan)
  );
}

export function dnsPlanModel(plan: DnsPlan, stale: boolean): DnsPlanModel {
  return {
    view: plan.status === "ready" ? "records" : plan.status,
    canConfirm: !stale && canConfirmDnsPlan(plan),
  };
}

export function applySummary(result: DnsApplyResult): string {
  const created = result.applied.filter((item) => item.action === "create");
  const updated = result.applied.length - created.length;
  const parts = [
    `${created.length} created`,
    `${updated} updated`,
    `${result.unchanged} unchanged`,
  ];
  if (result.blocked > 0) parts.push(`${result.blocked} blocked`);
  return parts.join(", ");
}

// labels
const connectionStatusLabels: Record<DnsConnectionStatus, string> = {
  active: "Active",
  needs_reconnect: "Needs reconnect",
};

const methodLabels: Record<DnsConnectionMethod, string> = {
  token: "API token",
  oauth: "OAuth",
};

const actionLabels: Record<DnsRecordAction, string> = {
  create: "Create",
  update: "Update",
  unchanged: "Unchanged",
  blocked: "Blocked",
};

const blockedReasonLabels: Record<string, string> = {
  type_conflict: "Conflicting record type",
  never_written: "Not written",
  multiple_spf_records: "Multiple SPF records",
  spf_lookup_limit: "SPF lookup limit",
  spf_too_long: "SPF too long",
  dkim_value_differs: "DKIM value differs",
  outside_zone: "Outside zone",
  too_many_records: "Too many records",
};

const errorMessages: Record<string, string> = {
  plan_stale: "Plan is out of date",
  connection_required: "Choose a connection",
  no_changes: "No changes",
  provider_change_forbidden: "Not permitted to change provider settings",
  manager_provider_changes_disabled:
    "Workspace Managers cannot change provider settings",
  legacy_key_refused: "Legacy key refused",
  connection_name_taken: "Name already in use",
  token_rejected: "Token rejected",
  account_not_visible: "Account not visible to these credentials",
  oauth_not_configured: "OAuth not configured",
};

const connectionErrorLabels: Record<string, string> = {
  token_refresh_failed: "Token refresh failed",
  needs_reconnect: "Needs reconnect",
};

const oauthFailureLabels: Record<string, string> = {
  denied: "Access denied",
  expired: "Request expired",
  bind_mismatch: "Session mismatch",
  token_exchange_failed: "Token exchange failed",
  account_required: "Account required",
  failed: "Connection failed",
};

export function connectionStatusLabel(status: DnsConnectionStatus): string {
  return connectionStatusLabels[status];
}

export function connectionMethodLabel(method: DnsConnectionMethod): string {
  return methodLabels[method];
}

export function connectionAccountLabel(connection: DnsConnection): string {
  return connection.accountName ?? "Pick account";
}

export function connectionErrorLabel(code: string | null): string {
  if (code === null) return "";
  return connectionErrorLabels[code] ?? code;
}

export function recordActionLabel(action: DnsRecordAction): string {
  return actionLabels[action];
}

export function blockedReasonLabel(reason: string | null): string {
  if (reason === null) return "";
  return blockedReasonLabels[reason] ?? reason;
}

export function skippedLabel(item: DnsSkippedConnection): string {
  const reason =
    item.code === "needs_reconnect"
      ? "Needs reconnect"
      : connectionErrorLabel(item.code);
  return reason === "" ? item.name : `${item.name} - ${reason}`;
}

export function candidateLabel(item: DnsPlanCandidate): string {
  return [item.name, item.zoneName, item.accountName]
    .filter((part): part is string => part !== null)
    .join(" - ");
}

export function dnsErrorLabel(code: string | null, fallback: string): string {
  if (code === null) return fallback;
  const known = errorMessages[code];
  if (known) return known;
  if (code.startsWith("dns_")) return "Cloudflare request failed";
  return fallback;
}

export function dnsErrorMessage(failure: unknown): string {
  const data = axios.isAxiosError(failure)
    ? record(failure.response?.data)
    : {};
  const fallback =
    str(data.message) ??
    (failure instanceof Error && !axios.isAxiosError(failure)
      ? failure.message
      : "DNS operation failed");
  return dnsErrorLabel(errorCodeOf(failure), fallback);
}

export function isPartialFailure(failure: unknown): boolean {
  const code = errorCodeOf(failure);
  return code?.startsWith("dns_") === true;
}

// connection actions
export interface ConnectionActions {
  test: boolean;
  rename: boolean;
  switchAccount: boolean;
  replaceToken: boolean;
  reconnect: boolean;
  disconnect: boolean;
}

export function connectionActions(
  connection: DnsConnection,
  view: Pick<DnsConnectionsView, "canChange" | "oauthAvailable">,
): ConnectionActions {
  const allowed = view.canChange;
  return {
    test: allowed,
    rename: allowed,
    switchAccount: allowed,
    replaceToken: allowed && connection.method === "token",
    reconnect:
      allowed &&
      view.oauthAvailable &&
      connection.method === "oauth" &&
      connection.status === "needs_reconnect",
    disconnect: allowed,
  };
}

export function canStartOauth(
  view: Pick<DnsConnectionsView, "canChange" | "oauthAvailable">,
  name: string,
): boolean {
  return view.canChange && view.oauthAvailable && name.trim() !== "";
}

export function canSaveToken(name: string, token: string): boolean {
  return name.trim() !== "" && token.trim() !== "";
}

// oauth
export const DNS_RETURN_PATH = "/dashboard/workspace/domains";

export interface DnsOauthReturn {
  severity: "success" | "error";
  message: string;
}

type QueryValue = string | string[] | undefined;

function first(value: QueryValue): string | null {
  const item = Array.isArray(value) ? value[0] : value;
  return typeof item === "string" && item !== "" ? item : null;
}

export function parseOauthReturn(
  query: Record<string, QueryValue>,
): DnsOauthReturn | null {
  const state = first(query.dns);
  if (state === "connected") {
    return { severity: "success", message: "Cloudflare connected" };
  }
  if (state !== "failed") return null;
  const reason = first(query.reason);
  const detail = reason === null ? null : oauthFailureLabels[reason];
  return {
    severity: "error",
    message: detail ? `Connection failed: ${detail}` : "Connection failed",
  };
}
