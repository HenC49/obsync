export const MAX_MERGEABLE_BYTES = 2 * 1024 * 1024; // 2 MB

const TEXT_EXTENSIONS = new Set<string>([
  ".md",
  ".markdown",
  ".txt",
  ".canvas",
  ".json",
  ".yaml",
  ".yml",
  ".css",
  ".js",
  ".ts",
  ".html",
  ".xml",
  ".csv",
  ".ini",
  ".toml",
  ".sh",
  ".py",
  ".svg",
]);

const MAX_DIFF_LENGTH = 10_000;
const MAX_DIFF_DISTANCE = 2_000;

export interface DiffOp {
  baseStart: number;
  baseEnd: number;
  targetStart: number;
  targetEnd: number;
}

export type MergeChunk =
  | { type: "common"; lines: string[] }
  | {
      type: "conflict";
      id: number;
      baseLines: string[];
      localLines: string[];
      remoteLines: string[];
    };

export type MergeChoice =
  | "local"
  | "remote"
  | "both_local_first"
  | "both_remote_first";

export interface MergeResult {
  status: "auto_merged" | "conflict";
  mergedText: string;
  chunks: MergeChunk[];
  conflictCount: number;
  eol: "\n" | "\r\n";
  hasBase: boolean;
}

export function isMergeableTextFile(
  relPath: string,
  bytes: Uint8Array
): boolean {
  if (bytes.byteLength > MAX_MERGEABLE_BYTES) {
    return false;
  }

  const slashIdx = relPath.lastIndexOf("/");
  const name = (slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath).toLowerCase();
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx < 0) {
    return false;
  }
  const ext = name.slice(dotIdx);
  if (!TEXT_EXTENSIONS.has(ext)) {
    return false;
  }

  const scanLimit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < scanLimit; i++) {
    if (bytes[i] === 0x00) {
      return false;
    }
  }
  return true;
}

export function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function splitNormalizedLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Computes minimal line-level edit operations transforming `base` into `target`
 * using the Myers O(ND) diff algorithm, with a safe fallback for very large files.
 */
export function diffLines(base: string[], target: string[]): DiffOp[] {
  const fullN = base.length;
  const fullM = target.length;

  // Trim common prefix & suffix for speed and clean fallback bounds
  let prefix = 0;
  while (prefix < fullN && prefix < fullM && base[prefix] === target[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < fullN - prefix &&
    suffix < fullM - prefix &&
    base[fullN - 1 - suffix] === target[fullM - 1 - suffix]
  ) {
    suffix++;
  }

  const bMid = base.slice(prefix, fullN - suffix);
  const tMid = target.slice(prefix, fullM - suffix);
  const n = bMid.length;
  const m = tMid.length;

  if (n === 0 && m === 0) {
    return [];
  }
  if (n === 0 || m === 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + n,
        targetStart: prefix,
        targetEnd: prefix + m,
      },
    ];
  }

  const maxD = Math.min(n + m, MAX_DIFF_DISTANCE);
  if (n + m > MAX_DIFF_LENGTH) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + n,
        targetStart: prefix,
        targetEnd: prefix + m,
      },
    ];
  }

  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    trace.push(new Int32Array(v));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && bMid[x] === tMid[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + n,
        targetStart: prefix,
        targetEnd: prefix + m,
      },
    ];
  }

  // Backtrack edit path
  type Step = "equal" | "delete" | "insert";
  const steps: Step[] = [];
  let x = n;
  let y = m;

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }

    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      steps.push("equal");
      x--;
      y--;
    }

    if (x === prevX) {
      steps.push("insert");
      y--;
    } else {
      steps.push("delete");
      x--;
    }
  }

  while (x > 0 && y > 0) {
    steps.push("equal");
    x--;
    y--;
  }
  while (x > 0) {
    steps.push("delete");
    x--;
  }
  while (y > 0) {
    steps.push("insert");
    y--;
  }

  steps.reverse();

  // Coalesce consecutive non-equal steps into DiffOp hunks
  const ops: DiffOp[] = [];
  let bx = prefix;
  let tx = prefix;
  let inOp = false;
  let opBStart = bx;
  let opTStart = tx;

  for (const step of steps) {
    if (step === "equal") {
      if (inOp) {
        ops.push({
          baseStart: opBStart,
          baseEnd: bx,
          targetStart: opTStart,
          targetEnd: tx,
        });
        inOp = false;
      }
      bx++;
      tx++;
    } else {
      if (!inOp) {
        inOp = true;
        opBStart = bx;
        opTStart = tx;
      }
      if (step === "delete") {
        bx++;
      } else {
        tx++;
      }
    }
  }

  if (inOp) {
    ops.push({
      baseStart: opBStart,
      baseEnd: bx,
      targetStart: opTStart,
      targetEnd: tx,
    });
  }

  return ops;
}

function appendCommon(chunks: MergeChunk[], lines: string[]): void {
  if (lines.length === 0) return;
  const last = chunks[chunks.length - 1];
  if (last && last.type === "common") {
    last.lines.push(...lines);
  } else {
    chunks.push({ type: "common", lines: [...lines] });
  }
}

function materializeSideSlice(
  baseLines: string[],
  targetLines: string[],
  ops: DiffOp[],
  sliceStart: number,
  sliceEnd: number
): string[] {
  const out: string[] = [];
  let cursor = sliceStart;
  for (const op of ops) {
    if (op.baseStart > cursor) {
      out.push(...baseLines.slice(cursor, op.baseStart));
    }
    out.push(...targetLines.slice(op.targetStart, op.targetEnd));
    cursor = op.baseEnd;
  }
  if (cursor < sliceEnd) {
    out.push(...baseLines.slice(cursor, sliceEnd));
  }
  return out;
}

function opsOverlapOrTouch(a: DiffOp, b: DiffOp): boolean {
  // Two edits overlap or touch if one ends at or after the other starts.
  // This ensures two insertions at the exact same base index are grouped together.
  return a.baseStart <= b.baseEnd && b.baseStart <= a.baseEnd;
}

function renderChunkText(chunks: MergeChunk[], eol: "\n" | "\r\n"): string {
  const outLines: string[] = [];
  for (const chunk of chunks) {
    if (chunk.type === "common") {
      outLines.push(...chunk.lines);
    } else {
      outLines.push("<<<<<<< 本地 (Local)");
      outLines.push(...chunk.localLines);
      outLines.push("=======");
      outLines.push(...chunk.remoteLines);
      outLines.push(">>>>>>> 云端 (Remote)");
    }
  }
  return outLines.join(eol);
}

/**
 * Performs a 3-way line-level merge (or 2-way diff when `base` is null).
 */
export function threeWayMerge(
  base: string | null,
  local: string,
  remote: string
): MergeResult {
  const eol = detectEol(local);
  const localLines = splitNormalizedLines(local);
  const remoteLines = splitNormalizedLines(remote);

  if (arraysEqual(localLines, remoteLines)) {
    const chunks: MergeChunk[] = [{ type: "common", lines: localLines }];
    return {
      status: "auto_merged",
      mergedText: localLines.join(eol),
      chunks,
      conflictCount: 0,
      eol,
      hasBase: base !== null,
    };
  }

  // No base snapshot available: fall back to 2-way diff conflict chunks
  if (base === null) {
    const ops = diffLines(localLines, remoteLines);
    const chunks: MergeChunk[] = [];
    let cursor = 0;
    let nextId = 1;

    for (const op of ops) {
      if (op.baseStart > cursor) {
        appendCommon(chunks, localLines.slice(cursor, op.baseStart));
      }
      chunks.push({
        type: "conflict",
        id: nextId++,
        baseLines: [],
        localLines: localLines.slice(op.baseStart, op.baseEnd),
        remoteLines: remoteLines.slice(op.targetStart, op.targetEnd),
      });
      cursor = op.baseEnd;
    }
    if (cursor < localLines.length) {
      appendCommon(chunks, localLines.slice(cursor));
    }

    const conflictCount = nextId - 1;
    return {
      status: conflictCount > 0 ? "conflict" : "auto_merged",
      mergedText: renderChunkText(chunks, eol),
      chunks,
      conflictCount,
      eol,
      hasBase: false,
    };
  }

  const baseLines = splitNormalizedLines(base);
  const localOps = diffLines(baseLines, localLines);
  const remoteOps = diffLines(baseLines, remoteLines);

  interface TaggedOp {
    side: "local" | "remote";
    op: DiffOp;
  }

  const tagged: TaggedOp[] = [
    ...localOps.map((op) => ({ side: "local" as const, op })),
    ...remoteOps.map((op) => ({ side: "remote" as const, op })),
  ].sort((a, b) => {
    if (a.op.baseStart !== b.op.baseStart) {
      return a.op.baseStart - b.op.baseStart;
    }
    return a.op.baseEnd - b.op.baseEnd;
  });

  // Group overlapping or touching edits across both sides
  const groups: Array<{
    baseStart: number;
    baseEnd: number;
    localOps: DiffOp[];
    remoteOps: DiffOp[];
  }> = [];

  for (const item of tagged) {
    const last = groups[groups.length - 1];
    if (
      last &&
      opsOverlapOrTouch(
        {
          baseStart: last.baseStart,
          baseEnd: last.baseEnd,
          targetStart: 0,
          targetEnd: 0,
        },
        item.op
      )
    ) {
      last.baseStart = Math.min(last.baseStart, item.op.baseStart);
      last.baseEnd = Math.max(last.baseEnd, item.op.baseEnd);
      if (item.side === "local") last.localOps.push(item.op);
      else last.remoteOps.push(item.op);
    } else {
      groups.push({
        baseStart: item.op.baseStart,
        baseEnd: item.op.baseEnd,
        localOps: item.side === "local" ? [item.op] : [],
        remoteOps: item.side === "remote" ? [item.op] : [],
      });
    }
  }

  const chunks: MergeChunk[] = [];
  let cursor = 0;
  let nextId = 1;

  for (const group of groups) {
    if (group.baseStart > cursor) {
      appendCommon(chunks, baseLines.slice(cursor, group.baseStart));
    }

    const baseSlice = baseLines.slice(group.baseStart, group.baseEnd);
    const localSlice = materializeSideSlice(
      baseLines,
      localLines,
      group.localOps,
      group.baseStart,
      group.baseEnd
    );
    const remoteSlice = materializeSideSlice(
      baseLines,
      remoteLines,
      group.remoteOps,
      group.baseStart,
      group.baseEnd
    );

    if (arraysEqual(localSlice, remoteSlice)) {
      appendCommon(chunks, localSlice);
    } else if (arraysEqual(localSlice, baseSlice)) {
      appendCommon(chunks, remoteSlice);
    } else if (arraysEqual(remoteSlice, baseSlice)) {
      appendCommon(chunks, localSlice);
    } else {
      chunks.push({
        type: "conflict",
        id: nextId++,
        baseLines: baseSlice,
        localLines: localSlice,
        remoteLines: remoteSlice,
      });
    }

    cursor = group.baseEnd;
  }

  if (cursor < baseLines.length) {
    appendCommon(chunks, baseLines.slice(cursor));
  }

  const conflictCount = nextId - 1;
  return {
    status: conflictCount > 0 ? "conflict" : "auto_merged",
    mergedText: renderChunkText(chunks, eol),
    chunks,
    conflictCount,
    eol,
    hasBase: true,
  };
}

export function applyMergeChoices(
  result: MergeResult,
  choices: Record<number, MergeChoice>
): string {
  const outLines: string[] = [];
  for (const chunk of result.chunks) {
    if (chunk.type === "common") {
      outLines.push(...chunk.lines);
      continue;
    }
    const choice = choices[chunk.id] ?? "local";
    if (choice === "local") {
      outLines.push(...chunk.localLines);
    } else if (choice === "remote") {
      outLines.push(...chunk.remoteLines);
    } else if (choice === "both_local_first") {
      outLines.push(...chunk.localLines, ...chunk.remoteLines);
    } else {
      outLines.push(...chunk.remoteLines, ...chunk.localLines);
    }
  }
  return outLines.join(result.eol);
}
