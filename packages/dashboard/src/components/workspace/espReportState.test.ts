import {
  buildEspRows,
  buildLaneRows,
  buildScopeRows,
  capacityLabel,
  capacitySortValue,
  DEFAULT_PERIOD_DAYS,
  emailActivityHeading,
  ESP_COLUMNS,
  healthLabel,
  LANE_COLUMNS,
  parseCapacityScopeReports,
  parseTruckBreakdown,
  periodKeyPart,
  periodLabel,
  periodParams,
  sortEspRows,
  stateLabel,
  tableData,
} from "./espReportState";

const counts = (extra: Record<string, number> = {}) => ({
  attempts: 0,
  sends: 0,
  accepted: 0,
  refused: 0,
  deferred: 0,
  failedOver: 0,
  failed: 0,
  unknown: 0,
  delivered: 0,
  bounced: 0,
  dropped: 0,
  complained: 0,
  unsubscribed: 0,
  clicked: 0,
  opened: 0,
  ...extra,
});

const truck = (
  accountId: string,
  extra: Record<string, unknown> = {},
  numbers: Record<string, number> = {},
) => ({
  accountId,
  accountName: `Acct ${accountId}`,
  provider: "SendGrid",
  operatorState: "active",
  sandbox: false,
  trial: false,
  health: {
    state: "ok",
    deferUntil: null,
    openUntil: null,
    ready: true,
    readinessFresh: true,
  },
  capacity: {
    scope: { kind: "account", key: accountId },
    window: "hourly",
    limit: 100,
    reserved: 25,
    remaining: 75,
  },
  ...counts(numbers),
  lanes: [],
  ...extra,
});

function health(trucks: unknown[], observationsAvailable = true) {
  return {
    truckBreakdown: {
      observationsAvailable,
      totals: counts(),
      trucks,
      newsletters: [],
    },
  };
}

describe("parseTruckBreakdown", () => {
  it("returns null when the breakdown is absent", () => {
    expect(parseTruckBreakdown({})).toBeNull();
    expect(buildEspRows(null)).toEqual([]);
    expect(buildLaneRows(null)).toEqual([]);
  });

  it("keeps trucks with zero activity", () => {
    const parsed = parseTruckBreakdown(health([truck("a"), truck("b")]));
    expect(parsed?.trucks.map((item) => item.accountId)).toEqual(["a", "b"]);
    const built = buildEspRows(parsed);
    expect(built[0]?.display.accepted).toBe("0");
  });

  it("shows event columns as unknown when observations are unavailable", () => {
    const parsed = parseTruckBreakdown(
      health([truck("a", {}, { accepted: 3, delivered: 9 })], false),
    );
    const row = buildEspRows(parsed)[0];
    expect(row?.display.accepted).toBe("3");
    for (const key of [
      "delivered",
      "bounced",
      "complained",
      "unsubscribed",
      "opened",
      "clicked",
    ] as const) {
      expect(row?.display[key]).toBe("Unknown");
      expect(row?.sort[key]).toBeNull();
    }
  });

  it("keeps a missing count unknown rather than zero", () => {
    const item: Record<string, unknown> = { ...truck("a"), refused: undefined };
    const row = buildEspRows(parseTruckBreakdown(health([item])))[0];
    expect(row?.display.refused).toBe("Unknown");
    expect(row?.display.accepted).toBe("0");
  });

  it("shows observed opens per ESP account and keeps them unknown without a count", () => {
    const parsed = parseTruckBreakdown(
      health([
        truck("a", {}, { opened: 4 }),
        { ...truck("b"), opened: undefined },
      ]),
    );
    const built = buildEspRows(parsed);
    expect(built[0]?.display.opened).toBe("4");
    expect(built[0]?.sort.opened).toBe(4);
    expect(built[1]?.display.opened).toBe("Unknown");
    expect(ESP_COLUMNS.find((column) => column.key === "opened")?.label).toBe(
      "Observed opens",
    );
  });
});

describe("labels", () => {
  it("labels state, health and capacity", () => {
    expect(stateLabel({ operatorState: "paused", sandbox: true })).toBe(
      "Paused · Sandbox",
    );
    expect(stateLabel({ operatorState: "active", sandbox: false })).toBe(
      "Active",
    );
    expect(
      stateLabel({ operatorState: "active", sandbox: false, trial: true }),
    ).toBe("Active · Trial");
    expect(
      stateLabel({ operatorState: "paused", sandbox: true, trial: true }),
    ).toBe("Paused · Sandbox · Trial");
    expect(healthLabel(null)).toBe("Unknown");
    expect(
      healthLabel({
        state: "open",
        deferUntil: null,
        openUntil: null,
        ready: null,
        readinessFresh: false,
      }),
    ).toBe("Circuit open");
    expect(
      capacityLabel({
        scope: { kind: "domain", key: "a.example" },
        window: "daily",
        limit: 1000,
        reserved: 10,
        remaining: 990,
      }),
    ).toBe("10 / 1,000 daily · domain a.example");
    expect(capacityLabel(null)).toBe("Unknown");
    expect(
      capacityLabel({
        scope: null,
        window: "hourly",
        limit: 5,
        reserved: 0,
        remaining: 5,
      }),
    ).toBe("0 / 5 hourly");
  });

  it("sorts capacity by utilisation and unknown by null", () => {
    expect(capacitySortValue(null)).toBeNull();
    expect(
      capacitySortValue({
        scope: null,
        window: "hourly",
        limit: 0,
        reserved: 0,
        remaining: 0,
      }),
    ).toBe(1);
    expect(
      capacitySortValue({
        scope: null,
        window: "hourly",
        limit: 100,
        reserved: 25,
        remaining: 75,
      }),
    ).toBe(0.25);
  });
});

describe("sortEspRows", () => {
  const parsed = parseTruckBreakdown(
    health([
      truck("a", { capacity: null }, { accepted: 5 }),
      truck("b", {}, { accepted: 20 }),
      truck(
        "c",
        {
          health: null,
          capacity: {
            scope: null,
            window: "daily",
            limit: 10,
            reserved: 9,
            remaining: 1,
          },
        },
        { accepted: 0 },
      ),
    ]),
  );
  const built = buildEspRows(parsed);
  const ids = (key: Parameters<typeof sortEspRows>[1], dir: "asc" | "desc") =>
    sortEspRows(built, key, dir).map((item) => item.id);

  it("sorts numbers numerically in both directions", () => {
    expect(ids("accepted", "asc")).toEqual(["c", "a", "b"]);
    expect(ids("accepted", "desc")).toEqual(["b", "a", "c"]);
  });

  it("puts unknown capacity and health last in both directions", () => {
    expect(ids("capacity", "asc")).toEqual(["b", "c", "a"]);
    expect(ids("capacity", "desc")).toEqual(["c", "b", "a"]);
    expect(ids("health", "asc")).toEqual(["a", "b", "c"]);
    expect(ids("health", "desc")).toEqual(["a", "b", "c"]);
  });

  it("sorts text and does not mutate the input", () => {
    expect(ids("account", "desc")).toEqual(["c", "b", "a"]);
    expect(built.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("sorts unknown outcome numbers last when missing", () => {
    const sparse = buildEspRows(
      parseTruckBreakdown(
        health([
          { ...truck("a"), unknown: undefined },
          truck("b", {}, { unknown: 2 }),
        ]),
      ),
    );
    expect(
      sortEspRows(sparse, "unknownOutcome", "desc").map((i) => i.id),
    ).toEqual(["b", "a"]);
  });
});

describe("table data and lanes", () => {
  it("flattens display values with all columns", () => {
    const data = tableData(
      buildEspRows(parseTruckBreakdown(health([truck("a")]))),
    );
    expect(data[0]).toMatchObject({
      id: "a",
      account: "Acct a",
      state: "Active",
      health: "OK",
    });
    for (const column of ESP_COLUMNS)
      expect(data[0]).toHaveProperty(column.key);
  });

  it("lists only non-automatic lanes", () => {
    const parsed = parseTruckBreakdown(
      health([
        truck("a", {
          lanes: [
            { laneKey: "automatic", ...counts({ accepted: 1 }) },
            { laneKey: "pool:p1", ...counts({ accepted: 4 }) },
          ],
        }),
      ]),
    );
    const data = buildLaneRows(parsed);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      account: "Acct a",
      lane: "pool:p1",
      accepted: "4",
    });
    for (const column of LANE_COLUMNS)
      expect(data[0]).toHaveProperty(column.key);
  });

  it("names pool and ip lanes from the inventory and keeps unknown keys", () => {
    const parsed = parseTruckBreakdown(
      health([
        truck("a", {
          lanes: [
            { laneKey: "pool:P1", ...counts({ accepted: 1 }) },
            { laneKey: "ip:i1", ...counts({ accepted: 2 }) },
            { laneKey: "pool:gone", ...counts({ accepted: 3 }) },
          ],
        }),
      ]),
    );
    const data = buildLaneRows(parsed, {
      pools: [{ id: "p1", name: "Warm" }],
      ips: [{ id: "I1", address: "192.0.2.10" }],
    });
    expect(data.map((row) => row.lane)).toEqual([
      "IP - 192.0.2.10",
      "pool:gone",
      "Pool - Warm",
    ]);
  });
});

describe("capacity scopes", () => {
  const scopes = parseCapacityScopeReports({
    capacityScopes: [
      {
        accountId: "a",
        accountName: "Alpha",
        scopeKind: "domain",
        scopeKey: "a.example",
        status: "paused",
        windows: [
          { window: "hourly", limit: 10, reserved: 2, remaining: 8 },
          { window: "daily", limit: 100 },
        ],
      },
      {
        accountId: "a",
        accountName: "Alpha",
        scopeKind: "account",
        scopeKey: "",
        status: "active",
        windows: [],
      },
      { accountName: "bad" },
    ],
  });

  it("builds rows and keeps missing windows unknown", () => {
    const built = buildScopeRows(scopes);
    expect(built).toHaveLength(2);
    expect(built[0]).toMatchObject({
      kind: "Account",
      status: "Active",
      hourly: "Unknown",
      daily: "Unknown",
    });
    expect(built[1]).toMatchObject({
      kind: "Domain",
      key: "a.example",
      status: "Paused",
      hourly: "2 / 10",
      daily: "Unknown",
    });
  });

  it("produces no rows without a policy", () => {
    expect(buildScopeRows(parseCapacityScopeReports({}))).toEqual([]);
  });
});

describe("period", () => {
  const now = new Date("2026-03-31T12:00:00.000Z");

  it("omits params for the default window and keeps one key", () => {
    expect(periodParams(DEFAULT_PERIOD_DAYS, now)).toEqual({});
    expect(periodKeyPart(30)).toBe("");
    expect(periodKeyPart(7)).toBe("7d");
    expect(periodKeyPart(90)).toBe("90d");
  });

  it("maps a selection to start and end", () => {
    expect(periodParams(7, now)).toEqual({
      periodStart: "2026-03-24T12:00:00.000Z",
      periodEnd: "2026-03-31T12:00:00.000Z",
    });
  });

  it("labels the heading from the selection", () => {
    expect(periodLabel(90)).toBe("Last 90 days");
    expect(emailActivityHeading(30)).toBe("Email activity · last 30 days");
    expect(emailActivityHeading(7)).toBe("Email activity · last 7 days");
  });
});
