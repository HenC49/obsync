import { describe, expect, it } from "vitest";
import type { BaiduPanClient, FileMetaEntry } from "../src/baidu/client";
import { BaseSnapshotStore } from "../src/sync/base-store";
import { SyncEngine } from "../src/sync/engine";
import { evaluateDeleteProtection, planSync } from "../src/sync/planner";
import { VaultStorage } from "../src/sync/vault-adapter";
import {
  DEFAULT_SETTINGS,
  FileRecord,
  LocalFileItem,
  PluginSettings,
  RemoteFileItem,
} from "../src/types";
import { md5 } from "../src/utils/md5";
import { fromRemotePath, IgnoreOptions, shouldIgnorePath, toRemotePath } from "../src/utils/path";

const enc = new TextEncoder();
const dec = new TextDecoder();

class MemoryVault implements VaultStorage {
  public files = new Map<string, { data: Uint8Array; mtime: number }>();

  setFile(path: string, content: string, mtime: number): void {
    this.files.set(path, { data: enc.encode(content), mtime });
  }

  getText(path: string): string | undefined {
    const entry = this.files.get(path);
    return entry ? dec.decode(entry.data) : undefined;
  }

  async listFiles(options: IgnoreOptions): Promise<Map<string, LocalFileItem>> {
    const out = new Map<string, LocalFileItem>();
    for (const [path, v] of this.files.entries()) {
      if (shouldIgnorePath(path, options)) continue;
      out.set(path, { path, size: v.data.byteLength, mtime: v.mtime });
    }
    return out;
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const entry = this.files.get(relPath);
    if (!entry) throw new Error(`Missing local file: ${relPath}`);
    return new Uint8Array(entry.data);
  }

  async writeBinary(
    relPath: string,
    data: Uint8Array,
    mtimeMs?: number
  ): Promise<void> {
    this.files.set(relPath, {
      data: new Uint8Array(data),
      mtime: mtimeMs ?? Date.now(),
    });
  }

  async remove(relPath: string): Promise<void> {
    this.files.delete(relPath);
  }

  async stat(relPath: string): Promise<{ size: number; mtime: number } | null> {
    const entry = this.files.get(relPath);
    if (!entry) return null;
    return { size: entry.data.byteLength, mtime: entry.mtime };
  }
}

class MemoryBaiduClient {
  public files = new Map<string, { item: RemoteFileItem; data: Uint8Array }>();
  private nextFsId = 100;
  public uploadCount = 0;

  setFile(
    remotePath: string,
    content: string,
    serverMtimeSec: number,
    fsId?: number
  ): RemoteFileItem {
    const data = enc.encode(content);
    const id = fsId ?? this.nextFsId++;
    const item: RemoteFileItem = {
      fs_id: id,
      path: remotePath,
      server_filename: remotePath.split("/").pop() ?? remotePath,
      size: data.byteLength,
      server_mtime: serverMtimeSec,
      isdir: 0,
      md5: md5(data),
    };
    this.files.set(remotePath, { item, data });
    return item;
  }

  getText(remotePath: string): string | undefined {
    const entry = this.files.get(remotePath);
    return entry ? dec.decode(entry.data) : undefined;
  }

  async listAllFiles(remoteBase: string): Promise<RemoteFileItem[]> {
    const out: RemoteFileItem[] = [];
    for (const [p, v] of this.files.entries()) {
      if (fromRemotePath(remoteBase, p)) {
        out.push({ ...v.item });
      }
    }
    return out;
  }

  async uploadFile(
    remotePath: string,
    content: Uint8Array,
    localMtimeSec?: number,
    onChunkUploaded?: (
      bytesDelta: number,
      startMs: number,
      endMs: number,
      rapid?: boolean
    ) => void
  ): Promise<RemoteFileItem> {
    this.uploadCount++;
    const startMs = Date.now();
    const id = this.nextFsId++;
    const item: RemoteFileItem = {
      fs_id: id,
      path: remotePath,
      server_filename: remotePath.split("/").pop() ?? remotePath,
      size: content.byteLength,
      server_mtime: Math.floor(localMtimeSec ?? Date.now() / 1000),
      isdir: 0,
      md5: md5(content),
    };
    this.files.set(remotePath, { item, data: new Uint8Array(content) });
    onChunkUploaded?.(content.byteLength, startMs, startMs + 100, false);
    return { ...item };
  }

  async getFileMetas(fsIds: number[]): Promise<Map<number, FileMetaEntry>> {
    const map = new Map<number, FileMetaEntry>();
    for (const v of this.files.values()) {
      if (fsIds.includes(v.item.fs_id)) {
        map.set(v.item.fs_id, {
          fs_id: v.item.fs_id,
          dlink: `mock://fs/${v.item.fs_id}`,
          md5: v.item.md5,
          size: v.item.size,
          server_mtime: v.item.server_mtime,
        });
      }
    }
    return map;
  }

  async downloadByDlink(dlink: string): Promise<Uint8Array> {
    const id = Number(dlink.split("/").pop());
    return this.downloadFile(id);
  }

  async downloadFile(fsId: number): Promise<Uint8Array> {
    for (const v of this.files.values()) {
      if (v.item.fs_id === fsId) return new Uint8Array(v.data);
    }
    throw new Error(`Remote fs_id not found: ${fsId}`);
  }

  async deleteRemotePaths(remotePaths: string[]): Promise<void> {
    for (const p of remotePaths) {
      this.files.delete(p);
    }
  }
}

function createHarness(overrides?: Partial<PluginSettings>) {
  const vault = new MemoryVault();
  const remote = new MemoryBaiduClient();
  const baseStore = new BaseSnapshotStore(
    vault,
    ".obsidian",
    "obsync-baidu-pan"
  );
  let syncState: Record<string, FileRecord> = {};
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    remoteRootPath: "/apps/obsync",
    accessToken: "tok",
    ...overrides,
  };
  const engine = new SyncEngine({
    vault,
    client: remote as unknown as BaiduPanClient,
    baseStore,
    getSettings: () => settings,
    getSyncState: () => syncState,
    saveState: async (next) => {
      syncState = next;
    },
    configDir: ".obsidian",
    pluginId: "obsync-baidu-pan",
  });
  return {
    vault,
    remote,
    baseStore,
    engine,
    settings,
    getState: () => syncState,
    setState: (s: Record<string, FileRecord>) => {
      syncState = s;
    },
  };
}

describe("SyncEngine & planner", () => {
  it("performs bidirectional initial sync and subsequent no-op sync", async () => {
    const h = createHarness();
    h.vault.setFile("local-only.md", "from local", 1_700_000_000_000);
    h.remote.setFile("/apps/obsync/remote-only.md", "from remote", 1_700_000_010);
    h.vault.setFile("same.md", "identical", 1_700_000_000_000);
    h.remote.setFile("/apps/obsync/same.md", "identical", 1_700_000_020);

    const res1 = await h.engine.runSync();
    expect(res1.report.uploaded).toBe(1);
    expect(res1.report.downloaded).toBe(1);
    expect(res1.report.skipped).toBe(1);
    expect(h.remote.getText("/apps/obsync/local-only.md")).toBe("from local");
    expect(h.vault.getText("remote-only.md")).toBe("from remote");

    // Second run with no changes should do nothing
    const res2 = await h.engine.runSync();
    expect(res2.report.uploaded).toBe(0);
    expect(res2.report.downloaded).toBe(0);
    expect(res2.report.conflicts).toBe(0);
    expect(res2.report.skipped).toBe(3);
  });

  it("skips upload when local mtime changes but content MD5 is unchanged", async () => {
    const h = createHarness();
    h.vault.setFile("note.md", "unchanged content", 1_700_000_000_000);
    await h.engine.runSync();
    expect(h.remote.uploadCount).toBe(1);

    // Touch mtime without changing content
    h.vault.setFile("note.md", "unchanged content", 1_700_000_090_000);
    const res = await h.engine.runSync();
    expect(res.report.uploaded).toBe(0);
    expect(res.report.skipped).toBe(1);
    expect(h.remote.uploadCount).toBe(1);
  });

  it("propagates deletes and preserves edits on delete-vs-edit", async () => {
    const h = createHarness();
    h.vault.setFile("del-local.md", "bye local", 1_700_000_000_000);
    h.vault.setFile("del-remote.md", "bye remote", 1_700_000_000_000);
    h.vault.setFile("keep-edit.md", "v1", 1_700_000_000_000);
    await h.engine.runSync();

    // Delete locally -> should delete remote
    await h.vault.remove("del-local.md");
    // Delete remotely -> should delete local
    h.remote.files.delete("/apps/obsync/del-remote.md");
    // Delete remotely AND edit locally -> should re-upload to preserve edit
    h.remote.files.delete("/apps/obsync/keep-edit.md");
    h.vault.setFile("keep-edit.md", "v2 edited", 1_700_000_050_000);

    const res = await h.engine.runSync();
    expect(res.report.deletedRemote).toBe(1);
    expect(res.report.deletedLocal).toBe(1);
    expect(res.report.uploaded).toBe(1);
    expect(h.remote.files.has("/apps/obsync/del-local.md")).toBe(false);
    expect(h.vault.files.has("del-remote.md")).toBe(false);
    expect(h.remote.getText("/apps/obsync/keep-edit.md")).toBe("v2 edited");
  });

  it("resolves conflicts according to all 4 strategies", async () => {
    // 1. keep_both
    const hBoth = createHarness({ conflictStrategy: "keep_both" });
    hBoth.vault.setFile("doc.md", "v1", 1_700_000_000_000);
    await hBoth.engine.runSync();
    hBoth.vault.setFile("doc.md", "local v2", 1_700_000_100_000);
    hBoth.remote.setFile("/apps/obsync/doc.md", "remote v2", 1_700_000_200);
    const resBoth = await hBoth.engine.runSync();
    expect(resBoth.report.conflicts).toBe(1);
    expect(hBoth.vault.getText("doc.md")).toBe("remote v2");
    const conflictKey = Array.from(hBoth.vault.files.keys()).find((k) =>
      k.includes(".conflict-")
    );
    expect(conflictKey).toBeTruthy();
    expect(hBoth.vault.getText(conflictKey!)).toBe("local v2");
    expect(hBoth.remote.getText(toRemotePath("/apps/obsync", conflictKey!))).toBe(
      "local v2"
    );

    // 2. local_wins
    const hLocal = createHarness({ conflictStrategy: "local_wins" });
    hLocal.vault.setFile("doc.md", "v1", 1_700_000_000_000);
    await hLocal.engine.runSync();
    hLocal.vault.setFile("doc.md", "local v2", 1_700_000_100_000);
    hLocal.remote.setFile("/apps/obsync/doc.md", "remote v2", 1_700_000_200);
    await hLocal.engine.runSync();
    expect(hLocal.remote.getText("/apps/obsync/doc.md")).toBe("local v2");

    // 3. remote_wins
    const hRemote = createHarness({ conflictStrategy: "remote_wins" });
    hRemote.vault.setFile("doc.md", "v1", 1_700_000_000_000);
    await hRemote.engine.runSync();
    hRemote.vault.setFile("doc.md", "local v2", 1_700_000_300_000);
    hRemote.remote.setFile("/apps/obsync/doc.md", "remote v2", 1_700_000_200);
    await hRemote.engine.runSync();
    expect(hRemote.vault.getText("doc.md")).toBe("remote v2");

    // 4. newer_wins
    const hNewer = createHarness({ conflictStrategy: "newer_wins" });
    hNewer.vault.setFile("doc.md", "v1", 1_700_000_000_000);
    await hNewer.engine.runSync();
    hNewer.vault.setFile("doc.md", "local newer", 1_700_000_500_000);
    hNewer.remote.setFile("/apps/obsync/doc.md", "remote older", 1_700_000_200);
    await hNewer.engine.runSync();
    expect(hNewer.remote.getText("/apps/obsync/doc.md")).toBe("local newer");
  });

  it("respects upload_only and download_only modes", () => {
    const localFiles = new Map<string, LocalFileItem>([
      ["l.md", { path: "l.md", size: 5, mtime: 1000 }],
    ]);
    const remoteFiles = new Map<string, RemoteFileItem>([
      [
        "r.md",
        {
          fs_id: 1,
          path: "/apps/obsync/r.md",
          server_filename: "r.md",
          size: 5,
          server_mtime: 10,
          isdir: 0,
        },
      ],
    ]);

    const upPlan = planSync({
      localFiles,
      remoteFiles,
      prevState: {},
      direction: "upload_only",
      conflictStrategy: "keep_both",
    });
    expect(upPlan.find((p) => p.path === "l.md")?.action).toBe("upload");
    expect(upPlan.find((p) => p.path === "r.md")?.action).toBe("skip");

    const downPlan = planSync({
      localFiles,
      remoteFiles,
      prevState: {},
      direction: "download_only",
      conflictStrategy: "keep_both",
    });
    expect(downPlan.find((p) => p.path === "l.md")?.action).toBe("skip");
    expect(downPlan.find((p) => p.path === "r.md")?.action).toBe("download");
  });

  it("blocks destructive deletes above protection threshold and supports dry-run", async () => {
    const h = createHarness({ deleteProtectionPercent: 50 });
    for (let i = 0; i < 6; i++) {
      h.vault.setFile(`f${i}.md`, `content ${i}`, 1_700_000_000_000);
    }
    await h.engine.runSync();

    // Remove 5 of 6 local files (> 50% and >= 5)
    for (let i = 0; i < 5; i++) {
      await h.vault.remove(`f${i}.md`);
    }

    const dry = await h.engine.runSync({ dryRun: true });
    expect(dry.report.deletedRemote).toBe(5);
    expect(h.remote.files.size).toBe(6);

    const blocked = await h.engine.runSync();
    expect(blocked.deleteProtectionBlocked?.deleteCount).toBe(5);
    expect(h.remote.files.size).toBe(6);

    // Override with forceDelete
    const forced = await h.engine.runSync({ forceDelete: true });
    expect(forced.report.deletedRemote).toBe(5);
    expect(h.remote.files.size).toBe(1);

    const guard = evaluateDeleteProtection(blocked.plan, 6, 50);
    expect(guard.blocked).toBe(true);
  });

  it("auto-merges disjoint text edits under smart_merge without prompting", async () => {
    const h = createHarness({ conflictStrategy: "smart_merge" });
    h.vault.setFile("plan.md", "A\nB\nC\nD\nE", 1_700_000_000_000);
    await h.engine.runSync();

    h.vault.setFile("plan.md", "A local\nB\nC\nD\nE", 1_700_000_100_000);
    h.remote.setFile("/apps/obsync/plan.md", "A\nB\nC\nD\nE remote", 1_700_000_200);

    let prompted = false;
    const res = await h.engine.runSync({
      onResolveConflict: async () => {
        prompted = true;
        return { decision: "skip" };
      },
    });

    expect(prompted).toBe(false);
    expect(res.report.autoMerged).toBe(1);
    const expected = "A local\nB\nC\nD\nE remote";
    expect(h.vault.getText("plan.md")).toBe(expected);
    expect(h.remote.getText("/apps/obsync/plan.md")).toBe(expected);
    expect(await h.baseStore.get("plan.md")).toBe(expected);
  });

  it("handles overlapping conflicts with resolved, keep_both, skip, and silent mode", async () => {
    // 1. resolved via modal
    const h1 = createHarness({ conflictStrategy: "smart_merge" });
    h1.vault.setFile("note.md", "H\nold\nF", 1_700_000_000_000);
    await h1.engine.runSync();
    h1.vault.setFile("note.md", "H\nlocal\nF", 1_700_000_100_000);
    h1.remote.setFile("/apps/obsync/note.md", "H\nremote\nF", 1_700_000_200);

    const res1 = await h1.engine.runSync({
      onResolveConflict: async (ctx) => {
        expect(ctx.mergeResult.status).toBe("conflict");
        return { decision: "resolved", mergedText: "H\nmerged\nF" };
      },
    });
    expect(res1.report.manualMerged).toBe(1);
    expect(h1.vault.getText("note.md")).toBe("H\nmerged\nF");
    expect(h1.remote.getText("/apps/obsync/note.md")).toBe("H\nmerged\nF");
    expect(await h1.baseStore.get("note.md")).toBe("H\nmerged\nF");

    // 2. silent background sync skips safely without overwriting
    const h2 = createHarness({ conflictStrategy: "smart_merge" });
    h2.vault.setFile("note.md", "H\nold\nF", 1_700_000_000_000);
    await h2.engine.runSync();
    h2.vault.setFile("note.md", "H\nlocal\nF", 1_700_000_100_000);
    h2.remote.setFile("/apps/obsync/note.md", "H\nremote\nF", 1_700_000_200);

    const res2 = await h2.engine.runSync();
    expect(res2.report.unresolvedConflicts).toBe(1);
    expect(h2.vault.getText("note.md")).toBe("H\nlocal\nF");
    expect(h2.remote.getText("/apps/obsync/note.md")).toBe("H\nremote\nF");

    // 3. keep_both choice from modal
    const res3 = await h2.engine.runSync({
      onResolveConflict: async () => ({ decision: "keep_both" }),
    });
    expect(res3.report.conflicts).toBe(1);
    expect(h2.vault.getText("note.md")).toBe("H\nremote\nF");
    const conflictKey = Array.from(h2.vault.files.keys()).find((k) =>
      k.includes(".conflict-")
    );
    expect(conflictKey).toBeTruthy();

    // 4. binary file falls back to keep_both automatically
    const hBin = createHarness({ conflictStrategy: "smart_merge" });
    hBin.vault.setFile("img.png", "bin-v1", 1_700_000_000_000);
    await hBin.engine.runSync();
    hBin.vault.setFile("img.png", "bin-local", 1_700_000_100_000);
    hBin.remote.setFile("/apps/obsync/img.png", "bin-remote", 1_700_000_200);

    let binPrompted = false;
    const resBin = await hBin.engine.runSync({
      onResolveConflict: async () => {
        binPrompted = true;
        return { decision: "skip" };
      },
    });
    expect(binPrompted).toBe(false);
    expect(resBin.report.conflicts).toBe(1);
    expect(
      Array.from(hBin.vault.files.keys()).some((k) => k.includes(".conflict-"))
    ).toBe(true);
  });

  it("emits byte progress, transfer speeds, and live stats during sync", async () => {
    const h = createHarness();
    h.vault.setFile("up.md", "upload payload 1234", 1_700_000_000_000);
    h.remote.setFile("/apps/obsync/down.md", "download payload 5678", 1_700_000_010);

    const events: import("../src/types").SyncProgress[] = [];
    await h.engine.runSync({
      onProgress: (p) => events.push(p),
    });

    const uploadEvent = events.find((e) => e.direction === "upload");
    const downloadEvent = events.find((e) => e.direction === "download");
    const doneEvent = events[events.length - 1];

    expect(uploadEvent?.uploadedBytes).toBe(enc.encode("upload payload 1234").byteLength);
    expect((uploadEvent?.uploadSpeedBps ?? 0)).toBeGreaterThan(0);
    expect(downloadEvent?.downloadedBytes).toBe(enc.encode("download payload 5678").byteLength);
    expect((downloadEvent?.downloadSpeedBps ?? 0)).toBeGreaterThan(0);
    expect(doneEvent.phase).toBe("done");
    expect(doneEvent.transferredBytes).toBe(
      enc.encode("upload payload 1234").byteLength +
        enc.encode("download payload 5678").byteLength
    );
    expect(doneEvent.stats?.uploaded).toBe(1);
    expect(doneEvent.stats?.downloaded).toBe(1);
  });

  it("skips oversized local and remote files when maxFileSizeMB is configured", async () => {
    const maxBytes = 10;
    const h = createHarness({
      maxFileSizeMB: maxBytes / (1024 * 1024),
    });

    h.vault.setFile("small-up.md", "tiny", 1_700_000_000_000);
    h.vault.setFile("big-up.pptx", "x".repeat(50), 1_700_000_000_000);
    h.remote.setFile("/apps/obsync/small-down.md", "ok", 1_700_000_010);
    h.remote.setFile("/apps/obsync/big-down.pptx", "y".repeat(50), 1_700_000_010);

    const res = await h.engine.runSync();
    expect(res.report.uploaded).toBe(1);
    expect(res.report.downloaded).toBe(1);
    expect(res.report.skipped).toBe(2);
    expect(h.remote.files.has("/apps/obsync/small-up.md")).toBe(true);
    expect(h.remote.files.has("/apps/obsync/big-up.pptx")).toBe(false);
    expect(h.vault.files.has("small-down.md")).toBe(true);
    expect(h.vault.files.has("big-down.pptx")).toBe(false);
    // Ensure oversized remote file was not deleted either
    expect(h.remote.files.has("/apps/obsync/big-down.pptx")).toBe(true);
  });
});
