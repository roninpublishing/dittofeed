import { InputRule } from "@tiptap/core";
import { Typography } from "@tiptap/extension-typography";

export function isInsideLiquid(textBefore: string): boolean {
  const lastOpen = Math.max(
    textBefore.lastIndexOf("{{"),
    textBefore.lastIndexOf("{%"),
  );
  if (lastOpen === -1) {
    return false;
  }
  const lastClose = Math.max(
    textBefore.lastIndexOf("}}"),
    textBefore.lastIndexOf("%}"),
  );
  return lastClose < lastOpen;
}

export const LiquidSafeTypography = Typography.extend({
  addInputRules() {
    const rules = this.parent?.() ?? [];
    return rules.map(
      (rule) =>
        new InputRule({
          find: rule.find,
          handler: (props) => {
            const $from = props.state.doc.resolve(props.range.from);
            const textBefore = $from.parent.textBetween(
              0,
              $from.parentOffset,
              undefined,
              "\ufffc",
            );
            if (isInsideLiquid(textBefore)) {
              return null;
            }
            return rule.handler(props);
          },
        }),
    );
  },
});
