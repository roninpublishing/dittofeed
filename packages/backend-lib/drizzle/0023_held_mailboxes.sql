ALTER TABLE "NewsletterWebhookReceipt" ADD COLUMN IF NOT EXISTS "failedAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "NewsletterWebhookReceipt" ADD COLUMN IF NOT EXISTS "lastErrorCode" text;
--> statement-breakpoint
ALTER TABLE "NewsletterWebhookReceipt" ADD COLUMN IF NOT EXISTS "resolvedAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "NewsletterWebhookReceipt" ADD COLUMN IF NOT EXISTS "resolution" text;
--> statement-breakpoint
ALTER TABLE "NewsletterWebhookReceipt" ADD COLUMN IF NOT EXISTS "resolvedBy" text;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD COLUMN IF NOT EXISTS "heldMailboxMode" text DEFAULT 'off' NOT NULL;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD COLUMN IF NOT EXISTS "heldMailboxAfterHours" integer DEFAULT 24 NOT NULL;
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD COLUMN IF NOT EXISTS "heldMailboxMode" text;
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD COLUMN IF NOT EXISTS "heldMailboxAfterHours" integer;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD CONSTRAINT "Publisher_heldMailboxMode_check" CHECK ("heldMailboxMode" IN ('off', 'suppress', 'release'));
--> statement-breakpoint
ALTER TABLE "Publisher" ADD CONSTRAINT "Publisher_heldMailboxAfterHours_check" CHECK ("heldMailboxAfterHours" BETWEEN 1 AND 720);
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD CONSTRAINT "Newsletter_heldMailboxMode_check" CHECK ("heldMailboxMode" IS NULL OR "heldMailboxMode" IN ('off', 'suppress', 'release'));
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD CONSTRAINT "Newsletter_heldMailboxAfterHours_check" CHECK ("heldMailboxAfterHours" IS NULL OR "heldMailboxAfterHours" BETWEEN 1 AND 720);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "NewsletterWebhookReceipt_held_idx" ON "NewsletterWebhookReceipt" USING btree ("connectionId","receivedAt") WHERE "negative" and "processedAt" is null and "resolvedAt" is null;
