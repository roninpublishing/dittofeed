import {
  canOpenEmailLink,
  extractEmailLinks,
  forcePreviewLinksNewTab,
  getEmailLinkFlags,
} from "./emailLinks";

describe("getEmailLinkFlags", () => {
  it.each([
    ["", ["empty"]],
    ["   ", ["empty"]],
    ["#", ["hash"]],
    ["https://example.com/offer", ["exampleDomain"]],
    ["https://www.example.com/offer", ["exampleDomain"]],
    ["https://notexample.com/offer", []],
    [
      "https://www.google.com/url?q=https://ronin.test/a&sa=D",
      ["googleRedirect"],
    ],
    ["http://ronin.test/a", ["nonHttps"]],
    ["http://example.com/a", ["exampleDomain", "nonHttps"]],
    ["mailto:hello@ronin.test", []],
    ["https://ronin.test/read?x=1", []],
    ["lorem ipsum", ["nonHttps"]],
  ])("flags %p as %p", (href, flags) => {
    expect(getEmailLinkFlags(href)).toEqual(flags);
  });
});

describe("extractEmailLinks", () => {
  it("lists label, decoded url and flags for every anchor", () => {
    const html = `
      <p><a href="https://ronin.test/read?a=1&amp;b=2" target="_blank">Read <b>now</b></a></p>
      <a href='#'>Top</a>
      <a href="">Nothing</a>
      <a name="anchor">No href</a>
      <a href="https://www.google.com/url?q=https://example.com/x&amp;sa=D">Docs link</a>
      <a href="http://ronin.test/plain">
        Spaced &amp; plain
      </a>`;
    expect(extractEmailLinks(html)).toEqual([
      { label: "Read now", href: "https://ronin.test/read?a=1&b=2", flags: [] },
      { label: "Top", href: "#", flags: ["hash"] },
      { label: "Nothing", href: "", flags: ["empty"] },
      {
        label: "Docs link",
        href: "https://www.google.com/url?q=https://example.com/x&sa=D",
        flags: ["googleRedirect"],
      },
      {
        label: "Spaced & plain",
        href: "http://ronin.test/plain",
        flags: ["nonHttps"],
      },
    ]);
  });

  it("returns an empty list without anchors", () => {
    expect(extractEmailLinks("<p>No links</p>")).toEqual([]);
  });
});

describe("canOpenEmailLink", () => {
  it.each([
    ["https://ronin.test", true],
    ["http://ronin.test", true],
    ["mailto:a@ronin.test", false],
    ["#", false],
    ["", false],
  ])("%p -> %p", (href, expected) => {
    expect(canOpenEmailLink(href)).toBe(expected);
  });
});

describe("forcePreviewLinksNewTab", () => {
  it("replaces target and rel on every external anchor", () => {
    const html =
      '<a href="https://ronin.test/a">A</a>' +
      '<a class="x" target="_self" href="https://ronin.test/b" rel="nofollow">B</a>' +
      '<a href="https://ronin.test/c" target="_top">C</a>';
    const result = forcePreviewLinksNewTab(html);
    const anchors = result.match(/<a\b[^>]*>/g) ?? [];
    expect(anchors).toHaveLength(3);
    for (const anchor of anchors) {
      expect(anchor).toContain('target="_blank"');
      expect(anchor).toContain('rel="noopener noreferrer"');
      expect(anchor.match(/target=/g)).toHaveLength(1);
    }
    expect(result).toContain('class="x"');
    expect(result).not.toContain("_self");
    expect(result).not.toContain("_top");
  });

  it("leaves in-page anchors and anchors without href alone", () => {
    const html = '<a href="#top">Top</a><a name="x">X</a>';
    expect(forcePreviewLinksNewTab(html)).toBe(html);
  });
});
