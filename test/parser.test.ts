import { describe, expect, it } from "vitest";
import {
  MAX_NESTING_DEPTH,
  MAX_PARSED_TOKENS,
  MAX_PROMPT_LENGTH,
  SUPPORTED_REF_ATTRIBUTES,
  clampBlendRatio,
  clampWeight,
  getWeightTier,
  parsePrompt,
} from "../src/parser";

describe("parser constants and helper utilities", () => {
  it("exports the locked complexity constants and reference attributes", () => {
    expect(MAX_PROMPT_LENGTH).toBe(4000);
    expect(MAX_NESTING_DEPTH).toBe(10);
    expect(MAX_PARSED_TOKENS).toBe(100);
    expect(SUPPORTED_REF_ATTRIBUTES).toEqual([
      "style",
      "subject",
      "comp",
      "lighting",
      "palette",
      "texture",
      "pose",
    ]);
  });

  it("clamps and rounds weights strictly to [0.10, 2.50]", () => {
    expect(clampWeight(0.01)).toBe(0.1);
    expect(clampWeight(-3)).toBe(0.1);
    expect(clampWeight(0.1)).toBe(0.1);
    expect(clampWeight(1.214)).toBe(1.21);
    expect(clampWeight(1.216)).toBe(1.22);
    expect(clampWeight(2.5)).toBe(2.5);
    expect(clampWeight(5.0)).toBe(2.5);
    expect(clampWeight(Number.NaN)).toBe(1.0);
    expect(clampWeight(Number.POSITIVE_INFINITY)).toBe(1.0);
  });

  it("clamps and rounds blend ratios strictly to [0.05, 0.95]", () => {
    expect(clampBlendRatio(0.01)).toBe(0.05);
    expect(clampBlendRatio(-1)).toBe(0.05);
    expect(clampBlendRatio(0.05)).toBe(0.05);
    expect(clampBlendRatio(0.5)).toBe(0.5);
    expect(clampBlendRatio(0.334)).toBe(0.33);
    expect(clampBlendRatio(0.95)).toBe(0.95);
    expect(clampBlendRatio(0.99)).toBe(0.95);
    expect(clampBlendRatio(2.0)).toBe(0.95);
  });

  it("maps exact weight tier boundaries", () => {
    expect(getWeightTier(0.1)).toBe("Minimal");
    expect(getWeightTier(0.65)).toBe("Minimal");
    expect(getWeightTier(0.66)).toBe("De-emphasized");
    expect(getWeightTier(0.94)).toBe("De-emphasized");
    expect(getWeightTier(0.95)).toBe("Neutral");
    expect(getWeightTier(1.05)).toBe("Neutral");
    expect(getWeightTier(1.06)).toBe("Emphasized");
    expect(getWeightTier(1.25)).toBe("Emphasized");
    expect(getWeightTier(1.26)).toBe("Dominant");
    expect(getWeightTier(1.5)).toBe("Dominant");
    expect(getWeightTier(1.51)).toBe("Extreme");
    expect(getWeightTier(2.5)).toBe("Extreme");
  });
});

describe("standard weights and sorting", () => {
  it("parses single and compounded parentheses weights", () => {
    const single = parsePrompt("(phrase)");
    expect(single.clean_base_prompt).toBe("phrase");
    expect(single.weight_map).toEqual([
      { phrase: "phrase", weight: 1.1, tier: "Emphasized" },
    ]);

    const double = parsePrompt("((phrase))");
    expect(double.clean_base_prompt).toBe("phrase");
    expect(double.weight_map).toEqual([
      { phrase: "phrase", weight: 1.21, tier: "Emphasized" },
    ]);

    const triple = parsePrompt("(((phrase)))");
    expect(triple.clean_base_prompt).toBe("phrase");
    expect(triple.weight_map).toEqual([
      { phrase: "phrase", weight: 1.33, tier: "Dominant" },
    ]);
  });

  it("parses single and compounded square bracket de-emphasis weights", () => {
    const single = parsePrompt("[phrase]");
    expect(single.clean_base_prompt).toBe("phrase");
    expect(single.weight_map).toEqual([
      { phrase: "phrase", weight: 0.9, tier: "De-emphasized" },
    ]);

    const double = parsePrompt("[[phrase]]");
    expect(double.clean_base_prompt).toBe("phrase");
    expect(double.weight_map).toEqual([
      { phrase: "phrase", weight: 0.81, tier: "De-emphasized" },
    ]);
  });

  it("parses explicit numeric weights and nested explicit multipliers", () => {
    const explicit = parsePrompt("(phrase:1.4)");
    expect(explicit.clean_base_prompt).toBe("phrase");
    expect(explicit.weight_map).toEqual([
      { phrase: "phrase", weight: 1.4, tier: "Dominant" },
    ]);

    const nested = parsePrompt("((phrase:1.4))");
    expect(nested.clean_base_prompt).toBe("phrase");
    expect(nested.weight_map).toEqual([
      { phrase: "phrase", weight: 1.54, tier: "Extreme" },
    ]);
  });

  it("clamps explicit weights below 0.10 and above 2.50", () => {
    const low = parsePrompt("(whisper:0.01)");
    expect(low.weight_map).toEqual([
      { phrase: "whisper", weight: 0.1, tier: "Minimal" },
    ]);

    const high = parsePrompt("(thunder:5.0)");
    expect(high.weight_map).toEqual([
      { phrase: "thunder", weight: 2.5, tier: "Extreme" },
    ]);
  });

  it("handles mixed outer and inner weighted phrases without losing words", () => {
    const res = parsePrompt("(dark forest with ((glowing eyes)))");
    expect(res.clean_base_prompt).toBe("dark forest with glowing eyes");

    const inner = res.weight_map.find((w) => w.phrase === "glowing eyes");
    expect(inner).toEqual({
      phrase: "glowing eyes",
      weight: 1.33,
      tier: "Dominant",
    });

    const outer = res.weight_map.find((w) => w.weight === 1.1);
    expect(outer).toBeDefined();
    expect(outer?.phrase).toContain("dark forest");
  });

  it("sorts weight_map strictly descending by weight with stable tie order", () => {
    const res = parsePrompt(
      "[soft mist], (warm light:1.1), ((sharp focus:1.4)), (first tie:1.2), (second tie:1.2), (distant hills:0.5)"
    );

    expect(res.weight_map.map((w) => w.weight)).toEqual([
      1.54, 1.2, 1.2, 1.1, 0.9, 0.5,
    ]);
    expect(res.weight_map[1]?.phrase).toBe("first tie");
    expect(res.weight_map[2]?.phrase).toBe("second tie");
  });
});

describe("escaped characters and unbalanced brackets", () => {
  it("treats escaped brackets and quotes as literal characters", () => {
    const res = parsePrompt(
      String.raw`a \(literal\) scene with \[brackets\] and \"quotes\"`
    );

    expect(res.weight_map).toEqual([]);
    expect(res.locked_phrases).toEqual([]);
    expect(res.blends).toEqual([]);
    expect(res.clean_base_prompt).toBe(
      'a (literal) scene with [brackets] and "quotes"'
    );
  });

  it("handles unbalanced brackets and unclosed quotes gracefully without dropping words", () => {
    const cases: Array<{ input: string; expectedWords: string[] }> = [
      { input: "((hello", expectedWords: ["hello"] },
      { input: "hello))", expectedWords: ["hello"] },
      { input: "([hello)]", expectedWords: ["hello"] },
      { input: "[unclosed phrase", expectedWords: ["unclosed", "phrase"] },
      { input: '"unclosed quote text', expectedWords: ["unclosed", "quote", "text"] },
    ];

    for (const { input, expectedWords } of cases) {
      const res = parsePrompt(input);
      for (const word of expectedWords) {
        expect(res.clean_base_prompt).toContain(word);
      }
    }
  });
});

describe("locked spans", () => {
  it("extracts verbatim locked spans without quotes", () => {
    const res = parsePrompt(
      'portrait shot on "Kodak Portra 400" with "35mm anamorphic" lens'
    );

    expect(res.locked_phrases).toEqual(["Kodak Portra 400", "35mm anamorphic"]);
    expect(res.clean_base_prompt).toBe(
      "portrait shot on Kodak Portra 400 with 35mm anamorphic lens"
    );
  });

  it("supports locked phrases inside weight syntax", () => {
    const res = parsePrompt('("Kodak Portra 400":1.3) street photo');

    expect(res.locked_phrases).toEqual(["Kodak Portra 400"]);
    expect(res.weight_map).toEqual([
      { phrase: "Kodak Portra 400", weight: 1.3, tier: "Dominant" },
    ]);
    expect(res.clean_base_prompt).toBe("Kodak Portra 400 street photo");
  });

  it("ignores syntax markers inside double quotes", () => {
    const res = parsePrompt(
      'poster reading "keep (literal) [a:b:0.5] @img1 --no foo"'
    );

    expect(res.locked_phrases).toEqual([
      "keep (literal) [a:b:0.5] @img1 --no foo",
    ]);
    expect(res.weight_map).toEqual([]);
    expect(res.blends).toEqual([]);
    expect(res.image_references).toEqual([]);
    expect(res.negatives).toEqual([]);
    expect(res.clean_base_prompt).toContain(
      "keep (literal) [a:b:0.5] @img1 --no foo"
    );
  });
});

describe("prompt blending", () => {
  it("parses blend entries and omits them from weight_map", () => {
    const res = parsePrompt(
      "[cat:dog:0.5] sitting in a [cyberpunk:brutalist:0.3] alley"
    );

    expect(res.blends).toEqual([
      { from: "cat", to: "dog", ratio: 0.5 },
      { from: "cyberpunk", to: "brutalist", ratio: 0.3 },
    ]);
    expect(res.weight_map).toEqual([]);
    expect(res.clean_base_prompt).toBe(
      "cat / dog sitting in a cyberpunk / brutalist alley"
    );
  });

  it("clamps blend ratios to [0.05, 0.95]", () => {
    const res = parsePrompt("[day:night:0.01] and [wood:steel:0.99]");

    expect(res.blends).toEqual([
      { from: "day", to: "night", ratio: 0.05 },
      { from: "wood", to: "steel", ratio: 0.95 },
    ]);
    expect(res.weight_map).toEqual([]);
  });
});

describe("negative flags", () => {
  it("parses --no comma-separated negative lists and strips them from clean_base_prompt", () => {
    const res = parsePrompt("serene mountain lake --no blurry, neon, plastic");

    expect(res.negatives).toEqual(["blurry", "neon", "plastic"]);
    expect(res.clean_base_prompt).toBe("serene mountain lake");
  });

  it("parses standalone --term negative shorthands", () => {
    const res = parsePrompt("minimalist ceramic vase --blurry --neon");

    expect(res.negatives).toEqual(["blurry", "neon"]);
    expect(res.clean_base_prompt).toBe("minimalist ceramic vase");
  });

  it("parses mixed --no list and standalone --term flags", () => {
    const res = parsePrompt(
      "studio portrait --no extra fingers, bad anatomy --watermark"
    );

    expect(res.negatives).toEqual([
      "extra fingers",
      "bad anatomy",
      "watermark",
    ]);
    expect(res.clean_base_prompt).toBe("studio portrait");
  });

  it("does not parse normal hyphenated words as negative flags", () => {
    const res = parsePrompt(
      "ultra-detailed close-up portrait with 35mm-lens bokeh"
    );

    expect(res.negatives).toEqual([]);
    expect(res.clean_base_prompt).toBe(
      "ultra-detailed close-up portrait with 35mm-lens bokeh"
    );
  });
});

describe("attribute-based image references", () => {
  it("parses bare and weighted overall image references without duplicating in weight_map", () => {
    const res = parsePrompt(
      "portrait inspired by @img1, ((@img2)), (@img3:1.4), and [@img4]"
    );

    expect(res.image_references).toEqual([
      { ref: "@img1", attribute: "overall", weight: 1.0, tier: "Neutral" },
      { ref: "@img2", attribute: "overall", weight: 1.21, tier: "Emphasized" },
      { ref: "@img3", attribute: "overall", weight: 1.4, tier: "Dominant" },
      { ref: "@img4", attribute: "overall", weight: 0.9, tier: "De-emphasized" },
    ]);
    expect(res.weight_map).toEqual([]);
    expect(res.clean_base_prompt).toContain("@img1");
    expect(res.clean_base_prompt).toContain("@img2");
    expect(res.clean_base_prompt).toContain("@img3");
    expect(res.clean_base_prompt).toContain("@img4");
  });

  it("parses all 7 supported attribute-specific image references with weights and tiers", () => {
    const res = parsePrompt(
      [
        "(@img1:style:1.3)",
        "(@img2:subject:1.4)",
        "(@img1:comp:1.2)",
        "(@img1:lighting:1.1)",
        "(@img1:palette:0.8)",
        "(@img1:texture:1.1)",
        "(@img1:pose:0.9)",
      ].join(", ")
    );

    expect(res.image_references).toEqual([
      { ref: "@img1", attribute: "style", weight: 1.3, tier: "Dominant" },
      { ref: "@img2", attribute: "subject", weight: 1.4, tier: "Dominant" },
      { ref: "@img1", attribute: "comp", weight: 1.2, tier: "Emphasized" },
      { ref: "@img1", attribute: "lighting", weight: 1.1, tier: "Emphasized" },
      { ref: "@img1", attribute: "palette", weight: 0.8, tier: "De-emphasized" },
      { ref: "@img1", attribute: "texture", weight: 1.1, tier: "Emphasized" },
      { ref: "@img1", attribute: "pose", weight: 0.9, tier: "De-emphasized" },
    ]);
    expect(res.weight_map).toEqual([]);
  });

  it("parses bare and nested attribute-specific image references without duplicating in weight_map", () => {
    const res = parsePrompt(
      "@img1:style, (@img1:style), ((@img1:style)), [@img1:palette]"
    );

    expect(res.image_references).toEqual([
      { ref: "@img1", attribute: "style", weight: 1.0, tier: "Neutral" },
      { ref: "@img1", attribute: "style", weight: 1.1, tier: "Emphasized" },
      { ref: "@img1", attribute: "style", weight: 1.21, tier: "Emphasized" },
      { ref: "@img1", attribute: "palette", weight: 0.9, tier: "De-emphasized" },
    ]);
    expect(res.weight_map).toEqual([]);
  });

  it("does not misidentify email-like strings as image references", () => {
    const res = parsePrompt("contact hello@example.com on a retro sign");
    expect(res.image_references).toEqual([]);
    expect(res.clean_base_prompt).toContain("hello@example.com");
  });
});

describe("complexity bounds and adversarial ReDoS resilience", () => {
  it("caps nesting depth at MAX_NESTING_DEPTH (10) for parentheses and brackets", () => {
    const deepParens = parsePrompt("(".repeat(15) + "cat" + ")".repeat(15));
    expect(deepParens.meta.max_depth_seen).toBe(15);
    expect(deepParens.meta.depth_capped).toBe(true);
    expect(deepParens.clean_base_prompt).toBe("cat");
    expect(deepParens.weight_map).toEqual([
      { phrase: "cat", weight: clampWeight(1.1 ** 10), tier: "Extreme" },
    ]);

    const deepBrackets = parsePrompt("[".repeat(15) + "cat" + "]".repeat(15));
    expect(deepBrackets.meta.max_depth_seen).toBe(15);
    expect(deepBrackets.meta.depth_capped).toBe(true);
    expect(deepBrackets.clean_base_prompt).toBe("cat");
    expect(deepBrackets.weight_map).toEqual([
      { phrase: "cat", weight: clampWeight(0.9 ** 10), tier: "Minimal" },
    ]);
  });

  it("caps total parsed tokens at MAX_PARSED_TOKENS (100)", () => {
    const manyWeights = Array.from({ length: 150 }, (_, i) => `(item${i})`).join(
      " "
    );
    const weightRes = parsePrompt(manyWeights);
    const weightTotal =
      weightRes.weight_map.length +
      weightRes.blends.length +
      weightRes.image_references.length +
      weightRes.negatives.length;

    expect(weightTotal).toBeLessThanOrEqual(MAX_PARSED_TOKENS);
    expect(weightRes.meta.token_count).toBeLessThanOrEqual(MAX_PARSED_TOKENS);
    expect(weightRes.meta.tokens_truncated).toBe(true);

    const manyNegatives =
      "landscape --no " +
      Array.from({ length: 150 }, (_, i) => `neg${i}`).join(", ");
    const negRes = parsePrompt(manyNegatives);
    const negTotal =
      negRes.weight_map.length +
      negRes.blends.length +
      negRes.image_references.length +
      negRes.negatives.length;

    expect(negTotal).toBeLessThanOrEqual(MAX_PARSED_TOKENS);
    expect(negRes.meta.token_count).toBeLessThanOrEqual(MAX_PARSED_TOKENS);
    expect(negRes.meta.tokens_truncated).toBe(true);
  });

  it("parses adversarial 4,000-char ReDoS payloads in strictly < 2ms", () => {
    const payloads = [
      "(".repeat(4000),
      "[(".repeat(2000),
      "[a:b:0.5".repeat(500),
    ];

    // Warm up JIT before measuring linear-time performance.
    for (let i = 0; i < 5; i++) {
      parsePrompt("((warmup)) [a:b:0.5] (@img1:style:1.2) --no blur");
      parsePrompt("(".repeat(200));
      parsePrompt("[(".repeat(100));
      parsePrompt("[a:b:0.5".repeat(50));
    }

    for (const payload of payloads) {
      const start = performance.now();
      const result = parsePrompt(payload);
      const elapsedMs = performance.now() - start;

      expect(result).toBeDefined();
      expect(elapsedMs).toBeLessThan(2);
    }
  });
});
