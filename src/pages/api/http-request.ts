import type { NextApiRequest, NextApiResponse } from "next";

type ProxyRequestBody = {
  method?: string;
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
};

type HttpStepOutput = {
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

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);
const BODY_LIMIT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

function isEmptyBody(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value as Record<string, unknown>).length === 0;
  }
  return false;
}

function truncateBodyText(text: string, limitBytes = BODY_LIMIT_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= limitBytes) return { text, truncated: false };
  const sliced = Buffer.from(text, "utf8").subarray(0, limitBytes);
  return { text: sliced.toString("utf8"), truncated: true };
}

function parseJsonBody(text: string): unknown | null {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<HttpStepOutput | { error: string }>,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { method, url, body, headers: extraHeaders, timeoutMs } = (req.body || {}) as ProxyRequestBody;
  const normalizedMethod = String(method || "GET").toUpperCase();

  if (!ALLOWED_METHODS.has(normalizedMethod)) {
    return res.status(400).json({ error: "Unsupported HTTP method" });
  }
  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({ error: "URL is required" });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url.trim());
  } catch {
    return res.status(400).json({ error: "Invalid URL" });
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return res.status(400).json({ error: "Only http and https URLs are supported" });
  }

  const hasBody = !isEmptyBody(body) && normalizedMethod !== "GET" && normalizedMethod !== "HEAD";
  const headers: Record<string, string> = {};
  if (extraHeaders && typeof extraHeaders === "object" && !Array.isArray(extraHeaders)) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) headers[String(k)] = String(v);
    }
  }
  if (hasBody && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["Content-Type"] = "application/json";
  }

  const started = Date.now();
  const effectiveTimeout = typeof timeoutMs === "number" && timeoutMs > 0 ? Math.min(timeoutMs, 60_000) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    const upstream = await fetch(parsedUrl.toString(), {
      method: normalizedMethod,
      headers: Object.keys(headers).length ? headers : undefined,
      body: hasBody
        ? typeof body === "string"
          ? body
          : JSON.stringify(body)
        : undefined,
      signal: controller.signal,
    });

    const rawText = await upstream.text();
    const { text: bodyText, truncated } = truncateBodyText(rawText, BODY_LIMIT_BYTES);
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
      method: normalizedMethod,
      headers: responseHeaders,
      bodyText,
      json,
      durationMs: Date.now() - started,
      truncated,
    };
    if (!upstream.ok) {
      output.error = `HTTP ${output.status}${output.statusText ? ` ${output.statusText}` : ""} al llamar ${output.url}`;
    }
    return res.status(200).json(output);
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === "AbortError";
    const output: HttpStepOutput = {
      ok: false,
      status: 0,
      statusText: "",
      url: parsedUrl.toString(),
      method: normalizedMethod,
      headers: {},
      bodyText: "",
      json: null,
      durationMs: Date.now() - started,
      truncated: false,
      error: isTimeout
        ? `Timeout del HTTP Request tras ${effectiveTimeout}ms`
        : `No se pudo conectar con la URL del HTTP Request: ${error instanceof Error ? error.message : String(error)}`,
    };
    return res.status(200).json(output);
  } finally {
    clearTimeout(timer);
  }
}
