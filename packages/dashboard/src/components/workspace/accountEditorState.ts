import { list } from "./infrastructureShared";

export type AccountProvider = "SendGrid" | "Telnyx";

export const WEBHOOK_KEY_ERROR = "Enter a 44 character base64 key ending in =";

// webhook key
export function isWebhookPublicKey(input: string): boolean {
  return /^[A-Za-z0-9+/]{43}=$/.test(input);
}

export function webhookKeyError(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  return isWebhookPublicKey(trimmed) ? null : WEBHOOK_KEY_ERROR;
}

// form and body
export interface AccountForm {
  workspaceId: string;
  id?: string;
  provider: AccountProvider;
  name: string;
  region: string;
  username: string;
  callbackBaseUrl: string;
  managementKey: string;
  apiKey: string;
  webhookKey: string;
  sandboxMode: boolean;
  trialAccount: boolean;
  domains: string;
  emails: string;
}

export interface SendGridAccountBody {
  workspaceId: string;
  id?: string;
  name: string;
  provider: "SendGrid";
  region: string;
  username?: string;
  callbackBaseUrl?: string;
  managementApiKey?: string;
  apiKey?: string;
  senderEmails: string[];
}

export interface TelnyxAccountBody {
  workspaceId: string;
  id?: string;
  name: string;
  provider: "Telnyx";
  apiKey?: string;
  managementApiKey?: string;
  webhookPublicKey?: string;
  sandboxMode: boolean;
  trialAccount: boolean;
  callbackBaseUrl?: string;
  senderDomains: string[];
  senderEmails: string[];
}

export type AccountBody = SendGridAccountBody | TelnyxAccountBody;

export type AccountBodyResult =
  | { ok: true; body: AccountBody }
  | { ok: false; error: string };

export function buildAccountBody(form: AccountForm): AccountBodyResult {
  const name = form.name.trim();
  const username = form.username.trim();
  const callbackBaseUrl = form.callbackBaseUrl.trim();
  const managementKey = form.managementKey.trim();
  const apiKey = form.apiKey.trim();
  const webhookKey = form.webhookKey.trim();
  const base = {
    workspaceId: form.workspaceId,
    ...(form.id ? { id: form.id } : {}),
    name,
  };
  if (form.provider === "Telnyx") {
    const error = webhookKeyError(webhookKey);
    if (error) return { ok: false, error };
    return {
      ok: true,
      body: {
        ...base,
        provider: "Telnyx",
        ...(apiKey ? { apiKey } : {}),
        ...(managementKey ? { managementApiKey: managementKey } : {}),
        ...(webhookKey ? { webhookPublicKey: webhookKey } : {}),
        sandboxMode: form.sandboxMode,
        trialAccount: form.trialAccount,
        ...(callbackBaseUrl ? { callbackBaseUrl } : {}),
        senderDomains: list(form.domains),
        senderEmails: list(form.emails),
      },
    };
  }
  return {
    ok: true,
    body: {
      ...base,
      provider: "SendGrid",
      region: form.region,
      ...(username ? { username } : {}),
      ...(callbackBaseUrl ? { callbackBaseUrl } : {}),
      ...(managementKey ? { managementApiKey: managementKey } : {}),
      ...(apiKey ? { apiKey } : {}),
      senderEmails: list(form.emails),
    },
  };
}
