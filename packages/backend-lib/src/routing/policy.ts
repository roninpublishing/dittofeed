import { createHash } from "crypto";
import { EspSelection } from "isomorphic-lib/src/publications";

import type { BreakerOverrides } from "../db/publisherSchema";
import { BreakerSettings, resolveBreaker } from "./breaker";

export type RoutingLane =
  | { mode: "automatic" }
  | { mode: "pool"; poolId: string }
  | { mode: "ip"; ipId: string };

export type RoutingStickiness = "contact" | "none";

export const ROUTING_DEFAULTS: {
  tier: number;
  weight: number;
  stickiness: RoutingStickiness;
  maxTruckAttempts: number;
} = {
  tier: 0,
  weight: 1,
  stickiness: "contact",
  maxTruckAttempts: 3,
};

export interface PolicyEntry {
  accountId: string;
  lane: RoutingLane;
  tier: number | null;
  weight: number | null;
  state: "include" | "exclude";
}

export interface PolicyLevel {
  source?: string;
  replaceInherited: boolean;
  stickiness: RoutingStickiness | null;
  maxTruckAttempts: number | null;
  breaker?: BreakerOverrides | null;
  entries: PolicyEntry[];
}

export interface EffectiveEntry {
  accountId: string;
  lane: RoutingLane;
  laneKey: string;
  tier: number;
  weight: number;
  sources: string[];
}

export interface EffectivePolicy {
  entries: EffectiveEntry[];
  stickiness: RoutingStickiness;
  maxTruckAttempts: number;
  breaker: BreakerSettings;
}

export function laneKey(lane: RoutingLane): string {
  switch (lane.mode) {
    case "automatic":
      return "automatic";
    case "pool":
      return `pool:${lane.poolId.toLowerCase()}`;
    case "ip":
      return `ip:${lane.ipId.toLowerCase()}`;
  }
}

export function entryKey(entry: { accountId: string; lane: RoutingLane }) {
  return `${entry.accountId.toLowerCase()}|${laneKey(entry.lane)}`;
}

export function laneOf(selection: EspSelection): RoutingLane {
  switch (selection.mode) {
    case "automatic":
      return { mode: "automatic" };
    case "pool":
      return { mode: "pool", poolId: selection.poolId };
    case "ip":
      return { mode: "ip", ipId: selection.ipId };
  }
}

export function selectionOf(entry: {
  accountId: string;
  lane: RoutingLane;
}): EspSelection {
  const { accountId, lane } = entry;
  switch (lane.mode) {
    case "automatic":
      return { accountId, mode: "automatic" };
    case "pool":
      return { accountId, mode: "pool", poolId: lane.poolId };
    case "ip":
      return { accountId, mode: "ip", ipId: lane.ipId };
  }
}

// send-level pin
export function pinLevel(selection: EspSelection): PolicyLevel {
  return {
    source: "pin",
    replaceInherited: true,
    stickiness: null,
    maxTruckAttempts: 1,
    entries: [
      {
        accountId: selection.accountId,
        lane: laneOf(selection),
        tier: null,
        weight: null,
        state: "include",
      },
    ],
  };
}

interface Partial {
  accountId: string;
  lane: RoutingLane;
  tier: number | null;
  weight: number | null;
  sources: string[];
}

// policy resolution
export function resolvePolicy(levels: readonly PolicyLevel[]): EffectivePolicy {
  let entries = new Map<string, Partial>();
  let { stickiness } = ROUTING_DEFAULTS;
  let { maxTruckAttempts } = ROUTING_DEFAULTS;
  const breakerLevels: (BreakerOverrides | null | undefined)[] = [];
  for (const level of levels) {
    if (level.replaceInherited) entries = new Map();
    for (const entry of level.entries) {
      const key = entryKey(entry);
      if (entry.state === "exclude") {
        entries.delete(key);
        continue;
      }
      const inherited = entries.get(key);
      entries.set(key, {
        accountId: entry.accountId,
        lane: entry.lane,
        tier: entry.tier ?? inherited?.tier ?? null,
        weight: entry.weight ?? inherited?.weight ?? null,
        sources: [...(inherited?.sources ?? []), level.source ?? "policy"],
      });
    }
    stickiness = level.stickiness ?? stickiness;
    maxTruckAttempts = level.maxTruckAttempts ?? maxTruckAttempts;
    breakerLevels.push(level.breaker);
  }
  return {
    entries: [...entries.values()].map((entry) => ({
      accountId: entry.accountId,
      lane: entry.lane,
      laneKey: laneKey(entry.lane),
      tier: entry.tier ?? ROUTING_DEFAULTS.tier,
      weight: entry.weight ?? ROUTING_DEFAULTS.weight,
      sources: entry.sources,
    })),
    stickiness,
    maxTruckAttempts,
    breaker: resolveBreaker(breakerLevels),
  };
}

// uniform draw
function unit(parts: readonly string[]): number {
  const digest = createHash("sha256").update(parts.join("|")).digest();
  const high = Math.floor(digest.readUInt32BE(0) / 8192);
  const low = digest.readUInt32BE(4);
  const value = high * 4294967296 + low;
  return (value + 0.5) / 2 ** 51;
}

export function rendezvousScore(
  entry: Pick<EffectiveEntry, "accountId" | "laneKey" | "weight">,
  publisherId: string,
  subject: string,
): number {
  const draw = unit([
    publisherId.toLowerCase(),
    subject,
    entry.accountId.toLowerCase(),
    entry.laneKey,
  ]);
  return -entry.weight / Math.log(draw);
}

// tier then rendezvous rank
export function rankEntries<T extends EffectiveEntry>(
  entries: readonly T[],
  input: {
    publisherId: string;
    mailboxHash: string;
    sendId?: string;
    stickiness: RoutingStickiness;
  },
): T[] {
  const subject =
    input.stickiness === "none" && input.sendId
      ? `send:${input.sendId}`
      : `contact:${input.mailboxHash.toLowerCase()}`;
  return entries
    .map((entry) => ({
      entry,
      score: rendezvousScore(entry, input.publisherId, subject),
    }))
    .sort(
      (a, b) =>
        a.entry.tier - b.entry.tier ||
        b.score - a.score ||
        a.entry.accountId.localeCompare(b.entry.accountId) ||
        a.entry.laneKey.localeCompare(b.entry.laneKey),
    )
    .map(({ entry }) => entry);
}

// order without a contact
export function orderEntries<T extends EffectiveEntry>(
  entries: readonly T[],
): T[] {
  return [...entries].sort(
    (a, b) =>
      a.tier - b.tier ||
      b.weight - a.weight ||
      a.accountId.localeCompare(b.accountId) ||
      a.laneKey.localeCompare(b.laneKey),
  );
}
