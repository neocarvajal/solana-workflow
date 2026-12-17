import type { NextApiRequest, NextApiResponse } from "next";

type ProxyRequestBody = {
  method?: string;
  url?: string;
  body?: unknown;
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { method, url, body } = (req.body || {}) as ProxyRequestBody;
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

  const hasBody = body !== undefined && body !== null &&
    !(typeof body === "string" && body.trim() === "") &&
    !(typeof body === "object" && Object.keys(body).length === 0);

  let upstream: Response;
  try {
    upstream = await fetch(parsedUrl.toString(), {
      method: normalizedMethod,
      headers: hasBody ? { "Content-Type": "application/json" } : undefined,
      body: hasBody
        ? typeof body === "string"
          ? body
          : JSON.stringify(body)
        : undefined,
    });
  } catch (error) {
    return res.status(502).json({
      error: "No se pudo conectar con la URL del HTTP Request",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const text = await upstream.text();
  res.status(upstream.status);
  const contentType = upstream.headers.get("content-type");
  if (contentType) res.setHeader("Content-Type", contentType);

  if (!text) return res.end();
  return res.send(text);
}
