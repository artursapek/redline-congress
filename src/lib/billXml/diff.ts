import type {
  BillBlock,
  BillChangeMark,
  BillChangeStats,
  BillParagraph,
  BillRun,
  BillSectionRef,
  ParsedBill,
} from "./types";

const MAX_DP_PAIRS = 4_000_000;
const MAX_WORD_DP_PAIRS = 500_000;

interface Token {
  raw: string;
  norm: string;
  isSpace: boolean;
  marks: Omit<BillRun, "text" | "change">;
}

// Per-block memo slots for the diff, stored under private symbols: much faster
// than WeakMap lookups in this hot path, and invisible to JSON.stringify (the
// compare result is cached as JSON) and to object spreads.
const PLAIN_TEXT = Symbol("plainText");
const NORMALIZED_KEY = Symbol("normalizedKey");
const RESEGMENT_KEY = Symbol("resegmentKey");
type Memo = { [PLAIN_TEXT]?: string; [NORMALIZED_KEY]?: string; [RESEGMENT_KEY]?: string };

/** Concatenated run text, memoized per paragraph object (asked for repeatedly by the diff). */
function paragraphPlainText(p: BillParagraph): string {
  const memo = p as BillParagraph & Memo;
  let text = memo[PLAIN_TEXT];
  if (text === undefined) {
    text = p.runs.length === 1 ? p.runs[0].text : p.runs.map((r) => r.text).join("");
    memo[PLAIN_TEXT] = text;
  }
  return text;
}

function blockPlainText(b: BillBlock): string {
  if (b.type === "paragraph") return paragraphPlainText(b);
  return b.rows
    .map((row) =>
      row.cells
        .map((cell) => cell.blocks.map(blockPlainText).join(" "))
        .join("\t"),
    )
    .join("\n");
}

function normalizeForMatch(text: string): string {
  // Most bill text already has single spaces: skip the regex when there's
  // nothing to collapse or trim.
  if (!/\s\s|[\t\n\r\f\v\u00a0\u2000-\u200a\u2028\u2029\u3000]|^\s|\s$/.test(text)) return text;
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A paragraph's vocabulary as sorted, unique word ids (words are interned to
 * integers once per diff). Similarity is then a two-pointer intersection over
 * typed arrays instead of hashing strings into Sets, the diff's former hot spot.
 */
type WordSet = Int32Array;

function makeWordSetter(): (text: string) => WordSet {
  let buf = new Int32Array(512);
  return (text) => {
    // One pass over char codes: each [A-Za-z0-9] run is hashed (FNV-1a over
    // lowercased codes) straight into an int, with no substrings or Map
    // lookups. Same tokens as /[a-z0-9]+/g on the lowercased text; a 32-bit
    // hash collision only nudges a similarity score.
    let count = 0;
    let h = 0;
    let inWord = false;
    const len = text.length;
    for (let k = 0; k <= len; k++) {
      let c = k < len ? text.charCodeAt(k) : 32;
      if (c >= 65 && c <= 90) c += 32;
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
        if (!inWord) {
          h = 0x811c9dc5;
          inWord = true;
        }
        h = Math.imul(h ^ c, 0x01000193);
      } else if (inWord) {
        if (count === buf.length) {
          const bigger = new Int32Array(buf.length * 2);
          bigger.set(buf);
          buf = bigger;
        }
        buf[count++] = h;
        inWord = false;
      }
    }
    if (count === 0) return new Int32Array(0);
    const ids = buf.slice(0, count);
    ids.sort();
    let n = 0;
    for (let k = 0; k < ids.length; k++) if (k === 0 || ids[k] !== ids[k - 1]) ids[n++] = ids[k];
    return ids.subarray(0, n);
  };
}

/**
 * Dice similarity if it reaches `threshold`, else -1. Same result as
 * wordSimilarity for pairs that qualify, but stops as soon as the shared
 * count can no longer reach the required overlap: most cells in the pairing
 * table are hopeless pairs, and this is the diff's hottest loop.
 */
function similarityAtLeast(a: WordSet, b: WordSet, threshold: number): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return la === lb ? 1 : -1;
  const need = (threshold * (la + lb)) / 2;
  if (Math.min(la, lb) < need) return -1;
  let i = 0;
  let j = 0;
  let inter = 0;
  while (i < la && j < lb) {
    if (inter + Math.min(la - i, lb - j) < need) return -1;
    const x = a[i];
    const y = b[j];
    if (x === y) {
      inter++;
      i++;
      j++;
    } else if (x < y) i++;
    else j++;
  }
  const sim = (2 * inter) / (la + lb);
  return sim >= threshold ? sim : -1;
}

/** Dice coefficient of two sorted unique id arrays. */
function wordSimilarity(a: WordSet, b: WordSet): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  let i = 0;
  let j = 0;
  let intersection = 0;
  while (i < a.length && j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x === y) {
      intersection++;
      i++;
      j++;
    } else if (x < y) i++;
    else j++;
  }
  return (2 * intersection) / (a.length + b.length);
}

function tokenizeRuns(runs: BillRun[]): Token[] {
  const tokens: Token[] = [];
  for (const run of runs) {
    const { text, change: _change, ...marks } = run;
    const parts = text.match(/\s+|[^\s\w]+|\w+/g);
    if (!parts) continue;
    for (const part of parts) {
      // The regex splits whitespace runs from everything else, so the first
      // character tells which kind of token this is.
      const isSpace = /\s/.test(part[0]);
      tokens.push({ raw: part, norm: isSpace ? " " : part, isSpace, marks });
    }
  }
  return tokens;
}

/**
 * Standard LCS index pairs on two string arrays with prefix/suffix trimming.
 * Falls back to hash-anchored greedy matching if arrays exceed `maxPairs`.
 */
/** Token or block-key sequence: strings, compared with === in the LCS. */
type Seq = readonly string[];

function alignSequences(a: Seq, b: Seq, maxPairs: number): Array<[number, number]> {
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const prefix: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) prefix.push([i, i]);

  const suffix: Array<[number, number]> = [];
  const suffixLen = a.length - 1 - endA;
  for (let i = 0; i < suffixLen; i++) {
    suffix.push([endA + 1 + i, endB + 1 + i]);
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  if (midA.length === 0 || midB.length === 0) {
    return [...prefix, ...suffix];
  }

  let middle: Array<[number, number]>;
  const cells = midA.length * midB.length;
  const myers = cells > 4096 && cells <= maxPairs ? myersLcs(midA, midB) : null;
  if (myers) {
    middle = myers.map(([i, j]) => [i + start, j + start]);
  } else if (cells <= maxPairs) {
    middle = lcsDp(midA, midB).map(([i, j]) => [i + start, j + start]);
  } else {
    // Unique-anchor patience-style fallback for huge sequences.
    middle = anchorAlign(midA, midB, maxPairs).map(([i, j]) => [
      i + start,
      j + start,
    ]);
  }

  return [...prefix, ...middle, ...suffix];
}

/**
 * Myers O((N+M)·D) diff, returning the matched index pairs of a longest common
 * subsequence. Paired paragraphs differ by a few edits, so D is small and this
 * explores a thin band instead of the full N×M table. Gives up (null) when the
 * inputs turn out too different, so the caller can fall back.
 */
function myersLcs(a: Seq, b: Seq): Array<[number, number]> | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  // Past this many edits the band is no longer thin; the DP is just as good.
  const maxD = Math.min(max, Math.max(64, Math.ceil(Math.sqrt(n * m))));
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= maxD && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;

  // Backtrack through the saved frontiers (trace[d] = state before step d).
  const pairs: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const frame = trace[d];
    const at = (k: number) => frame[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      pairs.push([x - 1, y - 1]);
      x--;
      y--;
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    pairs.push([x - 1, y - 1]);
    x--;
    y--;
  }
  pairs.reverse();
  return pairs;
}

function lcsDp(a: Seq, b: Seq): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const stride = m + 1;
  const dp = new Int32Array((n + 1) * stride);

  for (let i = n - 1; i >= 0; i--) {
    const ai = a[i];
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = m - 1; j >= 0; j--) {
      if (ai === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/**
 * Finds unique-item LIS anchors, then recursively refines gaps between anchors.
 * Lets us diff 3,000+ paragraph omnibus bills cleanly in <150ms.
 */
function anchorAlign(
  a: Seq,
  b: Seq,
  maxPairs: number,
  depth = 0,
): Array<[number, number]> {
  if (a.length === 0 || b.length === 0) return [];
  if (a.length * b.length <= maxPairs) return lcsDp(a, b);
  if (depth > 8) return [];

  const countsA = new Map<string, number>();
  const indexA = new Map<string, number>();
  for (let i = 0; i < a.length; i++) {
    countsA.set(a[i], (countsA.get(a[i]) ?? 0) + 1);
    indexA.set(a[i], i);
  }
  const countsB = new Map<string, number>();
  const indexB = new Map<string, number>();
  for (let j = 0; j < b.length; j++) {
    countsB.set(b[j], (countsB.get(b[j]) ?? 0) + 1);
    indexB.set(b[j], j);
  }

  // Collect unique matches in order of appearance in A
  const matches: Array<[number, number]> = [];
  for (let i = 0; i < a.length; i++) {
    const val = a[i];
    if (countsA.get(val) === 1 && countsB.get(val) === 1) {
      matches.push([i, indexB.get(val)!]);
    }
  }

  if (matches.length === 0) {
    // Fallback: match rare strings (freq <= 3) greedily in order
    const posB = new Map<string, number[]>();
    for (let j = 0; j < b.length; j++) {
      const list = posB.get(b[j]);
      if (list) list.push(j);
      else posB.set(b[j], [j]);
    }
    const greedy: Array<[number, number]> = [];
    let lastJ = -1;
    for (let i = 0; i < a.length; i++) {
      const list = posB.get(a[i]);
      if (!list || list.length > 6) continue;
      const nextJ = list.find((j) => j > lastJ);
      if (nextJ !== undefined) {
        greedy.push([i, nextJ]);
        lastJ = nextJ;
      }
    }
    return greedy;
  }

  // LIS on the B indices of matches
  const anchors = lisBySecond(matches);
  const out: Array<[number, number]> = [];
  let prevA = 0;
  let prevB = 0;
  for (const [ai, bj] of anchors) {
    if (ai > prevA && bj > prevB) {
      const gap = anchorAlign(
        a.slice(prevA, ai),
        b.slice(prevB, bj),
        maxPairs,
        depth + 1,
      );
      for (const [gi, gj] of gap) out.push([prevA + gi, prevB + gj]);
    }
    out.push([ai, bj]);
    prevA = ai + 1;
    prevB = bj + 1;
  }
  if (prevA < a.length && prevB < b.length) {
    const tail = anchorAlign(
      a.slice(prevA),
      b.slice(prevB),
      maxPairs,
      depth + 1,
    );
    for (const [gi, gj] of tail) out.push([prevA + gi, prevB + gj]);
  }
  return out;
}

function lisBySecond(pairs: Array<[number, number]>): Array<[number, number]> {
  const n = pairs.length;
  if (n === 0) return [];
  const tails: number[] = [];
  const prev = new Int32Array(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const val = pairs[i][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const res: Array<[number, number]> = [];
  let k = tails[tails.length - 1];
  while (k !== -1) {
    res.push(pairs[k]);
    k = prev[k];
  }
  res.reverse();
  return res;
}

function mergeAdjacentRuns(runs: BillRun[]): BillRun[] {
  const merged: BillRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.bold === run.bold &&
      prev.italic === run.italic &&
      prev.underline === run.underline &&
      prev.strike === run.strike &&
      prev.superscript === run.superscript &&
      prev.subscript === run.subscript &&
      prev.link === run.link &&
      prev.bookmark === run.bookmark &&
      prev.change?.kind === run.change?.kind &&
      prev.change?.id === run.change?.id &&
      prev.change?.author === run.change?.author
    ) {
      prev.text += run.text;
    } else {
      merged.push({ ...run });
    }
  }
  return merged;
}

function stripChangeMarks(runs: BillRun[]): BillRun[] {
  return runs.map(({ change: _c, ...rest }) => ({ ...rest }));
}

function applyChangeMark(runs: BillRun[], mark: BillChangeMark): BillRun[] {
  return runs.map((r) => ({ ...r, change: mark }));
}

/** A run of tokens that is either unchanged (equal) or changed, in both sequences. */
interface DiffSpan {
  equal: boolean;
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

function spansFromPairs(pairs: Array<[number, number]>, lenA: number, lenB: number): DiffSpan[] {
  const spans: DiffSpan[] = [];
  let ai = 0;
  let bi = 0;
  const push = (span: DiffSpan) => {
    const last = spans[spans.length - 1];
    if (last && last.equal === span.equal) {
      last.a1 = span.a1;
      last.b1 = span.b1;
    } else {
      spans.push({ ...span });
    }
  };
  for (const [i, j] of pairs) {
    if (ai < i || bi < j) push({ equal: false, a0: ai, a1: i, b0: bi, b1: j });
    push({ equal: true, a0: i, a1: i + 1, b0: j, b1: j + 1 });
    ai = i + 1;
    bi = j + 1;
  }
  if (ai < lenA || bi < lenB) push({ equal: false, a0: ai, a1: lenA, b0: bi, b1: lenB });
  return spans;
}

/** Visible characters in a token range (whitespace doesn't count). */
function spanChars(tokens: Token[], from: number, to: number): number {
  let n = 0;
  for (let k = from; k < to; k++) if (!tokens[k].isSpace) n += tokens[k].raw.length;
  return n;
}

/**
 * Semantic cleanup (in the spirit of diff-match-patch's cleanupSemantic).
 * A word-level LCS happily matches stray common words ("the", "to", "of")
 * inside a rewritten clause, chopping it into alternating red/green confetti.
 * Any unchanged stretch that is no longer than the edits on BOTH sides of it
 * is absorbed into a single change, so a rewrite reads as one deletion and
 * one insertion, while substantial shared text still shows as unchanged.
 */
function semanticCleanup(spans: DiffSpan[], a: Token[], b: Token[]): DiffSpan[] {
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 1; i < spans.length - 1; i++) {
      const eq = spans[i];
      const prev = spans[i - 1];
      const next = spans[i + 1];
      if (!eq.equal || prev.equal || next.equal) continue;
      const eqLen = spanChars(b, eq.b0, eq.b1);
      const prevLen = Math.max(spanChars(a, prev.a0, prev.a1), spanChars(b, prev.b0, prev.b1));
      const nextLen = Math.max(spanChars(a, next.a0, next.a1), spanChars(b, next.b0, next.b1));
      if (eqLen <= prevLen && eqLen <= nextLen) {
        spans.splice(i - 1, 3, { equal: false, a0: prev.a0, a1: next.a1, b0: prev.b0, b1: next.b1 });
        changed = true;
        i = Math.max(0, i - 2);
      }
    }
  }
  return spans;
}

/** Word-level diff between two matched paragraphs. */
function diffParagraphRuns(
  before: BillParagraph,
  after: BillParagraph,
  nextChangeId: () => string,
  author: string | undefined,
): BillParagraph {
  const beforeTokens = tokenizeRuns(before.runs);
  const afterTokens = tokenizeRuns(after.runs);

  const pairs = alignSequences(
    beforeTokens.map((t) => t.norm),
    afterTokens.map((t) => t.norm),
    MAX_WORD_DP_PAIRS,
  );

  const spans = semanticCleanup(spansFromPairs(pairs, beforeTokens.length, afterTokens.length), beforeTokens, afterTokens);

  const out: BillRun[] = [];
  for (const span of spans) {
    if (span.equal) {
      for (let k = span.b0; k < span.b1; k++) {
        out.push({ ...afterTokens[k].marks, text: afterTokens[k].raw });
      }
      continue;
    }
    // A change reads as one deletion followed by one insertion.
    if (span.a0 < span.a1) {
      const delMark: BillChangeMark = { kind: "delete", id: nextChangeId(), ...(author ? { author } : {}) };
      for (let k = span.a0; k < span.a1; k++) {
        out.push({ ...beforeTokens[k].marks, text: beforeTokens[k].raw, change: delMark });
      }
    }
    if (span.b0 < span.b1) {
      const insMark: BillChangeMark = { kind: "insert", id: nextChangeId(), ...(author ? { author } : {}) };
      for (let k = span.b0; k < span.b1; k++) {
        out.push({ ...afterTokens[k].marks, text: afterTokens[k].raw, change: insMark });
      }
    }
  }

  return {
    ...after,
    paragraphChange: undefined,
    runs: mergeAdjacentRuns(out),
  };
}

function markWholeBlock(
  block: BillBlock,
  kind: "insert" | "delete",
  nextChangeId: () => string,
  author?: string,
): BillBlock {
  const mark: BillChangeMark = {
    kind,
    id: nextChangeId(),
    ...(author ? { author } : {}),
  };
  if (block.type === "paragraph") {
    return {
      ...block,
      paragraphChange: mark,
      runs: applyChangeMark(stripChangeMarks(block.runs), mark),
    };
  }
  return {
    ...block,
    rows: block.rows.map((row) => ({
      ...row,
      cells: row.cells.map((cell) => ({
        ...cell,
        blocks: cell.blocks.map((b) =>
          markWholeBlock(b, kind, nextChangeId, author),
        ),
      })),
    })),
  };
}

function cleanBlock(block: BillBlock): BillBlock {
  if (block.type === "paragraph") {
    return {
      ...block,
      paragraphChange: undefined,
      runs: mergeAdjacentRuns(stripChangeMarks(block.runs)),
    };
  }
  return {
    ...block,
    rows: block.rows.map((row) => ({
      ...row,
      cells: row.cells.map((cell) => ({
        ...cell,
        blocks: cell.blocks.map(cleanBlock),
      })),
    })),
  };
}

/**
 * Diffs two arrays of BillBlocks into a single block stream with tracked changes.
 * Accepts exact-match anchors first, then pairs modified paragraphs by word overlap
 * inside each gap so edited sections read as crisp inline word redlines.
 */
export function diffBillBlocks(
  before: BillBlock[],
  after: BillBlock[],
  options: {
    author?: string;
    idPrefix?: string;
  } = {},
): BillBlock[] {
  let seq = 0;
  const prefix = options.idPrefix ?? "diff";
  const nextId = () => `${prefix}-${++seq}`;

  const toWordSet = makeWordSetter();
  // Each block reaches diffGapPairs at most once, so no memo is needed.
  const wordsOf = (b: BillBlock): WordSet | null =>
    b.type === "paragraph" ? toWordSet(paragraphPlainText(b)) : null;

  const keysA = before.map(blockKey);
  const keysB = after.map(blockKey);

  const anchors = alignSequences(keysA, keysB, MAX_DP_PAIRS);
  const result: BillBlock[] = [];

  const diffGap = (aSlice: BillBlock[], bSlice: BillBlock[]) => {
    // Paragraphs that were only split, merged or re-broken (same words, different
    // paragraph boundaries) are not real changes: show them as unchanged and
    // diff only what lies between them.
    const groups = findResegmentedGroups(aSlice, bSlice);
    if (groups.length > 0) {
      let ga = 0;
      let gb = 0;
      for (const g of groups) {
        diffGapPairs(aSlice.slice(ga, g.aStart), bSlice.slice(gb, g.bStart));
        for (let k = g.bStart; k < g.bEnd; k++) result.push(cleanBlock(bSlice[k]));
        ga = g.aEnd;
        gb = g.bEnd;
      }
      diffGapPairs(aSlice.slice(ga), bSlice.slice(gb));
      return;
    }
    diffGapPairs(aSlice, bSlice);
  };

  const diffGapPairs = (aSlice: BillBlock[], bSlice: BillBlock[]) => {
    if (aSlice.length === 0 && bSlice.length === 0) return;
    if (aSlice.length === 0) {
      for (const b of bSlice) {
        result.push(markWholeBlock(b, "insert", nextId, options.author));
      }
      return;
    }
    if (bSlice.length === 0) {
      for (const a of aSlice) {
        result.push(markWholeBlock(a, "delete", nextId, options.author));
      }
      return;
    }

    // For bounded gaps of paragraphs, pair best word-overlap paragraphs monotonically.
    const aWordSets = aSlice.map(wordsOf);
    const bWordSets = bSlice.map(wordsOf);

    const paired = pairSimilarParagraphs(aSlice, bSlice, aWordSets, bWordSets);
    let ai = 0;
    let bi = 0;
    for (const [pi, pj] of paired) {
      while (ai < pi) {
        result.push(markWholeBlock(aSlice[ai++], "delete", nextId, options.author));
      }
      while (bi < pj) {
        result.push(markWholeBlock(bSlice[bi++], "insert", nextId, options.author));
      }
      const aBlock = aSlice[pi] as BillParagraph;
      const bBlock = bSlice[pj] as BillParagraph;
      result.push(diffParagraphRuns(aBlock, bBlock, nextId, options.author));
      ai = pi + 1;
      bi = pj + 1;
    }
    while (ai < aSlice.length) {
      result.push(markWholeBlock(aSlice[ai++], "delete", nextId, options.author));
    }
    while (bi < bSlice.length) {
      result.push(markWholeBlock(bSlice[bi++], "insert", nextId, options.author));
    }
  };

  let prevA = 0;
  let prevB = 0;
  for (const [ai, bi] of anchors) {
    if (ai > prevA || bi > prevB) {
      diffGap(before.slice(prevA, ai), after.slice(prevB, bi));
    }
    result.push(cleanBlock(after[bi]));
    prevA = ai + 1;
    prevB = bi + 1;
  }
  if (prevA < before.length || prevB < after.length) {
    diffGap(before.slice(prevA), after.slice(prevB));
  }

  return result;
}

/** Max paragraphs on either side of one split/merge/re-break group. */
const MAX_RESEGMENT_SPAN = 8;

/** Whitespace-free text, so "following:" + "“Sec." equals "following: “Sec.". */
/** normalizeForMatch(blockPlainText(block)), memoized per block object. */
function blockKey(block: BillBlock): string {
  const memo = block as BillBlock & Memo;
  let key = memo[NORMALIZED_KEY];
  if (key === undefined) {
    key = normalizeForMatch(blockPlainText(block));
    memo[NORMALIZED_KEY] = key;
  }
  return key;
}

function resegmentKey(block: BillBlock): string | null {
  if (block.type !== "paragraph") return null;
  // The normalized key has whitespace collapsed to single spaces already.
  const memo = block as BillBlock & Memo;
  let key = memo[RESEGMENT_KEY];
  if (key === undefined) {
    key = blockKey(block).replaceAll(" ", "");
    memo[RESEGMENT_KEY] = key;
  }
  return key;
}

/** First `len` non-space characters of the normalized key (cheap candidate bucket). */
function resegmentPrefix(block: BillBlock, len: number): string | null {
  if (block.type !== "paragraph") return null;
  const key = blockKey(block);
  let out = "";
  for (let k = 0; k < key.length && out.length < len; k++) if (key.charCodeAt(k) !== 32) out += key[k];
  return out;
}

/**
 * Finds runs of paragraphs a[i..i') and b[j..j') whose concatenated text is
 * identical apart from whitespace even though the individual paragraphs differ:
 * the text was split, merged, or re-broken at different points (common in historical
 * GPO text, where paragraphs are reconstructed from line wrapping).
 * Returns non-overlapping, monotonic groups in document order.
 */
function findResegmentedGroups(
  aSlice: BillBlock[],
  bSlice: BillBlock[],
): Array<{ aStart: number; aEnd: number; bStart: number; bEnd: number }> {
  // Full whitespace-free keys are built lazily: candidates are found by prefix.
  const aKeys = { get: (i: number) => resegmentKey(aSlice[i]) };
  const bKeys = { get: (j: number) => resegmentKey(bSlice[j]) };
  const groups: Array<{ aStart: number; aEnd: number; bStart: number; bEnd: number }> = [];

  // Index b paragraphs by a short prefix so candidate starting points are cheap to find.
  const PREFIX = 12;
  const bByPrefix = new Map<string, number[]>();
  bSlice.forEach((block, j) => {
    const p = resegmentPrefix(block, PREFIX);
    if (!p) return;
    const list = bByPrefix.get(p);
    if (list) list.push(j);
    else bByPrefix.set(p, [j]);
  });

  let minJ = 0;
  for (let i = 0; i < aSlice.length; i++) {
    const aPrefix = resegmentPrefix(aSlice[i], PREFIX);
    if (!aPrefix) continue;
    const candidates = bByPrefix.get(aPrefix);
    if (!candidates) continue;
    for (const j of candidates) {
      if (j < minJ) continue;
      // Two-pointer walk: extend whichever side is shorter while one is a prefix of the other.
      let ia = i + 1;
      let jb = j + 1;
      let sa = aKeys.get(i)!;
      let sb = bKeys.get(j)!;
      while (sa !== sb && ia - i <= MAX_RESEGMENT_SPAN && jb - j <= MAX_RESEGMENT_SPAN) {
        if (sa.length < sb.length && sb.startsWith(sa) && ia < aSlice.length && aKeys.get(ia)) {
          sa += aKeys.get(ia++)!;
        } else if (sb.length < sa.length && sa.startsWith(sb) && jb < bSlice.length && bKeys.get(jb)) {
          sb += bKeys.get(jb++)!;
        } else {
          break;
        }
      }
      // Equal paragraph counts are fine too: a break can shift without adding
      // a paragraph ("…the following:" | "“Whoever…" vs "…the following: “Whoever…" | "scans…").
      if (sa === sb && sa.length > 0) {
        groups.push({ aStart: i, aEnd: ia, bStart: j, bEnd: jb });
        i = ia - 1;
        minJ = jb;
        break;
      }
    }
  }
  return groups;
}

/** Above this many a×b cells, paragraph pairing switches to the indexed strategy. */
const MAX_PAIRING_DP_CELLS = 40_000;

/**
 * Pairing for large gaps. Each before-paragraph is matched to its most similar
 * after-paragraph, found through an inverted index of rarer words (so matches
 * can be any distance apart; the Senate substitute for H.R. 3633 inserts
 * ~440 paragraphs, which a position window can't bridge). The longest
 * in-order chain of those matches becomes the skeleton, and the exact DP
 * pairs whatever lies between consecutive matches (short paragraphs such as
 * "(A) In general.—" have no distinctive words to index).
 */
function pairLargeGap(
  aSlice: BillBlock[],
  bSlice: BillBlock[],
  aSets: Array<WordSet | null>,
  bSets: Array<WordSet | null>,
  threshold: number,
): Array<[number, number]> {
  const n = aSlice.length;
  const m = bSlice.length;

  // Document frequency of each word across the after side.
  const df = new Map<number, number>();
  for (const set of bSets) if (set) for (const w of set) df.set(w, (df.get(w) ?? 0) + 1);
  const RARE_DF = Math.max(12, Math.ceil(m * 0.01));
  const index = new Map<number, number[]>();
  bSets.forEach((set, j) => {
    if (!set) return;
    for (const w of set) {
      if ((df.get(w) ?? 0) > RARE_DF) continue;
      const list = index.get(w);
      if (list) list.push(j);
      else index.set(w, [j]);
    }
  });

  const candidates: Array<[number, number]> = [];
  const TOP_K = 6;
  // Shared-rare-word counts per after-paragraph, reused across rows (typed
  // array + list of touched slots instead of a Map per paragraph).
  const hits = new Int32Array(m);
  const touched = new Int32Array(m);
  const topJ = new Int32Array(TOP_K);
  const topHits = new Int32Array(TOP_K);
  for (let i = 0; i < n; i++) {
    const aSet = aSets[i];
    if (!aSet) continue;
    let nTouched = 0;
    for (let k = 0; k < aSet.length; k++) {
      const list = index.get(aSet[k]);
      if (!list) continue;
      for (let q = 0; q < list.length; q++) {
        const j = list[q];
        if (hits[j]++ === 0) touched[nTouched++] = j;
      }
    }
    if (nTouched === 0) continue;
    // Partial selection of the TOP_K most-hit candidates (first-seen wins ties).
    let nTop = 0;
    for (let t = 0; t < nTouched; t++) {
      const j = touched[t];
      const h = hits[j];
      hits[j] = 0;
      if (nTop < TOP_K) {
        let p = nTop++;
        while (p > 0 && topHits[p - 1] < h) {
          topHits[p] = topHits[p - 1];
          topJ[p] = topJ[p - 1];
          p--;
        }
        topHits[p] = h;
        topJ[p] = j;
      } else if (h > topHits[TOP_K - 1]) {
        let p = TOP_K - 1;
        while (p > 0 && topHits[p - 1] < h) {
          topHits[p] = topHits[p - 1];
          topJ[p] = topJ[p - 1];
          p--;
        }
        topHits[p] = h;
        topJ[p] = j;
      }
    }
    let bestJ = -1;
    let bestScore = threshold;
    for (let t = 0; t < nTop; t++) {
      const score = wordSimilarity(aSet, bSets[topJ[t]]!);
      if (score > bestScore) {
        bestScore = score;
        bestJ = topJ[t];
      }
    }
    if (bestJ !== -1) candidates.push([i, bestJ]);
  }

  // Keep the longest chain that preserves document order on both sides.
  const skeleton = lisBySecond(candidates);

  // Fill each stretch between skeleton pairs (and before/after) with the exact pairing.
  const result: Array<[number, number]> = [];
  let prevI = 0;
  let prevJ = 0;
  const fill = (endI: number, endJ: number) => {
    if (endI <= prevI || endJ <= prevJ) return;
    const sub = pairSimilarParagraphs(
      aSlice.slice(prevI, endI),
      bSlice.slice(prevJ, endJ),
      aSets.slice(prevI, endI),
      bSets.slice(prevJ, endJ),
    );
    for (const [si, sj] of sub) result.push([si + prevI, sj + prevJ]);
  };
  for (const [i, j] of skeleton) {
    fill(i, j);
    result.push([i, j]);
    prevI = i + 1;
    prevJ = j + 1;
  }
  fill(n, m);
  return result;
}

function pairSimilarParagraphs(
  aSlice: BillBlock[],
  bSlice: BillBlock[],
  aSets: Array<WordSet | null>,
  bSets: Array<WordSet | null>,
): Array<[number, number]> {
  const n = aSlice.length;
  const m = bSlice.length;
  const THRESHOLD = 0.34;

  // Large gaps (e.g. a committee substitute that rewrites and re-numbers the
  // whole bill) are too big for the quadratic DP below. Pair by indexed
  // similarity instead, then run the DP inside the small stretches between.
  if (n * m > MAX_PAIRING_DP_CELLS) {
    return pairLargeGap(aSlice, bSlice, aSets, bSets, THRESHOLD);
  }

  // Optimal monotonic max-similarity pairing via DP
  const stride = m + 1;
  const dp = new Float32Array((n + 1) * stride);
  const choice = new Uint8Array((n + 1) * stride); // 1 = pair, 2 = skip A, 3 = skip B

  for (let i = n - 1; i >= 0; i--) {
    const aSet = aSets[i];
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = m - 1; j >= 0; j--) {
      let best = dp[nextRow + j];
      let dir = 2;
      if (dp[row + j + 1] > best) {
        best = dp[row + j + 1];
        dir = 3;
      }
      const bSet = bSets[j];
      // Size bound first (Dice ≤ 2·min/(|a|+|b|)), inline: most cells stop here.
      if (
        aSet &&
        bSet &&
        2 * (aSet.length < bSet.length ? aSet.length : bSet.length) >= THRESHOLD * (aSet.length + bSet.length)
      ) {
        const sim = similarityAtLeast(aSet, bSet, THRESHOLD);
        if (sim >= 0) {
          const cand = sim + dp[nextRow + j + 1];
          if (cand > best) {
            best = cand;
            dir = 1;
          }
        }
      }
      dp[row + j] = best;
      choice[row + j] = dir;
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const dir = choice[i * stride + j];
    if (dir === 1) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dir === 2) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/** Resolves all tracked changes in a ParsedBill to produce either its final or original clean text. */
export function resolveBillRevisions(
  bill: ParsedBill,
  mode: "accept" | "reject",
): ParsedBill {
  const keepKind = mode === "accept" ? "insert" : "delete";
  const dropKind = mode === "accept" ? "delete" : "insert";

  const resolveBlocks = (blocks: BillBlock[]): BillBlock[] => {
    const out: BillBlock[] = [];
    for (const block of blocks) {
      if (block.type === "paragraph") {
        if (block.paragraphChange?.kind === dropKind) continue;
        const runs: BillRun[] = [];
        for (const run of block.runs) {
          if (run.change?.kind === dropKind) continue;
          if (run.change?.kind === keepKind) {
            const { change: _c, ...clean } = run;
            runs.push(clean);
          } else {
            runs.push({ ...run });
          }
        }
        const merged = mergeAdjacentRuns(runs);
        if (merged.length > 0 && merged.some((r) => r.text.trim().length > 0)) {
          out.push({
            ...block,
            paragraphChange: undefined,
            runs: merged,
          });
        }
      } else {
        out.push({
          ...block,
          rows: block.rows.map((row) => ({
            ...row,
            cells: row.cells.map((cell) => ({
              ...cell,
              blocks: resolveBlocks(cell.blocks),
            })),
          })),
        });
      }
    }
    return out;
  };

  const blocks = resolveBlocks(bill.blocks);
  const { sections, stats } = indexSectionsAndStats(blocks);
  return {
    ...bill,
    hasEmbeddedRevisions: false,
    blocks,
    sections,
    stats,
  };
}

/** Compares two parsed bill versions (using each version's accepted final text). */
export function compareParsedBills(
  before: ParsedBill,
  after: ParsedBill,
  options: { author?: string } = {},
): ParsedBill {
  const cleanBefore = resolveBillRevisions(before, "accept");
  const cleanAfter = resolveBillRevisions(after, "accept");

  // Skip front-matter metadata blocks before the enacting clause if both have legis-body,
  // or diff everything cleanly so action headers & titles also reflect updates.
  const diffedBlocks = diffBillBlocks(cleanBefore.blocks, cleanAfter.blocks, {
    author: options.author,
    idPrefix: "verdiff",
  });
  const { sections, stats } = indexSectionsAndStats(diffedBlocks);

  return {
    title: after.title || before.title,
    legisNum: after.legisNum || before.legisNum,
    shortTitle: after.shortTitle || before.shortTitle,
    stage: after.stage,
    hasEmbeddedRevisions: stats.totalChanges > 0,
    committees: after.committees,
    warnings: Array.from(new Set([...before.warnings, ...after.warnings])),
    blocks: diffedBlocks,
    sections,
    stats,
  };
}

/**
 * Produces a clean, deterministic URL anchor slug for a legislative heading:
 * - "Sec. 101. Definitions..." -> "sec-101"
 * - "[Removed] Sec. 101. Definitions..." -> "removed-sec-101"
 * - "Title II—Offers and Sales" -> "title-ii"
 * - "“Sec. 4B. Requirements..." -> "sec-4b"
 * Falls back to slugifying the label text and deduplicates with -2, -3, etc.
 */
function buildSectionSlug(
  label: string,
  isRemoved: boolean,
  usedSlugs: Set<string>,
): string {
  const cleaned = label
    .replace(/^\[Removed\]\s*/i, "")
    .replace(/^[“"‘'\s]+/, "")
    .trim();

  let base = "";
  const match =
    /^(division|title|subtitle|chapter|subchapter|part|subpart|section|sec\.?|§)\s+([0-9a-zA-Z]+(?:[.-][0-9a-zA-Z]+)*)/i.exec(
      cleaned,
    );
  if (match) {
    const rawKind = match[1].replace(/\./g, "").toLowerCase();
    const kind = rawKind === "§" || rawKind === "section" ? "sec" : rawKind;
    const num = match[2].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    base = `${kind}-${num}`;
  } else {
    base = cleaned
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
  }

  if (!base) base = "section";
  if (isRemoved) base = `removed-${base}`;

  let candidate = base;
  let suffix = 2;
  while (usedSlugs.has(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  usedSlugs.add(candidate);
  return candidate;
}

/** Builds the section outline and change counts from a block list. */
export function indexSectionsAndStats(blocks: BillBlock[]): {
  sections: BillSectionRef[];
  stats: BillChangeStats;
} {
  const sections: BillSectionRef[] = [];
  const usedSlugs = new Set<string>();
  const insertionIds = new Set<string>();
  const deletionIds = new Set<string>();
  let changedParagraphs = 0;

  let currentSection: BillSectionRef | null = null;
  let currentSecIns = new Set<string>();
  let currentSecDel = new Set<string>();

  const flushSection = () => {
    if (!currentSection) return;
    currentSection.insertions = currentSecIns.size;
    currentSection.deletions = currentSecDel.size;
    currentSection.hasChanges =
      currentSection.insertions > 0 || currentSection.deletions > 0;
    sections.push(currentSection);
  };

  const inspectBlock = (block: BillBlock) => {
    if (block.type === "paragraph") {
      let pChanged = false;
      for (const run of block.runs) {
        if (!run.change) continue;
        pChanged = true;
        if (run.change.kind === "insert") {
          insertionIds.add(run.change.id);
          currentSecIns.add(run.change.id);
        } else {
          deletionIds.add(run.change.id);
          currentSecDel.add(run.change.id);
        }
      }
      if (pChanged) changedParagraphs++;
    } else {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          for (const child of cell.blocks) inspectBlock(child);
        }
      }
    }
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.type === "paragraph" && block.heading) {
      flushSection();
      // Build heading label from non-deleted runs so inline edits like
      // "titles -> title" render cleanly as "Short title", not "Short titlestitle".
      const activeText = block.runs
        .filter((r) => r.change?.kind !== "delete")
        .map((r) => r.text)
        .join("");
      const fallbackText = paragraphPlainText(block);
      const isRemovedHeading = activeText.trim().length === 0;
      const cleanLabel = normalizeForMatch(
        isRemovedHeading ? fallbackText : activeText,
      ).slice(0, 140);
      const labelText =
        (isRemovedHeading ? `[Removed] ${cleanLabel}` : cleanLabel) ||
        `Section ${sections.length + 1}`;
      currentSection = {
        id: block.xmlId || block.id,
        slug: buildSectionSlug(labelText, isRemovedHeading, usedSlugs),
        label: labelText,
        level: block.heading,
        blockIndex: i,
        hasChanges: false,
        insertions: 0,
        deletions: 0,
      };
      currentSecIns = new Set<string>();
      currentSecDel = new Set<string>();
    }
    inspectBlock(block);
  }
  flushSection();

  const changedSections = sections.filter((s) => s.hasChanges).length;
  return {
    sections,
    stats: {
      totalChanges: insertionIds.size + deletionIds.size,
      insertions: insertionIds.size,
      deletions: deletionIds.size,
      changedParagraphs,
      totalBlocks: blocks.length,
      changedSections,
    },
  };
}
