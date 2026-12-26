import { BaiduQuotaInfo, BaiduUserInfo, RemoteFileItem } from "../types";
import { EMPTY_MD5, md5 } from "../utils/md5";
import { getBaseName, getParentDir, normalizeRemoteRoot } from "../utils/path";
import {
  BaiduApiError,
  createBaiduError,
  DownloadCancelledError,
  isDlinkExpiredError,
  isPathNotFoundError,
  isPermissionError,
} from "./errors";
import {
  buildMultipartBody,
  encodeFormBody,
  HttpClient,
  HttpResponse,
} from "./http";

const PAN_API_BASE = "https://pan.baidu.com";
const PCS_UPLOAD_BASE = "https://d.pcs.baidu.com";
export const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB
export const DOWNLOAD_CHUNK_SIZE = 1 * 1024 * 1024; // 1 MB

export interface DownloadOptions {
  expectedSize?: number;
  chunkSize?: number;
  chunkConcurrency?: number;
  onChunkDownloaded?: (
    bytesDelta: number,
    startMs: number,
    endMs: number
  ) => void;
  shouldCancel?: () => boolean;
  refreshDlink?: () => Promise<string | null>;
}

const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const FILEMETAS_BATCH_SIZE = 100;
const DELETE_BATCH_SIZE = 50;
const LIST_PAGE_LIMIT = 1000;

export interface BaiduPanClientOptions {
  http: HttpClient;
  getAccessToken: () => Promise<string>;
  onAuthExpired?: () => Promise<string | null>;
  maxRetries?: number;
  baseRetryDelayMs?: number;
}

export interface FileMetaEntry {
  fs_id: number;
  dlink?: string;
  md5?: string;
  size: number;
  server_mtime: number;
}

interface RawXpanResponse {
  errno?: number;
  errmsg?: string;
  error_code?: number;
  error_msg?: string;
}

interface ListAllResponse extends RawXpanResponse {
  list?: RemoteFileItem[];
  has_more?: number | boolean;
  cursor?: number;
}

interface ListDirResponse extends RawXpanResponse {
  list?: RemoteFileItem[];
}

interface PrecreateResponse extends RawXpanResponse {
  uploadid?: string;
  return_type?: number;
  block_list?: number[];
  info?: Partial<RemoteFileItem>;
}

interface CreateResponse extends RawXpanResponse, Partial<RemoteFileItem> {}

interface FileMetasResponse extends RawXpanResponse {
  list?: FileMetaEntry[];
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendQueryParam(url: string, key: string, value: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

export class BaiduPanClient {
  private readonly http: HttpClient;
  private readonly getAccessToken: () => Promise<string>;
  private readonly onAuthExpired?: () => Promise<string | null>;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly ensuredDirs = new Set<string>();

  constructor(options: BaiduPanClientOptions) {
    this.http = options.http;
    this.getAccessToken = options.getAccessToken;
    this.onAuthExpired = options.onAuthExpired;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 400;
  }

  clearDirCache(): void {
    this.ensuredDirs.clear();
  }

  private parseXpanJson<T extends RawXpanResponse>(res: HttpResponse): T {
    let data: T;
    try {
      data = res.json<T>();
    } catch {
      if (res.status >= 400) {
        throw createBaiduError(res.status, res.text.slice(0, 200), res.status);
      }
      throw new Error(`无法解析百度网盘 API 响应: ${res.text.slice(0, 200)}`);
    }

    const errno = data.errno ?? data.error_code ?? 0;
    if (errno !== 0) {
      throw createBaiduError(errno, data.errmsg ?? data.error_msg, res.status);
    }
    if (res.status >= 400) {
      throw createBaiduError(res.status, res.text.slice(0, 200), res.status);
    }
    return data;
  }

  private async withRetryAndAuth<T>(
    fn: (token: string) => Promise<T>,
    maxRetriesOverride?: number
  ): Promise<T> {
    const maxRetries = maxRetriesOverride ?? this.maxRetries;
    let refreshed = false;
    let attempt = 0;

    while (true) {
      const token = await this.getAccessToken();
      if (!token) {
        throw createBaiduError(110, "尚未授权百度网盘");
      }

      try {
        return await fn(token);
      } catch (err) {
        if (err instanceof DownloadCancelledError) {
          throw err;
        }

        if (err instanceof BaiduApiError) {
          if (err.isAuthError && !refreshed && this.onAuthExpired) {
            refreshed = true;
            const newToken = await this.onAuthExpired();
            if (newToken) {
              continue;
            }
          }

          if (err.retryable && attempt < maxRetries) {
            const jitter = Math.floor(Math.random() * 150);
            const delay =
              Math.min(8000, this.baseRetryDelayMs * Math.pow(2, attempt)) +
              jitter;
            attempt++;
            await defaultSleep(delay);
            continue;
          }
          throw err;
        }

        // Retry transient native network/timeout errors thrown by requestUrl
        if (!(err instanceof SyntaxError) && attempt < maxRetries) {
          const jitter = Math.floor(Math.random() * 150);
          const delay =
            Math.min(8000, this.baseRetryDelayMs * Math.pow(2, attempt)) +
            jitter;
          attempt++;
          await defaultSleep(delay);
          continue;
        }
        throw err;
      }
    }
  }

  async getUserInfo(): Promise<BaiduUserInfo> {
    return this.withRetryAndAuth(async (token) => {
      const url = `${PAN_API_BASE}/rest/2.0/xpan/nas?method=uinfo&access_token=${encodeURIComponent(token)}`;
      const res = await this.http.request({ url, method: "GET" });
      return this.parseXpanJson<BaiduUserInfo & RawXpanResponse>(res);
    });
  }

  async getQuota(): Promise<BaiduQuotaInfo> {
    return this.withRetryAndAuth(async (token) => {
      const url =
        `${PAN_API_BASE}/api/quota?access_token=${encodeURIComponent(token)}` +
        `&checkfree=1&checkexpire=1`;
      const res = await this.http.request({ url, method: "GET" });
      return this.parseXpanJson<BaiduQuotaInfo & RawXpanResponse>(res);
    });
  }

  async createDir(remotePath: string): Promise<void> {
    const normalized = normalizeRemoteRoot(remotePath);
    if (normalized === "/") return;

    await this.withRetryAndAuth(async (token) => {
      const url = `${PAN_API_BASE}/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(token)}`;
      const body = encodeFormBody({
        path: normalized,
        size: 0,
        isdir: 1,
        rtype: 0,
      });
      const res = await this.http.request({
        url,
        method: "POST",
        contentType: FORM_CONTENT_TYPE,
        body,
      });
      try {
        this.parseXpanJson(res);
      } catch (err) {
        if (err instanceof BaiduApiError && err.errno === -8) {
          return;
        }
        throw err;
      }
    });
    this.ensuredDirs.add(normalized);
  }

  async ensureDir(remotePath: string): Promise<void> {
    const normalized = normalizeRemoteRoot(remotePath);
    if (normalized === "/" || this.ensuredDirs.has(normalized)) {
      return;
    }

    const parts = normalized.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = `${current}/${part}`;
      if (this.ensuredDirs.has(current)) continue;
      // Do not attempt to mkdir /apps itself if we only care about deeper dirs,
      // but tolerate permission/exists errors on top-level sandbox parents.
      if (current === "/apps") {
        this.ensuredDirs.add(current);
        continue;
      }
      await this.createDir(current);
    }
  }

  async listAllFiles(remoteBase: string): Promise<RemoteFileItem[]> {
    const base = normalizeRemoteRoot(remoteBase);
    try {
      return await this.listAllViaMultimedia(base);
    } catch (err) {
      if (isPathNotFoundError(err)) {
        return [];
      }
      if (isPermissionError(err)) {
        return this.listDirRecursive(base);
      }
      throw err;
    }
  }

  private async listAllViaMultimedia(
    remoteBase: string
  ): Promise<RemoteFileItem[]> {
    const byFsId = new Map<number, RemoteFileItem>();
    let cursor = 0;

    while (true) {
      const page = await this.withRetryAndAuth(async (token) => {
        const url =
          `${PAN_API_BASE}/rest/2.0/xpan/multimedia?method=listall` +
          `&access_token=${encodeURIComponent(token)}` +
          `&path=${encodeURIComponent(remoteBase)}` +
          `&recursion=1&start=${cursor}&limit=${LIST_PAGE_LIMIT}`;
        const res = await this.http.request({ url, method: "GET" });
        return this.parseXpanJson<ListAllResponse>(res);
      });

      const items = page.list ?? [];
      for (const item of items) {
        if (item.isdir === 0) {
          byFsId.set(item.fs_id, item);
        }
      }

      const hasMore = page.has_more === 1 || page.has_more === true;
      if (!hasMore) {
        break;
      }

      const nextCursor =
        typeof page.cursor === "number" ? page.cursor : cursor + items.length;
      if (nextCursor <= cursor) {
        break;
      }
      cursor = nextCursor;
    }

    return Array.from(byFsId.values());
  }

  private async listDirRecursive(
    remoteBase: string
  ): Promise<RemoteFileItem[]> {
    const byFsId = new Map<number, RemoteFileItem>();
    const queue: string[] = [remoteBase];
    const visited = new Set<string>([remoteBase]);

    while (queue.length > 0) {
      const dir = queue.shift()!;
      let start = 0;

      while (true) {
        let items: RemoteFileItem[];
        try {
          const page = await this.withRetryAndAuth(async (token) => {
            const url =
              `${PAN_API_BASE}/rest/2.0/xpan/file?method=list` +
              `&access_token=${encodeURIComponent(token)}` +
              `&dir=${encodeURIComponent(dir)}` +
              `&start=${start}&limit=${LIST_PAGE_LIMIT}`;
            const res = await this.http.request({ url, method: "GET" });
            return this.parseXpanJson<ListDirResponse>(res);
          });
          items = page.list ?? [];
        } catch (err) {
          if (isPathNotFoundError(err)) {
            break;
          }
          throw err;
        }

        for (const item of items) {
          if (item.isdir === 1) {
            if (!visited.has(item.path)) {
              visited.add(item.path);
              queue.push(item.path);
            }
          } else {
            byFsId.set(item.fs_id, item);
          }
        }

        if (items.length < LIST_PAGE_LIMIT) {
          break;
        }
        start += items.length;
      }
    }

    return Array.from(byFsId.values());
  }

  async uploadFile(
    remotePath: string,
    content: Uint8Array,
    localMtimeSec?: number,
    onChunkUploaded?: (
      bytesDelta: number,
      startMs: number,
      endMs: number,
      rapid?: boolean
    ) => void
  ): Promise<RemoteFileItem> {
    const uploadStart = Date.now();
    const normalizedPath = normalizeRemoteRoot(remotePath);
    const parentDir = getParentDir(normalizedPath);
    if (parentDir && parentDir !== "/") {
      await this.ensureDir(parentDir);
    }

    const totalSize = content.byteLength;
    const chunks: Uint8Array[] = [];
    const blockList: string[] = [];

    if (totalSize === 0) {
      blockList.push(EMPTY_MD5);
    } else {
      for (let offset = 0; offset < totalSize; offset += UPLOAD_CHUNK_SIZE) {
        const chunk = content.subarray(
          offset,
          Math.min(offset + UPLOAD_CHUNK_SIZE, totalSize)
        );
        chunks.push(chunk);
        blockList.push(md5(chunk));
      }
    }

    const blockListJson = JSON.stringify(blockList);

    // Step 1: Precreate (supports rapid upload)
    const precreate = await this.withRetryAndAuth(async (token) => {
      const url = `${PAN_API_BASE}/rest/2.0/xpan/file?method=precreate&access_token=${encodeURIComponent(token)}`;
      const params: Record<string, string | number> = {
        path: normalizedPath,
        size: totalSize,
        isdir: 0,
        autoinit: 1,
        rtype: 3, // overwrite existing file
        block_list: blockListJson,
      };
      if (localMtimeSec && localMtimeSec > 0) {
        params.local_mtime = Math.floor(localMtimeSec);
      }
      const res = await this.http.request({
        url,
        method: "POST",
        contentType: FORM_CONTENT_TYPE,
        body: encodeFormBody(params),
      });
      return this.parseXpanJson<PrecreateResponse>(res);
    });

    if (precreate.return_type === 2 && precreate.info) {
      const info = precreate.info;
      onChunkUploaded?.(totalSize, uploadStart, Date.now(), true);
      return {
        fs_id: info.fs_id ?? 0,
        path: info.path ?? normalizedPath,
        server_filename: info.server_filename ?? getBaseName(normalizedPath),
        size: info.size ?? totalSize,
        server_mtime: info.server_mtime ?? Math.floor(Date.now() / 1000),
        isdir: 0,
        md5: info.md5 ?? (totalSize === 0 ? EMPTY_MD5 : blockList[0]),
      };
    }

    const uploadId = precreate.uploadid;
    if (!uploadId) {
      throw new Error(`预上传未返回 uploadid: ${normalizedPath}`);
    }

    // Step 2: Upload chunks (skipped for 0-byte files)
    if (totalSize > 0) {
      const partSeqs =
        Array.isArray(precreate.block_list) && precreate.block_list.length > 0
          ? precreate.block_list
          : chunks.map((_, idx) => idx);

      for (const partseq of partSeqs) {
        const chunk = chunks[partseq];
        if (!chunk) continue;

        const chunkStart = Date.now();
        await this.withRetryAndAuth(async (token) => {
          const url =
            `${PCS_UPLOAD_BASE}/rest/2.0/pcs/superfile2?method=upload` +
            `&access_token=${encodeURIComponent(token)}` +
            `&type=tmpfile` +
            `&path=${encodeURIComponent(normalizedPath)}` +
            `&uploadid=${encodeURIComponent(uploadId)}` +
            `&partseq=${partseq}`;

          const { body, contentType } = buildMultipartBody(
            "file",
            getBaseName(normalizedPath) || "chunk",
            chunk
          );

          const res = await this.http.request({
            url,
            method: "POST",
            contentType,
            body,
          });
          this.parseXpanJson(res);
        });
        onChunkUploaded?.(chunk.byteLength, chunkStart, Date.now(), false);
      }
    }

    // Step 3: Commit file
    const created = await this.withRetryAndAuth(async (token) => {
      const url = `${PAN_API_BASE}/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(token)}`;
      const params: Record<string, string | number> = {
        path: normalizedPath,
        size: totalSize,
        isdir: 0,
        uploadid: uploadId,
        rtype: 3,
        block_list: blockListJson,
      };
      if (localMtimeSec && localMtimeSec > 0) {
        params.local_mtime = Math.floor(localMtimeSec);
      }
      const res = await this.http.request({
        url,
        method: "POST",
        contentType: FORM_CONTENT_TYPE,
        body: encodeFormBody(params),
      });
      return this.parseXpanJson<CreateResponse>(res);
    });

    return {
      fs_id: created.fs_id ?? 0,
      path: created.path ?? normalizedPath,
      server_filename: created.server_filename ?? getBaseName(normalizedPath),
      size: created.size ?? totalSize,
      server_mtime: created.server_mtime ?? Math.floor(Date.now() / 1000),
      isdir: 0,
      md5: created.md5 ?? (totalSize === 0 ? EMPTY_MD5 : undefined),
    };
  }

  async getFileMetas(fsIds: number[]): Promise<Map<number, FileMetaEntry>> {
    const result = new Map<number, FileMetaEntry>();
    const unique = Array.from(new Set(fsIds.filter((id) => id > 0)));
    if (unique.length === 0) return result;

    for (let i = 0; i < unique.length; i += FILEMETAS_BATCH_SIZE) {
      const batch = unique.slice(i, i + FILEMETAS_BATCH_SIZE);
      const resData = await this.withRetryAndAuth(async (token) => {
        const url =
          `${PAN_API_BASE}/rest/2.0/xpan/multimedia?method=filemetas` +
          `&access_token=${encodeURIComponent(token)}` +
          `&fsids=${encodeURIComponent(JSON.stringify(batch))}` +
          `&dlink=1`;
        const res = await this.http.request({ url, method: "GET" });
        return this.parseXpanJson<FileMetasResponse>(res);
      });

      for (const entry of resData.list ?? []) {
        result.set(entry.fs_id, entry);
      }
    }

    return result;
  }

  async downloadByDlink(
    dlink: string,
    options: DownloadOptions = {}
  ): Promise<Uint8Array> {
    const chunkSize =
      options.chunkSize && options.chunkSize > 0
        ? Math.floor(options.chunkSize)
        : DOWNLOAD_CHUNK_SIZE;
    const expectedSize = options.expectedSize ?? 0;
    const downloadMaxRetries = 5;
    let currentDlink = dlink;
    let dlinkRefreshCount = 0;

    const parseDownloadError = (res: HttpResponse): BaiduApiError => {
      let errno = res.status;
      let errmsg = res.text.slice(0, 200);
      try {
        const parsed = res.json<RawXpanResponse>();
        errno = parsed.errno ?? parsed.error_code ?? errno;
        errmsg = parsed.errmsg ?? parsed.error_msg ?? errmsg;
      } catch {
        // Non-JSON error body
      }
      return createBaiduError(errno, errmsg, res.status);
    };

    const withDlinkRefresh = async <T>(
      operation: (activeDlink: string) => Promise<T>
    ): Promise<T> => {
      while (true) {
        try {
          return await operation(currentDlink);
        } catch (err) {
          if (
            isDlinkExpiredError(err) &&
            options.refreshDlink &&
            dlinkRefreshCount < 3
          ) {
            dlinkRefreshCount++;
            const refreshed = await options.refreshDlink();
            if (refreshed) {
              currentDlink = refreshed;
              continue;
            }
          }
          throw err;
        }
      }
    };

    // Small or unknown-size files use a single GET request
    if (expectedSize <= chunkSize) {
      if (options.shouldCancel?.()) {
        throw new DownloadCancelledError();
      }
      const startMs = Date.now();
      const bytes = await withDlinkRefresh((activeDlink) =>
        this.withRetryAndAuth(async (token) => {
          if (options.shouldCancel?.()) {
            throw new DownloadCancelledError();
          }
          const url = appendQueryParam(activeDlink, "access_token", token);
          const res = await this.http.request({
            url,
            method: "GET",
            headers: {
              "User-Agent": "pan.baidu.com",
            },
          });
          if (res.status >= 400) {
            throw parseDownloadError(res);
          }
          return new Uint8Array(res.arrayBuffer);
        }, downloadMaxRetries)
      );
      options.onChunkDownloaded?.(bytes.byteLength, startMs, Date.now());
      return bytes;
    }

    // Large files use HTTP Range chunked download with independent per-chunk retries
    const ranges: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < expectedSize; start += chunkSize) {
      ranges.push({
        start,
        end: Math.min(start + chunkSize - 1, expectedSize - 1),
      });
    }

    const fetchRange = async (
      start: number,
      end: number,
      allowFullBody = false
    ): Promise<{
      status: number;
      bytes: Uint8Array;
      startMs: number;
      endMs: number;
    }> => {
      const expectedLen = end - start + 1;
      return withDlinkRefresh((activeDlink) =>
        this.withRetryAndAuth(async (token) => {
          if (options.shouldCancel?.()) {
            throw new DownloadCancelledError();
          }
          const startMs = Date.now();
          const url = appendQueryParam(activeDlink, "access_token", token);
          const res = await this.http.request({
            url,
            method: "GET",
            headers: {
              "User-Agent": "pan.baidu.com",
              Range: `bytes=${start}-${end}`,
            },
          });
          if (res.status >= 400) {
            throw parseDownloadError(res);
          }
          const bytes = new Uint8Array(res.arrayBuffer);
          const endMs = Date.now();

          if (allowFullBody && res.status === 200 && bytes.byteLength === expectedSize) {
            return { status: res.status, bytes, startMs, endMs };
          }
          if (bytes.byteLength !== expectedLen) {
            throw createBaiduError(
              31362,
              `分片长度不完整 (期望 ${expectedLen}，收到 ${bytes.byteLength})`,
              502
            );
          }
          return { status: res.status, bytes, startMs, endMs };
        }, downloadMaxRetries)
      );
    };

    // Probe chunk 0 first to detect whether the server honors Range headers
    const firstRange = ranges[0];
    const firstChunk = await fetchRange(firstRange.start, firstRange.end, true);
    if (firstChunk.status === 200 && firstChunk.bytes.byteLength === expectedSize) {
      options.onChunkDownloaded?.(
        firstChunk.bytes.byteLength,
        firstChunk.startMs,
        firstChunk.endMs
      );
      return firstChunk.bytes;
    }

    const output = new Uint8Array(expectedSize);
    output.set(firstChunk.bytes, 0);
    options.onChunkDownloaded?.(
      firstChunk.bytes.byteLength,
      firstChunk.startMs,
      firstChunk.endMs
    );

    const remaining = ranges.slice(1);
    const workerCount = Math.min(
      remaining.length,
      Math.min(3, Math.max(1, Math.floor(options.chunkConcurrency ?? 1)))
    );
    let cursor = 0;
    let firstError: unknown = null;

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(
        (async () => {
          while (cursor < remaining.length && !firstError) {
            if (options.shouldCancel?.()) {
              firstError = new DownloadCancelledError();
              return;
            }
            const range = remaining[cursor++];
            try {
              const chunk = await fetchRange(range.start, range.end, false);
              output.set(chunk.bytes, range.start);
              options.onChunkDownloaded?.(
                chunk.bytes.byteLength,
                chunk.startMs,
                chunk.endMs
              );
            } catch (err) {
              if (!firstError) {
                firstError = err;
              }
              return;
            }
          }
        })()
      );
    }

    await Promise.all(workers);
    if (firstError) {
      throw firstError;
    }
    return output;
  }

  async downloadFile(
    fsId: number,
    options: DownloadOptions = {}
  ): Promise<Uint8Array> {
    const metas = await this.getFileMetas([fsId]);
    const meta = metas.get(fsId);
    if (!meta || !meta.dlink) {
      throw new Error(`未获取到文件的下载链接 (fs_id=${fsId})`);
    }
    return this.downloadByDlink(meta.dlink, {
      ...options,
      expectedSize: options.expectedSize ?? meta.size,
      refreshDlink:
        options.refreshDlink ??
        (async () => {
          const refreshed = await this.getFileMetas([fsId]);
          return refreshed.get(fsId)?.dlink ?? null;
        }),
    });
  }

  async deleteRemotePaths(remotePaths: string[]): Promise<void> {
    const unique = Array.from(
      new Set(remotePaths.map((p) => normalizeRemoteRoot(p)).filter((p) => p !== "/"))
    );
    if (unique.length === 0) return;

    for (let i = 0; i < unique.length; i += DELETE_BATCH_SIZE) {
      const batch = unique.slice(i, i + DELETE_BATCH_SIZE);
      await this.withRetryAndAuth(async (token) => {
        const url =
          `${PAN_API_BASE}/rest/2.0/xpan/file?method=filemanager` +
          `&access_token=${encodeURIComponent(token)}&opera=delete`;
        const body = encodeFormBody({
          async: 0,
          filelist: JSON.stringify(batch),
        });
        const res = await this.http.request({
          url,
          method: "POST",
          contentType: FORM_CONTENT_TYPE,
          body,
        });
        this.parseXpanJson(res);
      });
    }
  }
}
