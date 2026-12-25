import { md5String } from "../utils/md5";
import { normalizeRelPath } from "../utils/path";
import { VaultStorage } from "./vault-adapter";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Stores last-synced text snapshots locally under
 * `<configDir>/plugins/<pluginId>/base-cache/<md5(relPath)>.base`
 * to power true 3-way auto-merging on conflicts.
 */
export class BaseSnapshotStore {
  private readonly vault: VaultStorage;
  private readonly baseDir: string;

  constructor(vault: VaultStorage, configDir: string, pluginId: string) {
    this.vault = vault;
    const cfg = normalizeRelPath(configDir || ".obsidian");
    this.baseDir = `${cfg}/plugins/${pluginId}/base-cache`;
  }

  snapshotPath(relPath: string): string {
    const normalized = normalizeRelPath(relPath);
    return `${this.baseDir}/${md5String(normalized)}.base`;
  }

  async get(relPath: string): Promise<string | null> {
    try {
      const path = this.snapshotPath(relPath);
      const st = await this.vault.stat(path);
      if (!st) return null;
      const bytes = await this.vault.readBinary(path);
      return decoder.decode(bytes);
    } catch {
      return null;
    }
  }

  async set(relPath: string, content: string | Uint8Array): Promise<void> {
    const path = this.snapshotPath(relPath);
    const bytes =
      typeof content === "string" ? encoder.encode(content) : content;
    await this.vault.writeBinary(path, bytes);
  }

  async remove(relPath: string): Promise<void> {
    try {
      await this.vault.remove(this.snapshotPath(relPath));
    } catch {
      // Best-effort cleanup
    }
  }

  async clearAll(trackedPaths: string[]): Promise<void> {
    for (const relPath of trackedPaths) {
      await this.remove(relPath);
    }
  }
}
