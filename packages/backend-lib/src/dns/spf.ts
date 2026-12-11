import { Resolver } from "dns/promises";

export const SPF_MAX_LOOKUPS = 10;
export const SPF_MAX_STRING = 255;
const MAX_QUERIES = 30;
const MAX_DEPTH = 10;

const ALL_TERM = /^[+\-~?]?all$/i;
const SPF_PREFIX = /^\s*v=spf1(?:\s|$)/i;

export interface SpfToken {
  text: string;
  start: number;
  end: number;
}

// TXT content
export function unquoteTxt(content: string): string {
  const trimmed = content.trim();
  const quoted = /^"(?:[^"\\]|\\.)*"(?:\s+"(?:[^"\\]|\\.)*")*$/.exec(trimmed);
  if (!quoted) return trimmed;
  return [...trimmed.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
    .map((match) => match[1] ?? "")
    .join("");
}

export function isQuotedTxt(content: string): boolean {
  return /^\s*"/.test(content);
}

export const isSpf = (value: string): boolean => SPF_PREFIX.test(value);

export function spfTokens(value: string): SpfToken[] {
  return [...value.matchAll(/\S+/g)].map((match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

const mechanismKey = (token: string) => token.replace(/^\+/, "").toLowerCase();

// needed SPF
export function neededSpf(values: string[]): {
  mechanisms: string[];
  all: string;
} {
  const mechanisms: string[] = [];
  const alls = new Set<string>();
  for (const value of values) {
    for (const token of spfTokens(value).slice(1)) {
      if (ALL_TERM.test(token.text)) alls.add(token.text.toLowerCase());
      else if (!token.text.includes("=") || /^[a-z0-9]+:/i.test(token.text))
        mechanisms.push(token.text);
    }
  }
  const unique = [
    ...new Map(mechanisms.map((item) => [mechanismKey(item), item])).values(),
  ].sort((a, b) => mechanismKey(a).localeCompare(mechanismKey(b)));
  return {
    mechanisms: unique,
    all: alls.size === 1 ? [...alls][0] ?? "~all" : "~all",
  };
}

export function buildSpf(mechanisms: string[], all: string): string {
  return ["v=spf1", ...mechanisms, all].join(" ");
}

// SPF merge
export function mergeSpf(
  existing: string,
  mechanisms: string[],
): { value: string; added: string[] } {
  const tokens = spfTokens(existing);
  const present = new Set(
    tokens.slice(1).map((token) => mechanismKey(token.text)),
  );
  const added = mechanisms.filter((item) => !present.has(mechanismKey(item)));
  if (!added.length) return { value: existing, added };
  const insertion = added.join(" ");
  const anchor =
    [...tokens].reverse().find((token) => ALL_TERM.test(token.text)) ??
    tokens.find((token) => /^redirect=/i.test(token.text));
  if (anchor) {
    return {
      value: `${existing.slice(0, anchor.start)}${insertion} ${existing.slice(anchor.start)}`,
      added,
    };
  }
  const last = tokens[tokens.length - 1];
  const end = last ? last.end : existing.length;
  return {
    value: `${existing.slice(0, end)} ${insertion}${existing.slice(end)}`,
    added,
  };
}

export type SpfResolver = (name: string) => Promise<string[]>;

async function systemResolver(name: string): Promise<string[]> {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  return (await resolver.resolveTxt(name)).map((chunks) => chunks.join(""));
}

// test seam
export const spfLookups: { resolve: SpfResolver } = {
  resolve: systemResolver,
};

const COUNTED =
  /^[+\-~?]?(?:include:|a(?::|\/|$)|mx(?::|\/|$)|ptr(?::|$)|exists:)/i;

// lookup count
export async function countSpfLookups(
  value: string,
): Promise<{ count: number; complete: boolean }> {
  let queries = 0;
  let complete = true;
  const visited = new Set<string>();
  const walk = async (record: string, depth: number): Promise<number> => {
    let total = 0;
    for (const token of spfTokens(record).slice(1)) {
      const include = /^[+\-~?]?include:(.+)$/i.exec(token.text);
      const redirect = /^redirect=(.+)$/i.exec(token.text);
      const target = include?.[1] ?? redirect?.[1];
      if (COUNTED.test(token.text) || redirect) total += 1;
      if (!target) continue;
      const name = target.toLowerCase();
      if (visited.has(name)) continue;
      visited.add(name);
      if (depth >= MAX_DEPTH || queries >= MAX_QUERIES || name.includes("%")) {
        complete = false;
        continue;
      }
      queries += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        const records = await spfLookups.resolve(name);
        const spf = records.find((item) => isSpf(item));
        if (!spf) {
          complete = false;
        } else {
          // eslint-disable-next-line no-await-in-loop
          total += await walk(spf, depth + 1);
        }
      } catch {
        complete = false;
      }
    }
    return total;
  };
  return { count: await walk(value, 0), complete };
}
