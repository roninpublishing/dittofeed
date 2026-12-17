import { Extension } from "@tiptap/core";

import { parseParagraphMargin } from "../spacing";

export const ParagraphSpacing = Extension.create({
  name: "paragraphSpacing",

  addGlobalAttributes() {
    return [
      {
        types: ["paragraph"],
        attributes: {
          marginBottom: {
            default: null,
            parseHTML: (element) =>
              parseParagraphMargin(element.style.marginBottom),
            renderHTML: (attributes) => {
              const marginBottom = parseParagraphMargin(
                attributes.marginBottom,
              );
              return marginBottom
                ? { style: `margin-bottom: ${marginBottom}` }
                : {};
            },
          },
        },
      },
    ];
  },
});
