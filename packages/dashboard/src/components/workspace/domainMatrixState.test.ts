import {
  blockerLabel,
  cellStateColor,
  cellStateLabel,
  cellTitle,
  dmarcEntries,
  DomainMatrix,
  eligibleCount,
  emptyMatrixFilters,
  MatrixCell,
  MatrixDomain,
  newsletterSummary,
  parseDomainMatrix,
  providerOptions,
  selectMatrixDomains,
  SKIP_REASON_LABELS,
  skipReasonLabel,
  visibleTrucks,
} from "./domainMatrixState";

const raw = {
  generatedAt: "2026-01-01T00:00:00.000Z",
  trucks: [
    { accountId: "a", name: "Alpha", provider: "SendGrid", sandbox: false },
    { accountId: "b", name: "Beta", provider: "Telnyx", sandbox: true },
    { accountId: "", name: "Bad" },
  ],
  domains: [
    {
      domain: "b.example",
      newsletters: [
        { newsletterId: "n1", name: "One", sends: 4, lastSendAt: null },
        { newsletterId: "n2", name: "Two", sends: 1 },
        { newsletterId: "n3", name: "Three", sends: 1 },
        { newsletterId: "n4", name: "Four", sends: 1 },
        { name: "no id" },
      ],
      dmarc: [
        { accountId: "a", policy: "reject", pct: 100, status: "pass" },
        { accountId: "b", policy: null, pct: null, status: null },
      ],
      cells: [
        {
          accountId: "b",
          state: "weird",
          eligible: false,
          blocker: "domain_restricted",
        },
        {
          accountId: "a",
          state: "verified",
          authorizedBy: "domain",
          checkedAt: "2026-01-01T00:00:00.000Z",
          eligible: true,
          blocker: null,
        },
      ],
    },
    {
      domain: "a.example",
      newsletters: [],
      dmarc: [],
      cells: [
        {
          accountId: "a",
          state: "missing",
          eligible: false,
          blocker: "sandbox",
        },
        { accountId: "b", state: "verified", eligible: true, blocker: null },
      ],
    },
    {
      domain: "c.example",
      newsletters: [],
      dmarc: [],
      cells: [{ accountId: "a", state: "pending" }],
    },
    { domain: "" },
  ],
};

const matrix: DomainMatrix = parseDomainMatrix(raw);
const names = (items: { domain: string }[]) => items.map((item) => item.domain);

function domainAt(index: number): MatrixDomain {
  const item = matrix.domains[index];
  if (!item) throw new Error("missing domain");
  return item;
}

function cellAt(domain: number, cell: number): MatrixCell {
  const item = domainAt(domain).cells[cell];
  if (!item) throw new Error("missing cell");
  return item;
}

describe("parseDomainMatrix", () => {
  it("drops rows without ids and aligns cells to trucks", () => {
    expect(matrix.trucks.map((truck) => truck.accountId)).toEqual(["a", "b"]);
    expect(names(matrix.domains)).toEqual([
      "b.example",
      "a.example",
      "c.example",
    ]);
    const first = matrix.domains[0];
    expect(first?.cells.map((cell) => cell.accountId)).toEqual(["a", "b"]);
    expect(first?.cells[0]).toMatchObject({
      state: "verified",
      authorizedBy: "domain",
      eligible: true,
    });
    expect(first?.newsletters).toHaveLength(4);
  });

  it("keeps unknown values unknown", () => {
    const cells = matrix.domains[0]?.cells;
    expect(cells?.[1]?.state).toBeNull();
    const missing = matrix.domains[2]?.cells[1];
    expect(missing).toMatchObject({
      state: null,
      eligible: null,
      checkedAt: null,
    });
    expect(matrix.domains[0]?.newsletters[1]?.lastSendAt).toBeNull();
    expect(parseDomainMatrix(null)).toEqual({
      generatedAt: null,
      trucks: [],
      domains: [],
    });
  });
});

describe("trial trucks", () => {
  it("reads the trial flag and defaults it to false", () => {
    const parsed = parseDomainMatrix({
      trucks: [
        { accountId: "t", name: "Trial", provider: "Telnyx", trial: true },
        { accountId: "u", name: "Plain", provider: "Telnyx" },
      ],
      domains: [],
    });
    expect(parsed.trucks.map((item) => item.trial)).toEqual([true, false]);
  });
});

describe("labels", () => {
  it("maps every skip reason to a short label", () => {
    expect(skipReasonLabel("sandbox")).toBe("Sandbox");
    expect(skipReasonLabel("truck_paused")).toBe("Paused");
    expect(skipReasonLabel("truck_draining")).toBe("Draining");
    expect(skipReasonLabel("truck_retired")).toBe("Retired");
    expect(skipReasonLabel("gate_closed")).toBe("Sends off");
    expect(skipReasonLabel("readiness_stale")).toBe("Check overdue");
    expect(skipReasonLabel("readiness_failed")).toBe("Not ready");
    expect(skipReasonLabel("sender_not_authorized")).toBe("Not authorized");
    expect(skipReasonLabel("circuit_open")).toBe("Circuit open");
    expect(skipReasonLabel("domain_restricted")).toBe("Shared domain");
    expect(skipReasonLabel("trial_account")).toBe("Trial account");
    expect(skipReasonLabel("future_reason")).toBe("future reason");
    expect(skipReasonLabel(null)).toBe("");
    for (const reason of [
      "attempt_limit",
      "lane_unavailable",
      "deferred",
      "suspended",
      "verification_failed",
      "message_unsupported",
      "capacity",
    ])
      expect(SKIP_REASON_LABELS[reason]).toBeTruthy();
  });

  it("labels cell states", () => {
    expect(cellStateLabel("not_applicable")).toBe("N/A");
    expect(cellStateLabel(null)).toBe("Unknown");
    expect(cellStateColor("verified")).toBe("success");
    expect(cellStateColor("failed")).toBe("error");
    expect(cellStateColor(null)).toBe("default");
  });

  it("describes a cell and its blocker", () => {
    const verified = cellAt(0, 0);
    const restricted = cellAt(0, 1);
    expect(blockerLabel(restricted)).toBe("Shared domain");
    expect(blockerLabel(verified)).toBe("");
    expect(cellTitle(verified)).toBe(
      "Verified · Domain authorized · Checked 2026-01-01T00:00:00.000Z",
    );
    expect(cellTitle(restricted)).toBe("Unknown · Not checked · Shared domain");
    expect(blockerLabel(cellAt(2, 1))).toBe("");
  });
});

describe("selectMatrixDomains", () => {
  it("sorts by domain in both directions", () => {
    expect(
      names(selectMatrixDomains(matrix, emptyMatrixFilters, "domain", "asc")),
    ).toEqual(["a.example", "b.example", "c.example"]);
    expect(
      names(selectMatrixDomains(matrix, emptyMatrixFilters, "domain", "desc")),
    ).toEqual(["c.example", "b.example", "a.example"]);
  });

  it("sorts by eligible trucks with unknown last in both directions", () => {
    expect(
      names(selectMatrixDomains(matrix, emptyMatrixFilters, "eligible", "asc")),
    ).toEqual(["a.example", "b.example", "c.example"]);
    expect(
      names(
        selectMatrixDomains(matrix, emptyMatrixFilters, "eligible", "desc"),
      ),
    ).toEqual(["a.example", "b.example", "c.example"]);
    const two = parseDomainMatrix({
      trucks: [{ accountId: "a" }, { accountId: "b" }],
      domains: [
        { domain: "none", cells: [{ accountId: "a", eligible: false }] },
        {
          domain: "both",
          cells: [
            { accountId: "a", eligible: true },
            { accountId: "b", eligible: true },
          ],
        },
        { domain: "unknown", cells: [] },
        { domain: "one", cells: [{ accountId: "a", eligible: true }] },
      ],
    });
    expect(
      names(selectMatrixDomains(two, emptyMatrixFilters, "eligible", "asc")),
    ).toEqual(["none", "one", "both", "unknown"]);
    expect(
      names(selectMatrixDomains(two, emptyMatrixFilters, "eligible", "desc")),
    ).toEqual(["both", "one", "none", "unknown"]);
  });

  it("searches by domain and filters by provider", () => {
    expect(
      names(
        selectMatrixDomains(
          matrix,
          { search: " B.EX", provider: "" },
          "domain",
          "asc",
        ),
      ),
    ).toEqual(["b.example"]);
    const telnyxOnly = { search: "", provider: "Telnyx" };
    expect(
      names(selectMatrixDomains(matrix, telnyxOnly, "eligible", "desc")),
    ).toEqual(["a.example", "b.example", "c.example"]);
    expect(
      selectMatrixDomains(matrix, telnyxOnly, "eligible", "desc").length,
    ).toBe(3);
  });

  it("counts eligible cells and keeps unknown distinct from zero", () => {
    const [first, second, third] = matrix.domains;
    expect(eligibleCount(first?.cells ?? [])).toBe(1);
    expect(eligibleCount(second?.cells ?? [])).toBe(1);
    expect(eligibleCount([])).toBeNull();
    expect(
      eligibleCount(
        third?.cells.filter((cell) => cell.accountId === "b") ?? [],
      ),
    ).toBeNull();
    expect(eligibleCount(second?.cells.slice(0, 1) ?? [])).toBe(0);
  });
});

describe("providers", () => {
  it("derives options and visible trucks", () => {
    expect(providerOptions(matrix.trucks)).toEqual(["SendGrid", "Telnyx"]);
    expect(
      visibleTrucks(matrix.trucks, "Telnyx").map((t) => t.accountId),
    ).toEqual(["b"]);
    expect(visibleTrucks(matrix.trucks, "")).toHaveLength(2);
  });
});

describe("row text", () => {
  it("shows at most three newsletters then a count", () => {
    const summary = newsletterSummary(matrix.domains[0]?.newsletters ?? []);
    expect(summary.shown.map((item) => item.name)).toEqual([
      "One",
      "Two",
      "Three",
    ]);
    expect(summary.more).toBe(1);
    expect(newsletterSummary([])).toEqual({ shown: [], more: 0 });
  });

  it("lists dmarc only for trucks that report one", () => {
    expect(dmarcEntries(domainAt(0), matrix.trucks)).toEqual([
      { accountId: "a", name: "Alpha", label: "reject 100% pass" },
    ]);
    expect(dmarcEntries(domainAt(1), matrix.trucks)).toEqual([]);
  });
});
