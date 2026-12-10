import { AxiosError, AxiosHeaders } from "axios";

import { WorkspaceDomain } from "../../lib/workspaceDomains";
import {
  actionErrorMessage,
  buildChanges,
  canConfirmSettingsPlan,
  canConfirmWebhookPlan,
  capacityDeleteParams,
  dmarcDisplay,
  domainDmarcLabel,
  editGate,
  errorCodeOf,
  failedPreconditions,
  fleetFlags,
  groupErrorLabel,
  groupRows,
  hasDuplicateReceiver,
  isPlanStale,
  parseProviderSettings,
  parsePublisherSettings,
  parseSettingsPlan,
  parseWebhookPlan,
  parseWebhookSync,
  permissionAction,
  planDialogActions,
  planRows,
  providerWritesAction,
  providerWritesStateLabel,
  syncLabel,
  toggleDraft,
  warningLabel,
  webhookModeAction,
  webhookPlanSummary,
} from "./providerSettingsState";

const access = {
  allowProviderWrites: true,
  providerWritesSource: "operator",
  webhookMode: "manual",
  webhookSync: null,
  managerProviderWrites: true,
  canChange: true,
};

const view = parseProviderSettings({
  accountId: "a1",
  provider: "SendGrid",
  readAt: "2026-01-01T00:00:00.000Z",
  access,
  groups: [
    {
      key: "tracking",
      risk: "deliverability",
      warnings: ["per_send_tracking_wins", "mystery"],
      items: [
        {
          key: "open",
          label: "Open tracking",
          readOnly: false,
          values: { enabled: true },
          writable: ["enabled"],
        },
        {
          key: "click",
          label: "Click tracking",
          readOnly: false,
          values: { enabled: false, enable_text: true },
          writable: ["enabled"],
        },
      ],
    },
    {
      key: "domains",
      risk: "domain_level",
      warnings: [],
      items: [
        {
          key: "d1",
          label: "example.com",
          readOnly: true,
          values: { status: "ok", dmarc_policy: "none", dmarc_pct: null },
          writable: [],
        },
      ],
    },
    {
      key: "event_webhook",
      risk: "account_wide",
      warnings: [],
      error: "management_credentials_required",
      items: [],
    },
  ],
  webhooks: {
    scopes: [
      {
        scope: "",
        state: "ready",
        managed: true,
        legacyReceiver: false,
      },
    ],
    untouched: 2,
    preconditions: [{ code: "callback_origin_required", ok: false }],
  },
});

function groupOf(key: string) {
  const group = view.groups.find((item) => item.key === key);
  if (!group) throw new Error(key);
  return group;
}

describe("parseProviderSettings", () => {
  it("parses access, groups and tolerates empty data", () => {
    expect(view.access.webhookMode).toBe("manual");
    expect(view.access.providerWritesSource).toBe("operator");
    expect(view.groups.map((group) => group.key)).toEqual([
      "tracking",
      "domains",
      "event_webhook",
    ]);
    expect(view.groups[2]?.error).toBe("management_credentials_required");
    expect(view.webhooks.untouched).toBe(2);
    const empty = parseProviderSettings(null);
    expect(empty.groups).toEqual([]);
    expect(empty.access.canChange).toBe(false);
  });

  it("parses webhook sync", () => {
    expect(
      parseWebhookSync({
        state: "failed",
        at: "x",
        code: "callback_origin_required",
      }),
    ).toEqual({
      state: "failed",
      at: "x",
      code: "callback_origin_required",
      actions: null,
    });
    expect(parseWebhookSync({ state: "weird" })).toBeNull();
    expect(parseWebhookSync(null)).toBeNull();
  });

  it("parses the publisher permission", () => {
    expect(
      parsePublisherSettings({
        managerProviderWrites: true,
        canChangeProvider: true,
        canChangePermission: false,
      }),
    ).toEqual({
      managerProviderWrites: true,
      canChangeProvider: true,
      canChangePermission: false,
    });
  });
});

describe("change set", () => {
  it("collects toggles and drops no-op changes", () => {
    let draft = toggleDraft({}, view, "tracking", "open", "enabled", false);
    draft = toggleDraft(draft, view, "tracking", "click", "enabled", true);
    expect(buildChanges(view, draft)).toEqual([
      { group: "tracking", item: "open", field: "enabled", value: false },
      { group: "tracking", item: "click", field: "enabled", value: true },
    ]);
    draft = toggleDraft(draft, view, "tracking", "open", "enabled", true);
    expect(buildChanges(view, draft)).toEqual([
      { group: "tracking", item: "click", field: "enabled", value: true },
    ]);
  });

  it("ignores read-only, unlisted and errored fields", () => {
    const draft = {
      ...toggleDraft({}, view, "tracking", "click", "enable_text", false),
      ...toggleDraft({}, view, "domains", "d1", "status", false),
    };
    expect(buildChanges(view, draft)).toEqual([]);
  });
});

describe("rows", () => {
  it("flattens a group into item and field rows", () => {
    const rowsOut = groupRows(groupOf("tracking"));
    expect(
      rowsOut.map((row) => [row.itemLabel, row.fieldLabel, row.display]),
    ).toEqual([
      ["Open tracking", "Enabled", "On"],
      ["Click tracking", "Enabled", "Off"],
      ["Click tracking", "Plain text", "On"],
    ]);
    expect(rowsOut.map((row) => row.writable)).toEqual([true, true, false]);
  });

  it("keeps read-only domain values and DMARC unknown distinct", () => {
    const rowsOut = groupRows(groupOf("domains"));
    expect(rowsOut.every((row) => !row.writable)).toBe(true);
    expect(rowsOut.map((row) => row.display)).toEqual([
      "ok",
      "p=none",
      "Not reported",
    ]);
  });

  it("formats plan rows as from to", () => {
    const plan = parseSettingsPlan({
      providerWrites: true,
      mutations: [
        {
          group: "tracking",
          item: "open",
          itemLabel: "Open tracking",
          field: "enabled",
          from: true,
          to: false,
        },
      ],
      warnings: ["per_send_tracking_wins"],
      planHash: "h".repeat(64),
    });
    expect(planRows(plan).map((row) => [row.label, row.change])).toEqual([
      ["Open tracking · Enabled", "On → Off"],
    ]);
    expect(canConfirmSettingsPlan(plan)).toBe(true);
    expect(canConfirmSettingsPlan({ ...plan, mutations: [] })).toBe(false);
  });
});

describe("labels", () => {
  it("maps known codes and falls back to the raw code", () => {
    expect(warningLabel("duplicate_telnyx_receiver")).toBe(
      "Duplicate receiver",
    );
    expect(warningLabel("mystery")).toBe("mystery");
    expect(groupErrorLabel("no_domain")).toBe("No domain");
    expect(groupErrorLabel("sendgrid_management_request_failed")).toBe(
      "SendGrid request failed",
    );
    expect(groupErrorLabel("provider_settings_unavailable")).toBe(
      "Provider settings unavailable",
    );
    expect(groupErrorLabel("odd_code")).toBe("odd_code");
  });
});

describe("errors", () => {
  const failure = (code: string, message = "server text") =>
    new AxiosError("failed", "ERR", undefined, undefined, {
      status: 409,
      statusText: "",
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: { code, message },
    });

  it("reads the code and maps it to a concise message", () => {
    expect(errorCodeOf(failure("plan_stale"))).toBe("plan_stale");
    expect(actionErrorMessage(failure("plan_stale"))).toBe(
      "Settings changed since review",
    );
    expect(actionErrorMessage(failure("telnyx_unavailable"))).toBe(
      "Telnyx unavailable",
    );
    expect(actionErrorMessage(failure("brand_new"))).toBe("brand_new");
    expect(isPlanStale(failure("plan_stale"))).toBe(true);
    expect(isPlanStale(failure("no_changes"))).toBe(false);
    expect(actionErrorMessage(new Error("x"))).toBe(
      "Workspace operation failed",
    );
  });
});

describe("access gating", () => {
  const base = parseProviderSettings({ access }).access;

  it("gates editing", () => {
    expect(editGate(base)).toBeNull();
    expect(editGate({ ...base, canChange: false })).toBe("Not permitted");
    expect(editGate({ ...base, allowProviderWrites: false })).toBe(
      "Provider changes off",
    );
  });

  it("gates the provider writes action", () => {
    expect(providerWritesAction(base)).toEqual({
      label: "Disable provider changes",
      next: false,
      disabledLabel: null,
    });
    expect(
      providerWritesAction({ ...base, webhookMode: "automatic" }),
    ).toMatchObject({ next: false, disabledLabel: "Webhooks are automatic" });
    expect(
      providerWritesAction({
        ...base,
        allowProviderWrites: false,
        webhookMode: "automatic",
      }),
    ).toMatchObject({
      label: "Enable provider changes",
      next: true,
      disabledLabel: null,
    });
    expect(
      providerWritesAction({ ...base, canChange: false }).disabledLabel,
    ).toBe("Not permitted");
  });

  it("labels the webhook mode action and writes state", () => {
    expect(webhookModeAction(base)).toMatchObject({
      label: "Switch to automatic",
      next: "automatic",
    });
    expect(
      webhookModeAction({
        ...base,
        webhookMode: "automatic",
        canChange: false,
      }),
    ).toEqual({
      label: "Switch to manual",
      next: "manual",
      disabledLabel: "Not permitted",
    });
    expect(providerWritesStateLabel(base)).toBe("On · Operator");
    expect(
      providerWritesStateLabel({ ...base, allowProviderWrites: false }),
    ).toBe("Off");
  });

  it("describes the permission action", () => {
    expect(
      permissionAction({
        managerProviderWrites: true,
        canChangeProvider: true,
        canChangePermission: true,
      }).label,
    ).toBe("Disable");
    expect(
      permissionAction({
        managerProviderWrites: false,
        canChangeProvider: true,
        canChangePermission: true,
      }).next,
    ).toBe(true);
  });
});

describe("webhook plan", () => {
  const plan = parseWebhookPlan({
    from: "manual",
    to: "automatic",
    unchanged: false,
    providerWrites: { from: false, to: true, source: "webhook_mode" },
    actions: [
      { kind: "create", scope: "", events: 11 },
      { kind: "update", scope: "example.com", events: 6 },
    ],
    untouched: 3,
    preconditions: [
      { code: "callback_origin_required", ok: false },
      { code: "webhook_key_required", ok: true },
    ],
    blocked: true,
    planHash: "h".repeat(64),
  });

  it("summarizes actions, foreign webhooks and provider writes", () => {
    expect(webhookPlanSummary(plan)).toEqual([
      "Create webhook · Account · 11 events",
      "Update webhook · example.com · 6 events",
      "Foreign webhooks left alone: 3",
      "Provider changes: off → on",
    ]);
  });

  it("blocks on failed preconditions and unchanged plans", () => {
    expect(failedPreconditions(plan)).toEqual(["Callback origin required"]);
    expect(canConfirmWebhookPlan(plan)).toBe(false);
    expect(canConfirmWebhookPlan({ ...plan, blocked: false })).toBe(true);
    expect(
      canConfirmWebhookPlan({ ...plan, blocked: false, unchanged: true }),
    ).toBe(false);
  });

  it("describes the provider writes line for each combination", () => {
    const lines = (from: boolean, to: boolean) =>
      webhookPlanSummary({
        ...plan,
        providerWrites: { from, to, source: null },
      }).at(-1);
    expect(lines(true, true)).toBe("Provider changes: already on");
    expect(lines(true, false)).toBe("Provider changes: on → off");
    expect(lines(false, false)).toBe("Provider changes: stay off");
  });

  it("labels sync status", () => {
    expect(syncLabel(null)).toBe("No sync");
    expect(syncLabel({ state: "ok", at: null, code: null, actions: 1 })).toBe(
      "Synced",
    );
    expect(
      syncLabel({
        state: "failed",
        at: null,
        code: "callback_origin_required",
        actions: null,
      }),
    ).toBe("Sync failed · Callback origin required");
  });
});

describe("plan dialog actions", () => {
  const ready = {
    hasPlan: true,
    confirmable: true,
    loading: false,
    busy: false,
    stale: false,
    failed: false,
  };

  it("allows confirm on a fresh confirmable plan", () => {
    expect(planDialogActions(ready)).toEqual({
      confirmDisabled: false,
      replan: null,
      replanDisabled: false,
    });
  });

  it("offers only Re-plan after a stale plan", () => {
    expect(planDialogActions({ ...ready, stale: true, failed: true })).toEqual({
      confirmDisabled: true,
      replan: "Re-plan",
      replanDisabled: false,
    });
  });

  it("re-enables confirm once a fresh plan is loaded", () => {
    const loadingFresh = planDialogActions({
      ...ready,
      hasPlan: false,
      loading: true,
    });
    expect(loadingFresh.confirmDisabled).toBe(true);
    expect(loadingFresh.replanDisabled).toBe(true);
    expect(planDialogActions(ready).confirmDisabled).toBe(false);
  });

  it("offers Retry when the plan failed to load", () => {
    expect(
      planDialogActions({ ...ready, hasPlan: false, failed: true }),
    ).toMatchObject({ confirmDisabled: true, replan: "Retry" });
  });

  it("keeps confirm off for an unconfirmable plan", () => {
    expect(
      planDialogActions({ ...ready, confirmable: false }).confirmDisabled,
    ).toBe(true);
  });
});

describe("fleet flags", () => {
  it("detects the duplicate receiver", () => {
    expect(hasDuplicateReceiver(["duplicate_telnyx_receiver"])).toBe(true);
    expect(hasDuplicateReceiver(["other"], undefined)).toBe(false);
    expect(hasDuplicateReceiver()).toBe(false);
  });

  it("builds compact chips", () => {
    expect(
      fleetFlags({
        webhookMode: "automatic",
        webhookSync: { state: "failed", at: null, code: "x", actions: null },
        warnings: ["duplicate_telnyx_receiver"],
      }).map((flag) => flag.label),
    ).toEqual(["Duplicate receiver", "Automatic webhooks", "Sync failed · x"]);
    expect(
      fleetFlags({ webhookMode: "manual", webhookSync: null, warnings: [] }),
    ).toEqual([]);
  });
});

describe("dmarc", () => {
  it("shows policy and status and keeps unknown distinct", () => {
    expect(dmarcDisplay({ policy: "none", pct: 100, status: "valid" })).toBe(
      "p=none · valid",
    );
    expect(dmarcDisplay({ policy: "reject", pct: null, status: null })).toBe(
      "p=reject",
    );
    expect(dmarcDisplay({ policy: null, pct: null, status: null })).toBe(
      "Not reported",
    );
    expect(dmarcDisplay(undefined)).toBe("Not reported");
  });

  it("reads the value for sending domains only", () => {
    const sending: WorkspaceDomain = {
      viewId: "v",
      kind: "sending",
      ownerId: "a",
      hostname: "example.com",
      status: "verified",
      evidence: {
        authentications: [
          { domain: "example.com", dmarc: { policy: "none", status: "ok" } },
        ],
      },
    };
    expect(domainDmarcLabel(sending)).toBe("p=none · ok");
    expect(
      domainDmarcLabel({ ...sending, evidence: { authentications: [{}] } }),
    ).toBe("Not reported");
    expect(domainDmarcLabel({ ...sending, kind: "tracking" })).toBe("");
    expect(domainDmarcLabel(undefined)).toBe("");
  });
});

describe("capacity delete", () => {
  it("builds delete params per scope kind", () => {
    expect(
      capacityDeleteParams({
        workspaceId: "w",
        accountId: "a",
        scopeKind: "account",
        scopeKey: "",
      }),
    ).toEqual({ workspaceId: "w", accountId: "a", scopeKind: "account" });
    expect(
      capacityDeleteParams({
        workspaceId: "w",
        accountId: "a",
        scopeKind: "domain",
        scopeKey: "example.com",
      }),
    ).toEqual({
      workspaceId: "w",
      accountId: "a",
      scopeKind: "domain",
      scopeKey: "example.com",
    });
  });
});
