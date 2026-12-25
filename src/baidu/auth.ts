import { DeviceCodeResponse, TokenResponse } from "../types";
import { HttpClient } from "./http";

const OAUTH_BASE = "https://openapi.baidu.com/oauth/2.0";

interface OAuthErrorPayload {
  error?: string;
  error_description?: string;
}

export class BaiduAuthClient {
  private readonly http: HttpClient;

  constructor(http: HttpClient) {
    this.http = http;
  }

  async requestDeviceCode(appKey: string): Promise<DeviceCodeResponse> {
    const trimmedKey = appKey.trim();
    if (!trimmedKey) {
      throw new Error("请先填写百度网盘开放平台 AppKey");
    }

    const url =
      `${OAUTH_BASE}/device/code?response_type=device_code` +
      `&client_id=${encodeURIComponent(trimmedKey)}` +
      `&scope=basic,netdisk`;

    const res = await this.http.request({ url, method: "GET" });
    const data = parseJsonSafe<Partial<DeviceCodeResponse> & OAuthErrorPayload>(
      res.text
    );

    if (res.status >= 400 || data.error) {
      throw new Error(
        `获取设备码失败: ${data.error_description || data.error || `HTTP ${res.status}`}`
      );
    }

    if (!data.device_code || !data.user_code || !data.verification_url) {
      throw new Error("获取设备码失败: 百度返回的字段不完整");
    }

    return {
      device_code: data.device_code,
      user_code: data.user_code,
      verification_url: data.verification_url,
      qrcode_url: data.qrcode_url,
      expires_in: data.expires_in ?? 300,
      interval: data.interval ?? 5,
    };
  }

  async pollDeviceToken(
    appKey: string,
    secretKey: string,
    deviceCode: string
  ): Promise<{
    status: "pending" | "slow_down" | "success";
    token?: TokenResponse;
  }> {
    const url =
      `${OAUTH_BASE}/token?grant_type=device_token` +
      `&code=${encodeURIComponent(deviceCode)}` +
      `&client_id=${encodeURIComponent(appKey.trim())}` +
      `&client_secret=${encodeURIComponent(secretKey.trim())}`;

    const res = await this.http.request({ url, method: "GET" });
    const data = parseJsonSafe<Partial<TokenResponse> & OAuthErrorPayload>(
      res.text
    );

    if (data.error === "authorization_pending") {
      return { status: "pending" };
    }
    if (data.error === "slow_down") {
      return { status: "slow_down" };
    }
    if (data.error === "expired_token") {
      throw new Error("设备码已过期，请重新发起授权");
    }
    if (data.error === "access_denied") {
      throw new Error("用户拒绝了授权请求");
    }
    if (res.status >= 400 || data.error) {
      throw new Error(
        `轮询授权状态失败: ${data.error_description || data.error || `HTTP ${res.status}`}`
      );
    }

    return {
      status: "success",
      token: validateTokenResponse(data),
    };
  }

  buildAuthCodeUrl(appKey: string, redirectUri = "oob"): string {
    return (
      `${OAUTH_BASE}/authorize?response_type=code` +
      `&client_id=${encodeURIComponent(appKey.trim())}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=basic,netdisk`
    );
  }

  async exchangeAuthCode(
    appKey: string,
    secretKey: string,
    code: string,
    redirectUri = "oob"
  ): Promise<TokenResponse> {
    const trimmedCode = code.trim();
    if (!trimmedCode) {
      throw new Error("请输入授权码 (code)");
    }

    const url =
      `${OAUTH_BASE}/token?grant_type=authorization_code` +
      `&code=${encodeURIComponent(trimmedCode)}` +
      `&client_id=${encodeURIComponent(appKey.trim())}` +
      `&client_secret=${encodeURIComponent(secretKey.trim())}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}`;

    const res = await this.http.request({ url, method: "GET" });
    const data = parseJsonSafe<Partial<TokenResponse> & OAuthErrorPayload>(
      res.text
    );

    if (res.status >= 400 || data.error) {
      throw new Error(
        `授权码换取 Token 失败: ${data.error_description || data.error || `HTTP ${res.status}`}`
      );
    }

    return validateTokenResponse(data);
  }

  async refreshAccessToken(
    appKey: string,
    secretKey: string,
    refreshToken: string
  ): Promise<TokenResponse> {
    const trimmedRefresh = refreshToken.trim();
    if (!trimmedRefresh) {
      throw new Error("缺少 refresh_token，请重新授权");
    }

    const url =
      `${OAUTH_BASE}/token?grant_type=refresh_token` +
      `&refresh_token=${encodeURIComponent(trimmedRefresh)}` +
      `&client_id=${encodeURIComponent(appKey.trim())}` +
      `&client_secret=${encodeURIComponent(secretKey.trim())}`;

    const res = await this.http.request({ url, method: "GET" });
    const data = parseJsonSafe<Partial<TokenResponse> & OAuthErrorPayload>(
      res.text
    );

    if (res.status >= 400 || data.error) {
      throw new Error(
        `刷新 Token 失败: ${data.error_description || data.error || `HTTP ${res.status}`}`
      );
    }

    return validateTokenResponse(data);
  }
}

function parseJsonSafe<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`无法解析百度 OAuth 响应: ${text.slice(0, 200)}`);
  }
}

function validateTokenResponse(
  data: Partial<TokenResponse>
): TokenResponse {
  if (!data.access_token) {
    throw new Error("百度 OAuth 响应中缺少 access_token");
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? "",
    expires_in: data.expires_in ?? 2592000,
    scope: data.scope,
  };
}
