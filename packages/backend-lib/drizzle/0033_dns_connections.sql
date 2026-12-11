-- DNS provider connections
CREATE TABLE "PublisherDnsConnection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisherId" uuid NOT NULL,
	"provider" text DEFAULT 'cloudflare' NOT NULL,
	"name" text NOT NULL,
	"method" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"accountId" text,
	"accountName" text,
	"encryptedCredential" jsonb NOT NULL,
	"encryptedRefreshCredential" jsonb,
	"last4" text NOT NULL,
	"expiresAt" timestamp with time zone,
	"lastError" text,
	"connectedBy" text NOT NULL,
	"connectedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "PublisherDnsConnection_name_unique" UNIQUE("publisherId","name"),
	CONSTRAINT "PublisherDnsConnection_provider_check" CHECK ("provider" IN ('cloudflare')),
	CONSTRAINT "PublisherDnsConnection_method_check" CHECK ("method" IN ('token', 'oauth')),
	CONSTRAINT "PublisherDnsConnection_status_check" CHECK ("status" IN ('active', 'needs_reconnect')),
	CONSTRAINT "PublisherDnsConnection_last4_check" CHECK (char_length("last4") = 4),
	CONSTRAINT "PublisherDnsConnection_token_refresh_check" CHECK ("method" = 'oauth' OR ("encryptedRefreshCredential" IS NULL AND "expiresAt" IS NULL)),
	CONSTRAINT "PublisherDnsConnection_account_check" CHECK (("accountId" IS NULL) = ("accountName" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "PublisherDnsConnection" ADD CONSTRAINT "PublisherDnsConnection_publisherId_Publisher_workspaceId_fk" FOREIGN KEY ("publisherId") REFERENCES "public"."Publisher"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- single-use OAuth flows
CREATE TABLE "PublisherDnsOauthFlow" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisherId" uuid NOT NULL,
	"connectionId" uuid,
	"name" text,
	"stateHash" text NOT NULL,
	"encryptedVerifier" jsonb NOT NULL,
	"bindHash" text,
	"returnTo" text NOT NULL,
	"createdBy" text NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "PublisherDnsOauthFlow_stateHash_unique" UNIQUE("stateHash"),
	CONSTRAINT "PublisherDnsOauthFlow_target_check" CHECK ("connectionId" IS NOT NULL OR "name" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "PublisherDnsOauthFlow" ADD CONSTRAINT "PublisherDnsOauthFlow_publisherId_Publisher_workspaceId_fk" FOREIGN KEY ("publisherId") REFERENCES "public"."Publisher"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "PublisherDnsOauthFlow" ADD CONSTRAINT "PublisherDnsOauthFlow_connectionId_PublisherDnsConnection_id_fk" FOREIGN KEY ("connectionId") REFERENCES "public"."PublisherDnsConnection"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- records created by this integration
CREATE TABLE "PublisherDnsRecord" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisherId" uuid NOT NULL,
	"connectionId" uuid,
	"connectionName" text NOT NULL,
	"zoneId" text NOT NULL,
	"zoneName" text NOT NULL,
	"providerRecordId" text NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"purpose" text NOT NULL,
	"planHash" text NOT NULL,
	"createdBy" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "PublisherDnsRecord_type_check" CHECK ("type" IN ('CNAME', 'TXT'))
);
--> statement-breakpoint
ALTER TABLE "PublisherDnsRecord" ADD CONSTRAINT "PublisherDnsRecord_publisherId_Publisher_workspaceId_fk" FOREIGN KEY ("publisherId") REFERENCES "public"."Publisher"("workspaceId") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "PublisherDnsRecord" ADD CONSTRAINT "PublisherDnsRecord_connectionId_PublisherDnsConnection_id_fk" FOREIGN KEY ("connectionId") REFERENCES "public"."PublisherDnsConnection"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "PublisherDnsRecord_object_unique" ON "PublisherDnsRecord" USING btree ("publisherId","zoneId","providerRecordId");
--> statement-breakpoint
CREATE INDEX "PublisherDnsRecord_publisher_idx" ON "PublisherDnsRecord" USING btree ("publisherId","createdAt" DESC);
