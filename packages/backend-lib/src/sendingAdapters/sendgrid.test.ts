import { MailDataRequired } from "@sendgrid/mail";
import { err, ok } from "neverthrow";

import * as sendgrid from "../destinations/sendgrid";
import { InternalEventType } from "../types";
import { normalizeEnvelope } from "./envelope";
import { submitOutcomeUpdate } from "./outcome";
import { sendgridAdapter } from "./sendgrid";
import {
  EnvelopeV1,
  EnvelopeV2,
  SendgridRequest,
  SubmitOutcome,
} from "./types";

const request: SendgridRequest = {
  provider: "SendGrid",
  mailData: {
    to: "subscriber@example.com",
    from: "editor@example.com",
    subject: "Subject",
    html: "<p>Body</p>",
  },
  region: "global",
};
const NOW = new Date("2026-12-02T12:00:00Z");

function submit() {
  return sendgridAdapter.submit({ credential: "restricted-key", request });
}

describe("sendgrid adapter submit", () => {
  let sendMail: jest.SpyInstance;
  beforeEach(() => {
    sendMail = jest.spyOn(sendgrid, "sendMail");
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("passes the credential, request and region to the provider client", async () => {
    sendMail.mockResolvedValue(
      ok({ statusCode: 202, body: {}, headers: { "x-message-id": "id" } }),
    );
    await sendgridAdapter.submit({
      credential: "restricted-key",
      request: { ...request, region: "eu" },
    });
    expect(sendMail).toHaveBeenCalledWith({
      apiKey: "restricted-key",
      mailData: request.mailData,
      region: "eu",
    });
  });

  it.each<[string, unknown, SubmitOutcome, object]>([
    [
      "202 with an id",
      ok({
        statusCode: 202,
        body: {},
        headers: { "x-message-id": "abc.filter0" },
      }),
      { kind: "accepted", providerMessageId: "abc" },
      { state: "accepted", providerMessageId: "abc", error: null },
    ],
    [
      "202 without an id",
      ok({ statusCode: 202, body: {}, headers: {} }),
      { kind: "accepted", providerMessageId: null },
      { state: "accepted", providerMessageId: null, error: null },
    ],
    [
      "other 2xx",
      ok({ statusCode: 200, body: {}, headers: { "x-message-id": "abc" } }),
      {
        kind: "unknown",
        reason: "unexpected_response",
        providerMessageId: "abc",
      },
      {
        state: "unknown",
        providerMessageId: "abc",
        error: "Unexpected provider response",
      },
    ],
    [
      "empty success body",
      ok(null),
      {
        kind: "unknown",
        reason: "unexpected_response",
        providerMessageId: null,
      },
      {
        state: "unknown",
        providerMessageId: null,
        error: "Unexpected provider response",
      },
    ],
    [
      "429",
      err({ code: 429 }),
      { kind: "rate_limited", status: 429 },
      { state: "queued", error: "Provider status 429" },
    ],
    [
      "401",
      err({ code: 401 }),
      { kind: "refused_truck", status: 401 },
      { state: "queued", error: "Provider status 401" },
    ],
    [
      "403",
      err({ code: 403 }),
      { kind: "refused_scope", status: 403 },
      { state: "queued", error: "Provider status 403" },
    ],
    ...[400, 404, 413, 422].map(
      (status): [string, unknown, SubmitOutcome, object] => [
        String(status),
        err({ code: status }),
        { kind: "rejected_message", status },
        { state: "rejected", error: `Provider status ${status}` },
      ],
    ),
    ...[408, 500, 503].map(
      (status): [string, unknown, SubmitOutcome, object] => [
        String(status),
        err({ code: status }),
        { kind: "unknown", reason: "provider_status", status },
        { state: "unknown", error: `Provider status ${status}` },
      ],
    ),
    [
      "thrown request",
      new Error("socket closed after request"),
      { kind: "unknown", reason: "uncertain" },
      {
        state: "unknown",
        error: "Acceptance uncertain; automatic retry disabled",
      },
    ],
  ])(
    "classifies %s as today's outcome",
    async (_name, respond, outcome, update) => {
      if (respond instanceof Error) sendMail.mockRejectedValue(respond);
      else sendMail.mockResolvedValue(respond);
      const result = await submit();
      expect(result).toEqual(outcome);
      expect(submitOutcomeUpdate(result, NOW)).toMatchObject(update);
    },
  );

  it("requeues the failover classes at once and schedules the 60 second retry for the other non-accepted classes", () => {
    const retry = new Date(NOW.getTime() + 60_000);
    const failover: SubmitOutcome[] = [
      { kind: "rate_limited", status: 429 },
      { kind: "refused_truck", status: 401 },
      { kind: "refused_scope", status: 403 },
    ];
    for (const outcome of failover)
      expect(submitOutcomeUpdate(outcome, NOW)).toMatchObject({
        state: "queued",
        nextAttemptAt: NOW,
      });
    const delayed: SubmitOutcome[] = [
      { kind: "rejected_message", status: 400 },
      { kind: "unknown", reason: "provider_status", status: 502 },
    ];
    for (const outcome of delayed)
      expect(submitOutcomeUpdate(outcome, NOW).nextAttemptAt).toEqual(retry);
    expect(
      submitOutcomeUpdate({ kind: "unknown", reason: "uncertain" }, NOW),
    ).not.toHaveProperty("nextAttemptAt");
    expect(
      submitOutcomeUpdate({ kind: "accepted", providerMessageId: null }, NOW),
    ).not.toHaveProperty("nextAttemptAt");
  });
});

describe("sendgrid adapter request building", () => {
  const sendId = "7f5f6a2c-7fa1-4f5e-9c0e-1b7a6c3f1c11";
  const v2: EnvelopeV2 = {
    version: 2,
    newsletterSendId: sendId,
    mailData: {
      from: { email: "editor@example.com", name: "Editor" },
      to: "subscriber@example.com",
      subject: "Subject",
      html: "<p>Body</p>",
      headers: { "List-Unsubscribe": "<https://example.com/u>" },
    },
    success: {
      type: InternalEventType.MessageSent,
      variant: {
        type: "Email",
        from: "editor@example.com",
        to: "subscriber@example.com",
        body: "<p>Body</p>",
        subject: "Subject",
      },
    },
    tags: { workspaceId: "w", userId: "u", messageId: "m", templateId: "t" },
    recipients: ["subscriber@example.com"],
  };

  it("adds the pool, customArgs and message id at submit and never stores them", () => {
    const built = sendgridAdapter.buildRequest(
      { ...v2, lane: { providerPoolName: "pool-one" } },
      { sendId, lane: { providerPoolName: "pool-one" }, region: "eu" },
    );
    expect(built.region).toBe("eu");
    expect(built.mailData).toMatchObject({
      to: "subscriber@example.com",
      from: { email: "editor@example.com", name: "Editor" },
      html: "<p>Body</p>",
      ipPoolName: "pool-one",
      customArgs: { ...v2.tags, newsletterSendId: sendId },
      headers: {
        "List-Unsubscribe": "<https://example.com/u>",
        "X-Message-ID": sendId,
      },
    });
    expect(Object.keys(v2.mailData)).not.toEqual(
      expect.arrayContaining(["ipPoolName", "customArgs"]),
    );
    expect(v2.mailData.headers).not.toHaveProperty("X-Message-ID");
  });

  it("omits the pool in automatic selection", () => {
    const built = sendgridAdapter.buildRequest(v2, {
      sendId,
      lane: {},
      region: "global",
    });
    expect(built.mailData).not.toHaveProperty("ipPoolName");
  });

  it("sends a decoded v1 envelope exactly as baked, without re-adding the pool", () => {
    const baked: MailDataRequired = {
      to: "subscriber@example.com",
      from: "editor@example.com",
      subject: "Subject",
      html: "<p>Body</p>",
      ipPoolName: "pool-one",
      customArgs: { templateId: "t", newsletterSendId: sendId },
      headers: { "X-Message-ID": sendId },
    };
    const v1: EnvelopeV1 = {
      mailData: baked,
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: "Email",
          from: "editor@example.com",
          to: "subscriber@example.com",
          body: "<p>Body</p>",
          subject: "Subject",
          provider: { type: "SendGrid" },
        },
      },
      tags: { templateId: "t" },
      recipients: ["subscriber@example.com"],
      providerPoolName: "pool-one",
      region: "eu",
    };
    const decoded = normalizeEnvelope(v1, sendId);
    expect(decoded.lane).toEqual({ providerPoolName: "pool-one" });
    const built = sendgridAdapter.buildRequest(decoded, {
      sendId,
      lane: decoded.lane ?? {},
      region: "global",
    });
    expect(built.mailData).toEqual({
      ...baked,
      trackingSettings: {
        openTracking: { enable: false },
        subscriptionTracking: { enable: false },
        ganalytics: { enable: false },
      },
    });
    expect(built.region).toBe("eu");
  });

  it.each([
    ["off", { clickTracking: { enable: false, enableText: false } }],
    ["provider", { clickTracking: { enable: true, enableText: false } }],
    [undefined, {}],
  ] as const)("sets click tracking %s per email and keeps the rest off", (mode, click) => {
    const built = sendgridAdapter.buildRequest(
      { ...v2, ...(mode ? { clickTracking: mode } : {}) },
      { sendId, lane: {}, region: "global" },
    );
    expect(built.mailData.trackingSettings).toEqual({
      ...click,
      openTracking: { enable: false },
      subscriptionTracking: { enable: false },
      ganalytics: { enable: false },
    });
  });
});
