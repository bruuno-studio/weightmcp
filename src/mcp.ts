import { z } from "zod";
import {
  MAX_PROMPT_LENGTH,
  parsePrompt,
  type BlendEntry,
  type ImageReference,
  type ParseResult,
  type WeightedPhrase,
} from "./parser";
import {
  applySecurityHeaders,
  createJsonResponse,
  handleCorsPreflight,
  readBoundedBody,
  validateContentType,
  validateMethod,
} from "./security";

export const TARGET_MODELS = [
  "general",
  "image",
  "video",
  "compact",
] as const;

export type TargetModel = (typeof TARGET_MODELS)[number];

export interface CompilationBlueprint {
  target_model: TargetModel;
  clean_base_prompt: string;
  weight_map: WeightedPhrase[];
  locked_phrases: string[];
  blends: BlendEntry[];
  image_references: ImageReference[];
  negatives: string[];
  directives: string[];
}

type JsonRpcId = string | number | null;

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-03-26",
  "2025-06-18",
  "2024-11-05",
] as const;

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const SERVER_INFO = {
  name: "weightmcp",
  version: "1.0.0",
} as const;

const CompilePromptInputSchema = z.object({
  prompt: z
    .string()
    .max(MAX_PROMPT_LENGTH)
    .trim()
    .min(1)
    .max(MAX_PROMPT_LENGTH),
  target_model: z.enum(TARGET_MODELS).optional().default("general"),
});

const COMPILE_WEIGHTED_PROMPT_TOOL = {
  name: "compile_weighted_prompt",
  description:
    "Compiles weighted prompt syntax into a deterministic natural-language rewriting blueprint.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description:
          "Prompt using WeightMCP weights, locks, blends, negatives, and @img attribute refs.",
        minLength: 1,
        maxLength: MAX_PROMPT_LENGTH,
      },
      target_model: {
        type: "string",
        enum: [...TARGET_MODELS],
        default: "general",
        description:
          "Target output mode (general | image | video | compact, default general) for phrasing and negative handling.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
} as const;

const WEIGHT_PROMPT = {
  name: "weight",
  description:
    "Compile a weighted prompt into a deterministic natural-language rewriting blueprint.",
  arguments: [
    {
      name: "prompt",
      description: "Weighted prompt to compile.",
      required: true,
    },
    {
      name: "target_model",
      description: "general | image | video | compact (default: general)",
      required: false,
    },
  ],
} as const;

export function targetModelDirective(targetModel: TargetModel): string {
  switch (targetModel) {
    case "compact":
      return "Compact (concise visual clauses): keep phrasing tight and high-signal; append negatives as --no term1, term2 at the end.";
    case "image":
      return "Image (detailed visual prose): emphasize crisp framing, lighting, and surface texture; translate negatives into natural-language exclusions; never emit --no flags.";
    case "video":
      return "Video (motion & temporal continuity): describe smooth subject motion, camera flow, and pacing; translate negatives into natural-language exclusions; never emit --no flags.";
    case "general":
    default:
      return 'General (universal natural language): translate negatives into clean natural-language exclusions (e.g., "completely free of...", "clean and sharp"); never emit --no flags.';
  }
}

export function buildDirectives(
  targetModel: TargetModel,
  parsed: ParseResult,
): string[] {
  const refAndBlendDirective =
    parsed.blends.length > 0
      ? "Image refs: extract ONLY the bound attribute at its tier (style=color/texture/lighting only, never objects; subject=identity/form; comp=framing/layout; lighting/palette/texture/pose=that trait only). Blends: merge as a seamless hybrid weighted by exact ratio."
      : "Image refs: extract ONLY the bound attribute at its tier (style=color/texture/lighting only, never objects; subject=identity/form; comp=framing/layout; lighting/palette/texture/pose=that trait only).";

  return [
    "Intrinsic intensity only: show weight via stronger visual vocabulary; never invent objects, props, lighting, camera angles, or backgrounds.",
    "Syntactic order: front-load Dominant/Extreme (>=1.26) elements first; back-load Minimal (<=0.65) elements last.",
    "Preserve conversation context and copy locked_phrases verbatim.",
    "Soften, never delete: keep low-weight (<1.0) elements with subtle phrasing.",
    targetModelDirective(targetModel),
    refAndBlendDirective,
    "Return only the compiled prompt with zero filler unless asked.",
  ];
}

export function compileWeightedPrompt(
  prompt: string,
  targetModel: TargetModel = "general",
): CompilationBlueprint {
  const parsed = parsePrompt(prompt);
  return {
    target_model: targetModel,
    clean_base_prompt: parsed.clean_base_prompt,
    weight_map: parsed.weight_map,
    locked_phrases: parsed.locked_phrases,
    blends: parsed.blends,
    image_references: parsed.image_references,
    negatives: parsed.negatives,
    directives: buildDirectives(targetModel, parsed),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  if (value === null || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  return false;
}

function jsonRpcResult(id: JsonRpcId, result: unknown) {
  return {
    jsonrpc: "2.0" as const,
    id,
    result,
  };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string) {
  return {
    jsonrpc: "2.0" as const,
    id,
    error: {
      code,
      message,
    },
  };
}

function formatZodError(error: z.ZodError): string {
  const messages = error.issues.map((issue) => {
    const field = issue.path.length > 0 ? String(issue.path[0]) : "arguments";
    if (field === "prompt") {
      if (issue.code === "too_big") {
        return `prompt must be at most ${MAX_PROMPT_LENGTH} characters`;
      }
      if (issue.code === "too_small") {
        return "prompt must be a non-empty string";
      }
      return "prompt must be a string";
    }
    if (field === "target_model") {
      return `target_model must be one of: ${TARGET_MODELS.join(", ")}`;
    }
    return `invalid ${field}`;
  });

  const unique = Array.from(new Set(messages));
  return `Invalid params: ${unique.join("; ")}`;
}

function negotiateProtocolVersion(params: Record<string, unknown> | undefined): string {
  if (params && typeof params.protocolVersion === "string") {
    for (const supported of SUPPORTED_PROTOCOL_VERSIONS) {
      if (params.protocolVersion === supported) {
        return supported;
      }
    }
  }
  return DEFAULT_PROTOCOL_VERSION;
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  try {
    const methodError = validateMethod(request);
    if (methodError) {
      return methodError;
    }

    if (request.method.toUpperCase() === "OPTIONS") {
      return handleCorsPreflight(request);
    }

    const contentTypeError = validateContentType(request);
    if (contentTypeError) {
      return contentTypeError;
    }

    const bodyResult = await readBoundedBody(request);
    if (!bodyResult.ok) {
      return bodyResult.response;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      return createJsonResponse(
        jsonRpcError(null, -32700, "Parse error: invalid JSON."),
        400,
      );
    }

    if (!isPlainObject(payload)) {
      return createJsonResponse(
        jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object."),
        400,
      );
    }

    if (
      payload.jsonrpc !== "2.0" ||
      typeof payload.method !== "string" ||
      payload.method.length === 0
    ) {
      return createJsonResponse(
        jsonRpcError(null, -32600, "Invalid Request: missing jsonrpc 2.0 or method."),
        400,
      );
    }

    const hasId =
      Object.prototype.hasOwnProperty.call(payload, "id") &&
      payload.id !== undefined;

    if (hasId && !isValidJsonRpcId(payload.id)) {
      return createJsonResponse(
        jsonRpcError(null, -32600, "Invalid Request: invalid id."),
        400,
      );
    }

    const method = payload.method;

    if (!hasId || method.startsWith("notifications/")) {
      return new Response(null, {
        status: 202,
        headers: applySecurityHeaders(),
      });
    }

    const id: JsonRpcId = payload.id as JsonRpcId;
    const rawParams = payload.params;

    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      return createJsonResponse(
        jsonRpcError(id, -32602, "Invalid params: expected an object."),
        200,
      );
    }

    const params = rawParams;

    switch (method) {
      case "initialize": {
        const protocolVersion = negotiateProtocolVersion(params);
        return createJsonResponse(
          jsonRpcResult(id, {
            protocolVersion,
            capabilities: {
              tools: {},
              prompts: {},
            },
            serverInfo: SERVER_INFO,
          }),
          200,
        );
      }

      case "ping": {
        return createJsonResponse(jsonRpcResult(id, {}), 200);
      }

      case "tools/list": {
        return createJsonResponse(
          jsonRpcResult(id, {
            tools: [COMPILE_WEIGHTED_PROMPT_TOOL],
          }),
          200,
        );
      }

      case "tools/call": {
        if (!params || params.name !== COMPILE_WEIGHTED_PROMPT_TOOL.name) {
          return createJsonResponse(
            jsonRpcError(id, -32602, "Invalid params: unknown tool."),
            200,
          );
        }

        const rawArgs = params.arguments;
        if (!isPlainObject(rawArgs)) {
          return createJsonResponse(
            jsonRpcError(id, -32602, "Invalid params: arguments must be an object."),
            200,
          );
        }

        const parsedArgs = CompilePromptInputSchema.safeParse(rawArgs);
        if (!parsedArgs.success) {
          return createJsonResponse(
            jsonRpcError(id, -32602, formatZodError(parsedArgs.error)),
            200,
          );
        }

        const blueprint = compileWeightedPrompt(
          parsedArgs.data.prompt,
          parsedArgs.data.target_model,
        );

        return createJsonResponse(
          jsonRpcResult(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify(blueprint),
              },
            ],
          }),
          200,
        );
      }

      case "prompts/list": {
        return createJsonResponse(
          jsonRpcResult(id, {
            prompts: [WEIGHT_PROMPT],
          }),
          200,
        );
      }

      case "prompts/get": {
        if (!params || params.name !== WEIGHT_PROMPT.name) {
          return createJsonResponse(
            jsonRpcError(id, -32602, "Invalid params: unknown prompt."),
            200,
          );
        }

        const rawArgs = params.arguments;
        if (!isPlainObject(rawArgs)) {
          return createJsonResponse(
            jsonRpcError(id, -32602, "Invalid params: arguments must be an object."),
            200,
          );
        }

        const parsedArgs = CompilePromptInputSchema.safeParse(rawArgs);
        if (!parsedArgs.success) {
          return createJsonResponse(
            jsonRpcError(id, -32602, formatZodError(parsedArgs.error)),
            200,
          );
        }

        const blueprint = compileWeightedPrompt(
          parsedArgs.data.prompt,
          parsedArgs.data.target_model,
        );

        return createJsonResponse(
          jsonRpcResult(id, {
            description: "Compile a weighted prompt into natural language.",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `Rewrite the prompt strictly following this WeightMCP blueprint. Return only the compiled prompt.\n${JSON.stringify(blueprint)}`,
                },
              },
            ],
          }),
          200,
        );
      }

      default: {
        return createJsonResponse(
          jsonRpcError(id, -32601, "Method not found."),
          200,
        );
      }
    }
  } catch {
    return createJsonResponse(
      jsonRpcError(null, -32603, "Internal error"),
      500,
    );
  }
}
