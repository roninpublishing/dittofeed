import {
  containsAccountControlCharacters,
  googleAuthSensitiveUrl,
} from "isomorphic-lib/src/accounts";
import { RoleEnum } from "isomorphic-lib/src/types";

import {
  requiredGoogleApiRole,
  requiredGoogleDashboardRole,
  requireGoogleOrigin,
} from "./accountAuthorization";
import config, { DEFAULT_BACKEND_CONFIG } from "./config";
import { googleSessionPluginOptions } from "./googleSessions";

describe("Google browser authorization boundaries", () => {
  it.each([
    "/api/publications/tracking-domains",
    "/api/publications/tracking-domains/provision",
    "/api/publications/tracking-domains/verify",
  ])(
    "restricts hostname configuration and activation to managers: %s",
    (path) => {
      expect(requiredGoogleApiRole("PUT", path)).toBe(
        RoleEnum.WorkspaceManager,
      );
      expect(requiredGoogleApiRole("POST", path)).toBe(
        RoleEnum.WorkspaceManager,
      );
      expect(requiredGoogleApiRole("GET", path)).toBe(RoleEnum.Viewer);
    },
  );
  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "rejects missing or foreign Origin on %s",
    (method) => {
      expect(() => requireGoogleOrigin(undefined, method)).toThrow("forbidden");
      expect(() =>
        requireGoogleOrigin("https://untrusted.example", method),
      ).toThrow("forbidden");
      requireGoogleOrigin(new URL(config().dashboardUrl).origin, method);
    },
  );

  it("permits normal read navigation but rejects explicitly foreign read origins", () => {
    requireGoogleOrigin(undefined, "GET");
    expect(() =>
      requireGoogleOrigin("https://untrusted.example", "GET"),
    ).toThrow("forbidden");
  });

  it.each(["GET", "POST", "DELETE"])(
    "keeps credentials and integration operations privileged for %s",
    (method) => {
      expect(
        requiredGoogleApiRole(method, "/api/admin-keys?workspaceId=x"),
      ).toBe(RoleEnum.Admin);
      expect(
        requiredGoogleApiRole(method, "/api/settings/email-providers"),
      ).toBe(RoleEnum.WorkspaceManager);
      expect(
        requiredGoogleApiRole(method, "/api/settings/default-sender"),
      ).toBe(RoleEnum.WorkspaceManager);
      expect(requiredGoogleApiRole(method, "/api/secrets/")).toBe(
        RoleEnum.WorkspaceManager,
      );
      expect(
        requiredGoogleApiRole(method, "/dashboard/api/oauth/set-csrf-cookie"),
      ).toBe(RoleEnum.WorkspaceManager);
      expect(
        requiredGoogleApiRole(method, "/api/deliveries/opens/evidence"),
      ).toBe(RoleEnum.WorkspaceManager);
      expect(
        requiredGoogleApiRole(method, "/api/deliveries/development-opens"),
      ).toBe(RoleEnum.WorkspaceManager);
    },
  );

  it("requires a workspace manager to change a newsletter default sender", () => {
    expect(
      requiredGoogleApiRole(
        "PUT",
        "/api/publications/infrastructure/default-sender",
      ),
    ).toBe(RoleEnum.WorkspaceManager);
  });

  it("allows read-only POST searches without granting draft mutations", () => {
    expect(requiredGoogleApiRole("POST", "/api/users?workspaceId=x")).toBe(
      RoleEnum.Viewer,
    );
    expect(requiredGoogleApiRole("POST", "/api/deliveries/opens")).toBe(
      RoleEnum.Viewer,
    );
    expect(requiredGoogleApiRole("POST", "/api/content/templates")).toBe(
      RoleEnum.Author,
    );
    expect(requiredGoogleApiRole("POST", "/api/content/templates/render")).toBe(
      RoleEnum.Author,
    );
    expect(requiredGoogleApiRole("PUT", "/api/journeys")).toBe(RoleEnum.Author);
  });

  it("blocks Viewers from SSR editor loaders while keeping browsing and profiles available", () => {
    expect(
      requiredGoogleDashboardRole("/dashboard/templates/email/create"),
    ).toBe(RoleEnum.Author);
    expect(
      requiredGoogleDashboardRole("/dashboard/journeys/example?edit=true"),
    ).toBe(RoleEnum.Author);
    expect(requiredGoogleDashboardRole("/dashboard/settings/access")).toBe(
      RoleEnum.WorkspaceManager,
    );
    expect(requiredGoogleDashboardRole("/dashboard/oauth/callback")).toBe(
      RoleEnum.WorkspaceManager,
    );
    expect(requiredGoogleDashboardRole("/dashboard/home")).toBe(
      RoleEnum.Viewer,
    );
    expect(requiredGoogleDashboardRole("/dashboard/account")).toBe(
      RoleEnum.Viewer,
    );
    expect(requiredGoogleDashboardRole("/dashboard/users/contact-id")).toBe(
      RoleEnum.Viewer,
    );
  });

  it.each([
    "/dashboard/workspace",
    "/workspace/subscribers",
    "/dashboard/workspace/settings",
    "/dashboard/workspace/newsletters",
    "/dashboard/workspace/esp-accounts",
    "/dashboard/workspace/domains",
    "/dashboard/workspace/domains/domain-id",
    "/dashboard/workspace/automations",
    "/dashboard/workspace/tracking",
    "/dashboard/workspace/esp-accounts/account-id",
    "/dashboard/workspace/ips/ip-id",
    "/dashboard/workspace/ip-pools/pool-id",
    "/dashboard/workspace/reports",
  ])("allows Viewers to browse the workspace dashboard: %s", (path) => {
    expect(requiredGoogleDashboardRole(path)).toBe(RoleEnum.Viewer);
  });

  it.each([
    "/api/publications/infrastructure/accounts/inspect",
    "/api/publications/infrastructure/connections/inspect",
  ])("requires a manager for persisting inspection %s", (path) => {
    expect(requiredGoogleApiRole("POST", path)).toBe(RoleEnum.WorkspaceManager);
  });

  it("keeps account mutations privileged", () => {
    expect(
      requiredGoogleApiRole("PUT", "/api/publications/infrastructure/accounts"),
    ).toBe(RoleEnum.WorkspaceManager);
    expect(
      requiredGoogleApiRole("PUT", "/api/publications/infrastructure/routing"),
    ).toBe(RoleEnum.WorkspaceManager);
    expect(
      requiredGoogleApiRole(
        "PUT",
        "/api/publications/infrastructure/routing/fairness",
      ),
    ).toBe(RoleEnum.WorkspaceManager);
    expect(
      requiredGoogleApiRole("GET", "/api/publications/infrastructure/routing"),
    ).toBe(RoleEnum.Viewer);
    expect(
      requiredGoogleApiRole(
        "POST",
        "/api/publications/infrastructure/routing/preview",
      ),
    ).toBe(RoleEnum.Viewer);
    for (const path of [
      "/api/publications/infrastructure/accounts/state",
      "/api/publications/infrastructure/fleet/state",
    ])
      expect(requiredGoogleApiRole("PUT", path)).toBe(
        RoleEnum.WorkspaceManager,
      );
    expect(
      requiredGoogleApiRole("GET", "/api/publications/infrastructure/fleet"),
    ).toBe(RoleEnum.Viewer);
    for (const path of [
      "/api/publications/infrastructure/domains/matrix",
      "/api/publications/infrastructure/routing/eligibility",
    ])
      expect(requiredGoogleApiRole("GET", path)).toBe(RoleEnum.Viewer);
    expect(
      requiredGoogleApiRole(
        "PUT",
        "/api/publications/infrastructure/capacity/scopes",
      ),
    ).toBe(RoleEnum.WorkspaceManager);
    expect(
      requiredGoogleApiRole(
        "GET",
        "/api/publications/infrastructure/capacity/scopes",
      ),
    ).toBe(RoleEnum.Viewer);
    for (const [method, path] of [
      ["PUT", "/api/publications/infrastructure/accounts/settings"],
      ["PUT", "/api/publications/infrastructure/accounts/provider-writes"],
      ["PUT", "/api/publications/infrastructure/accounts/webhook-mode"],
      ["POST", "/api/publications/infrastructure/accounts/settings/plan"],
      ["POST", "/api/publications/infrastructure/accounts/webhook-mode/plan"],
      ["POST", "/api/publications/infrastructure/dns/connections"],
      ["PUT", "/api/publications/infrastructure/dns/connections"],
      ["POST", "/api/publications/infrastructure/dns/connections/test"],
      ["POST", "/api/publications/infrastructure/dns/connections/disconnect"],
      ["POST", "/api/publications/infrastructure/dns/oauth/start"],
      ["POST", "/api/publications/infrastructure/dns/plan"],
      ["PUT", "/api/publications/infrastructure/dns"],
      ["DELETE", "/api/publications/infrastructure/capacity/scopes"],
    ] as const)
      expect(requiredGoogleApiRole(method, path)).toBe(
        RoleEnum.WorkspaceManager,
      );
    // the manager permission is an Admin action
    expect(
      requiredGoogleApiRole(
        "PUT",
        "/api/publications/infrastructure/publisher-settings",
      ),
    ).toBe(RoleEnum.Admin);
    for (const path of [
      "/api/publications/infrastructure/publisher-settings",
      "/api/publications/infrastructure/accounts/settings",
      "/api/publications/infrastructure/dns/connections",
      "/api/publications/infrastructure/dns/records",
    ])
      expect(requiredGoogleApiRole("GET", path)).toBe(RoleEnum.Viewer);
  });

  it("lets Viewers read held mailboxes while requiring a manager to release, suppress or configure them", () => {
    for (const path of [
      "/api/publications/held-mailboxes",
      "/api/publications/held-mailboxes/settings",
      "/api/publications/click-tracking/settings",
    ])
      expect(requiredGoogleApiRole("GET", path)).toBe(RoleEnum.Viewer);
    for (const [method, path] of [
      ["POST", "/api/publications/held-mailboxes/release"],
      ["POST", "/api/publications/held-mailboxes/suppress"],
      ["PUT", "/api/publications/held-mailboxes/settings"],
      ["PUT", "/api/publications/click-tracking/settings"],
    ] as const)
      expect(requiredGoogleApiRole(method, path)).toBe(
        RoleEnum.WorkspaceManager,
      );
  });

  it("requires a manager to read the publisher change history", () => {
    expect(requiredGoogleApiRole("GET", "/api/publications/history")).toBe(
      RoleEnum.WorkspaceManager,
    );
    expect(
      requiredGoogleApiRole(
        "GET",
        "/dashboard/api/publications/history?workspaceId=a",
      ),
    ).toBe(RoleEnum.WorkspaceManager);
  });

  it("recognizes OAuth secrets even on malformed or unmatched callback URLs", () => {
    expect(
      googleAuthSensitiveUrl(
        "/api/public/auth/google/callback?code=secret&state=secret",
      ),
    ).toBe(true);
    expect(
      googleAuthSensitiveUrl("/api/public/auth/google/unmatched?code=secret"),
    ).toBe(true);
    expect(
      googleAuthSensitiveUrl("/dashboard/auth/invite?token=misplaced-secret"),
    ).toBe(true);
    expect(googleAuthSensitiveUrl("/api/users")).toBe(false);
  });
});

test("account control validation rejects invisible ASCII controls without rejecting ordinary names", () => {
  expect(
    containsAccountControlCharacters(`bad${String.fromCharCode(0)}name`),
  ).toBe(true);
  expect(
    containsAccountControlCharacters(`bad${String.fromCharCode(31)}name`),
  ).toBe(true);
  expect(
    containsAccountControlCharacters(`bad${String.fromCharCode(127)}name`),
  ).toBe(true);
  expect(containsAccountControlCharacters("Ronin Publishing")).toBe(false);
});

test.each([
  "",
  "short-key",
  DEFAULT_BACKEND_CONFIG.secretKey,
  "GEGL1RHjFVOxIO80Dp8+ODlZPOjm2IDBJB/UunHlf3c=",
])(
  "Google mode rejects missing, short, or publicly known signing keys",
  (secretKey) => {
    expect(() =>
      googleSessionPluginOptions({
        dashboardUrl: "https://mail.example.com",
        secretKey,
      }),
    ).toThrow("random SECRET_KEY");
  },
);
