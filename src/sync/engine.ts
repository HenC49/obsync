import {
  BaiduPanClient,
  DownloadOptions,
  FileMetaEntry,
} from "../baidu/client";
import {
  FileRecord,
  PluginSettings,
  RemoteFileItem,
  SyncPlanItem,
  SyncProgress,
  SyncReport,
} from "../types";
import { md5 } from "../utils/md5";
import {
  buildConflictPath,
  fromRemotePath,
  normalizeRemoteRoot,
  shouldIgnorePath,
  toRemotePath,
} from "../utils/path";
import { BaseSnapshotStore } from "./base-store";
import {
  isMergeableTextFile,
  MergeResult,
  threeWayMerge,
} from "./merge";
import { evaluateDeleteProtection, planSync } from "./planner";
import { TransferMeter } from "./transfer-meter";
import { VaultStorage } from "./vault-adapter";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export type MergeResolution =
  | { decision: "resolved"; mergedText: string }
  | { decision: "keep_both" }
  | { decision: "skip" };

export interface ConflictMergeContext {
  path: string;
  localText: string;
  remoteText: string;
  baseText: string | null;
  localMtime: number;
  remoteMtime: number;
  mergeResult: MergeResult;
  conflictPath: string;
}

export type ConflictResolver = (
  ctx: ConflictMergeContext
) => Promise<MergeResolution>;

export interface SyncEngineOptions {
  vault: VaultStorage;
  client: BaiduPanClient;
  baseStore?: BaseSnapshotStore;
  getSettings: () => PluginSettings;
  getSyncState: () => Record<string, FileRecord>;
  saveState: (
    state: Record<string, FileRecord>,
    report?: SyncReport
  ) => Promise<void>;
  configDir: string;
  pluginId: string;
}

export interface RunSyncOptions {
  dryRun?: boolean;
  forceDelete?: boolean;
  onProgress?: (progress: SyncProgress) => void;
  onResolveConflict?: ConflictResolver;
}

export interface RunSyncResult {
  plan: SyncPlanItem[];
  report: SyncReport;
  deleteProtectionBlocked?: {
    deleteCount: number;
    percent: number;
  };
}

export class SyncEngine {
  private readonly vault: VaultStorage;
  private readonly client: BaiduPanClient;
  private readonly baseStore?: BaseSnapshotStore;
  private readonly getSettings: () => PluginSettings;
  private readonly getSyncState: () => Record<string, FileRecord>;
  private readonly saveState: (
    state: Record<string, FileRecord>,
    report?: SyncReport
  ) => Promise<void>;
  private readonly configDir: string;
  private readonly pluginId: string;

  private running = false;
  private cancelRequested = false;

  constructor(options: SyncEngineOptions) {
    this.vault = options.vault;
    this.client = options.client;
    this.baseStore = options.baseStore;
    this.getSettings = options.getSettings;
    this.getSyncState = options.getSyncState;
    this.saveState = options.saveState;
    this.configDir = options.configDir;
    this.pluginId = options.pluginId;
  }

  isSyncing(): boolean {
    return this.running;
  }

  cancel(): void {
    if (this.running) {
      this.cancelRequested = true;
    }
  }

  async runSync(options: RunSyncOptions = {}): Promise<RunSyncResult> {
    if (this.running) {
      throw new Error("已有同步任务正在进行中");
    }

    const {
      dryRun = false,
      forceDelete = false,
      onProgress,
      onResolveConflict,
    } = options;
    const settings = this.getSettings();
    const remoteBase = normalizeRemoteRoot(
      settings.remoteRootPath,
      settings.vaultSubfolder
    );
    const ignoreOptions = {
      ignorePatterns: settings.ignorePatterns,
      syncConfigDir: settings.syncConfigDir,
      configDir: this.configDir,
      pluginId: this.pluginId,
    };

    const startedAt = Date.now();
    const report: SyncReport = {
      startedAt,
      finishedAt: startedAt,
      dryRun,
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      autoMerged: 0,
      manualMerged: 0,
      unresolvedConflicts: 0,
      skipped: 0,
      errors: [],
      cancelled: false,
    };

    this.running = true;
    this.cancelRequested = false;
    const nextState: Record<string, FileRecord> = { ...this.getSyncState() };
    let stateMutated = false;

    const meter = new TransferMeter();
    let totalOps = 0;
    let completedOps = 0;

    const emitProgress = (
      phase: SyncProgress["phase"],
      current: number,
      total: number,
      message: string,
      direction?: "upload" | "download"
    ): void => {
      if (!onProgress) return;
      const snap = meter.getSnapshot();
      onProgress({
        phase,
        current,
        total,
        message,
        direction,
        ...snap,
        stats: {
          uploaded: report.uploaded,
          downloaded: report.downloaded,
          autoMerged: report.autoMerged,
          manualMerged: report.manualMerged,
          conflicts: report.conflicts,
          deletedLocal: report.deletedLocal,
          deletedRemote: report.deletedRemote,
          errors: report.errors.length,
        },
      });
    };

    const makeUploadChunkHandler =
      (relPath: string) =>
      (
        bytesDelta: number,
        startMs: number,
        endMs: number,
        rapid?: boolean
      ): void => {
        meter.recordTransfer({
          direction: "upload",
          bytes: bytesDelta,
          startMs,
          endMs,
          rapid,
        });
        emitProgress("syncing", completedOps, totalOps, relPath, "upload");
      };

    const downloadWithMeter = async (
      relPath: string,
      remote: RemoteFileItem,
      metaMap: Map<number, FileMetaEntry>
    ): Promise<Uint8Array> => {
      const startMs = Date.now();
      let chunkReported = false;
      const data = await this.downloadRemote(remote, metaMap, {
        expectedSize: remote.size,
        shouldCancel: () => this.cancelRequested,
        onChunkDownloaded: (bytesDelta, chunkStart, chunkEnd) => {
          chunkReported = true;
          meter.recordTransfer({
            direction: "download",
            bytes: bytesDelta,
            startMs: chunkStart,
            endMs: chunkEnd,
          });
          emitProgress("syncing", completedOps, totalOps, relPath, "download");
        },
      });
      if (!chunkReported) {
        meter.recordTransfer({
          direction: "download",
          bytes: data.byteLength,
          startMs,
          endMs: Date.now(),
        });
        emitProgress("syncing", completedOps, totalOps, relPath, "download");
      }
      return data;
    };

    // Serialize interactive conflict prompts so only one modal opens at a time
    let resolverChain: Promise<unknown> = Promise.resolve();
    const enqueueResolver = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = resolverChain.then(fn, fn);
      resolverChain = next.catch(() => undefined);
      return next;
    };

    const saveBaseIfText = async (
      relPath: string,
      bytes: Uint8Array
    ): Promise<void> => {
      if (!this.baseStore) return;
      if (isMergeableTextFile(relPath, bytes)) {
        await this.baseStore.set(relPath, bytes);
      }
    };

    const writeMergedAndUpload = async (
      relPath: string,
      remotePath: string,
      mergedText: string
    ): Promise<void> => {
      const mergedBytes = textEncoder.encode(mergedText);
      const nowMs = Date.now();
      await this.vault.writeBinary(relPath, mergedBytes, nowMs);
      const st = await this.vault.stat(relPath);
      const localMtime = st?.mtime ?? nowMs;
      const localMd5 = md5(mergedBytes);

      const uploaded = await this.client.uploadFile(
        remotePath,
        mergedBytes,
        localMtime / 1000,
        makeUploadChunkHandler(relPath)
      );

      await saveBaseIfText(relPath, mergedBytes);

      nextState[relPath] = {
        localMtime,
        localSize: st?.size ?? mergedBytes.byteLength,
        localMd5,
        remoteFsId: uploaded.fs_id,
        remoteMtime: uploaded.server_mtime * 1000,
        remoteSize: uploaded.size,
        remoteMd5: uploaded.md5 ?? localMd5,
        syncedAt: Date.now(),
      };
      stateMutated = true;
    };

    const executeKeepBoth = async (
      item: SyncPlanItem,
      remote: RemoteFileItem,
      localBytes: Uint8Array,
      localMtime: number,
      remoteBytes: Uint8Array
    ): Promise<void> => {
      const conflictPath = item.conflictPath ?? buildConflictPath(item.path);

      // 1. Save local version as conflict copy locally
      await this.vault.writeBinary(conflictPath, localBytes, localMtime);
      const conflictStat = await this.vault.stat(conflictPath);
      const localMd5 = md5(localBytes);

      // 2. Write remote version into the original path
      const remoteMtimeMs = remote.server_mtime * 1000;
      await this.vault.writeBinary(item.path, remoteBytes, remoteMtimeMs);
      const origStat = await this.vault.stat(item.path);
      const remoteLocalMd5 = md5(remoteBytes);

      // 3. Upload conflict copy to Baidu Netdisk so both devices see it
      const conflictRemotePath = toRemotePath(remoteBase, conflictPath);
      const uploadedConflict = await this.client.uploadFile(
        conflictRemotePath,
        localBytes,
        localMtime / 1000,
        makeUploadChunkHandler(conflictPath)
      );

      await saveBaseIfText(item.path, remoteBytes);
      await saveBaseIfText(conflictPath, localBytes);

      nextState[item.path] = {
        localMtime: origStat?.mtime ?? remoteMtimeMs,
        localSize: origStat?.size ?? remoteBytes.byteLength,
        localMd5: remoteLocalMd5,
        remoteFsId: remote.fs_id,
        remoteMtime: remoteMtimeMs,
        remoteSize: remote.size,
        remoteMd5: remote.md5 ?? remoteLocalMd5,
        syncedAt: Date.now(),
      };
      nextState[conflictPath] = {
        localMtime: conflictStat?.mtime ?? localMtime,
        localSize: conflictStat?.size ?? localBytes.byteLength,
        localMd5,
        remoteFsId: uploadedConflict.fs_id,
        remoteMtime: uploadedConflict.server_mtime * 1000,
        remoteSize: uploadedConflict.size,
        remoteMd5: uploadedConflict.md5 ?? localMd5,
        syncedAt: Date.now(),
      };
      stateMutated = true;
    };

    try {
      onProgress?.({
        phase: "scanning",
        current: 0,
        total: 2,
        message: "正在扫描本地仓库...",
      });
      const localFiles = await this.vault.listFiles(ignoreOptions);

      onProgress?.({
        phase: "scanning",
        current: 1,
        total: 2,
        message: "正在扫描百度网盘目录...",
      });
      const rawRemoteItems = await this.client.listAllFiles(remoteBase);
      const remoteFiles = new Map<string, RemoteFileItem>();
      for (const item of rawRemoteItems) {
        const rel = fromRemotePath(remoteBase, item.path);
        if (!rel || shouldIgnorePath(rel, ignoreOptions)) continue;
        remoteFiles.set(rel, item);
      }

      onProgress?.({
        phase: "planning",
        current: 0,
        total: 1,
        message: "正在计算三向同步计划...",
      });

      const rawPlan = planSync({
        localFiles,
        remoteFiles,
        prevState: nextState,
        direction: settings.syncDirection,
        conflictStrategy: settings.conflictStrategy,
        maxFileSizeBytes:
          settings.maxFileSizeMB > 0
            ? settings.maxFileSizeMB * 1024 * 1024
            : 0,
      });

      // Refine plan with MD5 verification for touched-mtime files and initial both-exist files
      const refinedPlan: SyncPlanItem[] = [];
      for (const item of rawPlan) {
        if (this.cancelRequested) {
          report.cancelled = true;
          break;
        }
        const prev = nextState[item.path];

        if (
          item.action === "upload" &&
          item.local &&
          prev &&
          item.local.size === prev.localSize &&
          prev.localMd5
        ) {
          try {
            const bytes = await this.vault.readBinary(item.path);
            const hash = md5(bytes);
            if (hash === prev.localMd5) {
              if (!dryRun) {
                nextState[item.path] = {
                  ...prev,
                  localMtime: item.local.mtime,
                  syncedAt: Date.now(),
                };
                await saveBaseIfText(item.path, bytes);
                stateMutated = true;
              }
              refinedPlan.push({
                ...item,
                action: "skip",
                reason: "内容 MD5 未变化（跳过上传）",
              });
              continue;
            }
          } catch {
            // Fall through to regular upload handling
          }
        }

        if (
          item.local &&
          item.remote &&
          !prev &&
          item.local.size === item.remote.size &&
          item.remote.md5 &&
          (item.action === "merge" ||
            item.action === "conflict_keep_both" ||
            item.action === "upload" ||
            item.action === "download")
        ) {
          try {
            const bytes = await this.vault.readBinary(item.path);
            const hash = md5(bytes);
            if (hash === item.remote.md5.toLowerCase()) {
              if (!dryRun) {
                nextState[item.path] = {
                  localMtime: item.local.mtime,
                  localSize: item.local.size,
                  localMd5: hash,
                  remoteFsId: item.remote.fs_id,
                  remoteMtime: item.remote.server_mtime * 1000,
                  remoteSize: item.remote.size,
                  remoteMd5: item.remote.md5,
                  syncedAt: Date.now(),
                };
                await saveBaseIfText(item.path, bytes);
                stateMutated = true;
              }
              refinedPlan.push({
                ...item,
                action: "skip",
                reason: "双端内容一致（已建立同步基线）",
              });
              continue;
            }
          } catch {
            // Keep planned conflict action if MD5 check fails
          }
        }

        refinedPlan.push(item);
      }

      // Prune stale tracking records where neither local nor remote exists
      if (!dryRun && !report.cancelled) {
        for (const trackedPath of Object.keys(nextState)) {
          if (!localFiles.has(trackedPath) && !remoteFiles.has(trackedPath)) {
            delete nextState[trackedPath];
            await this.baseStore?.remove(trackedPath);
            stateMutated = true;
          }
        }
      }

      report.skipped = refinedPlan.filter((i) => i.action === "skip").length;

      if (dryRun || report.cancelled) {
        for (const item of refinedPlan) {
          if (item.action === "upload") report.uploaded++;
          else if (item.action === "download") report.downloaded++;
          else if (item.action === "delete_local") report.deletedLocal++;
          else if (item.action === "delete_remote") report.deletedRemote++;
          else if (item.action === "conflict_keep_both" || item.action === "merge") {
            report.conflicts++;
          }
        }
        report.finishedAt = Date.now();
        return { plan: refinedPlan, report };
      }

      // Safety delete protection check
      if (!forceDelete) {
        const trackedCount = Object.keys(this.getSyncState()).length;
        const guard = evaluateDeleteProtection(
          refinedPlan,
          trackedCount,
          settings.deleteProtectionPercent
        );
        if (guard.blocked) {
          report.finishedAt = Date.now();
          if (stateMutated) {
            await this.saveState(nextState);
          }
          return {
            plan: refinedPlan,
            report,
            deleteProtectionBlocked: {
              deleteCount: guard.deleteCount,
              percent: guard.percent,
            },
          };
        }
      }

      const transferItems = refinedPlan.filter(
        (i) =>
          i.action === "upload" ||
          i.action === "download" ||
          i.action === "conflict_keep_both" ||
          i.action === "merge" ||
          i.action === "delete_local"
      );
      const remoteDeleteItems = refinedPlan.filter(
        (i) => i.action === "delete_remote" && i.remote
      );

      // Batch fetch dlinks for all downloads & conflicts/merges
      const downloadFsIds: number[] = [];
      for (const item of transferItems) {
        if (
          (item.action === "download" ||
            item.action === "conflict_keep_both" ||
            item.action === "merge") &&
          item.remote?.fs_id
        ) {
          downloadFsIds.push(item.remote.fs_id);
        }
      }

      let metaMap = new Map<number, FileMetaEntry>();
      if (downloadFsIds.length > 0) {
        metaMap = await this.client.getFileMetas(downloadFsIds);
      }

      let totalPlannedBytes = 0;
      for (const item of transferItems) {
        if (item.action === "upload") {
          totalPlannedBytes += item.local?.size ?? 0;
        } else if (item.action === "download") {
          totalPlannedBytes += item.remote?.size ?? 0;
        } else if (item.action === "conflict_keep_both" || item.action === "merge") {
          totalPlannedBytes += (item.local?.size ?? 0) + (item.remote?.size ?? 0);
        }
      }
      meter.setTotalBytes(totalPlannedBytes);

      totalOps = transferItems.length + remoteDeleteItems.length;
      completedOps = 0;
      emitProgress("syncing", 0, totalOps, "准备开始传输...");
      const concurrency = Math.max(
        1,
        Math.min(5, Math.floor(settings.concurrency || 2))
      );

      const executeTransfer = async (item: SyncPlanItem): Promise<void> => {
        if (this.cancelRequested) {
          report.cancelled = true;
          return;
        }

        const remotePath = toRemotePath(remoteBase, item.path);

        try {
          if (item.action === "upload") {
            const bytes = await this.vault.readBinary(item.path);
            const statBefore = await this.vault.stat(item.path);
            const localMtime =
              statBefore?.mtime ?? item.local?.mtime ?? Date.now();
            const localMd5 = md5(bytes);
            const uploaded = await this.client.uploadFile(
              remotePath,
              bytes,
              localMtime / 1000,
              makeUploadChunkHandler(item.path)
            );
            await saveBaseIfText(item.path, bytes);
            nextState[item.path] = {
              localMtime,
              localSize: bytes.byteLength,
              localMd5,
              remoteFsId: uploaded.fs_id,
              remoteMtime: uploaded.server_mtime * 1000,
              remoteSize: uploaded.size,
              remoteMd5: uploaded.md5 ?? localMd5,
              syncedAt: Date.now(),
            };
            stateMutated = true;
            report.uploaded++;
          } else if (item.action === "download" && item.remote) {
            const data = await downloadWithMeter(item.path, item.remote, metaMap);
            const remoteMtimeMs = item.remote.server_mtime * 1000;
            await this.vault.writeBinary(item.path, data, remoteMtimeMs);
            await saveBaseIfText(item.path, data);
            const st = await this.vault.stat(item.path);
            const localMd5 = md5(data);
            nextState[item.path] = {
              localMtime: st?.mtime ?? remoteMtimeMs,
              localSize: st?.size ?? data.byteLength,
              localMd5,
              remoteFsId: item.remote.fs_id,
              remoteMtime: remoteMtimeMs,
              remoteSize: item.remote.size,
              remoteMd5: item.remote.md5 ?? localMd5,
              syncedAt: Date.now(),
            };
            stateMutated = true;
            report.downloaded++;
          } else if (item.action === "conflict_keep_both" && item.remote) {
            const localBytes = await this.vault.readBinary(item.path);
            const localStat = await this.vault.stat(item.path);
            const remoteBytes = await downloadWithMeter(item.path, item.remote, metaMap);
            await executeKeepBoth(
              item,
              item.remote,
              localBytes,
              localStat?.mtime ?? Date.now(),
              remoteBytes
            );
            report.conflicts++;
          } else if (item.action === "merge" && item.remote) {
            const localBytes = await this.vault.readBinary(item.path);
            const localStat = await this.vault.stat(item.path);
            const localMtime =
              localStat?.mtime ?? item.local?.mtime ?? Date.now();
            const remoteBytes = await downloadWithMeter(item.path, item.remote, metaMap);
            const remoteMtimeMs = item.remote.server_mtime * 1000;

            const localMd5 = md5(localBytes);
            const remoteMd5 = md5(remoteBytes);
            if (localMd5 === remoteMd5) {
              await saveBaseIfText(item.path, localBytes);
              nextState[item.path] = {
                localMtime,
                localSize: localStat?.size ?? localBytes.byteLength,
                localMd5,
                remoteFsId: item.remote.fs_id,
                remoteMtime: remoteMtimeMs,
                remoteSize: item.remote.size,
                remoteMd5: item.remote.md5 ?? remoteMd5,
                syncedAt: Date.now(),
              };
              stateMutated = true;
              report.skipped++;
              return;
            }

            // Binary or oversized files safely fall back to keep_both
            if (
              !isMergeableTextFile(item.path, localBytes) ||
              !isMergeableTextFile(item.path, remoteBytes)
            ) {
              await executeKeepBoth(
                item,
                item.remote,
                localBytes,
                localMtime,
                remoteBytes
              );
              report.conflicts++;
              return;
            }

            const localText = textDecoder.decode(localBytes);
            const remoteText = textDecoder.decode(remoteBytes);
            const baseText = (await this.baseStore?.get(item.path)) ?? null;
            const mergeResult = threeWayMerge(baseText, localText, remoteText);

            if (mergeResult.status === "auto_merged") {
              await writeMergedAndUpload(
                item.path,
                remotePath,
                mergeResult.mergedText
              );
              report.autoMerged++;
              return;
            }

            if (!onResolveConflict) {
              report.unresolvedConflicts++;
              report.skipped++;
              return;
            }

            const conflictPath =
              item.conflictPath ?? buildConflictPath(item.path);
            const resolution = await enqueueResolver(() =>
              onResolveConflict({
                path: item.path,
                localText,
                remoteText,
                baseText,
                localMtime,
                remoteMtime: remoteMtimeMs,
                mergeResult,
                conflictPath,
              })
            );

            if (resolution.decision === "resolved") {
              await writeMergedAndUpload(
                item.path,
                remotePath,
                resolution.mergedText
              );
              report.manualMerged++;
            } else if (resolution.decision === "keep_both") {
              await executeKeepBoth(
                { ...item, conflictPath },
                item.remote,
                localBytes,
                localMtime,
                remoteBytes
              );
              report.conflicts++;
            } else {
              report.unresolvedConflicts++;
              report.skipped++;
            }
          } else if (item.action === "delete_local") {
            await this.vault.remove(item.path);
            await this.baseStore?.remove(item.path);
            delete nextState[item.path];
            stateMutated = true;
            report.deletedLocal++;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.errors.push(`${item.path}: ${message}`);
        } finally {
          completedOps++;
          emitProgress("syncing", completedOps, totalOps, item.path);
        }
      };

      // Bounded concurrency worker pool
      let cursor = 0;
      const workerCount = Math.min(concurrency, transferItems.length);
      const workers: Promise<void>[] = [];
      for (let i = 0; i < workerCount; i++) {
        workers.push(
          (async () => {
            while (cursor < transferItems.length) {
              if (this.cancelRequested) {
                report.cancelled = true;
                return;
              }
              const idx = cursor++;
              const item = transferItems[idx];
              if (item) {
                await executeTransfer(item);
              }
            }
          })()
        );
      }
      await Promise.all(workers);

      // Batch delete remote files if not cancelled
      if (!this.cancelRequested && remoteDeleteItems.length > 0) {
        emitProgress(
          "deleting",
          completedOps,
          totalOps,
          `正在删除 ${remoteDeleteItems.length} 个云端文件...`
        );
        const remotePaths = remoteDeleteItems.map((i) => i.remote!.path);
        try {
          await this.client.deleteRemotePaths(remotePaths);
          for (const item of remoteDeleteItems) {
            delete nextState[item.path];
            await this.baseStore?.remove(item.path);
            report.deletedRemote++;
          }
          stateMutated = true;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.errors.push(`批量删除云端文件失败: ${message}`);
        }
        completedOps += remoteDeleteItems.length;
      } else if (this.cancelRequested) {
        report.cancelled = true;
      }

      report.finishedAt = Date.now();
      emitProgress(
        "done",
        totalOps,
        totalOps,
        report.cancelled ? "同步已取消" : "同步完成"
      );

      await this.saveState(nextState, report);
      stateMutated = false;

      return { plan: refinedPlan, report };
    } finally {
      if (stateMutated) {
        try {
          await this.saveState(nextState);
        } catch {
          // Best-effort state persistence on error
        }
      }
      this.running = false;
      this.cancelRequested = false;
    }
  }

  private async downloadRemote(
    remote: RemoteFileItem,
    metaMap: Map<number, FileMetaEntry>,
    options: DownloadOptions = {}
  ): Promise<Uint8Array> {
    const refreshDlink = async (): Promise<string | null> => {
      const refreshed = await this.client.getFileMetas([remote.fs_id]);
      const freshEntry = refreshed.get(remote.fs_id);
      if (freshEntry) {
        metaMap.set(remote.fs_id, freshEntry);
      }
      return freshEntry?.dlink ?? null;
    };

    const optsWithRefresh: DownloadOptions = {
      ...options,
      refreshDlink: options.refreshDlink ?? refreshDlink,
    };

    const meta = metaMap.get(remote.fs_id);
    if (meta?.dlink) {
      return this.client.downloadByDlink(meta.dlink, optsWithRefresh);
    }
    return this.client.downloadFile(remote.fs_id, optsWithRefresh);
  }
}
