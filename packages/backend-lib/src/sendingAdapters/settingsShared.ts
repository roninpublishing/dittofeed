import { NewsletterInfrastructureError } from "../newsletterSendgrid";
import { SendingTruck } from "./types";

// origin and path only, never a query or credentials
export function redactedUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

// provider write gate on the account row
export function requireProviderWrites({ account }: SendingTruck): void {
  if (!account.allowProviderWrites)
    throw new NewsletterInfrastructureError(409, "provider_writes_disabled");
}

export function booleanOf(value: unknown): boolean {
  return value === true;
}
