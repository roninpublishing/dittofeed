import { createHash, randomUUID } from "crypto";

import {
  EffectiveEntry,
  laneKey,
  pinLevel,
  PolicyEntry,
  PolicyLevel,
  rankEntries,
  resolvePolicy,
  ROUTING_DEFAULTS,
  RoutingLane,
} from "./policy";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const POOL = "00000000-0000-4000-8000-0000000000a1";
const IP = "00000000-0000-4000-8000-0000000000b1";
const PUBLISHER = "00000000-0000-4000-8000-0000000000ff";
const AUTO: RoutingLane = { mode: "automatic" };

function entry(
  accountId: string,
  fields: Partial<PolicyEntry> = {},
): PolicyEntry {
  return {
    accountId,
    lane: AUTO,
    tier: null,
    weight: null,
    state: "include",
    ...fields,
  };
}
function level(
  entries: PolicyEntry[],
  rest: Partial<PolicyLevel> = {},
): PolicyLevel {
  return {
    replaceInherited: false,
    stickiness: null,
    maxTruckAttempts: null,
    entries,
    ...rest,
  };
}
function summary(levels: PolicyLevel[]) {
  return resolvePolicy(levels)
    .entries.map((value) => [
      value.accountId,
      value.laneKey,
      value.tier,
      value.weight,
    ])
    .sort();
}
function effective(
  accountId: string,
  weight = 1,
  tier = 0,
  lane: RoutingLane = AUTO,
): EffectiveEntry {
  return { accountId, lane, laneKey: laneKey(lane), tier, weight, sources: [] };
}
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function top(entries: EffectiveEntry[], mailboxHash: string) {
  return rankEntries(entries, {
    publisherId: PUBLISHER,
    mailboxHash,
    stickiness: "contact",
  })[0]!.accountId;
}

describe("routing policy resolution", () => {
  const publisherLevel = level([
    entry(A, { tier: 0, weight: 2 }),
    entry(B, { tier: 1 }),
    entry(C),
  ]);

  it("uses the publisher default when a newsletter has no override", () => {
    expect(summary([publisherLevel])).toEqual([
      [A, "automatic", 0, 2],
      [B, "automatic", 1, 1],
      [C, "automatic", 0, 1],
    ]);
    expect(resolvePolicy([publisherLevel])).toMatchObject({
      stickiness: ROUTING_DEFAULTS.stickiness,
      maxTruckAttempts: ROUTING_DEFAULTS.maxTruckAttempts,
    });
  });

  it("lets a newsletter exclude an inherited entry", () => {
    expect(
      summary([publisherLevel, level([entry(B, { state: "exclude" })])]).map(
        ([account]) => account,
      ),
    ).toEqual([A, C]);
  });

  it("overrides only the fields the newsletter sets", () => {
    expect(
      summary([publisherLevel, level([entry(A, { weight: 3 })])]),
    ).toContainEqual([A, "automatic", 0, 3]);
    expect(
      summary([publisherLevel, level([entry(B, { tier: 0 })])]),
    ).toContainEqual([B, "automatic", 0, 1]);
  });

  it("replaces everything inherited and may add entries", () => {
    expect(
      summary([
        publisherLevel,
        level([entry(C, { tier: 2 })], { replaceInherited: true }),
      ]),
    ).toEqual([[C, "automatic", 2, 1]]);
  });

  it("lets a send pin win over both levels with one attempt", () => {
    const resolved = resolvePolicy([
      publisherLevel,
      level([entry(B, { weight: 9 })]),
      pinLevel({ accountId: C, mode: "pool", poolId: POOL }),
    ]);
    expect(resolved.entries).toHaveLength(1);
    expect(resolved.entries[0]).toMatchObject({
      accountId: C,
      laneKey: `pool:${POOL}`,
      sources: ["pin"],
    });
    expect(resolved.maxTruckAttempts).toBe(1);
  });

  it("keeps one account in several lanes as separate entries with their own tier and weight", () => {
    const levels = [
      level([
        entry(A, { lane: { mode: "pool", poolId: POOL }, tier: 0, weight: 4 }),
        entry(A, { lane: { mode: "ip", ipId: IP }, tier: 1 }),
        entry(A, { lane: AUTO, tier: 2 }),
      ]),
    ];
    expect(summary(levels)).toEqual([
      [A, "automatic", 2, 1],
      [A, `ip:${IP}`, 1, 1],
      [A, `pool:${POOL}`, 0, 4],
    ]);
    // lane exclusion
    expect(
      summary([
        ...levels,
        level([entry(A, { lane: { mode: "ip", ipId: IP }, state: "exclude" })]),
      ]).map(([, lane]) => lane),
    ).toEqual(["automatic", `pool:${POOL}`]);
  });

  it("resolves scalars from the narrowest level that sets them", () => {
    const resolved = resolvePolicy([
      level([entry(A)], { stickiness: "none", maxTruckAttempts: 2 }),
      level([], { maxTruckAttempts: 5 }),
    ]);
    expect(resolved).toMatchObject({ stickiness: "none", maxTruckAttempts: 5 });
  });

  it("returns no entries for an empty hierarchy", () => {
    expect(resolvePolicy([]).entries).toEqual([]);
    expect(
      resolvePolicy([level([], { replaceInherited: true })]).entries,
    ).toEqual([]);
  });
});

describe("rendezvous ranking", () => {
  const contacts = Array.from({ length: 6000 }, (_, index) =>
    hash(`reader-${index}@example.com`),
  );

  it("splits contacts in proportion to weight within a tier", () => {
    const entries = [effective(A, 3), effective(B, 1)];
    const wins = contacts.filter(
      (mailbox) => top(entries, mailbox) === A,
    ).length;
    expect(wins / contacts.length).toBeGreaterThan(0.72);
    expect(wins / contacts.length).toBeLessThan(0.78);
  });

  it("always ranks a lower tier first, whatever the weights", () => {
    const entries = [
      effective(A, 1000, 1),
      effective(B, 1, 0),
      effective(C, 1, 1),
    ];
    for (const mailbox of contacts.slice(0, 200)) {
      const ranked = rankEntries(entries, {
        publisherId: PUBLISHER,
        mailboxHash: mailbox,
        stickiness: "contact",
      });
      expect(ranked[0]!.accountId).toBe(B);
    }
  });

  it("moves only the removed entry's contacts when an entry leaves", () => {
    const three = [effective(A), effective(B), effective(C)];
    const two = [effective(A), effective(B)];
    for (const mailbox of contacts) {
      const before = top(three, mailbox);
      if (before !== C) expect(top(two, mailbox)).toBe(before);
    }
  });

  it("spreads the contacts of a lost entry over the survivors", () => {
    const before = [effective(A), effective(B), effective(C)];
    const survivors = [effective(B), effective(C)];
    const orphans = contacts.filter((mailbox) => top(before, mailbox) === A);
    const moved = orphans.filter(
      (mailbox) => top(survivors, mailbox) === B,
    ).length;
    expect(orphans.length).toBeGreaterThan(1500);
    expect(moved / orphans.length).toBeGreaterThan(0.45);
    expect(moved / orphans.length).toBeLessThan(0.55);
  });

  it("gives a contact the same truck wherever the eligible sets overlap, and is deterministic", () => {
    const wide = [effective(A), effective(B), effective(C)];
    const narrow = [effective(A), effective(B)];
    for (const mailbox of contacts.slice(0, 500)) {
      const ranked = rankEntries(wide, {
        publisherId: PUBLISHER,
        mailboxHash: mailbox,
        stickiness: "contact",
      }).map((value) => value.accountId);
      expect(
        rankEntries([...wide].reverse(), {
          publisherId: PUBLISHER,
          mailboxHash: mailbox,
          stickiness: "contact",
        }).map((value) => value.accountId),
      ).toEqual(ranked);
      const inNarrow = ranked.filter((id) => id !== C)[0];
      expect(top(narrow, mailbox)).toBe(inNarrow);
    }
  });

  it("ranks per publisher: the same mailbox may land elsewhere for another publisher", () => {
    const entries = [effective(A), effective(B), effective(C)];
    const other = randomUUID();
    const differing = contacts.slice(0, 600).filter(
      (mailbox) =>
        top(entries, mailbox) !==
        rankEntries(entries, {
          publisherId: other,
          mailboxHash: mailbox,
          stickiness: "contact",
        })[0]!.accountId,
    ).length;
    expect(differing).toBeGreaterThan(200);
  });

  it("keys on the send instead of the contact when stickiness is none", () => {
    const entries = [effective(A), effective(B), effective(C)];
    const mailboxHash = contacts[0]!;
    const winners = new Set(
      Array.from(
        { length: 60 },
        (_, index) =>
          rankEntries(entries, {
            publisherId: PUBLISHER,
            mailboxHash,
            sendId: `send-${index}`,
            stickiness: "none",
          })[0]!.accountId,
      ),
    );
    expect(winners.size).toBeGreaterThan(1);
    const sticky = new Set(
      Array.from(
        { length: 60 },
        (_, index) =>
          rankEntries(entries, {
            publisherId: PUBLISHER,
            mailboxHash,
            sendId: `send-${index}`,
            stickiness: "contact",
          })[0]!.accountId,
      ),
    );
    expect(sticky.size).toBe(1);
  });

  it("orders two lanes of one account by their own tier", () => {
    const entries = [
      effective(A, 1, 1, { mode: "ip", ipId: IP }),
      effective(A, 1, 0, { mode: "pool", poolId: POOL }),
    ];
    expect(
      rankEntries(entries, {
        publisherId: PUBLISHER,
        mailboxHash: contacts[0]!,
        stickiness: "contact",
      }).map((value) => value.laneKey),
    ).toEqual([`pool:${POOL}`, `ip:${IP}`]);
  });
});
