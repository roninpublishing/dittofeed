ALTER TABLE "NewsletterWebhookReceipt" ADD COLUMN IF NOT EXISTS "negative" boolean DEFAULT false NOT NULL;
