import {
  ConflictStrategy,
  FileRecord,
  LocalFileItem,
  RemoteFileItem,
  SyncDirection,
  SyncPlanItem,
} from "../types";
import { buildConflictPath } from "../utils/path";

export const DEFAULT_MTIME_TOLERANCE_MS = 2000;

export interface PlanSyncParams {
  localFiles: Map<string, LocalFileItem>;
  remoteFiles: Map<string, RemoteFileItem>;
  prevState: Record<string, FileRecord>;
  direction: SyncDirection;
  conflictStrategy: ConflictStrategy;
  mtimeToleranceMs?: number;
  maxFileSizeBytes?: number;
  now?: Date;
}

export function hasLocalChanged(
  local: LocalFileItem,
  prev: FileRecord,
  toleranceMs: number
): boolean {
  return (
    local.size !== prev.localSize ||
    Math.abs(local.mtime - prev.localMtime) > toleranceMs
  );
}

export function hasRemoteChanged(
  remote: RemoteFileItem,
  prev: FileRecord,
  toleranceMs: number
): boolean {
  if (remote.fs_id !== prev.remoteFsId) return true;
  if (remote.size !== prev.remoteSize) return true;
  if (Math.abs(remote.server_mtime * 1000 - prev.remoteMtime) > toleranceMs) {
    return true;
  }
  if (remote.md5 && prev.remoteMd5 && remote.md5 !== prev.remoteMd5) {
    return true;
  }
  return false;
}

function resolveConflict(
  path: string,
  local: LocalFileItem,
  remote: RemoteFileItem,
  strategy: ConflictStrategy,
  now: Date
): SyncPlanItem {
  switch (strategy) {
    case "smart_merge":
      return {
        path,
        action: "merge",
        reason: "双端冲突（智能三向合并）",
        local,
        remote,
        conflictPath: buildConflictPath(path, now),
      };
    case "local_wins":
      return {
        path,
        action: "upload",
        reason: "双端冲突（策略：本地优先）",
        local,
        remote,
      };
    case "remote_wins":
      return {
        path,
        action: "download",
        reason: "双端冲突（策略：云端优先）",
        local,
        remote,
      };
    case "newer_wins": {
      const remoteMs = remote.server_mtime * 1000;
      if (local.mtime >= remoteMs) {
        return {
          path,
          action: "upload",
          reason: "双端冲突（策略：较新优先，本地更新）",
          local,
          remote,
        };
      }
      return {
        path,
        action: "download",
        reason: "双端冲突（策略：较新优先，云端更新）",
        local,
        remote,
      };
    }
    case "keep_both":
    default:
      return {
        path,
        action: "conflict_keep_both",
        reason: "双端冲突（保留双份副本）",
        local,
        remote,
        conflictPath: buildConflictPath(path, now),
      };
  }
}

export function planSync(params: PlanSyncParams): SyncPlanItem[] {
  const {
    localFiles,
    remoteFiles,
    prevState,
    direction,
    conflictStrategy,
    mtimeToleranceMs = DEFAULT_MTIME_TOLERANCE_MS,
    maxFileSizeBytes = 0,
    now = new Date(),
  } = params;

  const allPaths = new Set<string>([
    ...localFiles.keys(),
    ...remoteFiles.keys(),
  ]);
  const sortedPaths = Array.from(allPaths).sort((a, b) => a.localeCompare(b));
  const items: SyncPlanItem[] = [];

  for (const path of sortedPaths) {
    const local = localFiles.get(path);
    const remote = remoteFiles.get(path);
    const prev = prevState[path];

    if (
      maxFileSizeBytes > 0 &&
      ((local && local.size > maxFileSizeBytes) ||
        (remote && remote.size > maxFileSizeBytes))
    ) {
      items.push({
        path,
        action: "skip",
        reason: "超过单文件大小上限",
        local,
        remote,
      });
      continue;
    }

    if (direction === "upload_only") {
      if (local && !remote) {
        items.push({ path, action: "upload", reason: "仅本地存在，上传到云端", local });
      } else if (!local && remote && prev) {
        items.push({
          path,
          action: "delete_remote",
          reason: "本地已删除，同步删除云端",
          remote,
        });
      } else if (local && remote) {
        if (!prev) {
          items.push({
            path,
            action: "upload",
            reason: "首次单向上传覆盖云端",
            local,
            remote,
          });
        } else if (hasLocalChanged(local, prev, mtimeToleranceMs)) {
          items.push({
            path,
            action: "upload",
            reason: "本地有修改，上传到云端",
            local,
            remote,
          });
        } else {
          items.push({ path, action: "skip", reason: "未变化", local, remote });
        }
      } else if (remote) {
        items.push({ path, action: "skip", reason: "仅上传模式忽略云端新增", remote });
      }
      continue;
    }

    if (direction === "download_only") {
      if (!local && remote) {
        items.push({
          path,
          action: "download",
          reason: "仅云端存在，下载到本地",
          remote,
        });
      } else if (local && !remote && prev) {
        items.push({
          path,
          action: "delete_local",
          reason: "云端已删除，同步删除本地",
          local,
        });
      } else if (local && remote) {
        if (!prev) {
          items.push({
            path,
            action: "download",
            reason: "首次单向下载覆盖本地",
            local,
            remote,
          });
        } else if (hasRemoteChanged(remote, prev, mtimeToleranceMs)) {
          items.push({
            path,
            action: "download",
            reason: "云端有修改，下载到本地",
            local,
            remote,
          });
        } else {
          items.push({ path, action: "skip", reason: "未变化", local, remote });
        }
      } else if (local) {
        items.push({ path, action: "skip", reason: "仅下载模式忽略本地新增", local });
      }
      continue;
    }

    // Bidirectional 3-way sync
    if (local && !remote) {
      if (prev && !hasLocalChanged(local, prev, mtimeToleranceMs)) {
        items.push({
          path,
          action: "delete_local",
          reason: "云端已删除且本地未修改",
          local,
        });
      } else if (prev) {
        items.push({
          path,
          action: "upload",
          reason: "云端已删除但本地有修改，重新上传保留",
          local,
        });
      } else {
        items.push({ path, action: "upload", reason: "本地新增文件", local });
      }
      continue;
    }

    if (!local && remote) {
      if (prev && !hasRemoteChanged(remote, prev, mtimeToleranceMs)) {
        items.push({
          path,
          action: "delete_remote",
          reason: "本地已删除且云端未修改",
          remote,
        });
      } else if (prev) {
        items.push({
          path,
          action: "download",
          reason: "本地已删除但云端有修改，重新下载保留",
          remote,
        });
      } else {
        items.push({ path, action: "download", reason: "云端新增文件", remote });
      }
      continue;
    }

    if (local && remote) {
      if (!prev) {
        items.push(resolveConflict(path, local, remote, conflictStrategy, now));
        continue;
      }

      const localDirty = hasLocalChanged(local, prev, mtimeToleranceMs);
      const remoteDirty = hasRemoteChanged(remote, prev, mtimeToleranceMs);

      if (!localDirty && !remoteDirty) {
        items.push({ path, action: "skip", reason: "双端未变化", local, remote });
      } else if (localDirty && !remoteDirty) {
        items.push({ path, action: "upload", reason: "本地已修改", local, remote });
      } else if (!localDirty && remoteDirty) {
        items.push({ path, action: "download", reason: "云端已修改", local, remote });
      } else {
        items.push(resolveConflict(path, local, remote, conflictStrategy, now));
      }
    }
  }

  return items;
}

export interface DeleteProtectionResult {
  blocked: boolean;
  deleteCount: number;
  percent: number;
}

export function evaluateDeleteProtection(
  plan: SyncPlanItem[],
  trackedCount: number,
  maxDeletePercent: number
): DeleteProtectionResult {
  const deleteCount = plan.filter(
    (item) => item.action === "delete_local" || item.action === "delete_remote"
  ).length;

  if (maxDeletePercent <= 0 || trackedCount <= 0 || deleteCount < 5) {
    return {
      blocked: false,
      deleteCount,
      percent: trackedCount > 0 ? Math.round((deleteCount / trackedCount) * 100) : 0,
    };
  }

  const percent = (deleteCount / trackedCount) * 100;
  return {
    blocked: percent > maxDeletePercent,
    deleteCount,
    percent: Math.round(percent * 10) / 10,
  };
}
