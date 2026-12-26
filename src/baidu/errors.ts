const FRIENDLY_MESSAGES: Record<number, string> = {
  [-6]: "身份验证失败，请重新授权百度网盘账号",
  [-7]: "文件或目录名非法或包含特殊字符",
  [-8]: "云端目录或文件已存在",
  [-9]: "云端路径不存在",
  [2]: "请求参数错误",
  [110]: "Access Token 无效或已失效，请重新授权",
  [111]: "Access Token 已过期，正在尝试刷新或请重新授权",
  [20020]: "无权递归访问该目录，请确认使用应用专属目录 /apps/<你的应用名>",
  [31034]: "百度网盘接口请求频率受限，稍后自动重试",
  [31045]: "百度网盘服务暂时不可用，稍后自动重试",
  [31064]: "无目录访问权限，请确认路径位于 /apps/<你的应用名> 下",
  [31066]: "云端文件或目录不存在",
  [31362]: "请求超时或服务繁忙，稍后自动重试",
};

export const AUTH_ERROR_CODES = new Set<number>([110, 111, -6]);
export const RETRYABLE_ERROR_CODES = new Set<number>([31034, 31045, 31362]);

export class DownloadCancelledError extends Error {
  constructor(message = "下载已取消") {
    super(message);
    this.name = "DownloadCancelledError";
  }
}

export class BaiduApiError extends Error {
  public readonly errno: number;
  public readonly errmsg: string;
  public readonly httpStatus?: number;
  public readonly retryable: boolean;
  public readonly isAuthError: boolean;

  constructor(
    errno: number,
    errmsg: string,
    options?: {
      httpStatus?: number;
      retryable?: boolean;
      isAuthError?: boolean;
    }
  ) {
    super(`百度网盘 API 错误 (${errno}): ${errmsg}`);
    this.name = "BaiduApiError";
    this.errno = errno;
    this.errmsg = errmsg;
    this.httpStatus = options?.httpStatus;
    this.retryable = Boolean(options?.retryable);
    this.isAuthError = Boolean(options?.isAuthError);
  }
}

export function createBaiduError(
  errno: number,
  errmsg?: string,
  httpStatus?: number
): BaiduApiError {
  const friendly = FRIENDLY_MESSAGES[errno];
  const detail = errmsg && errmsg.trim() ? errmsg.trim() : "";
  const message = friendly
    ? detail
      ? `${friendly} [${detail}]`
      : friendly
    : detail || "未知错误";

  const isAuthError = AUTH_ERROR_CODES.has(errno);
  const retryable =
    RETRYABLE_ERROR_CODES.has(errno) ||
    httpStatus === 408 ||
    httpStatus === 429 ||
    (httpStatus !== undefined && httpStatus >= 500);

  return new BaiduApiError(errno, message, {
    httpStatus,
    retryable,
    isAuthError,
  });
}

export function isPathNotFoundError(err: unknown): boolean {
  return err instanceof BaiduApiError && (err.errno === -9 || err.errno === 31066);
}

export function isPermissionError(err: unknown): boolean {
  return (
    err instanceof BaiduApiError &&
    (err.errno === 20020 || err.errno === 31064)
  );
}

export function isDlinkExpiredError(err: unknown): boolean {
  return (
    err instanceof BaiduApiError &&
    (err.httpStatus === 401 || err.httpStatus === 403 || err.errno === 31326)
  );
}
