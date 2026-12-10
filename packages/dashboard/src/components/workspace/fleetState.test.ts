import {
  availableActions,
  buildAccountStateBody,
  buildFleetRows,
  buildFleetStateBody,
  capacityLabel,
  degradedScopeCount,
  filterFleetRows,
  noFilters,
  parseFleet,
  providerOptions,
  readinessLabel,
  sortFleetRows,
  stateChip,
} from "./fleetState";

const scope = (health: string, extra: Record<string, unknown> = {}) => ({
  kind: "account",
  key: "a",
  health,
  since: "2026-01-01T00:00:00.000Z",
  deferUntil: null,
  openUntil: null,
  ...extra,
});

function truck(id: string, extra: Record<string, unknown> = {}) {
  return {
    accountId: id,
    name: `Truck ${id}`,
    provider: "SendGrid",
    operatorState: "active",
    pausedByFleet: false,
    readiness: { ready: true, fresh: true, findings: [], inspectedAt: null },
    health: scope("ok"),
    scopes: [],
    capacity: { window: "daily", limit: 100, reserved: 10, remaining: 90 },
    sent24h: 5,
    refused24h: 1,
    lastAcceptedAt: "2026-01-02T00:00:00.000Z",
    ...extra,
  };
}

const accounts = [
  { id: "a", name: "Alpha", provider: "SendGrid" },
  { id: "b", name: "beta", provider: "Other" },
  { id: "c", name: "Gamma", provider: "SendGrid" },
];

const fleet = parseFleet({
  generatedAt: "2026-01-03T00:00:00.000Z",
  trucks: [
    truck("a", { capacity: null, sent24h: 9 }),
    truck("b", {
      operatorState: "paused",
      pausedByFleet: true,
      capacity: { window: "hourly", limit: 10, reserved: 9, remaining: 0 },
      lastAcceptedAt: null,
      health: scope("open", {
        deferUntil: "2026-01-04T00:00:00.000Z",
      }),
      scopes: [
        { ...scope("degraded"), kind: "domain", key: "x.test" },
        { ...scope("ok"), kind: "domain", key: "y.test" },
      ],
    }),
    truck("c", {
      readiness: { ready: null, fresh: false, findings: [], inspectedAt: null },
      sent24h: 2,
    }),
    { accountId: 5 },
  ],
});

describe("parseFleet", () => {
  it("parses trucks, drops malformed rows and tolerates empty data", () => {
    expect(fleet.trucks.map((item) => item.accountId)).toEqual(["a", "b", "c"]);
    expect(fleet.trucks[1]).toMatchObject({
      state: "paused",
      pausedByFleet: true,
    });
    expect(parseFleet(null)).toEqual({ generatedAt: null, trucks: [] });
  });

  it("carries sandbox and defaults it to false", () => {
    const parsed = parseFleet({
      trucks: [truck("a", { sandbox: true }), truck("b")],
    });
    expect(parsed.trucks.map((item) => item.sandbox)).toEqual([true, false]);
    const merged = buildFleetRows(
      [
        { id: "a", name: "A", provider: "Telnyx" },
        { id: "b", name: "B", provider: "SendGrid" },
        { id: "c", name: "C", provider: "Telnyx", sandboxMode: true },
      ],
      parsed,
      null,
    );
    expect(merged.map((row) => row.sandbox)).toEqual([true, false, true]);
  });

  it("carries the trial flag from the fleet or the account and defaults it to false", () => {
    const parsed = parseFleet({
      trucks: [truck("a", { trial: true }), truck("b")],
    });
    expect(parsed.trucks.map((item) => item.trial)).toEqual([true, false]);
    const merged = buildFleetRows(
      [
        { id: "a", name: "A", provider: "Telnyx" },
        { id: "b", name: "B", provider: "SendGrid" },
        { id: "c", name: "C", provider: "Telnyx", trialAccount: true },
      ],
      parsed,
      null,
    );
    expect(merged.map((row) => row.trial)).toEqual([true, false, true]);
  });

  it("keeps unknown capacity distinct from zero remaining", () => {
    expect(fleet.trucks[0]?.capacity).toBeNull();
    expect(fleet.trucks[1]?.capacity?.remaining).toBe(0);
    expect(capacityLabel(fleet.trucks[0]?.capacity ?? null)).toBe("Unknown");
    expect(capacityLabel(fleet.trucks[1]?.capacity ?? null)).toBe(
      "0 / 10 hourly",
    );
  });

  it("names the tightest capacity scope", () => {
    const parsed = parseFleet({
      trucks: [
        truck("a", {
          capacity: {
            window: "hourly",
            limit: 5,
            reserved: 2,
            remaining: 3,
            scope: { kind: "account", key: "" },
          },
        }),
        truck("b", {
          capacity: {
            window: "daily",
            limit: 5,
            reserved: 5,
            remaining: 0,
            scope: { kind: "domain", key: "example.com" },
          },
        }),
        truck("c", {
          capacity: {
            window: "hourly",
            limit: 5,
            reserved: 0,
            remaining: 5,
            scope: { kind: "ip", key: "192.0.2.1" },
          },
        }),
        truck("d", {
          capacity: {
            window: "hourly",
            limit: 5,
            reserved: 0,
            remaining: 5,
            scope: { kind: "bogus", key: "x" },
          },
        }),
      ],
    });
    const labels = parsed.trucks.map((item) => capacityLabel(item.capacity));
    expect(labels).toEqual([
      "3 / 5 hourly, account",
      "0 / 5 daily, domain example.com",
      "5 / 5 hourly, ip 192.0.2.1",
      "5 / 5 hourly",
    ]);
    expect(parsed.trucks[3]?.capacity?.scope).toBeNull();
    expect(parsed.trucks[0]?.capacity?.scope).toEqual({
      kind: "account",
      key: "",
    });
  });
});

describe("labels", () => {
  it("separates unknown, stale, failed and ready readiness", () => {
    const base = fleet.trucks[0]!;
    const withReadiness = (ready: boolean | null, fresh: boolean) => ({
      ...base,
      readiness: { ready, fresh, inspectedAt: null },
    });
    expect(readinessLabel(withReadiness(null, false))).toBe("Unknown");
    expect(readinessLabel(withReadiness(true, false))).toBe("Stale");
    expect(readinessLabel(withReadiness(false, true))).toBe("Not ready");
    expect(readinessLabel(withReadiness(true, true))).toBe("Ready");
  });

  it("counts non-ok domain scopes", () => {
    expect(degradedScopeCount(fleet.trucks[1]!)).toBe(1);
    expect(degradedScopeCount(fleet.trucks[0]!)).toBe(0);
  });

  it("offers every action except the current state", () => {
    expect(availableActions("active")).toEqual(["pause", "drain", "retire"]);
    expect(availableActions("paused")).toEqual(["resume", "drain", "retire"]);
  });

  it("labels the state chip and marks a fleet pause", () => {
    const base = fleet.trucks[0]!;
    expect(stateChip(base)).toEqual({ label: "Active", fleetPause: null });
    expect(
      stateChip({ ...base, state: "paused", pausedByFleet: true }),
    ).toEqual({ label: "Paused", fleetPause: "Fleet pause" });
    expect(stateChip({ ...base, state: "paused" })).toEqual({
      label: "Paused",
      fleetPause: null,
    });
    expect(stateChip({ ...base, state: "draining" }).label).toBe("Draining");
    expect(stateChip({ ...base, state: "retired" }).label).toBe("Retired");
  });
});

describe("rows", () => {
  it("merges trucks into accounts and keeps the unrouted row", () => {
    const merged = buildFleetRows(accounts, fleet, 4);
    expect(merged.map((row) => row.id)).toEqual(["a", "b", "c", "unrouted"]);
    expect(merged[0]?.truck?.accountId).toBe("a");
    expect(buildFleetRows(accounts, undefined, null)[0]?.truck).toBeNull();
    expect(buildFleetRows(accounts, fleet, 0)).toHaveLength(3);
  });

  it("filters by search, provider and state", () => {
    const merged = buildFleetRows(accounts, fleet, 4);
    const ids = (filters: Partial<typeof noFilters>) =>
      filterFleetRows(merged, { ...noFilters, ...filters }).map(
        (row) => row.id,
      );
    expect(ids({})).toEqual(["a", "b", "c", "unrouted"]);
    expect(ids({ search: "BET" })).toEqual(["b"]);
    expect(ids({ provider: "SendGrid" })).toEqual(["a", "c"]);
    expect(ids({ state: "paused" })).toEqual(["b"]);
    expect(providerOptions(merged)).toEqual(["Other", "SendGrid"]);
  });

  it("sorts with unknown values last in both directions", () => {
    const merged = buildFleetRows(accounts, fleet, 4);
    const ids = (
      key: Parameters<typeof sortFleetRows>[1],
      dir: "asc" | "desc",
    ) => sortFleetRows(merged, key, dir).map((row) => row.id);
    expect(ids("name", "asc")).toEqual(["a", "b", "c", "unrouted"]);
    expect(ids("name", "desc")).toEqual(["c", "b", "a", "unrouted"]);
    expect(ids("capacity", "asc")).toEqual(["b", "c", "a", "unrouted"]);
    expect(ids("capacity", "desc")).toEqual(["c", "b", "a", "unrouted"]);
    expect(ids("sent", "desc")).toEqual(["a", "b", "c", "unrouted"]);
    expect(ids("accepted", "asc")).toEqual(["a", "c", "b", "unrouted"]);
    expect(ids("accepted", "desc")).toEqual(["a", "c", "b", "unrouted"]);
    expect(ids("deferred", "desc")).toEqual(["b", "a", "c", "unrouted"]);
    expect(ids("readiness", "asc")).toEqual(["a", "b", "c", "unrouted"]);
    expect(ids("readiness", "desc")).toEqual(["a", "b", "c", "unrouted"]);
  });
});

describe("bodies", () => {
  it("builds account state bodies with an optional trimmed reason", () => {
    expect(
      buildAccountStateBody({
        workspaceId: "w",
        accountId: "a",
        action: "pause",
        reason: "  ",
      }),
    ).toEqual({ workspaceId: "w", accountId: "a", state: "paused" });
    expect(
      buildAccountStateBody({
        workspaceId: "w",
        accountId: "a",
        action: "resume",
        reason: " ok ",
      }),
    ).toEqual({
      workspaceId: "w",
      accountId: "a",
      state: "active",
      reason: "ok",
    });
    const long = buildAccountStateBody({
      workspaceId: "w",
      accountId: "a",
      action: "retire",
      reason: "x".repeat(300),
    });
    expect(long.reason).toHaveLength(200);
  });

  it("builds fleet bodies", () => {
    expect(
      buildFleetStateBody({
        workspaceId: "w",
        action: "pause_all",
        reason: "",
      }),
    ).toEqual({ workspaceId: "w", action: "pause_all" });
    expect(
      buildFleetStateBody({
        workspaceId: "w",
        action: "resume_all",
        reason: "r",
      }),
    ).toEqual({ workspaceId: "w", action: "resume_all", reason: "r" });
  });
});

describe("parseFleet webhook fields", () => {
  it("carries webhook mode, sync and readiness warnings with safe defaults", () => {
    const parsed = parseFleet({
      trucks: [
        truck("a", {
          webhookMode: "automatic",
          allowProviderWrites: true,
          webhookSync: {
            state: "failed",
            at: "2026-01-01T00:00:00.000Z",
            code: "x",
          },
          readiness: {
            ready: true,
            fresh: true,
            inspectedAt: null,
            warnings: ["duplicate_telnyx_receiver", 4],
          },
        }),
        truck("b"),
      ],
    });
    expect(parsed.trucks[0]).toMatchObject({
      webhookMode: "automatic",
      allowProviderWrites: true,
      webhookSync: { state: "failed", code: "x" },
      warnings: ["duplicate_telnyx_receiver"],
    });
    expect(parsed.trucks[1]).toMatchObject({
      webhookMode: "manual",
      allowProviderWrites: false,
      webhookSync: null,
      warnings: [],
    });
  });
});
