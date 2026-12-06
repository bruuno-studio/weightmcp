import {
  MAX_NESTING_DEPTH,
  MAX_PARSED_TOKENS,
  MAX_PROMPT_LENGTH,
} from "./parser";

export const MAX_PAYLOAD_BYTES = 16 * 1024;
export const MAX_PROMPT_CHARS = MAX_PROMPT_LENGTH;
export const MAX_BRACKET_DEPTH = MAX_NESTING_DEPTH;
export const MAX_TOKENS = MAX_PARSED_TOKENS;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
};

export const CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export type BoundedBodyResult =
  | { ok: true; text: string }
  | { ok: false; response: Response };

export function applySecurityHeaders(headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    result.set(key, value);
  }
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    result.set(key, value);
  }
  return result;
}

export function createJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const headers = applySecurityHeaders(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

export function handleCorsPreflight(_request: Request): Response {
  return new Response(null, {
    status: 204,
    headers: applySecurityHeaders(),
  });
}

export function validateMethod(request: Request): Response | null {
  const method = request.method.toUpperCase();
  if (method === "POST" || method === "OPTIONS") {
    return null;
  }
  return createJsonResponse(
    { error: "Method Not Allowed" },
    405,
    { Allow: "POST, OPTIONS" },
  );
}

export function validateContentType(request: Request): Response | null {
  if (request.method.toUpperCase() !== "POST") {
    return null;
  }
  const contentType = request.headers.get("content-type");
  if (!contentType) {
    return createJsonResponse(
      { error: "Unsupported Media Type: Content-Type must be application/json." },
      415,
    );
  }

  const semicolonIndex = contentType.indexOf(";");
  const mediaType = (
    semicolonIndex === -1 ? contentType : contentType.slice(0, semicolonIndex)
  )
    .trim()
    .toLowerCase();

  if (mediaType !== "application/json") {
    return createJsonResponse(
      { error: "Unsupported Media Type: Content-Type must be application/json." },
      415,
    );
  }

  return null;
}

function createPayloadTooLargeResponse(): Response {
  return createJsonResponse(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32000,
        message: "Payload Too Large: maximum request size is 16 KB.",
      },
    },
    413,
  );
}

function parseUnsignedInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) {
      return null;
    }
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export async function readBoundedBody(
  request: Request,
  maxBytes = MAX_PAYLOAD_BYTES,
): Promise<BoundedBodyResult> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = parseUnsignedInt(contentLengthHeader);
    if (declaredBytes !== null && declaredBytes > maxBytes) {
      return { ok: false, response: createPayloadTooLargeResponse() };
    }
  }

  if (!request.body) {
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      return { ok: false, response: createPayloadTooLargeResponse() };
    }
    const text = new TextDecoder("utf-8").decode(new Uint8Array(buffer));
    return { ok: true, text };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation errors after enforcing the payload bound.
          }
          return { ok: false, response: createPayloadTooLargeResponse() };
        }
        chunks.push(value);
      }
    }
  } catch {
    return {
      ok: false,
      response: createJsonResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error: unable to read request body.",
          },
        },
        400,
      ),
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when the stream is already closed or cancelled.
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder("utf-8").decode(combined);
  return { ok: true, text };
}
