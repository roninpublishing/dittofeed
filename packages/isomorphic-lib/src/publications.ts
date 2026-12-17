import { Static, Type } from "@sinclair/typebox";

const Id = Type.String({ format: "uuid" });
const Mailbox = Type.String({ format: "email", maxLength: 320 });
const FieldSource = Type.Union([Type.Literal("traits"), Type.Literal("event")]);
const FieldPath = Type.String({ minLength: 1, maxLength: 512 });

export const PublicationAutomationConditionOperator = Type.Union([
  Type.Literal("equals"), Type.Literal("notEquals"),
  Type.Literal("exists"), Type.Literal("notExists"),
  Type.Literal("contains"), Type.Literal("notContains"),
  Type.Literal("startsWith"), Type.Literal("endsWith"),
  Type.Literal("in"), Type.Literal("notIn"),
  Type.Literal("greaterThan"), Type.Literal("greaterThanOrEqual"),
  Type.Literal("lessThan"), Type.Literal("lessThanOrEqual"),
  Type.Literal("before"), Type.Literal("after"),
]);
export type PublicationAutomationConditionOperator = Static<typeof PublicationAutomationConditionOperator>;
export const PublicationAutomationConditionOperatorLabels: Record<PublicationAutomationConditionOperator, string> = {
  equals: "Equals", notEquals: "Does not equal",
  exists: "Exists", notExists: "Does not exist",
  contains: "Contains", notContains: "Does not contain",
  startsWith: "Starts with", endsWith: "Ends with",
  in: "Is one of", notIn: "Is not one of",
  greaterThan: "Greater than", greaterThanOrEqual: "Greater than or equal",
  lessThan: "Less than", lessThanOrEqual: "Less than or equal",
  before: "Before", after: "After",
};

// Register one recursive schema for HTTP, OpenAPI and shared value validation.
export const PublicationAutomationConditionValue = Type.Recursive((Self) => Type.Union([
  Type.Null(), Type.Boolean(), Type.Number(), Type.String(),
  Type.Array(Self), Type.Record(Type.String(), Self),
]), { $id: "PublicationAutomationConditionValue" });
const ConditionField = { source: FieldSource, path: FieldPath };
// No coercion: string containment is literal/case-sensitive; array containment and
// membership use structural JSON equality (object key order ignored, array order significant).
export const PublicationAutomationCondition = Type.Union([
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("equals"), Type.Literal("notEquals")]),
    value: Type.Ref(PublicationAutomationConditionValue),
  }, { additionalProperties: false }),
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("exists"), Type.Literal("notExists")]),
    // Historical exists definitions may carry an ignored JSON value.
    value: Type.Optional(Type.Ref(PublicationAutomationConditionValue)),
  }, { additionalProperties: false }),
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("contains"), Type.Literal("notContains")]),
    value: Type.Ref(PublicationAutomationConditionValue),
  }, { additionalProperties: false }),
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("startsWith"), Type.Literal("endsWith")]),
    value: Type.String(),
  }, { additionalProperties: false }),
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("in"), Type.Literal("notIn")]),
    value: Type.Array(Type.Ref(PublicationAutomationConditionValue), { minItems: 1, maxItems: 100 }),
  }, { additionalProperties: false }),
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("greaterThan"), Type.Literal("greaterThanOrEqual"), Type.Literal("lessThan"), Type.Literal("lessThanOrEqual")]),
    value: Type.Number(),
  }, { additionalProperties: false }),
  Type.Object({
    ...ConditionField,
    operator: Type.Union([Type.Literal("before"), Type.Literal("after")]),
    value: Type.String({ maxLength: 128, pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$" }),
  }, { additionalProperties: false }),
]);
export type PublicationAutomationCondition = Static<typeof PublicationAutomationCondition>;

/** Deliberate cross-publication coordination, never implicit profile synchronization. */
export const PublicationAutomationDefinition = Type.Object({
  source: Type.Object({
    eventType: Type.Union(["identify", "track", "page", "screen", "group"].map((value) => Type.Literal(value))),
    event: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    link: Type.Optional(Type.Object({ path: FieldPath, equals: Type.String({ minLength: 1, maxLength: 8192 }) }, { additionalProperties: false })),
    conditionMatch: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("any")])),
    conditions: Type.Optional(Type.Array(PublicationAutomationCondition, { maxItems: 32 })),
  }, { additionalProperties: false }),
  destination: Type.Object({
    match: Type.Object({ field: Type.Literal("email"), source: FieldSource, path: FieldPath }, { additionalProperties: false }),
    createIfMissing: Type.Boolean(),
    fieldMappings: Type.Optional(Type.Array(Type.Object({
      source: FieldSource,
      path: FieldPath,
      destination: FieldPath,
      overwrite: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }), { maxItems: 64 })),
    subscribe: Type.Boolean(),
    // Equivalent to uuid.validate; works in HTTP and TypeBox without global formats.
    welcomeJourneyId: Type.Optional(Type.String({
      pattern: "^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000)$",
    })),
  }, { additionalProperties: false }),
  oncePerSubscriber: Type.Optional(Type.Boolean({ default: true })),
  consent: Type.Optional(Type.Object({
    type: Type.Literal("explicit"),
    source: Type.Literal("event"),
    path: FieldPath,
    equals: Type.Literal(true),
    authorization: Type.String({ minLength: 1, maxLength: 2048 }),
    allowResubscribe: Type.Boolean(),
  }, { additionalProperties: false })),
  editorLayout: Type.Optional(Type.Object({
    nodePositions: Type.Record(
      Type.String({ pattern: "^(?!(?:constructor|prototype)$)[a-zA-Z][a-zA-Z0-9_-]{0,63}$" }),
      Type.Object({ x: Type.Number(), y: Type.Number() }, { additionalProperties: false }),
      { maxProperties: 100, additionalProperties: false },
    ),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type PublicationAutomationDefinition = Static<typeof PublicationAutomationDefinition>;

export const PublisherQuery = Type.Object({ workspaceId: Id }, { additionalProperties: false });
export const PublicationResponse = Type.Object({ data: Type.Unknown() });
export const PublicationErrorResponse = Type.Object({ code: Type.Optional(Type.String()), message: Type.String() });
export const CreatePublisherRequest = Type.Object(
  {
    workspaceId: Id,
    name: Type.String({ minLength: 1, maxLength: 256 }),
    createNewWorkspace: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export const CreateNewsletterRequest = Type.Object({ workspaceId: Id, name: Type.String({ minLength: 1, maxLength: 256 }), slug: Type.String({ pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 48 }) }, { additionalProperties: false });
export const AdoptNewsletterRequest = Type.Object({ workspaceId: Id, newsletterId: Id, slug: Type.String({ pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 48 }) }, { additionalProperties: false });
export const PublicationSearchRequest = Type.Object({
  workspaceId: Id,
  newsletterIds: Type.Optional(Type.Array(Id, { maxItems: 100, uniqueItems: true })),
  searchTerm: Type.Optional(Type.String({ maxLength: 512 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000, default: 0 })),
}, { additionalProperties: false });
export const PublicationContactOperationRequest = Type.Object({
  workspaceId: Id,
  newsletterIds: Type.Array(Id, { minItems: 1, maxItems: 100, uniqueItems: true }),
  userIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 1000 })),
  contacts: Type.Optional(Type.Array(Type.Object({ newsletterId: Id, userId: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }), { minItems: 1, maxItems: 1000 })),
  operation: Type.Union([Type.Literal("subscribe"), Type.Literal("unsubscribe")]),
  consent: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
}, { additionalProperties: false });
// Runtime Value.Check and HTTP AJV must validate this nested send snapshot alike.
const SelectionId = Type.String({ pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" });
export const EspSelection = Type.Union([
  // Declare every mode's keys so AJV's removeAdditional cannot delete valid IDs
  // while considering another union branch; wrong-mode keys remain forbidden.
  Type.Object({ accountId: SelectionId, mode: Type.Literal("automatic"), poolId: Type.Optional(Type.Never()), ipId: Type.Optional(Type.Never()) }, { additionalProperties: false }),
  Type.Object({ accountId: SelectionId, mode: Type.Literal("pool"), poolId: SelectionId, ipId: Type.Optional(Type.Never()) }, { additionalProperties: false }),
  Type.Object({ accountId: SelectionId, mode: Type.Literal("ip"), ipId: SelectionId, poolId: Type.Optional(Type.Never()) }, { additionalProperties: false }),
]);
export type EspSelection = Static<typeof EspSelection>;
// every key declared in both branches
export const ConfigureSendgridAccountRequest = Type.Object({
  workspaceId: Id, id: Type.Optional(Id), name: Type.String({ minLength: 1, maxLength: 256 }), provider: Type.Literal("SendGrid"),
  managementApiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512, writeOnly: true })),
  apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512, writeOnly: true })),
  username: Type.Optional(Type.String({ maxLength: 64, pattern: "^[a-zA-Z0-9_-]*$" })),
  region: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("eu")])),
  callbackBaseUrl: Type.Optional(Type.String({ format: "uri", maxLength: 2048 })),
  senderDomains: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { maxItems: 100 })),
  senderEmails: Type.Optional(Type.Array(Mailbox, { maxItems: 100 })),
  webhookPublicKey: Type.Optional(Type.Never()),
  sandboxMode: Type.Optional(Type.Never()),
  trialAccount: Type.Optional(Type.Never()),
}, { additionalProperties: false });
export const ConfigureTelnyxAccountRequest = Type.Object({
  workspaceId: Id, id: Type.Optional(Id), name: Type.String({ minLength: 1, maxLength: 256 }), provider: Type.Literal("Telnyx"),
  managementApiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512, writeOnly: true })),
  apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512, writeOnly: true })),
  webhookPublicKey: Type.Optional(Type.String({ minLength: 44, maxLength: 44, pattern: "^[A-Za-z0-9+/]{43}=$", writeOnly: true })),
  sandboxMode: Type.Optional(Type.Boolean()),
  trialAccount: Type.Optional(Type.Boolean()),
  callbackBaseUrl: Type.Optional(Type.String({ format: "uri", maxLength: 2048 })),
  senderDomains: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { maxItems: 100 })),
  senderEmails: Type.Optional(Type.Array(Mailbox, { maxItems: 100 })),
  username: Type.Optional(Type.Never()),
  region: Type.Optional(Type.Never()),
}, { additionalProperties: false });
export const ConfigureEspAccountRequest = Type.Union([ConfigureSendgridAccountRequest, ConfigureTelnyxAccountRequest]);
export const ConnectionOperationRequest = Type.Object({ workspaceId: Id, connectionId: Id }, { additionalProperties: false });
export const InspectSendgridAccountRequest = Type.Object({ workspaceId: Id, accountId: Id }, { additionalProperties: false });
export const NewsletterDefaultSenderQuery = Type.Object({ workspaceId: Id, newsletterId: Id }, { additionalProperties: false });
export const NewsletterDefaultSenderRequest = Type.Object({ workspaceId: Id, newsletterId: Id, sender: Type.Union([Type.String({ maxLength: 320 }), Type.Null()]) }, { additionalProperties: false });
// routing contracts
export const RoutingLane = Type.Union([
  Type.Object({ mode: Type.Literal("automatic"), poolId: Type.Optional(Type.Never()), ipId: Type.Optional(Type.Never()) }, { additionalProperties: false }),
  Type.Object({ mode: Type.Literal("pool"), poolId: SelectionId, ipId: Type.Optional(Type.Never()) }, { additionalProperties: false }),
  Type.Object({ mode: Type.Literal("ip"), ipId: SelectionId, poolId: Type.Optional(Type.Never()) }, { additionalProperties: false }),
]);
export type RoutingLane = Static<typeof RoutingLane>;
export const RoutingEntryRequest = Type.Object({
  accountId: SelectionId,
  lane: RoutingLane,
  tier: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
  weight: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  state: Type.Optional(Type.Union([Type.Literal("include"), Type.Literal("exclude")])),
}, { additionalProperties: false });
export type RoutingEntryRequest = Static<typeof RoutingEntryRequest>;
export const RoutingStickiness = Type.Union([Type.Literal("contact"), Type.Literal("none")]);
export const BreakerSettingsRequest = Type.Object({
  faultThreshold: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  faultWindowSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 86400 })),
  cooldownSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 86400 })),
  maxCooldownSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 86400 })),
  readinessTtlSeconds: Type.Optional(Type.Integer({ minimum: 30, maximum: 86400 })),
  shortDeferSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  refusalDeferSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400 })),
}, { additionalProperties: false });
export const RoutingPolicyRequest = Type.Object({
  workspaceId: Id,
  newsletterId: Type.Optional(Id),
  replaceInherited: Type.Optional(Type.Boolean()),
  stickiness: Type.Optional(RoutingStickiness),
  maxTruckAttempts: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  breaker: Type.Optional(BreakerSettingsRequest),
  entries: Type.Array(RoutingEntryRequest, { maxItems: 50 }),
}, { additionalProperties: false });
export const RoutingQuery = Type.Object({ workspaceId: Id, newsletterId: Type.Optional(Id) }, { additionalProperties: false });
export const RoutingPreviewRequest = Type.Object({
  workspaceId: Id,
  newsletterId: Id,
  mailbox: Type.Optional(Mailbox),
  mailboxHash: Type.Optional(Type.String({ pattern: "^[0-9a-fA-F]{64}$" })),
  senderDomain: Type.Optional(Type.String({ minLength: 1, maxLength: 253 })),
}, { additionalProperties: false });
export const RoutingFairnessRequest = Type.Object({
  workspaceId: Id,
  newsletterId: Type.Optional(Id),
  enabled: Type.Optional(Type.Boolean()),
  share: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
}, { additionalProperties: false });
export const FleetQuery = PublisherQuery;
export const DomainMatrixQuery = PublisherQuery;
export const RoutingEligibilityQuery = Type.Object({ workspaceId: Id, newsletterId: Id, senderDomain: Type.Optional(Type.String({ minLength: 1, maxLength: 253 })) }, { additionalProperties: false });
export const TruckStateRequest = Type.Object({
  workspaceId: Id,
  accountId: Id,
  state: Type.Union([Type.Literal("active"), Type.Literal("paused"), Type.Literal("draining"), Type.Literal("retired")]),
  reason: Type.Optional(Type.String({ maxLength: 200 })),
}, { additionalProperties: false });
export const FleetStateRequest = Type.Object({
  workspaceId: Id,
  action: Type.Union([Type.Literal("pause_all"), Type.Literal("resume_all")]),
  reason: Type.Optional(Type.String({ maxLength: 200 })),
}, { additionalProperties: false });
export const CapacityScopesQuery = Type.Object({ workspaceId: Id, accountId: Type.Optional(Id) }, { additionalProperties: false });
export const CapacityScopePolicyRequest = Type.Object({
  workspaceId: Id,
  accountId: Id,
  scopeKind: Type.Union([Type.Literal("account"), Type.Literal("domain")]),
  scopeKey: Type.Optional(Type.String({ minLength: 1, maxLength: 253 })),
  status: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("paused")])),
  hourlyLimit: Type.Integer({ minimum: 1, maximum: 100000000 }),
  dailyLimit: Type.Integer({ minimum: 1, maximum: 1000000000 }),
  warmupStartedAt: Type.Optional(Type.Union([Type.Null(), Type.String({ format: "date-time" })])),
  warmupSchedule: Type.Optional(Type.Array(Type.Object({ afterDays: Type.Integer({ minimum: 0 }), hourlyLimit: Type.Integer({ minimum: 1 }), dailyLimit: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }), { maxItems: 366 })),
}, { additionalProperties: false });
export const CapacityScopeDeleteQuery = Type.Object({
  workspaceId: Id,
  accountId: Id,
  scopeKind: Type.Union([Type.Literal("account"), Type.Literal("domain")]),
  scopeKey: Type.Optional(Type.String({ minLength: 1, maxLength: 253 })),
}, { additionalProperties: false });
// provider settings, gated provider writes, webhook mode
export const ProviderSettingsQuery = Type.Object({ workspaceId: Id, accountId: Id }, { additionalProperties: false });
export const ProviderSettingChange = Type.Object({
  group: Type.String({ minLength: 1, maxLength: 64 }),
  item: Type.String({ minLength: 1, maxLength: 128 }),
  field: Type.String({ minLength: 1, maxLength: 64 }),
  value: Type.Boolean(),
}, { additionalProperties: false });
export const ProviderSettingsPlanRequest = Type.Object({
  workspaceId: Id,
  accountId: Id,
  changes: Type.Array(ProviderSettingChange, { minItems: 1, maxItems: 50 }),
}, { additionalProperties: false });
export const ProviderSettingsApplyRequest = Type.Object({
  workspaceId: Id,
  accountId: Id,
  changes: Type.Array(ProviderSettingChange, { minItems: 1, maxItems: 50 }),
  confirm: Type.Literal(true),
  planHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
}, { additionalProperties: false });
export const ProviderWritesRequest = Type.Object({
  workspaceId: Id,
  accountId: Id,
  enabled: Type.Boolean(),
  confirm: Type.Literal(true),
}, { additionalProperties: false });
export const WebhookModeValue = Type.Union([Type.Literal("manual"), Type.Literal("automatic")]);
export const WebhookModePlanRequest = Type.Object({ workspaceId: Id, accountId: Id, mode: WebhookModeValue }, { additionalProperties: false });
export const WebhookModeRequest = Type.Object({
  workspaceId: Id,
  accountId: Id,
  mode: WebhookModeValue,
  confirm: Type.Literal(true),
  planHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
}, { additionalProperties: false });
export const PublisherSettingsQuery = PublisherQuery;
export const PublisherSettingsRequest = Type.Object({
  workspaceId: Id,
  managerProviderWrites: Type.Boolean(),
  confirm: Type.Literal(true),
}, { additionalProperties: false });
// DNS publishing
export const DNS_CONNECTION_NAME = { minLength: 1, maxLength: 64 } as const;
const DnsConnectionName = Type.String({ ...DNS_CONNECTION_NAME, pattern: "^\\S(?:.*\\S)?$" });
const DnsAccountId = Type.String({ pattern: "^[a-f0-9]{32}$" });
export const DnsTarget = Type.Object({
  source: Type.Union([Type.Literal("domain"), Type.Literal("tracking"), Type.Literal("esp_account")]),
  domain: Type.String({ minLength: 3, maxLength: 253 }),
  newsletterId: Type.Optional(Id),
  accountId: Type.Optional(Id),
}, { additionalProperties: false });
export const DnsConnectionsQuery = PublisherQuery;
export const DnsConnectionRequest = Type.Object({
  workspaceId: Id,
  name: DnsConnectionName,
  token: Type.String({ minLength: 20, maxLength: 512 }),
  accountId: Type.Optional(DnsAccountId),
}, { additionalProperties: false });
export const DnsConnectionUpdateRequest = Type.Object({
  workspaceId: Id,
  connectionId: Id,
  name: Type.Optional(DnsConnectionName),
  accountId: Type.Optional(DnsAccountId),
  token: Type.Optional(Type.String({ minLength: 20, maxLength: 512 })),
}, { additionalProperties: false });
export const DnsConnectionTestRequest = Type.Object({ workspaceId: Id, connectionId: Id }, { additionalProperties: false });
export const DnsConnectionDisconnectRequest = Type.Object({ workspaceId: Id, connectionId: Id, confirm: Type.Literal(true) }, { additionalProperties: false });
export const DnsOauthStartRequest = Type.Object({
  workspaceId: Id,
  name: Type.Optional(DnsConnectionName),
  connectionId: Type.Optional(Id),
  returnTo: Type.Optional(Type.String({ maxLength: 512 })),
}, { additionalProperties: false });
export const DnsPlanRequest = Type.Object({ workspaceId: Id, target: DnsTarget, connectionId: Type.Optional(Id) }, { additionalProperties: false });
export const DnsApplyRequest = Type.Object({
  workspaceId: Id,
  target: DnsTarget,
  connectionId: Type.Optional(Id),
  confirm: Type.Literal(true),
  planHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
}, { additionalProperties: false });
export const DnsRecordsQuery = Type.Object({ workspaceId: Id, connectionId: Type.Optional(Id) }, { additionalProperties: false });
export const DnsOauthCallbackQuery = Type.Object({
  code: Type.Optional(Type.String({ maxLength: 2048 })),
  state: Type.Optional(Type.String({ maxLength: 256 })),
  error: Type.Optional(Type.String({ maxLength: 256 })),
  error_description: Type.Optional(Type.String({ maxLength: 1024 })),
}, { additionalProperties: true });
export const SendingOptionsQuery = PublisherQuery;
export const DeliveryHealthQuery = Type.Object({ workspaceId: Id, accountId: Type.Optional(Id), periodStart: Type.Optional(Type.String({ format: "date-time" })), periodEnd: Type.Optional(Type.String({ format: "date-time" })), includeTrucks: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
export const SendgridDomainRequest = Type.Object({
  workspaceId: Id, connectionId: Id, domain: Type.String({ minLength: 1, maxLength: 253 }),
  subdomain: Type.Optional(Type.String({ minLength: 1, maxLength: 253 })), validate: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export const SendgridSenderRequest = Type.Object({
  workspaceId: Id, connectionId: Id, nickname: Type.String({ minLength: 1, maxLength: 256 }), fromEmail: Mailbox, replyTo: Mailbox,
  fromName: Type.Optional(Type.String({ maxLength: 256 })), address: Type.Optional(Type.String({ maxLength: 256 })),
  city: Type.Optional(Type.String({ maxLength: 128 })), state: Type.Optional(Type.String({ maxLength: 128 })),
  zip: Type.Optional(Type.String({ maxLength: 32 })), country: Type.Optional(Type.String({ maxLength: 128 })),
  sendVerificationEmail: Type.Literal(true),
}, { additionalProperties: false });
export const SendingIpRequest = Type.Object({
  workspaceId: Id, id: Type.Optional(Id), accountId: Type.Optional(Id), address: Type.String({ minLength: 3, maxLength: 45 }),
  status: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("paused")])),
  hourlyLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000000 })), dailyLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000000000 })),
  warmupStartedAt: Type.Optional(Type.Union([Type.String({ format: "date-time" }), Type.Null()])),
  warmupSchedule: Type.Optional(Type.Array(Type.Object({ afterDays: Type.Integer({ minimum: 0 }), hourlyLimit: Type.Integer({ minimum: 1 }), dailyLimit: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }), { maxItems: 366 })),
}, { additionalProperties: false });
export const SendingPoolRequest = Type.Object({ workspaceId: Id, id: Type.Optional(Id), accountId: Type.Optional(Id), name: Type.String({ minLength: 1, maxLength: 64 }), providerPoolName: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), ipIds: Type.Array(Id, { maxItems: 100, uniqueItems: true }) }, { additionalProperties: false });
export const PoolBindingRequest = Type.Object({ workspaceId: Id, connectionId: Id, poolId: Id, providerPoolName: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false });
export const ReassignSendgridIpsRequest = Type.Object({ workspaceId: Id, connectionId: Id, ipIds: Type.Array(Id, { minItems: 1, maxItems: 100, uniqueItems: true }), confirm: Type.Literal(true) }, { additionalProperties: false });
export const PublisherSuppressionRequest = Type.Object({
  workspaceId: Id, email: Mailbox,
  reason: Type.Union([Type.Literal("complaint"), Type.Literal("publisher_optout"), Type.Literal("manual"), Type.Literal("invalid_mailbox")]),
  sourceNewsletterId: Type.Optional(Id), sourceEventId: Type.Optional(Type.String({ maxLength: 512 })),
}, { additionalProperties: false });
export const DeactivatePublisherSuppressionRequest = Type.Object({ workspaceId: Id, suppressionId: Id }, { additionalProperties: false });
export const PublicationAutomationRequest = Type.Object({
  workspaceId: Id, id: Type.Optional(Id), name: Type.String({ minLength: 1, maxLength: 256 }),
  sourceNewsletterId: Id, destinationNewsletterId: Id, enabled: Type.Boolean(), definition: PublicationAutomationDefinition,
}, { additionalProperties: false });
export const DeletePublicationAutomationRequest = Type.Object({ workspaceId: Id, id: Id }, { additionalProperties: false });
export const PublicationHistoryQuery = Type.Object({ workspaceId: Id, newsletterId: Type.Optional(Id), accountId: Type.Optional(Id), ruleId: Type.Optional(Id), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })), offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000, default: 0 })) }, { additionalProperties: false });

export const NewsletterTrackingQuery = Type.Object({
  workspaceId: Id, newsletterId: Type.Optional(Id),
}, { additionalProperties: false });
export const NewsletterTrackingOperationRequest = Type.Object({
  workspaceId: Id, newsletterId: Id,
}, { additionalProperties: false });
export const ConfigureNewsletterTrackingRequest = Type.Object({
  workspaceId: Id, newsletterId: Id, domain: Type.String({ minLength: 1, maxLength: 253 }),
}, { additionalProperties: false });
export const NewsletterTrackingDnsRecord = Type.Object({
  type: Type.Union([Type.Literal("CNAME"), Type.Literal("TXT")]),
  name: Type.String({ maxLength: 253 }), value: Type.String({ maxLength: 2048 }),
}, { additionalProperties: false });
export const NewsletterTrackingDomain = Type.Object({
  id: Id, newsletterId: Id, domain: Type.String(), hostname: Type.String(),
  isCurrent: Type.Boolean(), status: Type.Union([Type.Literal("pending"), Type.Literal("active")]),
  cloudflareStatus: Type.Union([Type.String(), Type.Null()]),
  sslStatus: Type.Union([Type.String(), Type.Null()]), cnameVerified: Type.Boolean(),
  dnsRecords: Type.Array(NewsletterTrackingDnsRecord, { maxItems: 20 }),
  lastCheckedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  verifiedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  createdAt: Type.String({ format: "date-time" }), updatedAt: Type.String({ format: "date-time" }),
}, { additionalProperties: false });
export const NewsletterTrackingResponse = Type.Object({
  data: Type.Object({
    domains: Type.Array(NewsletterTrackingDomain),
    cnameTarget: Type.Union([Type.String(), Type.Null()]),
    provisioningEnabled: Type.Boolean(), configured: Type.Boolean(),
  }, { additionalProperties: false }),
});
export type NewsletterTrackingDomain = Static<typeof NewsletterTrackingDomain>;
export type NewsletterTrackingResponse = Static<typeof NewsletterTrackingResponse>;

export const PublisherSuppressionQuery = Type.Object({
  workspaceId: Id,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000000, default: 0 })),
}, { additionalProperties: false });
export const PublisherSuppressionSearchRequest = Type.Object({
  workspaceId: Id,
  email: Mailbox,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000000, default: 0 })),
}, { additionalProperties: false });

// held mailboxes
export const HELD_MAILBOX_MIN_HOURS = 1;
export const HELD_MAILBOX_MAX_HOURS = 720;
export const HELD_MAILBOX_DEFAULT_HOURS = 24;
export const HeldMailboxMode = Type.Union([Type.Literal("off"), Type.Literal("suppress"), Type.Literal("release")]);
export type HeldMailboxMode = Static<typeof HeldMailboxMode>;
const HeldMailboxHours = Type.Integer({ minimum: HELD_MAILBOX_MIN_HOURS, maximum: HELD_MAILBOX_MAX_HOURS });
export const HeldMailboxQuery = Type.Object({
  workspaceId: Id,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000000, default: 0 })),
}, { additionalProperties: false });
export const HeldMailboxActionRequest = Type.Object({ workspaceId: Id, receiptId: Id }, { additionalProperties: false });
export const HeldMailboxSettingsRequest = Type.Object({
  workspaceId: Id, newsletterId: Type.Optional(Id),
  mode: Type.Union([HeldMailboxMode, Type.Null()]),
  afterHours: Type.Union([HeldMailboxHours, Type.Null()]),
}, { additionalProperties: false });

// click tracking
export const CLICK_TRACKING_MODES = ["off", "provider"] as const;
export type ClickTrackingMode = (typeof CLICK_TRACKING_MODES)[number];
export const ClickTrackingModeSchema = Type.Union(CLICK_TRACKING_MODES.map((mode) => Type.Literal(mode)));
export const ClickTrackingSettingsRequest = Type.Object({
  workspaceId: Id, newsletterId: Type.Optional(Id),
  mode: Type.Union([ClickTrackingModeSchema, Type.Null()]),
}, { additionalProperties: false });

// publisher history
export const PublisherHistoryQuery = Type.Object({
  workspaceId: Id,
  newsletterId: Type.Optional(Id),
  action: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9_.]{0,63}$" })),
  before: Type.Optional(Type.String({ pattern: "^[0-9T:.Z-]{20,30}\\|[0-9a-fA-F-]{36}$" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
}, { additionalProperties: false });
