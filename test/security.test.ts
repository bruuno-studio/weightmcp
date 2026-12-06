import { describe, expect, it } from "vitest";
import { handleMcpRequest } from "../src/mcp";
import { MAX_PROMPT_LENGTH } from "../src/parser";
import {
  CORS_HEADERS,
  MAX_PAYLOAD_BYTES,
  SECURITY_HEADERS,
  applySecurityHeaders,
  createJsonResponse,
  handleCorsPreflight,
  readBoundedBody,
  validateContentType,
  validateMethod,
} from "../src/security";

const MCP_URL = "https://weightmcp.pages.dev/mcp";

function assertSecurityHeaders(headers: Headers): void {
  expect(headers.get("x-content-type-options")).toBe("nosniff");
  expect(headers.get("x-frame-options")).toBe("DENY");
  expect(headers.get("referrer-policy")).toBe("no-referrer");
  const csp = headers.get("content-security-policy");
  expect(csp).toBeTruthy();
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
}

function assertNoStackTrace(rawText: string): void {
  expect(rawText).not.toMatch(/\bat\s+[^\s]+\s*\(/);
  expect(rawText).not.toContain("src/");
  expect(rawText).not.toContain(".ts:");
}

function makePostRequest(
  body: BodyInit | null,
  headers: Record<string, string> = {}
): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body,
  });
}

describe("security constants and header helpers", () => {
  it("exports 16 KB payload limit and required security/CORS headers", () => {
    expect(MAX_PAYLOAD_BYTES).toBe(16384);
    expect(SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
    expect(SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(SECURITY_HEADERS["Referrer-Policy"]).toBe("no-referrer");
    expect(SECURITY_HEADERS["Content-Security-Policy"]).toContain(
      "default-src 'none'"
    );
    expect(CORS_HEADERS["Access-Control-Allow-Methods"]).toContain("POST");
    expect(CORS_HEADERS["Access-Control-Allow-Methods"]).toContain("OPTIONS");
  });

  it("applies security and CORS headers via applySecurityHeaders and createJsonResponse", async () => {
    const headers = applySecurityHeaders({ "X-Custom": "1" });
    assertSecurityHeaders(headers);
    expect(headers.get("x-custom")).toBe("1");
    expect(headers.get("access-control-allow-origin")).toBe("*");

    const resp = createJsonResponse({ ok: true }, 200);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("application/json");
    assertSecurityHeaders(resp.headers);
    expect(await resp.json()).toEqual({ ok: true });
  });
});

describe("HTTP method and CORS preflight guards", () => {
  it("rejects GET, PUT, DELETE, and PATCH with HTTP 405 and Allow: POST, OPTIONS", async () => {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const req = new Request(MCP_URL, { method });

      const direct = validateMethod(req);
      expect(direct).not.toBeNull();
      expect(direct?.status).toBe(405);
      expect(direct?.headers.get("allow")).toBe("POST, OPTIONS");
      assertSecurityHeaders(direct!.headers);

      const res = await handleMcpRequest(req);
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST, OPTIONS");
      assertSecurityHeaders(res.headers);
    }
  });

  it("handles OPTIONS preflight with 204 and CORS + security headers", async () => {
    const req = new Request(MCP_URL, { method: "OPTIONS" });
    expect(validateMethod(req)).toBeNull();

    const direct = handleCorsPreflight(req);
    expect(direct.status).toBe(204);
    expect(direct.headers.get("access-control-allow-origin")).toBe("*");
    expect(direct.headers.get("access-control-allow-methods")).toContain("POST");
    expect(direct.headers.get("access-control-allow-methods")).toContain(
      "OPTIONS"
    );
    assertSecurityHeaders(direct.headers);

    const res = await handleMcpRequest(req);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    assertSecurityHeaders(res.headers);
  });
});

describe("Content-Type validation", () => {
  it("rejects missing or non-JSON Content-Type on POST with HTTP 415", async () => {
    const invalidRequests = [
      new Request(MCP_URL, { method: "POST", body: "{}" }),
      new Request(MCP_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      }),
      new Request(MCP_URL, {
        method: "POST",
        headers: { "Content-Type": "multipart/form-data; boundary=abc" },
        body: "--abc--",
      }),
    ];

    for (const req of invalidRequests) {
      const direct = validateContentType(req);
      expect(direct).not.toBeNull();
      expect(direct?.status).toBe(415);
      assertSecurityHeaders(direct!.headers);

      const res = await handleMcpRequest(req);
      expect(res.status).toBe(415);
      assertSecurityHeaders(res.headers);
    }
  });

  it("accepts application/json and application/json; charset=utf-8", async () => {
    const validTypes = [
      "application/json",
      "application/json; charset=utf-8",
      "APPLICATION/JSON; charset=UTF-8",
    ];

    for (const contentType of validTypes) {
      const req = new Request(MCP_URL, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });

      expect(validateContentType(req)).toBeNull();
      const res = await handleMcpRequest(req);
      expect(res.status).toBe(200);
      assertSecurityHeaders(res.headers);
    }
  });
});

describe("16 KB payload size enforcement", () => {
  it("rejects payloads > 16 KB via Content-Length header with HTTP 413 before JSON parsing", async () => {
    // Deliberately malformed JSON body so a 413 proves rejection happened before JSON.parse.
    const req = makePostRequest("{invalid json", {
      "Content-Length": String(MAX_PAYLOAD_BYTES + 1),
    });

    const bounded = await readBoundedBody(req);
    expect(bounded.ok).toBe(false);
    if (!bounded.ok) {
      expect(bounded.response.status).toBe(413);
      assertSecurityHeaders(bounded.response.headers);
    }

    const req2 = makePostRequest("{invalid json", {
      "Content-Length": String(MAX_PAYLOAD_BYTES + 100),
    });
    const res = await handleMcpRequest(req2);
    expect(res.status).toBe(413);
    assertSecurityHeaders(res.headers);
  });

  it("rejects raw bodies > 16,384 bytes without Content-Length header with HTTP 413 before JSON parsing", async () => {
    const oversizedMalformed = "{".repeat(MAX_PAYLOAD_BYTES + 1);
    const req = makePostRequest(oversizedMalformed);
    expect(req.headers.get("content-length")).toBeNull();

    const res = await handleMcpRequest(req);
    expect(res.status).toBe(413);
    assertSecurityHeaders(res.headers);
    const text = await res.text();
    assertNoStackTrace(text);
  });

  it("rejects chunked streaming bodies exceeding 16 KB without Content-Length header", async () => {
    const encoder = new TextEncoder();
    const chunk = encoder.encode("x".repeat(4096));
    let count = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count < 5) {
          controller.enqueue(chunk);
          count++;
        } else {
          controller.close();
        }
      },
    });

    const req = new Request(MCP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    const bounded = await readBoundedBody(req);
    expect(bounded.ok).toBe(false);
    if (!bounded.ok) {
      expect(bounded.response.status).toBe(413);
      assertSecurityHeaders(bounded.response.headers);
    }
  });

  it("counts UTF-8 bytes accurately and accepts payloads <= 16 KB", async () => {
    // 16,384 ASCII bytes exactly should pass readBoundedBody.
    const exactBody = "a".repeat(MAX_PAYLOAD_BYTES);
    const exactReq = makePostRequest(exactBody);
    const exactBounded = await readBoundedBody(exactReq);
    expect(exactBounded.ok).toBe(true);

    // Multi-byte UTF-8: 6,000 3-byte chars = 18,000 bytes > 16,384 even though string.length < 16,384.
    const multibyteBody = "\u2603".repeat(6000);
    expect(multibyteBody.length).toBeLessThan(MAX_PAYLOAD_BYTES);
    const multibyteReq = makePostRequest(multibyteBody);
    const multibyteBounded = await readBoundedBody(multibyteReq);
    expect(multibyteBounded.ok).toBe(false);
    if (!multibyteBounded.ok) {
      expect(multibyteBounded.response.status).toBe(413);
      assertSecurityHeaders(multibyteBounded.response.headers);
    }

    // Valid MCP JSON-RPC payload under 16 KB succeeds.
    const validPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: "size-ok",
      method: "tools/call",
      params: {
        name: "compile_weighted_prompt",
        arguments: {
          prompt: "a".repeat(3500),
          target_model: "general",
        },
      },
    });
    expect(new TextEncoder().encode(validPayload).byteLength).toBeLessThanOrEqual(
      MAX_PAYLOAD_BYTES
    );

    const validRes = await handleMcpRequest(makePostRequest(validPayload));
    expect(validRes.status).toBe(200);
    assertSecurityHeaders(validRes.headers);
  });
});

describe("malformed JSON and prompt length hardening", () => {
  it("returns clean JSON-RPC -32700 with security headers and zero stack traces on malformed JSON", async () => {
    const req = makePostRequest('{"jsonrpc": "2.0", "method": ');
    const res = await handleMcpRequest(req);

    expect(res.status).toBe(400);
    assertSecurityHeaders(res.headers);

    const rawText = await res.text();
    assertNoStackTrace(rawText);

    const parsed = JSON.parse(rawText) as {
      jsonrpc: string;
      id: unknown;
      error: { code: number; message: string };
    };
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.error.code).toBe(-32700);
    expect(parsed.error.message.length).toBeGreaterThan(0);
  });

  it("rejects prompts exceeding 4,000 characters with JSON-RPC -32602 and zero prompt echo or stack traces", async () => {
    const secretSentinel = "SENSITIVE_PROMPT_MARKER_9981";
    const oversizedPrompt =
      secretSentinel + "x".repeat(MAX_PROMPT_LENGTH - secretSentinel.length + 1);
    expect(oversizedPrompt.length).toBe(MAX_PROMPT_LENGTH + 1);

    const req = makePostRequest(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "compile_weighted_prompt",
          arguments: {
            prompt: oversizedPrompt,
            target_model: "general",
          },
        },
      })
    );

    const res = await handleMcpRequest(req);
    assertSecurityHeaders(res.headers);

    const rawText = await res.text();
    assertNoStackTrace(rawText);
    expect(rawText).not.toContain(secretSentinel);

    const parsed = JSON.parse(rawText) as {
      jsonrpc: string;
      id: number;
      error: { code: number; message: string };
    };
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(42);
    expect(parsed.error.code).toBe(-32602);

    // Also verify prompts/get rejects > 4,000 char prompts with -32602 and zero prompt echo.
    const promptGetReq = makePostRequest(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 43,
        method: "prompts/get",
        params: {
          name: "weight",
          arguments: {
            prompt: oversizedPrompt,
          },
        },
      })
    );
    const promptGetRes = await handleMcpRequest(promptGetReq);
    assertSecurityHeaders(promptGetRes.headers);
    const promptGetRaw = await promptGetRes.text();
    assertNoStackTrace(promptGetRaw);
    expect(promptGetRaw).not.toContain(secretSentinel);
    const promptGetParsed = JSON.parse(promptGetRaw) as {
      jsonrpc: string;
      id: number;
      error: { code: number; message: string };
    };
    expect(promptGetParsed.error.code).toBe(-32602);
  });
});
