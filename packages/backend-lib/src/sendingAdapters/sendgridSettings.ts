import { decryptNewsletterSecret } from "../newsletterSecrets";
import {
  NEWSLETTER_WEBHOOK_EVENTS,
  NewsletterInfrastructureError,
  NewsletterSendgridClient,
  sendgridCallbackUrl,
  SendgridWebhook,
  webhookIsReady,
} from "../newsletterSendgrid";
import {
  booleanOf,
  redactedUrl,
  requireProviderWrites,
} from "./settingsShared";
import {
  SendingTruck,
  SettingScalar,
  SettingsGroupView,
  SettingsItemView,
  SettingsMutation,
  WebhookAction,
  WebhookPlan,
} from "./types";

export const SENDGRID_TRACKING_ITEMS = [
  "open",
  "click",
  "subscription",
  "google_analytics",
] as const;

function clientOf({ account }: SendingTruck) {
  if (!account.encryptedManagementKey)
    throw new NewsletterInfrastructureError(
      409,
      "management_credentials_required",
    );
  return new NewsletterSendgridClient({
    apiKey: decryptNewsletterSecret(account.encryptedManagementKey),
    region: account.region,
    allowProviderWrites: account.allowProviderWrites,
    allowIpReassignment: false,
  });
}

function usernameOf({ connection }: SendingTruck): string | undefined {
  return connection.username || undefined;
}

function groupError(error: unknown): string {
  return error instanceof NewsletterInfrastructureError
    ? error.code
    : "provider_settings_unavailable";
}

async function listWebhooks(truck: SendingTruck): Promise<SendgridWebhook[]> {
  const result = await clientOf(truck).request<{
    webhooks: SendgridWebhook[];
  }>("GET", "/user/webhooks/event/settings/all", undefined, usernameOf(truck));
  if (!Array.isArray(result.webhooks))
    throw new NewsletterInfrastructureError(502, "invalid_provider_response");
  return result.webhooks;
}

async function readTracking(truck: SendingTruck): Promise<SettingsGroupView> {
  const client = clientOf(truck);
  const username = usernameOf(truck);
  const items: SettingsItemView[] = await Promise.all(
    SENDGRID_TRACKING_ITEMS.map(async (name) => {
      const body = await client.request<Record<string, unknown>>(
        "GET",
        `/tracking_settings/${name}`,
        undefined,
        username,
      );
      const values: Record<string, SettingScalar> = {
        enabled: booleanOf(body.enabled),
      };
      if (name === "click") values.enable_text = booleanOf(body.enable_text);
      return {
        key: name,
        label: name,
        readOnly: false,
        values,
        writable: ["enabled"],
      };
    }),
  );
  return {
    key: "tracking",
    risk: "account_wide",
    items,
    warnings: ["per_send_tracking_wins"],
  };
}

async function readEventWebhooks(
  truck: SendingTruck,
): Promise<SettingsGroupView> {
  const url = sendgridCallbackUrl(
    truck.account.callbackBaseUrl,
    truck.connection.id,
  );
  const hooks = await listWebhooks(truck);
  const items = hooks.map((hook): SettingsItemView => {
    const values: Record<string, SettingScalar> = {
      enabled: hook.enabled,
      url: redactedUrl(hook.url),
      signed: typeof hook.public_key === "string" && hook.public_key.length > 0,
    };
    for (const event of NEWSLETTER_WEBHOOK_EVENTS)
      values[event] = booleanOf(hook[event]);
    return {
      key: hook.id,
      label: redactedUrl(hook.url) ?? hook.id,
      readOnly: false,
      values,
      writable: ["enabled", ...NEWSLETTER_WEBHOOK_EVENTS],
      managed: !!url && hook.url === url,
    };
  });
  return { key: "event_webhook", risk: "delivery", items, warnings: [] };
}

export async function readSendgridSettings(
  truck: SendingTruck,
): Promise<SettingsGroupView[]> {
  const readers: [
    string,
    SettingsGroupView["risk"],
    () => Promise<SettingsGroupView>,
  ][] = [
    ["tracking", "account_wide", () => readTracking(truck)],
    ["event_webhook", "delivery", () => readEventWebhooks(truck)],
  ];
  return Promise.all(
    readers.map(async ([key, risk, read]) => {
      try {
        return await read();
      } catch (error) {
        return { key, risk, items: [], warnings: [], error: groupError(error) };
      }
    }),
  );
}

export async function writeSendgridSetting(
  truck: SendingTruck,
  mutation: SettingsMutation,
): Promise<void> {
  requireProviderWrites(truck);
  const client = clientOf(truck);
  const username = usernameOf(truck);
  if (mutation.group === "tracking") {
    await client.request(
      "PATCH",
      `/tracking_settings/${mutation.item}`,
      { enabled: mutation.changes.enabled },
      username,
    );
    return;
  }
  const current = (await listWebhooks(truck)).find(
    (hook) => hook.id === mutation.item,
  );
  if (!current)
    throw new NewsletterInfrastructureError(404, "provider_resource_not_found");
  // the provider requires the url and resets nothing it is given
  await client.request(
    "PATCH",
    `/user/webhooks/event/settings/${encodeURIComponent(current.id)}`,
    {
      url: current.url,
      enabled: current.enabled,
      ...Object.fromEntries(
        NEWSLETTER_WEBHOOK_EVENTS.map((event) => [
          event,
          current[event] === true,
        ]),
      ),
      ...mutation.changes,
    },
    username,
  );
}

export async function planSendgridWebhooks(
  truck: SendingTruck,
  registered: ReadonlySet<string>,
): Promise<WebhookPlan> {
  const url = sendgridCallbackUrl(
    truck.account.callbackBaseUrl,
    truck.connection.id,
  );
  const preconditions = [
    {
      code: "management_credentials_required",
      ok: !!truck.account.encryptedManagementKey,
    },
    { code: "callback_origin_required", ok: !!url },
  ];
  const plan: WebhookPlan = {
    scopes: [],
    actions: [],
    untouched: [],
    preconditions,
  };
  if (!url || !truck.account.encryptedManagementKey) return plan;
  const hooks = await listWebhooks(truck);
  const ours = hooks.filter((hook) => hook.url === url);
  // everything this system did not create stays untouched
  plan.untouched.push(
    ...hooks
      .filter((row) => !(row.url === url && registered.has(row.id)))
      .map(() => ({ scope: "", reason: "foreign" as const })),
  );
  const managed = ours.find((hook) => registered.has(hook.id));
  if (managed) {
    const ready = webhookIsReady(managed, url);
    plan.scopes.push({
      scope: "",
      state: ready ? "ready" : "missing",
      managed: true,
      legacyReceiver: false,
    });
    if (!ready)
      plan.actions.push({
        kind: "update",
        scope: "",
        objectId: managed.id,
        events: [...NEWSLETTER_WEBHOOK_EVENTS],
      });
    return plan;
  }
  const foreign = ours.find((hook) => webhookIsReady(hook, url));
  if (foreign || ours.length) {
    plan.scopes.push({
      scope: "",
      state: foreign ? "ready" : "foreign_incomplete",
      managed: false,
      legacyReceiver: false,
    });
    return plan;
  }
  plan.scopes.push({
    scope: "",
    state: "missing",
    managed: false,
    legacyReceiver: false,
  });
  plan.actions.push({
    kind: "create",
    scope: "",
    events: [...NEWSLETTER_WEBHOOK_EVENTS],
  });
  return plan;
}

export async function applySendgridWebhook(
  truck: SendingTruck,
  action: WebhookAction,
  onCreated: (objectId: string) => Promise<void>,
): Promise<{ objectId: string }> {
  requireProviderWrites(truck);
  const url = sendgridCallbackUrl(
    truck.account.callbackBaseUrl,
    truck.connection.id,
  );
  if (!url)
    throw new NewsletterInfrastructureError(409, "callback_origin_required");
  const client = clientOf(truck);
  const username = usernameOf(truck);
  const body = {
    enabled: true,
    url,
    friendly_name: `ronin-${truck.connection.id}`,
    ...Object.fromEntries(
      NEWSLETTER_WEBHOOK_EVENTS.map((event) => [event, true]),
    ),
  };
  let hook: SendgridWebhook | undefined;
  if (action.kind === "create") {
    // signed before enabled
    hook = await client.request<SendgridWebhook>(
      "POST",
      "/user/webhooks/event/settings",
      { ...body, enabled: false },
      username,
    );
    await onCreated(hook.id);
  } else {
    hook = (await listWebhooks(truck)).find(
      (row) => row.id === action.objectId,
    );
    if (!hook)
      throw new NewsletterInfrastructureError(
        404,
        "provider_resource_not_found",
      );
  }
  if (!hook.public_key)
    await client.request(
      "PATCH",
      `/user/webhooks/event/settings/signed/${encodeURIComponent(hook.id)}`,
      { enabled: true },
      username,
    );
  await client.request(
    "PATCH",
    `/user/webhooks/event/settings/${encodeURIComponent(hook.id)}`,
    body,
    username,
  );
  return { objectId: hook.id };
}
