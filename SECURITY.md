# Security Policy

## Reporting a Vulnerability

If you discover a security issue in WeightMCP, please report it responsibly through GitHub Security Advisories (private vulnerability reporting) on this repository rather than opening a public issue.

Please include:

- A concise description of the issue and potential impact.
- Minimal reproduction steps or a proof-of-concept payload.
- The affected file or endpoint.

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.

## Security Architecture

WeightMCP is designed as a hardened, stateless edge service for Cloudflare Pages and Pages Functions with a minimal attack surface:

- **Stateless & Zero Storage:** No Cloudflare KV, D1, R2, Durable Objects, cookies, or sessions are used. Nothing is persisted across requests.
- **Zero Logging of User Input:** Prompts, arguments, and user payloads are never logged to stdout/stderr or sent to external telemetry services.
- **Zero Outbound Network Calls:** The server never invokes outbound `fetch()` calls and makes zero server-side LLM calls. All compilation runs locally in deterministic TypeScript.
- **Strict Payload Cap (16 KB):** The `/mcp` endpoint enforces a hard `16,384`-byte (`16 KB`) body limit using both an upfront `Content-Length` check and bounded stream reading **before** calling `JSON.parse()`. Oversized requests immediately receive `HTTP 413 Payload Too Large`.
- **Bounded Prompt & Parser Complexity (Zero ReDoS):**
  - **4,000-character prompt limit** enforced at schema validation and defensively inside the parser.
  - **10-level bracket nesting depth cap** preventing deep-nesting amplification and bounding stack usage to `O(1)`.
  - **100-token parsed output cap** bounding response size and downstream memory usage.
  - **Guaranteed linear-time `O(n)` parser** built with single-pass iterative scanning, zero recursion, and zero backtracking or nested regular expressions.
- **Strict HTTP Method & Content-Type Guards:**
  - `/mcp` accepts only `POST` and `OPTIONS`; all other methods return `HTTP 405 Method Not Allowed` with `Allow: POST, OPTIONS`.
  - `POST /mcp` requires `Content-Type: application/json`; other media types return `HTTP 415 Unsupported Media Type`.
- **Safe Error Handling:** Error responses use clean JSON-RPC 2.0 / HTTP JSON payloads with zero stack traces, internal paths, or echoed user prompts.
- **Strict Security Headers & CSP:** Both static landing-page assets (`public/_headers`) and `/mcp` API responses enforce `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a strict `Content-Security-Policy` (no inline scripts, no external scripts or fonts, no third-party origins). `/mcp` responses also enforce `Cache-Control: no-store`.
