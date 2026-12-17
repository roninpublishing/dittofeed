import { MailDataRequired } from "@sendgrid/mail";
import { SQL } from "drizzle-orm";
import type { ClickTrackingMode } from "isomorphic-lib/src/publications";

import { Db } from "../db";
import {
  AttemptCharge,
  EspProvider,
  newsletterSend,
  publisherSendgridAccount,
  sendingConnection,
  TruckReadiness,
} from "../db/publisherSchema";
import {
  BatchTrackData,
  EmailProviderType,
  EmailServiceProviderFailure,
  EmailServiceProviderSuccess,
  InternalEventType,
  MessageEmailSuccess,
  MessageSuccess,
} from "../types";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Send = typeof newsletterSend.$inferSelect;
export type SendingProviderKind = EspProvider;

export type AcceptedMessage = Extract<
  MessageSuccess,
  { type: InternalEventType.MessageSent }
>;
export interface AcceptedTemplate {
  type: InternalEventType.MessageSent;
  variant: Omit<MessageEmailSuccess, "provider">;
}

export type NeutralAddress = string | { email: string; name?: string };
export interface NeutralAttachment {
  content: string;
  filename: string;
  type?: string;
}
// neutral message
export interface NeutralMessage {
  from: NeutralAddress;
  to: NeutralAddress;
  subject?: string;
  html: string;
  replyTo?: NeutralAddress;
  headers?: Record<string, string>;
  attachments?: NeutralAttachment[];
}
export interface EnvelopeLane {
  providerPoolName?: string;
}

// stored v1
export interface EnvelopeV1 {
  mailData: MailDataRequired;
  success: AcceptedMessage;
  tags: Record<string, string>;
  recipients: string[];
  subscriptionGroupId?: string;
  providerPoolName?: string;
  region: "global" | "eu";
}
// stored v2
export interface EnvelopeV2 {
  version: 2;
  newsletterSendId: string;
  mailData: NeutralMessage;
  success: AcceptedTemplate;
  tags: Record<string, string>;
  recipients: string[];
  subscriptionGroupId?: string;
  alwaysSend?: true;
  lane?: EnvelopeLane;
  clickTracking?: ClickTrackingMode;
}
export type StoredEnvelope = EnvelopeV1 | EnvelopeV2;

// adapter input
export interface NeutralEnvelope extends EnvelopeV2 {
  legacy?: { mailData: MailDataRequired; region: "global" | "eu" };
}

export interface SendingTruck {
  account: typeof publisherSendgridAccount.$inferSelect;
  connection: typeof sendingConnection.$inferSelect;
}
export interface RequestContext {
  sendId: string;
  lane: EnvelopeLane;
  region: "global" | "eu";
  attemptId?: string;
  sandbox?: boolean;
}
export interface SendgridRequest {
  provider: "SendGrid";
  mailData: MailDataRequired;
  region: "global" | "eu";
}
// telnyx wire body
export interface TelnyxMessageBody {
  from: { email: string; name?: string };
  to: { email: string; name?: string }[];
  subject?: string;
  html_body: string;
  reply_to?: string;
  headers?: Record<string, string>;
  attachments?: { filename: string; content_type: string; content: string }[];
  metadata: Record<string, string>;
  tracking_settings: { open_tracking: false; click_tracking: boolean };
  sandbox_mode: boolean;
}
export interface TelnyxRequest {
  provider: "Telnyx";
  body: TelnyxMessageBody;
  idempotencyKey: string;
}
export type ProviderRequest = SendgridRequest | TelnyxRequest;

// recipient suppression reported by a provider
export interface ProviderSuppression {
  reason: string;
}
export interface OutcomeHints {
  code?: string;
  until?: Date;
}

export type SubmitOutcome =
  | {
      kind: "accepted";
      providerMessageId: string | null;
      sandbox?: boolean;
      reputationWarning?: boolean;
    }
  | ({ kind: "refused_truck"; status: number } & OutcomeHints)
  | ({
      kind: "refused_scope";
      status: number;
      scope?: "account" | "domain";
      suspended?: boolean;
    } & OutcomeHints)
  | ({ kind: "rate_limited"; status: number } & OutcomeHints)
  | {
      kind: "rejected_message";
      status: number;
      code?: string;
      suppressed?: ProviderSuppression[];
    }
  | {
      kind: "unknown";
      reason: "unexpected_response";
      providerMessageId: string | null;
    }
  | { kind: "unknown"; reason: "provider_status"; status?: number }
  | { kind: "unknown"; reason: "in_flight" }
  | { kind: "unknown"; reason: "idempotency_conflict" }
  | { kind: "unknown"; reason: "uncertain" };

export type ReconcileResult =
  | { kind: "accepted"; providerMessageId: string }
  | { kind: "absent" }
  | { kind: "unknown" };

export interface CapacityReservation {
  charges: AttemptCharge[];
  commit(tx: Tx): Promise<void>;
}
export interface CapacityScope {
  kind: "ip" | "policy";
  check(
    tx: Tx,
    now: Date,
    held: AttemptCharge[],
  ): Promise<CapacityReservation | null>;
}

// claimed route
export interface RoutedSend {
  publisherId: string;
  recipientCount: number;
  accountId: string;
  candidateIpIds: string[];
  fromDomain?: string | null;
  share?: { newsletterId: string; percent: number };
}

export interface WebhookSignatureInput {
  rawBody: Buffer;
  signature: string;
  timestamp: string;
  keys: { key: string; validUntil?: string }[];
  now?: number;
}
export type SettingsRisk =
  | "existing"
  | "account_wide"
  | "deliverability"
  | "delivery"
  | "domain_level";
export type SettingScalar = boolean | string | number | null;
export interface SettingsItemView {
  key: string;
  label: string;
  readOnly: boolean;
  values: Record<string, SettingScalar>;
  writable: string[];
  managed?: boolean;
}
export interface SettingsGroupView {
  key: string;
  risk: SettingsRisk;
  items: SettingsItemView[];
  warnings: string[];
  error?: string;
}
export interface SettingsMutation {
  group: string;
  item: string;
  changes: Record<string, boolean>;
}
// provider webhook subscription work for one scope
export interface WebhookAction {
  kind: "create" | "update";
  scope: string;
  objectId?: string;
  events: string[];
}
export type WebhookScopeState =
  | "ready"
  | "missing"
  | "foreign_incomplete"
  | "unverifiable";
export interface WebhookScopeView {
  scope: string;
  state: WebhookScopeState;
  managed: boolean;
  legacyReceiver: boolean;
}
export interface WebhookPlan {
  scopes: WebhookScopeView[];
  actions: WebhookAction[];
  untouched: { scope: string; reason: "foreign" }[];
  preconditions: { code: string; ok: boolean }[];
}
export interface WebhookManagement {
  plan(truck: SendingTruck, registered: ReadonlySet<string>): Promise<WebhookPlan>;
  apply(
    truck: SendingTruck,
    action: WebhookAction,
    onCreated: (objectId: string) => Promise<void>,
  ): Promise<{ objectId: string }>;
}
export interface SettingsDescriptor {
  groups: { key: string; risk: SettingsRisk }[];
  read(truck: SendingTruck): Promise<SettingsGroupView[]>;
  write(truck: SendingTruck, mutation: SettingsMutation): Promise<void>;
  webhooks: WebhookManagement;
}

// neutral view of one stored provider callback
export type NegativeReason =
  | "unsubscribe"
  | "group_unsubscribe"
  | "complaint"
  | "invalid_mailbox";
export type ConsentAction =
  | "unsubscribe"
  | "group_unsubscribe"
  | "group_resubscribe";
export type DomainChange = "verified" | "degraded" | "suspended";
export interface InboundClassification {
  scope: "message" | "domain";
  eventId: string;
  mailbox: string | null;
  occurredAt: Date;
  negative: NegativeReason | null;
  suppression: "complaint" | "invalid_mailbox" | null;
  consent: ConsentAction | null;
  acceptsSend: boolean;
  domain: { name: string; change: DomainChange } | null;
}
export interface InboundNormalizeInput {
  payload: Record<string, unknown>;
  send: Send;
  tags: Record<string, string>;
  eventId: string;
  actualIp?: string | null;
}
export interface SendingInbound {
  verify(input: WebhookSignatureInput): boolean;
  // validated callback payloads of one verified body
  parse(rawBody: Buffer): Record<string, unknown>[];
  classify(payload: Record<string, unknown>): InboundClassification;
  // send identity predicate for a callback
  correlation(payload: Record<string, unknown>): SQL | undefined;
  // provider id of the callback disagrees with the stored send
  mismatch(send: Send, payload: Record<string, unknown>): boolean;
  // columns learned from a correlated callback
  observed(payload: Record<string, unknown>): Partial<Send>;
  normalize(input: InboundNormalizeInput): BatchTrackData | null;
  // delivery time in ms from stored evidence, null when not a delivery
  deliveredAt(raw: string, send: Send): number | null;
}

export interface SendingAdapter<Req extends ProviderRequest = ProviderRequest> {
  kind: SendingProviderKind;
  eventProvider: (typeof EmailProviderType)[keyof typeof EmailProviderType];
  capabilities: {
    automatic: boolean;
    pool: boolean;
    ip: boolean;
    idempotency: "none" | "key_24h";
    lookupByMetadata: boolean;
    domainAuthentication: boolean;
    webhookManagement: "api" | "manual_only";
  };
  canSend(
    envelope: NeutralEnvelope,
    truck: SendingTruck,
  ): { ok: true } | { ok: false; reason: string };
  buildRequest(envelope: NeutralEnvelope, ctx: RequestContext): Req;
  submit(input: { credential: string; request: Req }): Promise<SubmitOutcome>;
  reconcile?(input: {
    credential: string;
    attemptId: string;
    sendId: string;
  }): Promise<ReconcileResult>;
  acceptedProvider(
    providerMessageId: string | null,
  ): EmailServiceProviderSuccess;
  failure(status: number, body: string): EmailServiceProviderFailure;
  capacityScopes(
    row: RoutedSend,
    truck: SendingTruck,
    now: Date,
  ): CapacityScope[];
  inbound: SendingInbound;
  settings: SettingsDescriptor;
  inspect(truck: SendingTruck): Promise<TruckReadiness>;
}
