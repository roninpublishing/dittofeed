import { isValid, parseISO } from "date-fns";
import { eq } from "drizzle-orm";
import { schemaValidate } from "isomorphic-lib/src/resultHandling/schemaValidation";

import { newsletterSend } from "../db/publisherSchema";
// eslint-disable-next-line import/no-cycle
import { verifyTelnyxSignature } from "../messaging/telnyxEvents";
import {
  BatchTrackData,
  EmailProviderType,
  EventType,
  InternalEventType,
  TelnyxEvent,
} from "../types";
import { InvalidCallbackError } from "./inboundError";
import { field, text } from "./telnyxJson";
import {
  InboundClassification,
  InboundNormalizeInput,
  Send,
  SendingInbound,
  WebhookSignatureInput,
} from "./types";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
const BODY_LIMIT = 1_000_000;

export const TELNYX_MESSAGE_EVENTS: Record<string, InternalEventType> = {
  "email.queued": InternalEventType.EmailProcessed,
  "email.sent": InternalEventType.EmailProcessed,
  "email.delivered": InternalEventType.EmailDelivered,
  "email.clicked": InternalEventType.EmailClicked,
  "email.bounced": InternalEventType.EmailBounced,
  "email.complained": InternalEventType.EmailMarkedSpam,
  "email.failed": InternalEventType.EmailDropped,
  "email.cancelled": InternalEventType.EmailDropped,
  "email.daily_limit_exceeded": InternalEventType.EmailDropped,
};
const ACCEPTING = ["email.queued", "email.sent", "email.delivered", "email.clicked"];

function verify(input: WebhookSignatureInput): boolean {
  const now = input.now ?? Date.now();
  return input.keys.some((entry) => {
    if (
      entry.validUntil &&
      (!Number.isFinite(Date.parse(entry.validUntil)) ||
        Date.parse(entry.validUntil) < now)
    )
      return false;
    return verifyTelnyxSignature({
      rawBody: input.rawBody,
      signature: input.signature,
      timestamp: input.timestamp,
      publicKey: entry.key,
      now,
    });
  });
}

// validated event envelope
function parse(rawBody: Buffer): Record<string, unknown>[] {
  if (rawBody.length > BODY_LIMIT) throw new InvalidCallbackError();
  const body = rawBody.toString("utf8");
  if (!Buffer.from(body, "utf8").equals(new Uint8Array(rawBody)))
    throw new InvalidCallbackError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new InvalidCallbackError();
  }
  const validated = schemaValidate(parsed, TelnyxEvent);
  if (validated.isErr()) throw new InvalidCallbackError();
  const { data: envelope } = validated.value;
  if (
    !UUID.test(envelope.id) ||
    !RFC3339.test(envelope.occurred_at) ||
    !isValid(parseISO(envelope.occurred_at))
  )
    throw new InvalidCallbackError();
  return [validated.value];
}

function eventData(payload: Record<string, unknown>): unknown {
  return field(payload, "data");
}

function eventType(payload: Record<string, unknown>): string {
  return text(field(eventData(payload), "event_type")) ?? "";
}

function inner(payload: Record<string, unknown>): unknown {
  return field(eventData(payload), "payload");
}

// primary recipient only, never cc, bcc or redacted copies
function primaryMailbox(payload: Record<string, unknown>): string | null {
  const body = inner(payload);
  if (!body || typeof body !== "object") return null;
  if (Object.hasOwn(body, "cc") || Object.hasOwn(body, "bcc")) return null;
  const to = field(body, "to");
  if (!to || typeof to !== "object" || Array.isArray(to)) return null;
  const kind = field(to, "kind");
  const email = text(field(to, "email"));
  if ((kind !== undefined && kind !== "to") || !email?.trim()) return null;
  return email;
}

function messageId(payload: Record<string, unknown>): string | null {
  const id = text(field(inner(payload), "id"));
  return id && UUID.test(id) ? id : null;
}

function errorCode(payload: Record<string, unknown>) {
  const body = inner(payload);
  const evidence = field(body, "error_evidence");
  return {
    code: text(field(evidence, "code")),
    enhanced: text(field(evidence, "enhanced_code")),
  };
}

function classify(payload: Record<string, unknown>): InboundClassification {
  const type = eventType(payload);
  const eventId = text(field(eventData(payload), "id")) ?? "";
  const occurredAt = new Date(
    text(field(eventData(payload), "occurred_at")) ?? Number.NaN,
  );
  const base: InboundClassification = {
    scope: "message",
    eventId,
    mailbox: primaryMailbox(payload),
    occurredAt,
    negative: null,
    suppression: null,
    consent: null,
    acceptsSend: ACCEPTING.includes(type),
    domain: null,
  };
  if (type.startsWith("email_domain.")) {
    const change = type.slice("email_domain.".length);
    const name = text(field(inner(payload), "domain"))
      ?.trim()
      .toLowerCase();
    return {
      ...base,
      scope: "domain",
      mailbox: null,
      acceptsSend: false,
      domain:
        name &&
        (change === "verified" ||
          change === "degraded" ||
          change === "suspended")
          ? { name: name.replace(/\.$/, ""), change }
          : null,
    };
  }
  if (base.mailbox === null) return { ...base, acceptsSend: false };
  if (type === "email.complained")
    return { ...base, negative: "complaint", suppression: "complaint" };
  if (type === "email.unsubscribed")
    return { ...base, negative: "unsubscribe", consent: "unsubscribe" };
  if (type === "email.bounced") {
    const { code, enhanced } = errorCode(payload);
    if (code === "30001" && enhanced?.startsWith("5.1.") === true)
      return {
        ...base,
        negative: "invalid_mailbox",
        suppression: "invalid_mailbox",
      };
  }
  return base;
}

function normalize(input: InboundNormalizeInput): BatchTrackData | null {
  const { payload, send, tags, eventId } = input;
  const type = eventType(payload);
  const name = Object.hasOwn(TELNYX_MESSAGE_EVENTS, type)
    ? TELNYX_MESSAGE_EVENTS[type]
    : undefined;
  const mailbox = primaryMailbox(payload);
  const occurred = text(field(eventData(payload), "occurred_at"));
  if (!name || !mailbox || !occurred) return null;
  const body = inner(payload);
  const properties: Record<string, unknown> = {
    ...tags,
    workspaceId: send.workspaceId,
    userId: send.userId,
    messageId: send.logicalMessageId,
    email: mailbox,
    provider: EmailProviderType.Telnyx,
    providerMessageId: text(field(body, "id")),
    providerEventId: eventId,
    providerEventType: type,
    evidenceSource: "telnyx_webhook",
  };
  const canonical = text(field(eventData(payload), "canonical_event_type"));
  if (canonical) properties.canonicalEventType = canonical;
  const recipient = text(field(body, "recipient_id"));
  if (recipient) properties.providerRecipientId = recipient;
  if (name === InternalEventType.EmailDropped) properties.reason = type;
  if (name === InternalEventType.EmailBounced) {
    const { code, enhanced } = errorCode(payload);
    if (code) properties.errorCode = code;
    if (enhanced) properties.enhancedCode = enhanced;
  }
  if (name === InternalEventType.EmailClicked) {
    properties.engagementClassification = "observed_unqualified";
    const url = text(field(body, "url"));
    if (url) properties.url = url;
    properties.clickedAt = new Date(occurred).toISOString();
  }
  return {
    type: EventType.Track,
    event: name,
    userId: send.userId,
    messageId: eventId,
    timestamp: new Date(occurred).toISOString(),
    properties,
  };
}

function deliveredAt(raw: string, send: Send): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid delivery evidence");
  }
  const body = field(parsed, "data");
  const type = text(field(body, "event_type"));
  const occurred = text(field(body, "occurred_at"));
  if (!type || !occurred) throw new Error("Invalid delivery evidence");
  if (type !== "email.delivered") return null;
  const at = Date.parse(occurred);
  if (!Number.isFinite(at)) throw new Error("Invalid delivery evidence");
  const id = text(field(field(body, "payload"), "id"));
  if (!id || !send.providerMessageId || id !== send.providerMessageId)
    return null;
  return at;
}

export const telnyxInbound: SendingInbound = {
  verify,
  parse,
  classify,
  correlation: (payload) => {
    const id = messageId(payload);
    return id ? eq(newsletterSend.providerMessageId, id) : undefined;
  },
  mismatch: (send, payload) => {
    const id = messageId(payload);
    return !!send.providerMessageId && !!id && send.providerMessageId !== id;
  },
  observed: () => ({}),
  normalize,
  deliveredAt,
};
