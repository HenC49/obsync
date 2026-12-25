import { App, Modal, Notice, Setting } from "obsidian";
import { BaiduAuthClient } from "../baidu/auth";
import { DeviceCodeResponse, TokenResponse } from "../types";

export interface BaiduAuthModalOptions {
  authClient: BaiduAuthClient;
  appKey: string;
  secretKey: string;
  onSuccess: (token: TokenResponse) => Promise<void>;
}

type AuthTab = "device" | "oob";

export class BaiduAuthModal extends Modal {
  private readonly authClient: BaiduAuthClient;
  private readonly appKey: string;
  private readonly secretKey: string;
  private readonly onSuccess: (token: TokenResponse) => Promise<void>;

  private activeTab: AuthTab = "device";
  private pollTimer: number | null = null;
  private pollingStopped = true;
  private currentDevice: DeviceCodeResponse | null = null;
  private statusText = "";
  private statusIsError = false;
  private oobCode = "";
  private isBusy = false;

  constructor(app: App, options: BaiduAuthModalOptions) {
    super(app);
    this.authClient = options.authClient;
    this.appKey = options.appKey.trim();
    this.secretKey = options.secretKey.trim();
    this.onSuccess = options.onSuccess;
  }

  override onOpen(): void {
    this.render();
  }

  override onClose(): void {
    this.stopPolling();
    this.contentEl.empty();
  }

  private stopPolling(): void {
    this.pollingStopped = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-modal");

    contentEl.createEl("h2", { text: "百度网盘账号授权" });

    if (!this.appKey || !this.secretKey) {
      const warn = contentEl.createDiv({ cls: "obsync-callout obsync-callout-warning" });
      warn.setText("请先在设置页填写百度网盘开放平台的 AppKey 和 SecretKey 后再进行授权。");
      return;
    }

    const tabsEl = contentEl.createDiv({ cls: "obsync-tabs" });
    const deviceBtn = tabsEl.createEl("button", {
      text: "设备码授权（推荐）",
      cls: this.activeTab === "device" ? "obsync-tab obsync-tab-active" : "obsync-tab",
    });
    const oobBtn = tabsEl.createEl("button", {
      text: "授权码模式（OOB）",
      cls: this.activeTab === "oob" ? "obsync-tab obsync-tab-active" : "obsync-tab",
    });

    deviceBtn.addEventListener("click", () => {
      this.stopPolling();
      this.activeTab = "device";
      this.statusText = "";
      this.statusIsError = false;
      this.render();
    });
    oobBtn.addEventListener("click", () => {
      this.stopPolling();
      this.activeTab = "oob";
      this.statusText = "";
      this.statusIsError = false;
      this.render();
    });

    if (this.activeTab === "device") {
      this.renderDeviceFlow(contentEl);
    } else {
      this.renderOobFlow(contentEl);
    }

    if (this.statusText) {
      contentEl.createDiv({
        text: this.statusText,
        cls: this.statusIsError
          ? "obsync-auth-status obsync-text-error"
          : "obsync-auth-status",
      });
    }
  }

  private renderDeviceFlow(container: HTMLElement): void {
    const desc = container.createEl("p", { cls: "obsync-muted" });
    desc.setText("适用于桌面端和移动端。点击下方按钮获取授权码后，在任意浏览器打开验证链接完成登录授权，插件会自动接收凭证。");

    if (!this.currentDevice) {
      new Setting(container).addButton((btn) =>
        btn
          .setButtonText(this.isBusy ? "正在获取..." : "获取设备授权码")
          .setCta()
          .setDisabled(this.isBusy)
          .onClick(() => {
            void this.startDeviceFlow();
          })
      );
      return;
    }

    const dev = this.currentDevice;
    const card = container.createDiv({ cls: "obsync-device-card" });

    const codeRow = card.createDiv({ cls: "obsync-device-code-row" });
    codeRow.createEl("span", { text: "验证码：" });
    codeRow.createEl("code", { text: dev.user_code, cls: "obsync-device-code" });
    const copyBtn = codeRow.createEl("button", { text: "复制" });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(dev.user_code);
      new Notice("已复制验证码");
    });

    const linkRow = card.createDiv({ cls: "obsync-device-link-row" });
    linkRow.createEl("span", { text: "授权页面：" });
    const link = linkRow.createEl("a", {
      text: dev.verification_url,
      href: dev.verification_url,
    });
    link.setAttr("target", "_blank");
    link.setAttr("rel", "noopener");

    if (dev.qrcode_url) {
      const qrWrap = card.createDiv({ cls: "obsync-qr-wrap" });
      const img = qrWrap.createEl("img", { cls: "obsync-qr-img" });
      img.setAttr("src", dev.qrcode_url);
      img.setAttr("alt", "百度网盘授权二维码");
    }

    new Setting(container)
      .addButton((btn) =>
        btn.setButtonText("重新获取").onClick(() => {
          this.stopPolling();
          this.currentDevice = null;
          this.statusText = "";
          this.render();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.pollingStopped ? "开始轮询状态" : "停止轮询")
          .setCta()
          .onClick(() => {
            if (this.pollingStopped) {
              this.beginPolling(dev);
            } else {
              this.stopPolling();
              this.statusText = "已暂停等待授权";
              this.statusIsError = false;
              this.render();
            }
          })
      );
  }

  private renderOobFlow(container: HTMLElement): void {
    const desc = container.createEl("p", { cls: "obsync-muted" });
    desc.setText("点击打开百度授权页并登录确认后，复制页面显示的授权码（code）粘贴到下方输入框。");

    const authUrl = this.authClient.buildAuthCodeUrl(this.appKey, "oob");

    new Setting(container)
      .setName("第 1 步：打开授权页面")
      .setDesc("在浏览器中登录百度账号并同意授权")
      .addButton((btn) =>
        btn.setButtonText("打开授权页").onClick(() => {
          window.open(authUrl, "_blank", "noopener");
        })
      );

    new Setting(container)
      .setName("第 2 步：输入授权码 (code)")
      .addText((text) =>
        text
          .setPlaceholder("粘贴授权页面返回的 code")
          .setValue(this.oobCode)
          .onChange((val) => {
            this.oobCode = val.trim();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.isBusy ? "换取中..." : "换取 Token")
          .setCta()
          .setDisabled(this.isBusy)
          .onClick(() => {
            void this.submitOobCode();
          })
      );
  }

  private async startDeviceFlow(): Promise<void> {
    this.isBusy = true;
    this.statusText = "正在向百度开放平台申请设备码...";
    this.statusIsError = false;
    this.render();

    try {
      const dev = await this.authClient.requestDeviceCode(this.appKey);
      this.currentDevice = dev;
      this.isBusy = false;
      this.beginPolling(dev);
    } catch (err) {
      this.isBusy = false;
      this.statusText = err instanceof Error ? err.message : String(err);
      this.statusIsError = true;
      this.render();
    }
  }

  private beginPolling(dev: DeviceCodeResponse): void {
    this.stopPolling();
    this.pollingStopped = false;
    this.statusText = "正在等待你在浏览器或手机端完成授权...";
    this.statusIsError = false;
    this.render();

    let intervalMs = Math.max(3, dev.interval) * 1000;
    const deadline = Date.now() + dev.expires_in * 1000;

    const tick = async () => {
      if (this.pollingStopped) return;
      if (Date.now() > deadline) {
        this.stopPolling();
        this.statusText = "设备码已过期，请点击“重新获取”";
        this.statusIsError = true;
        this.render();
        return;
      }

      try {
        const res = await this.authClient.pollDeviceToken(
          this.appKey,
          this.secretKey,
          dev.device_code
        );
        if (this.pollingStopped) return;

        if (res.status === "success" && res.token) {
          this.stopPolling();
          await this.onSuccess(res.token);
          new Notice("百度网盘授权成功");
          this.close();
          return;
        }
        if (res.status === "slow_down") {
          intervalMs += 2000;
        }
      } catch (err) {
        this.stopPolling();
        this.statusText = err instanceof Error ? err.message : String(err);
        this.statusIsError = true;
        this.render();
        return;
      }

      if (!this.pollingStopped) {
        this.pollTimer = window.setTimeout(() => {
          void tick();
        }, intervalMs);
      }
    };

    this.pollTimer = window.setTimeout(() => {
      void tick();
    }, intervalMs);
  }

  private async submitOobCode(): Promise<void> {
    if (!this.oobCode) {
      this.statusText = "请先粘贴授权码 (code)";
      this.statusIsError = true;
      this.render();
      return;
    }

    this.isBusy = true;
    this.statusText = "正在换取 Access Token...";
    this.statusIsError = false;
    this.render();

    try {
      const token = await this.authClient.exchangeAuthCode(
        this.appKey,
        this.secretKey,
        this.oobCode,
        "oob"
      );
      await this.onSuccess(token);
      new Notice("百度网盘授权成功");
      this.close();
    } catch (err) {
      this.isBusy = false;
      this.statusText = err instanceof Error ? err.message : String(err);
      this.statusIsError = true;
      this.render();
    }
  }
}
