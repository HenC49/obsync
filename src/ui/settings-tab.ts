import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type ObsyncBaiduPanPlugin from "../main";
import { BaiduQuotaInfo, ConflictStrategy, SyncDirection } from "../types";
import {
  formatBytes,
  formatTimestamp,
  normalizeRemoteRoot,
} from "../utils/path";
import { BaiduAuthModal } from "./auth-modal";

export class BaiduSyncSettingTab extends PluginSettingTab {
  private readonly plugin: ObsyncBaiduPanPlugin;
  private quotaInfo: BaiduQuotaInfo | null = null;
  private connectionMessage = "";

  constructor(app: App, plugin: ObsyncBaiduPanPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("obsync-settings");

    const s = this.plugin.settings;

    containerEl.createEl("h2", { text: "Obsync - 百度网盘同步设置" });

    // Section 1: Account & OAuth
    containerEl.createEl("h3", { text: "百度网盘账号与授权" });

    const statusCard = containerEl.createDiv({ cls: "obsync-status-card" });
    if (s.accessToken) {
      const accountRow = statusCard.createDiv({ cls: "obsync-status-row" });
      accountRow.createEl("span", {
        text: "已授权",
        cls: "obsync-badge obsync-badge-ok",
      });
      accountRow.createEl("span", {
        text: s.accountName ? `账号：${s.accountName}` : "已连接百度网盘",
      });

      const expiryText = s.tokenExpiresAt
        ? `Token 有效期至：${formatTimestamp(s.tokenExpiresAt)}`
        : "手动 Token（未设置过期时间）";
      statusCard.createEl("div", {
        text: expiryText,
        cls: "obsync-muted obsync-small",
      });

      if (this.quotaInfo && this.quotaInfo.total > 0) {
        const pct = Math.min(
          100,
          Math.round((this.quotaInfo.used / this.quotaInfo.total) * 100)
        );
        const quotaWrap = statusCard.createDiv({ cls: "obsync-quota-wrap" });
        const bar = quotaWrap.createDiv({ cls: "obsync-quota-bar" });
        const fill = bar.createDiv({ cls: "obsync-quota-fill" });
        fill.style.width = `${pct}%`;
        quotaWrap.createEl("div", {
          text: `容量：${formatBytes(this.quotaInfo.used)} / ${formatBytes(this.quotaInfo.total)} (${pct}%)`,
          cls: "obsync-muted obsync-small",
        });
      }
    } else {
      const accountRow = statusCard.createDiv({ cls: "obsync-status-row" });
      accountRow.createEl("span", {
        text: "未授权",
        cls: "obsync-badge obsync-badge-warn",
      });
      accountRow.createEl("span", {
        text: "请先填写 AppKey / SecretKey 并完成授权",
        cls: "obsync-muted",
      });
    }

    if (this.connectionMessage) {
      statusCard.createEl("div", {
        text: this.connectionMessage,
        cls: "obsync-small obsync-muted",
      });
    }

    new Setting(containerEl)
      .setName("AppKey (Client ID)")
      .setDesc("在百度网盘开放平台控制台创建应用后获取")
      .addText((text) =>
        text
          .setPlaceholder("请输入 AppKey")
          .setValue(s.appKey)
          .onChange(async (value) => {
            s.appKey = value.trim();
            await this.plugin.savePersistedData();
          })
      );

    new Setting(containerEl)
      .setName("SecretKey (Client Secret)")
      .setDesc("应用密钥，仅存储在本地仓库配置文件中")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("请输入 SecretKey")
          .setValue(s.secretKey)
          .onChange(async (value) => {
            s.secretKey = value.trim();
            await this.plugin.savePersistedData();
          });
      });

    const authButtons = new Setting(containerEl)
      .setName("授权操作")
      .setDesc("推荐使用设备码授权，兼容桌面端与移动端")
      .addButton((btn) =>
        btn
          .setButtonText(s.accessToken ? "重新授权" : "去授权")
          .setCta()
          .onClick(() => {
            new BaiduAuthModal(this.app, {
              authClient: this.plugin.authClient,
              appKey: s.appKey,
              secretKey: s.secretKey,
              onSuccess: async (token) => {
                await this.plugin.applyTokenResponse(token);
                await this.refreshAccountInfo();
                this.display();
              },
            }).open();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("测试连接").onClick(async () => {
          await this.refreshAccountInfo(true);
          this.display();
        })
      );

    if (s.refreshToken) {
      authButtons.addButton((btn) =>
        btn.setButtonText("刷新 Token").onClick(async () => {
          try {
            const refreshed = await this.plugin.refreshTokenNow();
            if (refreshed) {
              new Notice("Token 刷新成功");
              await this.refreshAccountInfo();
            } else {
              new Notice("刷新失败，请检查 AppKey / SecretKey 或重新授权");
            }
          } catch (err) {
            new Notice(err instanceof Error ? err.message : String(err));
          }
          this.display();
        })
      );
    }

    if (s.accessToken) {
      authButtons.addButton((btn) =>
        btn
          .setButtonText("退出授权")
          .setWarning()
          .onClick(async () => {
            s.accessToken = "";
            s.refreshToken = "";
            s.tokenExpiresAt = 0;
            s.accountName = "";
            this.quotaInfo = null;
            this.connectionMessage = "";
            await this.plugin.savePersistedData();
            new Notice("已清除百度网盘授权信息");
            this.display();
          })
      );
    }

    // Collapsible manual token override
    const manualDetails = containerEl.createEl("details", {
      cls: "obsync-manual-details",
    });
    manualDetails.createEl("summary", {
      text: "高级：手动填写 Access Token / Refresh Token",
      cls: "obsync-muted obsync-small",
    });
    new Setting(manualDetails)
      .setName("Access Token")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("手动粘贴 access_token")
          .setValue(s.accessToken)
          .onChange(async (value) => {
            s.accessToken = value.trim();
            await this.plugin.savePersistedData();
          });
      });
    new Setting(manualDetails)
      .setName("Refresh Token")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("手动粘贴 refresh_token（可选）")
          .setValue(s.refreshToken)
          .onChange(async (value) => {
            s.refreshToken = value.trim();
            await this.plugin.savePersistedData();
          });
      });

    // Section 2: Remote Path
    containerEl.createEl("h3", { text: "云端目录设置" });

    const pathPreview = containerEl.createDiv({
      cls: "obsync-callout obsync-small",
    });
    const updatePreview = () => {
      const fullPath = normalizeRemoteRoot(s.remoteRootPath, s.vaultSubfolder);
      pathPreview.setText(
        `实际同步目标路径：${fullPath}（注意：普通第三方应用通常只能访问 /apps/<你的应用名>/ 下的目录）`
      );
    };
    updatePreview();

    new Setting(containerEl)
      .setName("网盘根目录")
      .setDesc("默认 /apps/obsync，请替换为你在百度网盘开放平台创建的应用名")
      .addText((text) =>
        text
          .setPlaceholder("/apps/obsync")
          .setValue(s.remoteRootPath)
          .onChange(async (value) => {
            s.remoteRootPath = value.trim() || "/apps/obsync";
            this.plugin.panClient.clearDirCache();
            updatePreview();
            await this.plugin.savePersistedData();
          })
      );

    new Setting(containerEl)
      .setName("仓库子目录（可选）")
      .setDesc("用于在同一个应用目录下区分多个 Obsidian 仓库")
      .addText((text) =>
        text
          .setPlaceholder("例如：my-vault")
          .setValue(s.vaultSubfolder)
          .onChange(async (value) => {
            s.vaultSubfolder = value.trim();
            this.plugin.panClient.clearDirCache();
            updatePreview();
            await this.plugin.savePersistedData();
          })
      );

    // Section 3: Sync Strategy
    containerEl.createEl("h3", { text: "同步策略" });

    new Setting(containerEl)
      .setName("同步方向")
      .setDesc("选择双向同步或单向镜像同步")
      .addDropdown((dd) =>
        dd
          .addOption("bidirectional", "双向同步（推荐）")
          .addOption("upload_only", "仅上传到云端")
          .addOption("download_only", "仅下载到本地")
          .setValue(s.syncDirection)
          .onChange(async (value) => {
            s.syncDirection = value as SyncDirection;
            await this.plugin.savePersistedData();
          })
      );

    new Setting(containerEl)
      .setName("冲突处理策略")
      .setDesc("当双端同时修改了同一个文件时如何处理（智能合并仅作用于文本/Markdown，二进制文件自动保留双份）")
      .addDropdown((dd) =>
        dd
          .addOption("smart_merge", "智能合并（自动三向合并 + 冲突弹窗，推荐）")
          .addOption("keep_both", "保留双份副本（最安全）")
          .addOption("newer_wins", "修改时间较新的覆盖较旧的")
          .addOption("local_wins", "始终以本地为准")
          .addOption("remote_wins", "始终以云端为准")
          .setValue(s.conflictStrategy)
          .onChange(async (value) => {
            s.conflictStrategy = value as ConflictStrategy;
            await this.plugin.savePersistedData();
          })
      );

    new Setting(containerEl)
      .setName("启用定时自动同步")
      .addToggle((toggle) =>
        toggle.setValue(s.autoSyncEnabled).onChange(async (value) => {
          s.autoSyncEnabled = value;
          await this.plugin.savePersistedData();
          this.plugin.setupAutoSync();
        })
      );

    new Setting(containerEl)
      .setName("自动同步间隔（分钟）")
      .setDesc("最小 1 分钟")
      .addText((text) =>
        text
          .setPlaceholder("15")
          .setValue(String(s.autoSyncIntervalMinutes))
          .onChange(async (value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed >= 1) {
              s.autoSyncIntervalMinutes = Math.floor(parsed);
              await this.plugin.savePersistedData();
              this.plugin.setupAutoSync();
            }
          })
      );

    new Setting(containerEl)
      .setName("启动时自动同步")
      .setDesc("在 Obsidian 启动完成约 3 秒后自动执行一次同步")
      .addToggle((toggle) =>
        toggle.setValue(s.syncOnStartup).onChange(async (value) => {
          s.syncOnStartup = value;
          await this.plugin.savePersistedData();
        })
      );

    new Setting(containerEl)
      .setName("手动同步时自动弹出进度窗口")
      .setDesc("手动触发同步时自动打开带进度条与上传/下载速度的弹窗（移动端尤其推荐；不开启时也会在顶部显示实时刷新提示）")
      .addToggle((toggle) =>
        toggle.setValue(s.showProgressModalOnManualSync).onChange(async (value) => {
          s.showProgressModalOnManualSync = value;
          await this.plugin.savePersistedData();
        })
      );

    new Setting(containerEl)
      .setName("同步配置目录 (.obsidian)")
      .setDesc("插件自身凭证 data.json 和 workspace*.json 始终自动排除")
      .addToggle((toggle) =>
        toggle.setValue(s.syncConfigDir).onChange(async (value) => {
          s.syncConfigDir = value;
          await this.plugin.savePersistedData();
        })
      );

    // Section 4: Filtering & Safety
    containerEl.createEl("h3", { text: "过滤规则与安全保护" });

    new Setting(containerEl)
      .setName("忽略规则（每行一条 Glob 模式）")
      .setDesc("例如：.git/**、.DS_Store、*.tmp")
      .addTextArea((area) => {
        area.inputEl.rows = 5;
        area.inputEl.cols = 32;
        area
          .setValue(s.ignorePatterns.join("\n"))
          .onChange(async (value) => {
            s.ignorePatterns = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.savePersistedData();
          });
      });

    new Setting(containerEl)
      .setName("跳过超大文件（MB）")
      .setDesc("超过此大小的文件将被跳过，不上传、不下载也不删除（0 表示不限制；移动端可设为如 10 或 20 以跳过大 PPT/视频）")
      .addText((text) =>
        text
          .setPlaceholder("0")
          .setValue(String(s.maxFileSizeMB))
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (trimmed === "") {
              s.maxFileSizeMB = 0;
              await this.plugin.savePersistedData();
              return;
            }
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed) && parsed >= 0) {
              s.maxFileSizeMB = parsed;
              await this.plugin.savePersistedData();
            }
          })
      );

    new Setting(containerEl)
      .setName("并发传输数")
      .setDesc(`当前：${s.concurrency}（建议 2–3，过高可能触发百度网盘限流）`)
      .addSlider((slider) =>
        slider
          .setLimits(1, 5, 1)
          .setValue(s.concurrency)
          .setDynamicTooltip()
          .onChange(async (value) => {
            s.concurrency = value;
            await this.plugin.savePersistedData();
          })
      );

    new Setting(containerEl)
      .setName("删除保护阈值（%）")
      .setDesc("当计划删除 >= 5 个文件且超过已跟踪文件的此比例时拦截确认（0 表示关闭）")
      .addSlider((slider) =>
        slider
          .setLimits(0, 100, 5)
          .setValue(s.deleteProtectionPercent)
          .setDynamicTooltip()
          .onChange(async (value) => {
            s.deleteProtectionPercent = value;
            await this.plugin.savePersistedData();
          })
      );

    // Section 5: Actions & Maintenance
    containerEl.createEl("h3", { text: "操作与维护" });

    const lastSummary = s.lastSyncAt
      ? `上次同步：${formatTimestamp(s.lastSyncAt)}${s.lastSyncSummary ? `（${s.lastSyncSummary}）` : ""}`
      : "尚未执行过同步";

    new Setting(containerEl)
      .setName("同步控制")
      .setDesc(lastSummary)
      .addButton((btn) =>
        btn.setButtonText("预览同步").onClick(() => {
          void this.plugin.previewSync();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("立即同步")
          .setCta()
          .onClick(() => {
            void this.plugin.runSyncNow();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("查看日志").onClick(() => {
          this.plugin.openSyncLog();
        })
      );

    new Setting(containerEl)
      .setName("重置本地同步基线缓存")
      .setDesc("不会删除本地或云端文件，下次同步会按首次同步重新比对双端内容")
      .addButton((btn) =>
        btn
          .setButtonText("重置缓存")
          .setWarning()
          .onClick(async () => {
            await this.plugin.resetSyncState();
            new Notice("已重置同步基线缓存");
            this.display();
          })
      );
  }

  private async refreshAccountInfo(showNotice = false): Promise<void> {
    if (!this.plugin.settings.accessToken) {
      this.connectionMessage = "尚未授权，无法测试连接";
      if (showNotice) new Notice(this.connectionMessage);
      return;
    }

    try {
      const [uinfo, quota] = await Promise.all([
        this.plugin.panClient.getUserInfo(),
        this.plugin.panClient.getQuota(),
      ]);
      this.plugin.settings.accountName =
        uinfo.netdisk_name || uinfo.baidu_name || "";
      this.quotaInfo = quota;
      await this.plugin.savePersistedData();
      this.connectionMessage = "连接正常";
      if (showNotice) {
        new Notice(`连接成功：${this.plugin.settings.accountName || "百度网盘账号"}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.connectionMessage = `连接失败：${msg}`;
      if (showNotice) {
        new Notice(this.connectionMessage);
      }
    }
  }
}
