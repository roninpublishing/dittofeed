-- refuse unsupported provider values
DO $$
BEGIN
  LOCK TABLE "PublisherSendgridAccount" IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM "PublisherSendgridAccount" WHERE "provider" NOT IN ('SendGrid', 'Telnyx')) THEN
    RAISE EXCEPTION 'Telnyx provider cutover requires every account provider to be SendGrid or Telnyx';
  END IF;
END $$;
--> statement-breakpoint
-- non-secret provider settings
ALTER TABLE "PublisherSendgridAccount" ADD COLUMN "providerConfig" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "PublisherSendgridAccount" ADD CONSTRAINT "PublisherSendgridAccount_provider_check" CHECK ("provider" IN ('SendGrid', 'Telnyx'));
