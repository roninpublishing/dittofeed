import { MANUAL_SEGMENT_APPEND_HEADER } from "./constants/headers";
import type { AdminApiKeyScope } from "./types";

export type ApiOperationScope = AdminApiKeyScope;

export const API_OPERATION_SCOPES: readonly ApiOperationScope[] = [
  "read",
  "write",
  "destructive",
  "sensitive",
];

function normalizeApiPath(path: string): string {
  return (
    path.split("?")[0]
      ?.replace(/^\/api\/admin(?=\/|$)/, "/api")
      .replace(/\/+$/, "") || "/"
  );
}

/** Credential administration can issue credentials or change authorization. */
export function isApiCredentialAdministration(path: string): boolean {
  const normalized = normalizeApiPath(path);
  return /^\/api\/(account|admin-keys|secrets|settings|integrations|permissions|oauth)(?:\/|$)/.test(normalized) ||
    normalized === "/api/broadcasts/gmail-authorization" ||
    /^\/api\/publications\/(?:publisher|adopt)$/.test(normalized) ||
    /^\/api\/publications\/infrastructure\/(?:accounts|domains|senders|webhooks|pool-bindings\/reconcile|ip-reassignment)$/.test(normalized);
}

function isTrackingDomainAdministration(method: string, path: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) &&
    /^\/api\/publications\/tracking-domains(?:\/(?:provision|verify))?$/.test(normalizeApiPath(path));
}

function isProviderChangeAdministration(method: string, path: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) &&
    /^\/api\/publications\/infrastructure\/(?:accounts\/(?:settings|provider-writes|webhook-mode)|publisher-settings|dns(?:\/connections(?:\/disconnect)?|\/oauth\/start)?)$/.test(normalizeApiPath(path));
}

function isHeldMailboxMutation(method: string, path: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) &&
    /^\/api\/publications\/held-mailboxes(?:\/(?:release|suppress|settings))?$/.test(normalizeApiPath(path));
}

function isClickTrackingMutation(method: string, path: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) &&
    normalizeApiPath(path) === "/api/publications/click-tracking/settings";
}

const readPostPaths: Record<string, true | undefined> = {
  "/api/users": true,
  "/api/users/count": true,
  "/api/deliveries": true,
  "/api/deliveries/clicks": true,
  "/api/deliveries/opens": true,
  "/api/content/templates/render": true,
  "/api/publications/contacts/search": true,
  "/api/publications/suppressions/search": true,
  "/api/publications/infrastructure/routing/preview": true,
  "/api/publications/infrastructure/accounts/settings/plan": true,
  "/api/publications/infrastructure/accounts/webhook-mode/plan": true,
  "/api/publications/infrastructure/dns/plan": true,
  "/api/publications/infrastructure/dns/connections/test": true,
};

// request-derived scope inputs
export interface ApiOperationRequest {
  body?: unknown;
  headers?: Record<string, unknown>;
}

export function isManualSegmentAppendHeader(value: unknown): boolean {
  return typeof value === "string"
    ? ["1", "true", "yes", "append"].includes(value.toLowerCase())
    : value === true;
}

function isManualSegmentReplacement(
  method: string,
  path: string,
  request: ApiOperationRequest | undefined,
): boolean {
  if (!request || method !== "POST") return false;
  if (path === "/api/segments/manual-segment/update") {
    const { body } = request;
    const append =
      body !== null && typeof body === "object" && "append" in body
        ? body.append
        : undefined;
    return append !== true;
  }
  if (path === "/api/segments/upload-csv") {
    return !isManualSegmentAppendHeader(
      request.headers?.[MANUAL_SEGMENT_APPEND_HEADER],
    );
  }
  return false;
}

/**
 * Classify authenticated application operations, not HTTP methods alone.
 * Grants are independent: write does not imply read, destructive, or sensitive.
 * Unknown mutations require write; credential administration is always sensitive.
 */
export function classifyApiOperation(
  method: string,
  path: string,
  request?: ApiOperationRequest,
): ApiOperationScope {
  const normalizedPath = normalizeApiPath(path);
  const normalizedMethod = method.toUpperCase();
  if (
    isApiCredentialAdministration(normalizedPath) ||
    isTrackingDomainAdministration(normalizedMethod, normalizedPath) ||
    isProviderChangeAdministration(normalizedMethod, normalizedPath) ||
    normalizedPath === "/api/deliveries/opens/evidence" ||
    normalizedPath === "/api/deliveries/development-opens"
  ) {
    return "sensitive";
  }
  if (
    normalizedMethod === "DELETE" ||
    normalizedPath === "/api/segments/manual-segment/clear" ||
    isManualSegmentReplacement(normalizedMethod, normalizedPath, request) ||
    normalizedPath === "/api/content/templates/reset" ||
    normalizedPath === "/api/broadcasts/archive" ||
    normalizedPath === "/api/broadcasts/cancel" ||
    normalizedPath === "/api/publications/suppressions/deactivate" ||
    isHeldMailboxMutation(normalizedMethod, normalizedPath) ||
    isClickTrackingMutation(normalizedMethod, normalizedPath)
  ) {
    return "destructive";
  }
  if (
    normalizedMethod === "GET" ||
    normalizedMethod === "HEAD" ||
    normalizedMethod === "OPTIONS" ||
    (normalizedMethod === "POST" && readPostPaths[normalizedPath] === true)
  ) {
    return "read";
  }
  return "write";
}

/**
 * Return every independent grant required by the server and machine clients.
 * Administrating credentials requires full authority: a partial grant must not
 * be exchanged for a new key, write key, or altered permissions.
 */
export function requiredApiScopes(
  method: string,
  path: string,
  request?: ApiOperationRequest,
): readonly ApiOperationScope[] {
  return isApiCredentialAdministration(path) || isTrackingDomainAdministration(method, path) || isProviderChangeAdministration(method, path)
    ? API_OPERATION_SCOPES
    : [classifyApiOperation(method, path, request)];
}
