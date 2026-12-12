const PARAGRAPH_MARGIN = /^\d+(\.\d+)?(px|pt)$/;

export function parseParagraphMargin(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return PARAGRAPH_MARGIN.test(trimmed) ? trimmed : null;
}
