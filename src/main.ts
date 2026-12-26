import { Notice, Plugin } from "obsidian";
import { BaiduAuthClient } from "./baidu/auth";
import { BaiduPanClient } from "./baidu/client";
import { ObsidianHttpClient } from "./baidu/http";
import { BaseSnapshotStore } from "./sync/base-store";
import { SyncEngine } from "./sync/engine";
import { ObsidianVaultStorage } from "./sync/vault-adapter";
import {
  DEFAULT_SETTINGS,
  FileRecord,
  PersistedData,
  PluginSettings,
  SyncLogEntry,
  SyncProgress,
  SyncReport,
  TokenResponse,
} from "./types";
import {
  formatBytes,
  formatEta,
  formatSpeed,
  formatTimestamp,
} from "./utils/path";
import { openConflictMergeModal } from "./ui/conflict-merge-modal";
import { BaiduSyncSettingTab } from "./ui/settings-tab";
import { SyncLogModal, SyncPreviewModal } from "./ui/sync-preview-modal";
import { SyncProgressModal } from "./ui/sync-progress-modal";

const MAX_LOG_ENTRIES = 50;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000; // 5 minutes before expiry
const PROGRESS_NOTICE_INTERVAL_MS = 150;

export default class ObsyncBaiduPanPlugin extends Plugin {
  public override settings: PluginSettings = { ...DEFAULT_SETTINGS };
  public authClient!: BaiduAuthClient;
  public panClient!: BaiduPanClient;

  private syncState: Record<string, FileRecord> = {};
  private syncLogs: SyncLogEntry[] = [];
  private baseStore!: BaseSnapshotStore;
  private engine!: SyncEngine;
  private ribbonIconEl: HTMLElement | null = null;
  private statusBarEl: HTMLElement | null = null;
  private autoSyncTimerId: number | null = null;
  private startupTimerId: number | null = null;
  private refreshInFlight: Promise<string | null> | null = null;
  private latestProgress: SyncProgress | null = null;
  private progressNotice: Notice | null = null;
  private lastNoticeUpdateAt = 0;
  private lastNoticePhase: SyncProgress["phase"] | null = null;
  private progressModal: SyncProgressModal | null = null;

  override async onload(): Promise<void> {
    await this.loadPersistedData();

    const http = new ObsidianHttpClient();
    this.authClient = new BaiduAuthClient(http);
    this.panClient = new BaiduPanClient({
      http,
      getAccessToken: () => this.ensureValidAccessToken(),
      onAuthExpired: () => this.tryRefreshAccessToken(),
    });

    const vault = new ObsidianVaultStorage(this.app);
    this.baseStore = new BaseSnapshotStore(
      vault,
      this.app.vault.configDir,
      this.manifest.id
    );
    this.engine = new SyncEngine({
      vault,
      client: this.panClient,
      baseStore: this.baseStore,
      getSettings: () => this.settings,
      getSyncState: () => this.syncState,
      saveState: async (state, report) => {
        this.syncState = state;
        if (report) {
          this.recordReport(report);
        }
        await this.savePersistedData();
      },
      configDir: this.app.vault.configDir,
      pluginId: this.manifest.id,
    });

    this.ribbonIconEl = this.addRibbonIcon(
      "cloud-upload",
      "同步到百度网盘",
      () => {
        if (this.engine.isSyncing()) {
          this.openProgressModal();
        } else {
          void this.runSyncNow();
        }
      }
    );

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("obsync-status-bar");
    this.statusBarEl.addEventListener("click", () => {
      if (this.engine.isSyncing()) {
        this.openProgressModal();
      } else {
        this.openSyncLog();
      }
    });
    this.updateStatusBarIdle();

    this.addCommand({
      id: "sync-now",
      name: "立即同步到百度网盘",
      callback: () => {
        void this.runSyncNow();
      },
    });

    this.addCommand({
      id: "preview-sync",
      name: "预览同步变更",
      callback: () => {
        void this.previewSync();
      },
    });

    this.addCommand({
      id: "cancel-sync",
      name: "取消当前同步",
      callback: () => {
        if (this.engine.isSyncing()) {
          this.engine.cancel();
          new Notice("已请求取消当前同步");
        } else {
          new Notice("当前没有正在进行的同步任务");
        }
      },
    });

    this.addCommand({
      id: "open-sync-log",
      name: "查看同步历史日志",
      callback: () => {
        this.openSyncLog();
      },
    });

    this.addCommand({
      id: "show-sync-progress",
      name: "查看当前同步进度",
      callback: () => {
        if (this.engine.isSyncing() || this.latestProgress) {
          this.openProgressModal();
        } else {
          new Notice("当前没有正在进行的同步任务");
        }
      },
    });

    this.addSettingTab(new BaiduSyncSettingTab(this.app, this));

    this.setupAutoSync();

    this.app.workspace.onLayoutReady(() => {
      if (this.settings.syncOnStartup && this.settings.accessToken) {
        this.startupTimerId = window.setTimeout(() => {
          this.startupTimerId = null;
          void this.runSyncNow({ silent: true });
        }, 3000);
      }
    });
  }

  override onunload(): void {
    this.clearTimers();
    this.dismissProgressNotice();
    if (this.engine?.isSyncing()) {
      this.engine.cancel();
    }
  }

  private clearTimers(): void {
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
    if (this.startupTimerId !== null) {
      window.clearTimeout(this.startupTimerId);
      this.startupTimerId = null;
    }
  }

  public setupAutoSync(): void {
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }

    if (!this.settings.autoSyncEnabled) {
      return;
    }

    const minutes = Math.max(1, Math.floor(this.settings.autoSyncIntervalMinutes || 15));
    const intervalMs = minutes * 60 * 1000;
    this.autoSyncTimerId = window.setInterval(() => {
      if (this.settings.accessToken && !this.engine.isSyncing()) {
        void this.runSyncNow({ silent: true });
      }
    }, intervalMs);
    this.registerInterval(this.autoSyncTimerId);
  }

  public async loadPersistedData(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PersistedData> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(raw?.settings ?? {}),
      ignorePatterns: Array.isArray(raw?.settings?.ignorePatterns)
        ? raw!.settings!.ignorePatterns
        : [...DEFAULT_SETTINGS.ignorePatterns],
    };
    this.syncState = raw?.syncState ?? {};
    this.syncLogs = Array.isArray(raw?.syncLogs) ? raw!.syncLogs : [];
  }

  public async savePersistedData(): Promise<void> {
    const payload: PersistedData = {
      settings: this.settings,
      syncState: this.syncState,
      syncLogs: this.syncLogs.slice(0, MAX_LOG_ENTRIES),
    };
    await this.saveData(payload);
  }

  public async applyTokenResponse(token: TokenResponse): Promise<void> {
    this.settings.accessToken = token.access_token;
    if (token.refresh_token) {
      this.settings.refreshToken = token.refresh_token;
    }
    this.settings.tokenExpiresAt = Date.now() + token.expires_in * 1000;
    await this.savePersistedData();
  }

  public async refreshTokenNow(): Promise<boolean> {
    const refreshed = await this.tryRefreshAccessToken();
    return Boolean(refreshed);
  }

  private async ensureValidAccessToken(): Promise<string> {
    if (!this.settings.accessToken) {
      return "";
    }
    const expiresAt = this.settings.tokenExpiresAt;
    if (
      expiresAt > 0 &&
      Date.now() + TOKEN_REFRESH_MARGIN_MS >= expiresAt &&
      this.settings.refreshToken
    ) {
      const refreshed = await this.tryRefreshAccessToken();
      if (refreshed) return refreshed;
    }
    return this.settings.accessToken;
  }

  private async tryRefreshAccessToken(): Promise<string | null> {
    if (
      !this.settings.refreshToken ||
      !this.settings.appKey ||
      !this.settings.secretKey
    ) {
      return null;
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      try {
        const token = await this.authClient.refreshAccessToken(
          this.settings.appKey,
          this.settings.secretKey,
          this.settings.refreshToken
        );
        await this.applyTokenResponse(token);
        return token.access_token;
      } catch {
        return null;
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  public async previewSync(): Promise<void> {
    if (!this.ensureAuthorized()) return;
    if (this.engine.isSyncing()) {
      new Notice("已有同步任务正在进行中");
      return;
    }

    this.setSyncingUi(true, "正在预览...");
    try {
      const res = await this.engine.runSync({
        dryRun: true,
        onProgress: (p) => this.handleProgress(p),
      });
      this.updateStatusBarIdle();
      new SyncPreviewModal(this.app, {
        plan: res.plan,
        onConfirm: async (forceDelete) => {
          await this.runSyncNow({ forceDelete });
        },
      }).open();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBarError(msg);
      new Notice(`预览同步失败: ${msg}`);
    } finally {
      this.setSyncingUi(false);
    }
  }

  public async runSyncNow(
    options: { silent?: boolean; forceDelete?: boolean } = {}
  ): Promise<void> {
    if (!this.ensureAuthorized(options.silent)) return;
    if (this.engine.isSyncing()) {
      if (!options.silent) new Notice("已有同步任务正在进行中");
      return;
    }

    this.setSyncingUi(true, "同步中...");
    this.latestProgress = {
      phase: "scanning",
      current: 0,
      total: 2,
      message: "正在准备同步...",
    };
    if (!options.silent) {
      this.showProgressNotice("百度网盘: 正在准备同步...");
      if (this.settings.showProgressModalOnManualSync) {
        this.openProgressModal();
      }
    }
    try {
      const res = await this.engine.runSync({
        forceDelete: options.forceDelete,
        onProgress: (p) => this.handleProgress(p),
        onResolveConflict: options.silent
          ? undefined
          : (ctx) => openConflictMergeModal(this.app, ctx),
      });

      if (res.deleteProtectionBlocked) {
        const { deleteCount, percent } = res.deleteProtectionBlocked;
        this.pushLog({
          timestamp: res.report.startedAt,
          durationMs: res.report.finishedAt - res.report.startedAt,
          dryRun: false,
          direction: this.settings.syncDirection,
          uploaded: 0,
          downloaded: 0,
          deletedLocal: 0,
          deletedRemote: 0,
          conflicts: 0,
          skipped: res.report.skipped,
          errors: [],
          blockedReason: `删除保护已拦截：计划删除 ${deleteCount} 个文件 (${percent}%)`,
        });
        await this.savePersistedData();
        this.updateStatusBarIdle();
        this.progressModal?.markFinished("删除保护已拦截，请查看预览弹窗", true);
        this.dismissProgressNotice();
        new Notice(
          `删除保护已拦截（计划删除 ${deleteCount} 个文件，占比 ${percent}%），请在预览弹窗中确认。`
        );
        new SyncPreviewModal(this.app, {
          plan: res.plan,
          blockedInfo: res.deleteProtectionBlocked,
          onConfirm: async (forceDelete) => {
            await this.runSyncNow({ forceDelete });
          },
        }).open();
        return;
      }

      const summary = this.formatReportSummary(res.report);
      this.updateStatusBarIdle();
      this.dismissProgressNotice();

      if (res.report.errors.length > 0) {
        this.setStatusBarError(`${res.report.errors.length} 个错误`);
        this.progressModal?.markFinished(`同步完成（有错误）：${summary}`, true);
        if (!options.silent) {
          new Notice(`百度网盘同步完成（有错误）：${summary}`);
        }
      } else if (res.report.unresolvedConflicts > 0 && options.silent) {
        this.progressModal?.markFinished(`待合并冲突：${res.report.unresolvedConflicts} 个`, true);
        new Notice(
          `百度网盘后台同步发现 ${res.report.unresolvedConflicts} 个文件存在行级冲突，请点击同步按钮手动合并。`
        );
      } else if (res.report.cancelled) {
        this.progressModal?.markFinished(`同步已取消：${summary}`, false);
        if (!options.silent) {
          new Notice(`百度网盘同步已取消：${summary}`);
        }
      } else {
        this.progressModal?.markFinished(`同步完成：${summary}`, false);
        if (!options.silent) {
          new Notice(`百度网盘同步完成：${summary}`);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBarError(msg);
      this.dismissProgressNotice();
      this.progressModal?.markFinished(`同步失败：${msg}`, true);
      this.pushLog({
        timestamp: Date.now(),
        durationMs: 0,
        dryRun: false,
        direction: this.settings.syncDirection,
        uploaded: 0,
        downloaded: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        conflicts: 0,
        skipped: 0,
        errors: [msg],
      });
      await this.savePersistedData();
      if (!options.silent) {
        new Notice(`百度网盘同步失败: ${msg}`);
      }
    } finally {
      this.dismissProgressNotice();
      this.setSyncingUi(false);
    }
  }

  public openSyncLog(): void {
    new SyncLogModal(this.app, this.syncLogs).open();
  }

  public openProgressModal(): void {
    if (this.progressModal) {
      if (this.latestProgress) {
        this.progressModal.update(this.latestProgress, this.engine.isSyncing());
      }
      return;
    }
    const modal = new SyncProgressModal(this.app, {
      getLatestProgress: () => this.latestProgress,
      isSyncing: () => this.engine.isSyncing(),
      onCancel: () => {
        if (this.engine.isSyncing()) {
          this.engine.cancel();
          new Notice("已请求取消当前同步");
        }
      },
      onOpenLogs: () => this.openSyncLog(),
    });
    const origOnClose = modal.onClose.bind(modal);
    modal.onClose = () => {
      origOnClose();
      if (this.progressModal === modal) {
        this.progressModal = null;
      }
    };
    this.progressModal = modal;
    modal.open();
  }

  private showProgressNotice(message: string): void {
    this.dismissProgressNotice();
    this.progressNotice = new Notice(message, 0);
    this.lastNoticeUpdateAt = Date.now();
    this.lastNoticePhase = "scanning";
  }

  private dismissProgressNotice(): void {
    if (this.progressNotice) {
      this.progressNotice.hide();
      this.progressNotice = null;
      this.lastNoticePhase = null;
    }
  }

  private formatNoticeProgress(progress: SyncProgress): string {
    if (progress.phase !== "syncing") {
      return `百度网盘: ${progress.message}`;
    }

    const totalBytes = progress.totalBytes ?? 0;
    const transferredBytes = progress.transferredBytes ?? 0;
    const lines: string[] = [];

    const pct =
      totalBytes > 0
        ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
        : progress.total > 0
          ? Math.min(100, Math.round((progress.current / progress.total) * 100))
          : 0;
    lines.push(`百度网盘同步中 (${progress.current}/${progress.total}) ${pct}%`);

    const transferParts: string[] = [];
    if (totalBytes > 0) {
      transferParts.push(`${formatBytes(transferredBytes)} / ${formatBytes(totalBytes)}`);
    }
    const up = formatSpeed(progress.uploadSpeedBps ?? 0);
    const down = formatSpeed(progress.downloadSpeedBps ?? 0);
    if (up) transferParts.push(`↑ ${up}`);
    if (down) transferParts.push(`↓ ${down}`);
    const eta = formatEta(progress.etaSeconds);
    if (eta) transferParts.push(`剩余 ${eta}`);
    if (transferParts.length > 0) {
      lines.push(transferParts.join(" · "));
    }

    if (progress.message) {
      const msg =
        progress.message.length > 36
          ? `...${progress.message.slice(-33)}`
          : progress.message;
      lines.push(msg);
    }

    return lines.join("\n");
  }

  public async resetSyncState(): Promise<void> {
    await this.baseStore.clearAll(Object.keys(this.syncState));
    this.syncState = {};
    this.panClient.clearDirCache();
    await this.savePersistedData();
  }

  private ensureAuthorized(silent = false): boolean {
    if (!this.settings.accessToken) {
      if (!silent) {
        new Notice("请先在 Obsync 设置中完成百度网盘授权");
      }
      return false;
    }
    return true;
  }

  private formatReportSummary(report: SyncReport): string {
    const parts: string[] = [];
    if (report.uploaded) parts.push(`上传 ${report.uploaded}`);
    if (report.downloaded) parts.push(`下载 ${report.downloaded}`);
    if (report.autoMerged) parts.push(`自动合并 ${report.autoMerged}`);
    if (report.manualMerged) parts.push(`手动合并 ${report.manualMerged}`);
    if (report.conflicts) parts.push(`保留双份 ${report.conflicts}`);
    if (report.unresolvedConflicts) {
      parts.push(`待合并 ${report.unresolvedConflicts}`);
    }
    if (report.deletedLocal) parts.push(`删本地 ${report.deletedLocal}`);
    if (report.deletedRemote) parts.push(`删云端 ${report.deletedRemote}`);
    if (report.errors.length) parts.push(`错误 ${report.errors.length}`);
    return parts.length > 0 ? parts.join("，") : "无变更";
  }

  private recordReport(report: SyncReport): void {
    const summary = this.formatReportSummary(report);
    if (!report.dryRun) {
      this.settings.lastSyncAt = report.finishedAt;
      this.settings.lastSyncSummary = summary;
    }
    this.pushLog({
      timestamp: report.startedAt,
      durationMs: Math.max(0, report.finishedAt - report.startedAt),
      dryRun: report.dryRun,
      direction: this.settings.syncDirection,
      uploaded: report.uploaded,
      downloaded: report.downloaded,
      deletedLocal: report.deletedLocal,
      deletedRemote: report.deletedRemote,
      conflicts: report.conflicts,
      autoMerged: report.autoMerged,
      manualMerged: report.manualMerged,
      unresolvedConflicts: report.unresolvedConflicts,
      skipped: report.skipped,
      errors: [...report.errors],
      cancelled: report.cancelled,
    });
  }

  private pushLog(entry: SyncLogEntry): void {
    this.syncLogs.unshift(entry);
    if (this.syncLogs.length > MAX_LOG_ENTRIES) {
      this.syncLogs = this.syncLogs.slice(0, MAX_LOG_ENTRIES);
    }
  }

  private handleProgress(progress: SyncProgress): void {
    this.latestProgress = progress;

    if (this.statusBarEl) {
      if (progress.phase === "syncing" && progress.total > 0) {
        const speed = formatSpeed(progress.overallSpeedBps ?? 0);
        const speedSuffix = speed ? ` · ${speed}` : "";
        this.statusBarEl.setText(
          `百度网盘同步中 (${progress.current}/${progress.total}${speedSuffix})`
        );
      } else {
        this.statusBarEl.setText(`百度网盘: ${progress.message}`);
      }
    }

    if (this.progressNotice) {
      const now = Date.now();
      const phaseChanged = progress.phase !== this.lastNoticePhase;
      const done = progress.phase === "done";
      if (
        phaseChanged ||
        done ||
        now - this.lastNoticeUpdateAt >= PROGRESS_NOTICE_INTERVAL_MS
      ) {
        this.progressNotice.setMessage(this.formatNoticeProgress(progress));
        this.lastNoticeUpdateAt = now;
        this.lastNoticePhase = progress.phase;
      }
    }

    this.progressModal?.update(progress, this.engine.isSyncing());
  }

  private setSyncingUi(active: boolean, text?: string): void {
    if (this.ribbonIconEl) {
      this.ribbonIconEl.toggleClass("obsync-spinning", active);
      this.ribbonIconEl.setAttr(
        "aria-label",
        active ? "查看百度网盘同步进度" : "同步到百度网盘"
      );
    }
    if (this.statusBarEl && text) {
      this.statusBarEl.setText(`百度网盘: ${text}`);
    }
  }

  private updateStatusBarIdle(): void {
    if (!this.statusBarEl) return;
    if (!this.settings.accessToken) {
      this.statusBarEl.setText("百度网盘: 未授权");
      return;
    }
    if (this.settings.lastSyncAt) {
      const timeStr = formatTimestamp(this.settings.lastSyncAt).slice(11, 16);
      this.statusBarEl.setText(`百度网盘: ${timeStr} 已同步`);
    } else {
      this.statusBarEl.setText("百度网盘: 就绪");
    }
  }

  private setStatusBarError(msg: string): void {
    if (!this.statusBarEl) return;
    const short = msg.length > 18 ? `${msg.slice(0, 18)}...` : msg;
    this.statusBarEl.setText(`百度网盘: 错误 (${short})`);
  }
}
