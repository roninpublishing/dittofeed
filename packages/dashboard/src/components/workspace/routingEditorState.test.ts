import {
  addDraftEntry,
  buildFairnessBody,
  buildPreviewBody,
  buildRoutingBody,
  buildRoutingInventory,
  capacityReasonText,
  draftFromFairness,
  draftFromPolicy,
  entryKey,
  inheritedEntries,
  inheritedRows,
  laneLabel,
  laneOptions,
  parseLaneValue,
  parseMaxAttempts,
  parsePreview,
  parseRoutingView,
  parseTier,
  parseWeight,
  Policy,
  PolicyEntry,
  previewStatusLabel,
  removeDraftEntry,
  selectDraftAccount,
  updateDraftEntry,
  updateDraftOverride,
} from "./routingEditorState";

const accountA = "11111111-1111-4111-8111-111111111111";
const accountB = "22222222-2222-4222-8222-222222222222";
const poolA = "33333333-3333-4333-8333-333333333333";
const ipA = "44444444-4444-4444-8444-444444444444";
const ipB = "55555555-5555-4555-8555-555555555555";
const workspaceId = "workspace-a";
const newsletterId = "newsletter-a";

const infrastructure = {
  accounts: [
    {
      id: accountA,
      name: "Alpha",
      provider: "SendGrid",
      capabilities: { automatic: true, pool: true, ip: true },
    },
    {
      id: accountB,
      name: "Beta",
      provider: "SendGrid",
      capabilities: { automatic: false, pool: true, ip: false },
    },
  ],
  pools: [
    { id: poolA, accountId: accountA, name: "Warm" },
    { id: "pool-b", accountId: accountB, name: "Cold" },
  ],
  ips: [
    { id: ipA, accountId: accountA, address: "192.0.2.1" },
    { id: ipB, accountId: accountA, address: "192.0.2.2" },
  ],
  memberships: [
    { poolId: poolA, ipId: ipA },
    { poolId: poolA, ipId: ipB },
    { poolId: "single", ipId: ipA },
  ],
};
const inventory = buildRoutingInventory(infrastructure);
const defaults = {
  tier: 0,
  weight: 1,
  stickiness: "contact" as const,
  maxTruckAttempts: 3,
};
const auto = { mode: "automatic" as const };

function entry(
  accountId: string,
  lane: PolicyEntry["lane"],
  extra: Partial<PolicyEntry> = {},
): PolicyEntry {
  return {
    accountId,
    lane,
    tier: null,
    weight: null,
    state: "include",
    ...extra,
  };
}

function policy(entries: PolicyEntry[], extra: Partial<Policy> = {}): Policy {
  return {
    revision: 1,
    stickiness: null,
    maxTruckAttempts: null,
    replaceInherited: false,
    breaker: null,
    entries,
    ...extra,
  };
}

const publisher = policy([
  entry(accountA, auto, { tier: 1, weight: 5 }),
  entry(accountA, { mode: "pool", poolId: poolA }),
  entry(accountB, { mode: "pool", poolId: "pool-b" }),
]);

describe("lanes", () => {
  it("round-trips lane values and keys one account's lanes apart", () => {
    const lane = { mode: "pool" as const, poolId: poolA };
    expect(parseLaneValue(`pool:${poolA}`)).toEqual(lane);
    expect(parseLaneValue(`ip:${ipA}`)).toEqual({ mode: "ip", ipId: ipA });
    expect(parseLaneValue("automatic")).toEqual(auto);
    expect(parseLaneValue("pool:")).toBeNull();
    expect(parseLaneValue("")).toBeNull();
    expect(entryKey(accountA, auto)).not.toBe(entryKey(accountA, lane));
  });

  it("labels lanes with hyphens and falls back for unknown resources", () => {
    expect(laneLabel(auto, inventory)).toBe("Automatic");
    expect(laneLabel({ mode: "pool", poolId: poolA }, inventory)).toBe(
      "Pool - Warm",
    );
    expect(laneLabel({ mode: "ip", ipId: ipA }, inventory)).toBe(
      "IP - 192.0.2.1",
    );
    expect(laneLabel({ mode: "ip", ipId: "gone" }, inventory)).toBe(
      "IP - unavailable",
    );
  });

  it("offers lanes per capability and only singleton-pool IPs", () => {
    expect(laneOptions(inventory, accountA)).toEqual([
      { value: "automatic", label: "Automatic" },
      { value: `pool:${poolA}`, label: "Pool - Warm" },
      { value: `ip:${ipA}`, label: "IP - 192.0.2.1" },
    ]);
    expect(laneOptions(inventory, accountB)).toEqual([
      { value: "pool:pool-b", label: "Pool - Cold" },
    ]);
    expect(laneOptions(inventory, "missing")).toEqual([]);
  });
});

describe("field validation", () => {
  it.each([
    ["", true, null],
    ["0", true, 0],
    [" 100 ", true, 100],
    ["101", false, null],
    ["-1", false, null],
    ["1.5", false, null],
    ["x", false, null],
  ])("parses tier %j", (input, valid, value) => {
    expect(parseTier(input)).toEqual(valid ? { valid, value } : { valid });
  });

  it.each([
    ["", true],
    ["1", true],
    ["1000", true],
    ["0", false],
    ["1001", false],
  ])("parses weight %j", (input, valid) => {
    expect(parseWeight(input).valid).toBe(valid);
  });

  it("bounds max attempts to 1-10", () => {
    expect(parseMaxAttempts("10")).toEqual({ valid: true, value: 10 });
    expect(parseMaxAttempts("11").valid).toBe(false);
    expect(parseMaxAttempts("0").valid).toBe(false);
  });
});

describe("routing view", () => {
  it("parses the response and fills missing defaults", () => {
    const view = parseRoutingView({
      publisher: {
        revision: 4,
        stickiness: "none",
        maxTruckAttempts: 2,
        replaceInherited: false,
        entries: [
          {
            accountId: accountA,
            lane: auto,
            tier: 2,
            weight: null,
            state: "include",
          },
          { accountId: accountA, lane: { mode: "bogus" } },
        ],
      },
      newsletter: null,
    });
    expect(view.publisher?.revision).toBe(4);
    expect(view.publisher?.entries).toEqual([
      entry(accountA, auto, { tier: 2 }),
    ]);
    expect(view.newsletter).toBeNull();
    expect(view.defaults).toEqual(defaults);
    expect(view.fairness.publisher).toEqual({
      enabled: false,
      share: 100,
      priority: 50,
    });
    expect(view.fairness.newsletter).toBeNull();
  });
});

describe("newsletter draft", () => {
  const inherited = inheritedEntries(publisher);

  it("splits a stored override into inherited controls and own entries", () => {
    const stored = policy(
      [
        entry(accountA, auto, { tier: 9 }),
        entry(accountA, { mode: "pool", poolId: poolA }, { state: "exclude" }),
        entry(accountA, { mode: "ip", ipId: ipA }, { weight: 7 }),
      ],
      { stickiness: "none", maxTruckAttempts: 2 },
    );
    const draft = draftFromPolicy(stored, inherited, true);
    expect(draft.overrides[entryKey(accountA, auto)]).toEqual({
      mode: "inherit",
      tier: "9",
      weight: "",
    });
    expect(
      draft.overrides[entryKey(accountA, { mode: "pool", poolId: poolA })]
        ?.mode,
    ).toBe("exclude");
    expect(draft.entries).toHaveLength(1);
    expect(draft.entries[0]).toMatchObject({
      accountId: accountA,
      lane: `ip:${ipA}`,
      weight: "7",
    });
    expect(draft.stickiness).toBe("none");
    expect(draft.maxAttempts).toBe("2");
  });

  it("merges inherited entries with their override for display", () => {
    const draft = updateDraftOverride(
      draftFromPolicy(null, inherited, true),
      entryKey(accountA, auto),
      { tier: "8" },
    );
    const merged = inheritedRows(inherited, draft, defaults);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({
      baseTier: 1,
      baseWeight: 5,
      override: { mode: "inherit", tier: "8", weight: "" },
    });
    expect(merged[1]).toMatchObject({
      baseTier: 0,
      baseWeight: 1,
      override: { mode: "inherit" },
    });
    expect(
      inheritedRows(inherited, { ...draft, replaceInherited: true }, defaults),
    ).toEqual([]);
  });

  it("keeps stored entries as own entries while replacing workspace routing", () => {
    const stored = policy([entry(accountA, auto, { tier: 3 })], {
      replaceInherited: true,
    });
    const draft = draftFromPolicy(stored, inherited, true);
    expect(draft.replaceInherited).toBe(true);
    expect(draft.entries).toHaveLength(1);
    expect(draft.overrides).toEqual({});
  });
});

describe("routing body", () => {
  const inherited = inheritedEntries(publisher);

  it("builds exclude rows, field overrides and own entries", () => {
    let draft = draftFromPolicy(null, inherited, true);
    draft = updateDraftOverride(draft, entryKey(accountA, auto), {
      tier: "7",
      weight: "20",
    });
    draft = updateDraftOverride(
      draft,
      entryKey(accountA, { mode: "pool", poolId: poolA }),
      { mode: "exclude", tier: "50" },
    );
    draft = addDraftEntry(draft, "new-1");
    draft = selectDraftAccount(draft, "new-1", accountA, inventory);
    draft = updateDraftEntry(draft, "new-1", {
      lane: `ip:${ipA}`,
      weight: "4",
    });
    draft = { ...draft, stickiness: "none", maxAttempts: "5" };
    expect(
      buildRoutingBody({ workspaceId, newsletterId, draft, inherited }),
    ).toEqual({
      ok: true,
      body: {
        workspaceId,
        newsletterId,
        replaceInherited: false,
        stickiness: "none",
        maxTruckAttempts: 5,
        entries: [
          { accountId: accountA, lane: auto, tier: 7, weight: 20 },
          {
            accountId: accountA,
            lane: { mode: "pool", poolId: poolA },
            state: "exclude",
          },
          { accountId: accountA, lane: { mode: "ip", ipId: ipA }, weight: 4 },
        ],
      },
    });
  });

  it("keeps zero tier values and never sends null", () => {
    const draft = updateDraftOverride(
      draftFromPolicy(null, inherited, true),
      entryKey(accountA, auto),
      { tier: "0" },
    );
    const result = buildRoutingBody({
      workspaceId,
      newsletterId,
      draft,
      inherited,
    });
    expect(result).toMatchObject({
      ok: true,
      body: { entries: [{ accountId: accountA, lane: auto, tier: 0 }] },
    });
    expect(JSON.stringify(result)).not.toContain("null");
  });

  it("sends an empty override to clear it", () => {
    const draft = draftFromPolicy(null, inherited, true);
    expect(
      buildRoutingBody({ workspaceId, newsletterId, draft, inherited }),
    ).toEqual({
      ok: true,
      body: {
        workspaceId,
        newsletterId,
        replaceInherited: false,
        entries: [],
      },
    });
  });

  it("drops inherited controls when replacing workspace routing", () => {
    let draft = draftFromPolicy(null, inherited, true);
    draft = updateDraftOverride(draft, entryKey(accountA, auto), {
      mode: "exclude",
    });
    draft = { ...draft, replaceInherited: true };
    const result = buildRoutingBody({
      workspaceId,
      newsletterId,
      draft,
      inherited,
    });
    expect(result).toMatchObject({
      ok: true,
      body: { replaceInherited: true, entries: [] },
    });
  });

  it("omits newsletter fields and exclusions at workspace level", () => {
    let draft = draftFromPolicy(publisher, [], false);
    draft = addDraftEntry(removeDraftEntry(draft, "stored-0"), "new-1");
    draft = selectDraftAccount(draft, "new-1", accountA, inventory);
    const result = buildRoutingBody({ workspaceId, draft, inherited: [] });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.body).not.toHaveProperty("newsletterId");
      expect(result.body).not.toHaveProperty("replaceInherited");
      expect(result.body.entries.some((item) => item.state)).toBe(false);
      expect(result.body.entries).toHaveLength(3);
    }
  });

  it("rejects out of range numbers, incomplete rows and duplicates", () => {
    const base = draftFromPolicy(null, inherited, true);
    expect(
      buildRoutingBody({
        workspaceId,
        newsletterId,
        inherited,
        draft: updateDraftOverride(base, entryKey(accountA, auto), {
          tier: "101",
        }),
      }),
    ).toEqual({ ok: false, error: "Tier 0-100" });
    expect(
      buildRoutingBody({
        workspaceId,
        newsletterId,
        inherited,
        draft: { ...base, maxAttempts: "11" },
      }),
    ).toEqual({ ok: false, error: "Max attempts 1-10" });
    expect(
      buildRoutingBody({
        workspaceId,
        newsletterId,
        inherited,
        draft: addDraftEntry(base, "new-1"),
      }),
    ).toEqual({ ok: false, error: "Select an account and lane" });
    let duplicate = addDraftEntry(base, "new-1");
    duplicate = updateDraftEntry(duplicate, "new-1", {
      accountId: accountA,
      lane: "automatic",
    });
    expect(
      buildRoutingBody({
        workspaceId,
        newsletterId,
        inherited,
        draft: duplicate,
      }),
    ).toEqual({ ok: false, error: "Duplicate account and lane" });
    let weight = addDraftEntry(base, "new-1");
    weight = updateDraftEntry(weight, "new-1", {
      accountId: accountB,
      lane: "pool:other",
      weight: "0",
    });
    expect(
      buildRoutingBody({ workspaceId, newsletterId, inherited, draft: weight }),
    ).toEqual({ ok: false, error: "Weight 1-1000" });
  });
});

describe("fairness body", () => {
  const view = parseRoutingView({
    fairness: {
      publisher: { enabled: true, share: 40, priority: 10 },
      newsletter: { enabled: null, share: null, priority: 20 },
    },
  });

  it("requires every field at workspace level", () => {
    const draft = draftFromFairness(view.fairness, false);
    expect(draft).toEqual({ enabled: "on", share: "40", priority: "10" });
    expect(
      buildFairnessBody({ workspaceId, draft: { ...draft, share: "" } }),
    ).toEqual({ ok: false, error: "Share and priority are required" });
    expect(
      buildFairnessBody({ workspaceId, draft: { ...draft, share: "101" } }),
    ).toEqual({ ok: false, error: "Share 1-100" });
    expect(buildFairnessBody({ workspaceId, draft })).toEqual({
      ok: true,
      body: { workspaceId, enabled: true, share: 40, priority: 10 },
    });
  });

  it("omits fields to inherit at newsletter level and keeps zero", () => {
    const draft = draftFromFairness(view.fairness, true);
    expect(draft).toEqual({ enabled: "inherit", share: "", priority: "20" });
    expect(buildFairnessBody({ workspaceId, newsletterId, draft })).toEqual({
      ok: true,
      body: {
        workspaceId,
        newsletterId,
        priority: 20,
      },
    });
    const zero = buildFairnessBody({
      workspaceId,
      newsletterId,
      draft: { enabled: "off", share: "", priority: "0" },
    });
    expect(zero).toEqual({
      ok: true,
      body: { workspaceId, newsletterId, enabled: false, priority: 0 },
    });
    expect(
      buildFairnessBody({
        workspaceId,
        newsletterId,
        draft: { ...draft, enabled: "off", priority: "101" },
      }),
    ).toEqual({ ok: false, error: "Priority 0-100" });
  });
});

describe("preview", () => {
  it("builds a request with optional fields and rejects bad input", () => {
    expect(
      buildPreviewBody({
        workspaceId,
        newsletterId,
        mailbox: " Reader@Example.com ",
        senderDomain: "",
      }),
    ).toEqual({
      ok: true,
      body: { workspaceId, newsletterId, mailbox: "Reader@Example.com" },
    });
    expect(
      buildPreviewBody({
        workspaceId,
        newsletterId,
        mailbox: "",
        senderDomain: "news.example.com",
      }),
    ).toEqual({
      ok: true,
      body: { workspaceId, newsletterId, senderDomain: "news.example.com" },
    });
    expect(
      buildPreviewBody({
        workspaceId,
        newsletterId,
        mailbox: "nope",
        senderDomain: "",
      }),
    ).toEqual({ ok: false, error: "Enter a valid mailbox" });
    expect(
      buildPreviewBody({
        workspaceId,
        newsletterId,
        mailbox: "",
        senderDomain: "a b",
      }),
    ).toEqual({ ok: false, error: "Enter a valid sender domain" });
  });

  it("labels availability and reasons", () => {
    expect(previewStatusLabel(true, null)).toBe("Available");
    expect(previewStatusLabel(false, "gate_closed")).toBe("Gate closed");
    expect(previewStatusLabel(false, "capacity")).toBe("At capacity");
    expect(previewStatusLabel(false, "sandbox")).toBe("Sandbox");
    expect(previewStatusLabel(false, "message_unsupported")).toBe(
      "Message unsupported",
    );
    expect(previewStatusLabel(false, "future_reason")).toBe("future_reason");
    expect(previewStatusLabel(false, null)).toBe("Unavailable");
  });

  it("parses ranked candidates", () => {
    const preview = parsePreview({
      contactRanked: true,
      candidates: [
        {
          rank: 1,
          accountName: null,
          lane: auto,
          tier: 0,
          weight: 1,
          available: false,
          reason: "attempt_limit",
        },
        { rank: 2, accountName: "Alpha", lane: { mode: "x" }, available: true },
      ],
    });
    expect(preview.contactRanked).toBe(true);
    expect(preview.candidates).toEqual([
      {
        rank: 1,
        accountName: "Unavailable account",
        lane: auto,
        tier: 0,
        weight: 1,
        status: "Attempt limit reached",
        until: null,
        capacity: [],
      },
    ]);
  });

  it("lists capacity scopes that have a reason", () => {
    const preview = parsePreview({
      candidates: [
        {
          rank: 1,
          accountName: "Alpha",
          lane: auto,
          available: false,
          reason: "capacity",
          capacity: [
            {
              kind: "ip",
              key: "ip-1",
              label: "192.0.2.1",
              window: "hourly",
              limit: 5,
              reserved: 5,
              remaining: 0,
              reason: "full",
            },
            {
              kind: "account",
              key: "",
              label: null,
              window: null,
              limit: 0,
              reserved: 0,
              remaining: 0,
              reason: "paused",
            },
            {
              kind: "domain",
              key: "example.com",
              label: null,
              window: "daily",
              limit: 9,
              reserved: 1,
              remaining: 8,
              reason: null,
            },
            { kind: "bogus", reason: "full" },
          ],
        },
        { rank: 2, accountName: "Beta", lane: auto, available: true },
      ],
    });
    expect(preview.candidates[0]?.status).toBe("At capacity");
    expect(capacityReasonText(preview.candidates[0]?.capacity ?? [])).toBe(
      "ip 192.0.2.1 hourly full, account paused",
    );
    expect(preview.candidates[1]?.capacity).toEqual([]);
    expect(capacityReasonText([])).toBe("");
  });

  it("carries the deferral end time", () => {
    const until = "2026-01-02T03:04:05.000Z";
    const preview = parsePreview({
      contactRanked: false,
      candidates: [
        {
          rank: 1,
          accountName: "Alpha",
          lane: auto,
          available: false,
          reason: "circuit_open",
          until,
        },
        {
          rank: 2,
          accountName: "Beta",
          lane: auto,
          available: false,
          reason: "deferred",
          until: null,
        },
      ],
    });
    expect(preview.candidates.map((item) => [item.status, item.until])).toEqual(
      [
        ["Circuit open", until],
        ["Deferred", null],
      ],
    );
  });

  it("labels every skip reason and no longer knows refused_by_send", () => {
    const labels = {
      attempt_limit: "Attempt limit reached",
      lane_unavailable: "Lane unavailable",
      truck_paused: "Paused",
      truck_draining: "Draining",
      truck_retired: "Retired",
      gate_closed: "Gate closed",
      readiness_stale: "Readiness stale",
      readiness_failed: "Not ready",
      sender_not_authorized: "Sender not authorized",
      deferred: "Deferred",
      suspended: "Suspended",
      circuit_open: "Circuit open",
      verification_failed: "Verification failed",
      capacity: "At capacity",
      domain_restricted: "Shared domain",
      trial_account: "Trial account",
    };
    for (const [reason, label] of Object.entries(labels))
      expect(previewStatusLabel(false, reason)).toBe(label);
    expect(previewStatusLabel(false, "refused_by_send")).toBe(
      "refused_by_send",
    );
  });
});

describe("breaker override", () => {
  const breaker = { faultThreshold: 4, cooldownSeconds: 90 };

  it("parses and drops non-numeric keys", () => {
    const view = parseRoutingView({
      publisher: {
        revision: 2,
        entries: [],
        breaker: { ...breaker, shortDeferSeconds: "x", extra: 1 },
      },
      newsletter: { revision: 1, entries: [], breaker: {} },
    });
    expect(view.publisher?.breaker).toEqual(breaker);
    expect(view.newsletter?.breaker).toBeNull();
  });

  it("sends the stored breaker back unchanged on save", () => {
    const stored = policy([entry(accountA, auto)], { breaker });
    const draft = draftFromPolicy(stored, [], false);
    const result = buildRoutingBody({ workspaceId, draft, inherited: [] });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.body.breaker).toEqual(breaker);
    const scoped = buildRoutingBody({
      workspaceId,
      newsletterId,
      draft: draftFromPolicy(stored, [], true),
      inherited: [],
    });
    expect(scoped).toMatchObject({ ok: true, body: { breaker } });
  });

  it("omits the breaker key when the policy has none", () => {
    for (const stored of [null, policy([entry(accountA, auto)])]) {
      const result = buildRoutingBody({
        workspaceId,
        draft: draftFromPolicy(stored, [], false),
        inherited: [],
      });
      expect(result).toMatchObject({ ok: true });
      if (result.ok) expect(result.body).not.toHaveProperty("breaker");
    }
  });
});
