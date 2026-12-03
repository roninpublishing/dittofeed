CREATE TABLE IF NOT EXISTS "PublisherAuditEvent" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisherId" uuid NOT NULL,
	"newsletterId" uuid,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"targetType" text NOT NULL,
	"targetId" text,
	"previous" jsonb,
	"next" jsonb,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "PublisherAuditEvent" ADD CONSTRAINT "PublisherAuditEvent_publisherId_Publisher_workspaceId_fk" FOREIGN KEY ("publisherId") REFERENCES "public"."Publisher"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "PublisherAuditEvent" ADD CONSTRAINT "PublisherAuditEvent_newsletterId_Newsletter_workspaceId_fk" FOREIGN KEY ("newsletterId") REFERENCES "public"."Newsletter"("workspaceId") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "PublisherAuditEvent_publisherId_createdAt_idx" ON "PublisherAuditEvent" USING btree ("publisherId","createdAt" DESC);
