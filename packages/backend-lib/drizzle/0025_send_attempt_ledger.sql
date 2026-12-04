-- refuse while submitting
DO $$
BEGIN
  LOCK TABLE "NewsletterSend" IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM "NewsletterSend" WHERE "state" = 'submitting') THEN
    RAISE EXCEPTION 'Attempt ledger cutover requires no submitting sends; drain in-flight sends before retrying';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "NewsletterSendAttempt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sendId" uuid NOT NULL,
	"attemptNo" integer NOT NULL,
	"accountId" uuid NOT NULL,
	"connectionId" uuid NOT NULL,
	"accountRevision" integer NOT NULL,
	"connectionRevision" integer NOT NULL,
	"provider" text NOT NULL,
	"lane" jsonb NOT NULL,
	"candidateIpIds" jsonb NOT NULL,
	"providerPoolName" text,
	"state" text NOT NULL,
	"failoverClass" text,
	"providerStatus" integer,
	"providerCode" text,
	"providerMessageId" text,
	"reservation" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"routeDecision" jsonb,
	"startedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"endedAt" timestamp with time zone,
	CONSTRAINT "NewsletterSendAttempt_sendId_attemptNo_unique" UNIQUE("sendId","attemptNo"),
	CONSTRAINT "NewsletterSendAttempt_state_check" CHECK ("state" in ('reserved', 'submitting', 'accepted', 'refused', 'rejected', 'unknown', 'released'))
);
--> statement-breakpoint
ALTER TABLE "NewsletterSendAttempt" ADD CONSTRAINT "NewsletterSendAttempt_sendId_NewsletterSend_id_fk" FOREIGN KEY ("sendId") REFERENCES "public"."NewsletterSend"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "NewsletterSendAttempt" ADD CONSTRAINT "NewsletterSendAttempt_accountId_PublisherSendgridAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "public"."PublisherSendgridAccount"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "NewsletterSendAttempt" ADD CONSTRAINT "NewsletterSendAttempt_connectionId_SendingConnection_id_fk" FOREIGN KEY ("connectionId") REFERENCES "public"."SendingConnection"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "NewsletterSendAttempt_accountId_idx" ON "NewsletterSendAttempt" USING btree ("accountId");
--> statement-breakpoint
CREATE INDEX "NewsletterSendAttempt_connectionId_idx" ON "NewsletterSendAttempt" USING btree ("connectionId");
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ADD COLUMN "routingOverride" jsonb;
--> statement-breakpoint
UPDATE "NewsletterSend" SET "routingOverride" = jsonb_build_object('pin', "selection") WHERE "state" = 'queued';
--> statement-breakpoint
-- backfill attempts
INSERT INTO "NewsletterSendAttempt" (
	"sendId", "attemptNo", "accountId", "connectionId", "accountRevision", "connectionRevision",
	"provider", "lane", "candidateIpIds", "state", "providerMessageId", "startedAt", "endedAt"
)
SELECT
	s."id", s."attempts", s."accountId", s."connectionId", s."accountRevision", s."connectionRevision",
	a."provider", s."selection", s."candidateIpIds",
	CASE s."state"
		WHEN 'accepted' THEN 'accepted'
		WHEN 'unknown' THEN 'unknown'
		WHEN 'rejected' THEN 'rejected'
		ELSE 'released'
	END,
	s."providerMessageId", coalesce(s."reservedAt", s."createdAt"), s."updatedAt"
FROM "NewsletterSend" s
JOIN "PublisherSendgridAccount" a ON a."id" = s."accountId"
WHERE s."attempts" > 0;
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ALTER COLUMN "accountId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ALTER COLUMN "accountRevision" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ALTER COLUMN "selection" DROP NOT NULL;
--> statement-breakpoint
-- owner guard
DROP TRIGGER esp_send_owner ON "NewsletterSend";
--> statement-breakpoint
CREATE FUNCTION esp_send_owner_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."accountId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "PublisherSendgridAccount" a
    WHERE a."id" = NEW."accountId" AND a."publisherId" = NEW."publisherId"
  ) THEN
    RAISE EXCEPTION 'ESP resource account belongs to another publisher' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."publisherId" IS DISTINCT FROM OLD."publisherId" THEN
    RAISE EXCEPTION 'ESP resource ownership is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER esp_send_owner BEFORE INSERT OR UPDATE ON "NewsletterSend"
  FOR EACH ROW EXECUTE FUNCTION esp_send_owner_guard();
--> statement-breakpoint
-- mirror guard
DROP TRIGGER esp_send_selection ON "NewsletterSend";
--> statement-breakpoint
CREATE FUNCTION esp_send_selection_guard_v2() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."accountId" IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."accountId" IS NOT NULL THEN
    IF NEW."accountId" IS DISTINCT FROM OLD."accountId"
      OR NEW."accountRevision" IS DISTINCT FROM OLD."accountRevision"
      OR NEW."connectionId" IS DISTINCT FROM OLD."connectionId"
      OR NEW."connectionRevision" IS DISTINCT FROM OLD."connectionRevision"
      OR NEW."selection" IS DISTINCT FROM OLD."selection"
      OR NEW."candidateIpIds" IS DISTINCT FROM OLD."candidateIpIds"
      OR NEW."ipId" IS DISTINCT FROM OLD."ipId"
      OR NEW."poolId" IS DISTINCT FROM OLD."poolId" THEN
      RAISE EXCEPTION 'Confirmed ESP attempt selection is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "SendingConnection" c
    WHERE c."id" = NEW."connectionId" AND c."accountId" = NEW."accountId"
  ) OR NEW."selection"->>'accountId' IS DISTINCT FROM NEW."accountId"::text
    OR coalesce(NEW."selection"->>'mode', '') NOT IN ('automatic', 'pool', 'ip')
    OR jsonb_typeof(NEW."candidateIpIds") IS DISTINCT FROM 'array'
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(NEW."candidateIpIds") candidate
      WHERE NOT EXISTS (
        SELECT 1 FROM "SendingIp" ip WHERE ip."id"::text = candidate.value AND ip."accountId" = NEW."accountId"
      )
    ) THEN
    RAISE EXCEPTION 'Attempt selection crosses ESP account ownership' USING ERRCODE = '23514';
  END IF;
  IF (NEW."selection"->>'mode' = 'pool' AND NOT EXISTS (
    SELECT 1 FROM "SendingPool" p
    WHERE p."id"::text = NEW."selection"->>'poolId' AND p."accountId" = NEW."accountId"
  )) OR (NEW."selection"->>'mode' = 'ip' AND NOT EXISTS (
    SELECT 1 FROM "SendingIp" ip
    WHERE ip."id"::text = NEW."selection"->>'ipId' AND ip."accountId" = NEW."accountId"
  )) THEN
    RAISE EXCEPTION 'Selected resource belongs to another ESP account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER esp_send_selection BEFORE INSERT OR UPDATE ON "NewsletterSend"
  FOR EACH ROW EXECUTE FUNCTION esp_send_selection_guard_v2();
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ALTER COLUMN "candidateIpIds" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ALTER COLUMN "connectionId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ALTER COLUMN "connectionRevision" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ADD CONSTRAINT "NewsletterSend_route_mirror_check" CHECK (("accountId" is null) = ("connectionId" is null) and ("accountId" is null) = ("accountRevision" is null) and ("accountId" is null) = ("connectionRevision" is null) and ("accountId" is null) = ("selection" is null) and ("accountId" is null) = ("candidateIpIds" is null));
--> statement-breakpoint
ALTER TABLE "NewsletterSend" ADD CONSTRAINT "NewsletterSend_route_state_check" CHECK ("state" not in ('submitting', 'accepted', 'unknown') or "accountId" is not null);
