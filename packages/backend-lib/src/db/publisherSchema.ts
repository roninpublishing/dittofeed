import { sql } from "drizzle-orm";
import { AnyPgColumn, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import type { ClickTrackingMode, EspSelection } from "isomorphic-lib/src/publications";
import { broadcast, journey, subscriptionGroup, workspace } from "./schema";

export type NewsletterCiphertext = { iv: string; encryptedData: string; authTag: string };
export type SendingScopeKind = "account" | "domain";
export type AttemptCharge = { scopeKind: "ip" | SendingScopeKind; scopeKey: string; accountId?: string; windowStart: string; windowSeconds: number; amount: number; newsletterId?: string };
export type TruckOperatorState = "active" | "paused" | "draining" | "retired";
export type TruckScopeKind = "account" | "domain" | "pool" | "ip";
export type TruckCircuitState = "ok" | "degraded" | "open" | "half_open" | "suspended";
export type TruckReadiness = { ready: boolean; findings: string[]; warnings?: string[]; source?: string };
export type EspProvider = "SendGrid" | "Telnyx";
export type AccountProviderConfig = { sandboxMode?: boolean; trialAccount?: boolean };
export type WebhookMode = "manual" | "automatic";
export type ProviderWritesSource = "operator" | "webhook_mode" | "legacy";
export type WebhookSyncState = { state: "ok" | "failed"; at: string; code?: string; actions?: number };
export type BreakerOverrides = Partial<{ faultThreshold: number; faultWindowSeconds: number; cooldownSeconds: number; maxCooldownSeconds: number; readinessTtlSeconds: number; shortDeferSeconds: number; refusalDeferSeconds: number }>;
const createdAt = () => timestamp({ withTimezone: true, mode: "date" }).defaultNow().notNull();
const updatedAt = () => createdAt().$onUpdate(() => new Date());
const encrypted = () => jsonb().$type<NewsletterCiphertext>();

export const publisher = pgTable("Publisher", {
  workspaceId: uuid().primaryKey().references(() => workspace.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
  heldMailboxMode: text().$type<"off" | "suppress" | "release">().default("off").notNull(),
  heldMailboxAfterHours: integer().default(24).notNull(),
  fairnessEnabled: boolean().default(false).notNull(),
  fairnessShare: integer().default(100).notNull(),
  fairnessPriority: integer().default(50).notNull(),
  managerProviderWrites: boolean().default(true).notNull(),
  clickTracking: text().$type<ClickTrackingMode>(),
});

export const newsletter = pgTable("Newsletter", {
  workspaceId: uuid().primaryKey().references(() => workspace.id, { onDelete: "cascade" }),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  slug: text().notNull(),
  subscriptionGroupId: uuid().references(() => subscriptionGroup.id, { onDelete: "restrict" }),
  status: text().$type<"draft" | "active" | "paused">().default("draft").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  heldMailboxMode: text().$type<"off" | "suppress" | "release">(),
  heldMailboxAfterHours: integer(),
  fairnessEnabled: boolean(),
  fairnessShare: integer(),
  fairnessPriority: integer(),
  clickTracking: text().$type<ClickTrackingMode>(),
}, (t) => [unique().on(t.publisherId, t.slug), unique().on(t.publisherId, t.workspaceId)]);

export type TrackingDnsRecord = { type: "CNAME" | "TXT"; name: string; value: string };
export const newsletterTrackingDomain = pgTable("NewsletterTrackingDomain", {
  id: uuid().primaryKey().defaultRandom(),
  newsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  domain: text().notNull(),
  hostname: text().notNull().unique(),
  isCurrent: boolean().default(true).notNull(),
  revision: integer().default(1).notNull(),
  status: text().$type<"pending" | "active">().default("pending").notNull(),
  cloudflareStatus: text(),
  sslStatus: text(),
  customHostnameId: text(),
  dnsRecords: jsonb().$type<TrackingDnsRecord[]>().default([]).notNull(),
  cnameVerified: boolean().default(false).notNull(),
  lastCheckedAt: timestamp({ withTimezone: true, mode: "date" }),
  verifiedAt: timestamp({ withTimezone: true, mode: "date" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("NewsletterTrackingDomain_current_unique").on(t.newsletterId).where(sql`${t.isCurrent}`),
  check("NewsletterTrackingDomain_status_check", sql`${t.status} in ('pending', 'active')`),
  check("NewsletterTrackingDomain_active_check", sql`${t.status} <> 'active' or coalesce((${t.cnameVerified} and ${t.cloudflareStatus} = 'active' and ${t.sslStatus} = 'active' and ${t.verifiedAt} is not null), false)`),
]);

export const publisherSendgridAccount = pgTable("PublisherSendgridAccount", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  name: text().notNull(),
  provider: text().$type<EspProvider>().default("SendGrid").notNull(),
  revision: integer().default(1).notNull(),
  createdAt: createdAt(),
  encryptedManagementKey: encrypted(),
  region: text().$type<"global" | "eu">().default("global").notNull(),
  callbackBaseUrl: text(),
  allowProviderWrites: boolean().default(false).notNull(),
  allowIpReassignment: boolean().default(false).notNull(),
  allowRealSends: boolean().default(false).notNull(),
  allTrafficControlled: boolean().default(false).notNull(),
  operatorState: text().$type<TruckOperatorState>().default("active").notNull(),
  stateReason: text(),
  stateChangedAt: timestamp({ withTimezone: true, mode: "date" }),
  stateChangedBy: text(),
  pausedByFleet: boolean().default(false).notNull(),
  providerConfig: jsonb().$type<AccountProviderConfig>().default({}).notNull(),
  webhookMode: text().$type<WebhookMode>().default("manual").notNull(),
  webhookModeChangedAt: timestamp({ withTimezone: true, mode: "date" }),
  webhookModeChangedBy: text(),
  providerWritesSource: text().$type<ProviderWritesSource>(),
  webhookSync: jsonb().$type<WebhookSyncState>(),
  updatedAt: updatedAt(),
}, (t) => [
  check("PublisherSendgridAccount_operatorState_check", sql`${t.operatorState} in ('active', 'paused', 'draining', 'retired')`),
  check("PublisherSendgridAccount_provider_check", sql`${t.provider} in ('SendGrid', 'Telnyx')`),
  check("PublisherSendgridAccount_webhookMode_check", sql`${t.webhookMode} in ('manual', 'automatic')`),
  check("PublisherSendgridAccount_writesSource_check", sql`${t.providerWritesSource} is null or ${t.providerWritesSource} in ('operator', 'webhook_mode', 'legacy')`),
  check("PublisherSendgridAccount_writesSource_enabled_check", sql`${t.allowProviderWrites} or ${t.providerWritesSource} is null`),
  check("PublisherSendgridAccount_automatic_writes_check", sql`${t.webhookMode} = 'manual' or ${t.allowProviderWrites}`),
]);

export const providerWebhookRegistration = pgTable("ProviderWebhookRegistration", {
  id: uuid().primaryKey().defaultRandom(),
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "cascade" }),
  providerObjectId: text().notNull(),
  scopeKey: text().default("").notNull(),
  events: jsonb().$type<string[]>().default([]).notNull(),
  createdBy: text().$type<"df">().default("df").notNull(),
  createdAt: createdAt(),
  lastSeenAt: timestamp({ withTimezone: true, mode: "date" }),
}, (t) => [
  uniqueIndex("ProviderWebhookRegistration_object_unique").on(t.accountId, t.providerObjectId),
  check("ProviderWebhookRegistration_createdBy_check", sql`${t.createdBy} in ('df')`),
]);

export type DnsConnectionMethod = "token" | "oauth";
export type DnsConnectionStatus = "active" | "needs_reconnect";
export const dnsConnection = pgTable("PublisherDnsConnection", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  provider: text().$type<"cloudflare">().default("cloudflare").notNull(),
  name: text().notNull(),
  method: text().$type<DnsConnectionMethod>().notNull(),
  status: text().$type<DnsConnectionStatus>().default("active").notNull(),
  accountId: text(),
  accountName: text(),
  encryptedCredential: encrypted().notNull(),
  encryptedRefreshCredential: encrypted(),
  last4: text().notNull(),
  expiresAt: timestamp({ withTimezone: true, mode: "date" }),
  lastError: text(),
  connectedBy: text().notNull(),
  connectedAt: timestamp({ withTimezone: true, mode: "date" }).defaultNow().notNull(),
  revision: integer().default(1).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  unique("PublisherDnsConnection_name_unique").on(t.publisherId, t.name),
  check("PublisherDnsConnection_provider_check", sql`${t.provider} in ('cloudflare')`),
  check("PublisherDnsConnection_method_check", sql`${t.method} in ('token', 'oauth')`),
  check("PublisherDnsConnection_status_check", sql`${t.status} in ('active', 'needs_reconnect')`),
  check("PublisherDnsConnection_last4_check", sql`char_length(${t.last4}) = 4`),
  check("PublisherDnsConnection_token_refresh_check", sql`${t.method} = 'oauth' or (${t.encryptedRefreshCredential} is null and ${t.expiresAt} is null)`),
  check("PublisherDnsConnection_account_check", sql`(${t.accountId} is null) = (${t.accountName} is null)`),
]);

export const dnsOauthFlow = pgTable("PublisherDnsOauthFlow", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  connectionId: uuid().references(() => dnsConnection.id, { onDelete: "cascade" }),
  name: text(),
  stateHash: text().notNull().unique(),
  encryptedVerifier: encrypted().notNull(),
  bindHash: text(),
  returnTo: text().notNull(),
  createdBy: text().notNull(),
  expiresAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  createdAt: createdAt(),
}, (t) => [
  check("PublisherDnsOauthFlow_target_check", sql`${t.connectionId} is not null or ${t.name} is not null`),
]);

export const dnsCreatedRecord = pgTable("PublisherDnsRecord", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  connectionId: uuid().references(() => dnsConnection.id, { onDelete: "set null" }),
  connectionName: text().notNull(),
  zoneId: text().notNull(),
  zoneName: text().notNull(),
  providerRecordId: text().notNull(),
  type: text().notNull(),
  name: text().notNull(),
  content: text().notNull(),
  purpose: text().notNull(),
  planHash: text().notNull(),
  createdBy: text().notNull(),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("PublisherDnsRecord_object_unique").on(t.publisherId, t.zoneId, t.providerRecordId),
  index("PublisherDnsRecord_publisher_idx").on(t.publisherId, t.createdAt.desc()),
  check("PublisherDnsRecord_type_check", sql`${t.type} in ('CNAME', 'TXT')`),
]);

export const sendingTruckHealth = pgTable("SendingTruckHealth", {
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "cascade" }),
  scopeKind: text().$type<TruckScopeKind>().notNull(),
  scopeKey: text().default("").notNull(),
  state: text().$type<TruckCircuitState>().default("ok").notNull(),
  since: timestamp({ withTimezone: true, mode: "date" }).defaultNow().notNull(),
  deferUntil: timestamp({ withTimezone: true, mode: "date" }),
  openUntil: timestamp({ withTimezone: true, mode: "date" }),
  cooldownSeconds: integer().default(0).notNull(),
  consecutiveFaults: integer().default(0).notNull(),
  faultTimes: jsonb().$type<number[]>().default([]).notNull(),
  probeSendId: uuid(),
  probeStartedAt: timestamp({ withTimezone: true, mode: "date" }),
  lastFaultClass: text(),
  lastFaultCode: text(),
  lastFaultAt: timestamp({ withTimezone: true, mode: "date" }),
  lastInspectedAt: timestamp({ withTimezone: true, mode: "date" }),
  readiness: jsonb().$type<TruckReadiness>(),
  updatedAt: timestamp({ withTimezone: true, mode: "date" }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ columns: [t.accountId, t.scopeKind, t.scopeKey] }),
  check("SendingTruckHealth_scopeKind_check", sql`${t.scopeKind} in ('account', 'domain', 'pool', 'ip')`),
  check("SendingTruckHealth_state_check", sql`${t.state} in ('ok', 'degraded', 'open', 'half_open', 'suspended')`),
  check("SendingTruckHealth_account_scope_check", sql`${t.scopeKind} <> 'account' or ${t.scopeKey} = ''`),
]);

export const sendingConnection = pgTable("SendingConnection", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  accountId: uuid().notNull().unique().references(() => publisherSendgridAccount.id, { onDelete: "restrict" }),
  // Historical attribution only; deleting a newsletter never deletes credentials.
  newsletterId: uuid().references(() => newsletter.workspaceId, { onDelete: "set null" }),
  username: text().notNull(),
  administrativeEmail: text().notNull(),
  encryptedApiKey: encrypted(),
  apiKeyId: text(),
  revision: integer().default(1).notNull(),
  senderDomains: jsonb().$type<string[]>().default([]).notNull(),
  senderEmails: jsonb().$type<string[]>().default([]).notNull(),
  webhookKeys: jsonb().$type<{ key: string; validUntil?: string }[]>().default([]).notNull(),
  status: text().$type<"draft" | "provisioning" | "ready" | "error">().default("draft").notNull(),
  provisioning: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sendingIp = pgTable("SendingIp", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "restrict" }),
  // All account-local rows for one physical address share this budget identity.
  canonicalIpId: uuid().notNull().references((): AnyPgColumn => sendingIp.id, { onDelete: "restrict" }),
  address: text().notNull(),
  status: text().$type<"active" | "paused">().default("paused").notNull(),
  providerVerifiedAt: timestamp({ withTimezone: true, mode: "date" }),
  verifiedAccountRevision: integer(),
  hourlyLimit: integer().notNull(),
  dailyLimit: integer().notNull(),
  warmupStartedAt: timestamp({ withTimezone: true, mode: "date" }),
  warmupSchedule: jsonb().$type<{ afterDays: number; hourlyLimit: number; dailyLimit: number }[]>().default([]).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [unique().on(t.accountId, t.address), index().on(t.canonicalIpId)]);

export const sendingPool = pgTable("SendingPool", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "restrict" }),
  name: text().notNull(),
  providerPoolName: text().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [unique().on(t.accountId, t.name)]);

export const sendingPoolIp = pgTable("SendingPoolIp", {
  poolId: uuid().notNull().references(() => sendingPool.id, { onDelete: "cascade" }),
  ipId: uuid().notNull().references(() => sendingIp.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.poolId, t.ipId] })]);

export const sendingPoolBinding = pgTable("SendingPoolBinding", {
  id: uuid().primaryKey().defaultRandom(),
  connectionId: uuid().notNull().references(() => sendingConnection.id, { onDelete: "cascade" }),
  poolId: uuid().notNull().references(() => sendingPool.id, { onDelete: "cascade" }),
  providerPoolName: text().notNull(),
}, (t) => [unique().on(t.connectionId, t.poolId)]);

export type RoutingStickiness = "contact" | "none";
export const routingPolicy = pgTable("RoutingPolicy", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  scope: text().$type<"publisher" | "newsletter">().notNull(),
  newsletterId: uuid().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  revision: integer().default(1).notNull(),
  stickiness: text().$type<RoutingStickiness>(),
  maxTruckAttempts: integer(),
  breaker: jsonb().$type<BreakerOverrides>(),
  replaceInherited: boolean().default(false).notNull(),
  updatedBy: text().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("RoutingPolicy_publisher_unique").on(t.publisherId).where(sql`${t.scope} = 'publisher'`),
  uniqueIndex("RoutingPolicy_newsletter_unique").on(t.newsletterId).where(sql`${t.newsletterId} is not null`),
  check("RoutingPolicy_scope_check", sql`${t.scope} in ('publisher', 'newsletter') and ((${t.scope} = 'publisher') = (${t.newsletterId} is null))`),
  check("RoutingPolicy_stickiness_check", sql`${t.stickiness} is null or ${t.stickiness} in ('contact', 'none')`),
  check("RoutingPolicy_maxTruckAttempts_check", sql`${t.maxTruckAttempts} is null or ${t.maxTruckAttempts} between 1 and 10`),
]);

export const routingEntry = pgTable("RoutingEntry", {
  policyId: uuid().notNull().references(() => routingPolicy.id, { onDelete: "cascade" }),
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "restrict" }),
  laneKey: text().notNull(),
  laneMode: text().$type<"automatic" | "pool" | "ip">().notNull(),
  poolId: uuid().references(() => sendingPool.id, { onDelete: "restrict" }),
  ipId: uuid().references(() => sendingIp.id, { onDelete: "restrict" }),
  tier: integer(),
  weight: integer(),
  state: text().$type<"include" | "exclude">().default("include").notNull(),
}, (t) => [
  primaryKey({ columns: [t.policyId, t.accountId, t.laneKey] }),
  index("RoutingEntry_accountId_idx").on(t.accountId),
  check("RoutingEntry_state_check", sql`${t.state} in ('include', 'exclude')`),
  check("RoutingEntry_tier_check", sql`${t.tier} is null or ${t.tier} between 0 and 100`),
  check("RoutingEntry_weight_check", sql`${t.weight} is null or ${t.weight} between 1 and 1000`),
  check("RoutingEntry_lane_check", sql`(${t.laneMode} = 'automatic' and ${t.poolId} is null and ${t.ipId} is null and ${t.laneKey} = 'automatic') or (${t.laneMode} = 'pool' and ${t.poolId} is not null and ${t.ipId} is null and ${t.laneKey} = 'pool:' || ${t.poolId}::text) or (${t.laneMode} = 'ip' and ${t.ipId} is not null and ${t.poolId} is null and ${t.laneKey} = 'ip:' || ${t.ipId}::text)`),
]);

export const publisherSuppression = pgTable("PublisherSuppression", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  mailboxHash: text().notNull(),
  encryptedMailbox: encrypted().notNull(),
  reason: text().$type<"complaint" | "publisher_optout" | "manual" | "invalid_mailbox">().notNull(),
  sourceNewsletterId: uuid().references(() => newsletter.workspaceId, { onDelete: "set null" }),
  sourceEventId: text(),
  active: boolean().default(true).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [unique().on(t.publisherId, t.mailboxHash, t.reason)]);

export const newsletterSend = pgTable("NewsletterSend", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  accountId: uuid().references(() => publisherSendgridAccount.id, { onDelete: "restrict" }),
  accountRevision: integer(),
  selection: jsonb().$type<EspSelection>(),
  candidateIpIds: jsonb().$type<string[]>(),
  actualIp: text(),
  workspaceId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  connectionId: uuid().references(() => sendingConnection.id, { onDelete: "restrict" }),
  connectionRevision: integer(),
  ipId: uuid().references(() => sendingIp.id, { onDelete: "restrict" }),
  poolId: uuid().references(() => sendingPool.id, { onDelete: "restrict" }),
  routeVersion: integer(),
  logicalMessageId: text().notNull(),
  broadcastId: uuid().references(() => broadcast.id, { onDelete: "set null" }),
  journeyId: uuid().references(() => journey.id, { onDelete: "set null" }),
  userId: text().notNull(),
  mailboxHash: text().notNull(),
  senderDomain: text(),
  encryptedRecipient: encrypted(),
  encryptedPayload: encrypted(),
  encryptedCredential: encrypted(),
  openTrackingTokenHash: text(),
  encryptedOpenTrackingToken: encrypted(),
  openTrackingOrigin: text(),
  payloadHash: text().notNull(),
  state: text().$type<"queued" | "submitting" | "accepted" | "unknown" | "rejected" | "suppressed">().default("queued").notNull(),
  providerMessageId: text(),
  providerSmtpId: text(),
  error: text(),
  attempts: integer().default(0).notNull(),
  recipientCount: integer().default(1).notNull(),
  reservedAt: timestamp({ withTimezone: true, mode: "date" }),
  expiresAt: timestamp({ withTimezone: true, mode: "date" }).default(sql`now() + interval '24 hours'`).notNull(),
  erasedAt: timestamp({ withTimezone: true, mode: "date" }),
  acceptedEventAt: timestamp({ withTimezone: true, mode: "date" }),
  nextAttemptAt: createdAt(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  routingOverride: jsonb().$type<{ pin: EspSelection } | null>(),
}, (t) => [
  unique().on(t.workspaceId, t.logicalMessageId),
  uniqueIndex("NewsletterSend_openTrackingTokenHash_unique").on(t.openTrackingTokenHash).where(sql`${t.openTrackingTokenHash} is not null`),
  index().on(t.state, t.nextAttemptAt),
  index().on(t.workspaceId, t.userId),
  index().on(t.connectionId, t.providerMessageId),
  index().on(t.connectionId, t.providerSmtpId),
  index().on(t.workspaceId, t.broadcastId, t.state),
  index().on(t.workspaceId, t.journeyId, t.state),
  index("NewsletterSend_publisher_period_sender_idx").on(t.publisherId, t.createdAt, t.accountId, t.senderDomain),
  check("NewsletterSend_route_mirror_check", sql`(${t.accountId} is null) = (${t.connectionId} is null) and (${t.accountId} is null) = (${t.accountRevision} is null) and (${t.accountId} is null) = (${t.connectionRevision} is null) and (${t.accountId} is null) = (${t.selection} is null) and (${t.accountId} is null) = (${t.candidateIpIds} is null)`),
  check("NewsletterSend_route_state_check", sql`${t.state} not in ('submitting', 'accepted', 'unknown') or ${t.accountId} is not null`),
]);

export const newsletterSendAttempt = pgTable("NewsletterSendAttempt", {
  id: uuid().primaryKey().defaultRandom(),
  sendId: uuid().notNull().references(() => newsletterSend.id, { onDelete: "cascade" }),
  attemptNo: integer().notNull(),
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "restrict" }),
  connectionId: uuid().notNull().references(() => sendingConnection.id, { onDelete: "restrict" }),
  accountRevision: integer().notNull(),
  connectionRevision: integer().notNull(),
  provider: text().notNull(),
  lane: jsonb().$type<EspSelection>().notNull(),
  candidateIpIds: jsonb().$type<string[]>().notNull(),
  providerPoolName: text(),
  state: text().$type<"reserved" | "submitting" | "accepted" | "refused" | "rejected" | "unknown" | "released">().notNull(),
  failoverClass: text(),
  providerStatus: integer(),
  providerCode: text(),
  providerMessageId: text(),
  reservation: jsonb().$type<AttemptCharge[]>().default([]).notNull(),
  routeDecision: jsonb().$type<Record<string, unknown>>(),
  startedAt: createdAt(),
  endedAt: timestamp({ withTimezone: true, mode: "date" }),
  deferUntil: timestamp({ withTimezone: true, mode: "date" }),
}, (t) => [
  unique().on(t.sendId, t.attemptNo),
  index("NewsletterSendAttempt_accountId_idx").on(t.accountId),
  index("NewsletterSendAttempt_connectionId_idx").on(t.connectionId),
  index("NewsletterSendAttempt_account_started_idx").on(t.accountId, t.startedAt.desc()),
  index("NewsletterSendAttempt_account_accepted_idx").on(t.accountId, t.endedAt.desc()).where(sql`${t.state} = 'accepted'`),
  check("NewsletterSendAttempt_state_check", sql`${t.state} in ('reserved', 'submitting', 'accepted', 'refused', 'rejected', 'unknown', 'released')`),
]);

export const sendingIpBudget = pgTable("SendingIpBudget", {
  ipId: uuid().notNull().references(() => sendingIp.id, { onDelete: "cascade" }),
  windowStart: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  windowSeconds: integer().notNull(),
  reserved: integer().default(0).notNull(),
}, (t) => [primaryKey({ columns: [t.ipId, t.windowStart, t.windowSeconds] })]);

export const newsletterCapacityUsage = pgTable("NewsletterCapacityUsage", {
  newsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  ipId: uuid().notNull().references(() => sendingIp.id, { onDelete: "cascade" }),
  windowStart: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  windowSeconds: integer().notNull(),
  reserved: integer().default(0).notNull(),
}, (t) => [primaryKey({ columns: [t.newsletterId, t.ipId, t.windowStart, t.windowSeconds] })]);

export const sendingScopePolicy = pgTable("SendingScopePolicy", {
  accountId: uuid().notNull().references(() => publisherSendgridAccount.id, { onDelete: "cascade" }),
  scopeKind: text().$type<SendingScopeKind>().notNull(),
  scopeKey: text().default("").notNull(),
  status: text().$type<"active" | "paused">().default("paused").notNull(),
  hourlyLimit: integer().notNull(),
  dailyLimit: integer().notNull(),
  warmupStartedAt: timestamp({ withTimezone: true, mode: "date" }),
  warmupSchedule: jsonb().$type<{ afterDays: number; hourlyLimit: number; dailyLimit: number }[]>().default([]).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  primaryKey({ columns: [t.accountId, t.scopeKind, t.scopeKey] }),
  check("SendingScopePolicy_scopeKind_check", sql`${t.scopeKind} in ('account', 'domain')`),
  check("SendingScopePolicy_status_check", sql`${t.status} in ('active', 'paused')`),
  check("SendingScopePolicy_scopeKey_check", sql`(${t.scopeKind} = 'account' and ${t.scopeKey} = '') or (${t.scopeKind} = 'domain' and ${t.scopeKey} <> '')`),
  check("SendingScopePolicy_limits_check", sql`${t.hourlyLimit} >= 0 and ${t.dailyLimit} >= 0`),
]);

export const sendingScopeBudget = pgTable("SendingScopeBudget", {
  accountId: uuid().notNull(),
  scopeKind: text().$type<SendingScopeKind>().notNull(),
  scopeKey: text().default("").notNull(),
  windowStart: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  windowSeconds: integer().notNull(),
  reserved: integer().default(0).notNull(),
}, (t) => [
  primaryKey({ columns: [t.accountId, t.scopeKind, t.scopeKey, t.windowStart, t.windowSeconds] }),
  foreignKey({ name: "SendingScopeBudget_policy_fk", columns: [t.accountId, t.scopeKind, t.scopeKey], foreignColumns: [sendingScopePolicy.accountId, sendingScopePolicy.scopeKind, sendingScopePolicy.scopeKey] }).onDelete("cascade"),
  check("SendingScopeBudget_windowSeconds_check", sql`${t.windowSeconds} in (3600, 86400)`),
]);

export const newsletterScopeUsage = pgTable("NewsletterScopeUsage", {
  newsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  accountId: uuid().notNull(),
  scopeKind: text().$type<SendingScopeKind>().notNull(),
  scopeKey: text().default("").notNull(),
  windowStart: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  windowSeconds: integer().notNull(),
  reserved: integer().default(0).notNull(),
}, (t) => [
  primaryKey({ name: "NewsletterScopeUsage_pk", columns: [t.newsletterId, t.accountId, t.scopeKind, t.scopeKey, t.windowStart, t.windowSeconds] }),
  foreignKey({ name: "NewsletterScopeUsage_policy_fk", columns: [t.accountId, t.scopeKind, t.scopeKey], foreignColumns: [sendingScopePolicy.accountId, sendingScopePolicy.scopeKind, sendingScopePolicy.scopeKey] }).onDelete("cascade"),
]);

export const newsletterWebhookReceipt = pgTable("NewsletterWebhookReceipt", {
  id: uuid().primaryKey().defaultRandom(),
  connectionId: uuid().notNull().references(() => sendingConnection.id, { onDelete: "cascade" }),
  sendId: uuid().references(() => newsletterSend.id, { onDelete: "set null" }),
  eventId: text().notNull(),
  mailboxHash: text(),
  encryptedPayload: encrypted(),
  receivedAt: createdAt(),
  processedAt: timestamp({ withTimezone: true, mode: "date" }),
  attempts: integer().default(0).notNull(),
  negative: boolean().default(false).notNull(),
  nextAttemptAt: createdAt(),
  failedAt: timestamp({ withTimezone: true, mode: "date" }),
  lastErrorCode: text(),
  resolvedAt: timestamp({ withTimezone: true, mode: "date" }),
  resolution: text().$type<"released" | "suppressed" | "auto_released" | "auto_suppressed">(),
  resolvedBy: text(),
}, (t) => [unique().on(t.connectionId, t.eventId), index().on(t.nextAttemptAt), index().on(t.connectionId, t.mailboxHash), index("NewsletterWebhookReceipt_held_idx").on(t.connectionId, t.receivedAt).where(sql`${t.negative} and ${t.processedAt} is null and ${t.resolvedAt} is null`)]);

export const publisherAuditEvent = pgTable("PublisherAuditEvent", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  newsletterId: uuid().references(() => newsletter.workspaceId, { onDelete: "set null" }),
  actor: text().notNull(),
  action: text().notNull(),
  targetType: text().notNull(),
  targetId: text(),
  previous: jsonb().$type<Record<string, unknown>>(),
  next: jsonb().$type<Record<string, unknown>>(),
  createdAt: createdAt(),
}, (t) => [index("PublisherAuditEvent_publisherId_createdAt_idx").on(t.publisherId, t.createdAt.desc())]);

export const publicationAutomation = pgTable("PublicationAutomation", {
  id: uuid().primaryKey().defaultRandom(),
  publisherId: uuid().notNull().references(() => publisher.workspaceId, { onDelete: "cascade" }),
  name: text().notNull(),
  sourceNewsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  destinationNewsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  enabled: boolean().default(false).notNull(),
  definition: jsonb().$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: timestamp({ withTimezone: true, mode: "date" }),
});

export const publicationAutomationEvent = pgTable("PublicationAutomationEvent", {
  id: uuid().primaryKey().defaultRandom(),
  sourceNewsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  eventId: text().notNull(),
  sourceUserId: text(),
  encryptedEvent: encrypted().notNull(),
  createdAt: createdAt(),
  processedAt: timestamp({ withTimezone: true, mode: "date" }),
  attempts: integer().default(0).notNull(),
  nextAttemptAt: createdAt(),
}, (t) => [unique().on(t.sourceNewsletterId, t.eventId), index().on(t.nextAttemptAt), index().on(t.sourceNewsletterId, t.sourceUserId)]);

export const publicationAutomationAction = pgTable("PublicationAutomationAction", {
  id: uuid().primaryKey().defaultRandom(),
  ruleId: uuid().notNull().references(() => publicationAutomation.id, { onDelete: "cascade" }),
  sourceEventId: text().notNull(),
  sourceUserId: text().notNull(),
  destinationUserId: text(),
  dedupeKey: text().notNull(),
  disposition: text().$type<"pending" | "completed" | "blocked" | "error">().default("pending").notNull(),
  state: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
  error: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [unique().on(t.ruleId, t.dedupeKey)]);

export const newsletterErasure = pgTable("NewsletterErasure", {
  workspaceId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  userHash: text().notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.userHash] }), index("NewsletterErasure_userHash_idx").on(t.userHash)]);

export const publicationAutomationIdentity = pgTable("PublicationAutomationIdentity", {
  newsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  mailboxHash: text().notNull(),
  userId: text().notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.newsletterId, t.mailboxHash] })]);

export const newsletterSuppression = pgTable("NewsletterSuppression", {
  newsletterId: uuid().notNull().references(() => newsletter.workspaceId, { onDelete: "cascade" }),
  identityHash: text().notNull(),
  kind: text().$type<"mailbox" | "contact">().default("mailbox").notNull(),
  sourceEventId: text().notNull(),
  occurredAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  active: boolean().default(true).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.newsletterId, t.kind, t.identityHash] })]);
