import { record, RecordValue } from "../publications/settingsShared";

// types
export type IdempotencyMode = "none" | "key_24h";
export type WebhookManagement = "api" | "manual_only";

export interface AdapterCapabilities {
  automatic: boolean;
  pool: boolean;
  ip: boolean;
  multiIp: boolean;
  rawIp: boolean;
  idempotency: IdempotencyMode;
  lookupByMetadata: boolean;
  domainAuthentication: boolean;
  webhookManagement: WebhookManagement;
  settingsGroups: string[];
}

export type LaneKind = "automatic" | "pool" | "ip";

// parse
export function parseCapabilities(input: unknown): AdapterCapabilities {
  const value = record(input);
  return {
    automatic: value.automatic === true,
    pool: value.pool === true,
    ip: value.ip === true,
    multiIp: value.multiIp === true,
    rawIp: value.rawIp === true,
    idempotency: value.idempotency === "key_24h" ? "key_24h" : "none",
    lookupByMetadata: value.lookupByMetadata === true,
    domainAuthentication: value.domainAuthentication === true,
    webhookManagement:
      value.webhookManagement === "api" ? "api" : "manual_only",
    settingsGroups: Array.isArray(value.settingsGroups)
      ? value.settingsGroups.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
  };
}

export function accountCapabilities(
  account: RecordValue | undefined,
): AdapterCapabilities {
  return parseCapabilities(account?.capabilities);
}

// lanes
export function offersIps(account: RecordValue | undefined): boolean {
  return accountCapabilities(account).ip;
}

export function offersPools(account: RecordValue | undefined): boolean {
  return accountCapabilities(account).pool;
}

export function offeredLanes(account: RecordValue | undefined): LaneKind[] {
  const capabilities = accountCapabilities(account);
  return [
    ...(capabilities.automatic ? (["automatic"] as const) : []),
    ...(capabilities.pool ? (["pool"] as const) : []),
    ...(capabilities.ip ? (["ip"] as const) : []),
  ];
}

// domain authentication
export function offersDomainAuthentication(
  account: RecordValue | undefined,
): boolean {
  return accountCapabilities(account).domainAuthentication;
}

export function domainAuthenticationAccounts(
  accounts: RecordValue[],
): RecordValue[] {
  return accounts.filter(offersDomainAuthentication);
}

export function providerWritesAllowed(account: RecordValue): boolean {
  return (
    account.allowProviderWrites === true &&
    account.hasManagementKey === true &&
    typeof account.connectionId === "string"
  );
}

export function canAuthenticateDomain(account: RecordValue): boolean {
  return offersDomainAuthentication(account) && providerWritesAllowed(account);
}

export function canCheckDomainAccount(account: RecordValue): boolean {
  return (
    offersDomainAuthentication(account) && account.hasManagementKey === true
  );
}

// webhook
export function managesWebhookByApi(account: RecordValue | undefined): boolean {
  return accountCapabilities(account).webhookManagement === "api";
}

export function needsManualWebhook(account: RecordValue | undefined): boolean {
  return accountCapabilities(account).webhookManagement === "manual_only";
}

export function canInspectConnection(account: RecordValue): boolean {
  return !managesWebhookByApi(account) || account.hasManagementKey === true;
}

// settings
export function offersProviderSettings(
  account: RecordValue | undefined,
): boolean {
  return accountCapabilities(account).settingsGroups.length > 0;
}
