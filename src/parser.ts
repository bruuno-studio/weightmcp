/**
 * WeightMCP Single-Pass, Stack-Based, Guaranteed O(n) Prompt Parser.
 *
 * Strictly avoids backtracking or nested regular expressions and uses
 * zero recursion so adversarial inputs (e.g., 4,000 unclosed brackets)
 * execute in linear time with bounded O(1) active stack depth.
 */

export const MAX_PROMPT_LENGTH = 4000;
export const MAX_NESTING_DEPTH = 10;
export const MAX_PARSED_TOKENS = 100;
export const MIN_WEIGHT = 0.1;
export const MAX_WEIGHT = 2.5;
export const MIN_BLEND_RATIO = 0.05;
export const MAX_BLEND_RATIO = 0.95;

export const SUPPORTED_REF_ATTRIBUTES = [
  "style",
  "subject",
  "comp",
  "lighting",
  "palette",
  "texture",
  "pose",
] as const;

export type RefAttribute = "overall" | (typeof SUPPORTED_REF_ATTRIBUTES)[number];

export type WeightTier =
  | "Minimal"
  | "De-emphasized"
  | "Neutral"
  | "Emphasized"
  | "Dominant"
  | "Extreme";

export interface WeightedPhrase {
  phrase: string;
  weight: number;
  tier: WeightTier;
}

export interface BlendEntry {
  from: string;
  to: string;
  ratio: number;
}

export interface ImageReference {
  ref: string;
  attribute: RefAttribute;
  weight: number;
  tier: WeightTier;
}

export interface ParseResult {
  clean_base_prompt: string;
  weight_map: WeightedPhrase[];
  locked_phrases: string[];
  blends: BlendEntry[];
  image_references: ImageReference[];
  negatives: string[];
  meta: {
    input_length: number;
    max_depth_seen: number;
    depth_capped: boolean;
    token_count: number;
    tokens_truncated: boolean;
  };
}

const PAREN_MULTIPLIER = 1.1;
const BRACKET_MULTIPLIER = 0.9;

const REF_ATTRIBUTE_MAP: Readonly<Record<string, (typeof SUPPORTED_REF_ATTRIBUTES)[number]>> = {
  style: "style",
  subject: "subject",
  comp: "comp",
  lighting: "lighting",
  palette: "palette",
  texture: "texture",
  pose: "pose",
};

interface PendingWeight {
  phrase: string;
  weight: number;
  order: number;
}

interface PendingRef {
  ref: string;
  attribute: RefAttribute;
  weight: number;
  order: number;
}

interface Frame {
  kind: "root" | "(" | "[";
  startOrder: number;
  text: string;
  colonCount: number;
  colon1Offset: number;
  colon2Offset: number;
  lastColonOffset: number;
  hasDirectWordBeforeLastColon: boolean;
  hasDirectWordSinceLastColon: boolean;
  pendingWeights: PendingWeight[];
  pendingRefs: PendingRef[];
}

export function clampWeight(value: number): number {
  if (!Number.isFinite(value)) {
    return 1.0;
  }
  const clamped = Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, value));
  return Math.round(clamped * 100) / 100;
}

export function clampBlendRatio(value: number): number {
  if (!Number.isFinite(value)) {
    return 0.5;
  }
  const clamped = Math.min(MAX_BLEND_RATIO, Math.max(MIN_BLEND_RATIO, value));
  return Math.round(clamped * 100) / 100;
}

export function getWeightTier(weight: number): WeightTier {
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

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 || // space
    code === 9 || // \t
    code === 10 || // \n
    code === 13 || // \r
    code === 12 || // \f
    code === 11 || // \v
    code === 160 // NBSP
  );
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isIdentCode(code: number): boolean {
  return (
    isAsciiAlphaCode(code) ||
    isDigitCode(code) ||
    code === 95 || // _
    code === 45 // -
  );
}

function isEmailLeftCode(code: number): boolean {
  return (
    isAsciiAlphaCode(code) ||
    isDigitCode(code) ||
    code === 95 || // _
    code === 46 // .
  );
}

function isEscapableSyntaxCode(code: number): boolean {
  return (
    code === 40 || // (
    code === 41 || // )
    code === 91 || // [
    code === 93 || // ]
    code === 34 || // "
    code === 58 || // :
    code === 92 // \
  );
}

function isSpecialScanCode(code: number): boolean {
  return (
    code === 92 || // \
    code === 34 || // "
    code === 40 || // (
    code === 41 || // )
    code === 91 || // [
    code === 93 || // ]
    code === 58 || // :
    code === 45 || // -
    code === 64 // @
  );
}

/**
 * Strictly parses a numeric literal with optional leading '+'/'-',
 * digits, and optional single decimal point. No regex, O(k).
 */
function parseStrictNumber(raw: string): number | null {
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

/**
 * Linear-time whitespace normalization that collapses runs of whitespace,
 * trims ends, and cleans orphaned spacing before attaching punctuation.
 */
function normalizeText(raw: string): string {
  const len = raw.length;
  const parts: string[] = [];
  let hasOutput = false;
  let pendingSpace = false;
  let i = 0;

  while (i < len) {
    const code = raw.charCodeAt(i);
    if (isWhitespaceCode(code)) {
      if (hasOutput) {
        pendingSpace = true;
      }
      i++;
      continue;
    }

    const isAttachPunct =
      code === 44 || // ,
      code === 59 || // ;
      code === 33 || // !
      code === 63 || // ?
      (code === 46 && (i + 1 >= len || !isDigitCode(raw.charCodeAt(i + 1)))); // .

    if (pendingSpace) {
      if (!isAttachPunct) {
        parts.push(" ");
      }
      pendingSpace = false;
    }

    const start = i;
    i++;
    while (i < len && !isWhitespaceCode(raw.charCodeAt(i))) {
      i++;
    }
    parts.push(raw.slice(start, i));
    hasOutput = true;
  }

  return parts.length === 0 ? "" : parts.length === 1 ? parts[0]! : parts.join("");
}

function createFrame(kind: "root" | "(" | "[", startOrder: number): Frame {
  return {
    kind,
    startOrder,
    text: "",
    colonCount: 0,
    colon1Offset: -1,
    colon2Offset: -1,
    lastColonOffset: -1,
    hasDirectWordBeforeLastColon: false,
    hasDirectWordSinceLastColon: false,
    pendingWeights: [],
    pendingRefs: [],
  };
}

function appendToFrame(frame: Frame, text: string, marksDirectWord: boolean): void {
  frame.text += text;
  if (marksDirectWord) {
    frame.hasDirectWordSinceLastColon = true;
  }
}

function isNegativeFlagStart(input: string, index: number, len: number): boolean {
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
    afterCode !== 44 && // ,
    afterCode !== 45 && // -
    afterCode !== 41 && // )
    afterCode !== 93 // ]
  );
}

function unwindFrameIntoParent(frame: Frame, parent: Frame): void {
  if (frame.text.length > 0) {
    const hadDirectWord =
      frame.hasDirectWordBeforeLastColon || frame.hasDirectWordSinceLastColon;
    appendToFrame(parent, frame.text, hadDirectWord);
  }
  for (let i = 0; i < frame.pendingWeights.length; i++) {
    parent.pendingWeights.push(frame.pendingWeights[i]!);
  }
  for (let i = 0; i < frame.pendingRefs.length; i++) {
    parent.pendingRefs.push(frame.pendingRefs[i]!);
  }
}

export function parsePrompt(rawPrompt: string): ParseResult {
  const safeInput = typeof rawPrompt === "string" ? rawPrompt : "";
  const inputLength = safeInput.length;
  const input =
    inputLength > MAX_PROMPT_LENGTH
      ? safeInput.slice(0, MAX_PROMPT_LENGTH)
      : safeInput;
  const len = input.length;

  let nextOrder = 0;
  const stack: Frame[] = [createFrame("root", nextOrder++)];

  const lockedPhrases: string[] = [];
  const lockedSeen = new Set<string>();
  const blends: BlendEntry[] = [];
  const negatives: string[] = [];
  const negativeSeen = new Set<string>();

  let maxDepthSeen = 0;
  let excessDepth = 0;

  let inQuote = false;
  let quoteBuf = "";

  const addNegative = (rawTerm: string): void => {
    const term = normalizeText(rawTerm);
    if (term.length === 0) {
      return;
    }
    const key = term.toLowerCase();
    if (!negativeSeen.has(key)) {
      negativeSeen.add(key);
      negatives.push(term);
    }
  };

  const closeBalancedFrame = (frame: Frame, parent: Frame): void => {
    // 1. Check prompt blending inside `[A:B:ratio]`.
    if (frame.kind === "[" && frame.colonCount === 2) {
      const fromText = normalizeText(frame.text.slice(0, frame.colon1Offset));
      const toText = normalizeText(
        frame.text.slice(frame.colon1Offset + 1, frame.colon2Offset)
      );
      const ratioNum = parseStrictNumber(frame.text.slice(frame.colon2Offset + 1));
      if (fromText.length > 0 && toText.length > 0 && ratioNum !== null) {
        blends.push({
          from: fromText,
          to: toText,
          ratio: clampBlendRatio(ratioNum),
        });
        appendToFrame(parent, fromText + " / " + toText, false);
        for (let k = 0; k < frame.pendingWeights.length; k++) {
          parent.pendingWeights.push(frame.pendingWeights[k]!);
        }
        for (let k = 0; k < frame.pendingRefs.length; k++) {
          parent.pendingRefs.push(frame.pendingRefs[k]!);
        }
        return;
      }
    }

    // 2. Determine multiplier and phrase for `(...)` and `[...]`.
    let multiplier = frame.kind === "(" ? PAREN_MULTIPLIER : BRACKET_MULTIPLIER;
    let rawPhrase = frame.text;
    let phraseHasDirectWord =
      frame.hasDirectWordBeforeLastColon || frame.hasDirectWordSinceLastColon;
    let unconsumedColonInPhrase = frame.colonCount > 0;

    if (frame.kind === "(" && frame.lastColonOffset !== -1) {
      const trailingNum = parseStrictNumber(
        frame.text.slice(frame.lastColonOffset + 1)
      );
      if (trailingNum !== null) {
        // Clamp negative explicit numbers at 0 so nested products never flip sign.
        multiplier = Math.max(0, trailingNum);
        rawPhrase = frame.text.slice(0, frame.lastColonOffset);
        phraseHasDirectWord = frame.hasDirectWordBeforeLastColon;
        unconsumedColonInPhrase = frame.colonCount > 1;
      }
    }

    const normalizedPhrase = normalizeText(rawPhrase);
    if (unconsumedColonInPhrase && normalizedPhrase.length > 0) {
      phraseHasDirectWord = true;
    }

    // Propagate compounded weights to any child weights and child refs.
    for (let k = 0; k < frame.pendingWeights.length; k++) {
      const item = frame.pendingWeights[k]!;
      item.weight *= multiplier;
      parent.pendingWeights.push(item);
    }
    for (let k = 0; k < frame.pendingRefs.length; k++) {
      const refItem = frame.pendingRefs[k]!;
      refItem.weight *= multiplier;
      parent.pendingRefs.push(refItem);
    }

    // Emit this scope as a weighted phrase only if it owns non-ref/non-blend text.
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
  };

  for (let i = 0; i < len; i++) {
    const code = input.charCodeAt(i);
    const current = stack[stack.length - 1]!;

    // Inside double-quoted locked span.
    if (inQuote) {
      if (code === 92 && i + 1 < len) {
        const nextCode = input.charCodeAt(i + 1);
        if (isEscapableSyntaxCode(nextCode)) {
          quoteBuf += input[i + 1]!;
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
      const runStart = i;
      i++;
      while (i < len) {
        const c = input.charCodeAt(i);
        if (c === 34 || c === 92) {
          break;
        }
        i++;
      }
      quoteBuf += input.slice(runStart, i);
      i--;
      continue;
    }

    // Escaped syntax character outside quotes.
    if (code === 92 && i + 1 < len) {
      const nextCode = input.charCodeAt(i + 1);
      if (isEscapableSyntaxCode(nextCode)) {
        appendToFrame(
          current,
          input[i + 1]!,
          !isWhitespaceCode(nextCode) && nextCode !== 44
        );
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

    // Opening bracket `(` or `[`.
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

    // Closing bracket `)` or `]`.
    if (code === 41 || code === 93) {
      if (excessDepth > 0) {
        excessDepth--;
        continue;
      }
      if (stack.length <= 1) {
        // Stray closing bracket at root depth: ignore gracefully.
        continue;
      }
      const targetKind: "(" | "[" = code === 41 ? "(" : "[";
      let matchIdx = -1;
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]!.kind === targetKind) {
          matchIdx = s;
          break;
        }
      }
      if (matchIdx === -1) {
        // No matching opener on active stack: ignore gracefully.
        continue;
      }
      // Unwind any unclosed inner frames above the matching opener.
      while (stack.length - 1 > matchIdx) {
        const unclosed = stack.pop()!;
        const parent = stack[stack.length - 1]!;
        unwindFrameIntoParent(unclosed, parent);
      }
      const matched = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      closeBalancedFrame(matched, parent);
      continue;
    }

    // Unescaped `:` inside an active bracket frame records separator offsets.
    if (code === 58 && stack.length > 1) {
      current.colonCount++;
      if (current.colonCount === 1) {
        current.colon1Offset = current.text.length;
      } else if (current.colonCount === 2) {
        current.colon2Offset = current.text.length;
      }
      current.hasDirectWordBeforeLastColon =
        current.hasDirectWordBeforeLastColon || current.hasDirectWordSinceLastColon;
      current.hasDirectWordSinceLastColon = false;
      current.lastColonOffset = current.text.length;
      current.text += ":";
      continue;
    }

    // Negative flags: `--no <list>` or standalone `--<term>`.
    if (code === 45 && isNegativeFlagStart(input, i, len)) {
      const activeDepth = stack.length - 1;
      const c2 = input.charCodeAt(i + 2);
      const c3 = i + 3 < len ? input.charCodeAt(i + 3) : -1;
      const isNoKeyword =
        (c2 === 110 || c2 === 78) && // n / N
        (c3 === 111 || c3 === 79) && // o / O
        (i + 4 === len || isWhitespaceCode(input.charCodeAt(i + 4)));

      if (isNoKeyword) {
        let j = i + 4;
        while (j < len && isWhitespaceCode(input.charCodeAt(j))) {
          j++;
        }
        let termStart = j;
        while (j < len) {
          const chCode = input.charCodeAt(j);
          if (activeDepth > 0 && (chCode === 41 || chCode === 93)) {
            break;
          }
          if (chCode === 45 && isNegativeFlagStart(input, j, len)) {
            break;
          }
          if (chCode === 44) {
            addNegative(input.slice(termStart, j));
            j++;
            termStart = j;
            continue;
          }
          j++;
        }
        addNegative(input.slice(termStart, j));
        i = j - 1;
        continue;
      }

      // Standalone shorthand `--<term>`.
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

    // Attribute-based image reference: `@img1`, `@img1:style`, etc.
    if (
      code === 64 && // @
      i + 1 < len &&
      isAsciiAlphaCode(input.charCodeAt(i + 1)) &&
      (i === 0 || !isEmailLeftCode(input.charCodeAt(i - 1)))
    ) {
      let j = i + 2;
      while (j < len && isIdentCode(input.charCodeAt(j))) {
        j++;
      }
      const refName = input.slice(i, j);
      let attribute: RefAttribute = "overall";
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
        attribute,
        weight: 1.0,
        order: nextOrder++,
      });
      appendToFrame(current, refName, false);
      i = endIdx - 1;
      continue;
    }

    // Regular character or contiguous plain-text run.
    if (isSpecialScanCode(code)) {
      appendToFrame(current, input[i]!, !isWhitespaceCode(code) && code !== 44);
    } else {
      const runStart = i;
      let runHasDirectWord = !isWhitespaceCode(code) && code !== 44;
      i++;
      while (i < len) {
        const c = input.charCodeAt(i);
        if (isSpecialScanCode(c)) {
          break;
        }
        if (!runHasDirectWord && !isWhitespaceCode(c) && c !== 44) {
          runHasDirectWord = true;
        }
        i++;
      }
      appendToFrame(current, input.slice(runStart, i), runHasDirectWord);
      i--;
    }
  }

  // Handle unclosed quote gracefully at EOF as literal text.
  if (inQuote) {
    const current = stack[stack.length - 1]!;
    appendToFrame(current, '"' + quoteBuf, true);
  }

  // Unwind any unclosed bracket frames gracefully without dropping text.
  while (stack.length > 1) {
    const unclosed = stack.pop()!;
    const parent = stack[stack.length - 1]!;
    unwindFrameIntoParent(unclosed, parent);
  }

  const root = stack[0]!;
  const cleanBasePrompt = normalizeText(root.text);

  // Finalize weighted phrases: clamp, assign tiers, sort descending by weight (stable by order).
  const sortedPendingWeights = root.pendingWeights
    .map((entry) => {
      const clamped = clampWeight(entry.weight);
      return {
        phrase: entry.phrase,
        weight: clamped,
        tier: getWeightTier(clamped),
        order: entry.order,
      };
    })
    .sort((a, b) => b.weight - a.weight || a.order - b.order);

  let weightMap: WeightedPhrase[] = sortedPendingWeights.map(({ phrase, weight, tier }) => ({
    phrase,
    weight,
    tier,
  }));

  let imageReferences: ImageReference[] = root.pendingRefs.map((entry) => {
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
