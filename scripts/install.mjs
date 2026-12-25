#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const PLUGIN_FILES = ["manifest.json", "main.js", "styles.css"];

function getRepoRoot() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, "..");
}

export function expandHome(inputPath) {
  const trimmed = inputPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function parseArgs(argv) {
  const opts = {
    vaultPath: "",
    configDir: ".obsidian",
    skipBuild: false,
    link: false,
    enable: false,
    force: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--link" || arg === "--symlink") {
      opts.link = true;
    } else if (arg === "--enable") {
      opts.enable = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--vault") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing value for --vault");
      }
      opts.vaultPath = next;
    } else if (arg.startsWith("--vault=")) {
      opts.vaultPath = arg.slice("--vault=".length);
    } else if (arg === "--config-dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing value for --config-dir");
      }
      opts.configDir = next;
    } else if (arg.startsWith("--config-dir=")) {
      opts.configDir = arg.slice("--config-dir=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!opts.vaultPath) {
      opts.vaultPath = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  return opts;
}

export function printUsage() {
  console.log(`Obsync - Baidu Netdisk Sync Plugin Installer

Usage:
  node scripts/install.mjs [options] [vault-path]
  ./install.sh [options] [vault-path]
  npm run install-plugin -- [options] [vault-path]

Examples:
  ./install.sh /path/to/your/vault
  npm run install-plugin -- --vault /path/to/your/vault --enable
  node scripts/install.mjs --vault "C:\\path\\to\\your\\vault" --enable
  OBSIDIAN_VAULT=/path/to/your/vault ./install.sh --link

Options:
  --vault <path>       Target Obsidian vault directory (or set OBSIDIAN_VAULT)
  --config-dir <name>  Obsidian config directory name (default: .obsidian)
  --skip-build         Skip running "npm run build" and use existing main.js
  --link, --symlink    Symlink plugin files instead of copying (for dev mode)
  --enable             Add plugin ID to <config-dir>/community-plugins.json
  --force              Create <config-dir> if it does not already exist
  --dry-run            Show planned actions without modifying any files
  -h, --help           Show this help message

Note:
  Only manifest.json, main.js, and styles.css are installed.
  Any existing data.json inside the target plugin folder is left untouched.
`);
}

function readManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error("manifest.json not found in repository root.");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest.id || typeof manifest.id !== "string") {
    throw new Error("Invalid manifest.json: missing string field \"id\".");
  }
  return {
    id: manifest.id,
    name: manifest.name || manifest.id,
    version: manifest.version || "0.0.0",
  };
}

async function promptForVaultPath() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question(
      "Enter the path to your Obsidian vault: "
    );
    return answer.trim();
  } finally {
    rl.close();
  }
}

function runBuild(repoRoot) {
  const nodeModulesPath = path.join(repoRoot, "node_modules");
  if (!fs.existsSync(nodeModulesPath)) {
    throw new Error(
      "Dependencies not installed (node_modules missing). Run \"npm install\" first or pass --skip-build."
    );
  }

  console.log("Building plugin (npm run build)...");
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npmCmd, ["run", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  if (result.error) {
    throw new Error(`Failed to execute ${npmCmd}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Build failed with exit code ${result.status ?? 1}.`);
  }
}

function removeExistingEntry(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(targetPath);
    } else if (stat.isDirectory()) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      throw err;
    }
  }
}

function installFiles(repoRoot, targetPluginDir, opts) {
  const missing = PLUGIN_FILES.filter(
    (file) => !fs.existsSync(path.join(repoRoot, file))
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required build file(s): ${missing.join(", ")}. Run "npm run build" first.`
    );
  }

  if (opts.dryRun) {
    console.log(`[dry-run] Would create directory: ${targetPluginDir}`);
    for (const file of PLUGIN_FILES) {
      const action = opts.link ? "symlink" : "copy";
      console.log(
        `[dry-run] Would ${action}: ${file} -> ${path.join(targetPluginDir, file)}`
      );
    }
    return;
  }

  fs.mkdirSync(targetPluginDir, { recursive: true });
  for (const file of PLUGIN_FILES) {
    const src = path.join(repoRoot, file);
    const dest = path.join(targetPluginDir, file);
    removeExistingEntry(dest);
    if (opts.link) {
      fs.symlinkSync(src, dest);
      console.log(`Linked ${file}`);
    } else {
      fs.copyFileSync(src, dest);
      console.log(`Copied ${file}`);
    }
  }
}

function enableInCommunityPlugins(configDirPath, pluginId, dryRun) {
  const communityPluginsPath = path.join(
    configDirPath,
    "community-plugins.json"
  );
  let plugins = [];
  if (fs.existsSync(communityPluginsPath)) {
    const raw = fs.readFileSync(communityPluginsPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error(
          `Expected JSON array in ${communityPluginsPath}, refusing to overwrite.`
        );
      }
      plugins = parsed;
    }
  }

  if (plugins.includes(pluginId)) {
    console.log(`Plugin "${pluginId}" is already listed in community-plugins.json.`);
    return;
  }

  if (dryRun) {
    console.log(
      `[dry-run] Would add "${pluginId}" to ${communityPluginsPath}`
    );
    return;
  }

  plugins.push(pluginId);
  fs.mkdirSync(configDirPath, { recursive: true });
  fs.writeFileSync(
    communityPluginsPath,
    `${JSON.stringify(plugins, null, 2)}\n`,
    "utf8"
  );
  console.log(`Enabled "${pluginId}" in community-plugins.json.`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const repoRoot = getRepoRoot();
  const manifest = readManifest(repoRoot);

  let rawVaultPath = opts.vaultPath || process.env.OBSIDIAN_VAULT || "";
  if (!rawVaultPath && process.stdin.isTTY) {
    rawVaultPath = await promptForVaultPath();
  }

  if (!rawVaultPath) {
    console.error("Error: No Obsidian vault path provided.\n");
    printUsage();
    process.exitCode = 1;
    return;
  }

  const vaultPath = path.resolve(expandHome(rawVaultPath));
  if (!fs.existsSync(vaultPath) || !fs.statSync(vaultPath).isDirectory()) {
    throw new Error(`Vault directory does not exist: ${vaultPath}`);
  }

  const cleanConfigDir = opts.configDir.trim();
  if (
    !cleanConfigDir ||
    cleanConfigDir.includes("/") ||
    cleanConfigDir.includes("\\") ||
    cleanConfigDir === "." ||
    cleanConfigDir === ".."
  ) {
    throw new Error(`Invalid --config-dir value: "${opts.configDir}"`);
  }

  const configDirPath = path.join(vaultPath, cleanConfigDir);
  if (!fs.existsSync(configDirPath) && !opts.force) {
    throw new Error(
      `Config directory not found: ${configDirPath}\n` +
        `Please verify this is an Obsidian vault, or pass --force to create it.`
    );
  }

  if (!opts.skipBuild && !opts.dryRun) {
    runBuild(repoRoot);
  } else if (opts.dryRun && !opts.skipBuild) {
    console.log("[dry-run] Would run: npm run build");
  }

  const targetPluginDir = path.join(configDirPath, "plugins", manifest.id);
  installFiles(repoRoot, targetPluginDir, opts);

  if (opts.enable) {
    enableInCommunityPlugins(configDirPath, manifest.id, opts.dryRun);
  }

  console.log("");
  if (opts.dryRun) {
    console.log(
      `[dry-run] Complete. Plugin "${manifest.id}" (v${manifest.version}) would be installed to:\n  ${targetPluginDir}`
    );
  } else {
    console.log(
      `Installed ${manifest.name} (${manifest.id} v${manifest.version}) to:\n  ${targetPluginDir}\n` +
        `Next steps:\n` +
        `  1. Reload Obsidian (or restart it).\n` +
        `  2. ${opts.enable ? "Confirm the plugin is active" : `Enable "${manifest.name}"`} under Settings -> Community plugins.\n` +
        `  3. Configure your own Baidu Netdisk AppKey and SecretKey, then authorize.`
    );
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
