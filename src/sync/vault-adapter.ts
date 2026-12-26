import { App, DataAdapter } from "obsidian";
import { LocalFileItem } from "../types";
import {
  getParentDir,
  IgnoreOptions,
  normalizeRelPath,
  shouldIgnorePath,
} from "../utils/path";

export interface VaultStorage {
  listFiles(options: IgnoreOptions): Promise<Map<string, LocalFileItem>>;
  readBinary(relPath: string): Promise<Uint8Array>;
  writeBinary(
    relPath: string,
    data: Uint8Array,
    mtimeMs?: number
  ): Promise<void>;
  remove(relPath: string): Promise<void>;
  stat(relPath: string): Promise<{ size: number; mtime: number } | null>;
}

function shouldSkipDirectory(relDir: string, options: IgnoreOptions): boolean {
  const dir = normalizeRelPath(relDir);
  if (!dir) return false;

  const cfg = normalizeRelPath(options.configDir || ".obsidian");
  if (!options.syncConfigDir && (dir === cfg || dir.startsWith(`${cfg}/`))) {
    return true;
  }

  for (const rawPattern of options.ignorePatterns) {
    const pattern = normalizeRelPath(rawPattern.trim());
    if (!pattern) continue;
    // Skip directory early if pattern covers its entire subtree
    if (pattern.endsWith("/**")) {
      const prefix = pattern.slice(0, -3);
      if (prefix && (dir === prefix || dir.startsWith(`${prefix}/`))) {
        return true;
      }
    } else if (!pattern.includes("*") && !pattern.includes("?")) {
      if (dir === pattern || dir.startsWith(`${pattern}/`)) {
        return true;
      }
    }
  }

  return false;
}

export class ObsidianVaultStorage implements VaultStorage {
  private readonly adapter: DataAdapter;

  constructor(app: App) {
    this.adapter = app.vault.adapter;
  }

  async listFiles(options: IgnoreOptions): Promise<Map<string, LocalFileItem>> {
    const result = new Map<string, LocalFileItem>();
    const queue: string[] = [""];

    while (queue.length > 0) {
      const dir = queue.shift()!;
      const listed = await this.adapter.list(dir || "/");

      for (const folder of listed.folders) {
        const relFolder = normalizeRelPath(folder);
        if (!relFolder || shouldSkipDirectory(relFolder, options)) {
          continue;
        }
        queue.push(relFolder);
      }

      for (const file of listed.files) {
        const relFile = normalizeRelPath(file);
        if (!relFile || shouldIgnorePath(relFile, options)) {
          continue;
        }
        const st = await this.adapter.stat(relFile);
        if (!st || st.type !== "file") {
          continue;
        }
        result.set(relFile, {
          path: relFile,
          size: st.size,
          mtime: st.mtime,
        });
      }
    }

    return result;
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const normalized = normalizeRelPath(relPath);
    const buffer = await this.adapter.readBinary(normalized);
    return new Uint8Array(buffer);
  }

  private async ensureParentDirs(relPath: string): Promise<void> {
    const parent = getParentDir(normalizeRelPath(relPath));
    if (!parent || parent === "/") return;

    const parts = parent.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const exists = await this.adapter.exists(current);
      if (!exists) {
        await this.adapter.mkdir(current);
      }
    }
  }

  async writeBinary(
    relPath: string,
    data: Uint8Array,
    mtimeMs?: number
  ): Promise<void> {
    const normalized = normalizeRelPath(relPath);
    await this.ensureParentDirs(normalized);
    let buffer: ArrayBuffer;
    if (
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength &&
      data.buffer instanceof ArrayBuffer
    ) {
      buffer = data.buffer;
    } else {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      buffer = copy.buffer;
    }
    await this.adapter.writeBinary(
      normalized,
      buffer,
      mtimeMs ? { mtime: Math.floor(mtimeMs) } : undefined
    );
  }

  async remove(relPath: string): Promise<void> {
    const normalized = normalizeRelPath(relPath);
    if (await this.adapter.exists(normalized)) {
      await this.adapter.remove(normalized);
    }
  }

  async stat(relPath: string): Promise<{ size: number; mtime: number } | null> {
    const normalized = normalizeRelPath(relPath);
    const st = await this.adapter.stat(normalized);
    if (!st || st.type !== "file") return null;
    return { size: st.size, mtime: st.mtime };
  }
}
