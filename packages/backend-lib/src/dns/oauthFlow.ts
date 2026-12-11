import { timingSafeEqual } from "crypto";
import { and, count, eq, lt, sql } from "drizzle-orm";

import { db } from "../db";
import { dnsConnection, dnsOauthFlow } from "../db/publisherSchema";
import {
  decryptNewsletterSecret,
  encryptNewsletterSecret,
} from "../newsletterSecrets";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import {
  authorizeProviderChange,
  ProviderChangeCaller,
} from "../providerChange";
import { recordPublisherAudit } from "../publisherAudit";
import { CloudflareDnsProvider } from "./cloudflare";
import {
  cleanConnectionName,
  dnsFail,
  loadDnsConnection,
  MAX_DNS_CONNECTIONS,
} from "./connections";
import {
  cloudflareAuthorizeUrl,
  cloudflareOauthSettings,
  exchangeCloudflareCode,
  newOauthSecrets,
  sha256Hex,
} from "./oauth";
import { DnsAccount } from "./types";

const FLOW_SECONDS = 600;
const MAX_LIVE_FLOWS = 20;
const DEFAULT_RETURN = "/dashboard/workspace/domains";

export type OauthFailure =
  | "denied"
  | "expired"
  | "bind_mismatch"
  | "token_exchange_failed"
  | "oauth_not_configured"
  | "failed";

export function dnsReturnPath(value?: string): string {
  if (value === undefined) return DEFAULT_RETURN;
  if (
    !/^\/dashboard\/[A-Za-z0-9/_-]{1,200}$/.test(value) ||
    value.includes("//")
  )
    return dnsFail(400, "invalid_return_to");
  return value;
}

export async function startDnsOauth(input: {
  publisherId: string;
  name?: string;
  connectionId?: string;
  returnTo?: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  const settings = cloudflareOauthSettings();
  if (!settings) return dnsFail(400, "oauth_not_configured");
  const returnTo = dnsReturnPath(input.returnTo);
  if (!input.connectionId === !input.name)
    return dnsFail(400, "oauth_target_invalid");
  let name: string | null = null;
  if (input.connectionId) {
    await loadDnsConnection(input.publisherId, input.connectionId);
  } else {
    name = cleanConnectionName(input.name ?? "");
    const [taken] = await db()
      .select({ id: dnsConnection.id })
      .from(dnsConnection)
      .where(
        and(
          eq(dnsConnection.publisherId, input.publisherId),
          eq(dnsConnection.name, name),
        ),
      );
    if (taken) return dnsFail(409, "connection_name_taken");
    const [total] = await db()
      .select({ total: count() })
      .from(dnsConnection)
      .where(eq(dnsConnection.publisherId, input.publisherId));
    if ((total?.total ?? 0) >= MAX_DNS_CONNECTIONS)
      return dnsFail(409, "dns_connection_limit");
  }
  const secrets = newOauthSecrets();
  const expiresAt = new Date(Date.now() + FLOW_SECONDS * 1000);
  await db().transaction(async (tx) => {
    await tx
      .delete(dnsOauthFlow)
      .where(
        and(
          eq(dnsOauthFlow.publisherId, input.publisherId),
          lt(dnsOauthFlow.expiresAt, new Date()),
        ),
      );
    const [live] = await tx
      .select({ total: count() })
      .from(dnsOauthFlow)
      .where(eq(dnsOauthFlow.publisherId, input.publisherId));
    if ((live?.total ?? 0) >= MAX_LIVE_FLOWS)
      dnsFail(409, "too_many_oauth_flows");
    await tx.insert(dnsOauthFlow).values({
      publisherId: input.publisherId,
      connectionId: input.connectionId ?? null,
      name,
      stateHash: sha256Hex(secrets.state),
      encryptedVerifier: encryptNewsletterSecret(secrets.verifier),
      // browser binding
      bindHash: input.caller.viaKey ? null : sha256Hex(secrets.bind),
      returnTo,
      createdBy: input.caller.actor,
      expiresAt,
    });
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.caller.actor,
      action: "dns.oauth_start",
      targetType: "dns_connection",
      targetId: input.connectionId ?? null,
      previous: null,
      next: { name, reconnect: !!input.connectionId, actorRole: role },
    });
  });
  return {
    authorizeUrl: cloudflareAuthorizeUrl(
      settings,
      secrets.state,
      secrets.challenge,
    ),
    expiresAt: expiresAt.toISOString(),
    bind: input.caller.viaKey ? null : secrets.bind,
  };
}

function sameHash(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

// callback
export async function completeDnsOauth(input: {
  state?: string;
  code?: string;
  error?: string;
  bind?: string;
}): Promise<
  | { ok: true; returnTo: string }
  | { ok: false; reason: OauthFailure; returnTo: string }
> {
  const failed = (reason: OauthFailure, returnTo = DEFAULT_RETURN) => ({
    ok: false as const,
    reason,
    returnTo,
  });
  if (!input.state || input.state.length > 256)
    return failed(input.error ? "denied" : "expired");
  // single use
  const [flow] = await db()
    .delete(dnsOauthFlow)
    .where(eq(dnsOauthFlow.stateHash, sha256Hex(input.state)))
    .returning();
  if (!flow || flow.expiresAt.getTime() < Date.now()) return failed("expired");
  if (flow.bindHash) {
    if (!input.bind || !sameHash(flow.bindHash, sha256Hex(input.bind)))
      return failed("bind_mismatch", flow.returnTo);
  }
  if (input.error) return failed("denied", flow.returnTo);
  if (!input.code || input.code.length > 2048)
    return failed("failed", flow.returnTo);
  const exchange = await exchangeCloudflareCode(
    input.code,
    decryptNewsletterSecret(flow.encryptedVerifier),
  );
  if (exchange.state === "unconfigured")
    return failed("oauth_not_configured", flow.returnTo);
  if (exchange.state !== "ok")
    return failed("token_exchange_failed", flow.returnTo);
  let accounts: DnsAccount[];
  try {
    accounts = await new CloudflareDnsProvider(
      exchange.accessToken,
      null,
    ).verify();
  } catch (error) {
    return failed(
      error instanceof NewsletterInfrastructureError
        ? "token_exchange_failed"
        : "failed",
      flow.returnTo,
    );
  }
  try {
    await db().transaction(async (tx) => {
      const credentials = {
        method: "oauth" as const,
        status: "active" as const,
        encryptedCredential: encryptNewsletterSecret(exchange.accessToken),
        encryptedRefreshCredential: exchange.refreshToken
          ? encryptNewsletterSecret(exchange.refreshToken)
          : null,
        last4: exchange.accessToken.slice(-4),
        expiresAt: exchange.expiresAt,
        lastError: null,
        connectedBy: flow.createdBy,
        connectedAt: new Date(),
      };
      let row: typeof dnsConnection.$inferSelect | undefined;
      if (flow.connectionId) {
        const [current] = await tx
          .select()
          .from(dnsConnection)
          .where(eq(dnsConnection.id, flow.connectionId))
          .for("update");
        if (!current) throw new Error("connection removed");
        // keep account
        const keep =
          accounts.find((item) => item.id === current.accountId) ??
          (accounts.length === 1 ? accounts[0] : undefined);
        [row] = await tx
          .update(dnsConnection)
          .set({
            ...credentials,
            accountId: keep?.id ?? null,
            accountName: keep?.name ?? null,
            revision: sql`${dnsConnection.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(dnsConnection.id, current.id))
          .returning();
      } else {
        const only = accounts.length === 1 ? accounts[0] : undefined;
        [row] = await tx
          .insert(dnsConnection)
          .values({
            ...credentials,
            publisherId: flow.publisherId,
            name: flow.name ?? "Cloudflare",
            accountId: only?.id ?? null,
            accountName: only?.name ?? null,
          })
          .returning();
      }
      if (!row) throw new Error("connection write failed");
      await recordPublisherAudit(tx, {
        publisherId: flow.publisherId,
        actor: flow.createdBy,
        action: "dns.connection_oauth",
        targetType: "dns_connection",
        targetId: row.id,
        previous: null,
        next: {
          name: row.name,
          method: row.method,
          accountId: row.accountId,
          accountName: row.accountName,
          last4: row.last4,
          reconnect: !!flow.connectionId,
        },
      });
    });
  } catch {
    return failed("failed", flow.returnTo);
  }
  return { ok: true, returnTo: flow.returnTo };
}
