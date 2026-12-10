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
  "email.clicked",
  "email.cancelled",
  "email.daily_limit_exceeded",
] as const;

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const LIVE_TTL_MS = 30_000;

export interface TelnyxDmarcReport {
  policy: string | null;
  pct: number | null;
  status: string | null;
}
export interface TelnyxDomainReport {
  domain: string;
  valid: boolean;
  status: string;
  limit?: "shared";
  webhook: "ready" | "missing" | "unverifiable" | "not_checked";
  legacyReceiver?: boolean;
  dmarc?: TelnyxDmarcReport;
}
export interface TelnyxInspection {
  ready: boolean;
  findings: string[];
  warnings: string[];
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

export function credentialOf({
  account,
  connection,
}: SendingTruck): string | null {
  const stored = account.encryptedManagementKey ?? connection.encryptedApiKey;
  return stored ? decryptNewsletterSecret(stored) : null;
}

export function telnyxFailure(status: number): NewsletterInfrastructureError {
  return status === 401 || status === 403
    ? new NewsletterInfrastructureError(502, "telnyx_credentials_rejected")
    : new NewsletterInfrastructureError(502, "telnyx_unavailable");
}
const failure = telnyxFailure;

// per-connection route and the older standalone receiver
export function isLegacyTelnyxReceiver(url: string): boolean {
  try {
    return /\/webhooks\/telnyx\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export interface TelnyxTracking {
  open_tracking: boolean;
  click_tracking: boolean;
  unsubscribe_tracking: boolean;
}

export interface TelnyxHook {
  id: string;
  url: string;
  events: string[];
}

export interface RemoteDomain {
  id: string;
  domain: string;
  status: string;
  usable: boolean;
  tracking: TelnyxTracking;
  inboundEnabled: boolean;
  dmarc: TelnyxDmarcReport & { rua: string | null };
}

export async function remoteDomains(
  apiKey: string,
  type: "custom" | "shared" = "custom",
): Promise<RemoteDomain[]> {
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
        "filter[type]": type,
      },
    });
    if (response.status !== 200) throw failure(response.status);
    for (const item of list(field(response.data, "data"))) {
      const id = text(field(item, "id"));
      const domain = text(field(item, "domain"));
      if (!id || !domain) continue;
      const dmarc = field(item, "dmarc_policy");
      const pct = field(dmarc, "pct");
      const tracking = field(item, "tracking");
      const dmarcStatus = text(field(field(item, "verification"), "dmarc"));
      found.push({
        id,
        domain: domain.toLowerCase(),
        status: text(field(item, "status")) ?? "unknown",
        usable: field(item, "usable_for_sending") === true,
        tracking: {
          open_tracking: field(tracking, "open_tracking") === true,
          click_tracking: field(tracking, "click_tracking") === true,
          unsubscribe_tracking:
            field(tracking, "unsubscribe_tracking") === true,
        },
        inboundEnabled: field(field(item, "inbound"), "enabled") === true,
        dmarc: {
          policy: text(field(dmarc, "p")) ?? null,
          pct: typeof pct === "number" ? pct : null,
          rua: text(field(dmarc, "rua")) ?? null,
          status: dmarcStatus ?? null,
        },
      });
    }
    const pages = field(field(response.data, "meta"), "total_pages");
    if (typeof pages !== "number" || page >= pages) break;
  }
  return found;
}

// webhooks registered on one domain
export async function remoteWebhooks(
  apiKey: string,
  domainId: string,
): Promise<TelnyxHook[]> {
  const response = await telnyxRequest({
    apiKey,
    method: "GET",
    path: `/email_domains/${encodeURIComponent(domainId)}/webhooks`,
    params: { "page[size]": PAGE_SIZE },
  });
  if (response.status !== 200) throw failure(response.status);
  const hooks: TelnyxHook[] = [];
  for (const hook of list(field(response.data, "data"))) {
    const url = text(field(hook, "url"));
    if (!url) continue;
    hooks.push({
      id: text(field(hook, "id")) ?? "",
      url,
      events: list(field(hook, "events")).filter(
        (event): event is string => typeof event === "string",
      ),
    });
  }
  return hooks;
}

export const hasRequiredEvents = (events: readonly string[]) =>
  TELNYX_REQUIRED_EVENTS.every((event) => events.includes(event));

async function webhookState(
  apiKey: string,
  domainId: string,
  url: string,
): Promise<{
  state: TelnyxDomainReport["webhook"];
  legacyReceiver: boolean;
  perConnection: boolean;
}> {
  try {
    const hooks = await remoteWebhooks(apiKey, domainId);
    return {
      state: hooks.some(
        (hook) => hook.url === url && hasRequiredEvents(hook.events),
      )
        ? "ready"
        : "missing",
      legacyReceiver: hooks.some((hook) => isLegacyTelnyxReceiver(hook.url)),
      perConnection: hooks.some((hook) => hook.url === url),
    };
  } catch {
    return {
      state: "unverifiable",
      legacyReceiver: false,
      perConnection: false,
    };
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
  const warnings: string[] = [];
  if (apiKey && wanted.length) {
    const remote = await remoteDomains(apiKey);
    // shared domains lookup
    const unmatched = wanted.filter(
      (name) => !remote.some((item) => item.domain === name),
    );
    const shared = unmatched.length
      ? await remoteDomains(apiKey, "shared").catch(() => [])
      : [];
    for (const name of wanted) {
      const match = remote.find((item) => item.domain === name);
      const restricted = shared.some((item) => item.domain === name);
      const valid = match?.status === "verified" && match.usable;
      const report: TelnyxDomainReport = {
        domain: name,
        valid,
        status: match?.status ?? (restricted ? "shared" : "missing"),
        ...(restricted && !match ? { limit: "shared" as const } : {}),
        webhook: "not_checked",
        ...(match
          ? {
              dmarc: {
                policy: match.dmarc.policy,
                pct: match.dmarc.pct,
                status: match.dmarc.status,
              },
            }
          : {}),
      };
      domains.push(report);
      if (report.limit) findings.push("shared_domain_unsupported");
      if (!valid) findings.push("sender_identity_not_verified");
      if (match?.status === "degraded") findings.push("domain_degraded");
      if (match?.status === "suspended") findings.push("domain_suspended");
      if (valid && match && url) {
        // eslint-disable-next-line no-await-in-loop
        const state = await webhookState(apiKey, match.id, url);
        report.webhook = state.state;
        if (state.legacyReceiver) report.legacyReceiver = true;
        if (state.legacyReceiver && state.perConnection)
          warnings.push("duplicate_telnyx_receiver");
        if (report.webhook === "missing") findings.push("webhook_not_ready");
        if (report.webhook === "unverifiable")
          findings.push("webhook_unverifiable");
      }
    }
  }
  const unique = [...new Set(findings)];
  return {
    ready: unique.length === 0,
    findings: unique,
    warnings: [...new Set(warnings)],
    domains,
  };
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
