import { App, Modal, Setting } from "obsidian";
import { SyncActionType, SyncLogEntry, SyncPlanItem } from "../types";
import { formatTimestamp } from "../utils/path";

const ACTION_LABELS: Record<Exclude<SyncActionType, "skip">, string> = {
  upload: "上传到云端",
  download: "下载到本地",
  merge: "智能合并（冲突）",
  conflict_keep_both: "冲突（保留双份）",
  delete_local: "删除本地文件",
  delete_remote: "删除云端文件",
};

const ACTION_ORDER: Array<Exclude<SyncActionType, "skip">> = [
  "upload",
  "download",
  "merge",
  "conflict_keep_both",
  "delete_local",
  "delete_remote",
];

export interface SyncPreviewModalOptions {
  plan: SyncPlanItem[];
  blockedInfo?: { deleteCount: number; percent: number };
  onConfirm: (forceDelete: boolean) => Promise<void>;
}

export class SyncPreviewModal extends Modal {
  private readonly plan: SyncPlanItem[];
  private readonly blockedInfo?: { deleteCount: number; percent: number };
  private readonly onConfirm: (forceDelete: boolean) => Promise<void>;

  constructor(app: App, options: SyncPreviewModalOptions) {
    super(app);
    this.plan = options.plan;
    this.blockedInfo = options.blockedInfo;
    this.onConfirm = options.onConfirm;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-modal");

    contentEl.createEl("h2", { text: "同步预览" });

    if (this.blockedInfo) {
      const warn = contentEl.createDiv({
        cls: "obsync-callout obsync-callout-warning",
      });
      warn.setText(
        `删除保护已触发：本次计划删除 ${this.blockedInfo.deleteCount} 个文件（占已跟踪文件的 ${this.blockedInfo.percent}%），超过设定的安全阈值。请仔细核对以下列表后再决定是否继续。`
      );
    }

    const activeItems = this.plan.filter((i) => i.action !== "skip");
    const skippedCount = this.plan.length - activeItems.length;

    const summary = contentEl.createDiv({ cls: "obsync-preview-summary" });
    summary.setText(
      activeItems.length === 0
        ? `仓库已同步，无需变更（已检查 ${skippedCount} 个文件）。`
        : `共 ${activeItems.length} 项待执行变更，${skippedCount} 个文件无需变化。`
    );

    if (activeItems.length > 0) {
      const grouped = new Map<Exclude<SyncActionType, "skip">, SyncPlanItem[]>();
      for (const item of activeItems) {
        if (item.action === "skip") continue;
        const list = grouped.get(item.action) ?? [];
        list.push(item);
        grouped.set(item.action, list);
      }

      const listContainer = contentEl.createDiv({ cls: "obsync-plan-container" });
      for (const action of ACTION_ORDER) {
        const items = grouped.get(action);
        if (!items || items.length === 0) continue;

        const section = listContainer.createDiv({ cls: "obsync-plan-section" });
        const heading = section.createDiv({
          cls: `obsync-plan-heading obsync-action-${action}`,
        });
        heading.setText(`${ACTION_LABELS[action]} (${items.length})`);

        const ul = section.createEl("ul", { cls: "obsync-plan-list" });
        const previewLimit = 100;
        for (const item of items.slice(0, previewLimit)) {
          const li = ul.createEl("li", { cls: "obsync-plan-item" });
          li.createEl("code", { text: item.path });
          li.createEl("span", { text: ` — ${item.reason}`, cls: "obsync-muted" });
          if (item.conflictPath) {
            li.createEl("div", {
              text: `副本路径: ${item.conflictPath}`,
              cls: "obsync-muted obsync-small",
            });
          }
        }
        if (items.length > previewLimit) {
          section.createEl("div", {
            text: `... 以及另外 ${items.length - previewLimit} 个文件`,
            cls: "obsync-muted obsync-small",
          });
        }
      }
    }

    const actions = new Setting(contentEl).addButton((btn) =>
      btn.setButtonText("关闭").onClick(() => this.close())
    );

    if (activeItems.length > 0) {
      actions.addButton((btn) =>
        btn
          .setButtonText(this.blockedInfo ? "强制执行同步" : "确认执行同步")
          .setCta()
          .onClick(() => {
            const force = Boolean(this.blockedInfo);
            this.close();
            void this.onConfirm(force);
          })
      );
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class SyncLogModal extends Modal {
  private readonly logs: SyncLogEntry[];

  constructor(app: App, logs: SyncLogEntry[]) {
    super(app);
    this.logs = logs;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-modal");

    contentEl.createEl("h2", { text: "同步历史日志" });

    if (this.logs.length === 0) {
      contentEl.createEl("p", {
        text: "暂无同步记录。",
        cls: "obsync-muted",
      });
      return;
    }

    const list = contentEl.createDiv({ cls: "obsync-log-list" });
    for (const entry of this.logs) {
      const card = list.createDiv({ cls: "obsync-log-entry" });
      const header = card.createDiv({ cls: "obsync-log-header" });
      const tag = entry.dryRun
        ? "[预览] "
        : entry.cancelled
          ? "[已取消] "
          : entry.blockedReason
            ? "[已拦截] "
            : "";
      header.createEl("strong", {
        text: `${tag}${formatTimestamp(entry.timestamp)}`,
      });
      header.createEl("span", {
        text: `${(entry.durationMs / 1000).toFixed(1)}s`,
        cls: "obsync-muted obsync-small",
      });

      const statsParts = [
        `上传 ${entry.uploaded}`,
        `下载 ${entry.downloaded}`,
      ];
      if (entry.autoMerged) statsParts.push(`自动合并 ${entry.autoMerged}`);
      if (entry.manualMerged) statsParts.push(`手动合并 ${entry.manualMerged}`);
      if (entry.conflicts) statsParts.push(`保留双份 ${entry.conflicts}`);
      if (entry.unresolvedConflicts) {
        statsParts.push(`待合并 ${entry.unresolvedConflicts}`);
      }
      statsParts.push(
        `删本地 ${entry.deletedLocal}`,
        `删云端 ${entry.deletedRemote}`,
        `跳过 ${entry.skipped}`
      );
      const stats = card.createDiv({ cls: "obsync-log-stats obsync-small" });
      stats.setText(statsParts.join(" · "));

      if (entry.blockedReason) {
        card.createDiv({
          text: entry.blockedReason,
          cls: "obsync-text-error obsync-small",
        });
      }

      if (entry.errors.length > 0) {
        const details = card.createEl("details", { cls: "obsync-log-errors" });
        details.createEl("summary", {
          text: `错误明细 (${entry.errors.length})`,
          cls: "obsync-text-error obsync-small",
        });
        const ul = details.createEl("ul");
        for (const err of entry.errors) {
          ul.createEl("li", { text: err, cls: "obsync-small" });
        }
      }
    }

    new Setting(contentEl).addButton((btn) =>
      btn.setButtonText("关闭").setCta().onClick(() => this.close())
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
