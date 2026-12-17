import { resolveTemplates, type TemplateContext } from "./template.ts";

export const HTTP_BODY_LIMIT_BYTES = 256 * 1024;
export const HTTP_TIMEOUT_MS = 15_000;

export type HttpStepOutput = {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
  json: unknown | null;
  durationMs: number;
  truncated: boolean;
  error?: string;
};

export type HttpStepParams = {
  method?: string;
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);

export function normalizeHttpMethod(value: unknown): string {
  const method = String(value || "GET").toUpperCase();
  return ALLOWED_METHODS.has(method) ? method : "GET";
}

export function isEmptyBody(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value as Record<string, unknown>).length === 0;
  }
  return false;
}

export function truncateBodyText(text: string, limitBytes = HTTP_BODY_LIMIT_BYTES): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.length <= limitBytes) return { text, truncated: false };
  const sliced = bytes.slice(0, limitBytes);
  return { text: new TextDecoder().decode(sliced), truncated: true };
}

export function parseJsonBody(text: string): unknown | null {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function resolveHttpParams(
  params: HttpStepParams,
  context: TemplateContext,
): { method: string; url: string; body: unknown; headers: Record<string, string> } {
  const resolved = resolveTemplates(
    {
      method: params.method ?? "GET",
      url: params.url ?? "",
      body: params.body,
      headers: params.headers ?? {},
    },
    context,
  );

  const method = normalizeHttpMethod(resolved.method);
  const url = String(resolved.url || "").trim();
  const headers = (resolved.headers && typeof resolved.headers === "object" && !Array.isArray(resolved.headers))
    ? Object.fromEntries(
        Object.entries(resolved.headers as Record<string, unknown>)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => [String(k), String(v)]),
      )
    : {};

  return { method, url, body: resolved.body, headers };
}

export function buildHttpErrorMessage(output: Pick<HttpStepOutput, "status" | "statusText" | "url" | "error" | "truncated" | "json" | "bodyText">): string {
  if (output.error) return output.error;
  return `HTTP ${output.status}${output.statusText ? ` ${output.statusText}` : ""} al llamar ${output.url}`;
}

export function summarizeHttpOutputForLog(output: HttpStepOutput): string {
  const previewSource = output.json !== null
    ? JSON.stringify(output.json)
    : output.bodyText;
  const preview = previewSource.replace(/\s+/g, " ").trim().slice(0, 180);
  const suffix = preview ? ` — ${preview}${previewSource.length > 180 ? "…" : ""}` : "";
  return `${output.method} ${output.url} → ${output.status}${suffix}`;
}

export async function executeHttpStep(
  params: HttpStepParams,
  context: TemplateContext,
  options?: { timeoutMs?: number; maxBodyBytes?: number },
): Promise<HttpStepOutput> {
  const timeoutMs = options?.timeoutMs ?? HTTP_TIMEOUT_MS;
  const maxBodyBytes = options?.maxBodyBytes ?? HTTP_BODY_LIMIT_BYTES;
  const { method, url, body, headers: extraHeaders } = resolveHttpParams(params, context);
  const started = Date.now();

  if (!url) {
    return {
      ok: false,
      status: 0,
      statusText: "",
      url,
      method,
      headers: {},
      bodyText: "",
      json: null,
      durationMs: Date.now() - started,
      truncated: false,
      error: "Falta la URL del HTTP Request",
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return {
      ok: false,
      status: 0,
      statusText: "",
      url,
      method,
      headers: {},
      bodyText: "",
      json: null,
      durationMs: Date.now() - started,
      truncated: false,
      error: "URL inválida en HTTP Request",
    };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      ok: false,
      status: 0,
      statusText: "",
      url,
      method,
      headers: {},
      bodyText: "",
      json: null,
      durationMs: Date.now() - started,
      truncated: false,
      error: "Solo se permiten URLs http/https en HTTP Request",
    };
  }

  const hasBody = !isEmptyBody(body) && method !== "GET" && method !== "HEAD";
  const headers: Record<string, string> = { ...extraHeaders };
  if (hasBody && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["Content-Type"] = "application/json";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const upstream = await fetch(parsedUrl.toString(), {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: hasBody ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      signal: controller.signal,
    });

    const rawText = await upstream.text();
    const { text: bodyText, truncated } = truncateBodyText(rawText, maxBodyBytes);
    const responseHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    const json = parseJsonBody(bodyText);
    const output: HttpStepOutput = {
      ok: upstream.ok,
      status: upstream.status,
      statusText: upstream.statusText || "",
      url: parsedUrl.toString(),
      method,
      headers: responseHeaders,
      bodyText,
      json,
      durationMs: Date.now() - started,
      truncated,
    };
    if (!upstream.ok) {
      output.error = buildHttpErrorMessage(output);
    }
    return output;
  } catch (error) {
    const isTimeout = error instanceof DOMException
      ? error.name === "AbortError"
      : (error instanceof Error && error.name === "AbortError");
    return {
      ok: false,
      status: 0,
      statusText: "",
      url: parsedUrl.toString(),
      method,
      headers: {},
      bodyText: "",
      json: null,
      durationMs: Date.now() - started,
      truncated: false,
      error: isTimeout
        ? `Timeout del HTTP Request tras ${timeoutMs}ms`
        : `No se pudo conectar con la URL del HTTP Request: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
