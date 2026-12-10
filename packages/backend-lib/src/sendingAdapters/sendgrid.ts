import { MailDataRequired } from "@sendgrid/mail";
import type { ClickTrackingMode } from "isomorphic-lib/src/publications";

import { verifyTimestampedSignature } from "../crypto";
// eslint-disable-next-line import/no-cycle
import { sendMail } from "../destinations/sendgrid";
// eslint-disable-next-line import/no-cycle
import { inspectConnectionReadiness } from "../newsletterInfrastructure";
import { EmailProviderType } from "../types";
import { ipCapacityScope } from "./ipCapacity";
import { sendgridInbound } from "./sendgridInbound";
import {
  applySendgridWebhook,
  planSendgridWebhooks,
  readSendgridSettings,
  writeSendgridSetting,
} from "./sendgridSettings";
import {
  SendgridRequest,
  SendingAdapter,
  SubmitOutcome,
  WebhookSignatureInput,
} from "./types";

function providerIdentity(value: string): string {
  return value.split(".")[0] ?? value;
}

function classifyStatus(status: unknown): SubmitOutcome {
  if (typeof status !== "number") {
    return { kind: "unknown", reason: "provider_status" };
  }
  if (status === 429) return { kind: "rate_limited", status };
  if (status === 401) return { kind: "refused_truck", status };
  if (status === 403) return { kind: "refused_scope", status };
  if (status >= 400 && status < 500 && status !== 408) {
    return { kind: "rejected_message", status };
  }
  return { kind: "unknown", reason: "provider_status", status };
}

function verifyWebhookSignature(input: WebhookSignatureInput): boolean {
  const now = input.now ?? Date.now();
  if (
    !/^\d+$/.test(input.timestamp) ||
    Math.abs(now - Number(input.timestamp) * 1000) > 300_000
  ) {
    return false;
  }
  return input.keys.some((entry) => {
    if (
      entry.validUntil &&
      (!Number.isFinite(Date.parse(entry.validUntil)) ||
        Date.parse(entry.validUntil) < now)
    ) {
      return false;
    }
    const publicKey = entry.key.includes("BEGIN PUBLIC KEY")
      ? entry.key
      : `-----BEGIN PUBLIC KEY-----\n${entry.key}\n-----END PUBLIC KEY-----`;
    try {
      return verifyTimestampedSignature({
        signature: input.signature,
        timestamp: input.timestamp,
        payload: input.rawBody,
        publicKey,
      });
    } catch {
      return false;
    }
  });
}

// per send tracking
export function perSendTracking(
  clickTracking: ClickTrackingMode | undefined,
): NonNullable<MailDataRequired["trackingSettings"]> {
  return {
    ...(clickTracking
      ? {
          clickTracking: {
            enable: clickTracking === "provider",
            enableText: false,
          },
        }
      : {}),
    openTracking: { enable: false },
    subscriptionTracking: { enable: false },
    ganalytics: { enable: false },
  };
}

export const sendgridAdapter: SendingAdapter<SendgridRequest> = {
  kind: "SendGrid",
  eventProvider: EmailProviderType.SendGrid,
  capabilities: {
    automatic: true,
    pool: true,
    ip: true,
    idempotency: "none",
    lookupByMetadata: false,
    domainAuthentication: true,
    webhookManagement: "api",
  },
  canSend: () => ({ ok: true }),
  buildRequest(envelope, ctx) {
    // v1 baked request
    if (envelope.legacy) {
      return {
        provider: "SendGrid",
        mailData: {
          ...envelope.legacy.mailData,
          trackingSettings: perSendTracking(undefined),
        },
        region: envelope.legacy.region,
      };
    }
    const { from, to, subject, html, replyTo, headers, attachments } =
      envelope.mailData;
    const mailData: MailDataRequired = {
      to,
      from,
      ...(subject !== undefined ? { subject } : {}),
      html,
      ...(replyTo ? { replyTo } : {}),
      ...(attachments ? { attachments } : {}),
      ...(ctx.lane.providerPoolName
        ? { ipPoolName: ctx.lane.providerPoolName }
        : {}),
      customArgs: { ...envelope.tags, newsletterSendId: ctx.sendId },
      headers: { ...headers, "X-Message-ID": ctx.sendId },
      trackingSettings: perSendTracking(envelope.clickTracking),
    };
    return { provider: "SendGrid", mailData, region: ctx.region };
  },
  async submit({ credential, request }) {
    try {
      const response = await sendMail({
        apiKey: credential,
        mailData: request.mailData,
        region: request.region,
      });
      if (response.isOk()) {
        const headers: unknown = response.value?.headers;
        const providerId =
          typeof headers === "object" && headers && "x-message-id" in headers
            ? headers["x-message-id"]
            : undefined;
        const providerMessageId =
          typeof providerId === "string" ? providerIdentity(providerId) : null;
        return response.value?.statusCode === 202
          ? { kind: "accepted", providerMessageId }
          : {
              kind: "unknown",
              reason: "unexpected_response",
              providerMessageId,
            };
      }
      return classifyStatus(response.error.code);
    } catch {
      return { kind: "unknown", reason: "uncertain" };
    }
  },
  acceptedProvider: () => ({ type: EmailProviderType.SendGrid }),
  failure: (status, body) => ({
    type: EmailProviderType.SendGrid,
    status,
    body,
  }),
  capacityScopes: (row) => [ipCapacityScope(row)],
  inbound: { verify: verifyWebhookSignature, ...sendgridInbound },
  settings: {
    groups: [
      { key: "domain_authentication", risk: "existing" },
      { key: "sender_identities", risk: "existing" },
      { key: "tracking", risk: "account_wide" },
      { key: "event_webhook", risk: "delivery" },
      { key: "pool_bindings", risk: "existing" },
      { key: "ip_reassignment", risk: "existing" },
    ],
    read: readSendgridSettings,
    write: writeSendgridSetting,
    webhooks: { plan: planSendgridWebhooks, apply: applySendgridWebhook },
  },
  inspect: ({ account, connection }) =>
    inspectConnectionReadiness({
      publisherId: account.publisherId,
      connectionId: connection.id,
    }),
};
