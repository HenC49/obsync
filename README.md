# Obsync - Obsidian 百度网盘同步插件

将你的 Obsidian 仓库通过官方百度网盘开放平台 API 同步到百度网盘。插件完全基于 Obsidian 原生 `requestUrl` 和纯 TypeScript 实现，不依赖 Node.js 内置模块，同时支持桌面端与移动端（`isDesktopOnly: false`）。

## 功能特性

- **双模式 OAuth 2.0 授权**：
  - **设备码授权（推荐）**：显示验证码、链接与二维码，在浏览器或手机端完成授权后自动获取凭证。
  - **授权码模式（OOB）**：打开授权页后粘贴返回的 `code` 换取 Token。
  - 支持 `refresh_token` 自动续期，也支持在高级折叠项中手动填写 Token。
- **三向增量同步引擎**：
  - 基于本地同步基线记录（`mtime`、`size`、`md5`、`fs_id`）判定变更。
  - 自动处理双端修改、删除传播、以及“一端删除、另一端修改”（优先保留修改，不误删）。
  - 支持 **MD5 内容校验**：即使文件修改时间被触碰，内容一致也会跳过重复上传。
  - 首次同步双端同名文件且内容 MD5 一致时自动建立基线，避免产生无意义冲突。
- **百度网盘三段式上传与秒传**：
  - 使用 `precreate` → `superfile2`（4MB 分片）→ `create`，支持大文件分片上传、秒传（`return_type=2`）及 0 字节空文件上传。
  - `listall` 递归拉取遇到无权限错误（`20020`/`31064`）时自动降级为逐目录 BFS 遍历（`method=list`）。
  - `filemetas` 批量获取下载直链，使用 `User-Agent: pan.baidu.com` 下载；超过 1 MB 的大文件自动启用 **1 MB HTTP `Range` 分片下载**（默认单文件内串行拉取以降低限速超时与风控风险、每片独立重试并覆盖底层超时/断连错误、`dlink` 过期返回 401/403 时自动刷新直链续下、每 1 MB 实时刷新进度与下载速度，服务端忽略 `Range` 时自动回退为整文件下载）。
- **五种冲突处理策略**：
  - **智能合并（默认 `smart_merge`）**：针对 Markdown / 文本文件（≤ 2MB）利用本地缓存的基线快照执行**三向行级自动合并**；修改不同段落时无感合并并同步到双端，仅存在重叠行级冲突（或首次无基线）时弹出**交互式冲突合并弹窗**（支持逐块选择采用本地/云端/双方或直接编辑最终结果）。后台静默同步遇到行级冲突时不会覆盖文件，而是提示你手动合并。二进制或超大文件自动回退为保留双份副本。
  - **保留双份副本（`keep_both`）**：生成 `.conflict-YYYYMMDD-HHmmss` 副本并同步到云端。
  - **较新优先 / 本地优先 / 云端优先**。
- **同步方向**：双向同步、仅上传到云端、仅下载到本地。
- **安全与体验**：
  - 删除保护阈值（计划删除 ≥ 5 个文件且占比超过阈值时自动拦截并弹出预览）。
  - 预览同步（Dry Run）、并发控制（1–5）、忽略规则（Glob 模式）、**跳过超大文件（MB）**（适合移动端跳过大 PPT/视频）、强制排除插件自身 `data.json` 与 `workspace*.json`。
  - 定时自动同步、启动时自动同步、状态栏进度指示、同步历史日志弹窗。
  - **跨平台实时进度与速率（兼容 iOS / Android / 桌面）**：手动同步时在顶部显示常驻实时刷新提示（包含文件数、字节进度、↑ 上传 / ↓ 下载速率估算、预计剩余时间 ETA）；并提供 **查看当前同步进度** 弹窗（含可视化进度条、分项统计与取消按钮），可在设置页开启“手动同步时自动弹出进度窗口”。

## 申请百度网盘开放平台应用

1. 前往 [百度网盘开放平台](https://pan.baidu.com/union) 注册并登录开发者账号。
2. 进入控制台创建应用，获取 **AppKey (Client ID)** 与 **SecretKey (Client Secret)**。
3. 确认应用权限包含网盘读写权限（`basic,netdisk`）。
4. 注意普通第三方应用默认仅能访问专属沙箱目录：`/apps/<你的应用名>/`（如应用名为 `obsync`，则默认路径为 `/apps/obsync`）。如使用其他应用名，请在插件设置中修改“网盘根目录”。
5. 如使用“授权码模式（OOB）”，请在应用回调地址配置中包含 `oob`；使用“设备码授权”则无需配置回调地址。

## 构建与安装

### 1. 安装依赖与构建

```bash
npm install
npm run typecheck
npm test
npm run build
```

构建完成后会在项目根目录生成 `main.js`。

### 2. 使用安装脚本安装到 Obsidian 仓库（推荐）

脚本会自动构建（可通过 `--skip-build` 跳过）并仅复制 `manifest.json`、`main.js`、`styles.css`，不会覆盖目标目录中已有的 `data.json`。

**macOS / Linux：**

```bash
./install.sh /path/to/your/vault
```

**跨平台（含 Windows）：**

```bash
npm run install-plugin -- /path/to/your/vault
# Windows PowerShell / CMD 示例
node scripts/install.mjs --vault "C:\path\to\your\vault"
```

也可以通过环境变量指定仓库路径，或直接运行脚本按提示输入：

```bash
OBSIDIAN_VAULT=/path/to/your/vault ./install.sh
```

常用参数：

- `--enable`：自动将插件 ID 写入 `<config-dir>/community-plugins.json`（保留已有插件列表）
- `--link` / `--symlink`：以软链接方式安装，配合 `npm run dev` 开发调试
- `--skip-build`：跳过 `npm run build`，直接使用已有的 `main.js`
- `--config-dir <name>`：自定义配置目录名（默认 `.obsidian`）
- `--force`：当目标目录下尚无 `.obsidian` 时强制创建
- `--dry-run`：仅打印将执行的操作，不实际写入文件

### 3. 手动安装（备选）

将以下三个文件复制到你的仓库目录 `<你的仓库>/.obsidian/plugins/obsync-baidu-pan/` 中：

- `manifest.json`
- `main.js`
- `styles.css`

然后重启 Obsidian（或重新加载插件列表），在 **设置 → 第三方插件** 中启用 **Obsync - 百度网盘同步**。

## 使用说明

1. 打开插件设置页，填写 **AppKey** 与 **SecretKey**。
2. 点击 **去授权**，使用设备码授权或授权码模式完成百度网盘登录。
3. 点击 **测试连接** 验证账号信息与网盘容量显示。
4. 确认 **网盘根目录** 与 **同步方向 / 冲突策略**。
5. 建议先点击 **预览同步** 检查同步计划，再点击 **立即同步** 执行首次同步。

## 常见问题

### 提示 `20020` / `31064` 无目录权限
普通开放平台应用只能访问 `/apps/<你的应用名>/` 下的文件，不能直接同步根目录 `/`。请核对控制台中的应用名称，并将插件“网盘根目录”设置为对应路径。

### 提示 `110` / `111` Token 已过期
如果已填写 AppKey、SecretKey 且存在 `refresh_token`，插件会自动尝试刷新。若仍提示失效，请在设置页点击 **重新授权**。

### 多仓库如何共用同一个百度网盘应用？
保持 **网盘根目录** 为 `/apps/<你的应用名>`，在不同仓库中设置不同的 **仓库子目录**（例如 `work-vault`、`personal-vault`）。

### 为什么 `.obsidian/plugins/obsync-baidu-pan/data.json` 和 `base-cache/` 没有被同步？
`data.json` 保存了你的百度网盘授权 Token 和本机同步基线缓存，`base-cache/` 保存了用于三向自动合并的本地文本基线快照。插件会强制排除这些目录/文件（以及 `workspace*.json`）以防凭证泄露与多端状态互相覆盖。

## 开发命令

- `npm run dev`：监听模式编译 `main.js`
- `npm run typecheck`：TypeScript 类型检查
- `npm test`：运行 Vitest 单元测试
- `npm run build`：执行类型检查并生成压缩后的生产版 `main.js`

## 开源协议 / License

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`LicenseRef-MITNC-1.0`），详情见 [LICENSE](./LICENSE)。
