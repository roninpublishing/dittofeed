import { Static, Type } from "@sinclair/typebox";
import { createHash } from "crypto";
import { eq, or } from "drizzle-orm";
import {
  jsonParseSafeWithSchema,
  schemaValidate,
} from "isomorphic-lib/src/resultHandling/schemaValidation";
import { isIP } from "net";

import { newsletterSend } from "../db/publisherSchema";
// eslint-disable-next-line import/no-cycle
import { sendgridEventToDF } from "../destinations/sendgrid";
import { BatchTrackData, EventType, SendgridEvent } from "../types";
import { InvalidCallbackError } from "./inboundError";
import {
  InboundClassification,
  InboundNormalizeInput,
  Send,
  SendingInbound,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEXT_FIELD = Type.Optional(Type.String({ maxLength: 1024 }));
const CallbackEvent = Type.Object(
  {
    email: Type.String(),
    event: Type.String(),
    timestamp: Type.Number({
      minimum: -8_640_000_000_000,
      maximum: 8_640_000_000_000,
    }),
    newsletterSendId: TEXT_FIELD,
    sg_message_id: TEXT_FIELD,
    sg_event_id: TEXT_FIELD,
    "smtp-id": TEXT_FIELD,
    ip: Type.Optional(Type.Unknown()),
    url: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: true },
);
type CallbackEvent = Static<typeof CallbackEvent>;
const StoredDeliveryEvent = Type.Object({
  event: Type.String(),
  timestamp: Type.Number(),
  sg_message_id: Type.Optional(Type.String()),
});

function providerIdentity(value: string): string {
  return value.split(".")[0] ?? value;
}

// stored payloads were validated at ingestion
function callback(payload: Record<string, unknown>): CallbackEvent {
  const validated = schemaValidate(payload, CallbackEvent);
  if (validated.isErr()) throw new InvalidCallbackError();
  return validated.value;
}

function eventIdentity(event: CallbackEvent): string {
  return (
    event.sg_event_id ||
    createHash("sha256")
      .update(
        JSON.stringify([
          event.event,
          event.sg_message_id ?? null,
          event["smtp-id"] ?? null,
          event.email.toLowerCase(),
          event.timestamp,
          event.url ?? null,
        ]),
      )
      .digest("hex")
  );
}

function observedSendingIp(event: CallbackEvent): string | undefined {
  // Engagement events carry the reader/proxy IP, not the outbound mail IP.
  return ["processed", "delivered", "deferred", "bounce", "dropped"].includes(
    event.event,
  ) &&
    typeof event.ip === "string" &&
    isIP(event.ip)
    ? event.ip
    : undefined;
}

function sendIdentity(event: CallbackEvent) {
  const sendId =
    event.newsletterSendId && UUID.test(event.newsletterSendId)
      ? event.newsletterSendId
      : null;
  const smtpValue = event["smtp-id"]?.replace(/[<>]/g, "") ?? "";
  const smtp = UUID.test(smtpValue) ? smtpValue : null;
  return or(
    sendId ? eq(newsletterSend.id, sendId) : undefined,
    smtp ? eq(newsletterSend.id, smtp) : undefined,
    smtpValue ? eq(newsletterSend.providerSmtpId, smtpValue) : undefined,
    event.sg_message_id
      ? eq(
          newsletterSend.providerMessageId,
          providerIdentity(event.sg_message_id),
        )
      : undefined,
  );
}

export function newsletterSuppressionReason(event: {
  event: string;
  status?: unknown;
  type?: unknown;
  bounce_classification?: unknown;
}): "complaint" | "invalid_mailbox" | null {
  if (event.event === "spamreport") return "complaint";
  // Provider unsubscribe is local to the newsletter of the immutable send.
  // Explicit publisher opt-outs enter through the authenticated suppression API.
  if (
    event.event === "bounce" &&
    (event.bounce_classification === "Invalid Address" ||
      event.status === "5.1.1")
  )
    return "invalid_mailbox";
  return null;
}

// validated callback payloads
function parse(rawBody: Buffer): Record<string, unknown>[] {
  if (rawBody.length > 2_000_000) throw new InvalidCallbackError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new InvalidCallbackError();
  }
  const validated = schemaValidate(
    parsed,
    Type.Array(CallbackEvent, { maxItems: 1000 }),
  );
  if (validated.isErr()) throw new InvalidCallbackError();
  return validated.value;
}

function classify(payload: Record<string, unknown>): InboundClassification {
  const event = callback(payload);
  const suppression = newsletterSuppressionReason(event);
  let consent: InboundClassification["consent"] = null;
  if (
    event.event === "unsubscribe" ||
    event.event === "group_unsubscribe" ||
    event.event === "group_resubscribe"
  )
    consent = event.event;
  let negative: InboundClassification["negative"] = suppression;
  if (
    !negative &&
    (event.event === "unsubscribe" || event.event === "group_unsubscribe")
  )
    negative = event.event;
  return {
    scope: "message",
    eventId: eventIdentity(event),
    mailbox: event.email,
    occurredAt: new Date(event.timestamp * 1000),
    negative,
    suppression,
    consent,
    acceptsSend: ["processed", "delivered", "open", "click"].includes(
      event.event,
    ),
    domain: null,
  };
}

function normalize(input: InboundNormalizeInput): BatchTrackData | null {
  const { payload, send, tags, eventId } = input;
  const event = callback(payload);
  // Build identity ONLY from the stored send. All callback metadata,
  // including workspaceId/userId/messageId, is discarded.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const sendgridEvent = {
    ...event,
    ...tags,
    event: event.event,
    timestamp: event.timestamp,
    email: event.email,
    workspaceId: send.workspaceId,
    userId: send.userId,
    messageId: send.logicalMessageId,
    "smtp-id": `<${send.id}>`,
    sg_message_id: event.sg_message_id ?? send.providerMessageId ?? send.id,
    sg_event_id: eventId,
  } as SendgridEvent;
  const normalized = sendgridEventToDF({ sendgridEvent });
  return normalized.isOk() && normalized.value.type === EventType.Track
    ? normalized.value
    : null;
}

function deliveredAt(raw: string, send: Send): number | null {
  const parsed = jsonParseSafeWithSchema(raw, StoredDeliveryEvent, {
    method: "standard",
  });
  if (parsed.isErr()) throw new Error("Invalid delivery evidence");
  const event = parsed.value;
  if (
    event.event !== "delivered" ||
    !Number.isFinite(event.timestamp) ||
    Math.abs(event.timestamp * 1000) > 8_640_000_000_000_000
  )
    return null;
  if (
    send.providerMessageId &&
    event.sg_message_id &&
    send.providerMessageId.split(".")[0] !== event.sg_message_id.split(".")[0]
  )
    return null;
  return event.timestamp * 1000;
}

export const sendgridInbound = {
  parse,
  classify,
  correlation: (payload) => sendIdentity(callback(payload)),
  mismatch: (send, payload) => {
    const id = callback(payload).sg_message_id;
    return (
      !!send.providerMessageId &&
      !!id &&
      providerIdentity(send.providerMessageId) !== providerIdentity(id)
    );
  },
  observed: (payload) => {
    const event = callback(payload);
    const smtp = event["smtp-id"];
    const actualIp = observedSendingIp(event);
    return {
      ...(event.event === "processed" && smtp
        ? { providerSmtpId: smtp.replace(/[<>]/g, "") }
        : {}),
      ...(actualIp ? { actualIp } : {}),
    };
  },
  normalize,
  deliveredAt,
} satisfies Omit<SendingInbound, "verify">;
