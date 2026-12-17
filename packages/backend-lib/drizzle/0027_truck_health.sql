-- truck operator state
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "operatorState" text DEFAULT 'active' NOT NULL;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "stateReason" text;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "stateChangedAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "stateChangedBy" text;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "pausedByFleet" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD CONSTRAINT "PublisherSendgridAccount_operatorState_check" CHECK ("operatorState" IN ('active', 'paused', 'draining', 'retired'));
--> statement-breakpoint
-- policy breaker overrides
ALTER TABLE "RoutingPolicy" ADD COLUMN "breaker" jsonb;
--> statement-breakpoint
-- truck health
CREATE TABLE "SendingTruckHealth" (
	"accountId" uuid NOT NULL,
	"scopeKind" text NOT NULL,
	"scopeKey" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"deferUntil" timestamp with time zone,
	"openUntil" timestamp with time zone,
	"cooldownSeconds" integer DEFAULT 0 NOT NULL,
	"consecutiveFaults" integer DEFAULT 0 NOT NULL,
	"faultTimes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"probeSendId" uuid,
	"probeStartedAt" timestamp with time zone,
	"lastFaultClass" text,
	"lastFaultCode" text,
	"lastFaultAt" timestamp with time zone,
	"lastInspectedAt" timestamp with time zone,
	"readiness" jsonb,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "SendingTruckHealth_accountId_scopeKind_scopeKey_pk" PRIMARY KEY("accountId","scopeKind","scopeKey"),
	CONSTRAINT "SendingTruckHealth_scopeKind_check" CHECK ("scopeKind" IN ('account', 'domain', 'pool', 'ip')),
	CONSTRAINT "SendingTruckHealth_state_check" CHECK ("state" IN ('ok', 'degraded', 'open', 'half_open', 'suspended')),
	CONSTRAINT "SendingTruckHealth_account_scope_check" CHECK ("scopeKind" <> 'account' OR "scopeKey" = '')
);
--> statement-breakpoint
ALTER TABLE "SendingTruckHealth" ADD CONSTRAINT "SendingTruckHealth_accountId_PublisherSendgridAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "public"."PublisherSendgridAccount"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- initial readiness from stored connection status
INSERT INTO "SendingTruckHealth" ("accountId", "scopeKind", "scopeKey", "lastInspectedAt", "readiness")
SELECT
	a."id",
	'account',
	'',
	now(),
	jsonb_build_object(
		'ready', c."status" = 'ready',
		'findings', CASE WHEN jsonb_typeof(c."provisioning"->'findings') = 'array' THEN c."provisioning"->'findings' ELSE '[]'::jsonb END,
		'source', 'migration'
	)
FROM "PublisherSendgridAccount" a
JOIN "SendingConnection" c ON c."accountId" = a."id";
--> statement-breakpoint
-- attempt activity indexes
CREATE INDEX "NewsletterSendAttempt_account_started_idx" ON "NewsletterSendAttempt" USING btree ("accountId","startedAt" DESC);
--> statement-breakpoint
CREATE INDEX "NewsletterSendAttempt_account_accepted_idx" ON "NewsletterSendAttempt" USING btree ("accountId","endedAt" DESC) WHERE "state" = 'accepted';
