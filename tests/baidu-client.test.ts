import { describe, expect, it, vi } from "vitest";
import { BaiduAuthClient } from "../src/baidu/auth";
import { BaiduPanClient, UPLOAD_CHUNK_SIZE } from "../src/baidu/client";
import { HttpClient, HttpRequest, HttpResponse } from "../src/baidu/http";

function makeResponse(
  data: unknown,
  options?: { status?: number; binary?: Uint8Array }
): HttpResponse {
  const status = options?.status ?? 200;
  const text = typeof data === "string" ? data : JSON.stringify(data);
  const bytes = options?.binary ?? new TextEncoder().encode(text);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    status,
    headers: {},
    text,
    arrayBuffer: copy.buffer,
    json<T = unknown>(): T {
      return (typeof data === "string" ? JSON.parse(data) : data) as T;
    },
  };
}

class MockHttpClient implements HttpClient {
  public requests: HttpRequest[] = [];
  constructor(
    private readonly handler: (req: HttpRequest, idx: number) => HttpResponse | Promise<HttpResponse>
  ) {}

  async request(req: HttpRequest): Promise<HttpResponse> {
    const idx = this.requests.length;
    this.requests.push(req);
    return this.handler(req, idx);
  }
}

describe("BaiduAuthClient", () => {
  it("requests device code and polls pending -> success", async () => {
    const http = new MockHttpClient((req) => {
      if (req.url.includes("/device/code")) {
        return makeResponse({
          device_code: "dev123",
          user_code: "ABCD",
          verification_url: "https://openapi.baidu.com/device",
          expires_in: 300,
          interval: 5,
        });
      }
      if (req.url.includes("grant_type=device_token")) {
        if (http.requests.length === 2) {
          return makeResponse({ error: "authorization_pending" });
        }
        return makeResponse({
          access_token: "acc-token",
          refresh_token: "ref-token",
          expires_in: 2592000,
        });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    });

    const auth = new BaiduAuthClient(http);
    const dev = await auth.requestDeviceCode("my-key");
    expect(dev.user_code).toBe("ABCD");

    const p1 = await auth.pollDeviceToken("my-key", "my-secret", dev.device_code);
    expect(p1.status).toBe("pending");

    const p2 = await auth.pollDeviceToken("my-key", "my-secret", dev.device_code);
    expect(p2.status).toBe("success");
    expect(p2.token?.access_token).toBe("acc-token");
  });

  it("exchanges OOB auth code and refreshes token", async () => {
    const http = new MockHttpClient((req) => {
      if (req.url.includes("grant_type=authorization_code")) {
        return makeResponse({
          access_token: "acc1",
          refresh_token: "ref1",
          expires_in: 3600,
        });
      }
      if (req.url.includes("grant_type=refresh_token")) {
        return makeResponse({
          access_token: "acc2",
          refresh_token: "ref2",
          expires_in: 3600,
        });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    });

    const auth = new BaiduAuthClient(http);
    expect(auth.buildAuthCodeUrl("appk")).toContain("redirect_uri=oob");

    const t1 = await auth.exchangeAuthCode("appk", "sec", "code123");
    expect(t1.access_token).toBe("acc1");

    const t2 = await auth.refreshAccessToken("appk", "sec", "ref1");
    expect(t2.access_token).toBe("acc2");
  });
});

describe("BaiduPanClient", () => {
  it("auto-refreshes token on errno 111 and retries on errno 31034", async () => {
    let token = "old-token";
    let calls = 0;
    const http = new MockHttpClient((req) => {
      calls++;
      if (calls === 1) {
        expect(req.url).toContain("access_token=old-token");
        return makeResponse({ errno: 111, errmsg: "token expired" });
      }
      if (calls === 2) {
        expect(req.url).toContain("access_token=new-token");
        return makeResponse({ errno: 31034, errmsg: "rate limit" });
      }
      return makeResponse({ errno: 0, netdisk_name: "Tester" });
    });

    const onAuthExpired = vi.fn(async () => {
      token = "new-token";
      return token;
    });

    const client = new BaiduPanClient({
      http,
      getAccessToken: async () => token,
      onAuthExpired,
      baseRetryDelayMs: 1,
    });

    const info = await client.getUserInfo();
    expect(info.netdisk_name).toBe("Tester");
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(calls).toBe(3);
  });

  it("handles listall cursor pagination, -9 empty dir, and 20020 fallback", async () => {
    // 1. Cursor pagination with deduplication
    const httpPaged = new MockHttpClient((req) => {
      if (req.url.includes("start=0")) {
        return makeResponse({
          errno: 0,
          has_more: 1,
          cursor: 2,
          list: [
            { fs_id: 1, path: "/apps/obsync/a.md", server_filename: "a.md", size: 10, server_mtime: 100, isdir: 0 },
            { fs_id: 2, path: "/apps/obsync/sub", server_filename: "sub", size: 0, server_mtime: 100, isdir: 1 },
          ],
        });
      }
      return makeResponse({
        errno: 0,
        has_more: 0,
        list: [
          { fs_id: 1, path: "/apps/obsync/a.md", server_filename: "a.md", size: 10, server_mtime: 100, isdir: 0 },
          { fs_id: 3, path: "/apps/obsync/sub/b.md", server_filename: "b.md", size: 20, server_mtime: 101, isdir: 0 },
        ],
      });
    });

    const clientPaged = new BaiduPanClient({
      http: httpPaged,
      getAccessToken: async () => "t",
    });
    const files = await clientPaged.listAllFiles("/apps/obsync");
    expect(files.map((f) => f.fs_id)).toEqual([1, 3]);

    // 2. Empty/non-existent folder returns []
    const httpEmpty = new MockHttpClient(() => makeResponse({ errno: -9 }));
    const clientEmpty = new BaiduPanClient({
      http: httpEmpty,
      getAccessToken: async () => "t",
    });
    expect(await clientEmpty.listAllFiles("/apps/obsync")).toEqual([]);

    // 3. 20020 falls back to recursive method=list
    const httpFallback = new MockHttpClient((req) => {
      if (req.url.includes("method=listall")) {
        return makeResponse({ errno: 20020 });
      }
      if (req.url.includes("dir=%2Fapps%2Fobsync%2Fnested")) {
        return makeResponse({
          errno: 0,
          list: [
            { fs_id: 9, path: "/apps/obsync/nested/c.md", server_filename: "c.md", size: 5, server_mtime: 102, isdir: 0 },
          ],
        });
      }
      return makeResponse({
        errno: 0,
        list: [
          { fs_id: 8, path: "/apps/obsync/nested", server_filename: "nested", size: 0, server_mtime: 100, isdir: 1 },
        ],
      });
    });
    const clientFallback = new BaiduPanClient({
      http: httpFallback,
      getAccessToken: async () => "t",
    });
    const fallbackFiles = await clientFallback.listAllFiles("/apps/obsync");
    expect(fallbackFiles.map((f) => f.path)).toEqual(["/apps/obsync/nested/c.md"]);
  });

  it("uploads 0-byte file without superfile2, multi-chunk >4MB file, and rapid upload", async () => {
    // 0-byte file
    const httpEmpty = new MockHttpClient((req) => {
      if (req.url.includes("method=create") && String(req.body).includes("isdir=1")) {
        return makeResponse({ errno: 0 });
      }
      if (req.url.includes("method=precreate")) {
        return makeResponse({ errno: 0, return_type: 1, uploadid: "up0" });
      }
      if (req.url.includes("method=create")) {
        return makeResponse({ errno: 0, fs_id: 10, path: "/apps/obsync/empty.md", size: 0, server_mtime: 100 });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });
    const clientEmpty = new BaiduPanClient({ http: httpEmpty, getAccessToken: async () => "t" });
    const emptyRes = await clientEmpty.uploadFile("/apps/obsync/empty.md", new Uint8Array(0));
    expect(emptyRes.fs_id).toBe(10);
    expect(httpEmpty.requests.some((r) => r.url.includes("superfile2"))).toBe(false);

    // Multi-chunk (>4MB) file
    const bigData = new Uint8Array(UPLOAD_CHUNK_SIZE + 128);
    bigData.fill(65);
    const httpChunked = new MockHttpClient((req) => {
      if (req.url.includes("isdir=1") || String(req.body).includes("isdir=1")) {
        return makeResponse({ errno: 0 });
      }
      if (req.url.includes("method=precreate")) {
        return makeResponse({ errno: 0, return_type: 1, uploadid: "upBig", block_list: [0, 1] });
      }
      if (req.url.includes("superfile2")) {
        return makeResponse({ errno: 0, md5: "chunkmd5" });
      }
      if (req.url.includes("method=create")) {
        return makeResponse({
          errno: 0,
          fs_id: 20,
          path: "/apps/obsync/big.bin",
          size: bigData.byteLength,
          server_mtime: 200,
        });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });
    const clientChunked = new BaiduPanClient({ http: httpChunked, getAccessToken: async () => "t" });
    const chunkEvents: Array<{ bytes: number; rapid?: boolean }> = [];
    const chunkedRes = await clientChunked.uploadFile(
      "/apps/obsync/big.bin",
      bigData,
      undefined,
      (bytes, _start, _end, rapid) => {
        chunkEvents.push({ bytes, rapid });
      }
    );
    expect(chunkedRes.fs_id).toBe(20);
    const superUploads = httpChunked.requests.filter((r) => r.url.includes("superfile2"));
    expect(superUploads.length).toBe(2);
    expect(chunkEvents).toEqual([
      { bytes: UPLOAD_CHUNK_SIZE, rapid: false },
      { bytes: 128, rapid: false },
    ]);

    // Rapid upload (return_type === 2)
    const httpRapid = new MockHttpClient((req) => {
      if (String(req.body).includes("isdir=1")) {
        return makeResponse({ errno: 0 });
      }
      if (req.url.includes("method=precreate")) {
        return makeResponse({
          errno: 0,
          return_type: 2,
          info: { fs_id: 30, path: "/apps/obsync/fast.md", size: 3, server_mtime: 300 },
        });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });
    const clientRapid = new BaiduPanClient({ http: httpRapid, getAccessToken: async () => "t" });
    const rapidEvents: Array<{ bytes: number; rapid?: boolean }> = [];
    const rapidRes = await clientRapid.uploadFile(
      "/apps/obsync/fast.md",
      new TextEncoder().encode("abc"),
      undefined,
      (bytes, _start, _end, rapid) => {
        rapidEvents.push({ bytes, rapid });
      }
    );
    expect(rapidRes.fs_id).toBe(30);
    expect(rapidEvents).toEqual([{ bytes: 3, rapid: true }]);
    expect(httpRapid.requests.some((r) => r.url.includes("superfile2"))).toBe(false);
    expect(httpRapid.requests.some((r) => r.url.includes("method=create") && String(r.body).includes("isdir=0"))).toBe(false);
  });

  it("downloads file via filemetas with User-Agent pan.baidu.com and deletes in batches", async () => {
    const payload = new TextEncoder().encode("hello cloud");
    const http = new MockHttpClient((req) => {
      if (req.url.includes("method=filemetas")) {
        return makeResponse({
          errno: 0,
          list: [
            {
              fs_id: 42,
              dlink: "https://d.pcs.baidu.com/file/42?fid=abc",
              size: payload.byteLength,
              server_mtime: 1000,
            },
          ],
        });
      }
      if (req.url.includes("d.pcs.baidu.com/file/42")) {
        expect(req.headers?.["User-Agent"]).toBe("pan.baidu.com");
        expect(req.url).toContain("access_token=tok");
        return makeResponse("", { binary: payload });
      }
      if (req.url.includes("opera=delete")) {
        return makeResponse({ errno: 0 });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });

    const client = new BaiduPanClient({ http, getAccessToken: async () => "tok" });
    const downloaded = await client.downloadFile(42);
    expect(new TextDecoder().decode(downloaded)).toBe("hello cloud");

    const paths = Array.from({ length: 60 }, (_, i) => `/apps/obsync/f${i}.md`);
    await client.deleteRemotePaths(paths);
    const deleteCalls = http.requests.filter((r) => r.url.includes("opera=delete"));
    expect(deleteCalls.length).toBe(2);
  });

  it("downloads large files via HTTP Range chunks with per-chunk retry, 200 fallback, and cancel", async () => {
    const full = new TextEncoder().encode("0123456789abcdefghijKLMNO"); // 25 bytes

    // 1. 206 Partial Content chunked download (3 chunks: 0-9, 10-19, 20-24) with transient 500 on chunk 1
    let chunk1Attempts = 0;
    const rangesSeen: string[] = [];
    const httpRange = new MockHttpClient((req) => {
      const rangeHeader = req.headers?.Range ?? "";
      rangesSeen.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) {
        throw new Error(`Expected Range header, got: ${rangeHeader}`);
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start === 10 && chunk1Attempts === 0) {
        chunk1Attempts++;
        return makeResponse("temporary error", { status: 500 });
      }
      return makeResponse("", {
        status: 206,
        binary: full.slice(start, end + 1),
      });
    });

    const clientRange = new BaiduPanClient({
      http: httpRange,
      getAccessToken: async () => "tok",
      baseRetryDelayMs: 1,
    });
    const progressDeltas: number[] = [];
    const assembled = await clientRange.downloadByDlink(
      "https://d.pcs.baidu.com/file/99",
      {
        expectedSize: full.byteLength,
        chunkSize: 10,
        chunkConcurrency: 2,
        onChunkDownloaded: (bytes) => progressDeltas.push(bytes),
      }
    );

    expect(new TextDecoder().decode(assembled)).toBe(
      "0123456789abcdefghijKLMNO"
    );
    expect(chunk1Attempts).toBe(1);
    expect(rangesSeen.filter((r) => r === "bytes=0-9").length).toBe(1);
    expect(progressDeltas.length).toBe(3);
    expect(progressDeltas.reduce((a, b) => a + b, 0)).toBe(25);

    // 2. Server ignores Range and returns 200 full body
    const httpFull = new MockHttpClient(() =>
      makeResponse("", { status: 200, binary: full })
    );
    const clientFull = new BaiduPanClient({
      http: httpFull,
      getAccessToken: async () => "tok",
    });
    const fullDeltas: number[] = [];
    const fallbackResult = await clientFull.downloadByDlink(
      "https://d.pcs.baidu.com/file/100",
      {
        expectedSize: full.byteLength,
        chunkSize: 10,
        onChunkDownloaded: (bytes) => fullDeltas.push(bytes),
      }
    );
    expect(httpFull.requests.length).toBe(1);
    expect(new TextDecoder().decode(fallbackResult)).toBe(
      "0123456789abcdefghijKLMNO"
    );
    expect(fullDeltas).toEqual([25]);

    // 3. Cancellation stops remaining chunks
    let cancelNow = false;
    const httpCancel = new MockHttpClient((req) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers?.Range ?? "");
      const start = Number(match![1]);
      const end = Number(match![2]);
      cancelNow = true;
      return makeResponse("", {
        status: 206,
        binary: full.slice(start, end + 1),
      });
    });
    const clientCancel = new BaiduPanClient({
      http: httpCancel,
      getAccessToken: async () => "tok",
    });
    await expect(
      clientCancel.downloadByDlink("https://d.pcs.baidu.com/file/101", {
        expectedSize: full.byteLength,
        chunkSize: 10,
        chunkConcurrency: 1,
        shouldCancel: () => cancelNow,
      })
    ).rejects.toThrow("下载已取消");
  });

  it("retries native network/timeout errors and refreshes expired dlink on 403", async () => {
    const full = new TextEncoder().encode("0123456789abcdefghijKLMNO"); // 25 bytes

    // 1. Native network error on chunk 1 is retried automatically
    let networkFailOnce = true;
    const httpNetErr = new MockHttpClient((req) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers?.Range ?? "");
      const start = Number(match![1]);
      const end = Number(match![2]);
      if (start === 10 && networkFailOnce) {
        networkFailOnce = false;
        throw new Error("The request timed out.");
      }
      return makeResponse("", {
        status: 206,
        binary: full.slice(start, end + 1),
      });
    });

    const clientNet = new BaiduPanClient({
      http: httpNetErr,
      getAccessToken: async () => "tok",
      baseRetryDelayMs: 1,
    });
    const resNet = await clientNet.downloadByDlink(
      "https://d.pcs.baidu.com/file/200",
      { expectedSize: full.byteLength, chunkSize: 10 }
    );
    expect(networkFailOnce).toBe(false);
    expect(new TextDecoder().decode(resNet)).toBe("0123456789abcdefghijKLMNO");

    // 2. 403 mid-download refreshes dlink and resumes from the failed chunk without re-fetching chunk 0
    let expiredOnce = true;
    const seenUrls: string[] = [];
    const seenRanges: string[] = [];
    const http403 = new MockHttpClient((req) => {
      seenUrls.push(req.url);
      const range = req.headers?.Range ?? "";
      seenRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match![1]);
      const end = Number(match![2]);
      if (start === 10 && expiredOnce) {
        expiredOnce = false;
        return makeResponse("forbidden", { status: 403 });
      }
      return makeResponse("", {
        status: 206,
        binary: full.slice(start, end + 1),
      });
    });

    const refreshDlink = vi.fn(async () => "https://d.pcs.baidu.com/file/201-fresh");
    const client403 = new BaiduPanClient({
      http: http403,
      getAccessToken: async () => "tok",
      baseRetryDelayMs: 1,
    });
    const res403 = await client403.downloadByDlink(
      "https://d.pcs.baidu.com/file/201-old",
      {
        expectedSize: full.byteLength,
        chunkSize: 10,
        refreshDlink,
      }
    );
    expect(refreshDlink).toHaveBeenCalledTimes(1);
    expect(seenRanges.filter((r) => r === "bytes=0-9").length).toBe(1);
    expect(seenUrls.some((u) => u.includes("201-fresh"))).toBe(true);
    expect(new TextDecoder().decode(res403)).toBe("0123456789abcdefghijKLMNO");

    // 3. Cancellation throws immediately without retrying
    let cancelCalls = 0;
    const httpNeverRetry = new MockHttpClient(() => {
      cancelCalls++;
      return makeResponse("", { status: 206, binary: full.slice(0, 10) });
    });
    const clientCancelNow = new BaiduPanClient({
      http: httpNeverRetry,
      getAccessToken: async () => "tok",
      baseRetryDelayMs: 1,
    });
    await expect(
      clientCancelNow.downloadByDlink("https://d.pcs.baidu.com/file/202", {
        expectedSize: full.byteLength,
        chunkSize: 10,
        shouldCancel: () => true,
      })
    ).rejects.toThrow("下载已取消");
    expect(cancelCalls).toBe(0);
  });
});
