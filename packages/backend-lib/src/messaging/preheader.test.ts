import {
  buildPreheaderHtml,
  defaultEmailBody,
  insertPreheader,
} from "isomorphic-lib/src/email";

describe("insertPreheader", () => {
  it("inserts directly after the opening body tag", () => {
    const result = insertPreheader({
      html: '<html><body class="a" style="x"><p>Hi</p></body></html>',
      previewText: "Teaser",
    });
    expect(
      result.startsWith(
        '<html><body class="a" style="x"><span class="preheader"',
      ),
    ).toBe(true);
    expect(result.endsWith("</span><p>Hi</p></body></html>")).toBe(true);
  });

  it("matches the body tag case-insensitively and only once", () => {
    const result = insertPreheader({
      html: "<BODY><p>Hi</p><body></body></BODY>",
      previewText: "Teaser",
    });
    expect(result.match(/class="preheader"/g)).toHaveLength(1);
    expect(result.startsWith('<BODY><span class="preheader"')).toBe(true);
  });

  it("prepends when the markup has no body tag", () => {
    const result = insertPreheader({
      html: "<p>Hi</p>",
      previewText: "Teaser",
    });
    expect(result.startsWith('<span class="preheader"')).toBe(true);
    expect(result.endsWith("<p>Hi</p>")).toBe(true);
  });

  it("escapes markup in the preview text", () => {
    const result = buildPreheaderHtml('A <b>"bold"</b> & more');
    expect(result).toContain(
      "A &lt;b&gt;&quot;bold&quot;&lt;/b&gt; &amp; more",
    );
    expect(result).not.toContain("<b>");
  });

  it.each([undefined, null, "", "  \n "])(
    "returns the html untouched for %p",
    (previewText) => {
      expect(insertPreheader({ html: "<body>x</body>", previewText })).toBe(
        "<body>x</body>",
      );
    },
  );
});

describe("default code template", () => {
  it("ships without placeholder preheader text", () => {
    expect(defaultEmailBody).not.toContain("preheader");
    expect(defaultEmailBody).not.toContain("This is preheader text");
  });
});
