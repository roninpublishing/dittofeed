import { getBroadcastMessageTemplateId } from "isomorphic-lib/src/broadcasts";
import {
  BroadcastResource,
  BroadcastResourceV2,
} from "isomorphic-lib/src/types";

import {
  describeBroadcastError,
  describeStartBroadcastError,
} from "./broadcastErrors";
import {
  scheduleCopyNoteText,
  visibleScheduleCopyNote,
  withoutScheduleCopyNote,
} from "./scheduleCopyNote";
import {
  formatScheduledAtLabel,
  resolveDefaultTimezone,
  TIMEZONE_TOOLTIP,
} from "./scheduleDisplay";
import {
  buildStartFromOptions,
  filterStartFromOptions,
  sharedTemplateName,
} from "./startFrom";

function axiosLike(status: number, data: unknown) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data },
  });
}

describe("start errors", () => {
  it("maps esp_selection_required to an actionable message", () => {
    expect(
      describeStartBroadcastError(
        axiosLike(400, { message: "esp_selection_required" }),
      ),
    ).toBe("Choose an ESP account before scheduling");
  });

  it("humanizes unknown snake case codes and passes sentences through", () => {
    expect(
      describeStartBroadcastError(
        axiosLike(409, { message: "provider_routing_drift" }),
      ),
    ).toBe("Provider routing drift");
    expect(
      describeStartBroadcastError(axiosLike(500, { message: "Boom happened" })),
    ).toBe("Boom happened");
  });

  it("falls back to the transport message, then the default", () => {
    expect(describeStartBroadcastError(new Error("Network Error"))).toBe(
      "Network Error",
    );
    expect(describeStartBroadcastError(axiosLike(502, "Bad Gateway"))).toBe(
      "Bad Gateway",
    );
    expect(describeStartBroadcastError(undefined)).toBe(
      "Could not start the broadcast",
    );
    expect(describeBroadcastError({}, "Fallback")).toBe("Fallback");
  });
});

describe("schedule display", () => {
  it("shows the timezone abbreviation next to the time", () => {
    expect(
      formatScheduledAtLabel({
        scheduledAt: "2026-12-12 21:30:00",
        timezone: "America/New_York",
      }),
    ).toBe("2026-12-12 21:30 EST");
    expect(
      formatScheduledAtLabel({
        scheduledAt: "2026-07-14 13:00:00",
        timezone: "America/New_York",
      }),
    ).toBe("2026-07-14 13:00 EDT");
  });

  it("omits an unset timezone and falls back to the id for an invalid one", () => {
    expect(formatScheduledAtLabel({ scheduledAt: "2026-12-12 21:30:00" })).toBe(
      "2026-12-12 21:30",
    );
    expect(
      formatScheduledAtLabel({
        scheduledAt: "2026-12-12 21:30:00",
        timezone: "Not/AZone",
      }),
    ).toBe("2026-12-12 21:30 Not/AZone");
  });

  it("describes what the timezone does", () => {
    expect(TIMEZONE_TOOLTIP).toMatch(/once/);
    expect(TIMEZONE_TOOLTIP).not.toMatch(/users' local/);
  });

  it("defaults the timezone from the first supported candidate and never overrides a set one", () => {
    const supported = ["America/New_York", "Europe/London"];
    expect(
      resolveDefaultTimezone({
        supported,
        candidates: [undefined, "Mars/Olympus", "Europe/London"],
      }),
    ).toBe("Europe/London");
    expect(
      resolveDefaultTimezone({
        current: "America/New_York",
        supported,
        candidates: ["Europe/London"],
      }),
    ).toBe("America/New_York");
    expect(resolveDefaultTimezone({ supported, candidates: ["UTC"] })).toBe(
      "UTC",
    );
    expect(
      resolveDefaultTimezone({ supported, candidates: [undefined] }),
    ).toBeUndefined();
  });
});

describe("schedule copy note", () => {
  const config = {
    type: "V2" as const,
    message: { type: "Email" as const },
    scheduleCopiedFrom: "Week 1",
  };

  it("states where the schedule came from", () => {
    expect(scheduleCopyNoteText("Week 1")).toBe(
      "Schedule copied from Week 1, check the date",
    );
  });

  it("shows the stored source for a scheduled draft", () => {
    expect(
      visibleScheduleCopyNote({
        config,
        scheduledAt: "2026-12-20T08:00:00",
        status: "Draft",
      }),
    ).toBe("Schedule copied from Week 1, check the date");
  });

  it("shows nothing without a source, a schedule or a draft", () => {
    const { scheduleCopiedFrom: _removed, ...plain } = config;
    const scheduledAt = "2026-12-20T08:00:00";
    expect(
      visibleScheduleCopyNote({ config: plain, scheduledAt, status: "Draft" }),
    ).toBeNull();
    expect(
      visibleScheduleCopyNote({ config, scheduledAt: null, status: "Draft" }),
    ).toBeNull();
    expect(
      visibleScheduleCopyNote({ config, scheduledAt, status: "Running" }),
    ).toBeNull();
  });

  it("dismissing drops only the source", () => {
    expect(withoutScheduleCopyNote(config)).toEqual({
      type: "V2",
      message: { type: "Email" },
    });
  });
});

describe("start from", () => {
  const base = {
    workspaceId: "w",
    config: { type: "V2" as const, message: { type: "Email" as const } },
    updatedAt: 0,
    version: "V2" as const,
    status: "Completed" as const,
  };
  const v2 = (id: string, name: string, createdAt: number, archived = false) =>
    ({ ...base, id, name, createdAt, archived }) satisfies BroadcastResourceV2;
  const v1: BroadcastResource = {
    workspaceId: "w",
    id: "old",
    name: "Legacy",
    status: "Triggered",
    createdAt: 5,
    updatedAt: 5,
    version: "V1",
  };

  it("lists Blank first and previous V2 broadcasts newest first without archived or legacy rows", () => {
    const options = buildStartFromOptions([
      v2("a", "Week 1", 10),
      v2("c", "Week 3", 30),
      v2("b", "Week 2", 20),
      v2("x", "Hidden", 40, true),
      v1,
    ]);
    expect(options.map((option) => option.label)).toEqual([
      "Blank",
      "Week 3",
      "Week 2",
      "Week 1",
    ]);
    expect(options[0]?.id).toBeNull();
  });

  it("searches by name and always keeps Blank", () => {
    const options = buildStartFromOptions([
      v2("a", "Week 1 digest", 10),
      v2("b", "Promo", 20),
    ]);
    expect(
      filterStartFromOptions(options, "DIGEST").map((option) => option.label),
    ).toEqual(["Blank", "Week 1 digest"]);
    expect(filterStartFromOptions(options, "  ")).toHaveLength(3);
  });
});

describe("shared template notice", () => {
  const workspaceId = "6f1d9a54-5f0f-4a72-8d6b-0fd5d5b8bf61";
  const broadcastId = "0b2c1c9e-2e0e-4a86-8e55-6b1f3c9f0a11";
  const inlineId = getBroadcastMessageTemplateId({ workspaceId, broadcastId });

  it("names a shared template on a draft", () => {
    expect(
      sharedTemplateName({
        broadcast: {
          id: broadcastId,
          status: "Draft",
          messageTemplateId: "named-template",
        },
        workspaceId,
        templateName: "Weekly template",
      }),
    ).toBe("Weekly template");
  });

  it("stays hidden for the broadcast's own inline template, no template, and non-drafts", () => {
    expect(
      sharedTemplateName({
        broadcast: {
          id: broadcastId,
          status: "Draft",
          messageTemplateId: inlineId,
        },
        workspaceId,
      }),
    ).toBeNull();
    expect(
      sharedTemplateName({
        broadcast: { id: broadcastId, status: "Draft" },
        workspaceId,
      }),
    ).toBeNull();
    expect(
      sharedTemplateName({
        broadcast: {
          id: broadcastId,
          status: "Scheduled",
          messageTemplateId: "named-template",
        },
        workspaceId,
      }),
    ).toBeNull();
  });
});
