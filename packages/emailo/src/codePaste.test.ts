/**
 * @jest-environment jsdom
 */
import { getPastedHtmlForCodeEditor, sanitizePastedHtml } from "./codePaste";

function clipboard(data: Record<string, string>) {
  return {
    types: Object.keys(data),
    getData: (type: string) => data[type] ?? "",
  };
}

describe("sanitizePastedHtml", () => {
  it("drops scripts, styles, handlers and script urls but keeps inline styles", () => {
    const result = sanitizePastedHtml(
      '<meta charset="utf-8"><style>p{color:red}</style><script>alert(1)</script>' +
        '<p style="font-family:Georgia;margin-bottom:12pt" onclick="evil()">' +
        '<a href="javascript:alert(1)">bad</a> <a href=" java\nscript:alert(2)">worse</a> ' +
        '<a href="https://ronin.test/ok">ok</a></p><!--StartFragment-->',
    );
    expect(result).not.toMatch(/<script|<style|<meta|onclick|javascript|java\s*script/i);
    expect(result).not.toContain("StartFragment");
    expect(result).toContain('style="font-family:Georgia;margin-bottom:12pt"');
    expect(result).toContain('<a href="https://ronin.test/ok">ok</a>');
  });

  it("unwraps google redirects and straightens quotes inside liquid", () => {
    const result = sanitizePastedHtml(
      '<p>Hi {{ user.name | default: \u201Cfriend\u201D }}</p>' +
        '<a href="https://www.google.com/url?q=https://ronin.test/a%3Fx%3D1&amp;sa=D">a</a>',
    );
    expect(result).toContain('{{ user.name | default: "friend" }}');
    expect(result).toContain('href="https://ronin.test/a?x=1"');
  });
});

describe("getPastedHtmlForCodeEditor", () => {
  it("returns sanitized html when the clipboard has text/html", () => {
    expect(
      getPastedHtmlForCodeEditor(
        clipboard({
          "text/html": "<p><b>Bold</b><script>x()</script></p>",
          "text/plain": "Bold",
        }),
      ),
    ).toBe("<p><b>Bold</b></p>");
  });

  it("returns null for plain text only clipboards", () => {
    expect(
      getPastedHtmlForCodeEditor(clipboard({ "text/plain": "<p>raw</p>" })),
    ).toBeNull();
    expect(getPastedHtmlForCodeEditor(null)).toBeNull();
  });

  it("keeps plain text for code copied from an editor", () => {
    expect(
      getPastedHtmlForCodeEditor(
        clipboard({
          "text/html": '<div style="color:#fff"><span>&lt;p&gt;</span></div>',
          "text/plain": "<p>",
          "vscode-editor-data": "{}",
        }),
      ),
    ).toBeNull();
  });
});
