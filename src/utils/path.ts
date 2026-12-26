export function normalizeRelPath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function normalizeRemoteRoot(root: string, subfolder?: string): string {
  const cleanedRoot = root
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
  let base = cleanedRoot.startsWith("/") ? cleanedRoot : `/${cleanedRoot}`;
  if (!base || base === "/") {
    base = "/";
  }

  if (subfolder) {
    const cleanedSub = normalizeRelPath(subfolder.trim());
    if (cleanedSub) {
      base = base === "/" ? `/${cleanedSub}` : `${base}/${cleanedSub}`;
    }
  }
  return base;
}

export function toRemotePath(remoteBase: string, relPath: string): string {
  const base = normalizeRemoteRoot(remoteBase);
  const rel = normalizeRelPath(relPath);
  if (!rel) return base;
  return base === "/" ? `/${rel}` : `${base}/${rel}`;
}

export function fromRemotePath(
  remoteBase: string,
  remotePath: string
): string | null {
  const base = normalizeRemoteRoot(remoteBase);
  const target = remotePath.replace(/\\/g, "/").replace(/\/+/g, "/");

  if (base === "/") {
    const rel = normalizeRelPath(target);
    return rel || null;
  }

  const prefix = `${base}/`;
  if (!target.startsWith(prefix)) {
    return null;
  }
  const rel = normalizeRelPath(target.slice(prefix.length));
  return rel || null;
}

export function getParentDir(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return "";
  if (idx === 0) return "/";
  return normalized.slice(0, idx);
}

export function getBaseName(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? normalized : normalized.slice(idx + 1);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function buildConflictPath(relPath: string, date = new Date()): string {
  const normalized = normalizeRelPath(relPath);
  const stamp =
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;

  const parent = getParentDir(normalized);
  const name = getBaseName(normalized);
  const dotIdx = name.lastIndexOf(".");

  // Keep leading-dot filenames (e.g. ".gitignore") intact by appending the suffix
  const conflictName =
    dotIdx > 0
      ? `${name.slice(0, dotIdx)}.conflict-${stamp}${name.slice(dotIdx)}`
      : `${name}.conflict-${stamp}`;

  return parent ? `${parent}/${conflictName}` : conflictName;
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeRelPath(pattern.trim());
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }

  regex += "$";
  return new RegExp(regex);
}

export interface IgnoreOptions {
  ignorePatterns: string[];
  syncConfigDir: boolean;
  configDir: string;
  pluginId: string;
}

export function shouldIgnorePath(
  rawPath: string,
  options: IgnoreOptions
): boolean {
  const rel = normalizeRelPath(rawPath);
  if (!rel) return true;

  const cfg = normalizeRelPath(options.configDir || ".obsidian");
  const pluginDir = `${cfg}/plugins/${options.pluginId}`;
  const pluginDataPath = `${pluginDir}/data.json`;
  const baseCacheDir = `${pluginDir}/base-cache`;

  // Always exclude plugin's own state/credentials file, base snapshots, and volatile workspace layout files
  if (
    rel === pluginDataPath ||
    rel === baseCacheDir ||
    rel.startsWith(`${baseCacheDir}/`)
  ) {
    return true;
  }
  if (rel.startsWith(`${cfg}/`)) {
    const cfgInner = rel.slice(cfg.length + 1);
    if (/^workspace(-[^/]+)?\.json$/.test(cfgInner)) {
      return true;
    }
  }

  if (!options.syncConfigDir && (rel === cfg || rel.startsWith(`${cfg}/`))) {
    return true;
  }

  const baseName = getBaseName(rel);
  for (const rawPattern of options.ignorePatterns) {
    const pattern = normalizeRelPath(rawPattern.trim());
    if (!pattern) continue;

    // Directory shorthand pattern like ".git" or ".trash/"
    if (rel === pattern || rel.startsWith(`${pattern}/`)) {
      return true;
    }

    const re = globToRegExp(pattern);
    if (re.test(rel)) {
      return true;
    }

    // Patterns without "/" also match any nested basename (e.g. ".DS_Store", "*.tmp")
    if (!pattern.includes("/") && re.test(baseName)) {
      return true;
    }
  }

  return false;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const fixed = unitIdx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(fixed)} ${units[unitIdx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  const totalSec = Math.ceil(seconds);
  if (totalSec < 60) {
    return `${totalSec}秒`;
  }
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}分${s}秒` : `${m}分`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return m > 0 ? `${h}小时${m}分` : `${h}小时`;
}

export function formatTimestamp(ms: number): string {
  if (!ms) return "从未同步";
  const d = new Date(ms);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}
