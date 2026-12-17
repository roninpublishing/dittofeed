import { createHash, randomBytes } from "crypto";

import config from "../config";
import { field, text } from "../sendingAdapters/telnyxJson";
import { cloudflareTokenRequest } from "./cloudflareHttp";

export const OAUTH_CALLBACK_PATH = "/api/public/dns/cloudflare/oauth/callback";
const DEFAULT_AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
const DEFAULT_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const DEFAULT_SCOPES =
  "account-settings.read zone.read dns.read dns.write offline_access";

export interface CloudflareOauthSettings {
  clientId: string;
  clientSecret?: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  redirectUri: string;
}

function httpsUrl(value: string, key: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${key} must be an https URL.`);
  }
  if (parsed.protocol !== "https:")
    throw new Error(`${key} must be an https URL.`);
  return parsed.toString();
}

// blank values
function configured(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === "" ? undefined : trimmed;
}

// OAuth client
export function cloudflareOauthSettings(): CloudflareOauthSettings | null {
  const settings = config();
  const clientId = configured(settings.cloudflareOauthClientId);
  if (!clientId) return null;
  return {
    clientId,
    clientSecret: configured(settings.cloudflareOauthClientSecret),
    authorizeUrl: httpsUrl(
      configured(settings.cloudflareOauthAuthorizeUrl) ?? DEFAULT_AUTHORIZE_URL,
      "CLOUDFLARE_OAUTH_AUTHORIZE_URL",
    ),
    tokenUrl: httpsUrl(
      configured(settings.cloudflareOauthTokenUrl) ?? DEFAULT_TOKEN_URL,
      "CLOUDFLARE_OAUTH_TOKEN_URL",
    ),
    scopes: (configured(settings.cloudflareOauthScopes) ?? DEFAULT_SCOPES)
      .split(/\s+/)
      .filter(Boolean),
    redirectUri: `${new URL(settings.dashboardUrl).origin}${OAUTH_CALLBACK_PATH}`,
  };
}

export const cloudflareOauthAvailable = () =>
  cloudflareOauthSettings() !== null;

export const DNS_OAUTH_BIND_COOKIE = "df_dns_oauth";

// secure cookie
export function dnsOauthCookie() {
  return {
    path: OAUTH_CALLBACK_PATH,
    httpOnly: true,
    sameSite: "lax" as const,
    secure: new URL(config().dashboardUrl).protocol === "https:",
    maxAge: 600,
  };
}

export function newOauthSecrets() {
  const verifier = randomBytes(48).toString("base64url");
  return {
    state: randomBytes(32).toString("base64url"),
    bind: randomBytes(32).toString("base64url"),
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

export const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function cloudflareAuthorizeUrl(
  settings: CloudflareOauthSettings,
  state: string,
  challenge: string,
): string {
  const url = new URL(settings.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", settings.clientId);
  url.searchParams.set("redirect_uri", settings.redirectUri);
  url.searchParams.set("scope", settings.scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export type TokenOutcome =
  | {
      state: "ok";
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
    }
  | { state: "rejected" }
  | { state: "unavailable" }
  | { state: "unconfigured" };

function tokenOutcome(response: {
  status: number;
  data: unknown;
}): TokenOutcome {
  if (
    response.status === 0 ||
    response.status === 429 ||
    response.status >= 500
  )
    return { state: "unavailable" };
  const accessToken = text(field(response.data, "access_token"));
  if (response.status !== 200 || !accessToken) return { state: "rejected" };
  const refreshToken = text(field(response.data, "refresh_token"));
  const expiresIn = field(response.data, "expires_in");
  return {
    state: "ok",
    accessToken,
    refreshToken: refreshToken ?? null,
    expiresAt:
      typeof expiresIn === "number" && Number.isFinite(expiresIn)
        ? new Date(Date.now() + expiresIn * 1000)
        : null,
  };
}

function baseForm(settings: CloudflareOauthSettings): Record<string, string> {
  return {
    client_id: settings.clientId,
    ...(settings.clientSecret ? { client_secret: settings.clientSecret } : {}),
  };
}

export async function exchangeCloudflareCode(
  code: string,
  verifier: string,
): Promise<TokenOutcome> {
  const settings = cloudflareOauthSettings();
  if (!settings) return { state: "unconfigured" };
  return tokenOutcome(
    await cloudflareTokenRequest({
      url: settings.tokenUrl,
      form: {
        ...baseForm(settings),
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: settings.redirectUri,
      },
    }),
  );
}

export async function refreshCloudflareToken(
  refreshToken: string,
): Promise<TokenOutcome> {
  const settings = cloudflareOauthSettings();
  if (!settings) return { state: "unconfigured" };
  return tokenOutcome(
    await cloudflareTokenRequest({
      url: settings.tokenUrl,
      form: {
        ...baseForm(settings),
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      },
    }),
  );
}
