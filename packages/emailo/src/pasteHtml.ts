import { unwrapGoogleRedirectUrl } from "./googleRedirect";

const LIQUID_SEGMENT = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;
const HREF_ATTRIBUTE = /(href\s*=\s*)(["'])([^"']*)\2/gi;

const CURLY_DOUBLE =
  /[\u201C\u201D\u201E\u201F]|&ldquo;|&rdquo;|&bdquo;|&#8220;|&#8221;|&#x201c;|&#x201d;/gi;
const CURLY_SINGLE =
  /[\u2018\u2019\u201A\u201B]|&lsquo;|&rsquo;|&sbquo;|&#8216;|&#8217;|&#x2018;|&#x2019;/gi;

export function normalizeLiquidQuotes(text: string): string {
  return text.replace(LIQUID_SEGMENT, (segment) =>
    segment.replace(CURLY_DOUBLE, '"').replace(CURLY_SINGLE, "'"),
  );
}

function decodeHrefEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function encodeHrefEntities(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function unwrapGoogleRedirectLinks(html: string): string {
  return html.replace(
    HREF_ATTRIBUTE,
    (match, prefix: string, quote: string, value: string) => {
      const target = unwrapGoogleRedirectUrl(decodeHrefEntities(value));
      if (!target) {
        return match;
      }
      return `${prefix}${quote}${encodeHrefEntities(target)}${quote}`;
    },
  );
}

export function transformPastedEmailHtml(html: string): string {
  return normalizeLiquidQuotes(unwrapGoogleRedirectLinks(html));
}
