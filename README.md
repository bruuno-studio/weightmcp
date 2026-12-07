# WeightMCP

**Bring back prompt weights.**

WeightMCP is an open-source, stateless [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server and interactive web inspector.

- **Live Weight Inspector:** [https://weightmcp.pages.dev](https://weightmcp.pages.dev)
- **Hosted MCP Endpoint:** `https://weightmcp.pages.dev/mcp`

It lets you write classic weighted prompts (`(emphasis)`, `((strong))`, `[de-emphasis]`, `(explicit:1.4)`, `"locked spans"`, `[blend:A:0.5]`, `--no negatives`, and `(@img1:style:1.3)`) and compiles them in a deterministic, single-pass `O(n)` TypeScript parser into a compact natural-language rewriting blueprint for modern natural-language image and video models.

[![WeightMCP MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/bruuno-studio/weightmcp/badges/card.svg)](https://glama.ai/mcp/servers/bruuno-studio/weightmcp)

---

## What Is Prompt Bracketing?

Prompt bracketing (also known as prompt weighting) is a compact shorthand for controlling how prominently each detail appears in an AI-generated image or video.

- **Boost or soften any detail:** Wrapping words in `((...))` boosts their visual prominence and pushes them toward the focal point, while wrapping them in `[...]` softens elements into the background without deleting them from the scene.
- **Lock, blend, exclude, and target references:** Wrap exact phrases in `"..."` to lock them verbatim, use `[A:B:ratio]` to blend two concepts cleanly at a chosen ratio, add `--no` to exclude unwanted traits, and use `@img:style` (such as `(@img1:style:1.3)`) to pull only a single attribute from a reference image.
- **Repeatable precision for modern AI models:** Today's natural-language models expect clear prose rather than raw token weights. Instead of rewriting whole paragraphs by trial and error just to emphasize one detail or tone down another, prompt bracketing gives you compact, repeatable precision that WeightMCP compiles into clean natural-language instructions.

---

## Syntax Cheat Sheet

### 1. Standard Weights & Escapes

| Syntax | Effective Weight | Notes |
| --- | --- | --- |
| `(phrase)` | `1.10x` | Single emphasis multiplier ($1.1^1$) |
| `((phrase))` | `1.21x` | Compounded emphasis ($1.1^n$, e.g. `(((phrase)))` = `1.33x`) |
| `[phrase]` | `0.90x` | Single de-emphasis multiplier ($0.9^1$) |
| `[[phrase]]` | `0.81x` | Compounded de-emphasis ($0.9^n$) |
| `(phrase:1.4)` | `1.40x` | Explicit weight, clamped to `[0.10, 2.50]` |
| `((phrase:1.4))` | `1.54x` | Nested explicit weight multiplies outer scope, clamped to `[0.10, 2.50]` |
| `\(` `\)` `\[` `\]` `\"` | Literal | Escaped characters are kept verbatim and ignored as syntax |

Nesting depth is capped at `10` levels and unbalanced brackets are unwound gracefully without dropping prompt text.

### 2. Locked / Protected Spans

Wrap exact terms, film stocks, camera lenses, or brand/style keywords in double quotes so downstream LLMs copy them verbatim without rewording:

- `"Kodak Portra 400"`
- `"35mm anamorphic"`
- `("Kodak Portra 400":1.3)`: locks the phrase verbatim **and** applies weight `1.30x`.

Syntax characters inside quotes (such as `(`, `)`, `[`, `]`, `--`, `@`) are treated as literal text.

### 3. Prompt Blending

Blend two concepts with `[A:B:ratio]`, where `ratio` is clamped to `[0.05, 0.95]` (and is **not** parsed as a `0.9x` de-emphasis weight):

- `[cat:dog:0.5]`: balanced 50/50 hybrid
- `[cyberpunk:brutalist:0.3]`: 70% cyberpunk / 30% brutalist architectural blend

### 4. Negative Flags

Exclude unwanted artifacts or styles using either comma-separated `--no` lists or standalone `--term` shorthands:

- `--no blurry, neon, plastic`
- `--blurry --neon`
- `--no extra fingers, bad anatomy --watermark`

Regular hyphenated words such as `ultra-detailed` or `close-up` remain untouched. When compiling for `compact`, directives emit `--no term1, term2`; for `general`, `image`, and `video`, negatives are translated into natural-language exclusions.

### 5. Attribute-Based Image References

Reference attached images (`@img1`, `@img2`, etc.) globally or scoped to a single visual attribute:

- Bare & weighted overall references: `@img1`, `((@img1))`, `(@img1:1.4)`, `[@img2]`
- Attribute-specific references:
  - `(@img1:style:1.3)`
  - `(@img2:subject:1.4)`
  - `(@img1:comp:1.2)`
  - `(@img1:lighting:1.1)`
  - `(@img1:palette:0.8)`
  - `(@img1:texture:1.2)`
  - `(@img1:pose:0.7)`

Supported attributes: `style`, `subject`, `comp`, `lighting`, `palette`, `texture`, `pose` (defaulting to `overall` when omitted).

---

## Weight Intensity Tiers

All weights are clamped to `[0.10, 2.50]` and mapped to six deterministic intensity tiers:

| Weight Range | Tier | Compilation Guidance |
| --- | --- | --- |
| `0.10-0.65` | **Minimal** | Subtle presence, back-loaded toward the end of the prompt |
| `0.66-0.94` | **De-emphasized** | Softened presence, never deleted from the scene |
| `0.95-1.05` | **Neutral** | Standard natural description |
| `1.06-1.25` | **Emphasized** | Clear visual prominence using stronger intrinsic language |
| `1.26-1.50` | **Dominant** | Primary focal point, front-loaded near the start |
| `1.51-2.50` | **Extreme** | Maximum intrinsic emphasis, front-loaded as the centerpiece |

---

## MCP Capabilities

WeightMCP exposes a stateless Streamable HTTP JSON-RPC 2.0 MCP endpoint at `/mcp`:

- **Tool: `compile_weighted_prompt`**
  - **Arguments:**
    - `prompt` (`string`, required, max `4,000` chars): Raw prompt containing WeightMCP syntax.
    - `target_model` (`"general" | "image" | "video" | "compact"`, optional, default `"general"`): Tailors phrasing and negative-handling directives to the target output mode for modern natural-language image and video models (or concise `--no` clauses in `compact` mode).
  - **Returns:** Compact JSON compilation blueprint (`target_model`, `clean_base_prompt`, `weight_map`, `locked_phrases`, `blends`, `image_references`, `negatives`, and strict anti-hallucination `directives`) sized for low token overhead (~200-300 tokens).
- **MCP Prompt (Slash Command): `weight`**
  - **Arguments:** `prompt` (required), `target_model` (`"general" | "image" | "video" | "compact"`, optional, default `"general"`).
  - **Returns:** A ready-to-run user prompt message wrapping the compiled WeightMCP blueprint so your LLM immediately rewrites the prompt without conversational filler.

---

## Client Setup

The hosted public endpoint is `https://weightmcp.pages.dev/mcp`. If you self-host WeightMCP, replace `https://weightmcp.pages.dev/mcp` with your own deployment URL.

### Claude (Claude Desktop / Claude Web / Claude Code)

- **Claude Web / Desktop (Custom Connector):** Open **Settings → Connectors → Add custom connector**, name it `WeightMCP`, and set the remote MCP server URL to:
  ```text
  https://weightmcp.pages.dev/mcp
  ```
- **Claude Code CLI:**
  ```bash
  claude mcp add --transport http weightmcp https://weightmcp.pages.dev/mcp
  ```

### ChatGPT

1. Open **Settings → Connectors** (enable **Developer Mode** if prompted).
2. Click **Create** to add a custom MCP connector.
3. Name it `WeightMCP`, set the MCP Server URL to `https://weightmcp.pages.dev/mcp`, select **No authentication**, and save.
4. Enable the `WeightMCP` connector in your chat and write prompts using WeightMCP syntax or invoke `compile_weighted_prompt`.

### Gemini CLI

Add WeightMCP to your `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "weightmcp": {
      "httpUrl": "https://weightmcp.pages.dev/mcp"
    }
  }
}
```

Restart Gemini CLI, then call `compile_weighted_prompt` or use the `/weight` prompt directly.

### Gemini Web (Gem)

Create a custom **Gem** in Gemini Web and paste a lightweight system instruction telling the Gem to accept WeightMCP JSON blueprints from the live Weight Inspector at `https://weightmcp.pages.dev` (or connect `https://weightmcp.pages.dev/mcp` where remote MCP tools are enabled):

```text
You are a visual prompt compiler for WeightMCP. When given a WeightMCP JSON blueprint or weighted prompt syntax ((word)), [word], (word:1.4), "locked", [A:B:0.5], --no negatives, and (@img1:style:1.3), follow all directives strictly: never invent unrequested objects, copy locked_phrases verbatim, front-load Dominant/Extreme elements, soften Minimal/De-emphasized elements without deleting them, apply image_references strictly to their requested attribute, emit negatives as --no flags only when target_model is compact (otherwise translate negatives into natural-language exclusions), and output only the compiled prompt.
```

---

## Self-Hosting

WeightMCP is an MIT-licensed static site paired with a stateless serverless MCP endpoint, ready to fork and deploy under your own domain. Simply point your MCP client to your deployed `/mcp` URL instead of the hosted public endpoint.

---

## Credits & Lineage

WeightMCP doesn't claim to have invented prompt weighting. It brings a beloved workflow back to modern natural-language models.
The `((word))`, `(word:1.3)`, `[word]`, and `[A:B:0.5]` syntax is a tribute to **AUTOMATIC1111** and the **Stable Diffusion WebUI** open-source community, building on early prompt-weighting conventions pioneered by the **VQGAN+CLIP** creators. WeightMCP simply compiles that muscle memory into a deterministic MCP format for today's LLMs and visual models.

---

## Support

WeightMCP is free, open-source (MIT), and zero-tracking. If it saves you time or brings back your favorite prompting workflow, you can support ongoing development here:

- [Support the project](https://kreosus.com/bayilmaz/)

## Security

See [SECURITY.md](./SECURITY.md) for the security architecture and vulnerability disclosure policy.

## License

Released under the [MIT License](./LICENSE).
