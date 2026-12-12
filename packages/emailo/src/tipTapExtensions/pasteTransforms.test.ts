/**
 * @jest-environment jsdom
 */
import { Editor, JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

import { unwrapGoogleRedirectUrl } from "../googleRedirect";
import {
  normalizeLiquidQuotes,
  transformPastedEmailHtml,
  unwrapGoogleRedirectLinks,
} from "../pasteHtml";
import { toMjml } from "../toMjml";
import { Link } from "./link";
import { ParagraphSpacing } from "./paragraphSpacing";
import { PasteTransforms } from "./pasteTransforms";

class TestClipboardEvent extends Event {}

Object.assign(globalThis, { ClipboardEvent: TestClipboardEvent });

const EMPTY_RECT = {
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
  width: 0,
  height: 0,
  x: 0,
  y: 0,
  toJSON: () => ({}),
};

Object.assign(Element.prototype, {
  getClientRects: () => [],
  getBoundingClientRect: () => EMPTY_RECT,
});
Object.assign(Range.prototype, {
  getClientRects: () => [],
  getBoundingClientRect: () => EMPTY_RECT,
});

describe("unwrapGoogleRedirectUrl", () => {
  it("returns the decoded target", () => {
    expect(
      unwrapGoogleRedirectUrl(
        "https://www.google.com/url?q=https://example.com/read%3Fa%3D1%26b%3D2&sa=D&source=editors&ust=1&usg=x",
      ),
    ).toBe("https://example.com/read?a=1&b=2");
  });

  it("accepts the url parameter and bare google.com", () => {
    expect(
      unwrapGoogleRedirectUrl(
        "https://google.com/url?sa=t&url=https%3A%2F%2Fexample.org%2F",
      ),
    ).toBe("https://example.org/");
  });

  it.each([
    "https://www.google.com/search?q=https://example.com",
    "https://www.google.com/url?q=javascript:alert(1)",
    "https://www.google.com/url?sa=D",
    "https://notgoogle.com/url?q=https://example.com",
    "not a url",
  ])("leaves %p alone", (href) => {
    expect(unwrapGoogleRedirectUrl(href)).toBeNull();
  });
});

describe("unwrapGoogleRedirectLinks", () => {
  it("rewrites only redirect hrefs and escapes the target", () => {
    const html =
      '<a href="https://www.google.com/url?q=https://example.com/a%3Fx%3D1%26y%3D2&amp;sa=D&amp;source=editors">a</a>' +
      '<a href="https://keep.example/b">b</a>';
    expect(unwrapGoogleRedirectLinks(html)).toBe(
      '<a href="https://example.com/a?x=1&amp;y=2">a</a><a href="https://keep.example/b">b</a>',
    );
  });
});

describe("normalizeLiquidQuotes", () => {
  it("straightens curly quotes only inside liquid", () => {
    expect(
      normalizeLiquidQuotes(
        "\u201CHi\u201D {{ user.a | default: \u201Cfriend\u201D }} {% if b == \u2018x\u2019 %}it\u2019s",
      ),
    ).toBe("\u201CHi\u201D {{ user.a | default: \"friend\" }} {% if b == 'x' %}it\u2019s");
  });

  it("handles entity-encoded quotes in pasted html", () => {
    expect(
      transformPastedEmailHtml(
        "<p>{{ user.a | default: &ldquo;x&rdquo; }}</p>",
      ),
    ).toBe('<p>{{ user.a | default: "x" }}</p>');
  });
});

describe("paste into the editor", () => {
  let editor: Editor;

  beforeEach(() => {
    editor = new Editor({
      extensions: [StarterKit, Link, ParagraphSpacing, PasteTransforms],
      content: "<p></p>",
    });
  });

  afterEach(() => {
    editor.destroy();
  });

  it("unwraps google links and keeps paragraph margins", () => {
    editor.view.pasteHTML(
      '<p style="margin-top:0pt;margin-bottom:12pt"><a href="https://www.google.com/url?q=https://example.com/read-more&amp;sa=D">Read</a></p>' +
        '<p style="margin-top:0pt;margin-bottom:12pt">Second</p>' +
        "<p>Third</p>",
    );
    const json = editor.getJSON();
    const paragraphs = (json.content ?? []).filter(
      (node: JSONContent) => node.content?.length,
    );
    expect(paragraphs[1]?.attrs?.marginBottom).toBe("12pt");
    expect(paragraphs[0]?.content?.[0]?.marks?.[0]?.attrs?.href).toBe(
      "https://example.com/read-more",
    );

    const mjml = toMjml({ content: json, mode: "render" });
    expect(mjml).toContain(
      '<p style="margin-top: 24px; margin-bottom: 12pt;">Second</p>',
    );
  });
});
