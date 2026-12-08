import { stableJsonStringify } from "isomorphic-lib/src/equality";
import addressparser from "nodemailer/lib/addressparser";

import { EmailProviderType } from "../types";
import { TelnyxHttpResponse, telnyxRequest } from "./telnyxClient";
// eslint-disable-next-line import/no-cycle
import { telnyxInbound } from "./telnyxInbound";
import { inspectTelnyxTruck } from "./telnyxInspect";
import { field, list, text } from "./telnyxJson";
import {
  applyTelnyxWebhook,
  planTelnyxWebhooks,
  readTelnyxSettings,
  writeTelnyxSetting,
} from "./telnyxSettings";
import {
  NeutralAddress,
  NeutralEnvelope,
  ReconcileResult,
  SendingAdapter,
  SubmitOutcome,
  TelnyxMessageBody,
  TelnyxRequest,
} from "./types";

const MESSAGE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const METADATA_KEYS = [
  "workspaceId",
  "broadcastId",
  "journeyId",
  "runId",
  "messageId",
  "templateId",
  "nodeId",
] as const;
const BODY_LIMIT = 1_000_000;
const MESSAGE_LIMIT = 25_000_000;
const KEYED_REQUEST_LIMIT = 8_000_000;
const RESERVED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "from",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "idempotency-key",
]);
const MAX_HINT_SECONDS = 86_400;

function parseAddress(value: NeutralAddress): { email: string; name?: string } {
  if (typeof value !== "string")
    return { email: value.email, ...(value.name ? { name: value.name } : {}) };
  const [parsed] = addressparser(value);
  const email = parsed && "address" in parsed ? parsed.address : undefined;
  return {
    email: email ?? value,
    ...(parsed?.name ? { name: parsed.name } : {}),
  };
}

function nextUtcMidnight(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

function decodedBytes(base64: string): number {
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function safeHeaders(headers: Record<string, string> | undefined): boolean {
  return Object.entries(headers ?? {}).every(
    ([name, value]) =>
      /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) &&
      !RESERVED_HEADERS.has(name.toLowerCase()) &&
      !/[\r\n\0]/.test(value),
  );
}

// wire body from the neutral envelope
export function telnyxBody(
  envelope: NeutralEnvelope,
  ctx: { sendId: string; sandbox: boolean },
): TelnyxMessageBody {
  const { from, to, subject, html, replyTo, headers, attachments } =
    envelope.mailData;
  const metadata: Record<string, string> = {};
  for (const key of METADATA_KEYS) {
    const value = envelope.tags[key];
    if (typeof value === "string" && value) metadata[key] = value.slice(0, 256);
  }
  metadata.newsletterSendId = ctx.sendId;
  if (envelope.subscriptionGroupId)
    metadata.subscriptionGroupId = envelope.subscriptionGroupId;
  return {
    from: parseAddress(from),
    to: [parseAddress(to)],
    ...(subject !== undefined ? { subject } : {}),
    html_body: html,
    ...(replyTo ? { reply_to: parseAddress(replyTo).email } : {}),
    headers: { ...headers, "X-Message-ID": ctx.sendId },
    ...(attachments?.length
      ? {
          attachments: attachments.map((item) => ({
            filename: item.filename,
            content_type: item.type ?? "application/octet-stream",
            content: item.content,
          })),
        }
      : {}),
    metadata,
    tracking_settings: {
      open_tracking: false,
      click_tracking: envelope.clickTracking === "provider",
    },
    sandbox_mode: ctx.sandbox,
  };
}

interface TelnyxError {
  code: string;
  detail: string;
}

function errorsOf(data: unknown): TelnyxError[] {
  return list(field(data, "errors")).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const code = field(item, "code");
    return [
      {
        code: code === undefined ? "" : String(code),
        detail: text(field(item, "detail")) ?? "",
      },
    ];
  });
}

function hintSeconds(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  return Math.min(Number(value), MAX_HINT_SECONDS);
}

function suppressedOf(data: unknown) {
  return list(field(data, "suppressed")).flatMap((item) => {
    const reason = text(field(item, "reason"));
    return reason === undefined ? [] : [{ reason }];
  });
}

function retryAfter(response: TelnyxHttpResponse): number | undefined {
  const header = hintSeconds(response.header("retry-after"));
  if (header !== undefined) return header;
  const seconds = field(
    field(list(field(response.data, "errors"))[0], "meta"),
    "retry_after_seconds",
  );
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
    ? Math.min(Math.floor(seconds), MAX_HINT_SECONDS)
    : undefined;
}

function rateLimit(
  response: TelnyxHttpResponse,
  code: string,
  now: Date,
): SubmitOutcome {
  const { status } = response;
  if (code === "10011")
    return { kind: "refused_truck", status, code, until: nextUtcMidnight(now) };
  if (code === "domain_graduation_limit_exceeded") {
    const seconds = retryAfter(response);
    return {
      kind: "refused_scope",
      status,
      scope: "domain",
      code,
      until:
        seconds === undefined
          ? nextUtcMidnight(now)
          : new Date(now.getTime() + seconds * 1000),
    };
  }
  if (code === "reputation_suspended")
    return {
      kind: "refused_scope",
      status,
      scope: "domain",
      suspended: true,
      code,
      until: nextUtcMidnight(now),
    };
  const reset = hintSeconds(response.header("x-ratelimit-reset"));
  const seconds = reset ?? hintSeconds(response.header("retry-after"));
  return {
    kind: "rate_limited",
    status,
    ...(code ? { code } : {}),
    ...(seconds !== undefined
      ? { until: new Date(now.getTime() + seconds * 1000) }
      : {}),
  };
}

// provider outcome of one send request
export function classifyTelnyxResponse(
  response: TelnyxHttpResponse,
  now: Date = new Date(),
): SubmitOutcome {
  const { status, data } = response;
  const errors = errorsOf(data);
  const code = errors[0]?.code ?? "";
  if (status === 202) {
    const message = field(data, "data");
    const id = text(field(message, "id"));
    const messageStatus = field(message, "status");
    const valid =
      id !== undefined &&
      MESSAGE_ID.test(id) &&
      field(message, "record_type") === "email_message" &&
      (messageStatus === "queued" || messageStatus === "sandbox");
    if (!valid)
      return {
        kind: "unknown",
        reason: "unexpected_response",
        providerMessageId: null,
      };
    const suppressed = suppressedOf(data);
    if (suppressed.length)
      return {
        kind: "rejected_message",
        status,
        code: "recipient_suppressed",
        suppressed,
      };
    return {
      kind: "accepted",
      providerMessageId: id,
      sandbox: messageStatus === "sandbox",
      reputationWarning:
        response.header("x-telnyx-reputation-warning")?.toLowerCase() ===
        "warn",
    };
  }
  if (status >= 200 && status < 300)
    return {
      kind: "unknown",
      reason: "unexpected_response",
      providerMessageId: null,
    };
  if (status === 401)
    return { kind: "refused_truck", status, ...(code ? { code } : {}) };
  if (status === 403) {
    const detail = errors[0]?.detail ?? "";
    if (/trial|account owner|owner's|verified (e-?mail|address)/i.test(detail))
      return {
        kind: "rejected_message",
        status,
        ...(code ? { code } : {}),
      };
    return {
      kind: "refused_scope",
      status,
      scope: "domain",
      ...(code ? { code } : {}),
    };
  }
  if (status === 409) return { kind: "unknown", reason: "in_flight" };
  if (status === 429) return rateLimit(response, code, now);
  if (status === 422 && errors.some((item) => item.code === "10027"))
    return { kind: "unknown", reason: "idempotency_conflict" };
  if (
    status === 422 &&
    errors.some((item) => item.code === "recipient_suppressed")
  )
    return {
      kind: "rejected_message",
      status,
      code: "recipient_suppressed",
      suppressed: suppressedOf(data),
    };
  if (status >= 400 && status < 500 && status !== 408)
    return {
      kind: "rejected_message",
      status,
      ...(code ? { code } : {}),
    };
  return { kind: "unknown", reason: "provider_status", status };
}

// message lookup by send id
async function reconcile(input: {
  credential: string;
  attemptId: string;
  sendId: string;
}): Promise<ReconcileResult> {
  try {
    const response = await telnyxRequest({
      apiKey: input.credential,
      method: "GET",
      path: "/email_messages",
      params: {
        "filter[metadata]": `newsletterSendId=${input.sendId}`,
        "page[size]": 5,
      },
    });
    const items = field(response.data, "data");
    if (response.status !== 200 || !Array.isArray(items))
      return { kind: "unknown" };
    const found = list(items).filter(
      (item) =>
        field(field(item, "metadata"), "newsletterSendId") === input.sendId,
    );
    if (!found.length) return { kind: "absent" };
    for (const item of found) {
      const id = text(field(item, "id"));
      if (
        id !== undefined &&
        MESSAGE_ID.test(id) &&
        ["queued", "sending", "completed", "sandbox"].includes(
          String(field(item, "status")),
        )
      )
        return { kind: "accepted", providerMessageId: id };
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

export const telnyxAdapter: SendingAdapter<TelnyxRequest> = {
  kind: "Telnyx",
  eventProvider: EmailProviderType.Telnyx,
  capabilities: {
    automatic: true,
    pool: false,
    ip: false,
    idempotency: "key_24h",
    lookupByMetadata: true,
    domainAuthentication: false,
    webhookManagement: "manual_only",
  },
  canSend(envelope) {
    if (envelope.recipients.length !== 1)
      return { ok: false, reason: "single_recipient_required" };
    if (!safeHeaders(envelope.mailData.headers))
      return { ok: false, reason: "headers_invalid" };
    if (!parseAddress(envelope.mailData.from).email.includes("@"))
      return { ok: false, reason: "from_invalid" };
    const html = Buffer.byteLength(envelope.mailData.html, "utf8");
    if (html > BODY_LIMIT) return { ok: false, reason: "body_too_large" };
    const attachments = (envelope.mailData.attachments ?? []).reduce(
      (total, item) => total + decodedBytes(item.content),
      0,
    );
    if (html + attachments > MESSAGE_LIMIT)
      return { ok: false, reason: "message_too_large" };
    const wire = Buffer.byteLength(
      stableJsonStringify(
        telnyxBody(envelope, {
          sendId: envelope.newsletterSendId,
          sandbox: false,
        }),
      ),
      "utf8",
    );
    if (wire > KEYED_REQUEST_LIMIT)
      return { ok: false, reason: "request_too_large" };
    return { ok: true };
  },
  buildRequest(envelope, ctx) {
    if (!ctx.attemptId) throw new Error("Telnyx requests need an attempt id");
    return {
      provider: "Telnyx",
      body: telnyxBody(envelope, {
        sendId: ctx.sendId,
        sandbox: ctx.sandbox === true,
      }),
      idempotencyKey: ctx.attemptId,
    };
  },
  async submit({ credential, request }) {
    try {
      const response = await telnyxRequest({
        apiKey: credential,
        method: "POST",
        path: "/email_messages",
        body: stableJsonStringify(request.body),
        headers: { "Idempotency-Key": request.idempotencyKey },
      });
      return classifyTelnyxResponse(response);
    } catch {
      return { kind: "unknown", reason: "uncertain" };
    }
  },
  reconcile,
  acceptedProvider: (providerMessageId) => ({
    type: EmailProviderType.Telnyx,
    messageId: providerMessageId ?? "",
  }),
  failure: (status, body) => ({
    type: EmailProviderType.Telnyx,
    message: body,
    code: String(status),
    status,
  }),
  capacityScopes: () => [],
  inbound: telnyxInbound,
  settings: {
    groups: [
      { key: "tracking", risk: "account_wide" },
      { key: "domains", risk: "domain_level" },
      { key: "webhooks", risk: "delivery" },
    ],
    read: readTelnyxSettings,
    write: writeTelnyxSetting,
    webhooks: { plan: planTelnyxWebhooks, apply: applyTelnyxWebhook },
  },
  inspect: (truck) =>
    inspectTelnyxTruck(truck).then(({ ready, findings, warnings }) => ({
      ready,
      findings,
      ...(warnings.length ? { warnings } : {}),
      source: "telnyx",
    })),
};
