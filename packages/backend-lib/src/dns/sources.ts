import { and, eq, ne } from "drizzle-orm";
import { domainToASCII } from "url";

import { db } from "../db";
import {
  newsletter,
  newsletterTrackingDomain,
  publisherSendgridAccount,
  sendingConnection,
} from "../db/publisherSchema";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { field, list, text } from "../sendingAdapters/telnyxJson";
import { isSpf, unquoteTxt } from "./spf";
import {
  ProviderDnsRecord,
  ProviderRecordType,
  telnyxDomainRecords,
} from "./telnyxRecords";

export type DnsPurpose =
  | "cname"
  | "ownership"
  | "dkim"
  | "spf"
  | "mx"
  | "dmarc"
  | "validation";
export type DnsRecordSource = "tracking" | "sendgrid" | "telnyx";

export interface NeededRecord {
  source: DnsRecordSource;
  purpose: DnsPurpose;
  type: ProviderRecordType;
  name: string;
  value: string;
}

export interface DnsTargetInput {
  source: "domain" | "tracking" | "esp_account";
  domain: string;
  newsletterId?: string;
  accountId?: string;
}

export interface Collected {
  target: DnsTargetInput;
  lookupHost: string;
  records: NeededRecord[];
  warnings: string[];
}

const dnsName =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/;

export function normalizeDnsName(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

function invalid(code: string, status = 400): never {
  throw new NewsletterInfrastructureError(status, code);
}

export function normalizeTarget(input: DnsTargetInput): DnsTargetInput {
  const trimmed = input.domain.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\s/\\:@?#%[\]\x00-\x1f\x7f]/.test(trimmed))
    invalid("dns_domain_invalid");
  const domain = domainToASCII(trimmed).toLowerCase().replace(/\.$/, "");
  if (domain.length > 253 || !dnsName.test(domain))
    invalid("dns_domain_invalid");
  if (input.source === "tracking" && (!input.newsletterId || input.accountId))
    invalid("dns_target_invalid");
  if (
    input.source === "esp_account" &&
    (!input.accountId || input.newsletterId)
  )
    invalid("dns_target_invalid");
  if (input.source === "domain" && (input.accountId || input.newsletterId))
    invalid("dns_target_invalid");
  return {
    source: input.source,
    domain,
    ...(input.newsletterId ? { newsletterId: input.newsletterId } : {}),
    ...(input.accountId ? { accountId: input.accountId } : {}),
  };
}

function purposeOf(
  type: ProviderRecordType,
  name: string,
  value: string,
  hint?: string,
): DnsPurpose {
  if (type === "MX") return "mx";
  if (type === "TXT" && isSpf(unquoteTxt(value))) return "spf";
  if (
    hint === "dmarc" ||
    name.startsWith("_dmarc.") ||
    /^v=DMARC1/i.test(unquoteTxt(value))
  )
    return "dmarc";
  if (hint === "dkim" || name.includes("._domainkey.")) return "dkim";
  if (
    hint === "ownership" ||
    name.startsWith("_cf-custom-hostname.") ||
    /^telnyx-domain-verification=/i.test(value)
  )
    return "ownership";
  if (type === "CNAME") return "cname";
  return "validation";
}

function trackingRecords(
  rows: {
    domain: string;
    hostname: string;
    dnsRecords: { type: string; name: string; value: string }[];
  }[],
): NeededRecord[] {
  return rows.flatMap((row) =>
    row.dnsRecords.flatMap((record) => {
      if (record.type !== "CNAME" && record.type !== "TXT") return [];
      const name = normalizeDnsName(record.name);
      return [
        {
          source: "tracking" as const,
          purpose: purposeOf(record.type, name, record.value),
          type: record.type,
          name,
          value: record.value,
        },
      ];
    }),
  );
}

function sendgridRecords(
  provisioning: Record<string, unknown>,
  domain: string,
): NeededRecord[] {
  const entries = Array.isArray(provisioning.domains)
    ? provisioning.domains
    : [];
  return entries.flatMap((entry: unknown) => {
    if (text(field(entry, "domain"))?.toLowerCase() !== domain) return [];
    return list(field(entry, "dns")).flatMap((item) => {
      const type = text(field(item, "type"))?.toUpperCase();
      const host = text(field(item, "host"));
      const data = text(field(item, "data"));
      if (!host || data === undefined) return [];
      if (type !== "CNAME" && type !== "TXT" && type !== "MX") return [];
      const name = normalizeDnsName(host);
      return [
        {
          source: "sendgrid" as const,
          purpose: purposeOf(type, name, data),
          type,
          name,
          value: type === "CNAME" ? normalizeDnsName(data) : data,
        },
      ];
    });
  });
}

function telnyxNeeded(records: ProviderDnsRecord[]): NeededRecord[] {
  return records.map((record) => {
    const name = normalizeDnsName(record.host);
    return {
      source: "telnyx" as const,
      purpose: purposeOf(record.type, name, record.value, record.purpose),
      type: record.type,
      name,
      value:
        record.type === "CNAME" ? normalizeDnsName(record.value) : record.value,
    };
  });
}

function listsDomain(
  connection: typeof sendingConnection.$inferSelect,
  domain: string,
): boolean {
  const known = [
    ...connection.senderDomains,
    ...connection.senderEmails.map((email) => email.split("@")[1] ?? ""),
  ].map((item) => item.toLowerCase());
  if (known.includes(domain)) return true;
  const stored = Array.isArray(connection.provisioning.domains)
    ? connection.provisioning.domains
    : [];
  return stored.some(
    (entry: unknown) => text(field(entry, "domain"))?.toLowerCase() === domain,
  );
}

// needed records
export async function collectNeededRecords(
  publisherId: string,
  input: DnsTargetInput,
): Promise<Collected> {
  const target = normalizeTarget(input);
  const warnings: string[] = [];
  const records: NeededRecord[] = [];
  let lookupHost = target.domain;
  if (target.source !== "esp_account") {
    const rows = await db()
      .select({ row: newsletterTrackingDomain })
      .from(newsletterTrackingDomain)
      .innerJoin(
        newsletter,
        eq(newsletter.workspaceId, newsletterTrackingDomain.newsletterId),
      )
      .where(
        and(
          eq(newsletter.publisherId, publisherId),
          eq(newsletterTrackingDomain.isCurrent, true),
          target.newsletterId
            ? eq(newsletterTrackingDomain.newsletterId, target.newsletterId)
            : eq(newsletterTrackingDomain.domain, target.domain),
        ),
      );
    const matching = rows
      .map(({ row }) => row)
      .filter(
        (row) => row.domain === target.domain || row.hostname === target.domain,
      );
    if (target.source === "tracking") {
      if (!matching[0]) invalid("tracking_domain_not_configured", 404);
      lookupHost = matching[0].hostname;
      // own zone lookup
      target.domain = matching[0].domain;
    }
    records.push(...trackingRecords(matching));
  }
  if (target.source !== "tracking") {
    const accounts = await db()
      .select({
        account: publisherSendgridAccount,
        connection: sendingConnection,
      })
      .from(publisherSendgridAccount)
      .innerJoin(
        sendingConnection,
        eq(sendingConnection.accountId, publisherSendgridAccount.id),
      )
      .where(
        and(
          eq(publisherSendgridAccount.publisherId, publisherId),
          ne(publisherSendgridAccount.operatorState, "retired"),
          target.accountId
            ? eq(publisherSendgridAccount.id, target.accountId)
            : undefined,
        ),
      );
    if (target.source === "esp_account" && !accounts.length)
      invalid("esp_account_not_found", 404);
    for (const truck of accounts) {
      if (!listsDomain(truck.connection, target.domain)) continue;
      if (truck.account.provider === "SendGrid") {
        records.push(
          ...sendgridRecords(truck.connection.provisioning, target.domain),
        );
        continue;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const found = await telnyxDomainRecords(truck, target.domain);
        records.push(...telnyxNeeded(found));
      } catch (error) {
        // account failure
        if (target.source === "esp_account") throw error;
        warnings.push(`provider_records_unavailable:${truck.account.name}`);
      }
    }
  }
  return { target, lookupHost, records, warnings };
}
