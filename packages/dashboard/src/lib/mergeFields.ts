export interface MergeFieldOption {
  name: string;
  suggested: boolean;
}

export const SUGGESTED_FIRST_NAME_PROPERTY = "firstName";

const FIRST_NAME_PATTERN = /^first[\s_-]?name$/i;
const LIQUID_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function mergeFieldExpression(propertyName: string): string {
  const reference = LIQUID_IDENTIFIER.test(propertyName)
    ? `user.${propertyName}`
    : `user['${propertyName.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}']`;
  return `{{ ${reference} | default: "" }}`;
}

export function getMergeFieldOptions(
  propertyNames: string[],
): MergeFieldOption[] {
  const sorted = Array.from(new Set(propertyNames)).sort((a, b) =>
    a.localeCompare(b),
  );
  const options: MergeFieldOption[] = sorted.map((name) => ({
    name,
    suggested: false,
  }));
  if (!sorted.some((name) => FIRST_NAME_PATTERN.test(name))) {
    options.unshift({ name: SUGGESTED_FIRST_NAME_PROPERTY, suggested: true });
  }
  return options;
}

export function insertAtSelection({
  value,
  selectionStart,
  selectionEnd,
  insertion,
}: {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  insertion: string;
}): { value: string; caret: number } {
  const start = Math.min(selectionStart ?? value.length, value.length);
  const end = Math.min(selectionEnd ?? start, value.length);
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  return {
    value: `${value.slice(0, from)}${insertion}${value.slice(to)}`,
    caret: from + insertion.length,
  };
}
