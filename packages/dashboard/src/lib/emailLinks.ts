import { isGoogleRedirectUrl } from "emailo/src/googleRedirect";

export type EmailLinkFlag =
  | "empty"
  | "hash"
  | "exampleDomain"
  | "googleRedirect"
  | "nonHttps";

export const EMAIL_LINK_FLAG_LABELS: Record<EmailLinkFlag, string> = {
  empty: "Empty",
  hash: "Placeholder #",
  exampleDomain: "example.com",
  googleRedirect: "Google redirect",
  nonHttps: "Not https",
};

export interface EmailLink {
  label: string;
  href: string;
  flags: EmailLinkFlag[];
}

const ANCHOR_OPEN_TAG = /<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const ANCHOR = /<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/a\s*>/gi;
const HREF_ATTRIBUTE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const TARGET_OR_REL_ATTRIBUTE =
  /\s(?:target|rel)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
    (
      match,
      dec: string | undefined,
      hex: string | undefined,
      name?: string,
    ) => {
      if (dec !== undefined) {
        return String.fromCodePoint(Number(dec));
      }
      if (hex !== undefined) {
        return String.fromCodePoint(parseInt(hex, 16));
      }
      return NAMED_ENTITIES[(name ?? "").toLowerCase()] ?? match;
    },
  );
}

export function getEmailLinkFlags(href: string): EmailLinkFlag[] {
  const trimmed = href.trim();
  if (trimmed === "") {
    return ["empty"];
  }
  if (trimmed === "#") {
    return ["hash"];
  }
  const flags: EmailLinkFlag[] = [];
  let url: URL | null = null;
  try {
    url = new URL(trimmed);
  } catch (e) {
    url = null;
  }
  if (!url) {
    return ["nonHttps"];
  }
  if (url.hostname === "example.com" || url.hostname.endsWith(".example.com")) {
    flags.push("exampleDomain");
  }
  if (isGoogleRedirectUrl(trimmed)) {
    flags.push("googleRedirect");
  }
  if (
    url.protocol !== "https:" &&
    url.protocol !== "mailto:" &&
    url.protocol !== "tel:"
  ) {
    flags.push("nonHttps");
  }
  return flags;
}

export function extractEmailLinks(html: string): EmailLink[] {
  const links: EmailLink[] = [];
  for (const match of html.matchAll(ANCHOR)) {
    const attributes = match[1] ?? "";
    const hrefMatch = HREF_ATTRIBUTE.exec(attributes);
    if (!hrefMatch) {
      continue;
    }
    const href = decodeEntities(
      hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "",
    ).trim();
    const label = decodeEntities((match[2] ?? "").replace(/<[^>]*>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    links.push({ label, href, flags: getEmailLinkFlags(href) });
  }
  return links;
}

export function canOpenEmailLink(href: string): boolean {
  try {
    const { protocol } = new URL(href);
    return protocol === "https:" || protocol === "http:";
  } catch (e) {
    return false;
  }
}

export function forcePreviewLinksNewTab(html: string): string {
  return html.replace(ANCHOR_OPEN_TAG, (match, attributes: string) => {
    const hrefMatch = HREF_ATTRIBUTE.exec(attributes);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
    if (href === undefined || href.trim().startsWith("#")) {
      return match;
    }
    const cleaned = attributes.replace(TARGET_OR_REL_ATTRIBUTE, "");
    return `<a${cleaned} target="_blank" rel="noopener noreferrer">`;
  });
}
