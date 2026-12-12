import { Value } from "@sinclair/typebox/value";
import {
  EventValueSource,
  InternalEventType,
  SegmentDefinition,
  SegmentNodeType,
  SegmentOperatorType,
} from "isomorphic-lib/src/types";

import {
  buildEngagedSegmentDefinition,
  configWithoutConflictingExclusions,
  DEFAULT_ENGAGED_DAYS,
  engagedSegmentName,
  normalizeEngagedDays,
  planEngagedSegment,
  summarizeRecipients,
} from "./recipientsState";

describe("engaged segment", () => {
  it("is a valid definition: last opened OR last clicked within N days", () => {
    const definition = buildEngagedSegmentDefinition(DEFAULT_ENGAGED_DAYS);
    expect(Value.Check(SegmentDefinition, definition)).toBe(true);
    expect(definition.entryNode).toEqual({
      type: SegmentNodeType.Or,
      id: "1",
      children: ["2", "3"],
    });
    expect(definition.nodes).toEqual([
      {
        id: "2",
        type: SegmentNodeType.LastPerformed,
        event: InternalEventType.EmailOpened,
        hasProperties: [
          {
            valueSource: EventValueSource.EventTime,
            operator: {
              type: SegmentOperatorType.Within,
              windowSeconds: 90 * 24 * 60 * 60,
            },
          },
        ],
      },
      {
        id: "3",
        type: SegmentNodeType.LastPerformed,
        event: InternalEventType.EmailClicked,
        hasProperties: [
          {
            valueSource: EventValueSource.EventTime,
            operator: {
              type: SegmentOperatorType.Within,
              windowSeconds: 90 * 24 * 60 * 60,
            },
          },
        ],
      },
    ]);
  });

  it("uses the requested window and names it", () => {
    const definition = buildEngagedSegmentDefinition(30);
    expect(
      definition.nodes.map(
        (node) =>
          node.type === SegmentNodeType.LastPerformed &&
          node.hasProperties?.[0]?.operator,
      ),
    ).toEqual([
      { type: SegmentOperatorType.Within, windowSeconds: 30 * 86400 },
      { type: SegmentOperatorType.Within, windowSeconds: 30 * 86400 },
    ]);
    expect(engagedSegmentName(30)).toBe("Engaged in the last 30 days");
    expect(engagedSegmentName(1)).toBe("Engaged in the last 1 day");
  });

  it("accepts whole days from 1 to 3650 only", () => {
    expect(normalizeEngagedDays("90")).toBe(90);
    expect(normalizeEngagedDays(7)).toBe(7);
    expect(normalizeEngagedDays(0)).toBeNull();
    expect(normalizeEngagedDays(-5)).toBeNull();
    expect(normalizeEngagedDays(1.5)).toBeNull();
    expect(normalizeEngagedDays("")).toBeNull();
    expect(normalizeEngagedDays("abc")).toBeNull();
    expect(normalizeEngagedDays(3651)).toBeNull();
  });

  it("reuses an identical existing segment instead of creating a copy", () => {
    const definition = buildEngagedSegmentDefinition(90);
    expect(
      planEngagedSegment({
        days: 90,
        segments: [
          { id: "seg-1", name: "Engaged in the last 90 days", definition },
        ],
      }),
    ).toEqual({
      type: "reuse",
      id: "seg-1",
      name: "Engaged in the last 90 days",
    });
  });

  it("never overwrites a different segment that has the same name", () => {
    const other = buildEngagedSegmentDefinition(30);
    const plan = planEngagedSegment({
      days: 90,
      segments: [
        { id: "seg-1", name: "Engaged in the last 90 days", definition: other },
        {
          id: "seg-2",
          name: "Engaged in the last 90 days (2)",
          definition: other,
        },
      ],
    });
    expect(plan).toEqual({
      type: "create",
      name: "Engaged in the last 90 days (3)",
      definition: buildEngagedSegmentDefinition(90),
    });
  });

  it("creates the segment when none exists", () => {
    expect(planEngagedSegment({ days: 14, segments: [] })).toEqual({
      type: "create",
      name: "Engaged in the last 14 days",
      definition: buildEngagedSegmentDefinition(14),
    });
  });
});

describe("summarizeRecipients", () => {
  it("states group, segment and exclusions in words", () => {
    expect(
      summarizeRecipients({
        subscriptionGroupName: "Newsletter - Email",
        segment: { name: "Engaged 90 days" },
        excludedSubscriptionGroupNames: ["Do not send"],
        excludedSegmentNames: [],
      }),
    ).toBe(
      "Newsletter - Email, in segment Engaged 90 days, excluding Do not send",
    );
  });

  it("lists excluded groups before excluded segments", () => {
    expect(
      summarizeRecipients({
        subscriptionGroupName: "Newsletter - Email",
        excludedSubscriptionGroupNames: ["Do not send", "Bounced"],
        excludedSegmentNames: ["Complained"],
      }),
    ).toBe("Newsletter - Email, excluding Do not send, Bounced, Complained");
  });

  it("describes a plain group, a custom segment and a missing group", () => {
    expect(
      summarizeRecipients({
        subscriptionGroupName: "Newsletter - Email",
        excludedSubscriptionGroupNames: [],
        excludedSegmentNames: [],
      }),
    ).toBe("Newsletter - Email");
    expect(
      summarizeRecipients({
        subscriptionGroupName: "Newsletter - Email",
        segment: { custom: true },
        excludedSubscriptionGroupNames: [],
        excludedSegmentNames: [],
      }),
    ).toBe("Newsletter - Email, in a custom segment");
    expect(
      summarizeRecipients({
        excludedSubscriptionGroupNames: [],
        excludedSegmentNames: ["Complained"],
      }),
    ).toBe("No subscription group, excluding Complained");
  });
});

describe("configWithoutConflictingExclusions", () => {
  const config = {
    type: "V2" as const,
    message: { type: "Email" as const },
    excludeSubscriptionGroupIds: ["g1", "g2"],
    excludeSegmentIds: ["s1"],
  };

  it("drops an exclusion that equals the new include group or segment", () => {
    expect(
      configWithoutConflictingExclusions({ config, subscriptionGroupId: "g2" }),
    ).toEqual({ ...config, excludeSubscriptionGroupIds: ["g1"] });
    expect(
      configWithoutConflictingExclusions({ config, segmentId: "s1" }),
    ).toEqual({ ...config, excludeSegmentIds: [] });
  });

  it("returns nothing when there is no conflict", () => {
    expect(
      configWithoutConflictingExclusions({
        config,
        subscriptionGroupId: "g3",
        segmentId: null,
      }),
    ).toBeUndefined();
  });
});
