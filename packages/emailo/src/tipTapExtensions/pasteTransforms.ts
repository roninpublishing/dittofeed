import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";

import { normalizeLiquidQuotes, transformPastedEmailHtml } from "../pasteHtml";

export const PasteTransforms = Extension.create({
  name: "pasteTransforms",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("pasteTransforms"),
        props: {
          transformPastedHTML: transformPastedEmailHtml,
          transformPastedText: normalizeLiquidQuotes,
        },
      }),
    ];
  },
});
