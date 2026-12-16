/** @group serial */
/* eslint-disable @typescript-eslint/consistent-type-assertions, no-await-in-loop, no-underscore-dangle, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import axios from "axios";
import { randomUUID } from "crypto";
import { asc, eq, inArray } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { ok } from "neverthrow";

import { seedReadiness } from "../../test/fleetFixture";
import { installNewsletterSecretFixture } from "../../test/newsletterSecretFixture";
import * as batch from "../apps/batch";
import config from "../config";
import { db } from "../db";
import * as tables from "../db/publisherSchema";
import { workspace } from "../db/schema";
import * as sendgrid from "../destinations/sendgrid";
import {
  drainNewsletterSends,
  sendNewsletterEmail,
} from "../newsletterDelivery";
import * as infrastructure from "../newsletterInfrastructure";
import { NewsletterSendgridClient } from "../newsletterSendgrid";
import { encrypt } from "../secrets";
import * as telnyxClient from "../sendingAdapters/telnyxClient";
import { ChannelType, EmailProviderType, InternalEventType } from "../types";
import { createWorkspace } from "../workspaces";
import { getDomainMatrix, getNewsletterEligibility } from "./matrix";
import { putRoutingPolicy } from "./store";

jest.setTimeout(60_000);

describe("domain and sender matrix", () => {
  let publisherId: string;
  let newsletterId: string;
  let accountIds: string[];
  let restoreSecret: () => void;
  let previousTracking: boolean;
  let verify: jest.SpyInstance;
  let provider: jest.SpyInstance;
  const inspectedAt = "2026-12-01T10:00:00.000Z";
  // sg verified, sg other domain, sg paused, telnyx pending, telnyx sandbox
  const names = ["sg-main", "sg-other", "sg-paused", "tx-live", "tx-sandbox"];

  const provisioned = (
    domains: Record<string, unknown>[],
    ready = true,
  ): Record<string, unknown> => ({ inspectedAt, ready, domains });

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    previousTracking = config().enableOpenTracking;
    config().enableOpenTracking = true;
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    newsletterId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    await db()
      .insert(tables.newsletter)
      .values({
        workspaceId: newsletterId,
        publisherId,
        slug: "matrix-fixture",
        status: "active" as const,
      });
    await db()
      .insert(tables.newsletterTrackingDomain)
      .values({
        newsletterId,
        domain: `${newsletterId}.example.com`,
        hostname: `dt.${newsletterId}.example.com`,
        status: "active" as const,
        cnameVerified: true,
        cloudflareStatus: "active",
        sslStatus: "active",
        verifiedAt: new Date(),
        customHostnameId: "fixture-matrix",
      });
    accountIds = names.map(() => randomUUID());
    const isTelnyx = (name: string) => name.startsWith("tx-");
    for (const [index, name] of names.entries()) {
      await db()
        .insert(tables.publisherSendgridAccount)
        .values({
          id: accountIds[index]!,
          publisherId,
          name,
          provider: isTelnyx(name) ? ("Telnyx" as const) : "SendGrid",
          providerConfig: name === "tx-live" ? { sandboxMode: false } : {},
          allowRealSends: true,
          allTrafficControlled: true,
          operatorState: name === "sg-paused" ? "paused" : "active",
        });
    }
    const connection = (
      index: number,
      senderDomains: string[],
      provisioning: Record<string, unknown>,
    ) => ({
      id: randomUUID(),
      publisherId,
      accountId: accountIds[index]!,
      newsletterId: null,
      username: isTelnyx(names[index]!) ? "" : `subuser-${index}`,
      administrativeEmail: `admin-${index}@example.com`,
      encryptedApiKey: encrypt(`key-${index}`),
      senderDomains,
      webhookKeys: [],
      status: "ready" as const,
      provisioning,
    });
    await db()
      .insert(tables.sendingConnection)
      .values([
        connection(
          0,
          ["example.com"],
          provisioned([
            { domain: "example.com", subdomain: "em1", valid: true, dns: [] },
          ]),
        ),
        connection(1, ["other.example.org"], provisioned([])),
        connection(2, ["example.com"], provisioned([])),
        connection(
          3,
          ["example.com"],
          provisioned(
            [
              {
                domain: "example.com",
                subdomain: "",
                valid: false,
                status: "pending",
                dns: [],
                dmarc: { policy: "none", pct: 100, status: "verified" },
              },
            ],
            false,
          ),
        ),
        connection(4, ["example.com"], provisioned([])),
      ]);
    await db()
      .insert(tables.sendingIp)
      .values(
        [0, 1, 2].map((index) => {
          const id = randomUUID();
          return {
            id,
            canonicalIpId: id,
            accountId: accountIds[index]!,
            publisherId,
            address: `192.0.2.${170 + index}`,
            status: "active" as const,
            providerVerifiedAt: new Date(),
            verifiedAccountRevision: 1,
            hourlyLimit: 10,
            dailyLimit: 10,
          };
        }),
      );
    await seedReadiness(accountIds);
    await seedReadiness([accountIds[3]!], new Date(), false);
    verify = jest
      .spyOn(infrastructure, "verifyPinnedNewsletterSelection")
      .mockResolvedValue(undefined);
    provider = jest.spyOn(sendgrid, "sendMail").mockImplementation(() =>
      Promise.resolve(
        ok({
          statusCode: 202,
          body: {},
          headers: { "x-message-id": `${randomUUID()}.filter0` },
        }),
      ),
    );
    jest.spyOn(batch, "submitBatch").mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    restoreSecret();
    config().enableOpenTracking = previousTracking;
    await db()
      .delete(tables.newsletterSend)
      .where(eq(tables.newsletterSend.publisherId, publisherId));
    await db()
      .delete(tables.routingPolicy)
      .where(eq(tables.routingPolicy.publisherId, publisherId));
    await db()
      .delete(tables.sendingConnection)
      .where(inArray(tables.sendingConnection.accountId, accountIds));
    await db()
      .delete(tables.sendingIp)
      .where(inArray(tables.sendingIp.accountId, accountIds));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(inArray(tables.publisherSendgridAccount.id, accountIds));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, [newsletterId, publisherId]));
  });

  const idOf = (name: string) => accountIds[names.indexOf(name)]!;
  async function cell(domain: string, name: string) {
    const matrix = await getDomainMatrix(publisherId);
    const row = matrix.domains.find((item) => item.domain === domain);
    return row?.cells.find((item) => item.accountId === idOf(name));
  }
  const automatic = (name: string, extra: Record<string, unknown> = {}) => ({
    accountId: idOf(name),
    lane: { mode: "automatic" as const },
    ...extra,
  });
  async function enqueue(from = "editor@example.com") {
    const logicalMessageId = randomUUID();
    const mailbox = `${logicalMessageId}@reader.test`;
    return sendNewsletterEmail({
      workspaceId: newsletterId,
      publisherId,
      userId: `contact-${logicalMessageId}`,
      logicalMessageId,
      recipients: [mailbox],
      from,
      tags: { messageId: logicalMessageId, userId: `contact-${mailbox}` },
      mailData: { from, to: mailbox, subject: "Matrix", html: "<p>Hi</p>" },
      success: {
        type: InternalEventType.MessageSent,
        variant: {
          type: ChannelType.Email,
          from,
          to: mailbox,
          body: "<p>Hi</p>",
          subject: "Matrix",
          provider: { type: EmailProviderType.SendGrid },
        },
      },
    });
  }

  it("shows a domain verified on one provider and pending on another with their check times", async () => {
    const matrix = await getDomainMatrix(publisherId);
    expect(matrix.trucks.map((truck) => truck.name)).toEqual([...names].sort());
    const row = matrix.domains.find((item) => item.domain === "example.com")!;
    const verified = row.cells.find(
      (item) => item.accountId === idOf("sg-main"),
    );
    const pending = row.cells.find(
      (item) => item.accountId === idOf("tx-live"),
    );
    expect(verified).toMatchObject({
      state: "verified",
      authorizedBy: "domain",
      eligible: true,
      blocker: null,
    });
    expect(verified!.checkedAt).toEqual(new Date(inspectedAt));
    expect(pending).toMatchObject({
      state: "pending",
      authorizedBy: "domain",
      eligible: false,
      blocker: "readiness_failed",
    });
    expect(pending!.checkedAt).toEqual(new Date(inspectedAt));
    expect(row.dmarc).toEqual([
      {
        accountId: idOf("tx-live"),
        policy: "none",
        pct: 100,
        status: "verified",
      },
    ]);
    // unlisted domain
    expect(await cell("example.com", "sg-other")).toMatchObject({
      state: "missing",
      authorizedBy: null,
      eligible: false,
      blocker: "sender_not_authorized",
    });
    expect(
      matrix.domains.find((item) => item.domain === "other.example.org")?.cells,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: idOf("sg-other"),
          state: "missing",
        }),
      ]),
    );
  });

  it("blocks sandbox, paused, draining, retired and open circuit cells with the reason", async () => {
    expect(await cell("example.com", "tx-sandbox")).toMatchObject({
      eligible: false,
      blocker: "sandbox",
    });
    expect(await cell("example.com", "sg-paused")).toMatchObject({
      eligible: false,
      blocker: "truck_paused",
    });
    for (const [state, blocker] of [
      ["draining", "truck_draining"],
      ["retired", "truck_retired"],
    ] as const) {
      await db()
        .update(tables.publisherSendgridAccount)
        .set({ operatorState: state })
        .where(eq(tables.publisherSendgridAccount.id, idOf("sg-main")));
      expect(await cell("example.com", "sg-main")).toMatchObject({
        eligible: false,
        blocker,
      });
    }
    await db()
      .update(tables.publisherSendgridAccount)
      .set({ operatorState: "active" })
      .where(eq(tables.publisherSendgridAccount.id, idOf("sg-main")));
    const openUntil = new Date(Date.now() + 600_000);
    await db()
      .insert(tables.sendingTruckHealth)
      .values({
        accountId: idOf("sg-main"),
        scopeKind: "domain",
        scopeKey: "example.com",
        state: "open",
        openUntil,
      });
    expect(await cell("example.com", "sg-main")).toMatchObject({
      eligible: false,
      blocker: "circuit_open",
      until: openUntil,
    });
  });

  it("marks a Telnyx shared domain not applicable and never lets it carry a newsletter", async () => {
    await db()
      .update(tables.sendingConnection)
      .set({
        provisioning: provisioned([
          {
            domain: "example.com",
            subdomain: "",
            valid: false,
            status: "shared",
            limit: "shared",
            dns: [],
          },
        ]),
      })
      .where(eq(tables.sendingConnection.accountId, idOf("tx-live")));
    await seedReadiness([idOf("tx-live")]);
    expect(await cell("example.com", "tx-live")).toMatchObject({
      state: "not_applicable",
      eligible: false,
      blocker: "domain_restricted",
    });
    await putRoutingPolicy({
      publisherId,
      entries: [automatic("tx-live")],
      actor: "test",
    });
    const failure = (await enqueue())._unsafeUnwrapErr();
    expect(failure.variant).toMatchObject({ message: "no_route_for_sender" });
  });

  it("refuses an enqueue whose only route is retired", async () => {
    await putRoutingPolicy({
      publisherId,
      entries: [automatic("sg-main")],
      actor: "test",
    });
    expect((await enqueue()).isOk()).toBe(true);
    await db()
      .update(tables.publisherSendgridAccount)
      .set({ operatorState: "retired" })
      .where(eq(tables.publisherSendgridAccount.id, idOf("sg-main")));
    expect((await enqueue())._unsafeUnwrapErr().variant).toMatchObject({
      message: "no_route_for_sender",
    });
  });

  it("lists the same eligible trucks for a newsletter as the claim accepts for that From", async () => {
    // skipped tier, sending tier
    await putRoutingPolicy({
      publisherId,
      entries: [
        automatic("sg-other", { tier: 0 }),
        automatic("sg-paused", { tier: 0 }),
        automatic("tx-sandbox", { tier: 0 }),
        automatic("sg-main", { tier: 1 }),
      ],
      actor: "test",
    });
    const eligibility = await getNewsletterEligibility({
      publisherId,
      newsletterId,
      senderDomain: "example.com",
    });
    expect(eligibility.domains).toHaveLength(1);
    const [listed] = eligibility.domains;
    expect(listed!.eligibleCount).toBe(1);
    const byAccount = new Map(
      listed!.routes.map((route) => [route.accountId, route.reason]),
    );
    const result = await enqueue();
    expect(result.isOk()).toBe(true);
    await drainNewsletterSends();
    const [attempt] = await db()
      .select()
      .from(tables.newsletterSendAttempt)
      .innerJoin(
        tables.newsletterSend,
        eq(tables.newsletterSend.id, tables.newsletterSendAttempt.sendId),
      )
      .where(eq(tables.newsletterSend.publisherId, publisherId))
      .orderBy(asc(tables.newsletterSendAttempt.attemptNo));
    expect(attempt!.NewsletterSendAttempt.accountId).toBe(idOf("sg-main"));
    const claimed = new Map(
      (
        attempt!.NewsletterSendAttempt.routeDecision!.candidates as {
          accountId: string;
          result: string;
        }[]
      ).map((candidate) => [
        candidate.accountId,
        candidate.result === "chosen" ? null : candidate.result,
      ]),
    );
    expect(claimed.size).toBe(4);
    expect(claimed).toEqual(byAccount);
    expect(Object.fromEntries(claimed)).toMatchObject({
      [idOf("sg-other")]: "sender_not_authorized",
      [idOf("sg-paused")]: "truck_paused",
      [idOf("tx-sandbox")]: "sandbox",
      [idOf("sg-main")]: null,
    });
    // observed domains
    const observed = await getNewsletterEligibility({
      publisherId,
      newsletterId,
    });
    expect(observed.domains).toMatchObject([
      { domain: "example.com", source: "sends", sends: 1, eligibleCount: 1 },
    ]);
    // unauthorized domain
    const none = await getNewsletterEligibility({
      publisherId,
      newsletterId,
      senderDomain: "unlisted.example.net",
    });
    expect(none.domains[0]).toMatchObject({ eligibleCount: 0 });
    expect(none.domains[0]!.routes.every((route) => !route.eligible)).toBe(
      true,
    );
  });

  it("skips a trial Telnyx account with trial_account in the claim, matrix, eligibility and enqueue", async () => {
    await db()
      .update(tables.sendingConnection)
      .set({
        provisioning: provisioned([
          {
            domain: "example.com",
            subdomain: "",
            valid: true,
            status: "verified",
            dns: [],
          },
        ]),
      })
      .where(eq(tables.sendingConnection.accountId, idOf("tx-live")));
    await seedReadiness([idOf("tx-live")]);
    expect(await cell("example.com", "tx-live")).toMatchObject({
      eligible: true,
      blocker: null,
    });
    await db()
      .update(tables.publisherSendgridAccount)
      .set({ providerConfig: { sandboxMode: false, trialAccount: true } })
      .where(eq(tables.publisherSendgridAccount.id, idOf("tx-live")));
    expect(await cell("example.com", "tx-live")).toMatchObject({
      eligible: false,
      blocker: "trial_account",
    });
    expect(
      (await getDomainMatrix(publisherId)).trucks.find(
        (truck) => truck.accountId === idOf("tx-live"),
      ),
    ).toMatchObject({ sandbox: false, trial: true });
    await putRoutingPolicy({
      publisherId,
      entries: [
        automatic("tx-live", { tier: 0 }),
        automatic("sg-main", { tier: 1 }),
      ],
      actor: "test",
    });
    const eligibility = await getNewsletterEligibility({
      publisherId,
      newsletterId,
      senderDomain: "example.com",
    });
    expect(eligibility.domains[0]!.eligibleCount).toBe(1);
    const listed = new Map(
      eligibility.domains[0]!.routes.map((route) => [
        route.accountId,
        route.reason,
      ]),
    );
    expect(listed.get(idOf("tx-live"))).toBe("trial_account");
    expect((await enqueue()).isOk()).toBe(true);
    await drainNewsletterSends();
    const [attempt] = await db()
      .select()
      .from(tables.newsletterSendAttempt)
      .innerJoin(
        tables.newsletterSend,
        eq(tables.newsletterSend.id, tables.newsletterSendAttempt.sendId),
      )
      .where(eq(tables.newsletterSend.publisherId, publisherId))
      .orderBy(asc(tables.newsletterSendAttempt.attemptNo));
    expect(attempt!.NewsletterSendAttempt.accountId).toBe(idOf("sg-main"));
    const claimed = new Map(
      (
        attempt!.NewsletterSendAttempt.routeDecision!.candidates as {
          accountId: string;
          result: string;
        }[]
      ).map((candidate) => [
        candidate.accountId,
        candidate.result === "chosen" ? null : candidate.result,
      ]),
    );
    expect(claimed).toEqual(listed);
    await putRoutingPolicy({
      publisherId,
      entries: [automatic("tx-live")],
      actor: "test",
    });
    expect((await enqueue())._unsafeUnwrapErr().variant).toMatchObject({
      message: "no_route_for_sender",
    });
  });

  it("lists the newsletters that use a domain from sends only, per newsletter", async () => {
    await putRoutingPolicy({
      publisherId,
      entries: [automatic("sg-main")],
      actor: "test",
    });
    await enqueue();
    await enqueue("second@example.com");
    const matrix = await getDomainMatrix(publisherId);
    const row = matrix.domains.find((item) => item.domain === "example.com")!;
    expect(row.newsletters).toMatchObject([{ newsletterId, sends: 2 }]);
    expect(row.newsletters[0]!.lastSendAt).toBeInstanceOf(Date);
  });

  it("answers from stored data without any provider call", async () => {
    const telnyx = jest.spyOn(telnyxClient, "telnyxRequest");
    const http = jest.spyOn(axios, "request");
    const sendgridClient = jest.spyOn(
      NewsletterSendgridClient.prototype,
      "request",
    );
    await putRoutingPolicy({
      publisherId,
      entries: [automatic("sg-main"), automatic("tx-live")],
      actor: "test",
    });
    verify.mockClear();
    await getDomainMatrix(publisherId);
    await getNewsletterEligibility({
      publisherId,
      newsletterId,
      senderDomain: "example.com",
    });
    expect(telnyx).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(sendgridClient).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it("rejects an eligibility read for a newsletter of another publisher", async () => {
    const other = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    try {
      await expect(
        getNewsletterEligibility({ publisherId: other, newsletterId }),
      ).rejects.toMatchObject({
        statusCode: 404,
        code: "newsletter_not_found",
      });
    } finally {
      await db().delete(workspace).where(eq(workspace.id, other));
    }
  });
});
