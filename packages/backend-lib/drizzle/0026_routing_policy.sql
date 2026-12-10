-- refuse unsafe defaults
DO $$
DECLARE
	unsafe integer;
BEGIN
	LOCK TABLE "NewsletterDefault" IN SHARE MODE;
	SELECT count(*) INTO unsafe
	FROM "NewsletterDefault" d
	JOIN "Newsletter" n ON n."workspaceId" = d."newsletterId"
	WHERE jsonb_typeof(d."selection") = 'object' AND NOT (
		EXISTS (
			SELECT 1 FROM "PublisherSendgridAccount" a
			WHERE a."id"::text = lower(d."selection"->>'accountId') AND a."publisherId" = n."publisherId"
		)
		AND CASE d."selection"->>'mode'
			WHEN 'automatic' THEN true
			WHEN 'pool' THEN EXISTS (
				SELECT 1 FROM "SendingPool" p
				WHERE p."id"::text = lower(d."selection"->>'poolId') AND p."accountId"::text = lower(d."selection"->>'accountId')
			)
			WHEN 'ip' THEN EXISTS (
				SELECT 1 FROM "SendingIp" i
				WHERE i."id"::text = lower(d."selection"->>'ipId') AND i."accountId"::text = lower(d."selection"->>'accountId')
			)
			ELSE false
		END
	);
	IF unsafe > 0 THEN
		RAISE EXCEPTION 'Routing cutover refused: % newsletter default(s) reference an account, pool or IP outside their publisher; repair or clear them before retrying', unsafe;
	END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "RoutingPolicy" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisherId" uuid NOT NULL,
	"scope" text NOT NULL,
	"newsletterId" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"stickiness" text,
	"maxTruckAttempts" integer,
	"replaceInherited" boolean DEFAULT false NOT NULL,
	"updatedBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "RoutingPolicy_scope_check" CHECK ("scope" in ('publisher', 'newsletter') AND (("scope" = 'publisher') = ("newsletterId" IS NULL))),
	CONSTRAINT "RoutingPolicy_stickiness_check" CHECK ("stickiness" IS NULL OR "stickiness" IN ('contact', 'none')),
	CONSTRAINT "RoutingPolicy_maxTruckAttempts_check" CHECK ("maxTruckAttempts" IS NULL OR "maxTruckAttempts" BETWEEN 1 AND 10)
);
--> statement-breakpoint
ALTER TABLE "RoutingPolicy" ADD CONSTRAINT "RoutingPolicy_publisherId_Publisher_workspaceId_fk" FOREIGN KEY ("publisherId") REFERENCES "public"."Publisher"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "RoutingPolicy" ADD CONSTRAINT "RoutingPolicy_newsletterId_Newsletter_workspaceId_fk" FOREIGN KEY ("newsletterId") REFERENCES "public"."Newsletter"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "RoutingPolicy_publisher_unique" ON "RoutingPolicy" USING btree ("publisherId") WHERE "scope" = 'publisher';
--> statement-breakpoint
CREATE UNIQUE INDEX "RoutingPolicy_newsletter_unique" ON "RoutingPolicy" USING btree ("newsletterId") WHERE "newsletterId" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "RoutingEntry" (
	"policyId" uuid NOT NULL,
	"accountId" uuid NOT NULL,
	"laneKey" text NOT NULL,
	"laneMode" text NOT NULL,
	"poolId" uuid,
	"ipId" uuid,
	"tier" integer,
	"weight" integer,
	"state" text DEFAULT 'include' NOT NULL,
	CONSTRAINT "RoutingEntry_policyId_accountId_laneKey_pk" PRIMARY KEY("policyId","accountId","laneKey"),
	CONSTRAINT "RoutingEntry_state_check" CHECK ("state" IN ('include', 'exclude')),
	CONSTRAINT "RoutingEntry_tier_check" CHECK ("tier" IS NULL OR "tier" BETWEEN 0 AND 100),
	CONSTRAINT "RoutingEntry_weight_check" CHECK ("weight" IS NULL OR "weight" BETWEEN 1 AND 1000),
	CONSTRAINT "RoutingEntry_lane_check" CHECK (
		("laneMode" = 'automatic' AND "poolId" IS NULL AND "ipId" IS NULL AND "laneKey" = 'automatic') OR
		("laneMode" = 'pool' AND "poolId" IS NOT NULL AND "ipId" IS NULL AND "laneKey" = 'pool:' || "poolId"::text) OR
		("laneMode" = 'ip' AND "ipId" IS NOT NULL AND "poolId" IS NULL AND "laneKey" = 'ip:' || "ipId"::text)
	)
);
--> statement-breakpoint
ALTER TABLE "RoutingEntry" ADD CONSTRAINT "RoutingEntry_policyId_RoutingPolicy_id_fk" FOREIGN KEY ("policyId") REFERENCES "public"."RoutingPolicy"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "RoutingEntry" ADD CONSTRAINT "RoutingEntry_accountId_PublisherSendgridAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "public"."PublisherSendgridAccount"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "RoutingEntry" ADD CONSTRAINT "RoutingEntry_poolId_SendingPool_id_fk" FOREIGN KEY ("poolId") REFERENCES "public"."SendingPool"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "RoutingEntry" ADD CONSTRAINT "RoutingEntry_ipId_SendingIp_id_fk" FOREIGN KEY ("ipId") REFERENCES "public"."SendingIp"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "RoutingEntry_accountId_idx" ON "RoutingEntry" USING btree ("accountId");
--> statement-breakpoint
-- defaults to policies
INSERT INTO "RoutingPolicy" ("publisherId", "scope", "newsletterId", "replaceInherited", "maxTruckAttempts", "updatedBy")
SELECT n."publisherId", 'newsletter', n."workspaceId", true, 1, 'migration'
FROM "NewsletterDefault" d
JOIN "Newsletter" n ON n."workspaceId" = d."newsletterId"
WHERE jsonb_typeof(d."selection") = 'object';
--> statement-breakpoint
INSERT INTO "RoutingEntry" ("policyId", "accountId", "laneKey", "laneMode", "poolId", "ipId", "tier", "weight", "state")
SELECT
	p."id",
	(d."selection"->>'accountId')::uuid,
	CASE d."selection"->>'mode'
		WHEN 'automatic' THEN 'automatic'
		WHEN 'pool' THEN 'pool:' || lower(d."selection"->>'poolId')
		ELSE 'ip:' || lower(d."selection"->>'ipId')
	END,
	d."selection"->>'mode',
	CASE WHEN d."selection"->>'mode' = 'pool' THEN (d."selection"->>'poolId')::uuid END,
	CASE WHEN d."selection"->>'mode' = 'ip' THEN (d."selection"->>'ipId')::uuid END,
	0, 1, 'include'
FROM "NewsletterDefault" d
JOIN "RoutingPolicy" p ON p."newsletterId" = d."newsletterId"
WHERE jsonb_typeof(d."selection") = 'object';
--> statement-breakpoint
INSERT INTO "PublisherAuditEvent" ("publisherId", "newsletterId", "actor", "action", "targetType", "targetId", "previous", "next")
SELECT
	n."publisherId", n."workspaceId", 'migration', 'routing.migrate_default', 'newsletter_routing_policy', n."workspaceId"::text,
	jsonb_build_object('selection', d."selection"),
	jsonb_build_object('replaceInherited', true, 'maxTruckAttempts', 1, 'entries', jsonb_build_array(d."selection"))
FROM "NewsletterDefault" d
JOIN "Newsletter" n ON n."workspaceId" = d."newsletterId"
WHERE jsonb_typeof(d."selection") = 'object';
--> statement-breakpoint
ALTER TABLE "NewsletterSendAttempt" ADD COLUMN "deferUntil" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD COLUMN "fairnessEnabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD COLUMN "fairnessShare" integer DEFAULT 100 NOT NULL;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD COLUMN "fairnessPriority" integer DEFAULT 50 NOT NULL;
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD COLUMN "fairnessEnabled" boolean;
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD COLUMN "fairnessShare" integer;
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD COLUMN "fairnessPriority" integer;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD CONSTRAINT "Publisher_fairnessShare_check" CHECK ("fairnessShare" BETWEEN 1 AND 100);
--> statement-breakpoint
ALTER TABLE "Publisher" ADD CONSTRAINT "Publisher_fairnessPriority_check" CHECK ("fairnessPriority" BETWEEN 0 AND 100);
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD CONSTRAINT "Newsletter_fairnessShare_check" CHECK ("fairnessShare" IS NULL OR "fairnessShare" BETWEEN 1 AND 100);
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD CONSTRAINT "Newsletter_fairnessPriority_check" CHECK ("fairnessPriority" IS NULL OR "fairnessPriority" BETWEEN 0 AND 100);
--> statement-breakpoint
CREATE TABLE "NewsletterCapacityUsage" (
	"newsletterId" uuid NOT NULL,
	"ipId" uuid NOT NULL,
	"windowStart" timestamp with time zone NOT NULL,
	"windowSeconds" integer NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "NewsletterCapacityUsage_newsletterId_ipId_windowStart_windowSeconds_pk" PRIMARY KEY("newsletterId","ipId","windowStart","windowSeconds")
);
--> statement-breakpoint
ALTER TABLE "NewsletterCapacityUsage" ADD CONSTRAINT "NewsletterCapacityUsage_newsletterId_Newsletter_workspaceId_fk" FOREIGN KEY ("newsletterId") REFERENCES "public"."Newsletter"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "NewsletterCapacityUsage" ADD CONSTRAINT "NewsletterCapacityUsage_ipId_SendingIp_id_fk" FOREIGN KEY ("ipId") REFERENCES "public"."SendingIp"("id") ON DELETE cascade ON UPDATE no action;
