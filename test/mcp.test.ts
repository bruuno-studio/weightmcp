import { describe, expect, it } from "vitest";
import { onRequest } from "../functions/mcp";
import {
  TARGET_MODELS,
  buildDirectives,
  compileWeightedPrompt,
  handleMcpRequest,
  targetModelDirective,
  type CompilationBlueprint,
  type TargetModel,
} from "../src/mcp";
import { parsePrompt } from "../src/parser";

const MCP_URL = "https://weightmcp.pages.dev/mcp";

const COMPLEX_PROMPT =
  '((cinematic lighting)), "Kodak Portra 400", [cat:dog:0.4], (@img1:style:1.3), (@img2:subject:1.4), [soft mist] --no blurry, neon, plastic';

const LEGACY_BRAND_NAMES = [
  "fl" + "ux",
  "mid" + "journey",
  "ima" + "gen",
] as const;

const EXPECTED_MODE_DIRECTIVES: Record<TargetModel, string> = {
  compact:
    "Compact (concise visual clauses): keep phrasing tight and high-signal; append negatives as --no term1, term2 at the end.",
  image:
    "Image (detailed visual prose): emphasize crisp framing, lighting, and surface texture; translate negatives into natural-language exclusions; never emit --no flags.",
  video:
    "Video (motion & temporal continuity): describe smooth subject motion, camera flow, and pacing; translate negatives into natural-language exclusions; never emit --no flags.",
  general:
    'General (universal natural language): translate negatives into clean natural-language exclusions (e.g., "completely free of...", "clean and sharp"); never emit --no flags.',
};

function assertNoBrandModelNames(text: string): void {
  const lower = text.toLowerCase();
  for (const brand of LEGACY_BRAND_NAMES) {
    expect(lower).not.toContain(brand);
  }
}

type JsonRpcResponse<T = unknown> = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: T;
  error?: {
    code: number;
    message: string;
  };
};

function makeJsonRpcRequest(payload: unknown): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function makePagesContext(request: Request): Parameters<typeof onRequest>[0] {
  return {
    request,
    env: {},
    params: {},
    data: {},
    functionPath: "/mcp",
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response("Not Found", { status: 404 }),
  } as unknown as Parameters<typeof onRequest>[0];
}

async function rpcCall<T = unknown>(
  payload: unknown,
  viaPagesFunction = false
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const req = makeJsonRpcRequest(payload);
  const res = viaPagesFunction
    ? await onRequest(makePagesContext(req))
    : await handleMcpRequest(req);
  const body = (await res.json()) as JsonRpcResponse<T>;
  return { status: res.status, headers: res.headers, body };
}

describe("compileWeightedPrompt and buildDirectives", () => {
  it("exposes all 4 general-purpose target modes", () => {
    expect(TARGET_MODELS).toEqual([
      "general",
      "image",
      "video",
      "compact",
    ]);
  });

  it("compiles a complex prompt with all 5 syntax types and 7 anti-hallucination directives", () => {
    const blueprint = compileWeightedPrompt(COMPLEX_PROMPT, "general");

    expect(blueprint.target_model).toBe("general");
    expect(blueprint.clean_base_prompt).toContain("cinematic lighting");
    expect(blueprint.clean_base_prompt).toContain("Kodak Portra 400");
    expect(blueprint.clean_base_prompt).toContain("cat / dog");
    expect(blueprint.clean_base_prompt).toContain("@img1");
    expect(blueprint.clean_base_prompt).toContain("@img2");
    expect(blueprint.clean_base_prompt).toContain("soft mist");
    expect(blueprint.clean_base_prompt).not.toContain("--no");

    expect(blueprint.weight_map).toEqual([
      { phrase: "cinematic lighting", weight: 1.21, tier: "Emphasized" },
      { phrase: "soft mist", weight: 0.9, tier: "De-emphasized" },
    ]);
    expect(blueprint.locked_phrases).toEqual(["Kodak Portra 400"]);
    expect(blueprint.blends).toEqual([{ from: "cat", to: "dog", ratio: 0.4 }]);
    expect(blueprint.image_references).toEqual([
      { ref: "@img1", attribute: "style", weight: 1.3, tier: "Dominant" },
      { ref: "@img2", attribute: "subject", weight: 1.4, tier: "Dominant" },
    ]);
    expect(blueprint.negatives).toEqual(["blurry", "neon", "plastic"]);

    expect(blueprint.directives).toHaveLength(7);
    const joined = blueprint.directives.join(" ").toLowerCase();
    // 1. Intrinsic intensity / anti-hallucination
    expect(joined).toMatch(/intrinsic|hallucinat|invent|never add/);
    // 2. Syntactic ordering
    expect(joined).toMatch(/front-load|start|beginning/);
    expect(joined).toMatch(/back-load|end/);
    // 3. Preserve context & verbatim locked phrases
    expect(joined).toMatch(/verbatim|locked/);
    // 4. Soften, never delete low-weight elements
    expect(joined).toMatch(/soften|never delete|do not delete|subtle/);
    // 5. Model-aware negatives
    expect(joined).toMatch(/exclusion|natural|negative/);
    // 6. Attribute-bound image references & blends
    expect(joined).toMatch(/attribute|style|blend|hybrid/);
    // 7. Clean output / no conversational filler
    expect(joined).toMatch(/only|filler|compiled prompt/);
  });

  it("builds mode-aware directives (compact --no vs natural-language exclusions) with zero brand names", () => {
    const parsed = parsePrompt(COMPLEX_PROMPT);

    const compactDirectives = buildDirectives("compact", parsed);
    expect(compactDirectives).toHaveLength(7);
    const compactNegDirective = compactDirectives[4] ?? "";
    expect(compactNegDirective).toBe(EXPECTED_MODE_DIRECTIVES.compact);
    expect(targetModelDirective("compact")).toBe(EXPECTED_MODE_DIRECTIVES.compact);
    expect(compactNegDirective).toContain("append negatives as --no term1, term2");
    assertNoBrandModelNames(compactDirectives.join(" "));

    const naturalModes: TargetModel[] = ["general", "image", "video"];
    for (const mode of naturalModes) {
      const directives = buildDirectives(mode, parsed);
      expect(directives).toHaveLength(7);
      const negDirective = directives[4] ?? "";
      expect(negDirective).toBe(EXPECTED_MODE_DIRECTIVES[mode]);
      expect(targetModelDirective(mode)).toBe(EXPECTED_MODE_DIRECTIVES[mode]);
      expect(negDirective.toLowerCase()).toContain("natural-language exclusions");
      expect(negDirective.toLowerCase()).toContain("never emit --no flags");
      expect(negDirective).not.toContain("append negatives as --no");
      assertNoBrandModelNames(directives.join(" "));
    }
  });
});

describe.each([
  { label: "handleMcpRequest", viaPages: false },
  { label: "functions/mcp onRequest", viaPages: true },
])("MCP JSON-RPC 2.0 lifecycle via $label", ({ viaPages }) => {
  it("handles initialize with protocolVersion, capabilities, and serverInfo", async () => {
    const { status, body } = await rpcCall<{
      protocolVersion: string;
      capabilities: { tools?: Record<string, unknown>; prompts?: Record<string, unknown> };
      serverInfo: { name: string; version: string };
    }>(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      },
      viaPages
    );

    expect(status).toBe(200);
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
    expect(body.result?.protocolVersion).toBe("2025-03-26");
    expect(body.result?.capabilities.tools).toBeDefined();
    expect(body.result?.capabilities.prompts).toBeDefined();
    expect(body.result?.serverInfo.name).toBe("weightmcp");
    expect(body.result?.serverInfo.version).toBeTruthy();
  });

  it("handles notifications/initialized with HTTP 202 Accepted", async () => {
    const req = makeJsonRpcRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const res = viaPages
      ? await onRequest(makePagesContext(req))
      : await handleMcpRequest(req);

    expect(res.status).toBe(202);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("handles ping with empty object result", async () => {
    const { status, body } = await rpcCall<Record<string, never>>(
      { jsonrpc: "2.0", id: 2, method: "ping" },
      viaPages
    );

    expect(status).toBe(200);
    expect(body.result).toEqual({});
  });

  it("lists compile_weighted_prompt with compact schema, generic target modes, and zero brand names", async () => {
    const { status, body } = await rpcCall<{
      tools: Array<{
        name: string;
        description: string;
        inputSchema: {
          type: string;
          properties: Record<
            string,
            {
              type?: string;
              enum?: string[];
              default?: string;
              description?: string;
            }
          >;
          required?: string[];
        };
      }>;
    }>({ jsonrpc: "2.0", id: 3, method: "tools/list" }, viaPages);

    expect(status).toBe(200);
    expect(body.result?.tools).toHaveLength(1);
    const tool = body.result!.tools[0]!;
    expect(tool.name).toBe("compile_weighted_prompt");
    expect(tool.description.length).toBeGreaterThan(10);
    expect(tool.description.length).toBeLessThan(350);
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.inputSchema.properties).toHaveProperty("prompt");
    expect(tool.inputSchema.properties).toHaveProperty("target_model");
    expect(tool.inputSchema.properties.target_model?.enum).toEqual([
      "general",
      "image",
      "video",
      "compact",
    ]);
    expect(tool.inputSchema.properties.target_model?.default).toBe("general");
    expect(tool.inputSchema.properties.target_model?.description).toContain(
      "general | image | video | compact"
    );
    expect(tool.inputSchema.required).toContain("prompt");
    assertNoBrandModelNames(JSON.stringify(tool));
  });

  it("calls compile_weighted_prompt across all 4 target modes with compact blueprint output", async () => {
    for (const model of TARGET_MODELS) {
      const { status, body } = await rpcCall<{
        content: Array<{ type: string; text: string }>;
      }>(
        {
          jsonrpc: "2.0",
          id: `tool-${model}`,
          method: "tools/call",
          params: {
            name: "compile_weighted_prompt",
            arguments: {
              prompt: COMPLEX_PROMPT,
              target_model: model,
            },
          },
        },
        viaPages
      );

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result?.content).toHaveLength(1);
      const block = body.result!.content[0]!;
      expect(block.type).toBe("text");

      // Compact single-line JSON (no pretty-printed indentation) sized for ~200-300 tokens.
      expect(block.text).not.toContain("\n  ");
      expect(block.text.length).toBeLessThan(1800);
      assertNoBrandModelNames(block.text);

      const blueprint = JSON.parse(block.text) as CompilationBlueprint;
      expect(blueprint.target_model).toBe(model);
      expect(blueprint.weight_map).toHaveLength(2);
      expect(blueprint.locked_phrases).toEqual(["Kodak Portra 400"]);
      expect(blueprint.blends).toEqual([{ from: "cat", to: "dog", ratio: 0.4 }]);
      expect(blueprint.image_references).toHaveLength(2);
      expect(blueprint.negatives).toEqual(["blurry", "neon", "plastic"]);
      expect(blueprint.directives).toHaveLength(7);

      const negDirective = blueprint.directives[4] ?? "";
      expect(negDirective).toBe(EXPECTED_MODE_DIRECTIVES[model]);
      if (model === "compact") {
        expect(negDirective).toContain("append negatives as --no term1, term2");
      } else {
        expect(negDirective.toLowerCase()).toContain("natural-language exclusions");
        expect(negDirective.toLowerCase()).toContain("never emit --no flags");
      }
    }
  });

  it("lists and resolves the weight MCP prompt with generic target modes", async () => {
    const listRes = await rpcCall<{
      prompts: Array<{
        name: string;
        description?: string;
        arguments?: Array<{ name: string; description?: string; required?: boolean }>;
      }>;
    }>({ jsonrpc: "2.0", id: 4, method: "prompts/list" }, viaPages);

    expect(listRes.status).toBe(200);
    const weightPrompt = listRes.body.result?.prompts.find(
      (p) => p.name === "weight"
    );
    expect(weightPrompt).toBeDefined();
    expect(weightPrompt?.arguments?.some((a) => a.name === "prompt" && a.required)).toBe(
      true
    );
    const targetArg = weightPrompt?.arguments?.find(
      (a) => a.name === "target_model"
    );
    expect(targetArg?.description).toContain("general | image | video | compact");
    assertNoBrandModelNames(JSON.stringify(weightPrompt));

    const getRes = await rpcCall<{
      description?: string;
      messages: Array<{
        role: string;
        content: { type: string; text: string };
      }>;
    }>(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "prompts/get",
        params: {
          name: "weight",
          arguments: {
            prompt: '((golden hour)) "Kodak Portra 400" --no blurry',
            target_model: "image",
          },
        },
      },
      viaPages
    );

    expect(getRes.status).toBe(200);
    expect(getRes.body.result?.messages).toHaveLength(1);
    const msg = getRes.body.result!.messages[0]!;
    expect(msg.role).toBe("user");
    expect(msg.content.type).toBe("text");
    assertNoBrandModelNames(msg.content.text);

    const jsonStart = msg.content.text.indexOf("{");
    expect(jsonStart).toBeGreaterThan(-1);
    const blueprint = JSON.parse(
      msg.content.text.slice(jsonStart)
    ) as CompilationBlueprint;
    expect(blueprint.target_model).toBe("image");
    expect(blueprint.weight_map).toEqual([
      { phrase: "golden hour", weight: 1.21, tier: "Emphasized" },
    ]);
    expect(blueprint.locked_phrases).toEqual(["Kodak Portra 400"]);
    expect(blueprint.negatives).toEqual(["blurry"]);
    expect(blueprint.directives).toHaveLength(7);
    expect(blueprint.directives[4]).toBe(EXPECTED_MODE_DIRECTIVES.image);
  });

  it("returns proper JSON-RPC error codes for unknown methods and invalid params", async () => {
    // Unknown method -> -32601
    const unknownMethod = await rpcCall(
      { jsonrpc: "2.0", id: 10, method: "does/not/exist" },
      viaPages
    );
    expect(unknownMethod.body.error?.code).toBe(-32601);

    // Invalid JSON-RPC envelope -> -32600
    const badEnvelope = await rpcCall(
      { jsonrpc: "1.0", id: 11, method: "ping" },
      viaPages
    );
    expect(badEnvelope.body.error?.code).toBe(-32600);

    // Unknown tool -> -32602
    const unknownTool = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "unknown_tool",
          arguments: { prompt: "cat" },
        },
      },
      viaPages
    );
    expect(unknownTool.body.error?.code).toBe(-32602);

    // Invalid target_model (including legacy brand names) -> -32602
    for (const invalidMode of ["unsupported-mode", ...LEGACY_BRAND_NAMES]) {
      const badModel = await rpcCall(
        {
          jsonrpc: "2.0",
          id: `bad-model-${invalidMode}`,
          method: "tools/call",
          params: {
            name: "compile_weighted_prompt",
            arguments: { prompt: "cat", target_model: invalidMode },
          },
        },
        viaPages
      );
      expect(badModel.body.error?.code).toBe(-32602);
      expect(badModel.body.error?.message).toContain(
        "general, image, video, compact"
      );
    }

    // Empty / whitespace prompt -> -32602
    const emptyPrompt = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "compile_weighted_prompt",
          arguments: { prompt: "   " },
        },
      },
      viaPages
    );
    expect(emptyPrompt.body.error?.code).toBe(-32602);

    // Unknown prompt -> -32602
    const unknownPrompt = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 15,
        method: "prompts/get",
        params: {
          name: "unknown_prompt",
          arguments: { prompt: "cat" },
        },
      },
      viaPages
    );
    expect(unknownPrompt.body.error?.code).toBe(-32602);
  });
});
