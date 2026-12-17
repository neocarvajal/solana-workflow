export type TemplateContext = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function getByPath(source: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      if (key === "length") return current.length;
      const index = Number(key);
      return Number.isInteger(index) ? current[index] : undefined;
    }
    if (typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[key];
  }, source);
}

function stringifyTemplateValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Resolves `{{path.to.value}}` placeholders inside a string using `context`.
 * Missing/empty values resolve to an empty string (consistent with alerts).
 */
export function resolveTemplateString(template: string, context: TemplateContext): string {
  const source = asRecord(context);
  return String(template).replace(/\{\{\s*([\w.[\]]+)\s*\}\}/g, (_token, path: string) => {
    const normalizedPath = path.replace(/\[(\d+)\]/g, ".$1");
    const value = getByPath(source, normalizedPath);
    if (value === undefined || value === null) return "";
    return stringifyTemplateValue(value);
  });
}

const EXACT_TEMPLATE_RE = /^\s*\{\{\s*([\w.[\]]+)\s*\}\}\s*$/;

/**
 * Deep-resolves templates in strings contained by objects/arrays/primitives.
 * Non-string primitives are returned as-is.
 * When a string is exactly one `{{path}}` placeholder, the raw typed value is
 * preserved (number/boolean/object/null) instead of being stringified.
 */
export function resolveTemplates<T>(value: T, context: TemplateContext): T {
  if (typeof value === "string") {
    const exact = value.match(EXACT_TEMPLATE_RE);
    if (exact) {
      const normalizedPath = exact[1].replace(/\[(\d+)\]/g, ".$1");
      const resolved = getByPath(asRecord(context), normalizedPath);
      return (resolved === undefined ? "" : resolved) as unknown as T;
    }
    return resolveTemplateString(value, context) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplates(item, context)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = resolveTemplates(inner, context);
    }
    return out as T;
  }
  return value;
}
