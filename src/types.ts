export type ConflictStrategy =
  | "smart_merge"
  | "keep_both"
  | "newer_wins"
  | "local_wins"
  | "remote_wins";

export type SyncDirection =
  | "bidirectional"
  | "upload_only"
  | "download_only";

export interface PluginSettings {
  appKey: string;
  secretKey: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  remoteRootPath: string;
  vaultSubfolder: string;
  syncDirection: SyncDirection;
  conflictStrategy: ConflictStrategy;
  autoSyncEnabled: boolean;
  autoSyncIntervalMinutes: number;
  syncOnStartup: boolean;
  syncConfigDir: boolean;
  ignorePatterns: string[];
  concurrency: number;
  deleteProtectionPercent: number;
  maxFileSizeMB: number;
  showProgressModalOnManualSync: boolean;
  lastSyncAt: number;
  lastSyncSummary: string;
  accountName: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  appKey: "",
  secretKey: "",
  accessToken: "",
  refreshToken: "",
  tokenExpiresAt: 0,
  remoteRootPath: "/apps/obsync",
  vaultSubfolder: "",
  syncDirection: "bidirectional",
  conflictStrategy: "smart_merge",
  autoSyncEnabled: false,
  autoSyncIntervalMinutes: 15,
  syncOnStartup: false,
  syncConfigDir: false,
  ignorePatterns: [".git/**", ".DS_Store", "Thumbs.db", ".trash/**"],
  concurrency: 2,
  deleteProtectionPercent: 50,
  maxFileSizeMB: 0,
  showProgressModalOnManualSync: false,
  lastSyncAt: 0,
  lastSyncSummary: "",
  accountName: "",
};

export interface FileRecord {
  localMtime: number;
  localSize: number;
  localMd5: string;
  remoteFsId: number;
  remoteMtime: number;
  remoteSize: number;
  remoteMd5: string;
  syncedAt: number;
}

export interface SyncLogEntry {
  timestamp: number;
  durationMs: number;
  dryRun: boolean;
  direction: SyncDirection;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  autoMerged?: number;
  manualMerged?: number;
  unresolvedConflicts?: number;
  skipped: number;
  errors: string[];
  cancelled?: boolean;
  blockedReason?: string;
}

export interface PersistedData {
  settings: PluginSettings;
  syncState: Record<string, FileRecord>;
  syncLogs: SyncLogEntry[];
}

export interface RemoteFileItem {
  fs_id: number;
  path: string;
  server_filename: string;
  size: number;
  server_mtime: number;
  local_mtime?: number;
  isdir: number;
  md5?: string;
}

export interface LocalFileItem {
  path: string;
  size: number;
  mtime: number;
}

export type SyncActionType =
  | "skip"
  | "upload"
  | "download"
  | "delete_local"
  | "delete_remote"
  | "conflict_keep_both"
  | "merge";

export interface SyncPlanItem {
  path: string;
  action: SyncActionType;
  reason: string;
  local?: LocalFileItem;
  remote?: RemoteFileItem;
  conflictPath?: string;
}

export interface SyncProgressStats {
  uploaded: number;
  downloaded: number;
  autoMerged: number;
  manualMerged: number;
  conflicts: number;
  deletedLocal: number;
  deletedRemote: number;
  errors: number;
}

export interface SyncProgress {
  phase: "scanning" | "planning" | "syncing" | "deleting" | "done";
  current: number;
  total: number;
  message: string;
  direction?: "upload" | "download";
  transferredBytes?: number;
  totalBytes?: number;
  uploadedBytes?: number;
  downloadedBytes?: number;
  uploadSpeedBps?: number;
  downloadSpeedBps?: number;
  overallSpeedBps?: number;
  etaSeconds?: number | null;
  stats?: SyncProgressStats;
}

export interface SyncReport {
  startedAt: number;
  finishedAt: number;
  dryRun: boolean;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  autoMerged: number;
  manualMerged: number;
  unresolvedConflicts: number;
  skipped: number;
  errors: string[];
  cancelled: boolean;
}

export interface BaiduUserInfo {
  baidu_name?: string;
  netdisk_name?: string;
  avatar_url?: string;
  vip_type?: number;
  uk?: number;
}

export interface BaiduQuotaInfo {
  total: number;
  used: number;
  free: number;
  expire?: boolean;
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_url: string;
  qrcode_url?: string;
  expires_in: number;
  interval: number;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string;
}
