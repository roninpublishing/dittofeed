/**
 * @jest-environment jsdom
 */
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

import { isInsideLiquid, LiquidSafeTypography } from "./liquidSafeTypography";

function createEditor(): Editor {
  return new Editor({
    extensions: [StarterKit, LiquidSafeTypography],
    content: "<p></p>",
  });
}

function typeText(editor: Editor, text: string) {
  for (const char of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (handler) =>
      handler(editor.view, from, to, char),
    );
    if (!handled) {
      editor.view.dispatch(editor.state.tr.insertText(char, from, to));
    }
  }
}

describe("isInsideLiquid", () => {
  it.each([
    ["{{ user.name | default: ", true],
    ["{% if a ", true],
    ["{{ a }} and ", false],
    ["{% if a %}text {{ b }} ", false],
    ["plain text ", false],
    ["{{ a }} {% if b ", true],
  ])("classifies %p as %p", (text, expected) => {
    expect(isInsideLiquid(text)).toBe(expected);
  });
});

describe("LiquidSafeTypography", () => {
  let editor: Editor;

  beforeEach(() => {
    editor = createEditor();
  });

  afterEach(() => {
    editor.destroy();
  });

  it("keeps straight quotes inside typed output tags", () => {
    typeText(editor, 'Dear {{ user.firstName | default: "friend" }}');
    expect(editor.getText()).toBe('Dear {{ user.firstName | default: "friend" }}');
  });

  it("keeps single quotes and operators inside typed logic tags", () => {
    typeText(editor, "{% if user.a != 'x' and user.b >= 3 %}");
    expect(editor.getText()).toBe("{% if user.a != 'x' and user.b >= 3 %}");
  });

  it("still substitutes typography outside liquid", () => {
    typeText(editor, 'He said "hi" ');
    expect(editor.getText()).toBe("He said \u201Chi\u201D ");
  });

  it("resumes substitution after a tag closes", () => {
    typeText(editor, '{{ user.a | default: "x" }} "q"');
    expect(editor.getText()).toBe('{{ user.a | default: "x" }} \u201Cq\u201D');
  });
});
