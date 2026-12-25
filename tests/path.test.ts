import { describe, expect, it } from "vitest";
import {
  buildConflictPath,
  formatBytes,
  fromRemotePath,
  normalizeRelPath,
  normalizeRemoteRoot,
  shouldIgnorePath,
  toRemotePath,
} from "../src/utils/path";

describe("path utilities", () => {
  it("normalizes relative and remote paths", () => {
    expect(normalizeRelPath("\\notes\\a//b.md/")).toBe("notes/a/b.md");
    expect(normalizeRemoteRoot("apps/obsync/")).toBe("/apps/obsync");
    expect(normalizeRemoteRoot("/apps/obsync/", "/vault1/")).toBe(
      "/apps/obsync/vault1"
    );
    expect(normalizeRemoteRoot("/")).toBe("/");
    expect(toRemotePath("/apps/obsync", "notes/hello.md")).toBe(
      "/apps/obsync/notes/hello.md"
    );
    expect(fromRemotePath("/apps/obsync", "/apps/obsync/notes/hello.md")).toBe(
      "notes/hello.md"
    );
    // Exact boundary check prevents prefix spoofing
    expect(fromRemotePath("/apps/obsync", "/apps/obsync2/a.md")).toBeNull();
  });

  it("builds conflict copy paths cleanly", () => {
    const date = new Date(2026, 11, 25, 9, 5, 3);
    expect(buildConflictPath("notes/daily.md", date)).toBe(
      "notes/daily.conflict-20261225-090503.md"
    );
    expect(buildConflictPath("README", date)).toBe(
      "README.conflict-20261225-090503"
    );
    expect(buildConflictPath(".gitignore", date)).toBe(
      ".gitignore.conflict-20261225-090503"
    );
  });

  it("applies ignore patterns and always excludes sensitive plugin files", () => {
    const baseOpts = {
      ignorePatterns: [".git/**", ".DS_Store", "*.tmp", ".trash/**"],
      syncConfigDir: false,
      configDir: ".obsidian",
      pluginId: "obsync-baidu-pan",
    };

    expect(shouldIgnorePath(".git/config", baseOpts)).toBe(true);
    expect(shouldIgnorePath("sub/.DS_Store", baseOpts)).toBe(true);
    expect(shouldIgnorePath("notes/draft.tmp", baseOpts)).toBe(true);
    expect(shouldIgnorePath(".trash/deleted.md", baseOpts)).toBe(true);
    expect(shouldIgnorePath(".obsidian/app.json", baseOpts)).toBe(true);
    expect(shouldIgnorePath("notes/real.md", baseOpts)).toBe(false);

    const syncCfgOpts = { ...baseOpts, syncConfigDir: true };
    expect(shouldIgnorePath(".obsidian/app.json", syncCfgOpts)).toBe(false);
    expect(shouldIgnorePath(".obsidian/workspace.json", syncCfgOpts)).toBe(true);
    expect(shouldIgnorePath(".obsidian/workspace-mobile.json", syncCfgOpts)).toBe(
      true
    );
    expect(
      shouldIgnorePath(".obsidian/plugins/obsync-baidu-pan/data.json", syncCfgOpts)
    ).toBe(true);
    expect(
      shouldIgnorePath(
        ".obsidian/plugins/obsync-baidu-pan/base-cache/abc123.base",
        syncCfgOpts
      )
    ).toBe(true);
  });

  it("formats byte sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.00 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.00 MB");
  });
});
