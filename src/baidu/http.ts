import { requestUrl } from "obsidian";

export interface HttpRequest {
  url: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  arrayBuffer: ArrayBuffer;
  json<T = unknown>(): T;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export class ObsidianHttpClient implements HttpClient {
  async request(req: HttpRequest): Promise<HttpResponse> {
    const res = await requestUrl({
      url: req.url,
      method: req.method ?? "GET",
      headers: req.headers,
      body: req.body,
      contentType: req.contentType,
      throw: false,
    });

    return {
      status: res.status,
      headers: res.headers,
      text: res.text,
      arrayBuffer: res.arrayBuffer,
      json<T = unknown>(): T {
        return res.json as T;
      },
    };
  }
}

export function encodeFormBody(
  params: Record<string, string | number>
): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    sp.append(key, String(value));
  }
  return sp.toString();
}

const textEncoder = new TextEncoder();

/**
 * Builds an RFC 7578 multipart/form-data payload using pure Uint8Array
 * so it runs on both Obsidian Desktop and Mobile without Node Buffer.
 */
export function buildMultipartBody(
  fieldName: string,
  filename: string,
  content: Uint8Array
): { body: ArrayBuffer; contentType: string } {
  const boundary = `----ObsyncBoundary${Date.now().toString(16)}${Math.random()
    .toString(16)
    .slice(2)}`;
  const safeName = filename.replace(/["\r\n]/g, "_");
  const head = textEncoder.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${safeName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`
  );
  const tail = textEncoder.encode(`\r\n--${boundary}--\r\n`);

  const merged = new Uint8Array(head.byteLength + content.byteLength + tail.byteLength);
  merged.set(head, 0);
  merged.set(content, head.byteLength);
  merged.set(tail, head.byteLength + content.byteLength);

  return {
    body: merged.buffer,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
