import { App, Modal, Setting } from "obsidian";
import { SyncProgress } from "../types";
import { formatBytes, formatEta, formatSpeed } from "../utils/path";

export interface SyncProgressModalOptions {
  getLatestProgress: () => SyncProgress | null;
  isSyncing: () => boolean;
  onCancel: () => void;
  onOpenLogs: () => void;
}

const PHASE_LABELS: Record<SyncProgress["phase"], string> = {
  scanning: "扫描中",
  planning: "比对计划",
  syncing: "传输中",
  deleting: "清理云端",
  done: "已完成",
};

export class SyncProgressModal extends Modal {
  private readonly getLatestProgress: () => SyncProgress | null;
  private readonly isSyncing: () => boolean;
  private readonly onCancel: () => void;
  private readonly onOpenLogs: () => void;

  private statusBadgeEl: HTMLElement | null = null;
  private progressFillEl: HTMLElement | null = null;
  private percentTextEl: HTMLElement | null = null;
  private phaseMessageEl: HTMLElement | null = null;
  private filesMetricEl: HTMLElement | null = null;
  private bytesMetricEl: HTMLElement | null = null;
  private uploadSpeedEl: HTMLElement | null = null;
  private downloadSpeedEl: HTMLElement | null = null;
  private etaEl: HTMLElement | null = null;
  private statsEl: HTMLElement | null = null;
  private footerEl: HTMLElement | null = null;
  private finishedSummary: string | null = null;
  private finishedHasError = false;
  private lastRenderedRunning = true;

  constructor(app: App, options: SyncProgressModalOptions) {
    super(app);
    this.getLatestProgress = options.getLatestProgress;
    this.isSyncing = options.isSyncing;
    this.onCancel = options.onCancel;
    this.onOpenLogs = options.onOpenLogs;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-modal", "obsync-progress-modal");

    const header = contentEl.createDiv({ cls: "obsync-progress-header" });
    header.createEl("h2", { text: "百度网盘同步进度" });
    this.statusBadgeEl = header.createEl("span", {
      text: "准备中",
      cls: "obsync-badge obsync-badge-ok",
    });

    const barRow = contentEl.createDiv({ cls: "obsync-progress-bar-row" });
    const bar = barRow.createDiv({ cls: "obsync-progress-bar" });
    this.progressFillEl = bar.createDiv({ cls: "obsync-progress-fill" });
    this.percentTextEl = barRow.createEl("span", {
      text: "0%",
      cls: "obsync-progress-percent",
    });

    this.phaseMessageEl = contentEl.createDiv({
      text: "正在准备同步任务...",
      cls: "obsync-progress-message obsync-muted obsync-small",
    });

    const grid = contentEl.createDiv({ cls: "obsync-progress-grid" });

    const filesCard = grid.createDiv({ cls: "obsync-progress-metric" });
    filesCard.createDiv({ text: "文件进度", cls: "obsync-progress-label" });
    this.filesMetricEl = filesCard.createDiv({
      text: "0 / 0",
      cls: "obsync-progress-value",
    });

    const bytesCard = grid.createDiv({ cls: "obsync-progress-metric" });
    bytesCard.createDiv({ text: "数据进度", cls: "obsync-progress-label" });
    this.bytesMetricEl = bytesCard.createDiv({
      text: "0 B / 0 B",
      cls: "obsync-progress-value",
    });

    const upCard = grid.createDiv({ cls: "obsync-progress-metric" });
    upCard.createDiv({ text: "上传速度", cls: "obsync-progress-label" });
    this.uploadSpeedEl = upCard.createDiv({
      text: "—",
      cls: "obsync-progress-value obsync-speed-up",
    });

    const downCard = grid.createDiv({ cls: "obsync-progress-metric" });
    downCard.createDiv({ text: "下载速度", cls: "obsync-progress-label" });
    this.downloadSpeedEl = downCard.createDiv({
      text: "—",
      cls: "obsync-progress-value obsync-speed-down",
    });

    this.etaEl = contentEl.createDiv({
      cls: "obsync-progress-eta obsync-muted obsync-small",
    });

    this.statsEl = contentEl.createDiv({
      cls: "obsync-progress-stats obsync-small",
    });

    this.footerEl = contentEl.createDiv({ cls: "obsync-progress-footer" });

    const latest = this.getLatestProgress();
    const running = this.isSyncing();
    this.lastRenderedRunning = running;
    this.renderFooter(running);
    if (latest) {
      this.update(latest, running);
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  public update(progress: SyncProgress, running: boolean): void {
    if (!this.statusBadgeEl || !this.progressFillEl || !this.percentTextEl) {
      return;
    }

    const totalBytes = progress.totalBytes ?? 0;
    const transferredBytes = progress.transferredBytes ?? 0;

    let pct = 0;
    if (progress.phase === "done") {
      pct = 100;
    } else if (totalBytes > 0) {
      pct = Math.min(100, Math.round((transferredBytes / totalBytes) * 100));
    } else if (progress.total > 0) {
      pct = Math.min(100, Math.round((progress.current / progress.total) * 100));
    }

    this.progressFillEl.style.width = `${pct}%`;
    this.percentTextEl.setText(`${pct}%`);

    if (!this.finishedSummary) {
      this.statusBadgeEl.setText(PHASE_LABELS[progress.phase] ?? "同步中");
      this.statusBadgeEl.className = "obsync-badge obsync-badge-ok";
    }

    if (this.phaseMessageEl) {
      const prefix = running ? `[${PHASE_LABELS[progress.phase] ?? "同步中"}] ` : "";
      this.phaseMessageEl.setText(
        this.finishedSummary ?? `${prefix}${progress.message}`
      );
    }

    if (this.filesMetricEl) {
      this.filesMetricEl.setText(`${progress.current} / ${progress.total}`);
    }

    if (this.bytesMetricEl) {
      this.bytesMetricEl.setText(
        totalBytes > 0
          ? `${formatBytes(transferredBytes)} / ${formatBytes(totalBytes)}`
          : `${formatBytes(transferredBytes)}`
      );
    }

    if (this.uploadSpeedEl) {
      const up = formatSpeed(progress.uploadSpeedBps ?? 0);
      this.uploadSpeedEl.setText(up ? `↑ ${up}` : "—");
    }

    if (this.downloadSpeedEl) {
      const down = formatSpeed(progress.downloadSpeedBps ?? 0);
      this.downloadSpeedEl.setText(down ? `↓ ${down}` : "—");
    }

    if (this.etaEl) {
      const eta = formatEta(progress.etaSeconds);
      this.etaEl.setText(running && eta ? `预计剩余：${eta}` : "");
    }

    if (this.statsEl && progress.stats) {
      const s = progress.stats;
      const parts: string[] = [
        `上传 ${s.uploaded}`,
        `下载 ${s.downloaded}`,
      ];
      if (s.autoMerged) parts.push(`自动合并 ${s.autoMerged}`);
      if (s.manualMerged) parts.push(`手动合并 ${s.manualMerged}`);
      if (s.conflicts) parts.push(`保留双份 ${s.conflicts}`);
      if (s.deletedLocal) parts.push(`删本地 ${s.deletedLocal}`);
      if (s.deletedRemote) parts.push(`删云端 ${s.deletedRemote}`);
      if (s.errors) parts.push(`错误 ${s.errors}`);
      this.statsEl.setText(parts.join(" · "));
    }

    if (running !== this.lastRenderedRunning) {
      this.lastRenderedRunning = running;
      this.renderFooter(running);
    }
  }

  public markFinished(summaryText: string, hasError = false): void {
    this.finishedSummary = summaryText;
    this.finishedHasError = hasError;

    if (this.statusBadgeEl) {
      this.statusBadgeEl.setText(hasError ? "已完成（有错误）" : "已完成");
      this.statusBadgeEl.className = hasError
        ? "obsync-badge obsync-badge-conflict"
        : "obsync-badge obsync-badge-ok";
    }
    if (this.phaseMessageEl) {
      this.phaseMessageEl.setText(summaryText);
    }
    if (this.etaEl) {
      this.etaEl.setText("");
    }
    if (this.progressFillEl && !hasError) {
      this.progressFillEl.style.width = "100%";
    }
    if (this.percentTextEl && !hasError) {
      this.percentTextEl.setText("100%");
    }
    if (this.lastRenderedRunning) {
      this.lastRenderedRunning = false;
      this.renderFooter(false);
    }
  }

  private renderFooter(running: boolean): void {
    if (!this.footerEl) return;
    this.footerEl.empty();

    const setting = new Setting(this.footerEl);
    if (running) {
      setting
        .addButton((btn) =>
          btn.setButtonText("后台运行").onClick(() => this.close())
        )
        .addButton((btn) =>
          btn
            .setButtonText("取消同步")
            .setWarning()
            .onClick(() => {
              this.onCancel();
            })
        );
    } else {
      setting
        .addButton((btn) =>
          btn.setButtonText("查看日志").onClick(() => {
            this.close();
            this.onOpenLogs();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText("关闭")
            .setCta()
            .onClick(() => this.close())
        );
    }
  }
}
