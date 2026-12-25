import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.mjs");
const PLUGIN_ID = "obsync-baidu-pan";

let tmpRoot = "";

function runInstaller(args: string[], extraEnv: Record<string, string> = {}) {
  return execFileSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, OBSIDIAN_VAULT: "", ...extraEnv },
    encoding: "utf8",
  });
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "obsync-install-test-"));
});

afterEach(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("install script", () => {
  it("prints help text cleanly with --help", () => {
    const out = runInstaller(["--help"]);
    expect(out).toContain("Usage:");
    expect(out).toContain("--vault <path>");
    expect(out).toContain("data.json");
  });

  it("copies plugin files into vault and preserves existing data.json", () => {
    const vault = path.join(tmpRoot, "vault");
    const pluginDir = path.join(vault, ".obsidian", "plugins", PLUGIN_ID);
    fs.mkdirSync(pluginDir, { recursive: true });
    const dataPath = path.join(pluginDir, "data.json");
    fs.writeFileSync(dataPath, '{"keep":true}', "utf8");

    runInstaller(["--skip-build", vault]);

    for (const file of ["manifest.json", "main.js", "styles.css"]) {
      const dest = path.join(pluginDir, file);
      expect(fs.existsSync(dest)).toBe(true);
      expect(fs.lstatSync(dest).isSymbolicLink()).toBe(false);
    }
    expect(fs.readFileSync(dataPath, "utf8")).toBe('{"keep":true}');
  });

  it("enables plugin in community-plugins.json without duplicates", () => {
    const vault = path.join(tmpRoot, "vault");
    const cfgDir = path.join(vault, ".obsidian");
    fs.mkdirSync(cfgDir, { recursive: true });
    const communityPath = path.join(cfgDir, "community-plugins.json");
    fs.writeFileSync(communityPath, JSON.stringify(["other-plugin"]), "utf8");

    runInstaller(["--skip-build", "--enable", "--vault", vault]);
    const list1 = JSON.parse(fs.readFileSync(communityPath, "utf8"));
    expect(list1).toEqual(["other-plugin", PLUGIN_ID]);

    runInstaller(["--skip-build", "--enable", "--vault", vault]);
    const list2 = JSON.parse(fs.readFileSync(communityPath, "utf8"));
    expect(list2).toEqual(["other-plugin", PLUGIN_ID]);
  });

  it("creates symlinks when --link is passed", () => {
    const vault = path.join(tmpRoot, "vault");
    fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });

    runInstaller(["--skip-build", "--link", vault]);

    const pluginDir = path.join(vault, ".obsidian", "plugins", PLUGIN_ID);
    for (const file of ["manifest.json", "main.js", "styles.css"]) {
      const dest = path.join(pluginDir, file);
      expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(dest)).toBe(
        fs.realpathSync(path.join(REPO_ROOT, file))
      );
    }
  });

  it("performs no writes with --dry-run", () => {
    const vault = path.join(tmpRoot, "vault");
    fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });

    const out = runInstaller(["--dry-run", "--enable", vault]);
    expect(out).toContain("[dry-run]");
    expect(
      fs.existsSync(path.join(vault, ".obsidian", "plugins", PLUGIN_ID))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(vault, ".obsidian", "community-plugins.json"))
    ).toBe(false);
  });

  it("rejects directory missing .obsidian unless --force is passed", () => {
    const vault = path.join(tmpRoot, "empty-dir");
    fs.mkdirSync(vault, { recursive: true });

    expect(() => runInstaller(["--skip-build", vault])).toThrow();
    expect(
      fs.existsSync(path.join(vault, ".obsidian", "plugins", PLUGIN_ID))
    ).toBe(false);

    runInstaller(["--skip-build", "--force", vault]);
    expect(
      fs.existsSync(
        path.join(vault, ".obsidian", "plugins", PLUGIN_ID, "manifest.json")
      )
    ).toBe(true);
  });

  it("supports OBSIDIAN_VAULT environment variable", () => {
    const vault = path.join(tmpRoot, "env-vault");
    fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });

    runInstaller(["--skip-build"], { OBSIDIAN_VAULT: vault });
    expect(
      fs.existsSync(
        path.join(vault, ".obsidian", "plugins", PLUGIN_ID, "main.js")
      )
    ).toBe(true);
  });
});
