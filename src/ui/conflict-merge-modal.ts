import { App, Modal, Setting } from "obsidian";
import { ConflictMergeContext, MergeResolution } from "../sync/engine";
import { applyMergeChoices, MergeChoice } from "../sync/merge";
import { formatTimestamp } from "../utils/path";

type MergeViewMode = "chunks" | "editor";

export function openConflictMergeModal(
  app: App,
  ctx: ConflictMergeContext
): Promise<MergeResolution> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (res: MergeResolution) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const modal = new ConflictMergeModal(app, ctx, done);
    modal.open();
  });
}

export class ConflictMergeModal extends Modal {
  private readonly ctx: ConflictMergeContext;
  private readonly onDone: (res: MergeResolution) => void;
  private finished = false;

  private mode: MergeViewMode = "chunks";
  private readonly choices: Record<number, MergeChoice> = {};
  private editorText = "";
  private readonly expandedCommon = new Set<number>();

  constructor(
    app: App,
    ctx: ConflictMergeContext,
    onDone: (res: MergeResolution) => void
  ) {
    super(app);
    this.ctx = ctx;
    this.onDone = onDone;

    for (const chunk of ctx.mergeResult.chunks) {
      if (chunk.type === "conflict") {
        this.choices[chunk.id] = "local";
      }
    }
    this.editorText = applyMergeChoices(ctx.mergeResult, this.choices);
  }

  override onOpen(): void {
    this.modalEl.addClass("obsync-merge-modal-shell");
    this.render();
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.finished) {
      this.finished = true;
      this.onDone({ decision: "skip" });
    }
  }

  private finish(res: MergeResolution): void {
    if (this.finished) return;
    this.finished = true;
    this.onDone(res);
    this.close();
  }

  private setAllChoices(choice: MergeChoice): void {
    for (const chunk of this.ctx.mergeResult.chunks) {
      if (chunk.type === "conflict") {
        this.choices[chunk.id] = choice;
      }
    }
    this.editorText = applyMergeChoices(this.ctx.mergeResult, this.choices);
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-modal", "obsync-merge-modal");

    // Header
    const header = contentEl.createDiv({ cls: "obsync-merge-header" });
    header.createEl("h2", { text: "解决内容合并冲突" });

    const metaRow = header.createDiv({ cls: "obsync-merge-meta" });
    metaRow.createEl("code", { text: this.ctx.path, cls: "obsync-merge-path" });
    metaRow.createEl("span", {
      text: this.ctx.mergeResult.hasBase ? "三向对比" : "双向对比（无基线）",
      cls: this.ctx.mergeResult.hasBase
        ? "obsync-badge obsync-badge-ok"
        : "obsync-badge obsync-badge-warn",
    });
    metaRow.createEl("span", {
      text: `共 ${this.ctx.mergeResult.conflictCount} 处冲突`,
      cls: "obsync-badge obsync-badge-conflict",
    });

    const timeRow = header.createDiv({
      cls: "obsync-muted obsync-small obsync-merge-times",
    });
    timeRow.setText(
      `本地修改时间：${formatTimestamp(this.ctx.localMtime)}  ·  云端修改时间：${formatTimestamp(this.ctx.remoteMtime)}`
    );

    // Toolbar
    const toolbar = contentEl.createDiv({ cls: "obsync-merge-toolbar" });
    const bulkGroup = toolbar.createDiv({ cls: "obsync-merge-btn-group" });

    const addBulkBtn = (label: string, choice: MergeChoice) => {
      const btn = bulkGroup.createEl("button", {
        text: label,
        cls: "obsync-merge-btn",
      });
      btn.addEventListener("click", () => this.setAllChoices(choice));
    };
    addBulkBtn("全部采用本地", "local");
    addBulkBtn("全部采用云端", "remote");
    addBulkBtn("全部保留双方", "both_local_first");

    const modeGroup = toolbar.createDiv({ cls: "obsync-merge-btn-group" });
    const chunksBtn = modeGroup.createEl("button", {
      text: "逐块合并视图",
      cls:
        this.mode === "chunks"
          ? "obsync-tab obsync-tab-active"
          : "obsync-tab",
    });
    const editorBtn = modeGroup.createEl("button", {
      text: "直接编辑最终结果",
      cls:
        this.mode === "editor"
          ? "obsync-tab obsync-tab-active"
          : "obsync-tab",
    });

    chunksBtn.addEventListener("click", () => {
      this.mode = "chunks";
      this.render();
    });
    editorBtn.addEventListener("click", () => {
      if (this.mode !== "editor") {
        this.editorText = applyMergeChoices(this.ctx.mergeResult, this.choices);
        this.mode = "editor";
        this.render();
      }
    });

    // Body
    if (this.mode === "chunks") {
      this.renderChunkView(contentEl);
    } else {
      this.renderEditorView(contentEl);
    }

    // Footer actions
    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("跳过此文件").onClick(() => {
          this.finish({ decision: "skip" });
        })
      )
      .addButton((btn) =>
        btn.setButtonText("另存为双份副本").onClick(() => {
          this.finish({ decision: "keep_both" });
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("应用合并并同步")
          .setCta()
          .onClick(() => {
            const mergedText =
              this.mode === "editor"
                ? this.editorText
                : applyMergeChoices(this.ctx.mergeResult, this.choices);
            this.finish({ decision: "resolved", mergedText });
          })
      );
  }

  private renderChunkView(container: HTMLElement): void {
    const scroll = container.createDiv({ cls: "obsync-merge-chunks" });

    this.ctx.mergeResult.chunks.forEach((chunk, index) => {
      if (chunk.type === "common") {
        const block = scroll.createDiv({ cls: "obsync-merge-common" });
        const expanded = this.expandedCommon.has(index);
        if (chunk.lines.length > 8 && !expanded) {
          block.createEl("pre", {
            text: chunk.lines.slice(0, 3).join("\n"),
            cls: "obsync-merge-pre",
          });
          const toggle = block.createEl("button", {
            text: `展开中间 ${chunk.lines.length - 6} 行相同内容`,
            cls: "obsync-merge-expand-btn",
          });
          toggle.addEventListener("click", () => {
            this.expandedCommon.add(index);
            this.render();
          });
          block.createEl("pre", {
            text: chunk.lines.slice(-3).join("\n"),
            cls: "obsync-merge-pre",
          });
        } else {
          block.createEl("pre", {
            text: chunk.lines.join("\n"),
            cls: "obsync-merge-pre",
          });
        }
        return;
      }

      // Conflict chunk card
      const card = scroll.createDiv({ cls: "obsync-merge-conflict-card" });
      const cardHeader = card.createDiv({ cls: "obsync-merge-conflict-header" });
      cardHeader.createEl("strong", { text: `冲突 #${chunk.id}` });

      const choiceGroup = cardHeader.createDiv({ cls: "obsync-merge-btn-group" });
      const currentChoice = this.choices[chunk.id] ?? "local";
      const options: Array<{ label: string; value: MergeChoice }> = [
        { label: "采用本地", value: "local" },
        { label: "采用云端", value: "remote" },
        { label: "本地+云端", value: "both_local_first" },
        { label: "云端+本地", value: "both_remote_first" },
      ];
      for (const opt of options) {
        const btn = choiceGroup.createEl("button", {
          text: opt.label,
          cls:
            currentChoice === opt.value
              ? "obsync-merge-choice obsync-merge-choice-active"
              : "obsync-merge-choice",
        });
        btn.addEventListener("click", () => {
          this.choices[chunk.id] = opt.value;
          this.editorText = applyMergeChoices(
            this.ctx.mergeResult,
            this.choices
          );
          this.render();
        });
      }

      const grid = card.createDiv({ cls: "obsync-merge-diff-grid" });

      const localPane = grid.createDiv({
        cls:
          currentChoice === "local" ||
          currentChoice === "both_local_first" ||
          currentChoice === "both_remote_first"
            ? "obsync-merge-pane obsync-merge-pane-local obsync-merge-pane-selected"
            : "obsync-merge-pane obsync-merge-pane-local",
      });
      localPane.createDiv({ text: "本地版本 (Local)", cls: "obsync-merge-pane-title" });
      localPane.createEl("pre", {
        text:
          chunk.localLines.length > 0
            ? chunk.localLines.join("\n")
            : "（已删除 / 空）",
        cls:
          chunk.localLines.length > 0
            ? "obsync-merge-pre"
            : "obsync-merge-pre obsync-muted",
      });

      const remotePane = grid.createDiv({
        cls:
          currentChoice === "remote" ||
          currentChoice === "both_local_first" ||
          currentChoice === "both_remote_first"
            ? "obsync-merge-pane obsync-merge-pane-remote obsync-merge-pane-selected"
            : "obsync-merge-pane obsync-merge-pane-remote",
      });
      remotePane.createDiv({ text: "云端版本 (Remote)", cls: "obsync-merge-pane-title" });
      remotePane.createEl("pre", {
        text:
          chunk.remoteLines.length > 0
            ? chunk.remoteLines.join("\n")
            : "（已删除 / 空）",
        cls:
          chunk.remoteLines.length > 0
            ? "obsync-merge-pre"
            : "obsync-merge-pre obsync-muted",
      });

      if (chunk.baseLines.length > 0) {
        const baseDetails = card.createEl("details", {
          cls: "obsync-merge-base-details",
        });
        baseDetails.createEl("summary", {
          text: `查看共同基线内容 (${chunk.baseLines.length} 行)`,
          cls: "obsync-muted obsync-small",
        });
        baseDetails.createEl("pre", {
          text: chunk.baseLines.join("\n"),
          cls: "obsync-merge-pre obsync-merge-base-pre",
        });
      }
    });
  }

  private renderEditorView(container: HTMLElement): void {
    const desc = container.createEl("p", {
      text: "你可以在下方直接编辑合并后的最终文件内容，点击“应用合并并同步”后将同时覆盖本地并上传到百度网盘。",
      cls: "obsync-muted obsync-small",
    });
    void desc;
    const area = container.createEl("textarea", { cls: "obsync-merge-editor" });
    area.value = this.editorText;
    area.addEventListener("input", () => {
      this.editorText = area.value;
    });
  }
}
