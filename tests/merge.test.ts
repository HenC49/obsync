import { describe, expect, it } from "vitest";
import {
  applyMergeChoices,
  diffLines,
  isMergeableTextFile,
  MAX_MERGEABLE_BYTES,
  threeWayMerge,
} from "../src/sync/merge";

describe("merge utilities", () => {
  it("computes minimal line diffs including Chinese content", () => {
    const base = ["标题", "第一段", "第二段", "结尾"];
    const target = ["标题", "第一段-修改", "插入行", "第二段", "结尾"];
    const ops = diffLines(base, target);
    expect(ops.length).toBe(1);
    expect(ops[0]).toEqual({
      baseStart: 1,
      baseEnd: 2,
      targetStart: 1,
      targetEnd: 3,
    });
  });

  it("auto-merges disjoint edits in 3-way merge", () => {
    const base = ["Line 1", "Line 2", "Line 3", "Line 4", "Line 5"].join("\n");
    const local = ["Line 1 (local)", "Line 2", "Line 3", "Line 4", "Line 5"].join("\n");
    const remote = ["Line 1", "Line 2", "Line 3", "Line 4", "Line 5 (remote)"].join("\n");

    const res = threeWayMerge(base, local, remote);
    expect(res.status).toBe("auto_merged");
    expect(res.conflictCount).toBe(0);
    expect(res.hasBase).toBe(true);
    expect(res.mergedText).toBe(
      ["Line 1 (local)", "Line 2", "Line 3", "Line 4", "Line 5 (remote)"].join("\n")
    );
  });

  it("auto-merges identical edits on both sides without duplication", () => {
    const base = "A\nB\nC";
    const both = "A\nB updated\nC";
    const res = threeWayMerge(base, both, both);
    expect(res.status).toBe("auto_merged");
    expect(res.mergedText).toBe("A\nB updated\nC");

    // Also test identical insertion at the same spot when base differs
    const local = "A\nB same\nC\nD local";
    const remote = "A\nB same\nC\nD";
    const res2 = threeWayMerge("A\nB\nC\nD", local, remote);
    expect(res2.status).toBe("auto_merged");
    expect(res2.mergedText).toBe("A\nB same\nC\nD local");
  });

  it("reports overlapping conflicts and supports all applyMergeChoices modes", () => {
    const base = "title\nold body\nfooter";
    const local = "title\nlocal body\nfooter";
    const remote = "title\nremote body\nfooter";

    const res = threeWayMerge(base, local, remote);
    expect(res.status).toBe("conflict");
    expect(res.conflictCount).toBe(1);
    expect(res.hasBase).toBe(true);
    expect(res.mergedText).toContain("<<<<<<< 本地 (Local)");
    expect(res.mergedText).toContain("local body");
    expect(res.mergedText).toContain("remote body");
    expect(res.mergedText).toContain(">>>>>>> 云端 (Remote)");

    const conflictChunk = res.chunks.find((c) => c.type === "conflict")!;
    expect(conflictChunk.type === "conflict" && conflictChunk.baseLines).toEqual([
      "old body",
    ]);

    expect(applyMergeChoices(res, { 1: "local" })).toBe(
      "title\nlocal body\nfooter"
    );
    expect(applyMergeChoices(res, { 1: "remote" })).toBe(
      "title\nremote body\nfooter"
    );
    expect(applyMergeChoices(res, { 1: "both_local_first" })).toBe(
      "title\nlocal body\nremote body\nfooter"
    );
    expect(applyMergeChoices(res, { 1: "both_remote_first" })).toBe(
      "title\nremote body\nlocal body\nfooter"
    );
  });

  it("handles missing base snapshot with 2-way diff and preserves CRLF", () => {
    const local = "H1\r\nlocal line\r\nEnd";
    const remote = "H1\r\nremote line\r\nEnd";
    const res = threeWayMerge(null, local, remote);
    expect(res.status).toBe("conflict");
    expect(res.hasBase).toBe(false);
    expect(res.eol).toBe("\r\n");
    expect(res.conflictCount).toBe(1);
    expect(applyMergeChoices(res, { 1: "remote" })).toBe(
      "H1\r\nremote line\r\nEnd"
    );
  });

  it("checks mergeable text files accurately", () => {
    const enc = new TextEncoder();
    expect(isMergeableTextFile("notes/a.md", enc.encode("# hello"))).toBe(true);
    expect(isMergeableTextFile("data.txt", enc.encode("plain"))).toBe(true);
    expect(isMergeableTextFile("pic.png", enc.encode("fake"))).toBe(false);
    expect(
      isMergeableTextFile("bad.md", new Uint8Array([0x41, 0x00, 0x42]))
    ).toBe(false);
    expect(
      isMergeableTextFile("huge.md", new Uint8Array(MAX_MERGEABLE_BYTES + 1))
    ).toBe(false);
  });
});
