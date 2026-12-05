// safe property read on untrusted JSON
export function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || !(key in value))
    return undefined;
  const found: unknown = Reflect.get(value, key);
  return found;
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value.map((item: unknown) => item) : [];
}
