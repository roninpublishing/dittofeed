import { record, rows } from "../publications/settingsShared";
import { skipReasonLabel } from "./domainMatrixState";

// types
export interface EligibilityRoute {
  accountId: string;
  accountName: string;
  provider: string;
  laneKey: string;
  tier: number | null;
  weight: number | null;
  eligible: boolean;
  reason: string | null;
  until: string | null;
}

export interface EligibilityDomain {
  domain: string;
  source: "sends" | "requested";
  sends: number | null;
  lastSendAt: string | null;
  eligibleCount: number;
  routes: EligibilityRoute[];
}

export interface RoutingEligibility {
  newsletterId: string;
  generatedAt: string | null;
  routed: number | null;
  domains: EligibilityDomain[];
}

export interface EligibilityDomainView {
  domain: string;
  source: "sends" | "requested";
  sends: number | null;
  eligible: EligibilityRoute[];
  blocked: (EligibilityRoute & { label: string })[];
  warning: boolean;
}

export interface EligibilityView {
  noRoutes: boolean;
  noSends: boolean;
  domains: EligibilityDomainView[];
}

export const NO_ELIGIBLE_LABEL = "No eligible ESP account";
export const NO_SENDS_LABEL = "No sends yet";

// parse
function str(input: unknown): string | null {
  return typeof input === "string" && input !== "" ? input : null;
}

function num(input: unknown): number | null {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function parseRoute(input: Record<string, unknown>): EligibilityRoute | null {
  const accountId = str(input.accountId);
  if (accountId === null) return null;
  return {
    accountId,
    accountName: str(input.accountName) ?? accountId,
    provider: str(input.provider) ?? "",
    laneKey: str(input.laneKey) ?? "automatic",
    tier: num(input.tier),
    weight: num(input.weight),
    eligible: input.eligible === true,
    reason: str(input.reason),
    until: str(input.until),
  };
}

export function parseEligibility(input: unknown): RoutingEligibility {
  const value = record(input);
  return {
    newsletterId: str(value.newsletterId) ?? "",
    generatedAt: str(value.generatedAt),
    routed: num(value.routed),
    domains: rows(value.domains).flatMap((item) => {
      const domain = str(item.domain);
      if (domain === null) return [];
      const routes = rows(item.routes).flatMap((route) => {
        const parsed = parseRoute(route);
        return parsed ? [parsed] : [];
      });
      return [
        {
          domain,
          source: item.source === "requested" ? "requested" : "sends",
          sends: num(item.sends),
          lastSendAt: str(item.lastSendAt),
          eligibleCount:
            num(item.eligibleCount) ??
            routes.filter((route) => route.eligible).length,
          routes,
        },
      ];
    }),
  };
}

// labels
export function laneLabel(laneKey: string): string {
  if (laneKey === "automatic") return "Automatic";
  if (laneKey.startsWith("pool:")) return "Pool";
  if (laneKey.startsWith("ip:")) return "Dedicated IP";
  return laneKey;
}

// view
export function buildEligibilityView(
  eligibility: RoutingEligibility,
): EligibilityView {
  const noRoutes = eligibility.routed === 0;
  return {
    noRoutes,
    noSends: eligibility.domains.length === 0,
    domains: eligibility.domains.map((item) => ({
      domain: item.domain,
      source: item.source,
      sends: item.sends,
      eligible: item.routes.filter((route) => route.eligible),
      blocked: item.routes
        .filter((route) => !route.eligible)
        .map((route) => ({
          ...route,
          label: route.reason ? skipReasonLabel(route.reason) : "Ineligible",
        })),
      warning: !noRoutes && item.eligibleCount === 0,
    })),
  };
}
