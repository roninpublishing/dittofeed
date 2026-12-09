/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/unbound-method */
import { fastifyRequestContext } from "@fastify/request-context";
import axios from "axios";
import { createAdminApiKey } from "backend-lib/src/adminApiKeys";
import config from "backend-lib/src/config";
import { db } from "backend-lib/src/db";
import {
  newsletterWebhookReceipt,
  publisher,
  publisherSendgridAccount,
  sendingConnection,
} from "backend-lib/src/db/publisherSchema";
import { workspace } from "backend-lib/src/db/schema";
import { createPublisher } from "backend-lib/src/newsletters";
import { TELNYX_REQUIRED_EVENTS } from "backend-lib/src/sendingAdapters/telnyxInspect";
import { createWorkspace } from "backend-lib/src/workspaces";
import { generateKeyPairSync, randomUUID, sign } from "crypto";
import { eq, inArray } from "drizzle-orm";
import fastify, { FastifyInstance } from "fastify";
import { API_OPERATION_SCOPES } from "isomorphic-lib/src/apiOperations";
import { WORKSPACE_ID_HEADER } from "isomorphic-lib/src/constants";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { TYPE_REFS } from "isomorphic-lib/src/typeRefs";

// This fixture constructs Fastify directly; retain the real app's context types.
import type {} from "../buildApp";
import adminAuth from "../buildApp/adminAuth";
import publicationsController from "./publicationsController";
import webhooksController from "./webhooksController";

jest.mock("axios");
const request = jest.mocked(axios.request);

type Scope = (typeof API_OPERATION_SCOPES)[number];

function newKeys() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKey: keys.privateKey,
    publicKey: keys.publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64"),
  };
}

describe("Telnyx account administration over HTTP", () => {
  const base = "/api/admin/publications/infrastructure";
  const workspaceIds: string[] = [];
  let app: FastifyInstance;
  let publisherId: string;
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    process.env.SECRET_KEY = Buffer.alloc(32, 41).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    publisherId = (
      await createPublisher({ name: `telnyx-publisher-${randomUUID()}` })
    ).id;
    workspaceIds.push(publisherId);
    app = fastify();
    TYPE_REFS.forEach((definition) => app.addSchema(definition));
    await app.register(fastifyRequestContext);
    await app.register(adminAuth);
    await app.register(publicationsController, {
      prefix: "/api/admin/publications",
    });
    request.mockReset();
  });

  afterEach(async () => {
    await app.close();
    await db()
      .delete(sendingConnection)
      .where(eq(sendingConnection.publisherId, publisherId));
    await db()
      .delete(publisherSendgridAccount)
      .where(eq(publisherSendgridAccount.publisherId, publisherId));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, workspaceIds.splice(0)));
    config().secretKey = originalKey;
    if (originalEnvironmentKey === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = originalEnvironmentKey;
  });

  async function key(scopes: Scope[]) {
    return unwrap(
      await createAdminApiKey({
        workspaceId: publisherId,
        name: randomUUID(),
        scopes,
      }),
    ).apiKey;
  }
  const headers = (apiKey: string) => ({
    authorization: `Bearer ${apiKey}`,
    [WORKSPACE_ID_HEADER]: publisherId,
  });
  const put = (apiKey: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "PUT",
      url: `${base}/accounts`,
      headers: headers(apiKey),
      payload: { workspaceId: publisherId, ...payload },
    });
  const telnyx = (extra: Record<string, unknown> = {}) => ({
    name: "Telnyx main",
    provider: "Telnyx",
    apiKey: "telnyx-runtime-secret-value",
    managementApiKey: "telnyx-management-secret-value",
    webhookPublicKey: newKeys().publicKey,
    callbackBaseUrl: "https://df.example.com",
    senderDomains: ["news.example.com"],
    ...extra,
  });

  it("requires every independent grant, stores the account with sandbox on and keeps every key out of responses and history", async () => {
    const partial: Scope[][] = [
      ["write"],
      ["sensitive"],
      ["read", "write", "sensitive"],
    ];
    for (const scopes of partial)
      expect((await put(await key(scopes), telnyx())).statusCode).toBe(403);
    expect(
      await db()
        .select()
        .from(publisherSendgridAccount)
        .where(eq(publisherSendgridAccount.publisherId, publisherId)),
    ).toEqual([]);

    const apiKey = await key([...API_OPERATION_SCOPES]);
    const payload = telnyx();
    const created = await put(apiKey, payload);
    expect(created.statusCode).toBe(200);
    const { data } = created.json<{
      data: {
        id: string;
        provider: string;
        sandboxMode: boolean;
        hasApiKey: boolean;
        hasWebhookKey: boolean;
        callbackUrl: string;
        capabilities: { pool: boolean; ip: boolean };
      };
    }>();
    expect(data).toMatchObject({
      provider: "Telnyx",
      sandboxMode: true,
      hasApiKey: true,
      hasWebhookKey: true,
      capabilities: { pool: false, ip: false },
    });
    expect(data.callbackUrl).toMatch(
      /^https:\/\/df\.example\.com\/api\/public\/webhooks\/telnyx\/connections\/[0-9a-f-]{36}$/,
    );
    for (const secret of [
      payload.apiKey,
      payload.managementApiKey,
      payload.webhookPublicKey,
    ])
      expect(created.body).not.toContain(secret);

    const read = await app.inject({
      method: "GET",
      url: `${base}?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
    for (const secret of [
      payload.apiKey,
      payload.managementApiKey,
      payload.webhookPublicKey,
      "encryptedApiKey",
    ])
      expect(read.body).not.toContain(secret);

    const history = await app.inject({
      method: "GET",
      url: `/api/admin/publications/history?workspaceId=${publisherId}&action=provider.account_upsert`,
      headers: headers(apiKey),
    });
    const { items } = history.json<{
      data: { items: { actor: string; targetId: string }[] };
    }>().data;
    expect(items).toMatchObject([
      { actor: expect.stringMatching(/^api-key:/), targetId: data.id },
    ]);
    for (const secret of [payload.apiKey, payload.webhookPublicKey])
      expect(history.body).not.toContain(secret);
  });

  it("keeps every Telnyx field through the provider union and applies sandbox, sender and key updates on edit", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const created = await put(apiKey, telnyx());
    const { id } = created.json<{ data: { id: string } }>().data;
    const edited = await put(apiKey, {
      id,
      name: "Renamed",
      provider: "Telnyx",
      sandboxMode: false,
      senderDomains: ["a.example.com", "b.example.com"],
      senderEmails: ["editor@a.example.com"],
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json<{ data: unknown }>().data).toMatchObject({
      name: "Renamed",
      sandboxMode: false,
      hasApiKey: true,
      hasWebhookKey: true,
      revision: 2,
      senderDomains: ["a.example.com", "b.example.com"],
      senderEmails: ["editor@a.example.com"],
    });
  });

  it("sets, keeps and clears the trial flag through the API, shows it on the account list and fleet, and audits each edit", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const created = await put(apiKey, telnyx());
    const { id } = created.json<{ data: { id: string } }>().data;
    expect(created.json<{ data: unknown }>().data).toMatchObject({
      trialAccount: false,
    });
    const flagged = await put(apiKey, {
      id,
      name: "Telnyx main",
      provider: "Telnyx",
      trialAccount: true,
    });
    expect(flagged.statusCode).toBe(200);
    expect(flagged.json<{ data: unknown }>().data).toMatchObject({
      trialAccount: true,
      revision: 1,
    });
    const kept = await put(apiKey, {
      id,
      name: "Telnyx main",
      provider: "Telnyx",
    });
    expect(kept.json<{ data: unknown }>().data).toMatchObject({
      trialAccount: true,
    });
    const listed = await app.inject({
      method: "GET",
      url: `${base}?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
    expect(
      listed
        .json<{ data: { accounts: { id: string; trialAccount: boolean }[] } }>()
        .data.accounts.find((account) => account.id === id),
    ).toMatchObject({ trialAccount: true });
    const fleet = await app.inject({
      method: "GET",
      url: `${base}/fleet?workspaceId=${publisherId}`,
      headers: headers(apiKey),
    });
    expect(
      fleet
        .json<{ data: { trucks: { accountId: string; trial: boolean }[] } }>()
        .data.trucks.find((truck) => truck.accountId === id),
    ).toMatchObject({ trial: true });
    const cleared = await put(apiKey, {
      id,
      name: "Telnyx main",
      provider: "Telnyx",
      trialAccount: false,
    });
    expect(cleared.json<{ data: unknown }>().data).toMatchObject({
      trialAccount: false,
    });
    const history = await app.inject({
      method: "GET",
      url: `/api/admin/publications/history?workspaceId=${publisherId}&action=provider.account_upsert`,
      headers: headers(apiKey),
    });
    const { items } = history.json<{
      data: {
        items: {
          previous: { trialAccount: boolean } | null;
          next: { trialAccount: boolean };
        }[];
      };
    }>().data;
    expect(
      items.map((item) => [
        item.previous?.trialAccount ?? null,
        item.next.trialAccount,
      ]),
    ).toEqual([
      [true, false],
      [true, true],
      [false, true],
      [null, false],
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a Telnyx account with a subuser", telnyx({ username: "subuser" })],
    ["a Telnyx account with a region", telnyx({ region: "eu" })],
    [
      "a SendGrid account with a sandbox flag",
      { name: "SG", provider: "SendGrid", sandboxMode: true },
    ],
    [
      "a SendGrid account with a trial flag",
      { name: "SG", provider: "SendGrid", trialAccount: true },
    ],
    ["a non-boolean trial flag", telnyx({ trialAccount: "yes" })],
    [
      "a SendGrid account with a webhook public key",
      {
        name: "SG",
        provider: "SendGrid",
        webhookPublicKey: newKeys().publicKey,
      },
    ],
    ["a short webhook public key", telnyx({ webhookPublicKey: "AAAA" })],
    ["an unknown provider", { name: "x", provider: "Mailgun" }],
    [
      "an insecure callback origin",
      telnyx({ callbackBaseUrl: "http://df.example.com" }),
    ],
  ])("rejects %s with 400 and stores nothing", async (_name, payload) => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    expect((await put(apiKey, payload)).statusCode).toBe(400);
    expect(
      await db()
        .select()
        .from(publisherSendgridAccount)
        .where(eq(publisherSendgridAccount.publisherId, publisherId)),
    ).toEqual([]);
  });

  it("answers provider changes with a stable error code and never exposes a provider failure", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const { id } = (await put(apiKey, telnyx())).json<{
      data: { id: string };
    }>().data;
    const changed = await put(apiKey, {
      id,
      name: "Switch",
      provider: "SendGrid",
    });
    expect(changed.statusCode).toBe(400);
    expect(changed.json<{ code: string }>().code).toBe("provider_is_immutable");
  });

  it("inspects a Telnyx account through the shared route and reports readiness", async () => {
    const apiKey = await key([...API_OPERATION_SCOPES]);
    const created = await put(apiKey, telnyx());
    const { id, connectionId } = created.json<{
      data: { id: string; connectionId: string };
    }>().data;
    request.mockImplementation((call) => {
      const url = String(call.url);
      const reply = (data: unknown) =>
        Promise.resolve({ status: 200, data, headers: {} } as never);
      if (url.endsWith("/email_domains"))
        return reply({
          data: [
            {
              id: "dom-1",
              domain: "news.example.com",
              status: "verified",
              usable_for_sending: true,
            },
          ],
          meta: { total_pages: 1 },
        });
      return reply({
        data: [
          {
            url: `https://df.example.com/api/public/webhooks/telnyx/connections/${connectionId}`,
            events: [...TELNYX_REQUIRED_EVENTS],
          },
        ],
      });
    });
    const inspected = await app.inject({
      method: "POST",
      url: `${base}/accounts/inspect`,
      headers: headers(apiKey),
      payload: { workspaceId: publisherId, accountId: id },
    });
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json<{ data: unknown }>().data).toMatchObject({
      accountId: id,
      ready: true,
      findings: [],
      domains: [{ domain: "news.example.com", valid: true }],
    });
  });
});

describe("Telnyx connection webhook route", () => {
  const keys = newKeys();
  const other = newKeys();
  let app: FastifyInstance;
  let publisherId: string;
  let accountId: string;
  let connectionId: string;
  let sendgridAccountId: string;
  let sendgridConnectionId: string;
  let originalKey: string | undefined;
  let originalEnvironmentKey: string | undefined;

  beforeEach(async () => {
    originalKey = config().secretKey;
    originalEnvironmentKey = process.env.SECRET_KEY;
    process.env.SECRET_KEY = Buffer.alloc(32, 42).toString("base64");
    config().secretKey = process.env.SECRET_KEY;
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db().insert(publisher).values({ workspaceId: publisherId });
    accountId = randomUUID();
    connectionId = randomUUID();
    sendgridAccountId = randomUUID();
    sendgridConnectionId = randomUUID();
    await db()
      .insert(publisherSendgridAccount)
      .values([
        {
          id: accountId,
          publisherId,
          name: "Telnyx",
          provider: "Telnyx",
          providerConfig: { sandboxMode: false },
        },
        { id: sendgridAccountId, publisherId, name: "SendGrid" },
      ]);
    await db()
      .insert(sendingConnection)
      .values([
        {
          id: connectionId,
          accountId,
          publisherId,
          username: "",
          administrativeEmail: "",
          webhookKeys: [{ key: keys.publicKey }],
        },
        {
          id: sendgridConnectionId,
          accountId: sendgridAccountId,
          publisherId,
          username: "sg",
          administrativeEmail: "admin@example.com",
          webhookKeys: [{ key: keys.publicKey }],
        },
      ]);
    app = fastify();
    await app.register(webhooksController);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await db()
      .delete(newsletterWebhookReceipt)
      .where(
        inArray(newsletterWebhookReceipt.connectionId, [
          connectionId,
          sendgridConnectionId,
        ]),
      );
    await db()
      .delete(sendingConnection)
      .where(eq(sendingConnection.publisherId, publisherId));
    await db()
      .delete(publisherSendgridAccount)
      .where(eq(publisherSendgridAccount.publisherId, publisherId));
    await db().delete(publisher).where(eq(publisher.workspaceId, publisherId));
    await db().delete(workspace).where(eq(workspace.id, publisherId));
    config().secretKey = originalKey;
    if (originalEnvironmentKey === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = originalEnvironmentKey;
  });

  const event = (eventId = randomUUID()) =>
    JSON.stringify({
      data: {
        id: eventId,
        event_type: "email.complained",
        record_type: "event",
        occurred_at: new Date().toISOString(),
        payload: {
          id: randomUUID(),
          to: { email: "recipient@example.com", kind: "to" },
          metadata: { userId: "forged-contact" },
        },
      },
      meta: { attempt: 1 },
    });
  function signed(
    body: string,
    options: { timestamp?: number; privateKey?: typeof keys.privateKey } = {},
  ) {
    const timestamp = String(
      options.timestamp ?? Math.floor(Date.now() / 1000),
    );
    return {
      "content-type": "application/json",
      "telnyx-timestamp": timestamp,
      "telnyx-signature-ed25519": sign(
        null,
        new TextEncoder().encode(`${timestamp}|${body}`),
        options.privateKey ?? keys.privateKey,
      ).toString("base64"),
    };
  }
  const post = (id: string, payload: string, headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: `/telnyx/connections/${id}`,
      payload,
      headers,
    });
  const stored = () =>
    db()
      .select()
      .from(newsletterWebhookReceipt)
      .where(eq(newsletterWebhookReceipt.connectionId, connectionId));

  it("durably receives a correctly signed raw body once, encrypted, and never trusts callback metadata", async () => {
    const body = event("5a2b9d0c-1c11-4d1e-9a8f-2f6e2c9f0001");
    const headers = signed(body);
    expect((await post(connectionId, body, headers)).statusCode).toBe(202);
    expect((await post(connectionId, body, headers)).statusCode).toBe(202);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      eventId: "5a2b9d0c-1c11-4d1e-9a8f-2f6e2c9f0001",
      negative: true,
      sendId: null,
      processedAt: null,
    });
    expect(rows[0]?.encryptedPayload).not.toBeNull();
    expect(JSON.stringify(rows)).not.toContain("forged-contact");
    expect(JSON.stringify(rows)).not.toContain("recipient@example.com");
  });

  it.each<
    [
      string,
      (body: string) => { body: string; headers: Record<string, string> },
    ]
  >([
    [
      "a tampered body",
      (body) => ({ body: `${body} `, headers: signed(body) }),
    ],
    [
      "a signature by another key",
      (body) => ({
        body,
        headers: signed(body, { privateKey: other.privateKey }),
      }),
    ],
    [
      "a stale timestamp",
      (body) => ({
        body,
        headers: signed(body, {
          timestamp: Math.floor(Date.now() / 1000) - 400,
        }),
      }),
    ],
    [
      "a timestamp in the future",
      (body) => ({
        body,
        headers: signed(body, {
          timestamp: Math.floor(Date.now() / 1000) + 400,
        }),
      }),
    ],
  ])("answers 401 for %s and stores nothing", async (_name, build) => {
    const { body, headers } = build(event());
    expect((await post(connectionId, body, headers)).statusCode).toBe(401);
    expect(await stored()).toEqual([]);
  });

  it("answers 401 for another provider's connection and an unknown connection, and 400 for missing signature headers or a non-event body", async () => {
    const body = event();
    expect(
      (await post(sendgridConnectionId, body, signed(body))).statusCode,
    ).toBe(401);
    expect((await post(randomUUID(), body, signed(body))).statusCode).toBe(401);
    expect(
      (await post(connectionId, body, { "content-type": "application/json" }))
        .statusCode,
    ).toBe(400);
    const invalid = JSON.stringify({ data: { id: "nope" } });
    expect(
      (await post(connectionId, invalid, signed(invalid))).statusCode,
    ).toBe(400);
    expect(await stored()).toEqual([]);
  });

  it("rejects a body over the 1 MB limit before reading it as an event", async () => {
    const body = JSON.stringify({ data: { padding: "x".repeat(1_000_100) } });
    expect((await post(connectionId, body, signed(body))).statusCode).toBe(413);
    expect(await stored()).toEqual([]);
  });
});
