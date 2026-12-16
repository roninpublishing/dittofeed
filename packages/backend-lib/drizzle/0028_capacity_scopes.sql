-- account and domain capacity policies
CREATE TABLE "SendingScopePolicy" (
	"accountId" uuid NOT NULL,
	"scopeKind" text NOT NULL,
	"scopeKey" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'paused' NOT NULL,
	"hourlyLimit" integer NOT NULL,
	"dailyLimit" integer NOT NULL,
	"warmupStartedAt" timestamp with time zone,
	"warmupSchedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "SendingScopePolicy_accountId_scopeKind_scopeKey_pk" PRIMARY KEY("accountId","scopeKind","scopeKey"),
	CONSTRAINT "SendingScopePolicy_scopeKind_check" CHECK ("scopeKind" IN ('account', 'domain')),
	CONSTRAINT "SendingScopePolicy_status_check" CHECK ("status" IN ('active', 'paused')),
	CONSTRAINT "SendingScopePolicy_scopeKey_check" CHECK (("scopeKind" = 'account' AND "scopeKey" = '') OR ("scopeKind" = 'domain' AND "scopeKey" <> '')),
	CONSTRAINT "SendingScopePolicy_limits_check" CHECK ("hourlyLimit" >= 0 AND "dailyLimit" >= 0)
);
--> statement-breakpoint
ALTER TABLE "SendingScopePolicy" ADD CONSTRAINT "SendingScopePolicy_accountId_PublisherSendgridAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "public"."PublisherSendgridAccount"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- reserved counts per window
CREATE TABLE "SendingScopeBudget" (
	"accountId" uuid NOT NULL,
	"scopeKind" text NOT NULL,
	"scopeKey" text DEFAULT '' NOT NULL,
	"windowStart" timestamp with time zone NOT NULL,
	"windowSeconds" integer NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "SendingScopeBudget_accountId_scopeKind_scopeKey_windowStart_windowSeconds_pk" PRIMARY KEY("accountId","scopeKind","scopeKey","windowStart","windowSeconds"),
	CONSTRAINT "SendingScopeBudget_windowSeconds_check" CHECK ("windowSeconds" IN (3600, 86400))
);
--> statement-breakpoint
ALTER TABLE "SendingScopeBudget" ADD CONSTRAINT "SendingScopeBudget_policy_fk" FOREIGN KEY ("accountId","scopeKind","scopeKey") REFERENCES "public"."SendingScopePolicy"("accountId","scopeKind","scopeKey") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- per newsletter use of a scope window
CREATE TABLE "NewsletterScopeUsage" (
	"newsletterId" uuid NOT NULL,
	"accountId" uuid NOT NULL,
	"scopeKind" text NOT NULL,
	"scopeKey" text DEFAULT '' NOT NULL,
	"windowStart" timestamp with time zone NOT NULL,
	"windowSeconds" integer NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "NewsletterScopeUsage_pk" PRIMARY KEY("newsletterId","accountId","scopeKind","scopeKey","windowStart","windowSeconds")
);
--> statement-breakpoint
ALTER TABLE "NewsletterScopeUsage" ADD CONSTRAINT "NewsletterScopeUsage_newsletterId_Newsletter_workspaceId_fk" FOREIGN KEY ("newsletterId") REFERENCES "public"."Newsletter"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "NewsletterScopeUsage" ADD CONSTRAINT "NewsletterScopeUsage_policy_fk" FOREIGN KEY ("accountId","scopeKind","scopeKey") REFERENCES "public"."SendingScopePolicy"("accountId","scopeKind","scopeKey") ON DELETE cascade ON UPDATE no action;
