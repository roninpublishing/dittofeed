export type InlineTemplatePlan = "none" | "wait" | "reuse" | "create";

export function planInlineTemplate({
  isAttached,
  lookupSettled,
  inlineTemplateExists,
}: {
  isAttached: boolean;
  lookupSettled: boolean;
  inlineTemplateExists: boolean;
}): InlineTemplatePlan {
  if (isAttached) {
    return "none";
  }
  if (!lookupSettled) {
    return "wait";
  }
  return inlineTemplateExists ? "reuse" : "create";
}
