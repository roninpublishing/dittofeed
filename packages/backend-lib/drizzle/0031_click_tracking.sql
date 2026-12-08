-- click tracking mode
ALTER TABLE "Publisher" ADD COLUMN "clickTracking" text;
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD COLUMN "clickTracking" text;
--> statement-breakpoint
ALTER TABLE "Publisher" ADD CONSTRAINT "Publisher_clickTracking_check" CHECK ("clickTracking" IS NULL OR "clickTracking" IN ('off', 'provider'));
--> statement-breakpoint
ALTER TABLE "Newsletter" ADD CONSTRAINT "Newsletter_clickTracking_check" CHECK ("clickTracking" IS NULL OR "clickTracking" IN ('off', 'provider'));
