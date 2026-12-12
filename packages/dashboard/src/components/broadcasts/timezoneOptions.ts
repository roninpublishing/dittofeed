export interface TimezoneOption {
  id: string;
  label: string;
  words: string[];
  aliasWords: string[];
  major: boolean;
}

interface TimezoneAlias {
  name: string;
  aliases: string[];
}

const TIMEZONE_ALIASES: Record<string, TimezoneAlias> = {
  UTC: {
    name: "Coordinated Universal Time",
    aliases: ["UTC", "GMT", "Zulu"],
  },
  "America/New_York": {
    name: "Eastern Time",
    aliases: ["ET", "EST", "EDT", "Eastern", "New York", "NYC"],
  },
  "America/Chicago": {
    name: "Central Time",
    aliases: ["CT", "CST", "CDT", "Central", "Chicago"],
  },
  "America/Denver": {
    name: "Mountain Time",
    aliases: ["MT", "MST", "MDT", "Mountain", "Denver"],
  },
  "America/Phoenix": {
    name: "Mountain Time, Arizona",
    aliases: ["MT", "MST", "Mountain", "Arizona", "Phoenix"],
  },
  "America/Los_Angeles": {
    name: "Pacific Time",
    aliases: ["PT", "PST", "PDT", "Pacific", "Los Angeles", "LA"],
  },
  "America/Anchorage": {
    name: "Alaska Time",
    aliases: ["AKT", "AKST", "AKDT", "Alaska", "Anchorage"],
  },
  "Pacific/Honolulu": {
    name: "Hawaii Time",
    aliases: ["HST", "HT", "Hawaii", "Honolulu"],
  },
  "America/Toronto": {
    name: "Eastern Time, Canada",
    aliases: ["ET", "EST", "EDT", "Eastern", "Toronto"],
  },
  "America/Vancouver": {
    name: "Pacific Time, Canada",
    aliases: ["PT", "PST", "PDT", "Pacific", "Vancouver"],
  },
  "America/Halifax": {
    name: "Atlantic Time",
    aliases: ["AT", "AST", "ADT", "Atlantic", "Halifax"],
  },
  "America/Mexico_City": {
    name: "Central Time, Mexico",
    aliases: ["CT", "CST", "Central", "Mexico City"],
  },
  "America/Sao_Paulo": {
    name: "Brasilia Time",
    aliases: ["BRT", "Brasilia", "Brazil", "Sao Paulo"],
  },
  "America/Argentina/Buenos_Aires": {
    name: "Argentina Time",
    aliases: ["ART", "Argentina", "Buenos Aires"],
  },
  "Europe/London": {
    name: "United Kingdom Time",
    aliases: ["GMT", "BST", "UK", "Britain", "London"],
  },
  "Europe/Dublin": {
    name: "Ireland Time",
    aliases: ["GMT", "IST", "Ireland", "Dublin"],
  },
  "Europe/Paris": {
    name: "Central European Time",
    aliases: ["CET", "CEST", "Central European", "Paris"],
  },
  "Europe/Berlin": {
    name: "Central European Time",
    aliases: ["CET", "CEST", "Central European", "Berlin", "Germany"],
  },
  "Europe/Madrid": {
    name: "Central European Time",
    aliases: ["CET", "CEST", "Central European", "Madrid", "Spain"],
  },
  "Europe/Rome": {
    name: "Central European Time",
    aliases: ["CET", "CEST", "Central European", "Rome", "Italy"],
  },
  "Europe/Amsterdam": {
    name: "Central European Time",
    aliases: ["CET", "CEST", "Central European", "Amsterdam"],
  },
  "Europe/Athens": {
    name: "Eastern European Time",
    aliases: ["EET", "EEST", "Eastern European", "Athens"],
  },
  "Europe/Moscow": {
    name: "Moscow Time",
    aliases: ["MSK", "Moscow", "Russia"],
  },
  "Africa/Johannesburg": {
    name: "South Africa Time",
    aliases: ["SAST", "South Africa", "Johannesburg"],
  },
  "Africa/Lagos": {
    name: "West Africa Time",
    aliases: ["WAT", "West Africa", "Lagos", "Nigeria"],
  },
  "Africa/Nairobi": {
    name: "East Africa Time",
    aliases: ["EAT", "East Africa", "Nairobi", "Kenya"],
  },
  "Asia/Dubai": {
    name: "Gulf Time",
    aliases: ["GST", "Gulf", "Dubai", "UAE"],
  },
  "Asia/Kolkata": {
    name: "India Time",
    aliases: ["IST", "India", "Kolkata", "Calcutta", "Mumbai"],
  },
  "Asia/Singapore": {
    name: "Singapore Time",
    aliases: ["SGT", "Singapore"],
  },
  "Asia/Hong_Kong": {
    name: "Hong Kong Time",
    aliases: ["HKT", "Hong Kong"],
  },
  "Asia/Shanghai": {
    name: "China Time",
    aliases: ["CST", "China", "Shanghai", "Beijing"],
  },
  "Asia/Tokyo": {
    name: "Japan Time",
    aliases: ["JST", "Japan", "Tokyo"],
  },
  "Asia/Seoul": {
    name: "Korea Time",
    aliases: ["KST", "Korea", "Seoul"],
  },
  "Australia/Sydney": {
    name: "Australian Eastern Time",
    aliases: ["AET", "AEST", "AEDT", "Australian Eastern", "Sydney"],
  },
  "Australia/Melbourne": {
    name: "Australian Eastern Time",
    aliases: ["AET", "AEST", "AEDT", "Australian Eastern", "Melbourne"],
  },
  "Australia/Perth": {
    name: "Australian Western Time",
    aliases: ["AWST", "Australian Western", "Perth"],
  },
  "Pacific/Auckland": {
    name: "New Zealand Time",
    aliases: ["NZT", "NZST", "NZDT", "New Zealand", "Auckland"],
  },
};

const WORD_SPLIT = /[\s/_,()-]+/;

function toWords(values: string[]): string[] {
  const words = new Set<string>();
  for (const value of values) {
    for (const word of value.toLowerCase().split(WORD_SPLIT)) {
      if (word) {
        words.add(word);
      }
    }
  }
  return [...words];
}

function genericName(id: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: id,
      timeZoneName: "longGeneric",
    }).formatToParts(new Date(0));
    const name = parts.find((part) => part.type === "timeZoneName")?.value;
    if (!name || name.startsWith("GMT")) {
      return null;
    }
    return name;
  } catch {
    return null;
  }
}

function shortName(id: string, now: Date): string | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: id,
      timeZoneName: "short",
    }).formatToParts(now);
    const name = parts.find((part) => part.type === "timeZoneName")?.value;
    if (!name || name.startsWith("GMT") || name.startsWith("UTC")) {
      return null;
    }
    return name;
  } catch {
    return null;
  }
}

export function buildTimezoneOptions(
  ids: string[],
  now: Date = new Date(),
): TimezoneOption[] {
  const unique = ids.includes("UTC") ? ids : ["UTC", ...ids];
  return unique.map((id) => {
    const alias = TIMEZONE_ALIASES[id];
    const friendly = alias?.name ?? genericName(id);
    const abbreviation = shortName(id, now);
    const aliases = [...(alias?.aliases ?? [])];
    if (abbreviation) {
      aliases.push(abbreviation);
    }
    const label = friendly && friendly !== id ? `${friendly} (${id})` : id;
    return {
      id,
      label,
      words: toWords([id, label]),
      aliasWords: toWords(aliases),
      major: alias !== undefined,
    };
  });
}

function tokenScore(token: string, option: TimezoneOption): number | null {
  if (option.aliasWords.includes(token)) {
    return 0;
  }
  if (option.aliasWords.some((word) => word.startsWith(token))) {
    return 1;
  }
  if (option.words.some((word) => word.startsWith(token))) {
    return 2;
  }
  return null;
}

export function filterTimezoneOptions(
  options: TimezoneOption[],
  query: string,
): TimezoneOption[] {
  const tokens = query
    .toLowerCase()
    .split(WORD_SPLIT)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return options;
  }
  const scored: { option: TimezoneOption; score: number; index: number }[] = [];
  options.forEach((option, index) => {
    let score = 0;
    for (const token of tokens) {
      const tokenResult = tokenScore(token, option);
      if (tokenResult === null) {
        return;
      }
      score = Math.max(score, tokenResult);
    }
    scored.push({ option, score, index });
  });
  scored.sort((a, b) => {
    if (a.score !== b.score) {
      return a.score - b.score;
    }
    if (a.option.major !== b.option.major) {
      return a.option.major ? -1 : 1;
    }
    return a.index - b.index;
  });
  return scored.map(({ option }) => option);
}

export function findTimezoneOption(
  options: TimezoneOption[],
  id: string | undefined,
): TimezoneOption | null {
  if (!id) {
    return null;
  }
  return options.find((option) => option.id === id) ?? null;
}
