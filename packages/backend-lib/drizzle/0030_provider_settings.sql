-- manager permission
ALTER TABLE "Publisher" ADD COLUMN "managerProviderWrites" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
-- webhook mode and write source
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "webhookMode" text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "webhookModeChangedAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "webhookModeChangedBy" text;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "providerWritesSource" text;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "webhookSync" jsonb;
--> statement-breakpoint
-- existing enabled accounts are legacy
UPDATE "PublisherSendgridAccount" SET "providerWritesSource" = 'legacy' WHERE "allowProviderWrites";
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD CONSTRAINT "PublisherSendgridAccount_webhookMode_check" CHECK ("webhookMode" IN ('manual', 'automatic'));
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD CONSTRAINT "PublisherSendgridAccount_writesSource_check" CHECK ("providerWritesSource" IS NULL OR "providerWritesSource" IN ('operator', 'webhook_mode', 'legacy'));
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD CONSTRAINT "PublisherSendgridAccount_writesSource_enabled_check" CHECK ("allowProviderWrites" OR "providerWritesSource" IS NULL);
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD CONSTRAINT "PublisherSendgridAccount_automatic_writes_check" CHECK ("webhookMode" = 'manual' OR "allowProviderWrites");
--> statement-breakpoint
-- provenance of provider webhooks created here
CREATE TABLE "ProviderWebhookRegistration" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"accountId" uuid NOT NULL,
	"providerObjectId" text NOT NULL,
	"scopeKey" text DEFAULT '' NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"createdBy" text DEFAULT 'df' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"lastSeenAt" timestamp with time zone,
	CONSTRAINT "ProviderWebhookRegistration_createdBy_check" CHECK ("createdBy" IN ('df'))
);
--> statement-breakpoint
ALTER TABLE "ProviderWebhookRegistration" ADD CONSTRAINT "ProviderWebhookRegistration_accountId_PublisherSendgridAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "public"."PublisherSendgridAccount"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "ProviderWebhookRegistration_object_unique" ON "ProviderWebhookRegistration" USING btree ("accountId","providerObjectId");
