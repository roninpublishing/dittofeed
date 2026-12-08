/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion */
import { generateKeyPairSync, randomUUID, sign } from "crypto";

import { InternalEventType } from "../types";
import { InvalidCallbackError } from "./inboundError";
import { telnyxInbound } from "./telnyxInbound";
import { Send } from "./types";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("base64");
const timestamp = "1795200000";
const now = Number(timestamp) * 1000;

function signed(body: string, at = timestamp) {
  return {
    rawBody: Buffer.from(body),
    timestamp: at,
    signature: sign(
      null,
      new TextEncoder().encode(`${at}|${body}`),
      keys.privateKey,
    ).toString("base64"),
  };
}

const providerId = randomUUID();
function event(
  type: string,
  payload: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return {
    data: {
      id: randomUUID(),
      event_type: type,
      record_type: "event",
      occurred_at: "2026-12-02T10:00:00.000Z",
      payload: {
        id: providerId,
        to: { email: "Reader@Example.com", kind: "to" },
        ...payload,
      },
      ...extra,
    },
    meta: { attempt: 1 },
  } as Record<string, unknown>;
}
const send = {
  id: randomUUID(),
  workspaceId: randomUUID(),
  userId: "contact-1",
  logicalMessageId: "logical-1",
  providerMessageId: providerId,
  mailboxHash: "hash",
  state: "accepted",
} as unknown as Send;

describe("telnyx signature verification", () => {
  const body = JSON.stringify(event("email.delivered"));
  const valid = { ...signed(body), keys: [{ key: publicKey }], now };

  it("verifies the exact raw bytes with the stored account key", () => {
    expect(telnyxInbound.verify(valid)).toBe(true);
    expect(
      telnyxInbound.verify({ ...valid, rawBody: Buffer.from(`${body} `) }),
    ).toBe(false);
  });

  it("rejects a bad signature, a foreign key and malformed headers", () => {
    const other = generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64");
    expect(telnyxInbound.verify({ ...valid, keys: [{ key: other }] })).toBe(
      false,
    );
    expect(telnyxInbound.verify({ ...valid, signature: "AAAA" })).toBe(false);
    expect(telnyxInbound.verify({ ...valid, timestamp: "abc" })).toBe(false);
    expect(telnyxInbound.verify({ ...valid, keys: [] })).toBe(false);
  });

  it.each([-301, 301])(
    "rejects a correctly signed callback %s seconds from now",
    (offset) => {
      expect(telnyxInbound.verify({ ...valid, now: now + offset * 1000 })).toBe(
        false,
      );
    },
  );

  it("accepts any listed key and skips an expired one", () => {
    expect(
      telnyxInbound.verify({
        ...valid,
        keys: [{ key: "bad" }, { key: publicKey }],
      }),
    ).toBe(true);
    expect(
      telnyxInbound.verify({
        ...valid,
        keys: [
          { key: publicKey, validUntil: new Date(now - 1000).toISOString() },
        ],
      }),
    ).toBe(false);
    expect(
      telnyxInbound.verify({
        ...valid,
        keys: [
          { key: publicKey, validUntil: new Date(now + 1000).toISOString() },
        ],
      }),
    ).toBe(true);
  });
});

describe("telnyx envelope parsing", () => {
  it("returns the validated event as the only payload", () => {
    const raw = event("email.delivered");
    expect(telnyxInbound.parse(Buffer.from(JSON.stringify(raw)))).toEqual([
      raw,
    ]);
  });

  it.each<[string, Buffer]>([
    ["invalid JSON", Buffer.from("{")],
    ["a JSON array", Buffer.from("[]")],
    ["a missing data object", Buffer.from('{"meta":{}}')],
    [
      "a non-UUID event id",
      Buffer.from(
        JSON.stringify(event("email.delivered", {}, { id: "not-a-uuid" })),
      ),
    ],
    [
      "a malformed timestamp",
      Buffer.from(
        JSON.stringify(
          event("email.delivered", {}, { occurred_at: "yesterday" }),
        ),
      ),
    ],
    ["a body over 1 MB", Buffer.alloc(1_000_001, 0x20)],
    ["bytes that are not UTF-8", Buffer.from([0x7b, 0xff, 0xfe, 0x7d])],
  ])("rejects %s", (_name, body) => {
    expect(() => telnyxInbound.parse(body)).toThrow(InvalidCallbackError);
  });
});

describe("telnyx classification", () => {
  const classify = (raw: Record<string, unknown>) =>
    telnyxInbound.classify(raw);

  it("flags complaints and keeps them out of newsletter consent", () => {
    const raw = event("email.complained");
    expect(classify(raw)).toMatchObject({
      scope: "message",
      eventId: (raw.data as { id: string }).id,
      mailbox: "Reader@Example.com",
      negative: "complaint",
      suppression: "complaint",
      consent: null,
    });
  });

  it("maps a hard bounce on an invalid mailbox to the invalid_mailbox suppression", () => {
    expect(
      classify(
        event("email.bounced", {
          error_evidence: { code: "30001", enhanced_code: "5.1.1" },
        }),
      ),
    ).toMatchObject({
      negative: "invalid_mailbox",
      suppression: "invalid_mailbox",
    });
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "a policy hard bounce",
      { error_evidence: { code: "30001", enhanced_code: "5.7.1" } },
    ],
    [
      "a mailbox full bounce",
      { error_evidence: { code: "30001", enhanced_code: "5.2.2" } },
    ],
    [
      "a deferral bounce",
      { error_evidence: { code: "30002", enhanced_code: "4.2.2" } },
    ],
    ["an expiry", { error_evidence: { code: "30005" } }],
    ["a bounce without evidence", {}],
  ])("does not suppress %s", (_name, payload) => {
    expect(classify(event("email.bounced", payload))).toMatchObject({
      negative: null,
      suppression: null,
    });
  });

  it("treats an unsubscribe as an ordinary newsletter consent change", () => {
    expect(classify(event("email.unsubscribed"))).toMatchObject({
      negative: "unsubscribe",
      suppression: null,
      consent: "unsubscribe",
    });
  });

  it.each([
    ["email.queued", true],
    ["email.sent", true],
    ["email.delivered", true],
    ["email.clicked", true],
    ["email.failed", false],
    ["email.sandbox", false],
  ])("%s confirms acceptance: %s", (type, accepts) => {
    expect(classify(event(type)).acceptsSend).toBe(accepts);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a copy recipient", { cc: { email: "reader@example.com" } }],
    [
      "a redacted blind copy",
      { bcc: { email: "redacted+sha256:1234567890123456@bcc.invalid" } },
    ],
    ["an array of recipients", { to: [{ email: "reader@example.com" }] }],
    ["a copy kind", { to: { email: "reader@example.com", kind: "cc" } }],
    ["a non-string email", { to: { email: 123 } }],
  ])("attributes no mailbox to %s", (_name, payload) => {
    expect(classify(event("email.delivered", payload)).mailbox).toBeNull();
  });

  it("classifies domain lifecycle events without a mailbox", () => {
    const raw = event(
      "email_domain.suspended",
      { id: randomUUID(), domain: "News.Example.com.", to: undefined },
      {},
    );
    expect(classify(raw)).toMatchObject({
      scope: "domain",
      mailbox: null,
      negative: null,
      domain: { name: "news.example.com", change: "suspended" },
    });
    expect(
      classify(event("email_domain.created", { domain: "x.example.com" }))
        .domain,
    ).toBeNull();
  });

  it("correlates by provider message id and flags a different stored id", () => {
    const raw = event("email.delivered");
    expect(telnyxInbound.correlation(raw)).toBeDefined();
    expect(
      telnyxInbound.correlation(event("email.delivered", { id: "x" })),
    ).toBeUndefined();
    expect(telnyxInbound.mismatch(send, raw)).toBe(false);
    expect(
      telnyxInbound.mismatch({ ...send, providerMessageId: randomUUID() }, raw),
    ).toBe(true);
  });
});

describe("telnyx normalization", () => {
  const normalize = (raw: Record<string, unknown>) =>
    telnyxInbound.normalize({
      payload: raw,
      send,
      tags: { workspaceId: "tag-workspace", journeyId: "journey-1" },
      eventId: (raw.data as { id: string }).id,
    });

  it("takes identity only from the stored send and never from callback metadata", () => {
    const raw = event("email.delivered", {
      metadata: {
        workspaceId: "forged",
        userId: "attacker",
        messageId: "forged",
      },
    });
    expect(normalize(raw)).toMatchObject({
      event: InternalEventType.EmailDelivered,
      userId: send.userId,
      timestamp: "2026-12-02T10:00:00.000Z",
      properties: {
        workspaceId: send.workspaceId,
        userId: send.userId,
        messageId: send.logicalMessageId,
        journeyId: "journey-1",
        email: "Reader@Example.com",
        provider: "Telnyx",
        providerMessageId: providerId,
        evidenceSource: "telnyx_webhook",
      },
    });
  });

  it.each<[string, string]>([
    ["email.queued", InternalEventType.EmailProcessed],
    ["email.sent", InternalEventType.EmailProcessed],
    ["email.bounced", InternalEventType.EmailBounced],
    ["email.complained", InternalEventType.EmailMarkedSpam],
    ["email.failed", InternalEventType.EmailDropped],
    ["email.cancelled", InternalEventType.EmailDropped],
    ["email.daily_limit_exceeded", InternalEventType.EmailDropped],
    ["email.clicked", InternalEventType.EmailClicked],
  ])("maps %s", (type, name) => {
    expect(normalize(event(type))?.event).toBe(name);
  });

  it("carries the clicked url and time on a click", () => {
    const raw = event("email.clicked", { url: "https://example.com/story" });
    expect(telnyxInbound.classify(raw)).toMatchObject({
      negative: null,
      suppression: null,
      acceptsSend: true,
    });
    expect(normalize(raw)).toMatchObject({
      event: InternalEventType.EmailClicked,
      messageId: (raw.data as { id: string }).id,
      properties: {
        url: "https://example.com/story",
        clickedAt: "2026-12-02T10:00:00.000Z",
        engagementClassification: "observed_unqualified",
      },
    });
  });

  it.each([
    "email.opened",
    "email.deferred",
    "email.sandbox",
    "email.unsubscribed",
  ])("keeps %s raw only, never a native open", (type) => {
    expect(normalize(event(type))).toBeNull();
  });

  it("adds bounce codes without the raw SMTP text", () => {
    const item = normalize(
      event("email.bounced", {
        error_evidence: {
          code: "30001",
          enhanced_code: "5.1.1",
          message: "550 reader@example.com rejected",
        },
      }),
    );
    expect(item?.properties).toMatchObject({
      errorCode: "30001",
      enhancedCode: "5.1.1",
    });
    expect(JSON.stringify(item?.properties)).not.toContain("550 reader");
  });
});

describe("telnyx delivery evidence", () => {
  it("returns the delivery time for the stored message and nothing for other events or messages", () => {
    const delivered = JSON.stringify(event("email.delivered"));
    expect(telnyxInbound.deliveredAt(delivered, send)).toBe(
      Date.parse("2026-12-02T10:00:00.000Z"),
    );
    expect(
      telnyxInbound.deliveredAt(JSON.stringify(event("email.sent")), send),
    ).toBeNull();
    expect(
      telnyxInbound.deliveredAt(delivered, {
        ...send,
        providerMessageId: randomUUID(),
      }),
    ).toBeNull();
  });

  it("fails closed on evidence that is not a Telnyx event", () => {
    expect(() => telnyxInbound.deliveredAt("not json", send)).toThrow(
      "Invalid delivery evidence",
    );
    expect(() =>
      telnyxInbound.deliveredAt('{"event":"delivered","timestamp":1}', send),
    ).toThrow("Invalid delivery evidence");
  });
});
