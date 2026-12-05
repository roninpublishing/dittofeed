import { decryptNewsletterSecret } from "../newsletterSecrets";
import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { telnyxRequest } from "./telnyxClient";
import { field, list, text } from "./telnyxJson";
import { SendingTruck } from "./types";

// events a connection must receive
export const TELNYX_REQUIRED_EVENTS = [
  "email.delivered",
  "email.bounced",
  "email.failed",
  "email.complained",
  "email.unsubscribed",
  "email_domain.verified",
  "email_domain.degraded",
  "email_domain.suspended",
] as const;
export const TELNYX_WEBHOOK_EVENTS = [
  "email.queued",
  "email.sent",
  ...TELNYX_REQUIRED_EVENTS,
  "email.cancelled",
  "email.daily_limit_exceeded",
] as const;

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const LIVE_TTL_MS = 30_000;

export interface TelnyxDomainReport {
  domain: string;
  valid: boolean;
  status: string;
  webhook: "ready" | "missing" | "unverifiable" | "not_checked";
}
export interface TelnyxInspection {
  ready: boolean;
  findings: string[];
  domains: TelnyxDomainReport[];
}

export function telnyxCallbackUrl(
  callbackBaseUrl: string | null,
  connectionId: string,
): string | null {
  return callbackBaseUrl
    ? `${callbackBaseUrl}/api/public/webhooks/telnyx/connections/${connectionId}`
    : null;
}

function credentialOf({ account, connection }: SendingTruck): string | null {
  const stored = account.encryptedManagementKey ?? connection.encryptedApiKey;
  return stored ? decryptNewsletterSecret(stored) : null;
}

function failure(status: number): NewsletterInfrastructureError {
  return status === 401 || status === 403
    ? new NewsletterInfrastructureError(502, "telnyx_credentials_rejected")
    : new NewsletterInfrastructureError(502, "telnyx_unavailable");
}

interface RemoteDomain {
  id: string;
  domain: string;
  status: string;
  usable: boolean;
}

async function remoteDomains(apiKey: string): Promise<RemoteDomain[]> {
  const found: RemoteDomain[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const response = await telnyxRequest({
      apiKey,
      method: "GET",
      path: "/email_domains",
      params: {
        "page[number]": page,
        "page[size]": PAGE_SIZE,
        "filter[type]": "custom",
      },
    });
    if (response.status !== 200) throw failure(response.status);
    for (const item of list(field(response.data, "data"))) {
      const id = text(field(item, "id"));
      const domain = text(field(item, "domain"));
      if (!id || !domain) continue;
      found.push({
        id,
        domain: domain.toLowerCase(),
        status: text(field(item, "status")) ?? "unknown",
        usable: field(item, "usable_for_sending") === true,
      });
    }
    const pages = field(field(response.data, "meta"), "total_pages");
    if (typeof pages !== "number" || page >= pages) break;
  }
  return found;
}

async function webhookState(
  apiKey: string,
  domainId: string,
  url: string,
): Promise<TelnyxDomainReport["webhook"]> {
  try {
    const response = await telnyxRequest({
      apiKey,
      method: "GET",
      path: `/email_domains/${encodeURIComponent(domainId)}/webhooks`,
      params: { "page[size]": PAGE_SIZE },
    });
    if (response.status !== 200) return "unverifiable";
    return list(field(response.data, "data")).some((hook) => {
      const events = list(field(hook, "events"));
      return (
        field(hook, "url") === url &&
        TELNYX_REQUIRED_EVENTS.every((event) => events.includes(event))
      );
    })
      ? "ready"
      : "missing";
  } catch {
    return "unverifiable";
  }
}

// read-only readiness of one Telnyx account
export async function inspectTelnyxTruck(
  truck: SendingTruck,
): Promise<TelnyxInspection> {
  const { account, connection } = truck;
  const findings: string[] = [];
  if (!connection.encryptedApiKey)
    findings.push("runtime_credentials_required");
  if (!connection.webhookKeys.length) findings.push("webhook_key_required");
  const url = telnyxCallbackUrl(account.callbackBaseUrl, connection.id);
  if (!url) findings.push("callback_origin_required");
  const wanted = [
    ...new Set([
      ...connection.senderDomains,
      ...connection.senderEmails.map((email) => email.split("@")[1] ?? ""),
    ]),
  ]
    .map((domain) => domain.toLowerCase())
    .filter(Boolean);
  if (!wanted.length) findings.push("sender_identity_not_verified");
  const apiKey = credentialOf(truck);
  const domains: TelnyxDomainReport[] = [];
  if (apiKey && wanted.length) {
    const remote = await remoteDomains(apiKey);
    for (const name of wanted) {
      const match = remote.find((item) => item.domain === name);
      const valid = match?.status === "verified" && match.usable;
      const report: TelnyxDomainReport = {
        domain: name,
        valid,
        status: match?.status ?? "missing",
        webhook: "not_checked",
      };
      domains.push(report);
      if (!valid) findings.push("sender_identity_not_verified");
      if (match?.status === "degraded") findings.push("domain_degraded");
      if (match?.status === "suspended") findings.push("domain_suspended");
      if (valid && match && url) {
        // eslint-disable-next-line no-await-in-loop
        report.webhook = await webhookState(apiKey, match.id, url);
        if (report.webhook === "missing") findings.push("webhook_not_ready");
        if (report.webhook === "unverifiable")
          findings.push("webhook_unverifiable");
      }
    }
  }
  const unique = [...new Set(findings)];
  return { ready: unique.length === 0, findings: unique, domains };
}

// short-lived live check for claim and submit
const live = new Map<string, { at: number; result: TelnyxInspection }>();

export async function inspectTelnyxLive(
  truck: SendingTruck,
): Promise<TelnyxInspection> {
  const key = `${truck.connection.id}:${truck.connection.revision}`;
  const cached = live.get(key);
  if (cached && Date.now() - cached.at < LIVE_TTL_MS) return cached.result;
  const result = await inspectTelnyxTruck(truck);
  live.set(key, { at: Date.now(), result });
  return result;
}

export function clearTelnyxLiveInspections(): void {
  live.clear();
}
