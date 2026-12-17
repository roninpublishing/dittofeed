function parseHttpUrl(href: string): URL | null {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch (e) {
    return null;
  }
}

export function isGoogleRedirectUrl(href: string): boolean {
  const url = parseHttpUrl(href);
  return (
    url !== null &&
    (url.hostname === "www.google.com" || url.hostname === "google.com") &&
    url.pathname === "/url"
  );
}

export function unwrapGoogleRedirectUrl(href: string): string | null {
  const url = parseHttpUrl(href);
  if (!url || !isGoogleRedirectUrl(href)) {
    return null;
  }
  const target = url.searchParams.get("q") ?? url.searchParams.get("url");
  if (!target || !parseHttpUrl(target)) {
    return null;
  }
  return target;
}
