import {
  buildEligibilityView,
  laneLabel,
  parseEligibility,
} from "./routingEligibilityState";

const route = (
  accountId: string,
  eligible: boolean,
  extra: Record<string, unknown> = {},
) => ({
  accountId,
  accountName: `Name ${accountId}`,
  provider: "SendGrid",
  laneKey: "automatic",
  tier: 0,
  weight: 1,
  eligible,
  reason: null,
  until: null,
  ...extra,
});

const raw = {
  newsletterId: "n1",
  generatedAt: "2026-01-01T00:00:00.000Z",
  routed: 3,
  domains: [
    {
      domain: "a.example",
      source: "sends",
      sends: 10,
      lastSendAt: "2026-01-01T00:00:00.000Z",
      eligibleCount: 1,
      routes: [
        route("a", true),
        route("b", false, { reason: "sandbox" }),
        route("c", false, { reason: "domain_restricted", laneKey: "pool:p" }),
        { accountName: "no id" },
      ],
    },
    {
      domain: "b.example",
      source: "requested",
      sends: null,
      lastSendAt: null,
      eligibleCount: 0,
      routes: [route("a", false, { reason: "circuit_open" })],
    },
    { domain: "" },
  ],
};

describe("parseEligibility", () => {
  it("parses domains and routes defensively", () => {
    const parsed = parseEligibility(raw);
    expect(parsed.routed).toBe(3);
    expect(parsed.domains.map((item) => item.domain)).toEqual([
      "a.example",
      "b.example",
    ]);
    expect(parsed.domains[0]?.routes).toHaveLength(3);
    expect(parsed.domains[1]).toMatchObject({
      source: "requested",
      sends: null,
    });
  });

  it("keeps unknown routed distinct from zero and derives missing counts", () => {
    const parsed = parseEligibility({
      domains: [{ domain: "x", routes: [route("a", true), route("b", false)] }],
    });
    expect(parsed.routed).toBeNull();
    expect(parsed.domains[0]?.eligibleCount).toBe(1);
    expect(parseEligibility(null)).toEqual({
      newsletterId: "",
      generatedAt: null,
      routed: null,
      domains: [],
    });
  });
});

describe("buildEligibilityView", () => {
  it("splits eligible and blocked routes with short labels", () => {
    const view = buildEligibilityView(parseEligibility(raw));
    const first = view.domains[0];
    expect(first?.eligible.map((item) => item.accountId)).toEqual(["a"]);
    expect(first?.blocked.map((item) => item.label)).toEqual([
      "Sandbox",
      "Shared domain",
    ]);
    expect(first?.warning).toBe(false);
    expect(view.noRoutes).toBe(false);
    expect(view.noSends).toBe(false);
  });

  it("warns on a domain with no eligible account", () => {
    const view = buildEligibilityView(parseEligibility(raw));
    expect(view.domains[1]?.warning).toBe(true);
    expect(view.domains[1]?.blocked[0]?.label).toBe("Circuit open");
  });

  it("warns once when no routes exist", () => {
    const view = buildEligibilityView(parseEligibility({ ...raw, routed: 0 }));
    expect(view.noRoutes).toBe(true);
    expect(view.domains.every((item) => !item.warning)).toBe(true);
  });

  it("shows no-sends only when no domain is listed", () => {
    const view = buildEligibilityView(
      parseEligibility({ newsletterId: "n", routed: 2, domains: [] }),
    );
    expect(view).toEqual({ noRoutes: false, noSends: true, domains: [] });
  });

  it("does not warn when routed is unknown and a route is eligible", () => {
    const view = buildEligibilityView(
      parseEligibility({ domains: raw.domains.slice(0, 1) }),
    );
    expect(view.noRoutes).toBe(false);
    expect(view.domains[0]?.warning).toBe(false);
  });
});

describe("laneLabel", () => {
  it("names lane kinds", () => {
    expect(laneLabel("automatic")).toBe("Automatic");
    expect(laneLabel("pool:1")).toBe("Pool");
    expect(laneLabel("ip:1")).toBe("Dedicated IP");
    expect(laneLabel("other")).toBe("other");
  });
});
