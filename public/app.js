(function () {
  "use strict";

  const MAX_PROMPT_LENGTH = 4000;
  const MAX_NESTING_DEPTH = 10;
  const MAX_PARSED_TOKENS = 100;
  const MIN_WEIGHT = 0.1;
  const MAX_WEIGHT = 2.5;
  const MIN_BLEND_RATIO = 0.05;
  const MAX_BLEND_RATIO = 0.95;

  const TARGET_MODELS = ["general", "image", "video", "compact"];
  const DEFAULT_MODEL = "general";
  const DEFAULT_MCP_URL = "https://weightmcp.pages.dev/mcp";
  const DEFAULT_PROMPT =
    '((cinematic portrait)) of (@img2:subject:1.4) in a [rainy:foggy:0.4] alley, (@img1:style:1.3), "Kodak Portra 400", [distant streetlights] --no blurry, neon, plastic';

  const PAREN_MULTIPLIER = 1.1;
  const BRACKET_MULTIPLIER = 0.9;

  const SUPPORTED_REF_ATTRIBUTES = [
    "style",
    "subject",
    "comp",
    "lighting",
    "palette",
    "texture",
    "pose",
  ];
  const REF_ATTRIBUTE_MAP = {
    style: "style",
    subject: "subject",
    comp: "comp",
    lighting: "lighting",
    palette: "palette",
    texture: "texture",
    pose: "pose",
  };

  // ---------------------------------------------------------------------------
  // Pure O(n) Character Helpers (zero regular expressions, zero recursion)
  // ---------------------------------------------------------------------------

  function isWhitespaceCode(code) {
    return (
      code === 32 ||
      code === 9 ||
      code === 10 ||
      code === 13 ||
      code === 12 ||
      code === 11 ||
      code === 160
    );
  }

  function isWhitespace(ch) {
    return ch.length > 0 && isWhitespaceCode(ch.charCodeAt(0));
  }

  function isDigitCode(code) {
    return code >= 48 && code <= 57;
  }

  function isAsciiAlphaCode(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  }

  function isIdentCode(code) {
    return isAsciiAlphaCode(code) || isDigitCode(code) || code === 95 || code === 45;
  }

  function isEmailLeftCode(code) {
    return isAsciiAlphaCode(code) || isDigitCode(code) || code === 95 || code === 46;
  }

  function isEscapableSyntaxCode(code) {
    return (
      code === 40 ||
      code === 41 ||
      code === 91 ||
      code === 93 ||
      code === 34 ||
      code === 58 ||
      code === 92
    );
  }

  function parseStrictNumber(raw) {
    let start = 0;
    let end = raw.length;
    while (start < end && isWhitespaceCode(raw.charCodeAt(start))) {
      start++;
    }
    while (end > start && isWhitespaceCode(raw.charCodeAt(end - 1))) {
      end--;
    }
    if (start >= end) {
      return null;
    }

    let idx = start;
    const firstCode = raw.charCodeAt(idx);
    if (firstCode === 43 || firstCode === 45) {
      idx++;
    }
    if (idx >= end) {
      return null;
    }

    let hasDigit = false;
    let hasDot = false;
    for (; idx < end; idx++) {
      const code = raw.charCodeAt(idx);
      if (isDigitCode(code)) {
        hasDigit = true;
      } else if (code === 46 && !hasDot) {
        hasDot = true;
      } else {
        return null;
      }
    }

    if (!hasDigit) {
      return null;
    }

    const parsed = Number(raw.slice(start, end));
    return Number.isFinite(parsed) ? parsed : null;
  }

  function clampWeight(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return 1.0;
    }
    const clamped = Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, value));
    return Math.round(clamped * 100) / 100;
  }

  function clampBlendRatio(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return 0.5;
    }
    const clamped = Math.min(MAX_BLEND_RATIO, Math.max(MIN_BLEND_RATIO, value));
    return Math.round(clamped * 100) / 100;
  }

  function getWeightTier(weight) {
    const w = clampWeight(weight);
    if (w <= 0.65) {
      return "Minimal";
    }
    if (w <= 0.94) {
      return "De-emphasized";
    }
    if (w <= 1.05) {
      return "Neutral";
    }
    if (w <= 1.25) {
      return "Emphasized";
    }
    if (w <= 1.5) {
      return "Dominant";
    }
    return "Extreme";
  }

  function normalizeText(raw) {
    const len = raw.length;
    let out = "";
    let pendingSpace = false;

    for (let i = 0; i < len; i++) {
      const code = raw.charCodeAt(i);
      if (isWhitespaceCode(code)) {
        if (out.length > 0) {
          pendingSpace = true;
        }
        continue;
      }

      const isAttachPunct =
        code === 44 ||
        code === 59 ||
        code === 33 ||
        code === 63 ||
        (code === 46 && (i + 1 >= len || !isDigitCode(raw.charCodeAt(i + 1))));

      if (pendingSpace) {
        if (!isAttachPunct) {
          out += " ";
        }
        pendingSpace = false;
      }

      out += raw[i];
    }

    return out;
  }

  // ---------------------------------------------------------------------------
  // Single-Pass Stack-Based O(n) Parser (exact parity with src/parser.ts)
  // ---------------------------------------------------------------------------

  function createFrame(kind, startOrder) {
    return {
      kind: kind,
      startOrder: startOrder,
      segments: [""],
      segmentHasDirectWord: [false],
      pendingWeights: [],
      pendingRefs: [],
    };
  }

  function appendToFrame(frame, text, marksDirectWord) {
    const idx = frame.segments.length - 1;
    frame.segments[idx] = (frame.segments[idx] || "") + text;
    if (marksDirectWord) {
      frame.segmentHasDirectWord[idx] = true;
    }
  }

  function appendCharToFrame(frame, ch, code) {
    const marksDirectWord = !isWhitespaceCode(code) && code !== 44;
    appendToFrame(frame, ch, marksDirectWord);
  }

  function isNegativeFlagStart(input, index, len) {
    if (index + 2 >= len) {
      return false;
    }
    if (input.charCodeAt(index) !== 45 || input.charCodeAt(index + 1) !== 45) {
      return false;
    }
    if (index > 0 && !isWhitespaceCode(input.charCodeAt(index - 1))) {
      return false;
    }
    const afterCode = input.charCodeAt(index + 2);
    return (
      !isWhitespaceCode(afterCode) &&
      afterCode !== 44 &&
      afterCode !== 45 &&
      afterCode !== 41 &&
      afterCode !== 93
    );
  }

  function joinSegments(segments, endExclusive) {
    if (endExclusive <= 0) {
      return "";
    }
    if (endExclusive === 1) {
      return segments[0] || "";
    }
    let out = segments[0] || "";
    for (let i = 1; i < endExclusive; i++) {
      out += ":" + (segments[i] || "");
    }
    return out;
  }

  function frameHasDirectWordUpTo(frame, endExclusive) {
    for (let i = 0; i < endExclusive; i++) {
      if (frame.segmentHasDirectWord[i]) {
        return true;
      }
    }
    return false;
  }

  function unwindFrameIntoParent(frame, parent) {
    const rawText = joinSegments(frame.segments, frame.segments.length);
    const hadDirectWord = frameHasDirectWordUpTo(frame, frame.segments.length);
    if (rawText.length > 0) {
      appendToFrame(parent, rawText, hadDirectWord);
    }
    for (let i = 0; i < frame.pendingWeights.length; i++) {
      if (frame.pendingWeights[i]) {
        parent.pendingWeights.push(frame.pendingWeights[i]);
      }
    }
    for (let i = 0; i < frame.pendingRefs.length; i++) {
      if (frame.pendingRefs[i]) {
        parent.pendingRefs.push(frame.pendingRefs[i]);
      }
    }
  }

  function parsePrompt(rawPrompt) {
    const safeInput = typeof rawPrompt === "string" ? rawPrompt : "";
    const inputLength = safeInput.length;
    const input =
      inputLength > MAX_PROMPT_LENGTH
        ? safeInput.slice(0, MAX_PROMPT_LENGTH)
        : safeInput;
    const len = input.length;

    let nextOrder = 0;
    const stack = [createFrame("root", nextOrder++)];

    const lockedPhrases = [];
    const lockedSeen = new Set();
    const blends = [];
    const negatives = [];
    const negativeSeen = new Set();

    let maxDepthSeen = 0;
    let excessDepth = 0;

    let inQuote = false;
    let quoteBuf = "";

    function addNegative(rawTerm) {
      const term = normalizeText(rawTerm);
      if (term.length === 0) {
        return;
      }
      const key = term.toLowerCase();
      if (!negativeSeen.has(key)) {
        negativeSeen.add(key);
        negatives.push(term);
      }
    }

    function closeBalancedFrame(frame, parent) {
      const segCount = frame.segments.length;

      // 1. Check prompt blending inside [A:B:ratio].
      if (frame.kind === "[" && segCount === 3) {
        const fromText = normalizeText(frame.segments[0] || "");
        const toText = normalizeText(frame.segments[1] || "");
        const ratioNum = parseStrictNumber(frame.segments[2] || "");
        if (fromText.length > 0 && toText.length > 0 && ratioNum !== null) {
          blends.push({
            from: fromText,
            to: toText,
            ratio: clampBlendRatio(ratioNum),
          });
          appendToFrame(parent, fromText + " / " + toText, false);
          for (let k = 0; k < frame.pendingWeights.length; k++) {
            if (frame.pendingWeights[k]) {
              parent.pendingWeights.push(frame.pendingWeights[k]);
            }
          }
          for (let k = 0; k < frame.pendingRefs.length; k++) {
            if (frame.pendingRefs[k]) {
              parent.pendingRefs.push(frame.pendingRefs[k]);
            }
          }
          return;
        }
      }

      // 2. Determine multiplier and phrase segments for (...) and [...].
      let multiplier = frame.kind === "(" ? PAREN_MULTIPLIER : BRACKET_MULTIPLIER;
      let phraseSegmentEnd = segCount;

      if (frame.kind === "(" && segCount >= 2) {
        const trailingNum = parseStrictNumber(frame.segments[segCount - 1] || "");
        if (trailingNum !== null) {
          multiplier = Math.max(0, trailingNum);
          phraseSegmentEnd = segCount - 1;
        }
      }

      const rawPhrase = joinSegments(frame.segments, phraseSegmentEnd);
      const normalizedPhrase = normalizeText(rawPhrase);
      const phraseHasDirectWord =
        frameHasDirectWordUpTo(frame, phraseSegmentEnd) ||
        (phraseSegmentEnd > 1 && normalizedPhrase.length > 0);

      for (let k = 0; k < frame.pendingWeights.length; k++) {
        const item = frame.pendingWeights[k];
        if (item) {
          item.weight *= multiplier;
          parent.pendingWeights.push(item);
        }
      }
      for (let k = 0; k < frame.pendingRefs.length; k++) {
        const refItem = frame.pendingRefs[k];
        if (refItem) {
          refItem.weight *= multiplier;
          parent.pendingRefs.push(refItem);
        }
      }

      if (phraseHasDirectWord && normalizedPhrase.length > 0) {
        parent.pendingWeights.push({
          phrase: normalizedPhrase,
          weight: multiplier,
          order: frame.startOrder,
        });
      }

      if (rawPhrase.length > 0) {
        appendToFrame(parent, rawPhrase, false);
      }
    }

    for (let i = 0; i < len; i++) {
      const code = input.charCodeAt(i);
      const current = stack[stack.length - 1];

      // Inside double-quoted locked span.
      if (inQuote) {
        if (code === 92 && i + 1 < len) {
          const nextCode = input.charCodeAt(i + 1);
          if (isEscapableSyntaxCode(nextCode)) {
            quoteBuf += input[i + 1];
            i++;
            continue;
          }
        }
        if (code === 34) {
          inQuote = false;
          if (quoteBuf.trim().length > 0) {
            if (!lockedSeen.has(quoteBuf)) {
              lockedSeen.add(quoteBuf);
              lockedPhrases.push(quoteBuf);
            }
            appendToFrame(current, quoteBuf, true);
          }
          quoteBuf = "";
          continue;
        }
        quoteBuf += input[i];
        continue;
      }

      // Escaped syntax character outside quotes.
      if (code === 92 && i + 1 < len) {
        const nextCode = input.charCodeAt(i + 1);
        if (isEscapableSyntaxCode(nextCode)) {
          appendCharToFrame(current, input[i + 1], nextCode);
          i++;
          continue;
        }
      }

      // Start of double-quoted locked span.
      if (code === 34) {
        inQuote = true;
        quoteBuf = "";
        continue;
      }

      // Opening bracket ( or [.
      if (code === 40 || code === 91) {
        const activeDepth = stack.length - 1;
        const nextRawDepth = activeDepth + excessDepth + 1;
        if (nextRawDepth > maxDepthSeen) {
          maxDepthSeen = nextRawDepth;
        }
        if (activeDepth < MAX_NESTING_DEPTH && excessDepth === 0) {
          stack.push(createFrame(code === 40 ? "(" : "[", nextOrder++));
        } else {
          excessDepth++;
        }
        continue;
      }

      // Closing bracket ) or ].
      if (code === 41 || code === 93) {
        if (excessDepth > 0) {
          excessDepth--;
          continue;
        }
        if (stack.length <= 1) {
          continue;
        }
        const targetKind = code === 41 ? "(" : "[";
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 1; s--) {
          if (stack[s].kind === targetKind) {
            matchIdx = s;
            break;
          }
        }
        if (matchIdx === -1) {
          continue;
        }
        while (stack.length - 1 > matchIdx) {
          const unclosed = stack.pop();
          const parent = stack[stack.length - 1];
          unwindFrameIntoParent(unclosed, parent);
        }
        const matched = stack.pop();
        const parent = stack[stack.length - 1];
        closeBalancedFrame(matched, parent);
        continue;
      }

      // Unescaped : inside an active bracket frame splits segments.
      if (code === 58 && stack.length > 1) {
        current.segments.push("");
        current.segmentHasDirectWord.push(false);
        continue;
      }

      // Negative flags: --no <list> or standalone --<term>.
      if (code === 45 && isNegativeFlagStart(input, i, len)) {
        const activeDepth = stack.length - 1;
        const c2 = input.charCodeAt(i + 2);
        const c3 = i + 3 < len ? input.charCodeAt(i + 3) : -1;
        const isNoKeyword =
          (c2 === 110 || c2 === 78) &&
          (c3 === 111 || c3 === 79) &&
          (i + 4 === len || isWhitespaceCode(input.charCodeAt(i + 4)));

        if (isNoKeyword) {
          let j = i + 4;
          while (j < len && isWhitespaceCode(input.charCodeAt(j))) {
            j++;
          }
          let termBuf = "";
          while (j < len) {
            const chCode = input.charCodeAt(j);
            if (activeDepth > 0 && (chCode === 41 || chCode === 93)) {
              break;
            }
            if (chCode === 45 && isNegativeFlagStart(input, j, len)) {
              break;
            }
            if (chCode === 44) {
              addNegative(termBuf);
              termBuf = "";
              j++;
              continue;
            }
            termBuf += input[j];
            j++;
          }
          addNegative(termBuf);
          i = j - 1;
          continue;
        }

        let j = i + 2;
        while (j < len) {
          const chCode = input.charCodeAt(j);
          if (
            isWhitespaceCode(chCode) ||
            chCode === 44 ||
            (activeDepth > 0 && (chCode === 41 || chCode === 93))
          ) {
            break;
          }
          j++;
        }
        const shortTerm = input.slice(i + 2, j).trim();
        if (shortTerm.length > 0 && shortTerm.toLowerCase() !== "no") {
          addNegative(shortTerm);
        }
        i = j - 1;
        continue;
      }

      // Attribute-based image reference: @img1, @img1:style, etc.
      if (
        code === 64 &&
        i + 1 < len &&
        isAsciiAlphaCode(input.charCodeAt(i + 1)) &&
        (i === 0 || !isEmailLeftCode(input.charCodeAt(i - 1)))
      ) {
        let j = i + 2;
        while (j < len && isIdentCode(input.charCodeAt(j))) {
          j++;
        }
        const refName = input.slice(i, j);
        let attribute = "overall";
        let endIdx = j;

        if (j < len && input.charCodeAt(j) === 58) {
          let k = j + 1;
          while (k < len && isIdentCode(input.charCodeAt(k))) {
            k++;
          }
          if (k > j + 1) {
            const candidate = input.slice(j + 1, k).toLowerCase();
            const mapped = REF_ATTRIBUTE_MAP[candidate];
            if (mapped !== undefined) {
              attribute = mapped;
              endIdx = k;
            }
          }
        }

        current.pendingRefs.push({
          ref: refName,
          attribute: attribute,
          weight: 1.0,
          order: nextOrder++,
        });
        appendToFrame(current, refName, false);
        i = endIdx - 1;
        continue;
      }

      // Regular character.
      appendCharToFrame(current, input[i], code);
    }

    if (inQuote) {
      const current = stack[stack.length - 1];
      appendToFrame(current, '"' + quoteBuf, true);
    }

    while (stack.length > 1) {
      const unclosed = stack.pop();
      const parent = stack[stack.length - 1];
      unwindFrameIntoParent(unclosed, parent);
    }

    const root = stack[0];
    const cleanBasePrompt = normalizeText(joinSegments(root.segments, root.segments.length));

    const sortedPendingWeights = root.pendingWeights
      .map(function (entry) {
        const clamped = clampWeight(entry.weight);
        return {
          phrase: entry.phrase,
          weight: clamped,
          tier: getWeightTier(clamped),
          order: entry.order,
        };
      })
      .sort(function (a, b) {
        return b.weight - a.weight || a.order - b.order;
      });

    let weightMap = sortedPendingWeights.map(function (entry) {
      return {
        phrase: entry.phrase,
        weight: entry.weight,
        tier: entry.tier,
      };
    });

    let imageReferences = root.pendingRefs.map(function (entry) {
      const clamped = clampWeight(entry.weight);
      return {
        ref: entry.ref,
        attribute: entry.attribute,
        weight: clamped,
        tier: getWeightTier(clamped),
      };
    });

    let finalBlends = blends;
    let finalNegatives = negatives;

    const totalBeforeCap =
      weightMap.length +
      finalBlends.length +
      imageReferences.length +
      finalNegatives.length;
    const tokensTruncated = totalBeforeCap > MAX_PARSED_TOKENS;

    if (tokensTruncated) {
      let remaining = MAX_PARSED_TOKENS;

      if (weightMap.length > remaining) {
        weightMap = weightMap.slice(0, remaining);
        remaining = 0;
      } else {
        remaining -= weightMap.length;
      }

      if (finalBlends.length > remaining) {
        finalBlends = finalBlends.slice(0, remaining);
        remaining = 0;
      } else {
        remaining -= finalBlends.length;
      }

      if (imageReferences.length > remaining) {
        imageReferences = imageReferences.slice(0, remaining);
        remaining = 0;
      } else {
        remaining -= imageReferences.length;
      }

      if (finalNegatives.length > remaining) {
        finalNegatives = finalNegatives.slice(0, remaining);
      }
    }

    const tokenCount =
      weightMap.length +
      finalBlends.length +
      imageReferences.length +
      finalNegatives.length;

    return {
      clean_base_prompt: cleanBasePrompt,
      weight_map: weightMap,
      locked_phrases: lockedPhrases,
      blends: finalBlends,
      image_references: imageReferences,
      negatives: finalNegatives,
      meta: {
        input_length: inputLength,
        max_depth_seen: maxDepthSeen,
        depth_capped: maxDepthSeen > MAX_NESTING_DEPTH,
        token_count: tokenCount,
        tokens_truncated: tokensTruncated,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Blueprint Compiler (byte-for-byte parity with src/mcp.ts)
  // ---------------------------------------------------------------------------

  function targetModelDirective(targetModel) {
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

  function buildDirectives(targetModel, parsed) {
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

  function compileWeightedPrompt(prompt, targetModel) {
    const model = targetModel || DEFAULT_MODEL;
    const parsed = parsePrompt(prompt);
    return {
      blueprint: {
        target_model: model,
        clean_base_prompt: parsed.clean_base_prompt,
        weight_map: parsed.weight_map,
        locked_phrases: parsed.locked_phrases,
        blends: parsed.blends,
        image_references: parsed.image_references,
        negatives: parsed.negatives,
        directives: buildDirectives(model, parsed),
      },
      meta: parsed.meta,
    };
  }

  // Expose pure functions for deterministic Node parity verification
  if (typeof globalThis !== "undefined") {
    globalThis.WeightMCP = {
      MAX_PROMPT_LENGTH: MAX_PROMPT_LENGTH,
      MAX_NESTING_DEPTH: MAX_NESTING_DEPTH,
      MAX_PARSED_TOKENS: MAX_PARSED_TOKENS,
      MIN_WEIGHT: MIN_WEIGHT,
      MAX_WEIGHT: MAX_WEIGHT,
      MIN_BLEND_RATIO: MIN_BLEND_RATIO,
      MAX_BLEND_RATIO: MAX_BLEND_RATIO,
      TARGET_MODELS: TARGET_MODELS,
      DEFAULT_MODEL: DEFAULT_MODEL,
      SUPPORTED_REF_ATTRIBUTES: SUPPORTED_REF_ATTRIBUTES,
      clampWeight: clampWeight,
      clampBlendRatio: clampBlendRatio,
      getWeightTier: getWeightTier,
      parsePrompt: parsePrompt,
      targetModelDirective: targetModelDirective,
      buildDirectives: buildDirectives,
      compileWeightedPrompt: function (prompt, targetModel) {
        return compileWeightedPrompt(prompt, targetModel).blueprint;
      },
    };
  }

  // Exit cleanly in non-DOM environments (Node parity verification)
  if (typeof document === "undefined") {
    return;
  }

  // ---------------------------------------------------------------------------
  // Hero Interactive ((prompt weights)) Micro-Game Levels
  // ---------------------------------------------------------------------------

  const HERO_TOY_LEVELS = [
    {
      open: "[",
      close: "]",
      badge: "0.7\u00d7",
      aria: "Prompt weights softened at 0.7x. Click to cycle weight level.",
    },
    {
      open: "",
      close: "",
      badge: "1.0\u00d7",
      aria: "Prompt weights neutral at 1.0x. Click to cycle weight level.",
    },
    {
      open: "((",
      close: "))",
      badge: "1.21\u00d7",
      aria: "Prompt weights emphasized at 1.21x. Click to cycle weight level.",
    },
    {
      open: "(((",
      close: ")))",
      badge: "1.33\u00d7",
      aria: "Prompt weights strongly emphasized at 1.33x. Click to cycle weight level.",
    },
  ];

  // ---------------------------------------------------------------------------
  // Curated Side-by-Side Text Comparison Scenarios
  // ---------------------------------------------------------------------------

  const MODEL_DISPLAY = {
    general: "General",
    image: "Image",
    video: "Video",
    compact: "Compact",
  };

  function weightToBucket(w) {
    if (w <= 0.7) {
      return "subtle";
    }
    if (w < 0.95) {
      return "soft";
    }
    if (w <= 1.05) {
      return "neutral";
    }
    if (w <= 1.25) {
      return "emphasized";
    }
    if (w <= 1.55) {
      return "dominant";
    }
    return "extreme";
  }

  function weightToVisualKind(w, baseType) {
    if (baseType === "ref") {
      return "ref";
    }
    if (baseType === "lock" || baseType === "blend" || baseType === "neg") {
      return baseType;
    }
    if (w > 1.05) {
      return "boost";
    }
    if (w < 0.95) {
      return "lower";
    }
    return "neutral";
  }

  function describeWeightedToken(w, token) {
    const tier = getWeightTier(w);
    const numStr = w.toFixed(2) + "\u00d7";
    if (token.type === "ref") {
      const attrNote = token.attrNote || "extracts only the bound attribute";
      return numStr + " " + tier + " " + token.attribute + " reference: " + attrNote;
    }
    if (w >= 1.51) {
      return numStr + " Extreme: front-loaded first with maximum intrinsic visual emphasis";
    }
    if (w >= 1.26) {
      return numStr + " Dominant: front-loaded early as a primary focal detail";
    }
    if (w >= 1.06) {
      return numStr + " Emphasized: lifted forward with stronger visual vocabulary";
    }
    if (w >= 0.95) {
      return numStr + " Neutral: balanced naturally in standard scene phrasing";
    }
    if (w >= 0.66) {
      return numStr + " De-emphasized: softened gently into the background without deleting it";
    }
    return numStr + " Minimal: back-loaded quietly at subtle, understated contrast";
  }

  const SCENARIOS = {
    portrait: {
      defaultModel: "general",
      segments: [
        { tokenId: "p1" },
        { text: " with " },
        { tokenId: "p2" },
        { text: ", " },
        { tokenId: "p3" },
        { text: ", " },
        { tokenId: "p4" },
        { text: " " },
        { tokenId: "p5" },
      ],
      tokens: [
        {
          id: "p1",
          type: "weight",
          dialable: true,
          basePhrase: "weathered fisherman portrait",
          defaultSyntax: "((weathered fisherman portrait))",
          defaultWeight: 1.21,
          phrases: {
            subtle: "A subtle weathered fisherman portrait",
            soft: "An understated weathered fisherman portrait",
            neutral: "A weathered fisherman portrait",
            emphasized: "A richly detailed weathered fisherman portrait",
            dominant: "A commanding, deeply textured weathered fisherman portrait",
            extreme: "An unmistakable, hyper-detailed weathered fisherman portrait filling the frame",
          },
        },
        {
          id: "p2",
          type: "weight",
          dialable: true,
          basePhrase: "crisp salt-and-pepper beard",
          defaultSyntax: "(crisp salt-and-pepper beard:1.45)",
          defaultWeight: 1.45,
          phrases: {
            subtle: "with a faint hint of a salt-and-pepper beard",
            soft: "with a soft salt-and-pepper beard",
            neutral: "with a crisp salt-and-pepper beard",
            emphasized: "highlighting a well-defined, crisp salt-and-pepper beard",
            dominant: "centered on an intricately defined, crisp salt-and-pepper beard",
            extreme: "anchored relentlessly by an intensely tactile, wire-sharp salt-and-pepper beard",
          },
        },
        {
          id: "p3",
          type: "lock",
          dialable: false,
          defaultSyntax: '"Kodak Portra 400"',
          description: "Locked verbatim: preserved word-for-word without rewording",
          phrase: "captured on Kodak Portra 400",
        },
        {
          id: "p4",
          type: "weight",
          dialable: true,
          basePhrase: "muted harbor fog",
          defaultSyntax: "[muted harbor fog]",
          defaultWeight: 0.9,
          phrases: {
            subtle: "with a barely perceptible trace of muted harbor fog far behind",
            soft: "with faint muted harbor fog resting gently in the background",
            neutral: "set against muted harbor fog",
            emphasized: "framed by drifting muted harbor fog behind him",
            dominant: "enveloped in thick, prominent muted harbor fog",
            extreme: "engulfed by dense, overarching muted harbor fog dominating the atmosphere",
          },
        },
        {
          id: "p5",
          type: "neg",
          dialable: false,
          defaultSyntax: "--no airbrushed skin, plastic sheen",
          descriptionByModel: {
            compact: "Excluded: appended as a trailing --no flag in Compact mode",
            default: "Excluded: translated cleanly into natural-language exclusions",
          },
          phraseByModel: {
            compact: "--no airbrushed skin, plastic sheen",
            general: "completely free of airbrushed skin or plastic sheen.",
            image: "with organic skin texture, crisp natural grain, and zero airbrushed skin or plastic sheen.",
            video: "maintaining natural organic skin texture in subtle motion, free of airbrushed skin or plastic sheen.",
          },
        },
      ],
      outputOrder: ["p1", "p2", "p3", "p4", "p5"],
      separators: {
        compact: [" ", " ", ", ", ", ", " "],
        default: [" ", " ", ", ", ", ", ", "],
      },
    },

    style: {
      defaultModel: "image",
      segments: [
        { tokenId: "s1" },
        { text: " walking across a stone footbridge, " },
        { tokenId: "s2" },
        { text: ", " },
        { tokenId: "s3" },
        { text: ", " },
        { tokenId: "s4" },
        { text: " " },
        { tokenId: "s5" },
      ],
      tokens: [
        {
          id: "s1",
          type: "ref",
          dialable: true,
          refName: "@img2",
          attribute: "subject",
          bridgeAttr: "SUBJ",
          attrNote: "locks onto identity and form without copying background",
          defaultSyntax: "(@img2:subject:1.4)",
          defaultWeight: 1.4,
          phrases: {
            subtle: "Lightly echoing the silhouette of @img2 walking across a stone footbridge",
            soft: "Softly suggesting @img2 walking across a stone footbridge",
            neutral: "Featuring @img2 walking across a stone footbridge",
            emphasized: "Clearly centering the identity of @img2 walking across a stone footbridge",
            dominant: "Preserve the unmistakable identity and form of @img2 walking across a stone footbridge",
            extreme: "Locked tightly to the exact presence and identity of @img2 dominating a stone footbridge",
          },
        },
        {
          id: "s2",
          type: "ref",
          dialable: true,
          refName: "@img1",
          attribute: "style",
          bridgeAttr: "STYLE",
          attrNote: "borrows texture and tonal mood only, never objects",
          defaultSyntax: "(@img1:style:1.3)",
          defaultWeight: 1.3,
          phrases: {
            subtle: "touched lightly by @img1's surface mood without borrowing its objects",
            soft: "carrying a gentle echo of @img1's visual style without borrowing objects",
            neutral: "rendered in the surface style of @img1 without borrowing its objects",
            emphasized: "adopting the textured artistic character of @img1 without borrowing objects",
            dominant: "adopting strictly the rich surface texture and tonal mood of @img1 without borrowing its objects",
            extreme: "saturated deeply with the unmistakable artistic signature of @img1 while excluding its objects",
          },
        },
        {
          id: "s3",
          type: "ref",
          dialable: true,
          refName: "@img1",
          attribute: "lighting",
          bridgeAttr: "LIGHT",
          attrNote: "transfers directional light and shadow character only",
          defaultSyntax: "(@img1:lighting:1.1)",
          defaultWeight: 1.1,
          phrases: {
            subtle: "with a whisper of @img1's ambient illumination",
            soft: "gently informed by @img1's soft lighting",
            neutral: "lit to match @img1",
            emphasized: "shaped by the directional lighting character of @img1",
            dominant: "sculpted prominently by the dramatic light and shadow of @img1",
            extreme: "dramatically carved by the exact high-contrast lighting geometry of @img1",
          },
        },
        {
          id: "s4",
          type: "ref",
          dialable: true,
          refName: "@img1",
          attribute: "palette",
          bridgeAttr: "COLOR",
          attrNote: "echoes color harmony gently without overpowering the scene",
          defaultSyntax: "[@img1:palette]",
          defaultWeight: 0.9,
          phrases: {
            subtle: "carrying only a faint trace of @img1's color tones",
            soft: "gently echoing the muted color palette of @img1",
            neutral: "using the balanced palette of @img1",
            emphasized: "harmonized in the distinct color palette of @img1",
            dominant: "anchored strongly in the signature color palette of @img1",
            extreme: "governed completely by the full chromatic palette of @img1",
          },
        },
        {
          id: "s5",
          type: "neg",
          dialable: false,
          defaultSyntax: "--no clutter, watermark",
          descriptionByModel: {
            compact: "Excluded: appended natively as a trailing --no flag in Compact mode",
            default: "Excluded: cleanly phrased as natural-language exclusions without CLI flags",
          },
          phraseByModel: {
            compact: "--no clutter, watermark",
            general: "clean and completely free of clutter or watermarks.",
            image: "with crisp framing, fine surface clarity, and completely free of clutter or watermarks.",
            video: "in a smooth continuous take, completely free of clutter or watermarks.",
          },
        },
      ],
      outputOrder: ["s1", "s2", "s3", "s4", "s5"],
      separators: {
        compact: [" ", ", ", ", ", ", ", " "],
        default: [" ", ", ", ", ", ", ", ", "],
      },
    },

    blend: {
      defaultModel: "compact",
      segments: [
        { tokenId: "b1" },
        { text: " in " },
        { tokenId: "b2" },
        { text: " architecture, " },
        { tokenId: "b3" },
        { text: ", " },
        { tokenId: "b4" },
        { text: " " },
        { tokenId: "b5" },
      ],
      tokens: [
        {
          id: "b1",
          type: "weight",
          dialable: true,
          basePhrase: "monolithic library atrium",
          defaultSyntax: "((monolithic library atrium))",
          defaultWeight: 1.21,
          phrases: {
            subtle: "A quiet monolithic library atrium",
            soft: "An understated monolithic library atrium",
            neutral: "A monolithic library atrium",
            emphasized: "A commanding monolithic library atrium",
            dominant: "A monumental, towering monolithic library atrium",
            extreme: "An awe-inspiring, colossal monolithic library atrium filling the entire frame",
          },
        },
        {
          id: "b2",
          type: "blend",
          dialable: false,
          bridgeText: "65/35",
          defaultSyntax: "[brutalist:art deco:0.35]",
          description: "65/35 blend: fuses art deco symmetry cleanly into brutalist concrete",
          phrase: "constructed as a seamless 65% brutalist and 35% art deco architectural hybrid",
        },
        {
          id: "b3",
          type: "weight",
          dialable: true,
          basePhrase: "warm travertine columns",
          defaultSyntax: "(warm travertine columns:1.4)",
          defaultWeight: 1.4,
          phrases: {
            subtle: "accented subtly by warm travertine columns",
            soft: "framed gently by warm travertine columns",
            neutral: "lined with warm travertine columns",
            emphasized: "elevated by crisp warm travertine columns",
            dominant: "defined by prominent, sculpted warm travertine columns",
            extreme: "overwhelmingly structured around monumental, richly veined warm travertine columns",
          },
        },
        {
          id: "b4",
          type: "weight",
          dialable: true,
          basePhrase: "quiet reading tables",
          defaultSyntax: "[quiet reading tables]",
          defaultWeight: 0.9,
          phrases: {
            subtle: "with barely visible reading tables tucked far into the distance",
            soft: "with understated quiet reading tables tucked softly toward the background",
            neutral: "furnished with quiet reading tables",
            emphasized: "arranged with inviting quiet reading tables",
            dominant: "centered prominently around rows of quiet reading tables",
            extreme: "anchored immediately in the foreground by crisp quiet reading tables",
          },
        },
        {
          id: "b5",
          type: "neg",
          dialable: false,
          defaultSyntax: "--no blurry, modern glass, neon",
          descriptionByModel: {
            compact: "Excluded: preserved as concise trailing --no flags in Compact mode",
            default: "Excluded: phrased as clean natural-language exclusions",
          },
          phraseByModel: {
            compact: "--no blurry, modern glass, neon",
            general: "crisp in focus and completely free of modern glass or neon.",
            image: "razor-sharp architectural textures and lighting, completely free of modern glass or neon.",
            video: "gliding smoothly through crisp architectural depth, free of blur, modern glass, or neon.",
          },
        },
      ],
      outputOrder: ["b1", "b3", "b2", "b4", "b5"],
      separators: {
        compact: [" ", ", ", ", ", ", ", " "],
        default: [" ", ", ", ", ", ", ", ", "],
      },
    },

    motion: {
      defaultModel: "video",
      segments: [
        { tokenId: "m1" },
        { text: " of a lone cyclist crossing a " },
        { tokenId: "m2" },
        { text: " coastal road, " },
        { tokenId: "m3" },
        { text: ", " },
        { tokenId: "m4" },
        { text: ", " },
        { tokenId: "m5" },
        { text: " " },
        { tokenId: "m6" },
      ],
      tokens: [
        {
          id: "m1",
          type: "weight",
          dialable: true,
          basePhrase: "slow tracking shot",
          defaultSyntax: "((slow tracking shot))",
          defaultWeight: 1.21,
          phrases: {
            subtle: "A gentle, understated tracking shot",
            soft: "A quiet, unhurried tracking shot",
            neutral: "A slow tracking shot",
            emphasized: "A steady, deliberate slow tracking shot",
            dominant: "A hypnotic, gliding slow tracking shot moving smoothly alongside the road",
            extreme: "An intensely disciplined, silk-smooth slow tracking shot driving every frame",
          },
        },
        {
          id: "m2",
          type: "blend",
          dialable: false,
          bridgeText: "50/50",
          defaultSyntax: "[mist:rain:0.5]",
          description: "50/50 blend: merges mist and rain into an even coastal atmosphere",
          phrase: "following a lone cyclist across a coastal road immersed in an even 50/50 hybrid of mist and rain",
        },
        {
          id: "m3",
          type: "lock",
          dialable: false,
          defaultSyntax: '"35mm anamorphic"',
          description: "Locked verbatim: keeps exact lens wording untouched",
          phrase: "rendered on 35mm anamorphic",
        },
        {
          id: "m4",
          type: "weight",
          dialable: true,
          basePhrase: "wet asphalt reflections",
          defaultSyntax: "(wet asphalt reflections:1.4)",
          defaultWeight: 1.4,
          phrases: {
            subtle: "with faint wet asphalt reflections below",
            soft: "over subtle wet asphalt reflections",
            neutral: "over wet asphalt reflections",
            emphasized: "highlighting crisp wet asphalt reflections",
            dominant: "showcasing vivid, gleaming wet asphalt reflections across the pavement",
            extreme: "dominated by razor-sharp, mirror-like wet asphalt reflections filling the lower frame",
          },
        },
        {
          id: "m5",
          type: "weight",
          dialable: true,
          basePhrase: "distant headland",
          defaultSyntax: "[distant headland]",
          defaultWeight: 0.9,
          phrases: {
            subtle: "with the barest outline of a distant headland fading into the horizon",
            soft: "with a subtle distant headland resting softly along the horizon",
            neutral: "framed against a distant headland on the horizon",
            emphasized: "backed by a clear distant headland along the coast",
            dominant: "backed by a prominent headland rising sharply along the coast",
            extreme: "towered over by an imposing coastal headland dominating the horizon",
          },
        },
        {
          id: "m6",
          type: "neg",
          dialable: false,
          defaultSyntax: "--no camera shake, jitter",
          descriptionByModel: {
            compact: "Excluded: emitted as a trailing --no flag in Compact mode",
            default: "Excluded: clean stability exclusions in natural language",
          },
          phraseByModel: {
            compact: "--no camera shake, jitter",
            general: "completely free of camera shake or jitter.",
            image: "crisp photographic stability with sharp framing and zero blur or jitter.",
            video: "with steady pacing and smooth camera flow, completely free of camera shake or jitter.",
          },
        },
      ],
      outputOrder: ["m1", "m4", "m2", "m3", "m5", "m6"],
      separators: {
        compact: [" ", " ", ", ", ", ", ", ", " "],
        default: [" ", " ", ", ", ", ", ", ", ", "],
      },
    },
  };

  // ---------------------------------------------------------------------------
  // Safe DOM & Motion Utilities (Strict createElement, CSP-safe)
  // ---------------------------------------------------------------------------

  const prefersReducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function tierToSlug(tier) {
    switch (tier) {
      case "Minimal":
        return "minimal";
      case "De-emphasized":
        return "deemphasized";
      case "Neutral":
        return "neutral";
      case "Emphasized":
        return "emphasized";
      case "Dominant":
        return "dominant";
      case "Extreme":
        return "extreme";
      default:
        return "neutral";
    }
  }

  function clearNode(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) {
      el.className = className;
    }
    if (text !== undefined && text !== null) {
      el.textContent = String(text);
    }
    return el;
  }

  function getMcpEndpointUrl() {
    if (
      typeof window !== "undefined" &&
      window.location &&
      (window.location.protocol === "http:" || window.location.protocol === "https:") &&
      window.location.origin &&
      window.location.origin !== "null"
    ) {
      return window.location.origin + "/mcp";
    }
    return DEFAULT_MCP_URL;
  }

  function copyTextToClipboard(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    const temp = document.createElement("textarea");
    temp.value = text;
    temp.setAttribute("readonly", "");
    temp.className = "skip-link";
    document.body.appendChild(temp);
    temp.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_err) {
      ok = false;
    }
    document.body.removeChild(temp);
    return ok;
  }

  const copyTimers = new WeakMap();

  function flashCopied(button, copiedLabel) {
    if (!button) {
      return;
    }
    const existingTimer = copyTimers.get(button);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const labelEl = button.querySelector(".btn-label") || button;
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = labelEl.textContent || "Copy";
    }
    labelEl.textContent = copiedLabel || "Copied";
    button.classList.add("is-copied");
    const timer = setTimeout(function () {
      labelEl.textContent = button.dataset.originalLabel || "Copy";
      button.classList.remove("is-copied");
      copyTimers.delete(button);
    }, 1800);
    copyTimers.set(button, timer);
  }

  function buildPromptBundle(rawPrompt, blueprint) {
    return (
      "Rewrite the prompt strictly following this WeightMCP blueprint. Return only the compiled prompt.\n\n" +
      "Raw Weighted Prompt:\n" +
      rawPrompt.trim() +
      "\n\nWeightMCP Blueprint (JSON):\n```json\n" +
      JSON.stringify(blueprint, null, 2) +
      "\n```"
    );
  }

  function positionGlidingPill(groupEl, activeBtn) {
    if (!groupEl || !activeBtn) {
      return;
    }
    const pill = groupEl.querySelector(".pill-indicator");
    if (!pill) {
      return;
    }
    const x = activeBtn.offsetLeft;
    const y = activeBtn.offsetTop;
    const w = activeBtn.offsetWidth;
    const h = activeBtn.offsetHeight;
    if (w <= 0 || h <= 0) {
      return;
    }
    pill.style.transform = "translate3d(" + x + "px, " + y + "px, 0)";
    pill.style.width = w + "px";
    pill.style.height = h + "px";
    pill.classList.add("is-ready");
  }

  function wireTablistKeyboard(tabs, onSelect) {
    for (let i = 0; i < tabs.length; i++) {
      tabs[i].addEventListener("keydown", function (event) {
        let nextIdx = -1;
        if (event.key === "ArrowRight") {
          nextIdx = (i + 1) % tabs.length;
        } else if (event.key === "ArrowLeft") {
          nextIdx = (i - 1 + tabs.length) % tabs.length;
        } else if (event.key === "Home") {
          nextIdx = 0;
        } else if (event.key === "End") {
          nextIdx = tabs.length - 1;
        }
        if (nextIdx !== -1) {
          event.preventDefault();
          tabs[nextIdx].focus();
          onSelect(tabs[nextIdx]);
        }
      });
    }
  }

  function initScrollReveal() {
    const sections = document.querySelectorAll(".reveal-section");
    if (!sections.length) {
      return;
    }
    if (prefersReducedMotion || typeof IntersectionObserver === "undefined") {
      for (let i = 0; i < sections.length; i++) {
        sections[i].classList.add("is-visible");
      }
      return;
    }

    document.documentElement.classList.add("reveal-ready");

    const observer = new IntersectionObserver(
      function (entries) {
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) {
            entries[i].target.classList.add("is-visible");
            observer.unobserve(entries[i].target);
          }
        }
      },
      {
        threshold: 0.06,
        rootMargin: "0px 0px -30px 0px",
      }
    );

    const vh = window.innerHeight || 900;
    for (let i = 0; i < sections.length; i++) {
      const rect = sections[i].getBoundingClientRect();
      if (rect.top < vh * 0.96) {
        sections[i].classList.add("is-visible");
      } else {
        observer.observe(sections[i]);
      }
    }
  }

  function initHeroWeightToy() {
    const toyBtn = document.getElementById("hero-weight-toy");
    const openEl = document.getElementById("hwt-open");
    const closeEl = document.getElementById("hwt-close");
    const badgeEl = document.getElementById("hwt-badge");
    if (!toyBtn || !openEl || !closeEl || !badgeEl) {
      return;
    }

    let level = Number(toyBtn.getAttribute("data-level"));
    if (!Number.isInteger(level) || level < 0 || level >= HERO_TOY_LEVELS.length) {
      level = 2;
    }

    function applyLevel(nextLevel, shouldPop) {
      level = ((nextLevel % HERO_TOY_LEVELS.length) + HERO_TOY_LEVELS.length) % HERO_TOY_LEVELS.length;
      const spec = HERO_TOY_LEVELS[level];
      toyBtn.setAttribute("data-level", String(level));
      toyBtn.setAttribute("aria-label", spec.aria);
      openEl.textContent = spec.open;
      closeEl.textContent = spec.close;
      badgeEl.textContent = spec.badge;

      if (shouldPop && !prefersReducedMotion) {
        toyBtn.classList.remove("is-popping");
        void toyBtn.offsetWidth;
        toyBtn.classList.add("is-popping");
      }
    }

    applyLevel(level, false);
    toyBtn.addEventListener("click", function () {
      applyLevel(level + 1, true);
    });
  }

  // ---------------------------------------------------------------------------
  // Main Initialization
  // ---------------------------------------------------------------------------

  function init() {
    initScrollReveal();
    initHeroWeightToy();

    // -------------------------------------------------------------------------
    // 1. Dynamic MCP URL Hydration + Above-the-Fold Hero MCP Row
    // -------------------------------------------------------------------------
    const liveMcpUrl = getMcpEndpointUrl();

    const heroMcpUrlEl = document.getElementById("hero-mcp-url");
    if (heroMcpUrlEl) {
      heroMcpUrlEl.textContent = liveMcpUrl;
    }

    const endpointUrlEl = document.getElementById("mcp-endpoint-url");
    if (endpointUrlEl) {
      endpointUrlEl.textContent = liveMcpUrl;
    }

    const setupCodeIds = ["code-claude", "code-chatgpt", "code-gemini-cli", "code-gemini-gem"];
    for (let i = 0; i < setupCodeIds.length; i++) {
      const codeEl = document.getElementById(setupCodeIds[i]);
      if (codeEl && codeEl.textContent) {
        codeEl.textContent = codeEl.textContent.split(DEFAULT_MCP_URL).join(liveMcpUrl);
      }
    }

    const btnHeroEndpoint = document.getElementById("btn-hero-endpoint");
    if (btnHeroEndpoint) {
      btnHeroEndpoint.addEventListener("click", function () {
        copyTextToClipboard(liveMcpUrl).then(function () {
          flashCopied(btnHeroEndpoint, "Copied");
        });
      });
    }

    const btnCopyEndpoint = document.getElementById("btn-copy-endpoint");
    if (btnCopyEndpoint) {
      btnCopyEndpoint.addEventListener("click", function () {
        copyTextToClipboard(liveMcpUrl).then(function () {
          flashCopied(btnCopyEndpoint, "Copied");
        });
      });
    }

    const btnInstallMcp = document.getElementById("btn-install-mcp");
    const connectSection = document.getElementById("connect");
    const connectShell = document.getElementById("connect-shell");
    let highlightTimer = null;

    if (btnInstallMcp && connectSection) {
      btnInstallMcp.addEventListener("click", function () {
        connectSection.classList.add("is-visible");
        if (connectSection.scrollIntoView) {
          connectSection.scrollIntoView({
            behavior: prefersReducedMotion ? "auto" : "smooth",
            block: "start",
          });
        }
        if (connectShell) {
          if (highlightTimer) {
            clearTimeout(highlightTimer);
          }
          connectShell.classList.remove("is-highlighted");
          void connectShell.offsetWidth;
          connectShell.classList.add("is-highlighted");
          highlightTimer = setTimeout(function () {
            connectShell.classList.remove("is-highlighted");
            highlightTimer = null;
          }, 1500);
        }
      });
    }

    // -------------------------------------------------------------------------
    // 2. Hero: Interactive Side-by-Side Text Comparison Showcase
    // -------------------------------------------------------------------------
    const showcaseCard = document.getElementById("showcase-card");
    const showcaseStage = document.getElementById("showcase-stage");
    const sceneSwitcherEl = document.querySelector(".scene-switcher");
    const sceneTabs = document.querySelectorAll(".scene-switcher .gliding-tab[data-scene]");
    const modelPickerEl = document.querySelector(".model-picker");
    const modelOptions = document.querySelectorAll(".model-picker .model-option[data-model]");
    const stepDotsEl = document.getElementById("step-dots");
    const btnAutoplay = document.getElementById("btn-autoplay");

    const syntaxCanvas = document.getElementById("syntax-canvas");
    const syntaxTokensEl = document.getElementById("syntax-tokens");
    const trueFocusFrame = document.getElementById("true-focus-frame");
    const bridgeBadgeEl = document.getElementById("bridge-badge");
    const bridgeValueEl = document.getElementById("bridge-value");

    const compiledLabelEl = document.getElementById("compiled-label");
    const compiledProseEl = document.getElementById("compiled-prose");

    const tokenKindDot = document.getElementById("token-kind-dot");
    const tokenDescEl = document.getElementById("token-description");
    const tokenFixedBadge = document.getElementById("token-fixed-badge");
    const weightDialWrap = document.getElementById("weight-dial-wrap");
    const inspectorMeterEl = document.getElementById("inspector-meter");
    const inspectorMeterFill = document.getElementById("inspector-meter-fill");
    const slidingNumberEl = document.getElementById("sliding-number");
    const dialStops = document.querySelectorAll(".weight-dial .dial-stop[data-weight]");

    const btnHeroCopy = document.getElementById("btn-hero-copy");
    const btnEditPlayground = document.getElementById("btn-edit-playground");

    let activeSceneKey = "portrait";
    let activeShowcaseModel = DEFAULT_MODEL;
    let activeTokenIndex = 0;
    let userPausedAuto = prefersReducedMotion;
    let hoverPausedAuto = false;
    let autoTimer = null;
    const tokenWeights = {};

    function getScene() {
      return SCENARIOS[activeSceneKey] || SCENARIOS.portrait;
    }

    function getTokenWeight(token) {
      if (!token.dialable) {
        return 1.0;
      }
      if (tokenWeights[token.id] !== undefined) {
        return tokenWeights[token.id];
      }
      return token.defaultWeight;
    }

    function formatTokenSyntax(token) {
      if (!token.dialable) {
        return token.defaultSyntax;
      }
      const w = getTokenWeight(token);
      if (Math.abs(w - token.defaultWeight) < 0.005) {
        return token.defaultSyntax;
      }
      const core =
        token.type === "ref"
          ? token.refName + ":" + token.attribute
          : token.basePhrase;

      if (w <= 0.7) {
        const singleSoft = "[" + core + "]";
        return token.defaultSyntax === singleSoft ? "[[" + core + "]]" : singleSoft;
      }
      if (w < 0.95) {
        return "[" + core + "]";
      }
      if (w <= 1.05) {
        return core;
      }
      const formatted = Number.isInteger(w) ? w.toFixed(1) : String(w);
      if (w <= 1.55) {
        return "(" + core + ":" + formatted + ")";
      }
      return "((" + core + ":" + formatted + "))";
    }

    function getTokenPhrase(token, model) {
      if (token.type === "lock" || token.type === "blend") {
        return token.phrase;
      }
      if (token.type === "neg") {
        return token.phraseByModel[model] || token.phraseByModel.general;
      }
      const bucket = weightToBucket(getTokenWeight(token));
      return token.phrases[bucket] || token.phrases.neutral;
    }

    function getPhraseTier(token, weight) {
      if (token.type === "lock" || token.type === "blend" || token.type === "neg") {
        return token.type;
      }
      return weightToBucket(weight);
    }

    function getTokenDescription(token, model) {
      if (token.type === "lock" || token.type === "blend") {
        return token.description;
      }
      if (token.type === "neg") {
        return token.descriptionByModel[model] || token.descriptionByModel.default;
      }
      return describeWeightedToken(getTokenWeight(token), token);
    }

    function formatBridgeLabel(token, weight) {
      if (token.type === "lock") {
        return "LOCK";
      }
      if (token.type === "blend") {
        return token.bridgeText || "50/50";
      }
      if (token.type === "neg") {
        return "NO";
      }
      if (token.type === "ref") {
        const attrLabel = token.bridgeAttr || token.attribute.toUpperCase();
        return attrLabel + " " + clampWeight(weight).toFixed(1) + "\u00d7";
      }
      return clampWeight(weight).toFixed(2) + "\u00d7";
    }

    function formatFixedBadge(token) {
      if (token.type === "lock") {
        return "Verbatim Lock";
      }
      if (token.type === "blend") {
        return (token.bridgeText || "50/50") + " Blend";
      }
      if (token.type === "neg") {
        return activeShowcaseModel === "compact" ? "Trailing --no Flag" : "Excluded";
      }
      return "";
    }

    function buildSceneRawPrompt() {
      const scene = getScene();
      const tokenById = {};
      for (let i = 0; i < scene.tokens.length; i++) {
        tokenById[scene.tokens[i].id] = scene.tokens[i];
      }
      let out = "";
      for (let i = 0; i < scene.segments.length; i++) {
        const seg = scene.segments[i];
        if (seg.tokenId && tokenById[seg.tokenId]) {
          out += formatTokenSyntax(tokenById[seg.tokenId]);
        } else if (seg.text) {
          out += seg.text;
        }
      }
      return out;
    }

    function updateBridgeBadge(token, shouldTick) {
      if (!bridgeBadgeEl || !bridgeValueEl || !token) {
        return;
      }
      const w = getTokenWeight(token);
      const kind = weightToVisualKind(w, token.type);
      bridgeValueEl.textContent = formatBridgeLabel(token, w);
      bridgeBadgeEl.setAttribute("data-kind", kind);

      if (shouldTick && !prefersReducedMotion) {
        bridgeBadgeEl.classList.remove("is-ticking");
        void bridgeBadgeEl.offsetWidth;
        bridgeBadgeEl.classList.add("is-ticking");
      }
    }

    function updateInspectorMeter(weight, kind) {
      if (!inspectorMeterEl || !inspectorMeterFill) {
        return;
      }
      const clamped = clampWeight(weight);
      const ratio = Math.max(0.04, Math.min(1, clamped / MAX_WEIGHT));
      inspectorMeterEl.setAttribute("data-kind", kind);
      inspectorMeterEl.setAttribute("aria-valuenow", clamped.toFixed(2));
      inspectorMeterFill.style.transform = "scaleX(" + ratio.toFixed(4) + ")";
    }

    function updateSlidingNumber(weight, kind) {
      if (!slidingNumberEl) {
        return;
      }
      const clamped = clampWeight(weight);
      const formatted = clamped.toFixed(2);
      const ones = formatted.charCodeAt(0) - 48;
      const tenths = formatted.charCodeAt(2) - 48;
      const hundredths = formatted.charCodeAt(3) - 48;

      const onesTrack = slidingNumberEl.querySelector('[data-place="ones"]');
      const tenthsTrack = slidingNumberEl.querySelector('[data-place="tenths"]');
      const hundredthsTrack = slidingNumberEl.querySelector('[data-place="hundredths"]');

      if (onesTrack) {
        onesTrack.style.setProperty("--digit", String(ones));
      }
      if (tenthsTrack) {
        tenthsTrack.style.setProperty("--digit", String(tenths));
      }
      if (hundredthsTrack) {
        hundredthsTrack.style.setProperty("--digit", String(hundredths));
      }
      slidingNumberEl.setAttribute("data-kind", kind);
      slidingNumberEl.setAttribute("aria-label", "Weight " + formatted + "x");
    }

    function syncDialStops(weight) {
      let closestBtn = null;
      let bestDiff = 999;
      for (let i = 0; i < dialStops.length; i++) {
        const stopVal = Number(dialStops[i].getAttribute("data-weight"));
        const diff = Math.abs(stopVal - weight);
        if (diff < bestDiff) {
          bestDiff = diff;
          closestBtn = dialStops[i];
        }
      }
      const exactMatch = bestDiff <= 0.06;
      for (let i = 0; i < dialStops.length; i++) {
        const isCurrent = exactMatch && dialStops[i] === closestBtn;
        dialStops[i].classList.toggle("is-active", isCurrent);
        dialStops[i].setAttribute("aria-checked", isCurrent ? "true" : "false");
      }
    }

    function positionTrueFocusFrame() {
      if (!syntaxCanvas || !trueFocusFrame) {
        return;
      }
      const activeBtn = syntaxTokensEl.querySelector(".syn-token.is-focused");
      if (!activeBtn) {
        trueFocusFrame.classList.remove("is-visible");
        return;
      }
      const canvasRect = syntaxCanvas.getBoundingClientRect();
      const btnRect = activeBtn.getBoundingClientRect();
      if (btnRect.width <= 0 || btnRect.height <= 0) {
        return;
      }
      const x = btnRect.left - canvasRect.left;
      const y = btnRect.top - canvasRect.top;
      trueFocusFrame.style.transform =
        "translate3d(" + x.toFixed(1) + "px, " + y.toFixed(1) + "px, 0)";
      trueFocusFrame.style.width = btnRect.width.toFixed(1) + "px";
      trueFocusFrame.style.height = btnRect.height.toFixed(1) + "px";
      trueFocusFrame.setAttribute("data-kind", activeBtn.getAttribute("data-kind") || "neutral");
      trueFocusFrame.classList.add("is-visible");
    }

    function renderStepDots(count) {
      if (!stepDotsEl) {
        return;
      }
      clearNode(stepDotsEl);
      for (let i = 0; i < count; i++) {
        const dot = createEl("span", "step-dot" + (i === activeTokenIndex ? " is-active" : ""));
        stepDotsEl.appendChild(dot);
      }
    }

    function updateStepDots() {
      if (!stepDotsEl) {
        return;
      }
      const dots = stepDotsEl.querySelectorAll(".step-dot");
      for (let i = 0; i < dots.length; i++) {
        const isCurrent = i === activeTokenIndex;
        dots[i].classList.remove("is-active");
        if (isCurrent) {
          void dots[i].offsetWidth;
          dots[i].classList.add("is-active");
        }
      }
    }

    function syncAutoplayPausedVisual() {
      if (!btnAutoplay) {
        return;
      }
      btnAutoplay.classList.toggle("is-paused", userPausedAuto || hoverPausedAuto);
    }

    function triggerLabelShimmer() {
      if (!compiledLabelEl) {
        return;
      }
      const modelLabel = MODEL_DISPLAY[activeShowcaseModel] || "General";
      compiledLabelEl.textContent = modelLabel;
      if (prefersReducedMotion) {
        return;
      }
      compiledLabelEl.classList.remove("is-shimmering");
      void compiledLabelEl.offsetWidth;
      compiledLabelEl.classList.add("is-shimmering");
    }

    function fillPhraseWords(phraseSpan, phraseText, startWordIdx, animateWords) {
      clearNode(phraseSpan);
      const words = phraseText.split(" ");
      let wordIdx = startWordIdx;
      for (let w = 0; w < words.length; w++) {
        const wordSpan = createEl(
          "span",
          "reveal-word",
          w < words.length - 1 ? words[w] + " " : words[w]
        );
        if (animateWords && !prefersReducedMotion) {
          wordSpan.style.setProperty("--i", String(wordIdx));
        }
        phraseSpan.appendChild(wordSpan);
        wordIdx++;
      }
      return wordIdx;
    }

    function renderCompiledProse(animateWords) {
      if (!compiledProseEl) {
        return;
      }
      const scene = getScene();
      const tokenById = {};
      for (let i = 0; i < scene.tokens.length; i++) {
        tokenById[scene.tokens[i].id] = scene.tokens[i];
      }
      const activeToken = scene.tokens[activeTokenIndex] || scene.tokens[0];
      const seps =
        activeShowcaseModel === "compact" && scene.separators.compact
          ? scene.separators.compact
          : scene.separators.default;

      clearNode(compiledProseEl);
      compiledProseEl.classList.toggle("is-instant", !animateWords || prefersReducedMotion);

      let wordIndex = 0;
      const frag = document.createDocumentFragment();

      for (let i = 0; i < scene.outputOrder.length; i++) {
        const tid = scene.outputOrder[i];
        const token = tokenById[tid];
        if (!token) {
          continue;
        }
        if (i > 0) {
          const sepText = seps[i] !== undefined ? seps[i] : ", ";
          const joinedSep =
            sepText.charCodeAt(0) === 44 ? "\u2060" + sepText : sepText;
          const sepSpan = createEl("span", "compiled-sep reveal-word", joinedSep);
          if (animateWords && !prefersReducedMotion) {
            sepSpan.style.setProperty("--i", String(Math.max(0, wordIndex - 1)));
          }
          frag.appendChild(sepSpan);
        }

        const w = getTokenWeight(token);
        const kind = weightToVisualKind(w, token.type);
        const tier = getPhraseTier(token, w);
        const phraseSpan = createEl("span", "compiled-phrase");
        phraseSpan.setAttribute("data-token-id", token.id);
        phraseSpan.setAttribute("data-kind", kind);
        phraseSpan.setAttribute("data-tier", tier);
        if (token.type === "neg" && activeShowcaseModel === "compact") {
          phraseSpan.classList.add("is-compact-flag");
        }
        if (activeToken && activeToken.id === token.id) {
          phraseSpan.classList.add("is-active");
        }

        const phraseText = getTokenPhrase(token, activeShowcaseModel);
        wordIndex = fillPhraseWords(phraseSpan, phraseText, wordIndex, animateWords);

        (function (tokenIdx) {
          phraseSpan.addEventListener("pointerenter", function () {
            hoverPausedAuto = true;
            syncAutoplayPausedVisual();
            setActiveTokenIndex(tokenIdx, false);
          });
          phraseSpan.addEventListener("click", function () {
            pauseAutoByUser();
            setActiveTokenIndex(tokenIdx, false);
          });
        })(scene.tokens.indexOf(token));

        frag.appendChild(phraseSpan);
      }

      compiledProseEl.appendChild(frag);
    }

    function morphCompiledPhrase(token) {
      if (!compiledProseEl || !token) {
        return;
      }
      const phraseSpan = compiledProseEl.querySelector(
        '.compiled-phrase[data-token-id="' + token.id + '"]'
      );
      if (!phraseSpan) {
        renderCompiledProse(false);
        return;
      }
      const w = getTokenWeight(token);
      const kind = weightToVisualKind(w, token.type);
      const tier = getPhraseTier(token, w);

      compiledProseEl.classList.add("is-instant");
      phraseSpan.setAttribute("data-kind", kind);
      phraseSpan.setAttribute("data-tier", tier);
      fillPhraseWords(phraseSpan, getTokenPhrase(token, activeShowcaseModel), 0, false);

      if (!prefersReducedMotion) {
        phraseSpan.classList.remove("is-morphed");
        void phraseSpan.offsetWidth;
        phraseSpan.classList.add("is-morphed");
      }
    }

    function renderSyntaxTokens() {
      if (!syntaxTokensEl) {
        return;
      }
      const scene = getScene();
      const tokenIndexById = {};
      for (let i = 0; i < scene.tokens.length; i++) {
        tokenIndexById[scene.tokens[i].id] = i;
      }

      clearNode(syntaxTokensEl);
      const frag = document.createDocumentFragment();

      for (let i = 0; i < scene.segments.length; i++) {
        const seg = scene.segments[i];
        if (seg.text) {
          const startsWithComma = seg.text.charCodeAt(0) === 44;
          const displayText = startsWithComma ? "\u2060" + seg.text : seg.text;
          frag.appendChild(
            createEl("span", startsWithComma ? "syn-plain syn-comma" : "syn-plain", displayText)
          );
          continue;
        }
        const tIdx = tokenIndexById[seg.tokenId];
        if (tIdx === undefined) {
          continue;
        }
        const token = scene.tokens[tIdx];
        const kind = weightToVisualKind(getTokenWeight(token), token.type);
        const btn = createEl("button", "syn-token", formatTokenSyntax(token));
        btn.type = "button";
        btn.setAttribute("data-token-id", token.id);
        btn.setAttribute("data-kind", kind);
        if (tIdx === activeTokenIndex) {
          btn.classList.add("is-focused");
        }

        (function (index) {
          btn.addEventListener("pointerenter", function () {
            hoverPausedAuto = true;
            syncAutoplayPausedVisual();
            setActiveTokenIndex(index, false);
          });
          btn.addEventListener("focus", function () {
            setActiveTokenIndex(index, false);
          });
          btn.addEventListener("click", function () {
            pauseAutoByUser();
            setActiveTokenIndex(index, false);
          });
        })(tIdx);

        frag.appendChild(btn);
      }

      syntaxTokensEl.appendChild(frag);
      syntaxCanvas.classList.add("has-focus");
    }

    function updateTokenInspectorBar() {
      const scene = getScene();
      const token = scene.tokens[activeTokenIndex] || scene.tokens[0];
      if (!token) {
        return;
      }
      const w = getTokenWeight(token);
      const kind = weightToVisualKind(w, token.type);

      if (tokenKindDot) {
        tokenKindDot.setAttribute("data-kind", kind);
      }
      if (tokenDescEl) {
        tokenDescEl.textContent = getTokenDescription(token, activeShowcaseModel);
        if (!prefersReducedMotion) {
          tokenDescEl.classList.remove("is-swapping");
          void tokenDescEl.offsetWidth;
          tokenDescEl.classList.add("is-swapping");
        }
      }

      if (weightDialWrap) {
        if (token.dialable) {
          weightDialWrap.hidden = false;
          if (tokenFixedBadge) {
            tokenFixedBadge.hidden = true;
          }
          for (let i = 0; i < dialStops.length; i++) {
            dialStops[i].disabled = false;
            dialStops[i].tabIndex = 0;
          }
          updateInspectorMeter(w, kind);
          updateSlidingNumber(w, kind);
          syncDialStops(w);
        } else {
          weightDialWrap.hidden = true;
          if (tokenFixedBadge) {
            tokenFixedBadge.textContent = formatFixedBadge(token);
            tokenFixedBadge.setAttribute("data-kind", kind);
            tokenFixedBadge.hidden = false;
          }
          for (let i = 0; i < dialStops.length; i++) {
            dialStops[i].disabled = true;
            dialStops[i].tabIndex = -1;
          }
        }
      }
    }

    function setActiveTokenIndex(nextIdx, animateDescription) {
      const scene = getScene();
      if (!scene.tokens.length) {
        return;
      }
      const clamped = ((nextIdx % scene.tokens.length) + scene.tokens.length) % scene.tokens.length;
      const changed = clamped !== activeTokenIndex;
      activeTokenIndex = clamped;
      const activeToken = scene.tokens[activeTokenIndex];

      const synButtons = syntaxTokensEl.querySelectorAll(".syn-token");
      for (let i = 0; i < synButtons.length; i++) {
        synButtons[i].classList.toggle(
          "is-focused",
          synButtons[i].getAttribute("data-token-id") === activeToken.id
        );
      }

      const phraseSpans = compiledProseEl.querySelectorAll(".compiled-phrase");
      for (let i = 0; i < phraseSpans.length; i++) {
        phraseSpans[i].classList.toggle(
          "is-active",
          phraseSpans[i].getAttribute("data-token-id") === activeToken.id
        );
      }

      updateBridgeBadge(activeToken, changed);
      updateStepDots();
      if (changed || animateDescription) {
        updateTokenInspectorBar();
      }
      requestAnimationFrame(positionTrueFocusFrame);
    }

    function selectShowcaseModel(model, shouldAnimate) {
      activeShowcaseModel = TARGET_MODELS.indexOf(model) !== -1 ? model : DEFAULT_MODEL;
      let activeBtn = null;
      for (let i = 0; i < modelOptions.length; i++) {
        const isCurrent = modelOptions[i].getAttribute("data-model") === activeShowcaseModel;
        modelOptions[i].classList.toggle("is-active", isCurrent);
        modelOptions[i].setAttribute("aria-checked", isCurrent ? "true" : "false");
        if (isCurrent) {
          activeBtn = modelOptions[i];
        }
      }
      positionGlidingPill(modelPickerEl, activeBtn);
      triggerLabelShimmer();
      renderCompiledProse(shouldAnimate);
      const scene = getScene();
      const activeToken = scene.tokens[activeTokenIndex] || scene.tokens[0];
      updateBridgeBadge(activeToken, shouldAnimate);
      updateTokenInspectorBar();
    }

    function renderScenario(key, shouldAnimate) {
      activeSceneKey = SCENARIOS[key] ? key : "portrait";
      const scene = getScene();
      activeTokenIndex = 0;

      let activeTab = null;
      for (let i = 0; i < sceneTabs.length; i++) {
        const isCurrent = sceneTabs[i].getAttribute("data-scene") === activeSceneKey;
        sceneTabs[i].classList.toggle("is-active", isCurrent);
        sceneTabs[i].setAttribute("aria-selected", isCurrent ? "true" : "false");
        if (isCurrent) {
          activeTab = sceneTabs[i];
          if (showcaseStage) {
            showcaseStage.setAttribute("aria-labelledby", sceneTabs[i].id);
          }
        }
      }
      positionGlidingPill(sceneSwitcherEl, activeTab);

      renderStepDots(scene.tokens.length);
      renderSyntaxTokens();
      selectShowcaseModel(scene.defaultModel, shouldAnimate);
      requestAnimationFrame(positionTrueFocusFrame);
    }

    function syncAutoplayButton() {
      if (!btnAutoplay) {
        return;
      }
      btnAutoplay.setAttribute("aria-pressed", userPausedAuto ? "true" : "false");
      btnAutoplay.setAttribute(
        "aria-label",
        userPausedAuto ? "Resume auto-focus tour" : "Pause auto-focus tour"
      );
      syncAutoplayPausedVisual();
    }

    function pauseAutoByUser() {
      userPausedAuto = true;
      syncAutoplayButton();
    }

    function startAutoStep() {
      if (autoTimer) {
        clearInterval(autoTimer);
      }
      if (prefersReducedMotion) {
        return;
      }
      autoTimer = setInterval(function () {
        if (userPausedAuto || hoverPausedAuto || document.hidden) {
          return;
        }
        const scene = getScene();
        setActiveTokenIndex((activeTokenIndex + 1) % scene.tokens.length, true);
      }, 3400);
    }

    if (showcaseCard) {
      showcaseCard.addEventListener("pointerenter", function () {
        hoverPausedAuto = true;
        syncAutoplayPausedVisual();
      });
      showcaseCard.addEventListener("pointerleave", function () {
        hoverPausedAuto = false;
        syncAutoplayPausedVisual();
      });
    }

    if (btnAutoplay) {
      btnAutoplay.addEventListener("click", function () {
        userPausedAuto = !userPausedAuto;
        syncAutoplayButton();
        if (!userPausedAuto) {
          hoverPausedAuto = false;
          syncAutoplayPausedVisual();
          const scene = getScene();
          setActiveTokenIndex((activeTokenIndex + 1) % scene.tokens.length, true);
        }
      });
    }

    // Scene switcher events
    for (let i = 0; i < sceneTabs.length; i++) {
      sceneTabs[i].addEventListener("click", function () {
        renderScenario(this.getAttribute("data-scene"), true);
      });
    }
    wireTablistKeyboard(sceneTabs, function (tab) {
      renderScenario(tab.getAttribute("data-scene"), true);
    });

    // Generic mode picker events
    for (let i = 0; i < modelOptions.length; i++) {
      modelOptions[i].addEventListener("click", function () {
        pauseAutoByUser();
        selectShowcaseModel(this.getAttribute("data-model"), true);
      });
    }
    wireTablistKeyboard(modelOptions, function (btn) {
      pauseAutoByUser();
      selectShowcaseModel(btn.getAttribute("data-model"), true);
    });

    // Tactile 4-stop Weight Dial events (live bracket wrap/unwrap + phrase morph)
    for (let i = 0; i < dialStops.length; i++) {
      dialStops[i].addEventListener("click", function () {
        const scene = getScene();
        const token = scene.tokens[activeTokenIndex];
        if (!token || !token.dialable) {
          return;
        }
        pauseAutoByUser();
        const nextWeight = Number(this.getAttribute("data-weight"));
        tokenWeights[token.id] = nextWeight;

        const kind = weightToVisualKind(nextWeight, token.type);
        const synBtn = syntaxTokensEl.querySelector('[data-token-id="' + token.id + '"]');
        if (synBtn) {
          synBtn.textContent = formatTokenSyntax(token);
          synBtn.setAttribute("data-kind", kind);
        }

        updateBridgeBadge(token, true);
        morphCompiledPhrase(token);
        updateTokenInspectorBar();
        requestAnimationFrame(positionTrueFocusFrame);
      });
    }
    wireTablistKeyboard(dialStops, function (stopBtn) {
      stopBtn.click();
    });

    if (btnHeroCopy) {
      btnHeroCopy.addEventListener("click", function () {
        const raw = buildSceneRawPrompt();
        const compiled = compileWeightedPrompt(raw, activeShowcaseModel);
        const bundle = buildPromptBundle(raw, compiled.blueprint);
        copyTextToClipboard(bundle).then(function () {
          flashCopied(btnHeroCopy, "Copied");
        });
      });
    }

    // -------------------------------------------------------------------------
    // 3. Minimal Live Playground (Zero-Flash Snapshot-Diffed Reconciliation)
    // -------------------------------------------------------------------------
    const promptInput = document.getElementById("prompt-input");
    const modelSelect = document.getElementById("target-model");
    const charCountEl = document.getElementById("char-count");
    const limitWarningEl = document.getElementById("limit-warning");
    const weightBarsSection = document.getElementById("weight-bars-section");
    const weightBarsList = document.getElementById("weight-bars-list");
    const parsedChips = document.getElementById("parsed-chips");
    const blueprintJsonEl = document.getElementById("blueprint-json");
    const blueprintModelLabel = document.getElementById("blueprint-model-label");

    const blueprintDisclosure = document.getElementById("blueprint-disclosure");
    const btnToggleBlueprint = document.getElementById("btn-toggle-blueprint");
    const blueprintDrawer = document.getElementById("blueprint-drawer");

    const btnReset = document.getElementById("btn-reset");
    const btnClear = document.getElementById("btn-clear");
    const btnCopyJson = document.getElementById("btn-copy-json");
    const btnCopyBundle = document.getElementById("btn-copy-bundle");

    let latestBlueprint = null;

    // Serialized snapshots so unchanged sections perform zero DOM mutations
    const prevSnapshots = {
      weights: null,
      locked: null,
      blends: null,
      refs: null,
      negatives: null,
      json: null,
    };

    // Persistent empty-state node and reusable row pool for Weights
    const weightEmptyEl = createEl(
      "p",
      "empty-state",
      "Wrap words in ((phrase)), (phrase:1.4), or [phrase] to see weights."
    );
    weightEmptyEl.hidden = true;
    weightBarsList.appendChild(weightEmptyEl);
    const weightRowPool = [];

    function createWeightRowRecord() {
      const row = createEl("div", "weight-row");
      const topRow = createEl("div", "weight-row-top");
      const phraseEl = createEl("span", "weight-phrase");
      const metaEl = createEl("span", "weight-meta");
      const valueEl = createEl("span", "weight-value");
      const tierEl = createEl("span", "weight-tier-text");
      metaEl.appendChild(valueEl);
      metaEl.appendChild(tierEl);
      topRow.appendChild(phraseEl);
      topRow.appendChild(metaEl);

      const trackEl = createEl("div", "weight-bar-track");
      trackEl.setAttribute("role", "meter");
      trackEl.setAttribute("aria-valuemin", String(MIN_WEIGHT));
      trackEl.setAttribute("aria-valuemax", String(MAX_WEIGHT));
      const fillEl = createEl("div", "weight-bar-fill");
      trackEl.appendChild(fillEl);

      row.appendChild(topRow);
      row.appendChild(trackEl);

      return {
        el: row,
        phraseEl: phraseEl,
        valueEl: valueEl,
        tierEl: tierEl,
        trackEl: trackEl,
        fillEl: fillEl,
        phrase: "",
        valueText: "",
        valueClass: "weight-value",
        tierText: "",
        tierSlug: "",
        scaleStr: "",
        ariaLabel: "",
      };
    }

    function reconcileWeightBars(weightMap, hasSpecialTokens) {
      const snap = (hasSpecialTokens ? "1" : "0") + "|" + JSON.stringify(weightMap);
      if (snap === prevSnapshots.weights) {
        return;
      }
      prevSnapshots.weights = snap;

      const count = weightMap.length;
      if (count === 0) {
        while (weightRowPool.length > 0) {
          const removed = weightRowPool.pop();
          if (removed && removed.el.parentNode === weightBarsList) {
            weightBarsList.removeChild(removed.el);
          }
        }
        if (hasSpecialTokens) {
          weightBarsSection.hidden = true;
          weightEmptyEl.hidden = true;
        } else {
          weightBarsSection.hidden = false;
          weightEmptyEl.hidden = false;
        }
        return;
      }

      weightBarsSection.hidden = false;
      weightEmptyEl.hidden = true;

      for (let i = 0; i < count; i++) {
        const item = weightMap[i];
        let rec = weightRowPool[i];
        if (!rec) {
          rec = createWeightRowRecord();
          weightRowPool.push(rec);
          weightBarsList.appendChild(rec.el);
        }

        const tierSlug = tierToSlug(item.tier);
        const valueText = item.weight.toFixed(2) + "\u00d7";
        const valueClass =
          item.weight > 1.05
            ? "weight-value is-boost"
            : item.weight < 0.95
              ? "weight-value is-lower"
              : "weight-value";
        const ratio = Math.max(0.02, Math.min(1, item.weight / MAX_WEIGHT));
        const scaleStr = "scaleX(" + ratio.toFixed(4) + ")";

        if (rec.phrase !== item.phrase) {
          rec.phraseEl.textContent = item.phrase;
          rec.phrase = item.phrase;
        }
        if (rec.valueText !== valueText) {
          rec.valueEl.textContent = valueText;
          rec.valueText = valueText;
        }
        if (rec.valueClass !== valueClass) {
          rec.valueEl.className = valueClass;
          rec.valueClass = valueClass;
        }
        if (rec.tierText !== item.tier) {
          rec.tierEl.textContent = item.tier;
          rec.tierText = item.tier;
        }
        if (rec.tierSlug !== tierSlug) {
          rec.el.setAttribute("data-tier", tierSlug);
          rec.tierSlug = tierSlug;
        }
        if (rec.scaleStr !== scaleStr) {
          rec.fillEl.style.transform = scaleStr;
          rec.scaleStr = scaleStr;
          rec.trackEl.setAttribute("aria-valuenow", item.weight.toFixed(2));
        }
        const nextAria =
          item.phrase + " weight " + item.weight.toFixed(2) + "x (" + item.tier + ")";
        if (rec.ariaLabel !== nextAria) {
          rec.trackEl.setAttribute("aria-label", nextAria);
          rec.ariaLabel = nextAria;
        }
      }

      while (weightRowPool.length > count) {
        const extra = weightRowPool.pop();
        if (extra && extra.el.parentNode === weightBarsList) {
          weightBarsList.removeChild(extra.el);
        }
      }
    }

    // Persistent chip group controllers for Locked, Blends, References, Excluded
    function createChipGroupController(label, chipVariantClass) {
      const groupEl = createEl("div", "chip-group");
      groupEl.hidden = true;
      groupEl.appendChild(createEl("span", "output-label", label));
      const listEl = createEl("div", "chip-list");
      groupEl.appendChild(listEl);
      parsedChips.appendChild(groupEl);
      return {
        el: groupEl,
        listEl: listEl,
        chipClass: "token-chip " + chipVariantClass,
        pool: [],
      };
    }

    const chipGroups = {
      locked: createChipGroupController("Locked", "token-chip-lock"),
      blends: createChipGroupController("Blends", "token-chip-blend"),
      refs: createChipGroupController("References", "token-chip-ref"),
      negatives: createChipGroupController("Excluded", "token-chip-neg"),
    };

    function reconcileChipGroup(ctrl, snapKey, items, formatFn) {
      const snap = JSON.stringify(items);
      if (snap === prevSnapshots[snapKey]) {
        return;
      }
      prevSnapshots[snapKey] = snap;

      const count = items.length;
      if (count === 0) {
        ctrl.el.hidden = true;
        while (ctrl.pool.length > 0) {
          const removed = ctrl.pool.pop();
          if (removed && removed.el.parentNode === ctrl.listEl) {
            ctrl.listEl.removeChild(removed.el);
          }
        }
        return;
      }

      ctrl.el.hidden = false;

      for (let i = 0; i < count; i++) {
        const mapped = formatFn(items[i]);
        let chipRec = ctrl.pool[i];
        if (!chipRec) {
          const el = createEl("span", ctrl.chipClass);
          const mainEl = createEl("span", "chip-main");
          const subEl = createEl("span", "chip-sub");
          subEl.hidden = true;
          el.appendChild(mainEl);
          el.appendChild(subEl);
          ctrl.listEl.appendChild(el);
          chipRec = {
            el: el,
            mainEl: mainEl,
            subEl: subEl,
            main: "",
            sub: "",
          };
          ctrl.pool.push(chipRec);
        }

        if (chipRec.main !== mapped.main) {
          chipRec.mainEl.textContent = mapped.main;
          chipRec.main = mapped.main;
        }
        const nextSub = mapped.sub || "";
        if (chipRec.sub !== nextSub) {
          chipRec.subEl.textContent = nextSub;
          chipRec.subEl.hidden = nextSub.length === 0;
          chipRec.sub = nextSub;
        }
      }

      while (ctrl.pool.length > count) {
        const extra = ctrl.pool.pop();
        if (extra && extra.el.parentNode === ctrl.listEl) {
          ctrl.listEl.removeChild(extra.el);
        }
      }
    }

    function reconcileParsedChips(blueprint, hasSpecialTokens) {
      reconcileChipGroup(chipGroups.locked, "locked", blueprint.locked_phrases, function (phrase) {
        return { main: '"' + phrase + '"', sub: "" };
      });
      reconcileChipGroup(chipGroups.blends, "blends", blueprint.blends, function (b) {
        return { main: b.from + " \u2194 " + b.to, sub: Math.round(b.ratio * 100) + "%" };
      });
      reconcileChipGroup(chipGroups.refs, "refs", blueprint.image_references, function (ref) {
        return { main: ref.ref + ":" + ref.attribute, sub: ref.weight.toFixed(2) + "\u00d7" };
      });
      reconcileChipGroup(chipGroups.negatives, "negatives", blueprint.negatives, function (term) {
        return { main: term, sub: "" };
      });

      const shouldHide = !hasSpecialTokens;
      if (parsedChips.hidden !== shouldHide) {
        parsedChips.hidden = shouldHide;
      }
    }

    function updatePlayground() {
      const raw = promptInput.value;
      const model = modelSelect.value || DEFAULT_MODEL;
      const compiled = compileWeightedPrompt(raw, model);
      latestBlueprint = compiled.blueprint;
      const meta = compiled.meta;

      const countStr = meta.input_length.toLocaleString("en-US");
      if (charCountEl.textContent !== countStr) {
        charCountEl.textContent = countStr;
      }

      const warnings = [];
      if (meta.depth_capped) {
        warnings.push("Depth capped at " + MAX_NESTING_DEPTH);
      }
      if (meta.tokens_truncated) {
        warnings.push("Tokens capped at " + MAX_PARSED_TOKENS);
      }
      if (warnings.length > 0) {
        const warnText = warnings.join(" \u00b7 ");
        if (limitWarningEl.textContent !== warnText) {
          limitWarningEl.textContent = warnText;
        }
        limitWarningEl.hidden = false;
      } else if (!limitWarningEl.hidden) {
        limitWarningEl.textContent = "";
        limitWarningEl.hidden = true;
      }

      if (blueprintModelLabel && blueprintModelLabel.textContent !== latestBlueprint.target_model) {
        blueprintModelLabel.textContent = latestBlueprint.target_model;
      }

      const hasSpecialTokens =
        latestBlueprint.locked_phrases.length +
          latestBlueprint.blends.length +
          latestBlueprint.image_references.length +
          latestBlueprint.negatives.length >
        0;

      reconcileWeightBars(latestBlueprint.weight_map, hasSpecialTokens);
      reconcileParsedChips(latestBlueprint, hasSpecialTokens);

      const jsonText = JSON.stringify(latestBlueprint, null, 2);
      if (jsonText !== prevSnapshots.json) {
        prevSnapshots.json = jsonText;
        blueprintJsonEl.textContent = jsonText;
      }
    }

    promptInput.addEventListener("input", updatePlayground);
    modelSelect.addEventListener("change", updatePlayground);

    // Quick syntax insert chips
    const insertButtons = document.querySelectorAll(".insert-chip[data-insert]");
    for (let i = 0; i < insertButtons.length; i++) {
      insertButtons[i].addEventListener("click", function () {
        const snippet = this.getAttribute("data-insert") || "";
        const start = promptInput.selectionStart || promptInput.value.length;
        const end = promptInput.selectionEnd || promptInput.value.length;
        const current = promptInput.value;
        const needsLeadingSpace =
          start > 0 && !isWhitespace(current[start - 1]) && snippet[0] !== " ";
        const insertion = (needsLeadingSpace ? " " : "") + snippet;
        const nextVal = (current.slice(0, start) + insertion + current.slice(end)).slice(
          0,
          MAX_PROMPT_LENGTH
        );
        promptInput.value = nextVal;
        const caret = Math.min(nextVal.length, start + insertion.length);
        promptInput.focus();
        promptInput.setSelectionRange(caret, caret);
        updatePlayground();
      });
    }

    btnReset.addEventListener("click", function () {
      promptInput.value = DEFAULT_PROMPT;
      modelSelect.value = DEFAULT_MODEL;
      updatePlayground();
      promptInput.focus();
    });

    btnClear.addEventListener("click", function () {
      promptInput.value = "";
      updatePlayground();
      promptInput.focus();
    });

    btnCopyJson.addEventListener("click", function () {
      if (!latestBlueprint) {
        return;
      }
      copyTextToClipboard(JSON.stringify(latestBlueprint, null, 2)).then(function () {
        flashCopied(btnCopyJson, "Copied");
      });
    });

    btnCopyBundle.addEventListener("click", function () {
      if (!latestBlueprint) {
        return;
      }
      const bundle = buildPromptBundle(promptInput.value, latestBlueprint);
      copyTextToClipboard(bundle).then(function () {
        flashCopied(btnCopyBundle, "Copied");
      });
    });

    if (btnToggleBlueprint && blueprintDisclosure && blueprintDrawer) {
      btnToggleBlueprint.addEventListener("click", function () {
        const willOpen = !blueprintDisclosure.classList.contains("is-open");
        blueprintDisclosure.classList.toggle("is-open", willOpen);
        btnToggleBlueprint.setAttribute("aria-expanded", willOpen ? "true" : "false");
        blueprintDrawer.setAttribute("aria-hidden", willOpen ? "false" : "true");
      });
    }

    if (btnEditPlayground) {
      btnEditPlayground.addEventListener("click", function () {
        promptInput.value = buildSceneRawPrompt();
        modelSelect.value = activeShowcaseModel;
        updatePlayground();
        const playgroundSection = document.getElementById("playground");
        if (playgroundSection) {
          playgroundSection.classList.add("is-visible");
          if (playgroundSection.scrollIntoView) {
            playgroundSection.scrollIntoView({
              behavior: prefersReducedMotion ? "auto" : "smooth",
              block: "start",
            });
          }
        }
        promptInput.focus();
      });
    }

    // -------------------------------------------------------------------------
    // 4. One-Click Connect Tabs (Gliding Pill + Direction-Aware Reveal)
    // -------------------------------------------------------------------------
    const connectTabsEl = document.querySelector(".connect-tabs");
    const setupTabs = document.querySelectorAll(".setup-tab[data-setup]");
    const setupPanels = document.querySelectorAll(".setup-panel[role='tabpanel']");
    let activeSetupIndex = 0;

    function activateSetupTab(tab, animateDirection) {
      const targetId = tab.getAttribute("aria-controls");
      const nextIndex = Number(tab.getAttribute("data-tab-index") || "0");
      const directionClass =
        nextIndex >= activeSetupIndex ? "slide-from-right" : "slide-from-left";
      activeSetupIndex = nextIndex;

      for (let i = 0; i < setupTabs.length; i++) {
        const isCurrent = setupTabs[i] === tab;
        setupTabs[i].classList.toggle("is-active", isCurrent);
        setupTabs[i].setAttribute("aria-selected", isCurrent ? "true" : "false");
      }
      positionGlidingPill(connectTabsEl, tab);

      for (let i = 0; i < setupPanels.length; i++) {
        const panel = setupPanels[i];
        const isTarget = panel.id === targetId;
        panel.hidden = !isTarget;
        panel.classList.remove("slide-from-right", "slide-from-left");
        if (isTarget && animateDirection && !prefersReducedMotion) {
          void panel.offsetWidth;
          panel.classList.add(directionClass);
        }
      }
    }

    for (let i = 0; i < setupTabs.length; i++) {
      setupTabs[i].addEventListener("click", function () {
        activateSetupTab(this, true);
      });
    }
    wireTablistKeyboard(setupTabs, function (tab) {
      activateSetupTab(tab, true);
    });

    const setupCopyButtons = document.querySelectorAll(".btn-copy-setup[data-copy-target]");
    for (let i = 0; i < setupCopyButtons.length; i++) {
      setupCopyButtons[i].addEventListener("click", function () {
        const targetId = this.getAttribute("data-copy-target");
        const codeEl = targetId ? document.getElementById(targetId) : null;
        if (!codeEl) {
          return;
        }
        const button = this;
        copyTextToClipboard(codeEl.textContent || "").then(function () {
          flashCopied(button, "Copied");
        });
      });
    }

    // -------------------------------------------------------------------------
    // 5. Responsive Layout Recalculation (Gliding Pills + True Focus Frame)
    // -------------------------------------------------------------------------
    let resizeRaf = 0;
    function repositionAllIndicators() {
      const activeSceneBtn = sceneSwitcherEl
        ? sceneSwitcherEl.querySelector(".gliding-tab.is-active")
        : null;
      const activeModelBtn = modelPickerEl
        ? modelPickerEl.querySelector(".gliding-tab.is-active")
        : null;
      const activeConnectBtn = connectTabsEl
        ? connectTabsEl.querySelector(".setup-tab.is-active")
        : null;

      positionGlidingPill(sceneSwitcherEl, activeSceneBtn);
      positionGlidingPill(modelPickerEl, activeModelBtn);
      positionGlidingPill(connectTabsEl, activeConnectBtn);
      positionTrueFocusFrame();
    }

    window.addEventListener("resize", function () {
      if (resizeRaf) {
        return;
      }
      resizeRaf = requestAnimationFrame(function () {
        repositionAllIndicators();
        resizeRaf = 0;
      });
    });

    // -------------------------------------------------------------------------
    // Initial Render
    // -------------------------------------------------------------------------
    syncAutoplayButton();
    renderScenario("portrait", true);
    updatePlayground();
    if (setupTabs.length > 0) {
      activateSetupTab(setupTabs[0], false);
    }
    requestAnimationFrame(repositionAllIndicators);
    startAutoStep();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
