import { and, asc, count, eq, sql } from "drizzle-orm";

import { db } from "../db";
import { dnsConnection, DnsConnectionStatus } from "../db/publisherSchema";
import {
  decryptNewsletterSecret,
  encryptNewsletterSecret,
} from "../newsletterSecrets";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import {
  authorizeProviderChange,
  canChangeProvider,
  ProviderChangeCaller,
} from "../providerChange";
import { recordPublisherAudit } from "../publisherAudit";
import { CloudflareDnsProvider } from "./cloudflare";
import { refreshCloudflareToken } from "./oauth";
import { DNS_REQUIRED_PERMISSIONS, DnsAccount, DnsProvider } from "./types";

type Connection = typeof dnsConnection.$inferSelect;

export const MAX_DNS_CONNECTIONS = 20;
// refresh margin
const REFRESH_MARGIN_MS = 60_000;
const TOKEN = /^[A-Za-z0-9._~+/=-]{20,512}$/;

export function dnsFail(status: number, code: string): never {
  throw new NewsletterInfrastructureError(status, code);
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505"
  );
}

export function publicDnsConnection(row: Connection) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    method: row.method,
    status: row.status,
    accountId: row.accountId,
    accountName: row.accountName,
    last4: row.last4,
    connectedAt: row.connectedAt.toISOString(),
    connectedBy: row.connectedBy,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastError: row.lastError,
  };
}

// audit view
function auditView(row: Connection) {
  return {
    name: row.name,
    method: row.method,
    status: row.status,
    accountId: row.accountId,
    accountName: row.accountName,
    last4: row.last4,
  };
}

export function cleanToken(value: string): string {
  const token = value.trim();
  if (!TOKEN.test(token)) dnsFail(400, "token_invalid");
  return token;
}

export function cleanConnectionName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 64) dnsFail(400, "connection_name_invalid");
  return name;
}

export async function loadDnsConnection(
  publisherId: string,
  connectionId: string,
): Promise<Connection> {
  const [row] = await db()
    .select()
    .from(dnsConnection)
    .where(
      and(
        eq(dnsConnection.id, connectionId),
        eq(dnsConnection.publisherId, publisherId),
      ),
    );
  if (!row) return dnsFail(404, "dns_connection_not_found");
  return row;
}

export async function listDnsConnectionRows(
  publisherId: string,
): Promise<Connection[]> {
  return db()
    .select()
    .from(dnsConnection)
    .where(eq(dnsConnection.publisherId, publisherId))
    .orderBy(asc(dnsConnection.name));
}

export async function listDnsConnections(
  publisherId: string,
  caller: ProviderChangeCaller,
  oauthAvailable: boolean,
) {
  const [rows, canChange] = await Promise.all([
    listDnsConnectionRows(publisherId),
    canChangeProvider(publisherId, caller),
  ]);
  return {
    connections: rows.map(publicDnsConnection),
    oauthAvailable,
    canChange,
    requiredPermissions: [...DNS_REQUIRED_PERMISSIONS],
  };
}

async function markStatus(
  connectionId: string,
  status: DnsConnectionStatus,
  lastError: string | null,
) {
  await db()
    .update(dnsConnection)
    .set({ status, lastError, updatedAt: new Date() })
    .where(eq(dnsConnection.id, connectionId));
}

type Refresh =
  | { state: "fresh"; row: Connection }
  | { state: "rejected" }
  | { state: "unavailable" }
  | { state: "unconfigured" };

// row refresh
async function refreshInPlace(connectionId: string): Promise<Refresh> {
  return db().transaction(async (tx): Promise<Refresh> => {
    const [row] = await tx
      .select()
      .from(dnsConnection)
      .where(eq(dnsConnection.id, connectionId))
      .for("update");
    if (!row) return { state: "rejected" };
    // already refreshed
    if (
      !row.expiresAt ||
      row.expiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS
    )
      return { state: "fresh", row };
    if (!row.encryptedRefreshCredential) {
      await tx
        .update(dnsConnection)
        .set({
          status: "needs_reconnect",
          lastError: "token_refresh_failed",
          updatedAt: new Date(),
        })
        .where(eq(dnsConnection.id, row.id));
      return { state: "rejected" };
    }
    const outcome = await refreshCloudflareToken(
      decryptNewsletterSecret(row.encryptedRefreshCredential),
    );
    if (outcome.state === "unconfigured") return { state: "unconfigured" };
    if (outcome.state === "unavailable") return { state: "unavailable" };
    if (outcome.state === "rejected") {
      await tx
        .update(dnsConnection)
        .set({
          status: "needs_reconnect",
          lastError: "token_refresh_failed",
          updatedAt: new Date(),
        })
        .where(eq(dnsConnection.id, row.id));
      return { state: "rejected" };
    }
    const [updated] = await tx
      .update(dnsConnection)
      .set({
        encryptedCredential: encryptNewsletterSecret(outcome.accessToken),
        last4: outcome.accessToken.slice(-4),
        expiresAt: outcome.expiresAt,
        ...(outcome.refreshToken
          ? {
              encryptedRefreshCredential: encryptNewsletterSecret(
                outcome.refreshToken,
              ),
            }
          : {}),
        status: "active",
        lastError: null,
        revision: sql`${dnsConnection.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(dnsConnection.id, row.id))
      .returning();
    return updated ? { state: "fresh", row: updated } : { state: "rejected" };
  });
}

// fresh connection
export async function freshDnsConnection(row: Connection): Promise<Connection> {
  if (row.status === "needs_reconnect")
    return dnsFail(409, "dns_connection_needs_reconnect");
  if (
    row.method !== "oauth" ||
    !row.expiresAt ||
    row.expiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS
  )
    return row;
  const result = await refreshInPlace(row.id);
  if (result.state === "fresh") return result.row;
  if (result.state === "rejected")
    return dnsFail(409, "dns_connection_needs_reconnect");
  if (result.state === "unconfigured")
    return dnsFail(409, "oauth_not_configured");
  return dnsFail(502, "dns_provider_unavailable");
}

export async function providerForConnection(
  row: Connection,
): Promise<{ provider: DnsProvider; connection: Connection }> {
  const connection = await freshDnsConnection(row);
  return {
    provider: new CloudflareDnsProvider(
      decryptNewsletterSecret(connection.encryptedCredential),
      connection.accountId,
    ),
    connection,
  };
}

// rejected credential
export async function noteRejected(connectionId: string) {
  await markStatus(connectionId, "needs_reconnect", "credentials_rejected");
}

function pickAccount(
  accounts: DnsAccount[],
  requested: string | undefined,
): DnsAccount | null {
  if (requested) {
    const hit = accounts.find((account) => account.id === requested);
    if (!hit) return dnsFail(400, "account_not_visible");
    return hit;
  }
  return accounts.length === 1 ? accounts[0] ?? null : null;
}

async function checkedAccounts(token: string): Promise<DnsAccount[]> {
  try {
    return await new CloudflareDnsProvider(token, null).verify();
  } catch (error) {
    if (
      error instanceof NewsletterInfrastructureError &&
      error.code === "dns_credentials_rejected"
    )
      return dnsFail(400, "token_rejected");
    throw error;
  }
}

export async function createTokenConnection(input: {
  publisherId: string;
  name: string;
  token: string;
  accountId?: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  const name = cleanConnectionName(input.name);
  const token = cleanToken(input.token);
  const [existing] = await db()
    .select({ total: count() })
    .from(dnsConnection)
    .where(eq(dnsConnection.publisherId, input.publisherId));
  if ((existing?.total ?? 0) >= MAX_DNS_CONNECTIONS)
    dnsFail(409, "dns_connection_limit");
  // validate first
  const accounts = await checkedAccounts(token);
  if (!accounts.length) dnsFail(400, "account_read_required");
  const account = pickAccount(accounts, input.accountId);
  try {
    return await db().transaction(async (tx) => {
      const [row] = await tx
        .insert(dnsConnection)
        .values({
          publisherId: input.publisherId,
          name,
          method: "token",
          accountId: account?.id ?? null,
          accountName: account?.name ?? null,
          encryptedCredential: encryptNewsletterSecret(token),
          last4: token.slice(-4),
          connectedBy: input.caller.actor,
        })
        .returning();
      if (!row) throw new Error("connection insert failed");
      await recordPublisherAudit(tx, {
        publisherId: input.publisherId,
        actor: input.caller.actor,
        action: "dns.connection_create",
        targetType: "dns_connection",
        targetId: row.id,
        previous: null,
        next: { ...auditView(row), actorRole: role },
      });
      return publicDnsConnection(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) return dnsFail(409, "connection_name_taken");
    throw error;
  }
}

export async function updateDnsConnection(input: {
  publisherId: string;
  connectionId: string;
  name?: string;
  accountId?: string;
  token?: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  if (
    input.name === undefined &&
    input.accountId === undefined &&
    input.token === undefined
  )
    dnsFail(400, "no_changes");
  const before = await loadDnsConnection(input.publisherId, input.connectionId);
  const name =
    input.name === undefined ? undefined : cleanConnectionName(input.name);
  const token = input.token === undefined ? undefined : cleanToken(input.token);
  let credential: string | undefined = token;
  if (input.accountId !== undefined || token !== undefined) {
    // account source
    credential ??= decryptNewsletterSecret(
      (await freshDnsConnection(before)).encryptedCredential,
    );
  }
  let account: DnsAccount | null | undefined;
  if (credential !== undefined) {
    const accounts = await checkedAccounts(credential);
    if (input.accountId !== undefined)
      account = pickAccount(accounts, input.accountId);
    else if (token !== undefined) {
      if (!accounts.length) dnsFail(400, "account_read_required");
      // keep account
      account =
        accounts.find((item) => item.id === before.accountId) ??
        pickAccount(accounts, undefined);
    }
  }
  try {
    return await db().transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(dnsConnection)
        .where(eq(dnsConnection.id, before.id))
        .for("update");
      if (!current) return dnsFail(404, "dns_connection_not_found");
      const [row] = await tx
        .update(dnsConnection)
        .set({
          ...(name === undefined ? {} : { name }),
          ...(account === undefined
            ? {}
            : {
                accountId: account?.id ?? null,
                accountName: account?.name ?? null,
              }),
          ...(token === undefined
            ? {}
            : {
                method: "token" as const,
                encryptedCredential: encryptNewsletterSecret(token),
                encryptedRefreshCredential: null,
                expiresAt: null,
                last4: token.slice(-4),
                status: "active" as const,
                lastError: null,
                connectedBy: input.caller.actor,
                connectedAt: new Date(),
              }),
          revision: sql`${dnsConnection.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(dnsConnection.id, current.id))
        .returning();
      if (!row) return dnsFail(404, "dns_connection_not_found");
      await recordPublisherAudit(tx, {
        publisherId: input.publisherId,
        actor: input.caller.actor,
        action: "dns.connection_update",
        targetType: "dns_connection",
        targetId: row.id,
        previous: auditView(current),
        next: {
          ...auditView(row),
          tokenReplaced: token !== undefined,
          actorRole: role,
        },
      });
      return publicDnsConnection(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) return dnsFail(409, "connection_name_taken");
    throw error;
  }
}

export interface DnsConnectionTestResult {
  ok: boolean;
  accounts: number;
  account: DnsAccount | null;
  accountList: DnsAccount[];
  zones: number | null;
  error: string | null;
}

// connection test
export async function testDnsConnection(input: {
  publisherId: string;
  connectionId: string;
}): Promise<DnsConnectionTestResult> {
  const row = await loadDnsConnection(input.publisherId, input.connectionId);
  const result: DnsConnectionTestResult = {
    ok: false,
    accounts: 0,
    account: null,
    accountList: [],
    zones: null,
    error: null,
  };
  try {
    const { provider, connection } = await providerForConnection(row);
    const accounts = await provider.verify();
    result.accounts = accounts.length;
    result.accountList = accounts;
    result.account =
      accounts.find((item) => item.id === connection.accountId) ?? null;
    result.zones = await provider.countZones();
    if (connection.accountId && !result.account)
      result.error = "account_not_visible";
    else if (!accounts.length) result.error = "account_read_required";
    else result.ok = true;
    if (result.ok && (connection.status !== "active" || connection.lastError))
      await markStatus(connection.id, "active", null);
  } catch (error) {
    result.error =
      error instanceof NewsletterInfrastructureError
        ? error.code
        : "dns_provider_unavailable";
    if (result.error === "dns_credentials_rejected") await noteRejected(row.id);
  }
  return result;
}

export async function disconnectDnsConnection(input: {
  publisherId: string;
  connectionId: string;
  caller: ProviderChangeCaller;
}) {
  const role = await authorizeProviderChange(input.publisherId, input.caller);
  return db().transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(dnsConnection)
      .where(
        and(
          eq(dnsConnection.id, input.connectionId),
          eq(dnsConnection.publisherId, input.publisherId),
        ),
      )
      .for("update");
    if (!row) return dnsFail(404, "dns_connection_not_found");
    await recordPublisherAudit(tx, {
      publisherId: input.publisherId,
      actor: input.caller.actor,
      action: "dns.connection_disconnect",
      targetType: "dns_connection",
      targetId: row.id,
      previous: auditView(row),
      next: { disconnected: true, actorRole: role },
    });
    await tx.delete(dnsConnection).where(eq(dnsConnection.id, row.id));
    return { disconnected: true as const };
  });
}
