import {
  buildTimezoneOptions,
  filterTimezoneOptions,
  findTimezoneOption,
} from "./timezoneOptions";

const ids = [
  "Africa/Addis_Ababa",
  "America/Creston",
  "America/Los_Angeles",
  "America/New_York",
  "America/Toronto",
  "Asia/Tokyo",
  "Europe/Bucharest",
  "Europe/Budapest",
  "Europe/London",
  "Europe/Paris",
  "Pacific/Auckland",
];
const options = buildTimezoneOptions(ids, new Date("2026-12-11T12:00:00Z"));

function search(query: string): string[] {
  return filterTimezoneOptions(options, query).map((option) => option.id);
}

describe("timezone options", () => {
  it("labels major zones with a friendly name and keeps the IANA id as the value", () => {
    expect(findTimezoneOption(options, "America/New_York")).toMatchObject({
      id: "America/New_York",
      label: "Eastern Time (America/New_York)",
    });
    expect(findTimezoneOption(options, "America/Los_Angeles")?.label).toBe(
      "Pacific Time (America/Los_Angeles)",
    );
  });

  it("adds UTC when the platform list omits it", () => {
    expect(options.map((option) => option.id)).toContain("UTC");
    expect(search("UTC")[0]).toBe("UTC");
  });

  it.each(["Eastern", "ET", "EST", "EDT", "New York", "new york", "nyc"])(
    "finds America/New_York for %s",
    (query) => {
      expect(search(query)[0]).toBe("America/New_York");
    },
  );

  it.each([
    ["Pacific", "America/Los_Angeles"],
    ["PT", "America/Los_Angeles"],
    ["London", "Europe/London"],
    ["GMT", "Europe/London"],
    ["CET", "Europe/Paris"],
    ["Tokyo", "Asia/Tokyo"],
  ])("finds %s", (query, expected) => {
    expect(search(query)).toContain(expected);
  });

  it("matches abbreviations as words rather than substrings", () => {
    const result = search("EST");
    expect(result).not.toContain("America/Creston");
    expect(result).not.toContain("Europe/Bucharest");
    expect(result).not.toContain("Europe/Budapest");
  });

  it("still matches raw IANA fragments", () => {
    expect(search("America/New")).toEqual(["America/New_York"]);
    expect(search("addis")).toEqual(["Africa/Addis_Ababa"]);
  });

  it("returns every option for an empty query and none for nonsense", () => {
    expect(search("")).toHaveLength(options.length);
    expect(search("zzzzqq")).toEqual([]);
  });

  it("ranks exact aliases above prefix matches", () => {
    const result = search("Pacific");
    expect(result.indexOf("America/Los_Angeles")).toBeLessThan(
      result.indexOf("Pacific/Auckland"),
    );
  });

  it("returns null for an unset or unknown id", () => {
    expect(findTimezoneOption(options, undefined)).toBeNull();
    expect(findTimezoneOption(options, "Mars/Olympus")).toBeNull();
  });
});
