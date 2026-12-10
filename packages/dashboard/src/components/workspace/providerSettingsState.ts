import type { Static } from "@sinclair/typebox";
import axios from "axios";
import type {
  CapacityScopeDeleteQuery,
  ProviderSettingChange,
  ProviderSettingsPlanRequest,
  WebhookModeValue,
} from "isomorphic-lib/src/publications";

import { WorkspaceDomain } from "../../lib/workspaceDomains";
import { record, RecordValue, rows } from "../publications/settingsShared";

// types
export type ProviderSettingChangeBody = Static<typeof ProviderSettingChange>;
export type ProviderSettingsPlanBody = Static<
  typeof ProviderSettingsPlanRequest
>;
export type CapacityDeleteParams = Static<typeof CapacityScopeDeleteQuery>;
export type WebhookMode = Static<typeof WebhookModeValue>;

export type ProviderValue = boolean | string | number | null;
export type ProviderWritesSource = "operator" | "webhook_mode" | "legacy";

export interface WebhookSync {
  state: "ok" | "failed";
  at: string | null;
  code: string | null;
  actions: number | null;
}

export interface SettingsItem {
  key: string;
  label: string;
  readOnly: boolean;
  values: Record<string, ProviderValue>;
  writable: string[];
  managed: boolean;
}

export interface SettingsGroup {
  key: string;
  risk: string;
  warnings: string[];
  error: string | null;
  items: SettingsItem[];
}

export interface WebhookScope {
  scope: string;
  state: string;
  managed: boolean;
  legacyReceiver: boolean;
}

export interface Precondition {
  code: string;
  ok: boolean;
}

export interface ProviderAccess {
  allowProviderWrites: boolean;
  providerWritesSource: ProviderWritesSource | null;
  webhookMode: WebhookMode;
  webhookSync: WebhookSync | null;
  managerProviderWrites: boolean;
  canChange: boolean;
}

export interface ProviderSettingsView {
  accountId: string;
  provider: string;
  readAt: string | null;
  access: ProviderAccess;
  groups: SettingsGroup[];
  webhooks: {
    scopes: WebhookScope[];
    untouched: number;
    preconditions: Precondition[];
    error: string | null;
  };
}

export interface SettingsMutation {
  group: string;
  item: string;
  itemLabel: string;
  field: string;
  from: ProviderValue;
  to: ProviderValue;
}

export interface SettingsPlan {
  providerWrites: boolean;
  mutations: SettingsMutation[];
  warnings: string[];
  planHash: string;
}

export interface WebhookAction {
  kind: "create" | "update";
  scope: string;
  events: number;
}

export interface WebhookPlan {
  from: WebhookMode;
  to: WebhookMode;
  unchanged: boolean;
  providerWrites: {
    from: boolean;
    to: boolean;
    source: string | null;
  };
  actions: WebhookAction[];
  untouched: number;
  preconditions: Precondition[];
  blocked: boolean;
  planHash: string;
}

export interface PublisherSettings {
  managerProviderWrites: boolean;
  canChangeProvider: boolean;
  canChangePermission: boolean;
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

function parseMode(input: unknown): WebhookMode {
  return input === "automatic" ? "automatic" : "manual";
}

function parseSource(input: unknown): ProviderWritesSource | null {
  return input === "operator" || input === "webhook_mode" || input === "legacy"
    ? input
    : null;
}

export function parseWebhookSync(input: unknown): WebhookSync | null {
  if (input === null || typeof input !== "object") return null;
  const sync = record(input);
  if (sync.state !== "ok" && sync.state !== "failed") return null;
  return {
    state: sync.state,
    at: str(sync.at),
    code: str(sync.code),
    actions: num(sync.actions),
  };
}

function parseValue(input: unknown): ProviderValue {
  return typeof input === "boolean" ||
    typeof input === "string" ||
    typeof input === "number"
    ? input
    : null;
}

function parseItem(input: RecordValue): SettingsItem | null {
  const key = str(input.key);
  if (key === null) return null;
  const values: Record<string, ProviderValue> = {};
  for (const [field, value] of Object.entries(record(input.values))) {
    values[field] = parseValue(value);
  }
  return {
    key,
    label: str(input.label) ?? key,
    readOnly: input.readOnly === true,
    values,
    writable: strList(input.writable),
    managed: input.managed === true,
  };
}

function parseGroup(input: RecordValue): SettingsGroup | null {
  const key = str(input.key);
  if (key === null) return null;
  return {
    key,
    risk: str(input.risk) ?? "",
    warnings: strList(input.warnings),
    error: str(input.error),
    items: rows(input.items).flatMap((item) => {
      const parsed = parseItem(item);
      return parsed ? [parsed] : [];
    }),
  };
}

function parseScope(input: RecordValue): WebhookScope {
  return {
    scope: typeof input.scope === "string" ? input.scope : "",
    state: str(input.state) ?? "",
    managed: input.managed === true,
    legacyReceiver: input.legacyReceiver === true,
  };
}

function parsePreconditions(input: unknown): Precondition[] {
  return rows(input).flatMap((item) => {
    const code = str(item.code);
    return code === null ? [] : [{ code, ok: item.ok === true }];
  });
}

export function parseProviderSettings(data: unknown): ProviderSettingsView {
  const view = record(data);
  const access = record(view.access);
  const webhooks = record(view.webhooks);
  return {
    accountId: str(view.accountId) ?? "",
    provider: str(view.provider) ?? "",
    readAt: str(view.readAt),
    access: {
      allowProviderWrites: access.allowProviderWrites === true,
      providerWritesSource: parseSource(access.providerWritesSource),
      webhookMode: parseMode(access.webhookMode),
      webhookSync: parseWebhookSync(access.webhookSync),
      managerProviderWrites: access.managerProviderWrites === true,
      canChange: access.canChange === true,
    },
    groups: rows(view.groups).flatMap((group) => {
      const parsed = parseGroup(group);
      return parsed ? [parsed] : [];
    }),
    webhooks: {
      scopes: rows(webhooks.scopes).map(parseScope),
      untouched: num(webhooks.untouched) ?? 0,
      preconditions: parsePreconditions(webhooks.preconditions),
      error: str(webhooks.error),
    },
  };
}

export function parseSettingsPlan(data: unknown): SettingsPlan {
  const plan = record(data);
  return {
    providerWrites: plan.providerWrites === true,
    mutations: rows(plan.mutations).map((item) => ({
      group: str(item.group) ?? "",
      item: str(item.item) ?? "",
      itemLabel: str(item.itemLabel) ?? str(item.item) ?? "",
      field: str(item.field) ?? "",
      from: parseValue(item.from),
      to: parseValue(item.to),
    })),
    warnings: strList(plan.warnings),
    planHash: str(plan.planHash) ?? "",
  };
}

export function parseWebhookPlan(data: unknown): WebhookPlan {
  const plan = record(data);
  const writes = record(plan.providerWrites);
  return {
    from: parseMode(plan.from),
    to: parseMode(plan.to),
    unchanged: plan.unchanged === true,
    providerWrites: {
      from: writes.from === true,
      to: writes.to === true,
      source: str(writes.source),
    },
    actions: rows(plan.actions).map((item) => ({
      kind: item.kind === "update" ? "update" : "create",
      scope: typeof item.scope === "string" ? item.scope : "",
      events: num(item.events) ?? 0,
    })),
    untouched: num(plan.untouched) ?? 0,
    preconditions: parsePreconditions(plan.preconditions),
    blocked: plan.blocked === true,
    planHash: str(plan.planHash) ?? "",
  };
}

export function parsePublisherSettings(data: unknown): PublisherSettings {
  const settings = record(data);
  return {
    managerProviderWrites: settings.managerProviderWrites === true,
    canChangeProvider: settings.canChangeProvider === true,
    canChangePermission: settings.canChangePermission === true,
  };
}

// labels
const groupLabels: Record<string, string> = {
  tracking: "Tracking",
  event_webhook: "Event webhooks",
  domains: "Domains",
};

const riskLabels: Record<string, string> = {
  existing: "Existing",
  account_wide: "Account-wide",
  deliverability: "Deliverability",
  delivery: "Delivery",
  domain_level: "Domain-level",
};

const warningLabels: Record<string, string> = {
  per_send_tracking_wins: "Per-send tracking wins",
  account_wide: "Applies to the whole account",
  unsubscribe_tracking_not_per_send: "Unsubscribe tracking is not per send",
  duplicate_telnyx_receiver: "Duplicate receiver",
};

const groupErrorLabels: Record<string, string> = {
  management_credentials_required: "Management credentials required",
  no_domain: "No domain",
  telnyx_credentials_rejected: "Credentials rejected",
};

const preconditionLabels: Record<string, string> = {
  management_credentials_required: "Management credentials required",
  callback_origin_required: "Callback origin required",
  provider_credentials_required: "Provider credentials required",
  webhook_key_required: "Webhook key required",
};

const scopeStateLabels: Record<string, string> = {
  ready: "Ready",
  missing: "Missing",
  foreign_incomplete: "Foreign incomplete",
  unverifiable: "Unverifiable",
};

const sourceLabels: Record<ProviderWritesSource, string> = {
  operator: "Operator",
  webhook_mode: "Automatic webhooks",
  legacy: "Legacy",
};

const fieldLabels: Record<string, string> = {
  enabled: "Enabled",
  enable_text: "Plain text",
  usable_for_sending: "Usable for sending",
  inbound_enabled: "Inbound",
  dmarc_policy: "DMARC policy",
  dmarc_pct: "DMARC percent",
  dmarc_status: "DMARC status",
  url: "URL",
};

function humanize(code: string): string {
  const words = code.replace(/_/g, " ").trim();
  return words === "" ? code : `${words[0]?.toUpperCase()}${words.slice(1)}`;
}

export function groupLabel(key: string): string {
  return groupLabels[key] ?? key;
}

export function riskLabel(risk: string): string {
  return riskLabels[risk] ?? risk;
}

export function warningLabel(code: string): string {
  return warningLabels[code] ?? code;
}

export function preconditionLabel(code: string): string {
  return preconditionLabels[code] ?? code;
}

export function scopeStateLabel(state: string): string {
  return scopeStateLabels[state] ?? state;
}

export function scopeLabel(scope: string): string {
  return scope === "" ? "Account" : scope;
}

export function sourceLabel(source: ProviderWritesSource | null): string {
  return source === null ? "" : sourceLabels[source];
}

export function modeLabel(mode: WebhookMode): string {
  return mode === "automatic" ? "Automatic" : "Manual";
}

export function fieldLabel(field: string): string {
  return fieldLabels[field] ?? humanize(field);
}

export function dmarcPolicyLabel(policy: unknown): string {
  return typeof policy === "string" && policy !== ""
    ? `p=${policy}`
    : "Not reported";
}

export function formatValue(field: string, input: ProviderValue): string {
  if (field === "dmarc_policy") return dmarcPolicyLabel(input);
  if (input === true) return "On";
  if (input === false) return "Off";
  if (input === null) return "Not reported";
  return String(input);
}

export function dmarcDisplay(input: unknown): string {
  if (input === null || typeof input !== "object") return "Not reported";
  const dmarc = record(input);
  const policy = str(dmarc.policy);
  if (policy === null) return "Not reported";
  const status = str(dmarc.status);
  return status === null
    ? dmarcPolicyLabel(policy)
    : `${dmarcPolicyLabel(policy)} · ${status}`;
}

export function domainDmarcLabel(domain: WorkspaceDomain | undefined): string {
  if (!domain || domain.kind !== "sending") return "";
  const entries = rows(domain.evidence.authentications);
  const found = entries.find(
    (entry) => str(record(entry.dmarc).policy) !== null,
  );
  return dmarcDisplay(found?.dmarc);
}

// errors
const errorMessages: Record<string, string> = {
  plan_stale: "Settings changed since review",
  provider_writes_disabled: "Provider changes are off",
  provider_change_forbidden: "Not permitted to change provider settings",
  manager_provider_changes_disabled:
    "Workspace Managers cannot change provider settings",
  legacy_key_refused: "Legacy key refused",
  admin_required: "Admin only",
  no_changes: "No changes",
  webhook_mode_automatic: "Webhooks are automatic",
  webhook_mode_unchanged: "Webhook mode unchanged",
  webhook_mode_preconditions_failed: "Webhook preconditions failed",
  scope_policy_not_found: "No limit set",
  telnyx_rejected: "Telnyx rejected the change",
  telnyx_credentials_rejected: "Telnyx credentials rejected",
  telnyx_unavailable: "Telnyx unavailable",
  provider_settings_unavailable: "Provider settings unavailable",
  sendgrid_management_request_failed: "SendGrid request failed",
  provider_settings_failed: "Provider change failed",
};

export function groupErrorLabel(code: string): string {
  return groupErrorLabels[code] ?? errorMessages[code] ?? code;
}

export function errorCodeOf(failure: unknown): string | null {
  if (!axios.isAxiosError(failure)) return null;
  return str(record(failure.response?.data).code);
}

export function errorMessageFor(code: string | null, fallback: string): string {
  if (code === null) return fallback;
  return errorMessages[code] ?? code;
}

export function actionErrorMessage(failure: unknown): string {
  const data = axios.isAxiosError(failure)
    ? record(failure.response?.data)
    : {};
  const fallback = str(data.message) ?? "Workspace operation failed";
  return errorMessageFor(errorCodeOf(failure), fallback);
}

export function isPlanStale(failure: unknown): boolean {
  return errorCodeOf(failure) === "plan_stale";
}

// change set
export function changeKey(group: string, item: string, field: string): string {
  return JSON.stringify([group, item, field]);
}

export type ChangeDraft = Record<string, boolean>;

function currentValue(
  view: ProviderSettingsView,
  group: string,
  item: string,
  field: string,
): ProviderValue | undefined {
  return view.groups
    .find((entry) => entry.key === group)
    ?.items.find((entry) => entry.key === item)?.values[field];
}

export function toggleDraft(
  draft: ChangeDraft,
  view: ProviderSettingsView,
  group: string,
  item: string,
  field: string,
  value: boolean,
): ChangeDraft {
  const key = changeKey(group, item, field);
  if (currentValue(view, group, item, field) === value) {
    const { [key]: _removed, ...rest } = draft;
    return rest;
  }
  return { ...draft, [key]: value };
}

export function draftValue(
  draft: ChangeDraft,
  group: string,
  item: string,
  field: string,
  current: ProviderValue,
): ProviderValue {
  const key = changeKey(group, item, field);
  return key in draft ? draft[key] ?? current : current;
}

export function isWritable(
  group: SettingsGroup,
  item: SettingsItem,
  field: string,
): boolean {
  return (
    group.error === null &&
    !item.readOnly &&
    item.writable.includes(field) &&
    typeof item.values[field] === "boolean"
  );
}

export function buildChanges(
  view: ProviderSettingsView,
  draft: ChangeDraft,
): ProviderSettingChangeBody[] {
  const changes: ProviderSettingChangeBody[] = [];
  for (const group of view.groups) {
    for (const item of group.items) {
      for (const field of Object.keys(item.values)) {
        if (!isWritable(group, item, field)) continue;
        const key = changeKey(group.key, item.key, field);
        const value = draft[key];
        if (value === undefined || value === item.values[field]) continue;
        changes.push({ group: group.key, item: item.key, field, value });
      }
    }
  }
  return changes;
}

// table rows
export interface SettingsTableRow {
  id: string;
  item: string;
  itemLabel: string;
  field: string;
  fieldLabel: string;
  value: ProviderValue;
  display: string;
  writable: boolean;
  managed: boolean;
}

export function groupRows(group: SettingsGroup): SettingsTableRow[] {
  return group.items.flatMap((item) =>
    Object.entries(item.values).map(([field, value]) => ({
      id: changeKey(group.key, item.key, field),
      item: item.key,
      itemLabel: item.label,
      field,
      fieldLabel: fieldLabel(field),
      value,
      display: formatValue(field, value),
      writable: isWritable(group, item, field),
      managed: item.managed,
    })),
  );
}

export interface PlanRow {
  id: string;
  label: string;
  change: string;
}

export function planRows(plan: SettingsPlan): PlanRow[] {
  return plan.mutations.map((mutation) => ({
    id: changeKey(mutation.group, mutation.item, mutation.field),
    label: `${mutation.itemLabel} · ${fieldLabel(mutation.field)}`,
    change: `${formatValue(mutation.field, mutation.from)} → ${formatValue(
      mutation.field,
      mutation.to,
    )}`,
  }));
}

// access gating
export const NOT_PERMITTED_LABEL = "Not permitted";
export const WRITES_OFF_LABEL = "Provider changes off";
export const AUTOMATIC_LABEL = "Webhooks are automatic";

export function editGate(access: ProviderAccess): string | null {
  if (!access.canChange) return NOT_PERMITTED_LABEL;
  if (!access.allowProviderWrites) return WRITES_OFF_LABEL;
  return null;
}

export interface ProviderWritesAction {
  label: string;
  next: boolean;
  disabledLabel: string | null;
}

export function providerWritesAction(
  access: ProviderAccess,
): ProviderWritesAction {
  const next = !access.allowProviderWrites;
  let disabledLabel: string | null = null;
  if (!access.canChange) disabledLabel = NOT_PERMITTED_LABEL;
  else if (!next && access.webhookMode === "automatic")
    disabledLabel = AUTOMATIC_LABEL;
  return {
    label: next ? "Enable provider changes" : "Disable provider changes",
    next,
    disabledLabel,
  };
}

export function providerWritesConfirmation(next: boolean): string {
  return next
    ? "Allows changes to this account at the provider."
    : "Stops changes to this account at the provider.";
}

export interface WebhookModeAction {
  label: string;
  next: WebhookMode;
  disabledLabel: string | null;
}

export function webhookModeAction(access: ProviderAccess): WebhookModeAction {
  const next: WebhookMode =
    access.webhookMode === "automatic" ? "manual" : "automatic";
  return {
    label: next === "automatic" ? "Switch to automatic" : "Switch to manual",
    next,
    disabledLabel: access.canChange ? null : NOT_PERMITTED_LABEL,
  };
}

export function providerWritesStateLabel(access: ProviderAccess): string {
  const state = access.allowProviderWrites ? "On" : "Off";
  const source = sourceLabel(access.providerWritesSource);
  return access.allowProviderWrites && source !== ""
    ? `${state} · ${source}`
    : state;
}

// webhook plan summary
export function providerWritesLine(plan: WebhookPlan): string {
  const { from, to } = plan.providerWrites;
  if (to && from) return "Provider changes: already on";
  if (to) return "Provider changes: off → on";
  if (from) return "Provider changes: on → off";
  return "Provider changes: stay off";
}

export function webhookPlanSummary(plan: WebhookPlan): string[] {
  const lines: string[] = [];
  if (plan.unchanged) lines.push(`Already ${plan.to}`);
  if (plan.actions.length === 0) {
    lines.push("No webhooks to change");
  } else {
    for (const action of plan.actions) {
      const verb = action.kind === "update" ? "Update" : "Create";
      lines.push(
        `${verb} webhook · ${scopeLabel(action.scope)} · ${action.events} events`,
      );
    }
  }
  lines.push(`Foreign webhooks left alone: ${plan.untouched}`);
  lines.push(providerWritesLine(plan));
  return lines;
}

export function failedPreconditions(plan: WebhookPlan): string[] {
  return plan.preconditions
    .filter((item) => !item.ok)
    .map((item) => preconditionLabel(item.code));
}

export function canConfirmWebhookPlan(plan: WebhookPlan): boolean {
  return !plan.blocked && !plan.unchanged && plan.planHash !== "";
}

export function canConfirmSettingsPlan(plan: SettingsPlan): boolean {
  return plan.mutations.length > 0 && plan.planHash !== "";
}

// plan dialog actions
export interface PlanDialogActions {
  confirmDisabled: boolean;
  replan: "Re-plan" | "Retry" | null;
  replanDisabled: boolean;
}

export function planDialogActions(input: {
  hasPlan: boolean;
  confirmable: boolean;
  loading: boolean;
  busy: boolean;
  stale: boolean;
  failed: boolean;
}): PlanDialogActions {
  const replan = (() => {
    if (input.stale) return "Re-plan";
    return input.failed && !input.hasPlan ? "Retry" : null;
  })();
  return {
    confirmDisabled:
      input.busy ||
      input.loading ||
      input.stale ||
      !input.hasPlan ||
      !input.confirmable,
    replan,
    replanDisabled: input.busy || input.loading,
  };
}

export function syncLabel(sync: WebhookSync | null): string {
  if (sync === null) return "No sync";
  if (sync.state === "ok") return "Synced";
  return sync.code === null
    ? "Sync failed"
    : `Sync failed · ${preconditionLabel(sync.code)}`;
}

// fleet flags
export const DUPLICATE_RECEIVER = "duplicate_telnyx_receiver";

export function hasDuplicateReceiver(
  ...warnings: (readonly string[] | undefined)[]
): boolean {
  return warnings.some((list) => list?.includes(DUPLICATE_RECEIVER));
}

export interface FleetFlag {
  key: string;
  label: string;
  color: "default" | "warning" | "error";
}

export function fleetFlags(input: {
  webhookMode: WebhookMode;
  webhookSync: WebhookSync | null;
  warnings: readonly string[];
}): FleetFlag[] {
  const flags: FleetFlag[] = [];
  if (hasDuplicateReceiver(input.warnings)) {
    flags.push({
      key: "duplicate",
      label: warningLabel(DUPLICATE_RECEIVER),
      color: "warning",
    });
  }
  if (input.webhookMode === "automatic") {
    flags.push({
      key: "automatic",
      label: "Automatic webhooks",
      color: "default",
    });
  }
  if (input.webhookSync?.state === "failed") {
    flags.push({
      key: "sync",
      label: syncLabel(input.webhookSync),
      color: "error",
    });
  }
  return flags;
}

// capacity delete
export function capacityDeleteParams({
  workspaceId,
  accountId,
  scopeKind,
  scopeKey,
}: {
  workspaceId: string;
  accountId: string;
  scopeKind: "account" | "domain";
  scopeKey: string;
}): CapacityDeleteParams {
  return scopeKind === "domain"
    ? { workspaceId, accountId, scopeKind, scopeKey }
    : { workspaceId, accountId, scopeKind };
}

export const CAPACITY_DELETE_CONFIRMATION =
  "Removes this limit. The scope reverts to no limit.";

// publisher permission
export function permissionAction(settings: PublisherSettings): {
  label: string;
  next: boolean;
  confirmation: string;
} {
  const next = !settings.managerProviderWrites;
  return {
    label: next ? "Enable" : "Disable",
    next,
    confirmation: next
      ? "Workspace Managers will be able to change provider settings."
      : "Workspace Managers will no longer be able to change provider settings.",
  };
}
