/* eslint-disable no-await-in-loop, max-classes-per-file, class-methods-use-this, @typescript-eslint/no-non-null-assertion, @typescript-eslint/consistent-type-assertions, @typescript-eslint/unbound-method */
import axios from "axios";
import { generateKeyPairSync, KeyObject, randomUUID, sign } from "crypto";
import { asc, eq, inArray } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import * as batch from "../src/apps/batch";
import config from "../src/config";
import { db } from "../src/db";
import * as tables from "../src/db/publisherSchema";
import { workspace } from "../src/db/schema";
import {
  getNewsletterSendStatusByMessageId,
  newsletterMailboxHash,
  sendNewsletterEmail,
} from "../src/newsletterDelivery";
import * as infrastructure from "../src/newsletterInfrastructure";
import { previewRoute } from "../src/routing/select";
import { encrypt } from "../src/secrets";
import {
  ChannelType,
  EmailProviderType,
  InternalEventType,
} from "../src/types";
import { createWorkspace } from "../src/workspaces";
import { endTruckDeferrals, seedReadiness } from "./fleetFixture";
import { installNewsletterSecretFixture } from "./newsletterSecretFixture";

export interface TelnyxTruckFixture {
  accountId: string;
  connectionId: string;
  key: string;
  publicKey: string;
  privateKey: KeyObject;
}

export interface TelnyxCall {
  method: string;
  url: string;
  key: string;
  idempotencyKey: string | undefined;
  data: string | undefined;
  params: Record<string, unknown> | undefined;
}
export interface TelnyxReply {
  status: number;
  data?: unknown;
  headers?: Record<string, string>;
}
export type TelnyxBehavior = (call: TelnyxCall) => TelnyxReply | Error;

export const telnyxAccepted = (
  id: string = randomUUID(),
  status = "queued",
  headers: Record<string, string> = {},
): TelnyxReply => ({
  status: 202,
  data: { data: { record_type: "email_message", id, status } },
  headers,
});
export const telnyxError = (
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): TelnyxReply => ({
  status,
  data: { errors: [{ code, detail: "", ...extra }] },
  headers,
});

function newKey() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKey: keys.privateKey,
    publicKey: keys.publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64"),
  };
}

// Telnyx HTTP stub keyed by API key
export class TelnyxHttp {
  readonly behaviors = new Map<string, TelnyxBehavior>();

  readonly calls: TelnyxCall[] = [];

  install(): void {
    jest.mocked(axios.request).mockImplementation((request) => {
      const headers = (request.headers ?? {}) as Record<string, string>;
      const call: TelnyxCall = {
        method: String(request.method),
        url: String(request.url),
        key: headers.Authorization?.replace("Bearer ", "") ?? "",
        idempotencyKey: headers["Idempotency-Key"],
        data: request.data as string | undefined,
        params: request.params as Record<string, unknown> | undefined,
      };
      this.calls.push(call);
      const behavior = this.behaviors.get(call.key);
      let reply: TelnyxReply | Error;
      if (behavior) reply = behavior(call);
      else if (call.method === "POST") reply = telnyxAccepted();
      else
        reply = { status: 200, data: { data: [], meta: { total_pages: 1 } } };
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve({
        status: reply.status,
        data: reply.data ?? {},
        headers: reply.headers ?? {},
      } as never);
    });
  }

  posts(): TelnyxCall[] {
    return this.calls.filter((call) => call.method === "POST");
  }
}

export interface EnqueueOptions {
  html?: string;
  subscriptionGroupId?: string;
  from?: string;
}

// publisher with a SendGrid truck, a Telnyx truck and a sandbox Telnyx truck
export class TelnyxWorld {
  publisherId!: string;

  newsletterIds: string[] = [];

  sendgrid!: {
    accountId: string;
    connectionId: string;
    key: string;
    ipId: string;
  };

  telnyx!: TelnyxTruckFixture;

  sandbox!: TelnyxTruckFixture;

  http = new TelnyxHttp();

  private restoreSecret: (() => void) | undefined;

  private previousTracking = false;

  get accountIds() {
    return [
      this.sendgrid.accountId,
      this.telnyx.accountId,
      this.sandbox.accountId,
    ];
  }

  get connectionIds() {
    return [
      this.sendgrid.connectionId,
      this.telnyx.connectionId,
      this.sandbox.connectionId,
    ];
  }

  async create(): Promise<void> {
    this.newsletterIds = [];
    this.http = new TelnyxHttp();
    this.restoreSecret = installNewsletterSecretFixture();
    this.previousTracking = config().enableOpenTracking;
    config().enableOpenTracking = true;
    this.publisherId = (
      await createWorkspace({ name: randomUUID() }).then(unwrap)
    ).id;
    await db()
      .insert(tables.publisher)
      .values({ workspaceId: this.publisherId });
    for (let i = 0; i < 2; i++) {
      const { id } = await createWorkspace({ name: randomUUID() }).then(unwrap);
      this.newsletterIds.push(id);
      await db()
        .insert(tables.newsletter)
        .values({
          workspaceId: id,
          publisherId: this.publisherId,
          slug: `telnyx-fixture-${i}`,
          status: "active" as const,
        });
      await db()
        .insert(tables.newsletterTrackingDomain)
        .values({
          newsletterId: id,
          domain: `${id}.example.com`,
          hostname: `dt.${id}.example.com`,
          status: "active" as const,
          cnameVerified: true,
          cloudflareStatus: "active",
          sslStatus: "active",
          verifiedAt: new Date(),
          customHostnameId: `fixture-telnyx-${i}`,
        });
    }
    const sgAccount = randomUUID();
    const sgConnection = randomUUID();
    const sgIp = randomUUID();
    this.sendgrid = {
      accountId: sgAccount,
      connectionId: sgConnection,
      key: "sendgrid-key",
      ipId: sgIp,
    };
    await db().insert(tables.publisherSendgridAccount).values({
      id: sgAccount,
      publisherId: this.publisherId,
      name: "SendGrid truck",
      allowRealSends: true,
      allTrafficControlled: true,
    });
    await db()
      .insert(tables.sendingConnection)
      .values({
        id: sgConnection,
        publisherId: this.publisherId,
        accountId: sgAccount,
        newsletterId: null,
        username: "subuser-fixture",
        administrativeEmail: "admin@example.com",
        encryptedApiKey: encrypt("sendgrid-key"),
        senderDomains: ["example.com"],
        webhookKeys: [],
        status: "ready" as const,
      });
    await db().insert(tables.sendingIp).values({
      id: sgIp,
      canonicalIpId: sgIp,
      accountId: sgAccount,
      publisherId: this.publisherId,
      address: "192.0.2.77",
      status: "active",
      providerVerifiedAt: new Date(),
      verifiedAccountRevision: 1,
      hourlyLimit: 50,
      dailyLimit: 50,
    });
    this.telnyx = await this.truck("telnyx-key", false);
    this.sandbox = await this.truck("telnyx-sandbox-key", true);
    await seedReadiness(this.accountIds);
    jest
      .spyOn(infrastructure, "verifyPinnedNewsletterSelection")
      .mockResolvedValue(undefined);
    jest.spyOn(batch, "submitBatch").mockResolvedValue(undefined);
    this.http.install();
  }

  private async truck(
    key: string,
    sandbox: boolean,
  ): Promise<TelnyxTruckFixture> {
    const accountId = randomUUID();
    const connectionId = randomUUID();
    const keys = newKey();
    await db()
      .insert(tables.publisherSendgridAccount)
      .values({
        id: accountId,
        publisherId: this.publisherId,
        name: sandbox ? "Telnyx sandbox" : "Telnyx truck",
        provider: "Telnyx",
        providerConfig: { sandboxMode: sandbox },
        callbackBaseUrl: "https://df.example.com",
        allowRealSends: true,
        allTrafficControlled: true,
      });
    await db()
      .insert(tables.sendingConnection)
      .values({
        id: connectionId,
        publisherId: this.publisherId,
        accountId,
        newsletterId: null,
        username: "",
        administrativeEmail: "",
        encryptedApiKey: encrypt(key),
        senderDomains: ["example.com"],
        webhookKeys: [{ key: keys.publicKey }],
        status: "ready" as const,
      });
    return { accountId, connectionId, key, ...keys };
  }

  async destroy(): Promise<void> {
    jest.useRealTimers();
    jest.restoreAllMocks();
    this.restoreSecret?.();
    config().enableOpenTracking = this.previousTracking;
    const connections = this.connectionIds;
    await db()
      .delete(tables.newsletterWebhookReceipt)
      .where(
        inArray(tables.newsletterWebhookReceipt.connectionId, connections),
      );
    await db()
      .delete(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, this.publisherId));
    await db()
      .delete(tables.routingPolicy)
      .where(eq(tables.routingPolicy.publisherId, this.publisherId));
    await db()
      .delete(tables.sendingConnection)
      .where(inArray(tables.sendingConnection.accountId, this.accountIds));
    await db()
      .delete(tables.sendingIp)
      .where(inArray(tables.sendingIp.accountId, this.accountIds));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(inArray(tables.publisherSendgridAccount.id, this.accountIds));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, [...this.newsletterIds, this.publisherId]));
  }

  async enqueue(
    newsletterIndex: number,
    mailbox: string,
    options: EnqueueOptions = {},
  ): Promise<string> {
    const logicalMessageId = randomUUID();
    const from = options.from ?? "editor@example.com";
    const html = options.html ?? "<p>Hello</p>";
    const result = await sendNewsletterEmail({
      workspaceId: this.newsletterIds[newsletterIndex]!,
      publisherId: this.publisherId,
      userId: `contact-${mailbox}`,
      logicalMessageId,
      recipients: [mailbox],
      from,
      tags: { messageId: logicalMessageId, userId: `contact-${mailbox}` },
      subscriptionGroupId: options.subscriptionGroupId,
      mailData: { from, to: mailbox, subject: "Issue", html },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from,
          to: mailbox,
          body: html,
          subject: "Issue",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
    if (result.isErr()) throw new Error(JSON.stringify(result.error));
    expect(result.isOk()).toBe(true);
    const status = await getNewsletterSendStatusByMessageId({
      workspaceId: this.newsletterIds[newsletterIndex]!,
      messageId: logicalMessageId,
    });
    return status!.sendId;
  }

  async sendRow(id: string) {
    const [row] = await db()
      .select()
      .from(tables.newsletterSend)
      .where(eq(tables.newsletterSend.id, id));
    return row!;
  }

  async attempts(sendId: string) {
    return db()
      .select()
      .from(tables.newsletterSendAttempt)
      .where(eq(tables.newsletterSendAttempt.sendId, sendId))
      .orderBy(asc(tables.newsletterSendAttempt.attemptNo));
  }

  async due(sendId: string) {
    await db()
      .update(tables.newsletterSend)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(tables.newsletterSend.id, sendId));
    await endTruckDeferrals(this.accountIds);
  }

  // first truck of the ranking for a mailbox
  async ranked(newsletterIndex: number, mailbox: string) {
    const preview = await previewRoute({
      publisherId: this.publisherId,
      newsletterId: this.newsletterIds[newsletterIndex]!,
      mailboxHash: newsletterMailboxHash(mailbox),
    });
    return preview.candidates.map((candidate) => candidate.accountId);
  }

  // a mailbox whose first choice is the wanted account
  async mailboxPreferring(accountId: string): Promise<string> {
    for (let i = 0; i < 400; i++) {
      const mailbox = `reader-${i}@example.com`;
      if ((await this.ranked(0, mailbox))[0] === accountId) return mailbox;
    }
    throw new Error("no mailbox prefers the account");
  }

  signed(
    truck: TelnyxTruckFixture,
    body: unknown,
    options: { timestamp?: number; privateKey?: KeyObject } = {},
  ) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const timestamp = String(
      options.timestamp ?? Math.floor(Date.now() / 1000),
    );
    return {
      rawBody: Buffer.from(raw),
      timestamp,
      signature: sign(
        null,
        new TextEncoder().encode(`${timestamp}|${raw}`),
        options.privateKey ?? truck.privateKey,
      ).toString("base64"),
    };
  }
}

export function telnyxEvent(
  type: string,
  providerMessageId: string,
  mailbox: string,
  payload: Record<string, unknown> = {},
  overrides: { id?: string; occurredAt?: string } = {},
) {
  return {
    data: {
      id: overrides.id ?? randomUUID(),
      event_type: type,
      record_type: "event",
      occurred_at: overrides.occurredAt ?? new Date().toISOString(),
      payload: {
        id: providerMessageId,
        to: { email: mailbox, kind: "to" },
        ...payload,
      },
    },
    meta: { attempt: 1 },
  };
}

export function telnyxDomainEvent(
  type: string,
  domain: string,
  occurredAt: string,
) {
  return {
    data: {
      id: randomUUID(),
      event_type: type,
      record_type: "event",
      occurred_at: occurredAt,
      payload: { id: randomUUID(), domain, status: type.split(".")[1] },
    },
    meta: { attempt: 1 },
  };
}
