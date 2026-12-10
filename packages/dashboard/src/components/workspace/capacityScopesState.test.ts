import {
  addWarmupStep,
  buildCapacityBody,
  buildCapacityRows,
  buildWarmupSchedule,
  CapacityDraft,
  capacityLimitWarning,
  domainCapacityLabel,
  domainCapacitySortValue,
  draftFromScope,
  filterCapacityRows,
  findScope,
  newCapacityDraft,
  noCapacityFilters,
  parseCapacityScopes,
  parseLimit,
  parseScopePolicy,
  parseWarmupStart,
  removeWarmupStep,
  ScopePolicy,
  sortCapacityRows,
  updateWarmupStart,
  updateWarmupStep,
  usageLabel,
  validDomainKey,
  warmupInputValue,
  warmupLabel,
} from "./capacityScopesState";

const NOW = Date.parse("2026-12-10T00:00:00.000Z");

function raw(overrides: Record<string, unknown> = {}) {
  return {
    accountId: "acc-1",
    accountName: "Alpha",
    scopeKind: "account",
    scopeKey: "",
    status: "active",
    hourlyLimit: 10,
    dailyLimit: 100,
    warmupStartedAt: null,
    warmupSchedule: [],
    effective: { hourly: 10, daily: 100 },
    windows: [
      {
        window: "hourly",
        windowStart: "2026-12-10T00:00:00.000Z",
        limit: 10,
        reserved: 3,
        remaining: 7,
      },
      {
        window: "daily",
        windowStart: "2026-12-10T00:00:00.000Z",
        limit: 100,
        reserved: 40,
        remaining: 60,
      },
    ],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...overrides,
  };
}

function policy(overrides: Record<string, unknown> = {}): ScopePolicy {
  const parsed = parseScopePolicy(raw(overrides));
  if (!parsed) throw new Error("fixture rejected");
  return parsed;
}

describe("parsing", () => {
  it("parses a policy view", () => {
    const view = parseCapacityScopes({
      generatedAt: "2026-12-10T00:00:00.000Z",
      scopes: [
        raw(),
        raw({
          scopeKind: "domain",
          scopeKey: "Example.COM",
          warmupStartedAt: "2026-12-01T00:00:00.000Z",
          warmupSchedule: [{ afterDays: 0, hourlyLimit: 1, dailyLimit: 2 }],
        }),
      ],
    });
    expect(view.generatedAt).toBe("2026-12-10T00:00:00.000Z");
    expect(view.scopes).toHaveLength(2);
    expect(view.scopes[1]).toMatchObject({
      scopeKind: "domain",
      scopeKey: "example.com",
      warmupStartedAt: "2026-12-01T00:00:00.000Z",
      warmupSchedule: [{ afterDays: 0, hourlyLimit: 1, dailyLimit: 2 }],
    });
  });

  it("drops malformed rows and keeps valid ones", () => {
    const view = parseCapacityScopes({
      scopes: [
        null,
        "x",
        raw({ accountId: 5 }),
        raw({ scopeKind: "ip" }),
        raw({ status: "deleted" }),
        raw({ hourlyLimit: "10" }),
        raw({ dailyLimit: null }),
        raw({ scopeKind: "domain", scopeKey: "" }),
        raw({ accountId: "ok" }),
      ],
    });
    expect(view.scopes.map((item) => item.accountId)).toEqual(["ok"]);
    expect(parseCapacityScopes(undefined)).toEqual({
      generatedAt: null,
      scopes: [],
    });
  });

  it("forces an empty key for account scopes and falls back to limits", () => {
    const parsed = policy({ scopeKey: "stray", effective: undefined });
    expect(parsed.scopeKey).toBe("");
    expect(parsed.effective).toEqual({ hourly: 10, daily: 100 });
  });

  it("skips malformed windows and warm-up steps", () => {
    const parsed = policy({
      windows: [
        { window: "weekly", limit: 1, remaining: 1 },
        { window: "hourly", limit: 1 },
        { window: "daily", limit: 5, remaining: 5 },
      ],
      warmupSchedule: [
        { afterDays: 1, hourlyLimit: 1 },
        { afterDays: 2, hourlyLimit: 1, dailyLimit: 3 },
      ],
    });
    expect(parsed.windows).toEqual([
      {
        window: "daily",
        windowStart: null,
        limit: 5,
        reserved: 0,
        remaining: 5,
      },
    ]);
    expect(parsed.warmupSchedule).toEqual([
      { afterDays: 2, hourlyLimit: 1, dailyLimit: 3 },
    ]);
  });
});

describe("unknown, zero and paused", () => {
  it("keeps zero remaining distinct from a missing window", () => {
    const full = policy({
      windows: [{ window: "hourly", limit: 5, reserved: 5, remaining: 0 }],
    });
    expect(usageLabel(full, "hourly")).toBe("5 / 5");
    expect(usageLabel(full, "daily")).toBe("Unknown");
    expect(domainCapacitySortValue(full)).toBe(0);
  });

  it("reads no policy as Unknown and a paused policy as Paused", () => {
    expect(domainCapacityLabel(undefined)).toBe("Unknown");
    expect(domainCapacitySortValue(undefined)).toBeNull();
    const paused = policy({ status: "paused" });
    expect(domainCapacityLabel(paused)).toBe("Paused");
    expect(domainCapacitySortValue(paused)).toBe(0);
    expect(domainCapacityLabel(policy())).toBe("7 hourly, 60 daily");
    expect(domainCapacitySortValue(policy())).toBe(7);
    expect(domainCapacityLabel(policy({ windows: [] }))).toBe("Active");
    expect(domainCapacitySortValue(policy({ windows: [] }))).toBeNull();
  });

  it("labels warm-up stage", () => {
    expect(warmupLabel(policy(), NOW)).toBe("Off");
    const schedule = [
      { afterDays: 0, hourlyLimit: 1, dailyLimit: 2 },
      { afterDays: 5, hourlyLimit: 3, dailyLimit: 4 },
    ];
    const started = (iso: string) =>
      policy({ warmupStartedAt: iso, warmupSchedule: schedule });
    expect(warmupLabel(started("2026-12-09T00:00:00.000Z"), NOW)).toBe(
      "Stage 1 of 2",
    );
    expect(warmupLabel(started("2026-12-01T00:00:00.000Z"), NOW)).toBe(
      "Complete",
    );
    expect(warmupLabel(started("2026-12-20T00:00:00.000Z"), NOW)).toBe(
      "Stage 0 of 2",
    );
    expect(warmupLabel(policy({ warmupSchedule: schedule }), NOW)).toBe("Off");
  });
});

describe("rows", () => {
  const scopes = [
    policy({ scopeKind: "domain", scopeKey: "b.example.com" }),
    policy({
      scopeKind: "domain",
      scopeKey: "a.example.com",
      status: "paused",
      windows: [],
    }),
    policy(),
    policy({ accountId: "acc-2", accountName: "Beta" }),
  ];

  it("scopes rows to one account and finds policies by key", () => {
    const data = buildCapacityRows(scopes, "acc-1");
    expect(data.map((row) => row.scope)).toEqual([
      "Domain b.example.com",
      "Domain a.example.com",
      "Account",
    ]);
    expect(findScope(scopes, "acc-1", "domain", " A.Example.com. ")).toBe(
      scopes[1],
    );
    expect(findScope(scopes, "acc-1", "account", "ignored")).toBe(scopes[2]);
    expect(findScope(scopes, "acc-2", "domain", "a.example.com")).toBe(
      undefined,
    );
  });

  it("filters by search and status", () => {
    const data = buildCapacityRows(scopes, "acc-1");
    expect(
      filterCapacityRows(data, { ...noCapacityFilters, search: " A.EX" }).map(
        (row) => row.policy.scopeKey,
      ),
    ).toEqual(["a.example.com"]);
    expect(
      filterCapacityRows(data, { ...noCapacityFilters, status: "active" }),
    ).toHaveLength(2);
  });

  it("sorts with unknown last in both directions and keeps ties stable", () => {
    const data = buildCapacityRows(scopes, "acc-1");
    const keys = (
      key: Parameters<typeof sortCapacityRows>[1],
      direction: "asc" | "desc",
    ) =>
      sortCapacityRows(data, key, direction, NOW).map(
        (row) => row.policy.scopeKey || "account",
      );
    expect(keys("scope", "asc")).toEqual([
      "account",
      "a.example.com",
      "b.example.com",
    ]);
    expect(keys("scope", "desc")).toEqual([
      "b.example.com",
      "a.example.com",
      "account",
    ]);
    expect(keys("hourly", "asc")).toEqual([
      "b.example.com",
      "account",
      "a.example.com",
    ]);
    expect(keys("hourly", "desc")).toEqual([
      "b.example.com",
      "account",
      "a.example.com",
    ]);
    expect(keys("warmup", "asc")).toEqual([
      "b.example.com",
      "a.example.com",
      "account",
    ]);
    expect(keys("status", "asc")[0]).toBe("b.example.com");
  });
});

describe("request body", () => {
  const draft = (patch: Partial<CapacityDraft> = {}): CapacityDraft => ({
    ...newCapacityDraft("acc-1", "account"),
    hourlyLimit: "10",
    dailyLimit: "100",
    ...patch,
  });

  it("omits scopeKey for account and warm-up when untouched", () => {
    const result = buildCapacityBody({ workspaceId: "w", draft: draft() });
    expect(result).toEqual({
      ok: true,
      body: {
        workspaceId: "w",
        accountId: "acc-1",
        scopeKind: "account",
        status: "paused",
        hourlyLimit: 10,
        dailyLimit: 100,
      },
    });
    if (result.ok) {
      expect(Object.keys(result.body)).not.toContain("scopeKey");
      expect(Object.keys(result.body)).not.toContain("warmupStartedAt");
      expect(Object.keys(result.body)).not.toContain("warmupSchedule");
    }
  });

  it("sends a normalized domain key and never nulls other fields", () => {
    const result = buildCapacityBody({
      workspaceId: "w",
      draft: draft({
        scopeKind: "domain",
        scopeKey: " News.Example.COM. ",
        status: "active",
      }),
    });
    expect(result.ok && result.body.scopeKey).toBe("news.example.com");
    expect(result.ok && result.body.status).toBe("active");
    if (result.ok)
      expect(
        Object.values(result.body).filter((item) => item === null),
      ).toEqual([]);
  });

  it("clears warm-up with null and an empty list once touched", () => {
    const stored = draftFromScope(
      policy({
        warmupStartedAt: "2026-12-01T00:00:00.000Z",
        warmupSchedule: [{ afterDays: 0, hourlyLimit: 1, dailyLimit: 2 }],
      }),
    );
    const untouched = buildCapacityBody({ workspaceId: "w", draft: stored });
    expect(untouched.ok && "warmupSchedule" in untouched.body).toBe(false);
    let cleared = updateWarmupStart(stored, "");
    cleared = removeWarmupStep(cleared, "step-0");
    const result = buildCapacityBody({ workspaceId: "w", draft: cleared });
    expect(result.ok && result.body.warmupStartedAt).toBeNull();
    expect(result.ok && result.body.warmupSchedule).toEqual([]);
    expect(result.ok && "warmupStartedAt" in result.body).toBe(true);
  });

  it("sends warm-up start as ISO and steps as numbers", () => {
    let next = updateWarmupStart(draft(), "2026-12-01T08:30");
    next = addWarmupStep(next, "n1");
    next = updateWarmupStep(next, "n1", { hourlyLimit: "2", dailyLimit: "20" });
    next = addWarmupStep(next, "n2");
    next = updateWarmupStep(next, "n2", { hourlyLimit: "4", dailyLimit: "40" });
    const result = buildCapacityBody({ workspaceId: "w", draft: next });
    expect(result.ok && result.body.warmupStartedAt).toBe(
      "2026-12-01T08:30:00.000Z",
    );
    expect(result.ok && result.body.warmupSchedule).toEqual([
      { afterDays: 0, hourlyLimit: 2, dailyLimit: 20 },
      { afterDays: 1, hourlyLimit: 4, dailyLimit: 40 },
    ]);
  });

  it("rejects bad limits and domains", () => {
    for (const bad of ["", "0", "-1", "1.5", "abc", "2147483648", "1e3"])
      expect(
        buildCapacityBody({
          workspaceId: "w",
          draft: draft({ hourlyLimit: bad }),
        }).ok,
      ).toBe(false);
    expect(
      buildCapacityBody({ workspaceId: "w", draft: draft({ dailyLimit: "0" }) })
        .ok,
    ).toBe(false);
    for (const bad of ["", "localhost", "a b.com", "-a.com", "a@b.com"])
      expect(
        buildCapacityBody({
          workspaceId: "w",
          draft: draft({ scopeKind: "domain", scopeKey: bad }),
        }),
      ).toEqual({ ok: false, error: "Enter a valid domain" });
    expect(validDomainKey("Example.com.")).toBe(true);
    expect(parseLimit(" 12 ")).toBe(12);
    expect(parseLimit("2147483647")).toBe(2147483647);
  });

  it("rejects an invalid warm-up start", () => {
    for (const bad of ["tomorrow", "2026-02-31T00:00", "2026-12-01"])
      expect(
        buildCapacityBody({
          workspaceId: "w",
          draft: updateWarmupStart(draft(), bad),
        }),
      ).toEqual({ ok: false, error: "Enter a valid warm-up start" });
    expect(parseWarmupStart("2026-12-01T08:30")).toBe(
      "2026-12-01T08:30:00.000Z",
    );
    expect(warmupInputValue("2026-12-01T08:30:00.000Z")).toBe(
      "2026-12-01T08:30",
    );
    expect(warmupInputValue(null)).toBe("");
  });
});

describe("warm-up steps", () => {
  const step = (afterDays: string, hourlyLimit = "1", dailyLimit = "2") => ({
    id: afterDays,
    afterDays,
    hourlyLimit,
    dailyLimit,
  });

  it("accepts strictly ascending steps from zero", () => {
    expect(buildWarmupSchedule([step("0"), step("3"), step("10")])).toEqual({
      ok: true,
      body: [
        { afterDays: 0, hourlyLimit: 1, dailyLimit: 2 },
        { afterDays: 3, hourlyLimit: 1, dailyLimit: 2 },
        { afterDays: 10, hourlyLimit: 1, dailyLimit: 2 },
      ],
    });
    expect(buildWarmupSchedule([])).toEqual({ ok: true, body: [] });
  });

  it("rejects equal, descending, negative and fractional days", () => {
    const increase = { ok: false, error: "Step days must increase" };
    expect(buildWarmupSchedule([step("2"), step("2")])).toEqual(increase);
    expect(buildWarmupSchedule([step("3"), step("1")])).toEqual(increase);
    for (const bad of ["-1", "1.5", "", "x"])
      expect(buildWarmupSchedule([step(bad)]).ok).toBe(false);
  });

  it("requires positive integer limits", () => {
    for (const bad of ["0", "-3", "2.5", "", "x"]) {
      expect(buildWarmupSchedule([step("0", bad)]).ok).toBe(false);
      expect(buildWarmupSchedule([step("0", "1", bad)]).ok).toBe(false);
    }
  });

  it("caps the step count at 366", () => {
    const many = Array.from({ length: 367 }, (_, index) => step(String(index)));
    expect(buildWarmupSchedule(many).ok).toBe(false);
    expect(buildWarmupSchedule(many.slice(0, 366)).ok).toBe(true);
  });

  it("suggests the next day when adding a step", () => {
    const first = addWarmupStep(newCapacityDraft("a", "account"), "x");
    expect(first.steps[0]?.afterDays).toBe("0");
    expect(first.warmupDirty).toBe(true);
    const second = addWarmupStep(first, "y");
    expect(second.steps[1]?.afterDays).toBe("1");
  });
});

describe("limit warning", () => {
  const base = {
    ...newCapacityDraft("acc-1", "account"),
    hourlyLimit: "50",
    dailyLimit: "500",
  };

  it("warns when the daily limit is below the hourly limit and still builds the body", () => {
    const draft = { ...base, hourlyLimit: "150", dailyLimit: "50" };
    expect(capacityLimitWarning(draft)).toBe(
      "Daily limit is below the hourly limit, so the hourly limit never applies",
    );
    expect(buildCapacityBody({ workspaceId: "w", draft }).ok).toBe(true);
  });

  it("names the warm-up step whose daily limit is below its hourly limit", () => {
    const draft = {
      ...base,
      steps: [
        { id: "a", afterDays: "0", hourlyLimit: "10", dailyLimit: "100" },
        { id: "b", afterDays: "3", hourlyLimit: "40", dailyLimit: "30" },
      ],
    };
    expect(capacityLimitWarning(draft)).toBe(
      "Daily limit is below the hourly limit on warm-up day 3, so the hourly limit never applies",
    );
  });

  it("stays quiet for equal limits and incomplete input", () => {
    expect(capacityLimitWarning({ ...base, dailyLimit: "50" })).toBeNull();
    expect(capacityLimitWarning({ ...base, dailyLimit: "" })).toBeNull();
  });
});
