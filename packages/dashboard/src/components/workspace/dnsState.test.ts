import { AxiosError, AxiosHeaders } from "axios";

import {
  applySummary,
  blockedReasonLabel,
  canConfirmDnsPlan,
  canSaveToken,
  canStartOauth,
  connectionAccountLabel,
  connectionActions,
  connectionStatusLabel,
  dnsApplyBody,
  dnsErrorLabel,
  dnsErrorMessage,
  dnsPlanBody,
  dnsPlanModel,
  isPartialFailure,
  parseDnsApply,
  parseDnsConnections,
  parseDnsCreatedRecords,
  parseDnsPlan,
  parseDnsTest,
  parseOauthReturn,
  targetForAccountDomain,
  targetForDomain,
  targetForMatrixDomain,
} from "./dnsState";
import { planDialogActions } from "./providerSettingsState";

function at<T>(list: T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error("missing item");
  return item;
}

const HASH = "a".repeat(64);

function failure(status: number, code: string, message = "m"): AxiosError {
  return new AxiosError("failed", "ERR", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { code, message },
  });
}

function readyPlan(actions: string[]) {
  return parseDnsPlan({
    status: "ready",
    domain: "example.com",
    connection: { id: "c1", name: "Main", accountId: "a", accountName: "A" },
    zone: { id: "z", name: "example.com" },
    planHash: HASH,
    records: actions.map((action, index) => ({
      id: `r${index}`,
      source: "sendgrid",
      purpose: "dkim",
      type: "CNAME",
      name: `r${index}.example.com`,
      current: null,
      proposed: "x",
      action,
      reason: null,
    })),
  });
}

describe("connections", () => {
  const view = parseDnsConnections({
    oauthAvailable: true,
    canChange: true,
    requiredPermissions: ["Zone: Read", 3],
    connections: [
      {
        id: "c1",
        name: "Main",
        provider: "cloudflare",
        method: "token",
        status: "active",
        accountId: null,
        accountName: null,
        last4: "abcd",
        connectedAt: "2026-01-01T00:00:00Z",
        connectedBy: "u",
        expiresAt: null,
        lastError: null,
      },
      {
        id: "c2",
        name: "Other",
        method: "oauth",
        status: "needs_reconnect",
        accountId: "a",
        accountName: "Acme",
        last4: "wxyz",
        lastError: "token_refresh_failed",
      },
      { name: "no id" },
    ],
  });

  const tokenConn = at(view.connections, 0);
  const oauthConn = at(view.connections, 1);

  it("parses tolerantly", () => {
    expect(view.connections.map((item) => item.id)).toEqual(["c1", "c2"]);
    expect(view.requiredPermissions).toEqual(["Zone: Read"]);
    expect(view.oauthAvailable).toBe(true);
    expect(parseDnsConnections(null)).toEqual({
      connections: [],
      oauthAvailable: false,
      canChange: false,
      requiredPermissions: [],
    });
  });

  it("labels status and account", () => {
    expect(connectionStatusLabel(oauthConn.status)).toBe("Needs reconnect");
    expect(connectionAccountLabel(tokenConn)).toBe("Pick account");
    expect(connectionAccountLabel(oauthConn)).toBe("Acme");
  });

  it("gates actions", () => {
    const token = connectionActions(tokenConn, view);
    expect(token.replaceToken).toBe(true);
    expect(token.reconnect).toBe(false);
    const oauth = connectionActions(oauthConn, view);
    expect(oauth.reconnect).toBe(true);
    expect(oauth.replaceToken).toBe(false);
    const locked = connectionActions(oauthConn, {
      canChange: false,
      oauthAvailable: true,
    });
    expect(Object.values(locked).every((item) => !item)).toBe(true);
    expect(
      connectionActions(oauthConn, {
        canChange: true,
        oauthAvailable: false,
      }).reconnect,
    ).toBe(false);
  });

  it("validates forms", () => {
    expect(canStartOauth(view, " ")).toBe(false);
    expect(canStartOauth(view, "Main")).toBe(true);
    expect(canStartOauth({ canChange: true, oauthAvailable: false }, "x")).toBe(
      false,
    );
    expect(canSaveToken("a", "")).toBe(false);
    expect(canSaveToken("a", "t")).toBe(true);
  });

  it("parses test results", () => {
    const result = parseDnsTest({
      ok: true,
      accounts: 2,
      account: null,
      accountList: [{ id: "a", name: "A" }, { id: "" }, { id: "b" }],
      zones: 4,
      error: null,
    });
    expect(result.accountList).toEqual([
      { id: "a", name: "A" },
      { id: "b", name: "b" },
    ]);
    expect(result.zones).toBe(4);
    expect(parseDnsTest(undefined).ok).toBe(false);
  });
});

describe("targets", () => {
  it("builds sending, tracking and account targets", () => {
    expect(
      targetForDomain({
        kind: "sending",
        ownerId: "acct",
        hostname: "example.com",
        evidence: {},
      }),
    ).toEqual({ source: "domain", domain: "example.com" });
    expect(
      targetForDomain({
        kind: "tracking",
        ownerId: "n1",
        hostname: "dt.example.com",
        evidence: { domain: "example.com" },
      }),
    ).toEqual({
      source: "tracking",
      newsletterId: "n1",
      domain: "example.com",
    });
    expect(
      targetForDomain({
        kind: "tracking",
        ownerId: "n1",
        hostname: "dt.example.com",
        evidence: {},
      }),
    ).toEqual({
      source: "tracking",
      newsletterId: "n1",
      domain: "example.com",
    });
    expect(targetForAccountDomain("acct", "example.com")).toEqual({
      source: "esp_account",
      accountId: "acct",
      domain: "example.com",
    });
    expect(targetForMatrixDomain("example.com")).toEqual({
      source: "domain",
      domain: "example.com",
    });
  });

  it("builds request bodies", () => {
    const target = targetForMatrixDomain("example.com");
    expect(dnsPlanBody("w", target, null)).toEqual({
      workspaceId: "w",
      target,
    });
    expect(dnsPlanBody("w", target, "c1")).toEqual({
      workspaceId: "w",
      target,
      connectionId: "c1",
    });
    expect(dnsApplyBody("w", target, readyPlan(["create"]))).toEqual({
      workspaceId: "w",
      target,
      connectionId: "c1",
      confirm: true,
      planHash: HASH,
    });
  });
});

describe("plan", () => {
  it("enables confirm only for a ready plan with changes", () => {
    expect(canConfirmDnsPlan(readyPlan(["create"]))).toBe(true);
    expect(canConfirmDnsPlan(readyPlan(["unchanged", "update"]))).toBe(true);
    expect(canConfirmDnsPlan(readyPlan(["unchanged", "blocked"]))).toBe(false);
    expect(canConfirmDnsPlan(readyPlan([]))).toBe(false);
    expect(
      canConfirmDnsPlan({ ...readyPlan(["create"]), planHash: null }),
    ).toBe(false);
    expect(
      canConfirmDnsPlan({ ...readyPlan(["create"]), status: "no_zone" }),
    ).toBe(false);
  });

  it("maps status to view", () => {
    expect(dnsPlanModel(readyPlan(["create"]), false)).toEqual({
      view: "records",
      canConfirm: true,
    });
    expect(dnsPlanModel(readyPlan(["create"]), true).canConfirm).toBe(false);
    for (const status of [
      "choose_connection",
      "no_zone",
      "no_connections",
      "no_records",
    ]) {
      const plan = parseDnsPlan({ status, records: [] });
      expect(dnsPlanModel(plan, false)).toEqual({
        view: status,
        canConfirm: false,
      });
    }
  });

  it("parses candidates, skipped and unknown values", () => {
    const plan = parseDnsPlan({
      status: "choose_connection",
      candidates: [
        {
          connectionId: "c1",
          name: "A",
          accountName: "Acme",
          zoneName: "z.com",
        },
        { name: "bad" },
      ],
      skippedConnections: [{ connectionId: "c2", name: "B", code: "x" }],
      records: [{ type: "TXT" }, { name: "n", type: "TXT", action: "weird" }],
      warnings: ["w", 1],
    });
    expect(plan.candidates).toHaveLength(1);
    expect(plan.skippedConnections).toHaveLength(1);
    expect(plan.records).toHaveLength(1);
    expect(plan.records[0]?.action).toBe("blocked");
    expect(plan.warnings).toEqual(["w"]);
    expect(parseDnsPlan("x").status).toBe("no_records");
  });

  it("works with planDialogActions after stale", () => {
    const actions = planDialogActions({
      hasPlan: true,
      confirmable: true,
      loading: false,
      busy: false,
      stale: true,
      failed: true,
    });
    expect(actions.confirmDisabled).toBe(true);
    expect(actions.replan).toBe("Re-plan");
  });

  it("parses and summarizes apply results", () => {
    const result = parseDnsApply({
      status: "applied",
      connectionId: "c1",
      zone: { id: "z", name: "example.com" },
      applied: [
        { type: "CNAME", name: "a", action: "create", purpose: "dkim" },
        { type: "TXT", name: "b", action: "update", purpose: "spf" },
        { type: "TXT", name: "c", action: "create", purpose: "spf" },
      ],
      unchanged: 2,
      blocked: 1,
    });
    expect(applySummary(result)).toBe(
      "2 created, 1 updated, 2 unchanged, 1 blocked",
    );
    expect(applySummary(parseDnsApply({ applied: [] }))).toBe(
      "0 created, 0 updated, 0 unchanged",
    );
  });

  it("parses created records", () => {
    const records = parseDnsCreatedRecords({
      records: [
        { id: "1", name: "n", type: "TXT", connectionId: null },
        { name: "no id" },
      ],
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.connectionId).toBeNull();
  });
});

describe("labels and errors", () => {
  it("labels blocked reasons", () => {
    expect(blockedReasonLabel("never_written")).toBe("Not written");
    expect(blockedReasonLabel("other")).toBe("other");
    expect(blockedReasonLabel(null)).toBe("");
  });

  it("labels error codes", () => {
    const codes = [
      "plan_stale",
      "connection_required",
      "no_changes",
      "provider_change_forbidden",
      "manager_provider_changes_disabled",
      "legacy_key_refused",
      "connection_name_taken",
      "token_rejected",
      "account_not_visible",
      "oauth_not_configured",
    ];
    for (const code of codes) {
      expect(dnsErrorLabel(code, "fallback")).not.toBe("fallback");
    }
    expect(dnsErrorLabel("plan_stale", "x")).toBe("Plan is out of date");
    expect(dnsErrorLabel("dns_zone_failed", "x")).toBe(
      "Cloudflare request failed",
    );
    expect(dnsErrorLabel("unknown", "fallback")).toBe("fallback");
    expect(dnsErrorLabel(null, "fallback")).toBe("fallback");
  });

  it("derives messages from failures", () => {
    expect(dnsErrorMessage(failure(409, "plan_stale"))).toBe(
      "Plan is out of date",
    );
    expect(dnsErrorMessage(failure(400, "weird", "Bad input"))).toBe(
      "Bad input",
    );
    expect(dnsErrorMessage(new Error("boom"))).toBe("boom");
    expect(isPartialFailure(failure(502, "dns_write_failed"))).toBe(true);
    expect(isPartialFailure(failure(409, "plan_stale"))).toBe(false);
  });
});

describe("oauth return", () => {
  it("parses connected", () => {
    expect(parseOauthReturn({ dns: "connected" })).toEqual({
      severity: "success",
      message: "Cloudflare connected",
    });
  });

  it("parses failures with reasons", () => {
    expect(parseOauthReturn({ dns: "failed", reason: "denied" })).toEqual({
      severity: "error",
      message: "Connection failed: Access denied",
    });
    expect(parseOauthReturn({ dns: ["failed"], reason: "nope" })?.message).toBe(
      "Connection failed",
    );
  });

  it("ignores other queries", () => {
    expect(parseOauthReturn({})).toBeNull();
    expect(parseOauthReturn({ dns: "other" })).toBeNull();
  });
});
