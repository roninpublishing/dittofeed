/* eslint-disable no-await-in-loop, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/unbound-method */
import axios from "axios";
import { createHash, randomUUID } from "crypto";
import { asc, eq, inArray } from "drizzle-orm";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";

import {
  CfZone,
  CloudflareFixture,
  telnyxRecord,
} from "../../test/cloudflareFixture";
import { installNewsletterSecretFixture } from "../../test/newsletterSecretFixture";
import config, { Config } from "../config";
import { db } from "../db";
import * as tables from "../db/publisherSchema";
import { workspace } from "../db/schema";
import {
  decryptNewsletterSecret,
  encryptNewsletterSecret,
} from "../newsletterSecrets";
import {
  ProviderChangeCaller,
  setManagerProviderWrites,
} from "../providerChange";
import { createWorkspace } from "../workspaces";
import {
  createTokenConnection,
  disconnectDnsConnection,
  listDnsConnections,
  providerForConnection,
  testDnsConnection,
  updateDnsConnection,
} from "./connections";
import { cloudflareOauthAvailable, sha256Hex } from "./oauth";
import { completeDnsOauth, startDnsOauth } from "./oauthFlow";
import { applyDnsPublish, listCreatedDnsRecords, planDnsPublish } from "./plan";
import { DnsTargetInput } from "./sources";
import { spfLookups } from "./spf";

jest.mock("axios");

const ACCOUNT_A = { id: "a".repeat(32), name: "Account A" };
const ACCOUNT_B = { id: "b".repeat(32), name: "Account B" };
const TOKEN_A = "cf_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const TOKEN_B = "cf_token_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2";
const DOMAIN = "news.example.com";
const TRACKING = `dt.${DOMAIN}`;
const DKIM_NAME = `telnyx1._domainkey.${DOMAIN}`;
const DKIM_VALUE =
  "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA";

const caller = (
  roles: string[],
  extra: Partial<ProviderChangeCaller> = {},
): ProviderChangeCaller => ({
  actor: "member:admin",
  hasMember: true,
  viaKey: false,
  roles,
  ...extra,
});
const admin = caller(["Admin"]);

describe("dns publishing", () => {
  const workspaceIds: string[] = [];
  let publisherId: string;
  let newsletterId: string;
  let cf: CloudflareFixture;
  let restoreSecret: () => void;
  let previousOauth: Pick<
    Config,
    "cloudflareOauthClientId" | "cloudflareOauthClientSecret"
  >;
  let previousResolve: typeof spfLookups.resolve;

  const rows = () =>
    db()
      .select()
      .from(tables.dnsConnection)
      .where(eq(tables.dnsConnection.publisherId, publisherId))
      .orderBy(asc(tables.dnsConnection.name));
  const audit = () =>
    db()
      .select()
      .from(tables.publisherAuditEvent)
      .where(eq(tables.publisherAuditEvent.publisherId, publisherId))
      .orderBy(asc(tables.publisherAuditEvent.createdAt));

  async function connect(name: string, token: string, accountId?: string) {
    return createTokenConnection({
      publisherId,
      name,
      token,
      accountId,
      caller: admin,
    });
  }

  // tracking domain
  async function trackingDomain(records: tables.TrackingDnsRecord[]) {
    await db().insert(tables.newsletterTrackingDomain).values({
      newsletterId,
      domain: DOMAIN,
      hostname: TRACKING,
      dnsRecords: records,
    });
  }

  async function espAccount(
    provider: "SendGrid" | "Telnyx",
    name: string,
    provisioning: Record<string, unknown> = {},
  ) {
    const [account] = await db()
      .insert(tables.publisherSendgridAccount)
      .values({ publisherId, name, provider })
      .returning();
    await db()
      .insert(tables.sendingConnection)
      .values({
        publisherId,
        accountId: account!.id,
        username: "",
        administrativeEmail: "ops@example.com",
        encryptedApiKey: encryptNewsletterSecret("telnyx-runtime-key"),
        senderDomains: [DOMAIN],
        provisioning,
      });
    return account!.id;
  }

  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  function telnyxDomain(records = telnyxRecords()) {
    cf.telnyx = [{ id: "telnyx-domain-1", domain: DOMAIN, records }];
  }

  function telnyxRecords(spf = "v=spf1 include:spf.telnyx.com ~all") {
    return [
      telnyxRecord(
        "ownership",
        "TXT",
        DOMAIN,
        "telnyx-domain-verification=telnyx-domain-1",
      ),
      telnyxRecord("spf", "TXT", DOMAIN, spf, false),
      telnyxRecord("dkim", "TXT", DKIM_NAME, DKIM_VALUE),
      telnyxRecord("mx", "MX", DOMAIN, "mx.telnyx.com", false, 10),
      telnyxRecord(
        "dmarc",
        "TXT",
        `_dmarc.${DOMAIN}`,
        "v=DMARC1; p=none; rua=mailto:dmarc@telnyx.com",
        false,
      ),
    ];
  }

  const telnyxTarget = (accountId: string) => ({
    source: "esp_account" as const,
    domain: DOMAIN,
    accountId,
  });
  const trackingTarget = {
    source: "tracking" as const,
    domain: DOMAIN,
    newsletterId: "",
  };

  beforeEach(async () => {
    restoreSecret = installNewsletterSecretFixture();
    previousOauth = {
      cloudflareOauthClientId: config().cloudflareOauthClientId,
      cloudflareOauthClientSecret: config().cloudflareOauthClientSecret,
    };
    previousResolve = spfLookups.resolve;
    spfLookups.resolve = jest.fn(() => Promise.resolve(["v=spf1 -all"]));
    publisherId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    workspaceIds.push(publisherId);
    await db().insert(tables.publisher).values({ workspaceId: publisherId });
    newsletterId = (await createWorkspace({ name: randomUUID() }).then(unwrap))
      .id;
    workspaceIds.push(newsletterId);
    await db()
      .insert(tables.newsletter)
      .values({ workspaceId: newsletterId, publisherId, slug: "dns-news" });
    trackingTarget.newsletterId = newsletterId;
    cf = new CloudflareFixture();
    jest.mocked(axios.request).mockReset();
    cf.install();
    cf.tokens.set(TOKEN_A, [ACCOUNT_A]);
    cf.tokens.set(TOKEN_B, [ACCOUNT_B]);
  });

  afterEach(async () => {
    restoreSecret();
    Object.assign(config(), previousOauth);
    spfLookups.resolve = previousResolve;
    await db()
      .delete(tables.sendingConnection)
      .where(eq(tables.sendingConnection.publisherId, publisherId));
    await db()
      .delete(tables.publisherSendgridAccount)
      .where(eq(tables.publisherSendgridAccount.publisherId, publisherId));
    await db()
      .delete(workspace)
      .where(inArray(workspace.id, workspaceIds.splice(0)));
  });

  describe("connections", () => {
    it("validates the token before saving it and never returns or stores it in clear", async () => {
      await expect(connect("Main", "x".repeat(40))).rejects.toMatchObject({
        statusCode: 400,
        code: "token_rejected",
      });
      expect(await rows()).toHaveLength(0);
      const view = await connect("Main", TOKEN_A);
      expect(view).toMatchObject({
        name: "Main",
        method: "token",
        status: "active",
        accountId: ACCOUNT_A.id,
        accountName: ACCOUNT_A.name,
        last4: TOKEN_A.slice(-4),
        connectedBy: "member:admin",
        expiresAt: null,
      });
      const [stored] = await rows();
      expect(JSON.stringify(stored)).not.toContain(TOKEN_A);
      expect(decryptNewsletterSecret(stored!.encryptedCredential)).toBe(
        TOKEN_A,
      );
      const listing = await listDnsConnections(publisherId, admin, true);
      expect(JSON.stringify([view, listing])).not.toContain(TOKEN_A);
      expect(listing).toMatchObject({
        canChange: true,
        oauthAvailable: true,
        requiredPermissions: ["Account: Read", "Zone: Read", "DNS: Edit"],
      });
      expect(JSON.stringify(await audit())).not.toContain(TOKEN_A);
      expect((await audit()).map((row) => row.action)).toEqual([
        "dns.connection_create",
      ]);
    });

    it("keeps the account open when several are visible and lets the operator pick one", async () => {
      cf.tokens.set(TOKEN_A, [ACCOUNT_A, ACCOUNT_B]);
      const view = await connect("Wide", TOKEN_A);
      expect(view).toMatchObject({ accountId: null, accountName: null });
      await expect(
        updateDnsConnection({
          publisherId,
          connectionId: view.id,
          accountId: "c".repeat(32),
          caller: admin,
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: "account_not_visible" });
      const picked = await updateDnsConnection({
        publisherId,
        connectionId: view.id,
        accountId: ACCOUNT_B.id,
        caller: admin,
      });
      expect(picked).toMatchObject({
        accountId: ACCOUNT_B.id,
        accountName: ACCOUNT_B.name,
      });
      await expect(
        connect("Bad account", TOKEN_A, "d".repeat(32)),
      ).rejects.toMatchObject({ code: "account_not_visible" });
    });

    it("renames, replaces the token, tests, and disconnects with audit and without credentials", async () => {
      const view = await connect("One", TOKEN_A);
      await connect("Two", TOKEN_B);
      await expect(
        updateDnsConnection({
          publisherId,
          connectionId: view.id,
          name: "Two",
          caller: admin,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "connection_name_taken",
      });
      const renamed = await updateDnsConnection({
        publisherId,
        connectionId: view.id,
        name: "Primary",
        caller: admin,
      });
      expect(renamed.name).toBe("Primary");
      const next = "cf_token_ccccccccccccccccccccccccccccccc3";
      cf.tokens.set(next, [ACCOUNT_A]);
      const replaced = await updateDnsConnection({
        publisherId,
        connectionId: view.id,
        token: next,
        caller: admin,
      });
      expect(replaced.last4).toBe(next.slice(-4));
      await expect(
        updateDnsConnection({
          publisherId,
          connectionId: view.id,
          token: "y".repeat(40),
          caller: admin,
        }),
      ).rejects.toMatchObject({ code: "token_rejected" });
      expect(
        await testDnsConnection({ publisherId, connectionId: view.id }),
      ).toMatchObject({
        ok: true,
        accounts: 1,
        account: ACCOUNT_A,
        zones: 0,
        error: null,
      });
      cf.tokens.delete(next);
      expect(
        await testDnsConnection({ publisherId, connectionId: view.id }),
      ).toMatchObject({
        ok: false,
        error: "dns_credentials_rejected",
      });
      expect((await rows()).find((row) => row.id === view.id)).toMatchObject({
        status: "needs_reconnect",
        lastError: "credentials_rejected",
      });
      expect(
        await disconnectDnsConnection({
          publisherId,
          connectionId: view.id,
          caller: admin,
        }),
      ).toEqual({
        disconnected: true,
      });
      expect((await rows()).map((row) => row.name)).toEqual(["Two"]);
      const history = await audit();
      expect(history.map((row) => row.action)).toEqual([
        "dns.connection_create",
        "dns.connection_create",
        "dns.connection_update",
        "dns.connection_update",
        "dns.connection_disconnect",
      ]);
      expect(JSON.stringify(history)).not.toContain(next);
      expect(JSON.stringify(history)).not.toContain(TOKEN_A);
    });
  });

  describe("oauth", () => {
    const ACCESS = "oauth_access_token_00000000000000000001";
    const REFRESH = "oauth_refresh_token_0000000000000000001";

    beforeEach(() => {
      Object.assign(config(), {
        cloudflareOauthClientId: "df-client",
        cloudflareOauthClientSecret: "df-secret",
      });
      cf.tokens.set(ACCESS, [ACCOUNT_A]);
    });

    const start = async (
      input: { name?: string; connectionId?: string; viaKey?: boolean } = {
        name: "Cloud",
      },
    ) => {
      const { viaKey, ...rest } = input;
      const started = await startDnsOauth({
        publisherId,
        ...rest,
        caller: caller(["Admin"], { viaKey: viaKey ?? false }),
      });
      const url = new URL(started.authorizeUrl);
      return { ...started, url, state: url.searchParams.get("state")! };
    };

    it("is offered only when the server has a client", async () => {
      expect(cloudflareOauthAvailable()).toBe(true);
      Object.assign(config(), { cloudflareOauthClientId: undefined });
      expect(cloudflareOauthAvailable()).toBe(false);
      await expect(
        startDnsOauth({ publisherId, name: "x", caller: admin }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "oauth_not_configured",
      });
    });

    it("starts with a PKCE challenge and a single-use state bound to the browser", async () => {
      const started = await start();
      expect(started.url.origin + started.url.pathname).toBe(
        "https://dash.cloudflare.com/oauth2/auth",
      );
      expect(Object.fromEntries(started.url.searchParams)).toMatchObject({
        response_type: "code",
        client_id: "df-client",
        redirect_uri:
          "http://localhost:3000/api/public/dns/cloudflare/oauth/callback",
        code_challenge_method: "S256",
      });
      expect(started.url.searchParams.get("scope")).toContain("dns.write");
      expect(started.url.searchParams.get("scope")).toContain("offline_access");
      expect(started.bind).toBeTruthy();
      const [flow] = await db().select().from(tables.dnsOauthFlow);
      expect(flow!.stateHash).toBe(sha256Hex(started.state));
      expect(JSON.stringify(flow)).not.toContain(started.state);
      const verifier = decryptNewsletterSecret(flow!.encryptedVerifier);
      expect(verifier).toHaveLength(64);
      expect(started.url.searchParams.get("code_challenge")).toBe(
        createHash("sha256").update(verifier).digest("base64url"),
      );
      expect(flow!.bindHash).toBe(sha256Hex(started.bind!));
    });

    it("exchanges the code with the verifier and stores encrypted tokens", async () => {
      const started = await start();
      cf.codes.set("code-1", {
        access: ACCESS,
        refresh: REFRESH,
        expiresIn: 3600,
      });
      const result = await completeDnsOauth({
        state: started.state,
        code: "code-1",
        bind: started.bind!,
      });
      expect(result).toEqual({
        ok: true,
        returnTo: "/dashboard/workspace/domains",
      });
      const exchange = cf.calls.find(
        (call) => call.form?.grant_type === "authorization_code",
      )!;
      const [flowAfter] = await db().select().from(tables.dnsOauthFlow);
      expect(flowAfter).toBeUndefined();
      expect(exchange.form).toMatchObject({
        code: "code-1",
        client_id: "df-client",
        client_secret: "df-secret",
        redirect_uri:
          "http://localhost:3000/api/public/dns/cloudflare/oauth/callback",
      });
      expect(exchange.form!.code_verifier).toHaveLength(64);
      const [row] = await rows();
      expect(row).toMatchObject({
        name: "Cloud",
        method: "oauth",
        status: "active",
        accountId: ACCOUNT_A.id,
        last4: ACCESS.slice(-4),
        connectedBy: "member:admin",
      });
      expect(row!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3_000_000);
      expect(decryptNewsletterSecret(row!.encryptedRefreshCredential!)).toBe(
        REFRESH,
      );
      expect(JSON.stringify([row, await audit()])).not.toContain(ACCESS);
      expect(JSON.stringify([row, await audit()])).not.toContain(REFRESH);
      // single use
      expect(
        await completeDnsOauth({
          state: started.state,
          code: "code-1",
          bind: started.bind!,
        }),
      ).toMatchObject({
        ok: false,
        reason: "expired",
      });
    });

    it("rejects a denied grant, an unknown state and another browser without calling Cloudflare", async () => {
      const denied = await start();
      expect(
        await completeDnsOauth({
          state: denied.state,
          error: "access_denied",
          bind: denied.bind!,
        }),
      ).toMatchObject({
        ok: false,
        reason: "denied",
      });
      expect(
        await completeDnsOauth({ state: "n".repeat(43), code: "code-1" }),
      ).toMatchObject({
        ok: false,
        reason: "expired",
      });
      expect(await completeDnsOauth({ error: "access_denied" })).toMatchObject({
        ok: false,
        reason: "denied",
      });
      const other = await start({ name: "Other" });
      cf.codes.set("code-2", { access: ACCESS });
      expect(
        await completeDnsOauth({
          state: other.state,
          code: "code-2",
          bind: "wrong",
        }),
      ).toMatchObject({
        ok: false,
        reason: "bind_mismatch",
      });
      expect(
        await completeDnsOauth({
          state: other.state,
          code: "code-2",
          bind: other.bind!,
        }),
      ).toMatchObject({
        ok: false,
        reason: "expired",
      });
      expect(cf.calls.filter((call) => call.form)).toHaveLength(0);
      expect(await rows()).toHaveLength(0);
    });

    it("lets a key start a flow that is not bound to a browser and refuses a missing cookie for a session", async () => {
      const keyed = await start({ name: "Keyed", viaKey: true });
      expect(keyed.bind).toBeNull();
      cf.codes.set("code-3", {
        access: ACCESS,
        refresh: REFRESH,
        expiresIn: 3600,
      });
      expect(
        await completeDnsOauth({ state: keyed.state, code: "code-3" }),
      ).toMatchObject({ ok: true });
      const session = await start({ name: "Session" });
      expect(
        await completeDnsOauth({ state: session.state, code: "code-3" }),
      ).toMatchObject({
        ok: false,
        reason: "bind_mismatch",
      });
    });

    it("reconnects an existing connection in place and clears the needs-reconnect state", async () => {
      const first = await start();
      cf.codes.set("code-4", {
        access: ACCESS,
        refresh: REFRESH,
        expiresIn: 3600,
      });
      await completeDnsOauth({
        state: first.state,
        code: "code-4",
        bind: first.bind!,
      });
      const [row] = await rows();
      await db()
        .update(tables.dnsConnection)
        .set({ status: "needs_reconnect", lastError: "token_refresh_failed" })
        .where(eq(tables.dnsConnection.id, row!.id));
      const again = await start({ connectionId: row!.id });
      const fresh = "oauth_access_token_00000000000000000002";
      cf.tokens.set(fresh, [ACCOUNT_A]);
      cf.codes.set("code-5", {
        access: fresh,
        refresh: "oauth_refresh_token_0000000000000000002",
        expiresIn: 3600,
      });
      expect(
        await completeDnsOauth({
          state: again.state,
          code: "code-5",
          bind: again.bind!,
        }),
      ).toMatchObject({ ok: true });
      const after = await rows();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: row!.id,
        status: "active",
        lastError: null,
        last4: fresh.slice(-4),
      });
    });

    describe("refresh", () => {
      const NEW_ACCESS = "oauth_access_token_00000000000000000009";
      const NEW_REFRESH = "oauth_refresh_token_0000000000000000009";

      async function expiring(seconds: number) {
        const started = await start();
        cf.codes.set("code-r", {
          access: ACCESS,
          refresh: REFRESH,
          expiresIn: 3600,
        });
        await completeDnsOauth({
          state: started.state,
          code: "code-r",
          bind: started.bind!,
        });
        const [row] = await rows();
        await db()
          .update(tables.dnsConnection)
          .set({ expiresAt: new Date(Date.now() + seconds * 1000) })
          .where(eq(tables.dnsConnection.id, row!.id));
        cf.calls.length = 0;
        return row!;
      }

      it("refreshes in place shortly before expiry and uses the new token", async () => {
        const row = await expiring(20);
        cf.tokens.set(NEW_ACCESS, [ACCOUNT_A]);
        cf.refreshGrants.set(REFRESH, {
          access: NEW_ACCESS,
          refresh: NEW_REFRESH,
          expiresIn: 3600,
        });
        expect(
          await testDnsConnection({ publisherId, connectionId: row.id }),
        ).toMatchObject({ ok: true });
        const refresh = cf.calls.find(
          (call) => call.form?.grant_type === "refresh_token",
        )!;
        expect(refresh.form).toMatchObject({
          refresh_token: REFRESH,
          client_id: "df-client",
          client_secret: "df-secret",
        });
        expect(
          cf.calls.find((call) => call.url.endsWith("/accounts"))!.token,
        ).toBe(NEW_ACCESS);
        const [after] = await rows();
        expect(after).toMatchObject({
          last4: NEW_ACCESS.slice(-4),
          revision: row.revision + 1,
          status: "active",
        });
        expect(
          decryptNewsletterSecret(after!.encryptedRefreshCredential!),
        ).toBe(NEW_REFRESH);
        expect(after!.expiresAt!.getTime()).toBeGreaterThan(
          Date.now() + 3_000_000,
        );
        // no second refresh
        await testDnsConnection({ publisherId, connectionId: row.id });
        expect(cf.calls.filter((call) => call.form)).toHaveLength(1);
      });

      it("does not refresh a token with time left", async () => {
        const row = await expiring(3000);
        await testDnsConnection({ publisherId, connectionId: row.id });
        expect(cf.calls.filter((call) => call.form)).toHaveLength(0);
      });

      it("marks the connection as needing a reconnect when the refresh is rejected", async () => {
        const row = await expiring(20);
        const result = await testDnsConnection({
          publisherId,
          connectionId: row.id,
        });
        expect(result).toMatchObject({
          ok: false,
          error: "dns_connection_needs_reconnect",
        });
        expect((await rows())[0]).toMatchObject({
          status: "needs_reconnect",
          lastError: "token_refresh_failed",
        });
        const before = cf.calls.length;
        await expect(
          providerForConnection((await rows())[0]!),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: "dns_connection_needs_reconnect",
        });
        expect(cf.calls).toHaveLength(before);
      });

      it("keeps the connection active when the token endpoint is only unavailable", async () => {
        const row = await expiring(20);
        cf.tokenStatus = 503;
        expect(
          await testDnsConnection({ publisherId, connectionId: row.id }),
        ).toMatchObject({
          ok: false,
          error: "dns_provider_unavailable",
        });
        expect((await rows())[0]).toMatchObject({
          status: "active",
          lastError: null,
        });
      });
    });
  });

  describe("zone lookup across connections", () => {
    it("finds the zone in the second connection and skips connections that cannot be used", async () => {
      await connect("A first", TOKEN_A);
      await connect("B second", TOKEN_B);
      cf.addZone("example.org", ACCOUNT_A.id);
      cf.addZone("example.com", ACCOUNT_B.id);
      await trackingDomain([
        { type: "CNAME", name: TRACKING, value: "dt.dittotrx.com" },
      ]);
      const plan = await planDnsPublish({
        publisherId,
        target: trackingTarget,
      });
      expect(plan).toMatchObject({
        status: "ready",
        connection: { name: "B second", accountId: ACCOUNT_B.id },
        zone: { name: "example.com" },
      });
      expect(plan.records).toMatchObject([
        {
          action: "create",
          type: "CNAME",
          name: TRACKING,
          proposed: "dt.dittotrx.com",
        },
      ]);
      cf.tokens.delete(TOKEN_A);
      const skipped = await planDnsPublish({
        publisherId,
        target: trackingTarget,
      });
      expect(skipped.skippedConnections).toEqual([
        {
          connectionId: expect.any(String),
          name: "A first",
          code: "dns_credentials_rejected",
        },
      ]);
      expect((await rows()).find((row) => row.name === "A first")!.status).toBe(
        "needs_reconnect",
      );
      const later = await planDnsPublish({
        publisherId,
        target: trackingTarget,
      });
      expect(later.skippedConnections[0]!.code).toBe(
        "dns_connection_needs_reconnect",
      );
    });

    it("asks the operator to pick when two connections cover the zone and refuses a silent choice", async () => {
      const first = await connect("A first", TOKEN_A);
      await connect("B second", TOKEN_B);
      cf.addZone("example.com", ACCOUNT_A.id);
      cf.addZone("example.com", ACCOUNT_B.id);
      await trackingDomain([
        { type: "CNAME", name: TRACKING, value: "dt.dittotrx.com" },
      ]);
      const ambiguous = await planDnsPublish({
        publisherId,
        target: trackingTarget,
      });
      expect(ambiguous).toMatchObject({
        status: "choose_connection",
        records: [],
        planHash: null,
        connection: null,
      });
      expect(ambiguous.candidates.map((item) => item.name)).toEqual([
        "A first",
        "B second",
      ]);
      await expect(
        applyDnsPublish({
          publisherId,
          target: trackingTarget,
          planHash: "a".repeat(64),
          caller: admin,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: "connection_required" });
      expect(cf.writes()).toHaveLength(0);
      const chosen = await planDnsPublish({
        publisherId,
        target: trackingTarget,
        connectionId: first.id,
      });
      expect(chosen).toMatchObject({
        status: "ready",
        connection: { id: first.id },
      });
      const result = await applyDnsPublish({
        publisherId,
        target: trackingTarget,
        connectionId: first.id,
        planHash: chosen.planHash!,
        caller: admin,
      });
      expect(result).toMatchObject({
        status: "applied",
        connectionId: first.id,
      });
      expect(cf.zones[0]!.records).toHaveLength(1);
      expect(cf.zones[1]!.records).toHaveLength(0);
    });

    it("reports no connections, no covering zone and no records", async () => {
      await trackingDomain([
        { type: "CNAME", name: TRACKING, value: "dt.dittotrx.com" },
      ]);
      expect(
        await planDnsPublish({ publisherId, target: trackingTarget }),
      ).toMatchObject({
        status: "no_connections",
        records: [],
        planHash: null,
      });
      await connect("A first", TOKEN_A);
      cf.addZone("example.com", ACCOUNT_B.id);
      expect(
        await planDnsPublish({ publisherId, target: trackingTarget }),
      ).toMatchObject({
        status: "no_zone",
        zone: null,
      });
      expect(
        await planDnsPublish({
          publisherId,
          target: { source: "domain", domain: "unknown.example.com" },
        }),
      ).toMatchObject({ status: "no_records" });
    });
  });

  describe("plan and apply", () => {
    let zone: CfZone;

    beforeEach(async () => {
      await connect("Main", TOKEN_A);
    });

    const plan = (target: DnsTargetInput) =>
      planDnsPublish({ publisherId, target });
    const apply = async (
      target: DnsTargetInput,
      callerValue: ProviderChangeCaller = admin,
    ) =>
      applyDnsPublish({
        publisherId,
        target,
        planHash: (await plan(target)).planHash!,
        caller: callerValue,
      });
    const byName = <T extends { name: string; type: string }>(
      records: T[],
      name: string,
      type = "TXT",
    ) =>
      records.filter((record) => record.name === name && record.type === type);

    describe("tracking records", () => {
      beforeEach(async () => {
        await trackingDomain([
          { type: "CNAME", name: TRACKING, value: "dt.dittotrx.com" },
          {
            type: "TXT",
            name: `_cf-custom-hostname.${TRACKING}`,
            value: "ownership-1",
          },
          { type: "TXT", name: `_acme-challenge.${TRACKING}`, value: "acme-a" },
          { type: "TXT", name: `_acme-challenge.${TRACKING}`, value: "acme-b" },
        ]);
      });

      it("creates a DNS-only CNAME and adds each TXT by value", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "TXT",
            name: `_acme-challenge.${TRACKING}`,
            content: '"acme-a"',
          },
        ]);
        const planned = await plan(trackingTarget);
        expect(
          planned.records.map(({ type, name, action, purpose }) => ({
            type,
            name,
            action,
            purpose,
          })),
        ).toEqual([
          {
            type: "TXT",
            name: `_acme-challenge.${TRACKING}`,
            action: "unchanged",
            purpose: "validation",
          },
          {
            type: "TXT",
            name: `_acme-challenge.${TRACKING}`,
            action: "create",
            purpose: "validation",
          },
          {
            type: "TXT",
            name: `_cf-custom-hostname.${TRACKING}`,
            action: "create",
            purpose: "ownership",
          },
          { type: "CNAME", name: TRACKING, action: "create", purpose: "cname" },
        ]);
        const result = await apply(trackingTarget);
        expect(result).toMatchObject({
          status: "applied",
          unchanged: 1,
          blocked: 0,
        });
        const posts = cf.writes();
        expect(posts.map((call) => call.method)).toEqual([
          "POST",
          "POST",
          "POST",
        ]);
        const cname = posts.find((call) => call.body?.type === "CNAME")!;
        expect(cname.body).toMatchObject({
          name: TRACKING,
          content: "dt.dittotrx.com",
          proxied: false,
        });
        expect(
          byName(zone.records, `_acme-challenge.${TRACKING}`)
            .map((record) => record.content)
            .sort(),
        ).toEqual(['"acme-a"', "acme-b"]);
        const registry = (await listCreatedDnsRecords(publisherId)).records;
        expect(
          registry.map((record) => `${record.type} ${record.name}`).sort(),
        ).toEqual([
          `CNAME ${TRACKING}`,
          `TXT _acme-challenge.${TRACKING}`,
          `TXT _cf-custom-hostname.${TRACKING}`,
        ]);
        expect(registry[0]).toMatchObject({
          connectionName: "Main",
          zoneName: "example.com",
          createdBy: "member:admin",
        });
        // converged
        expect(
          (await plan(trackingTarget)).records.every(
            (record) => record.action === "unchanged",
          ),
        ).toBe(true);
        await expect(apply(trackingTarget)).rejects.toMatchObject({
          statusCode: 400,
          code: "no_changes",
        });
      });

      it("updates a CNAME in place to the target and DNS-only, and leaves a matching one alone", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "CNAME",
            name: TRACKING,
            content: "old.example.net",
            proxied: true,
          },
        ]);
        const planned = await plan(trackingTarget);
        const cname = planned.records.find(
          (record) => record.type === "CNAME",
        )!;
        expect(cname).toMatchObject({
          action: "update",
          current: "old.example.net (proxied)",
          proposed: "dt.dittotrx.com",
        });
        await apply(trackingTarget);
        const patch = cf.writes().find((call) => call.method === "PATCH")!;
        expect(patch.body).toEqual({
          content: "dt.dittotrx.com",
          proxied: false,
        });
        expect(byName(zone.records, TRACKING, "CNAME")).toHaveLength(1);
        expect(
          zone.records.find((record) => record.type === "CNAME"),
        ).toMatchObject({ proxied: false });
        // proxy flag only
        zone.records.find((record) => record.type === "CNAME")!.proxied = true;
        const flag = (await plan(trackingTarget)).records.find(
          (record) => record.type === "CNAME",
        )!;
        expect(flag).toMatchObject({
          action: "update",
          current: "dt.dittotrx.com (proxied)",
        });
        cf.calls.length = 0;
        await apply(trackingTarget);
        expect(
          cf.writes().find((call) => call.method === "PATCH")!.body,
        ).toEqual({ proxied: false });
      });

      it("blocks a CNAME where another record type exists, never deletes, and still writes the rest", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          { type: "A", name: TRACKING, content: "192.0.2.10" },
        ]);
        const planned = await plan(trackingTarget);
        expect(
          planned.records.find((record) => record.type === "CNAME"),
        ).toMatchObject({
          action: "blocked",
          reason: "type_conflict",
          current: "A 192.0.2.10",
        });
        const result = await apply(trackingTarget);
        expect(result).toMatchObject({ blocked: 1 });
        expect(result.applied.map((record) => record.name).sort()).toEqual([
          `_acme-challenge.${TRACKING}`,
          `_acme-challenge.${TRACKING}`,
          `_cf-custom-hostname.${TRACKING}`,
        ]);
        expect(
          zone.records.find((record) => record.type === "A"),
        ).toBeDefined();
        expect(cf.calls.some((call) => call.method === "DELETE")).toBe(false);
        expect(zone.records.some((record) => record.type === "CNAME")).toBe(
          false,
        );
      });

      it("blocks a TXT where a CNAME already sits at the name", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "CNAME",
            name: `_cf-custom-hostname.${TRACKING}`,
            content: "elsewhere.example.net",
          },
        ]);
        const planned = await plan(trackingTarget);
        expect(
          planned.records.find((record) =>
            record.name.startsWith("_cf-custom"),
          ),
        ).toMatchObject({
          action: "blocked",
          reason: "type_conflict",
        });
      });

      it("writes a stale plan never, and the audit shows the started and result rows around the writes", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        const planned = await plan(trackingTarget);
        zone.records.push({
          id: "f".repeat(32),
          type: "TXT",
          name: `_acme-challenge.${TRACKING}`,
          content: "acme-a",
          ttl: 1,
        });
        await expect(
          applyDnsPublish({
            publisherId,
            target: trackingTarget,
            planHash: planned.planHash!,
            caller: admin,
          }),
        ).rejects.toMatchObject({ statusCode: 409, code: "plan_stale" });
        expect(cf.writes()).toHaveLength(0);
        expect(
          (await audit()).filter((row) => row.action.startsWith("dns.publish")),
        ).toHaveLength(0);
        const fresh = await plan(trackingTarget);
        const seen: string[][] = [];
        cf.onCall = async (call) => {
          if (call.method === "POST")
            seen.push(
              (await audit())
                .filter((row) => row.action.startsWith("dns.publish"))
                .map((row) => row.action),
            );
        };
        await applyDnsPublish({
          publisherId,
          target: trackingTarget,
          planHash: fresh.planHash!,
          caller: admin,
        });
        expect(seen[0]).toEqual(["dns.publish"]);
        expect(seen[seen.length - 1]).toEqual(["dns.publish"]);
        const rowsAfter = (await audit()).filter((row) =>
          row.action.startsWith("dns.publish"),
        );
        expect(rowsAfter.map((row) => row.action)).toEqual([
          "dns.publish",
          "dns.publish_result",
        ]);
        expect(rowsAfter[0]).toMatchObject({
          actor: "member:admin",
          targetId: expect.any(String),
          previous: {
            changes: expect.arrayContaining([
              expect.objectContaining({
                type: "CNAME",
                name: TRACKING,
                value: null,
              }),
            ]),
          },
          next: {
            status: "started",
            planHash: fresh.planHash,
            connection: "Main",
            zone: "example.com",
            actorRole: "Admin",
          },
        });
        expect(rowsAfter[1]!.next).toMatchObject({
          status: "applied",
          applied: 3,
          requested: 3,
        });
        expect(JSON.stringify(rowsAfter)).not.toContain(TOKEN_A);
      });

      it("records a failed write, keeps what was written and converges on re-apply", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        let posts = 0;
        cf.failWrite = (call) => {
          if (call.method !== "POST") return undefined;
          posts += 1;
          return posts === 2 ? 500 : undefined;
        };
        await expect(apply(trackingTarget)).rejects.toMatchObject({
          statusCode: 502,
          code: "dns_provider_unavailable",
        });
        expect(zone.records).toHaveLength(1);
        const failed = (await audit()).filter(
          (row) => row.action === "dns.publish_result",
        );
        expect(failed).toHaveLength(1);
        expect(failed[0]!.next).toMatchObject({
          status: "failed",
          code: "dns_provider_unavailable",
          applied: 1,
          requested: 4,
        });
        expect((await listCreatedDnsRecords(publisherId)).records).toHaveLength(
          1,
        );
        cf.failWrite = undefined;
        const planned = await plan(trackingTarget);
        expect(
          planned.records.filter((record) => record.action === "create"),
        ).toHaveLength(3);
        await apply(trackingTarget);
        expect(zone.records).toHaveLength(4);
        expect(
          (await plan(trackingTarget)).records.every(
            (record) => record.action === "unchanged",
          ),
        ).toBe(true);
        const results = (await audit()).filter(
          (row) => row.action === "dns.publish_result",
        );
        expect(results.map((row) => row.next)).toMatchObject([
          { status: "failed" },
          { status: "applied" },
        ]);
      });

      it("marks the connection when Cloudflare rejects the credential during a write", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        cf.failWrite = () => 403;
        await expect(apply(trackingTarget)).rejects.toMatchObject({
          code: "dns_credentials_rejected",
        });
        expect((await rows())[0]!.status).toBe("needs_reconnect");
      });
    });

    describe("ESP account records", () => {
      let telnyxId: string;

      beforeEach(async () => {
        telnyxId = await espAccount("Telnyx", "Telnyx one");
        telnyxDomain();
      });

      it("never writes MX or DMARC and shows them as they are", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          { type: "MX", name: DOMAIN, content: "mail.other.example" },
          {
            type: "TXT",
            name: `_dmarc.${DOMAIN}`,
            content: '"v=DMARC1; p=reject"',
          },
        ]);
        const planned = await plan(telnyxTarget(telnyxId));
        expect(
          planned.records.find((record) => record.purpose === "mx"),
        ).toMatchObject({
          action: "blocked",
          reason: "never_written",
          current: "MX mail.other.example",
        });
        expect(
          planned.records.find((record) => record.purpose === "dmarc"),
        ).toMatchObject({
          action: "blocked",
          reason: "never_written",
          current: "TXT v=DMARC1; p=reject",
        });
        await apply(telnyxTarget(telnyxId));
        for (const call of cf.writes()) {
          expect(call.body?.type).not.toBe("MX");
          expect(String(call.body?.name)).not.toContain("_dmarc");
        }
        expect(
          zone.records.filter((record) => record.type === "MX"),
        ).toHaveLength(1);
        expect(
          zone.records.filter((record) => record.name.startsWith("_dmarc")),
        ).toHaveLength(1);
        expect(
          zone.records.find((record) => record.name === `_dmarc.${DOMAIN}`)!
            .content,
        ).toBe('"v=DMARC1; p=reject"');
      });

      it("creates one SPF record when none exists and none a second time", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        const planned = await plan(telnyxTarget(telnyxId));
        expect(
          planned.records.find((record) => record.purpose === "spf"),
        ).toMatchObject({
          action: "create",
          proposed: "v=spf1 include:spf.telnyx.com ~all",
        });
        await apply(telnyxTarget(telnyxId));
        expect(
          byName(zone.records, DOMAIN).filter((record) =>
            record.content.startsWith("v=spf1"),
          ),
        ).toHaveLength(1);
        const again = await plan(telnyxTarget(telnyxId));
        expect(
          again.records.find((record) => record.purpose === "spf"),
        ).toMatchObject({ action: "unchanged" });
      });

      it("merges the needed include into an existing SPF record, byte for byte elsewhere, and keeps its quoting", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "TXT",
            name: DOMAIN,
            content:
              '"v=spf1  ip4:192.0.2.0/24 include:_spf.google.com   -all"',
          },
          {
            type: "TXT",
            name: DOMAIN,
            content: "google-site-verification=abc",
          },
        ]);
        const planned = await plan(telnyxTarget(telnyxId));
        expect(
          planned.records.find((record) => record.purpose === "spf"),
        ).toMatchObject({
          action: "update",
          current: "v=spf1  ip4:192.0.2.0/24 include:_spf.google.com   -all",
          proposed:
            "v=spf1  ip4:192.0.2.0/24 include:_spf.google.com   include:spf.telnyx.com -all",
        });
        await apply(telnyxTarget(telnyxId));
        const patch = cf.writes().find((call) => call.method === "PATCH")!;
        expect(patch.body).toEqual({
          content:
            '"v=spf1  ip4:192.0.2.0/24 include:_spf.google.com   include:spf.telnyx.com -all"',
        });
        expect(
          cf
            .writes()
            .some(
              (call) =>
                call.method === "POST" &&
                String(call.body?.content).startsWith("v=spf1"),
            ),
        ).toBe(false);
        const spf = zone.records.filter(
          (record) =>
            record.name === DOMAIN && record.content.includes("v=spf1"),
        );
        expect(spf).toHaveLength(1);
        // ownership TXT
        expect(
          zone.records.filter(
            (record) => record.name === DOMAIN && record.type === "TXT",
          ),
        ).toHaveLength(3);
        const again = await plan(telnyxTarget(telnyxId));
        expect(
          again.records.find((record) => record.purpose === "spf"),
        ).toMatchObject({ action: "unchanged" });
      });

      it("inserts before a redirect when there is no all term and appends when there is neither", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "TXT",
            name: DOMAIN,
            content: "v=spf1 redirect=_spf.example.net",
          },
        ]);
        expect(
          (await plan(telnyxTarget(telnyxId))).records.find(
            (record) => record.purpose === "spf",
          )!.proposed,
        ).toBe("v=spf1 include:spf.telnyx.com redirect=_spf.example.net");
        zone.records[0]!.content = "v=spf1 mx";
        expect(
          (await plan(telnyxTarget(telnyxId))).records.find(
            (record) => record.purpose === "spf",
          )!.proposed,
        ).toBe("v=spf1 mx include:spf.telnyx.com");
      });

      it("blocks a second SPF record, a record over 255 characters and a merge over 10 lookups", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "TXT",
            name: DOMAIN,
            content: "v=spf1 include:a.example.net ~all",
          },
          {
            type: "TXT",
            name: DOMAIN,
            content: "v=spf1 include:b.example.net ~all",
          },
        ]);
        const spf = async () =>
          (await plan(telnyxTarget(telnyxId))).records.find(
            (record) => record.purpose === "spf",
          )!;
        expect(await spf()).toMatchObject({
          action: "blocked",
          reason: "multiple_spf_records",
        });
        zone.records.pop();
        const includes = (count: number) =>
          Array.from(
            { length: count },
            (_, index) => `include:i${index}.t.co`,
          ).join(" ");
        zone.records[0]!.content = `v=spf1 ${includes(9)} ~all`;
        // lookup limit
        expect(await spf()).toMatchObject({ action: "update" });
        zone.records[0]!.content = `v=spf1 ${includes(10)} ~all`;
        expect(await spf()).toMatchObject({
          action: "blocked",
          reason: "spf_lookup_limit",
        });
        // nested includes count
        zone.records[0]!.content = `v=spf1 ${includes(8)} ~all`;
        spfLookups.resolve = jest.fn((name: string) =>
          Promise.resolve([
            name === "spf.telnyx.com"
              ? "v=spf1 include:n1.example.net include:n2.example.net -all"
              : "v=spf1 -all",
          ]),
        );
        expect(await spf()).toMatchObject({
          action: "blocked",
          reason: "spf_lookup_limit",
        });
        spfLookups.resolve = jest.fn(() => Promise.resolve(["v=spf1 -all"]));
        zone.records[0]!.content = `v=spf1 ip4:192.0.2.${"1".repeat(250)} ~all`;
        expect(await spf()).toMatchObject({
          action: "blocked",
          reason: "spf_too_long",
        });
        await apply(telnyxTarget(telnyxId));
        expect(
          cf
            .writes()
            .some((call) =>
              String(call.body?.content ?? "").includes("v=spf1"),
            ),
        ).toBe(false);
      });

      it("reads an unreadable nested include as an incomplete count, not a block", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          {
            type: "TXT",
            name: DOMAIN,
            content: "v=spf1 include:x.example.net ~all",
          },
        ]);
        spfLookups.resolve = jest.fn(() =>
          Promise.reject(new Error("timeout")),
        );
        const planned = await plan(telnyxTarget(telnyxId));
        expect(
          planned.records.find((record) => record.purpose === "spf"),
        ).toMatchObject({ action: "update" });
        expect(planned.warnings).toContain("spf_lookup_count_incomplete");
      });

      it("blocks a DKIM record whose selector already holds another key", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id, [
          { type: "TXT", name: DKIM_NAME, content: '"v=DKIM1; k=rsa; p=OLD"' },
        ]);
        const planned = await plan(telnyxTarget(telnyxId));
        expect(
          planned.records.find((record) => record.purpose === "dkim"),
        ).toMatchObject({
          action: "blocked",
          reason: "dkim_value_differs",
          current: "v=DKIM1; k=rsa; p=OLD",
        });
        await apply(telnyxTarget(telnyxId));
        expect(
          zone.records.filter((record) => record.name === DKIM_NAME),
        ).toHaveLength(1);
      });

      it("blocks a record outside the zone that covers the domain", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        cf.telnyx[0]!.records.push(
          telnyxRecord("other", "TXT", "elsewhere.example.org", "x=1"),
        );
        const planned = await plan(telnyxTarget(telnyxId));
        expect(
          planned.records.find(
            (record) => record.name === "elsewhere.example.org",
          ),
        ).toMatchObject({
          action: "blocked",
          reason: "outside_zone",
        });
      });

      it("merges the SPF needs of two ESP accounts into one record", async () => {
        await espAccount("SendGrid", "SendGrid one", {
          domains: [
            {
              domain: DOMAIN,
              subdomain: "em",
              dns: [
                {
                  type: "CNAME",
                  host: `em1.${DOMAIN}`,
                  data: "u1.wl.sendgrid.net",
                  valid: false,
                },
                {
                  type: "CNAME",
                  host: `s1._domainkey.${DOMAIN}`,
                  data: "s1.domainkey.u1.wl.sendgrid.net",
                  valid: false,
                },
                {
                  type: "TXT",
                  host: DOMAIN,
                  data: "v=spf1 include:sendgrid.net -all",
                  valid: false,
                },
              ],
            },
          ],
        });
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        const planned = await plan({ source: "domain", domain: DOMAIN });
        const spf = planned.records.filter(
          (record) => record.purpose === "spf",
        );
        expect(spf).toHaveLength(1);
        expect(spf[0]).toMatchObject({
          action: "create",
          proposed: "v=spf1 include:sendgrid.net include:spf.telnyx.com ~all",
        });
        const cnames = planned.records.filter(
          (record) => record.type === "CNAME",
        );
        expect(cnames.map((record) => record.name)).toEqual([
          `em1.${DOMAIN}`,
          `s1._domainkey.${DOMAIN}`,
        ]);
        expect(
          cnames.every(
            (record) =>
              record.source === "sendgrid" && record.purpose !== "spf",
          ),
        ).toBe(true);
        await apply({ source: "domain", domain: DOMAIN });
        for (const call of cf
          .writes()
          .filter((item) => item.body?.type === "CNAME")) {
          expect(call.body).toMatchObject({ proxied: false });
        }
        expect(
          byName(zone.records, DOMAIN).filter((record) =>
            record.content.startsWith("v=spf1"),
          ),
        ).toHaveLength(1);
      });

      it("keeps a failing Telnyx read out of a domain plan as a warning but fails the account plan", async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        await espAccount("SendGrid", "SendGrid two", {
          domains: [
            {
              domain: DOMAIN,
              subdomain: "em",
              dns: [
                {
                  type: "CNAME",
                  host: `em2.${DOMAIN}`,
                  data: "u2.wl.sendgrid.net",
                },
              ],
            },
          ],
        });
        cf.telnyx = [];
        const domainPlan = await plan({ source: "domain", domain: DOMAIN });
        expect(domainPlan.records.map((record) => record.name)).toEqual([
          `em2.${DOMAIN}`,
        ]);
        const original = jest.mocked(axios.request).getMockImplementation()!;
        jest
          .mocked(axios.request)
          .mockImplementation((request) =>
            String(request.url).includes("api.telnyx.com")
              ? Promise.resolve({ status: 401, data: {}, headers: {} } as never)
              : original(request),
          );
        expect(
          (await plan({ source: "domain", domain: DOMAIN })).warnings,
        ).toEqual(["provider_records_unavailable:Telnyx one"]);
        await expect(plan(telnyxTarget(telnyxId))).rejects.toMatchObject({
          code: "telnyx_credentials_rejected",
        });
      });
    });

    describe("permissions", () => {
      beforeEach(async () => {
        zone = cf.addZone("example.com", ACCOUNT_A.id);
        await trackingDomain([
          { type: "CNAME", name: TRACKING, value: "dt.dittotrx.com" },
        ]);
      });

      const manager = caller(["WorkspaceManager"]);
      const matrix: [
        string,
        ProviderChangeCaller,
        number | null,
        string | null,
      ][] = [
        ["Admin", admin, null, null],
        [
          "delegated Admin key",
          caller(["Admin"], { viaKey: true, actor: "api-key:k" }),
          null,
          null,
        ],
        ["Manager with the permission", manager, null, null],
        ["Author", caller(["Author"]), 403, "provider_change_forbidden"],
        ["Viewer", caller(["Viewer"]), 403, "provider_change_forbidden"],
        ["no role", caller([]), 403, "provider_change_forbidden"],
        [
          "legacy key",
          caller([], { hasMember: false, viaKey: true, actor: "api-key:old" }),
          403,
          "legacy_key_refused",
        ],
      ];

      it.each(matrix)(
        "%s connects and publishes only when allowed",
        async (_name, who, status, code) => {
          const target = trackingTarget;
          const planned = await plan(target);
          const attempts = async () => {
            await createTokenConnection({
              publisherId,
              name: `By ${randomUUID()}`,
              token: TOKEN_B,
              caller: who,
            });
            await applyDnsPublish({
              publisherId,
              target,
              planHash: planned.planHash!,
              caller: who,
            });
          };
          if (!status) {
            await attempts();
            expect(zone.records).toHaveLength(1);
          } else {
            await expect(attempts()).rejects.toMatchObject({
              statusCode: status,
              code,
            });
            expect(zone.records).toHaveLength(0);
            expect(cf.writes()).toHaveLength(0);
            expect(await rows()).toHaveLength(1);
          }
        },
      );

      it("takes the manager permission away from managers and leaves Admin untouched", async () => {
        const planned = await plan(trackingTarget);
        await setManagerProviderWrites({
          publisherId,
          enabled: false,
          caller: admin,
        });
        await expect(
          applyDnsPublish({
            publisherId,
            target: trackingTarget,
            planHash: planned.planHash!,
            caller: caller(["WorkspaceManager"]),
          }),
        ).rejects.toMatchObject({
          statusCode: 403,
          code: "manager_provider_changes_disabled",
        });
        await expect(
          disconnectDnsConnection({
            publisherId,
            connectionId: (await rows())[0]!.id,
            caller: caller(["WorkspaceManager"]),
          }),
        ).rejects.toMatchObject({ code: "manager_provider_changes_disabled" });
        expect(cf.writes()).toHaveLength(0);
        await expect(
          applyDnsPublish({
            publisherId,
            target: trackingTarget,
            planHash: planned.planHash!,
            caller: admin,
          }),
        ).resolves.toMatchObject({ status: "applied" });
      });

      it("lets a legacy key and a viewer read the connection list without changing it", async () => {
        const legacy = caller([], { hasMember: false, viaKey: true });
        expect(
          await listDnsConnections(publisherId, legacy, true),
        ).toMatchObject({ canChange: false });
        expect(
          (await listDnsConnections(publisherId, caller(["Viewer"]), false))
            .connections,
        ).toHaveLength(1);
      });
    });
  });
});
