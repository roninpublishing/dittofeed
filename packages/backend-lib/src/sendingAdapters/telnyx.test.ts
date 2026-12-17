/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/unbound-method */
import axios from "axios";

import { installNewsletterSecretFixture } from "../../test/newsletterSecretFixture";
import { encryptNewsletterSecret } from "../newsletterSecrets";
import { BREAKER_DEFAULTS } from "../routing/breaker";
import { attemptOutcome, submitOutcomeUpdate } from "./outcome";
import { classifyTelnyxResponse, telnyxAdapter, telnyxBody } from "./telnyx";
import { TelnyxHttpResponse } from "./telnyxClient";
import {
  clearTelnyxLiveInspections,
  inspectTelnyxTruck,
} from "./telnyxInspect";
import {
  NeutralEnvelope,
  SendingTruck,
  SubmitOutcome,
  TelnyxRequest,
} from "./types";

jest.mock("axios");
const request = jest.mocked(axios.request);

const sendId = "4b0f0c64-1d6c-4a42-9fb1-5a0a6d9a4c11";
const attemptId = "9a1d5f0e-6c2e-4f7a-8f55-0d9f2b7c1e22";
const messageId = "b0c7e8cb-6227-4c74-9f32-c7f80c30934b";
const NOW = new Date("2026-12-02T15:30:00Z");

function reply(
  status: number,
  data: unknown = {},
  headers: Record<string, string> = {},
): TelnyxHttpResponse {
  return { status, data, header: (name) => headers[name.toLowerCase()] };
}
function axiosReply(
  status: number,
  data: unknown = {},
  headers: Record<string, string> = {},
) {
  return { status, data, headers };
}

function envelope(overrides: Partial<NeutralEnvelope> = {}): NeutralEnvelope {
  return {
    version: 2,
    newsletterSendId: sendId,
    mailData: {
      from: { email: "editor@news.example.com", name: "Editor" },
      to: "reader@example.com",
      subject: "Issue 1",
      html: "<p>Hello</p>",
      replyTo: "reply@news.example.com",
      headers: {
        "List-Unsubscribe": "<https://df.example.com/unsubscribe?x=1>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        "List-ID": "<list.news.example.com>",
      },
    },
    success: {
      type: "MessageSent",
      variant: { type: "Email" },
    } as unknown as NeutralEnvelope["success"],
    tags: {
      workspaceId: "workspace-1",
      userId: "reader-user-id",
      messageId: "logical-1",
      broadcastId: "broadcast-1",
    },
    recipients: ["reader@example.com"],
    subscriptionGroupId: "group-1",
    ...overrides,
  };
}

describe("telnyx request building", () => {
  it("turns tracking off per send, keeps our unsubscribe headers and adds nothing of Telnyx's", () => {
    const built = telnyxAdapter.buildRequest(envelope(), {
      sendId,
      lane: {},
      region: "global",
      attemptId,
      sandbox: false,
    });
    expect(built.provider).toBe("Telnyx");
    expect(built.idempotencyKey).toBe(attemptId);
    expect(built.body).toMatchObject({
      from: { email: "editor@news.example.com", name: "Editor" },
      to: [{ email: "reader@example.com" }],
      subject: "Issue 1",
      html_body: "<p>Hello</p>",
      reply_to: "reply@news.example.com",
      tracking_settings: { open_tracking: false, click_tracking: false },
      sandbox_mode: false,
      headers: {
        "List-Unsubscribe": "<https://df.example.com/unsubscribe?x=1>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        "List-ID": "<list.news.example.com>",
        "X-Message-ID": sendId,
      },
    });
    expect(built.body).not.toHaveProperty("group_id");
    expect(built.body.html_body).toBe("<p>Hello</p>");
  });

  it.each([
    ["off", false],
    ["provider", true],
    [undefined, false],
  ] as const)("sets click tracking %s per send with opens off", (mode, click) => {
    const body = telnyxBody(
      envelope(mode ? { clickTracking: mode } : {}),
      { sendId, sandbox: false },
    );
    expect(body.tracking_settings).toEqual({
      open_tracking: false,
      click_tracking: click,
    });
  });

  it("carries the send id in metadata and never the contact id", () => {
    const { metadata } = telnyxBody(envelope(), { sendId, sandbox: false });
    expect(metadata).toEqual({
      workspaceId: "workspace-1",
      messageId: "logical-1",
      broadcastId: "broadcast-1",
      newsletterSendId: sendId,
      subscriptionGroupId: "group-1",
    });
  });

  it("marks sandbox requests and parses a display-name From string", () => {
    const body = telnyxBody(
      envelope({
        mailData: {
          ...envelope().mailData,
          from: "Editor Name <editor@news.example.com>",
        },
      }),
      { sendId, sandbox: true },
    );
    expect(body.sandbox_mode).toBe(true);
    expect(body.from).toEqual({
      email: "editor@news.example.com",
      name: "Editor Name",
    });
  });

  it("refuses to build without an attempt id", () => {
    expect(() =>
      telnyxAdapter.buildRequest(envelope(), {
        sendId,
        lane: {},
        region: "global",
      }),
    ).toThrow("attempt id");
  });
});

describe("telnyx canSend guards", () => {
  const truck = {} as SendingTruck;
  const big = (bytes: number) => "a".repeat(bytes);

  it("accepts an ordinary single-recipient message", () => {
    expect(telnyxAdapter.canSend(envelope(), truck)).toEqual({ ok: true });
  });

  it.each<[string, Partial<NeutralEnvelope>, string]>([
    [
      "several recipients",
      { recipients: ["a@example.com", "b@example.com"] },
      "single_recipient_required",
    ],
    [
      "a reserved header",
      {
        mailData: {
          ...envelope().mailData,
          headers: { "Idempotency-Key": "x" },
        },
      },
      "headers_invalid",
    ],
    [
      "a header with a line break",
      {
        mailData: { ...envelope().mailData, headers: { "X-A": "a\r\nb" } },
      },
      "headers_invalid",
    ],
    [
      "a body over 1 MB",
      { mailData: { ...envelope().mailData, html: big(1_000_001) } },
      "body_too_large",
    ],
    [
      "attachments pushing the message over 25 MB",
      {
        mailData: {
          ...envelope().mailData,
          attachments: [{ filename: "a.bin", content: big(33_400_000) }],
        },
      },
      "message_too_large",
    ],
    [
      "a keyed request over 8 MB",
      {
        mailData: {
          ...envelope().mailData,
          attachments: [{ filename: "a.bin", content: big(8_100_000) }],
        },
      },
      "request_too_large",
    ],
  ])("rejects %s", (_name, overrides, reason) => {
    expect(telnyxAdapter.canSend(envelope(overrides), truck)).toEqual({
      ok: false,
      reason,
    });
  });
});

describe("telnyx outcome mapping", () => {
  const accepted = (status = "queued") => ({
    data: {
      record_type: "email_message",
      id: messageId,
      status,
    },
  });
  const errors = (code: string, detail = "", meta?: unknown) => ({
    errors: [{ code, detail, ...(meta ? { meta } : {}) }],
  });
  const midnight = new Date("2026-12-03T00:00:00Z");

  it.each<[string, TelnyxHttpResponse, SubmitOutcome]>([
    [
      "202 queued",
      reply(202, accepted()),
      {
        kind: "accepted",
        providerMessageId: messageId,
        sandbox: false,
        reputationWarning: false,
      },
    ],
    [
      "202 sandbox",
      reply(202, accepted("sandbox")),
      {
        kind: "accepted",
        providerMessageId: messageId,
        sandbox: true,
        reputationWarning: false,
      },
    ],
    [
      "202 with the reputation warning header",
      reply(202, accepted(), { "x-telnyx-reputation-warning": "warn" }),
      {
        kind: "accepted",
        providerMessageId: messageId,
        sandbox: false,
        reputationWarning: true,
      },
    ],
    [
      "202 with the only recipient suppressed",
      reply(202, {
        ...accepted(),
        suppressed: [{ to: "reader@example.com", reason: "hard_bounce" }],
      }),
      {
        kind: "rejected_message",
        status: 202,
        code: "recipient_suppressed",
        suppressed: [{ reason: "hard_bounce" }],
      },
    ],
    [
      "202 with a malformed body",
      reply(202, { data: { id: "not-a-uuid" } }),
      {
        kind: "unknown",
        reason: "unexpected_response",
        providerMessageId: null,
      },
    ],
    [
      "another 2xx",
      reply(200, accepted()),
      {
        kind: "unknown",
        reason: "unexpected_response",
        providerMessageId: null,
      },
    ],
    [
      "429 daily limit",
      reply(429, errors("10011")),
      { kind: "refused_truck", status: 429, code: "10011", until: midnight },
    ],
    [
      "429 graduation limit with Retry-After",
      reply(429, errors("domain_graduation_limit_exceeded"), {
        "retry-after": "3600",
      }),
      {
        kind: "refused_scope",
        status: 429,
        scope: "domain",
        code: "domain_graduation_limit_exceeded",
        until: new Date("2026-12-02T16:30:00Z"),
      },
    ],
    [
      "429 graduation limit with only a meta hint",
      reply(
        429,
        errors("domain_graduation_limit_exceeded", "", {
          retry_after_seconds: 120,
        }),
      ),
      {
        kind: "refused_scope",
        status: 429,
        scope: "domain",
        code: "domain_graduation_limit_exceeded",
        until: new Date("2026-12-02T15:32:00Z"),
      },
    ],
    [
      "429 graduation limit without any hint",
      reply(429, errors("domain_graduation_limit_exceeded")),
      {
        kind: "refused_scope",
        status: 429,
        scope: "domain",
        code: "domain_graduation_limit_exceeded",
        until: midnight,
      },
    ],
    [
      "429 reputation suspended",
      reply(429, errors("reputation_suspended")),
      {
        kind: "refused_scope",
        status: 429,
        scope: "domain",
        suspended: true,
        code: "reputation_suspended",
        until: midnight,
      },
    ],
    [
      "429 edge rate limit with x-ratelimit-reset",
      reply(429, {}, { "x-ratelimit-reset": "30" }),
      {
        kind: "rate_limited",
        status: 429,
        until: new Date("2026-12-02T15:30:30Z"),
      },
    ],
    [
      "429 edge rate limit without a hint",
      reply(429),
      { kind: "rate_limited", status: 429 },
    ],
    [
      "401",
      reply(401, errors("10006")),
      { kind: "refused_truck", status: 401, code: "10006" },
    ],
    [
      "403 10007 for an unverified domain",
      reply(403, errors("10007", "Sending domain is not verified")),
      {
        kind: "refused_scope",
        status: 403,
        scope: "domain",
        code: "10007",
      },
    ],
    [
      "403 10007 without a usable detail",
      reply(403, errors("10007")),
      {
        kind: "refused_scope",
        status: 403,
        scope: "domain",
        code: "10007",
      },
    ],
    [
      "403 10007 for a trial recipient",
      reply(
        403,
        errors(
          "10007",
          "Trial accounts can only send to the account owner's verified email address",
        ),
      ),
      { kind: "rejected_message", status: 403, code: "10007" },
    ],
    [
      "409 10036 while the original is in flight",
      reply(409, errors("10036")),
      { kind: "unknown", reason: "in_flight" },
    ],
    [
      "422 10027 for a reused key",
      reply(422, errors("10027")),
      { kind: "unknown", reason: "idempotency_conflict" },
    ],
    [
      "422 recipient_suppressed",
      reply(422, {
        ...errors("recipient_suppressed"),
        suppressed: [{ to: "reader@example.com", reason: "spam_complaint" }],
      }),
      {
        kind: "rejected_message",
        status: 422,
        code: "recipient_suppressed",
        suppressed: [{ reason: "spam_complaint" }],
      },
    ],
    ...[400, 404, 413, 422].map(
      (status): [string, TelnyxHttpResponse, SubmitOutcome] => [
        String(status),
        reply(status, errors("10015")),
        { kind: "rejected_message", status, code: "10015" },
      ],
    ),
    [
      "408",
      reply(408),
      { kind: "unknown", reason: "provider_status", status: 408 },
    ],
    [
      "503 10016",
      reply(503, errors("10016")),
      { kind: "unknown", reason: "provider_status", status: 503 },
    ],
    [
      "500",
      reply(500),
      { kind: "unknown", reason: "provider_status", status: 500 },
    ],
  ])("%s", (_name, response, expected) => {
    expect(classifyTelnyxResponse(response, NOW)).toEqual(expected);
  });

  it("returns uncertain when the request throws", async () => {
    request.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(
      telnyxAdapter.submit({
        credential: "key",
        request: telnyxAdapter.buildRequest(envelope(), {
          sendId,
          lane: {},
          region: "global",
          attemptId,
        }),
      }),
    ).resolves.toEqual({ kind: "unknown", reason: "uncertain" });
  });

  it("never turns an unknown outcome into a fault, a refusal or a requeue", () => {
    for (const outcome of [
      { kind: "unknown", reason: "in_flight" },
      { kind: "unknown", reason: "idempotency_conflict" },
      { kind: "unknown", reason: "uncertain" },
    ] as SubmitOutcome[]) {
      expect(attemptOutcome(outcome, NOW, BREAKER_DEFAULTS)).toMatchObject({
        state: "unknown",
        requeue: false,
        release: false,
        deferUntil: null,
      });
      expect(submitOutcomeUpdate(outcome, NOW).state).toBe("unknown");
    }
  });

  it("defers a daily limit to the provider hint and keeps its consumed budget, while a credential refusal returns it", () => {
    const daily = attemptOutcome(
      { kind: "refused_truck", status: 429, code: "10011", until: midnight },
      NOW,
      BREAKER_DEFAULTS,
    );
    expect(daily).toMatchObject({
      state: "refused",
      requeue: true,
      release: false,
      deferUntil: midnight,
      providerCode: "10011",
    });
    expect(
      attemptOutcome(
        { kind: "refused_truck", status: 401 },
        NOW,
        BREAKER_DEFAULTS,
      ),
    ).toMatchObject({ release: true, requeue: true });
  });

  it("ends a provider-suppressed send as suppressed, not rejected", () => {
    const outcome: SubmitOutcome = {
      kind: "rejected_message",
      status: 422,
      code: "recipient_suppressed",
      suppressed: [{ reason: "hard_bounce" }],
    };
    expect(submitOutcomeUpdate(outcome, NOW).state).toBe("suppressed");
    expect(attemptOutcome(outcome, NOW, BREAKER_DEFAULTS)).toMatchObject({
      state: "rejected",
      release: true,
      providerCode: "recipient_suppressed",
    });
  });
});

describe("telnyx submission and replay", () => {
  beforeEach(() => request.mockReset());

  it("posts with the attempt id as the Idempotency-Key and replays identical bytes", async () => {
    request.mockResolvedValue(
      axiosReply(202, {
        data: { record_type: "email_message", id: messageId, status: "queued" },
      }),
    );
    const built = telnyxAdapter.buildRequest(envelope(), {
      sendId,
      lane: {},
      region: "global",
      attemptId,
    });
    await telnyxAdapter.submit({ credential: "secret-key", request: built });
    await telnyxAdapter.submit({ credential: "secret-key", request: built });
    const [first, second] = request.mock.calls.map(([config]) => config);
    expect(first).toMatchObject({
      method: "POST",
      url: "https://api.telnyx.com/v2/email_messages",
      maxRedirects: 0,
      headers: {
        Authorization: "Bearer secret-key",
        "Idempotency-Key": attemptId,
      },
    });
    expect(second?.headers).toMatchObject({ "Idempotency-Key": attemptId });
    expect(second?.data).toBe(first?.data);
    expect(JSON.parse(first?.data as string)).toMatchObject({
      tracking_settings: { open_tracking: false, click_tracking: false },
    });
  });

  it("looks the message up by send id metadata", async () => {
    const lookup = (items: unknown[], status = 200) =>
      request.mockResolvedValueOnce(axiosReply(status, { data: items }));
    const run = () =>
      telnyxAdapter.reconcile!({ credential: "k", attemptId, sendId });
    lookup([
      {
        id: messageId,
        status: "queued",
        metadata: { newsletterSendId: sendId },
      },
    ]);
    await expect(run()).resolves.toEqual({
      kind: "accepted",
      providerMessageId: messageId,
    });
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      method: "GET",
      url: "https://api.telnyx.com/v2/email_messages",
      params: { "filter[metadata]": `newsletterSendId=${sendId}` },
    });
    lookup([]);
    await expect(run()).resolves.toEqual({ kind: "absent" });
    lookup([
      {
        id: messageId,
        status: "failed",
        metadata: { newsletterSendId: sendId },
      },
    ]);
    await expect(run()).resolves.toEqual({ kind: "unknown" });
    lookup([], 500);
    await expect(run()).resolves.toEqual({ kind: "unknown" });
    request.mockRejectedValueOnce(new Error("down"));
    await expect(run()).resolves.toEqual({ kind: "unknown" });
  });

  it("declares capabilities and settings without IP lanes or capacity scopes of its own", () => {
    expect(telnyxAdapter.capabilities).toMatchObject({
      automatic: true,
      pool: false,
      ip: false,
      idempotency: "key_24h",
      lookupByMetadata: true,
    });
    expect(
      telnyxAdapter.capacityScopes(
        {
          publisherId: "p",
          recipientCount: 1,
          accountId: "a",
          candidateIpIds: [],
        },
        {} as SendingTruck,
        NOW,
      ),
    ).toEqual([]);
    expect(telnyxAdapter.settings.groups.map((group) => group.key)).toEqual([
      "tracking",
      "domains",
      "webhooks",
    ]);
  });

  it("builds a request body the idempotency key can be paired with", () => {
    const built: TelnyxRequest = telnyxAdapter.buildRequest(envelope(), {
      sendId,
      lane: {},
      region: "global",
      attemptId,
    });
    expect(Object.keys(built).sort()).toEqual([
      "body",
      "idempotencyKey",
      "provider",
    ]);
  });
});

describe("telnyx readiness inspection", () => {
  let restore: () => void;
  const callback = "https://df.example.com";
  const connectionId = "5a4dbb02-a63c-4c53-a4f7-6a2b0f8fd8d1";
  const url = `${callback}/api/public/webhooks/telnyx/connections/${connectionId}`;
  const allEvents = [
    "email.delivered",
    "email.bounced",
    "email.failed",
    "email.complained",
    "email.unsubscribed",
    "email_domain.verified",
    "email_domain.degraded",
    "email_domain.suspended",
  ];
  beforeEach(() => {
    restore = installNewsletterSecretFixture();
    request.mockReset();
    clearTelnyxLiveInspections();
  });
  afterEach(() => restore());

  function truck(
    overrides: {
      webhookKeys?: { key: string }[];
      callbackBaseUrl?: string | null;
      senderDomains?: string[];
      apiKey?: boolean;
    } = {},
  ): SendingTruck {
    return {
      account: {
        provider: "Telnyx",
        encryptedManagementKey: null,
        callbackBaseUrl:
          overrides.callbackBaseUrl === undefined
            ? callback
            : overrides.callbackBaseUrl,
      },
      connection: {
        id: connectionId,
        encryptedApiKey:
          overrides.apiKey === false
            ? null
            : encryptNewsletterSecret("telnyx-runtime-key"),
        webhookKeys: overrides.webhookKeys ?? [{ key: "k" }],
        senderDomains: overrides.senderDomains ?? ["news.example.com"],
        senderEmails: [],
      },
    } as unknown as SendingTruck;
  }
  function remote(
    domains: unknown[],
    webhooks: Record<string, { status: number; data: unknown }> = {},
  ) {
    request.mockImplementation((config) => {
      const target = config.url ?? "";
      if (target.endsWith("/email_domains"))
        return Promise.resolve(
          axiosReply(200, { data: domains, meta: { total_pages: 1 } }),
        );
      const match = /\/email_domains\/([^/]+)\/webhooks$/.exec(target);
      const hook = match ? webhooks[match[1]!] : undefined;
      return Promise.resolve(
        axiosReply(
          hook?.status ?? 200,
          hook?.data ?? { data: [{ url, events: allEvents }] },
        ),
      );
    });
  }
  const domain = (status: string, usable = status === "verified") => ({
    id: "dom-1",
    domain: "news.example.com",
    status,
    usable_for_sending: usable,
  });

  it("is ready for a verified domain with a matching webhook and a stored key", async () => {
    remote([domain("verified")]);
    const result = await inspectTelnyxTruck(truck());
    expect(result).toMatchObject({
      ready: true,
      findings: [],
      domains: [{ domain: "news.example.com", valid: true, webhook: "ready" }],
    });
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      headers: { Authorization: "Bearer telnyx-runtime-key" },
    });
  });

  it.each<[string, string, string[]]>([
    ["pending", "pending", ["sender_identity_not_verified"]],
    [
      "degraded",
      "degraded",
      ["sender_identity_not_verified", "domain_degraded"],
    ],
    [
      "suspended",
      "suspended",
      ["sender_identity_not_verified", "domain_suspended"],
    ],
  ])("is not ready for a %s domain", async (_name, status, findings) => {
    remote([domain(status)]);
    expect((await inspectTelnyxTruck(truck())).findings).toEqual(findings);
  });

  it("is not ready when the domain is unknown to Telnyx or unusable for sending", async () => {
    remote([]);
    expect((await inspectTelnyxTruck(truck())).findings).toEqual([
      "sender_identity_not_verified",
    ]);
    remote([domain("verified", false)]);
    expect((await inspectTelnyxTruck(truck())).ready).toBe(false);
  });

  it("marks a configured Telnyx shared domain restricted and never sendable", async () => {
    request.mockImplementation((config) => {
      const type = (config.params as Record<string, string> | undefined)?.[
        "filter[type]"
      ];
      return Promise.resolve(
        axiosReply(200, {
          data: type === "shared" ? [domain("verified")] : [],
          meta: { total_pages: 1 },
        }),
      );
    });
    const result = await inspectTelnyxTruck(truck());
    expect(result).toMatchObject({
      ready: false,
      domains: [
        {
          domain: "news.example.com",
          valid: false,
          status: "shared",
          limit: "shared",
        },
      ],
    });
    expect(result.findings).toEqual([
      "shared_domain_unsupported",
      "sender_identity_not_verified",
    ]);
    expect(
      request.mock.calls.map(
        ([config]) =>
          (config.params as Record<string, string>)["filter[type]"],
      ),
    ).toEqual(["custom", "shared"]);
  });

  it("reads shared domains only for a domain that is not a custom one and survives a failed lookup", async () => {
    remote([domain("verified")]);
    await inspectTelnyxTruck(truck());
    expect(
      request.mock.calls.every(
        ([config]) =>
          (config.params as Record<string, string> | undefined)?.[
            "filter[type]"
          ] !== "shared",
      ),
    ).toBe(true);
    request.mockReset();
    request.mockImplementation((config) => {
      const type = (config.params as Record<string, string> | undefined)?.[
        "filter[type]"
      ];
      return Promise.resolve(
        type === "shared"
          ? axiosReply(500, {})
          : axiosReply(200, { data: [], meta: { total_pages: 1 } }),
      );
    });
    const result = await inspectTelnyxTruck(truck());
    expect(result.findings).toEqual(["sender_identity_not_verified"]);
    expect(result.domains[0]).toMatchObject({ status: "missing" });
    expect(result.domains[0]).not.toHaveProperty("limit");
  });

  it("reports a missing event subscription, a foreign URL and an unreadable webhook list", async () => {
    remote([domain("verified")], {
      "dom-1": {
        status: 200,
        data: { data: [{ url, events: ["email.delivered"] }] },
      },
    });
    expect((await inspectTelnyxTruck(truck())).findings).toEqual([
      "webhook_not_ready",
    ]);
    remote([domain("verified")], {
      "dom-1": {
        status: 200,
        data: {
          data: [{ url: "https://other.example.com/x", events: allEvents }],
        },
      },
    });
    expect((await inspectTelnyxTruck(truck())).findings).toEqual([
      "webhook_not_ready",
    ]);
    remote([domain("verified")], {
      "dom-1": { status: 500, data: {} },
    });
    expect((await inspectTelnyxTruck(truck())).findings).toEqual([
      "webhook_unverifiable",
    ]);
  });

  it("lists local configuration gaps without calling Telnyx", async () => {
    const result = await inspectTelnyxTruck(
      truck({
        webhookKeys: [],
        callbackBaseUrl: null,
        senderDomains: [],
        apiKey: false,
      }),
    );
    expect(result.findings.sort()).toEqual(
      [
        "callback_origin_required",
        "runtime_credentials_required",
        "sender_identity_not_verified",
        "webhook_key_required",
      ].sort(),
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("throws a coded error for rejected credentials and pages through domains", async () => {
    request.mockResolvedValue(axiosReply(401, {}));
    await expect(inspectTelnyxTruck(truck())).rejects.toMatchObject({
      code: "telnyx_credentials_rejected",
    });
    request.mockReset();
    request.mockImplementation((config) => {
      const page = (config.params as { "page[number]": number })[
        "page[number]"
      ];
      return Promise.resolve(
        axiosReply(
          200,
          page === 1
            ? { data: [], meta: { total_pages: 2 } }
            : { data: [domain("verified")], meta: { total_pages: 2 } },
        ),
      );
    });
    expect((await inspectTelnyxTruck(truck())).domains[0]?.valid).toBe(true);
  });
});
