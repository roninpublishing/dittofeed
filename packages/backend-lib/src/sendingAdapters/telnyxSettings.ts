import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { requireProviderWrites } from "./settingsShared";
import { telnyxRequest } from "./telnyxClient";
import {
  credentialOf,
  hasRequiredEvents,
  isLegacyTelnyxReceiver,
  RemoteDomain,
  remoteDomains,
  remoteWebhooks,
  TELNYX_WEBHOOK_EVENTS,
  telnyxCallbackUrl,
  TelnyxHook,
} from "./telnyxInspect";
import { field, text } from "./telnyxJson";
import {
  SendingTruck,
  SettingsGroupView,
  SettingsMutation,
  WebhookAction,
  WebhookPlan,
} from "./types";

export const TELNYX_TRACKING_FIELDS = [
  "open_tracking",
  "click_tracking",
  "unsubscribe_tracking",
] as const;

function writeFailure(status: number): NewsletterInfrastructureError {
  if (status === 401 || status === 403)
    return new NewsletterInfrastructureError(
      502,
      "telnyx_credentials_rejected",
    );
  return new NewsletterInfrastructureError(
    502,
    status >= 500 ? "telnyx_unavailable" : "telnyx_rejected",
  );
}

function credential(truck: SendingTruck): string {
  const key = credentialOf(truck);
  if (!key)
    throw new NewsletterInfrastructureError(
      409,
      "provider_credentials_required",
    );
  return key;
}

// sender domains this account authorizes
function wantedDomains(truck: SendingTruck): string[] {
  const { connection } = truck;
  return [
    ...new Set([
      ...connection.senderDomains,
      ...connection.senderEmails.map((email) => email.split("@")[1] ?? ""),
    ]),
  ]
    .map((domain) => domain.toLowerCase())
    .filter(Boolean);
}

function groupError(error: unknown): string {
  return error instanceof NewsletterInfrastructureError
    ? error.code
    : "provider_settings_unavailable";
}

export async function readTelnyxSettings(
  truck: SendingTruck,
): Promise<SettingsGroupView[]> {
  const failed = (error: unknown): SettingsGroupView[] => [
    {
      key: "tracking",
      risk: "account_wide",
      items: [],
      warnings: [],
      error: groupError(error),
    },
    {
      key: "domains",
      risk: "domain_level",
      items: [],
      warnings: [],
      error: groupError(error),
    },
  ];
  let domains: RemoteDomain[];
  try {
    domains = (await remoteDomains(credential(truck))).sort((a, b) =>
      a.domain.localeCompare(b.domain),
    );
  } catch (error) {
    return failed(error);
  }
  const [first] = domains;
  return [
    {
      key: "tracking",
      risk: "account_wide",
      warnings: ["account_wide", "unsubscribe_tracking_not_per_send"],
      ...(first ? {} : { error: "no_domain" }),
      items: first
        ? [
            {
              key: "profile",
              label: "profile",
              readOnly: false,
              values: { ...first.tracking },
              writable: [...TELNYX_TRACKING_FIELDS],
            },
          ]
        : [],
    },
    {
      key: "domains",
      risk: "domain_level",
      warnings: [],
      items: domains.map((domain) => ({
        key: domain.id,
        label: domain.domain,
        readOnly: true,
        values: {
          status: domain.status,
          usable_for_sending: domain.usable,
          inbound_enabled: domain.inboundEnabled,
          dmarc_policy: domain.dmarc.policy,
          dmarc_pct: domain.dmarc.pct,
          dmarc_status: domain.dmarc.status,
        },
        writable: [],
      })),
    },
  ];
}

export async function writeTelnyxSetting(
  truck: SendingTruck,
  mutation: SettingsMutation,
): Promise<void> {
  requireProviderWrites(truck);
  if (mutation.group !== "tracking" || mutation.item !== "profile")
    throw new NewsletterInfrastructureError(400, "setting_not_writable");
  const apiKey = credential(truck);
  const [first] = (await remoteDomains(apiKey)).sort((a, b) =>
    a.domain.localeCompare(b.domain),
  );
  if (!first)
    throw new NewsletterInfrastructureError(404, "provider_resource_not_found");
  // tracking is the only field written; dmarc_policy is never sent
  const response = await telnyxRequest({
    apiKey,
    method: "PATCH",
    path: `/email_domains/${encodeURIComponent(first.id)}`,
    body: JSON.stringify({
      tracking: { ...first.tracking, ...mutation.changes },
    }),
  });
  if (response.status !== 200) throw writeFailure(response.status);
}

export async function planTelnyxWebhooks(
  truck: SendingTruck,
  registered: ReadonlySet<string>,
): Promise<WebhookPlan> {
  const { account, connection } = truck;
  const url = telnyxCallbackUrl(account.callbackBaseUrl, connection.id);
  const apiKey = credentialOf(truck);
  const plan: WebhookPlan = {
    scopes: [],
    actions: [],
    untouched: [],
    preconditions: [
      { code: "provider_credentials_required", ok: !!apiKey },
      { code: "webhook_key_required", ok: connection.webhookKeys.length > 0 },
      { code: "callback_origin_required", ok: !!url },
    ],
  };
  if (!apiKey || !url) return plan;
  const remote = await remoteDomains(apiKey);
  for (const name of wantedDomains(truck)) {
    const match = remote.find((item) => item.domain === name);
    if (!match) {
      plan.scopes.push({
        scope: name,
        state: "unverifiable",
        managed: false,
        legacyReceiver: false,
      });
      continue;
    }
    let hooks: TelnyxHook[];
    try {
      // eslint-disable-next-line no-await-in-loop
      hooks = await remoteWebhooks(apiKey, match.id);
    } catch {
      plan.scopes.push({
        scope: name,
        state: "unverifiable",
        managed: false,
        legacyReceiver: false,
      });
      continue;
    }
    const legacyReceiver = hooks.some((hook) =>
      isLegacyTelnyxReceiver(hook.url),
    );
    const ours = hooks.filter((hook) => hook.url === url);
    for (const hook of hooks)
      if (!registered.has(hook.id) || hook.url !== url)
        plan.untouched.push({ scope: name, reason: "foreign" });
    const managed = ours.find((hook) => registered.has(hook.id));
    if (managed) {
      const ready = hasRequiredEvents(managed.events);
      plan.scopes.push({
        scope: name,
        state: ready ? "ready" : "missing",
        managed: true,
        legacyReceiver,
      });
      if (!ready)
        plan.actions.push({
          kind: "update",
          scope: name,
          objectId: managed.id,
          events: [...TELNYX_WEBHOOK_EVENTS],
        });
    } else if (ours.length) {
      plan.scopes.push({
        scope: name,
        state: ours.some((hook) => hasRequiredEvents(hook.events))
          ? "ready"
          : "foreign_incomplete",
        managed: false,
        legacyReceiver,
      });
    } else {
      plan.scopes.push({
        scope: name,
        state: "missing",
        managed: false,
        legacyReceiver,
      });
      plan.actions.push({
        kind: "create",
        scope: name,
        events: [...TELNYX_WEBHOOK_EVENTS],
      });
    }
  }
  return plan;
}

export async function applyTelnyxWebhook(
  truck: SendingTruck,
  action: WebhookAction,
  onCreated: (objectId: string) => Promise<void>,
): Promise<{ objectId: string }> {
  requireProviderWrites(truck);
  const url = telnyxCallbackUrl(
    truck.account.callbackBaseUrl,
    truck.connection.id,
  );
  if (!url)
    throw new NewsletterInfrastructureError(409, "callback_origin_required");
  const apiKey = credential(truck);
  const domain = (await remoteDomains(apiKey)).find(
    (item) => item.domain === action.scope,
  );
  if (!domain)
    throw new NewsletterInfrastructureError(404, "provider_resource_not_found");
  if (action.kind === "update" && action.objectId) {
    const response = await telnyxRequest({
      apiKey,
      method: "PATCH",
      path: `/email_domains/${encodeURIComponent(domain.id)}/webhooks/${encodeURIComponent(action.objectId)}`,
      body: JSON.stringify({ events: action.events }),
    });
    if (response.status !== 200) throw writeFailure(response.status);
    return { objectId: action.objectId };
  }
  const response = await telnyxRequest({
    apiKey,
    method: "POST",
    path: `/email_domains/${encodeURIComponent(domain.id)}/webhooks`,
    body: JSON.stringify({ url, events: action.events }),
  });
  if (response.status !== 200 && response.status !== 201)
    throw writeFailure(response.status);
  const objectId = text(field(field(response.data, "data"), "id"));
  if (!objectId)
    throw new NewsletterInfrastructureError(502, "invalid_provider_response");
  await onCreated(objectId);
  return { objectId };
}
