import { transformPastedEmailHtml } from "./pasteHtml";

const REMOVED_ELEMENTS = [
  "script",
  "style",
  "meta",
  "link",
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "form",
  "noscript",
  "title",
];
const URL_ATTRIBUTES = ["href", "src", "xlink:href", "action", "formaction"];
const SCRIPT_URL = /^(?:javascript|vbscript|data:text\/html)/i;

export function sanitizePastedHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.body
    .querySelectorAll(REMOVED_ELEMENTS.join(","))
    .forEach((element) => element.remove());
  doc.body.querySelectorAll("*").forEach((element) => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (
        name.startsWith("on") ||
        (URL_ATTRIBUTES.includes(name) &&
          SCRIPT_URL.test(attribute.value.replace(/\s/g, "")))
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  });
  return transformPastedEmailHtml(
    doc.body.innerHTML.replace(/<!--[\s\S]*?-->/g, "").trim(),
  );
}

type ClipboardReader = Pick<DataTransfer, "types" | "getData">;

export function getPastedHtmlForCodeEditor(
  clipboard: ClipboardReader | null | undefined,
): string | null {
  if (!clipboard) {
    return null;
  }
  const types = Array.from(clipboard.types);
  // vscode clipboard
  if (types.includes("vscode-editor-data")) {
    return null;
  }
  const html = clipboard.getData("text/html");
  if (!html.trim()) {
    return null;
  }
  const sanitized = sanitizePastedHtml(html);
  return sanitized.length > 0 ? sanitized : null;
}
