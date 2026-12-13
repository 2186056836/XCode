/**
 * XCode 自定义 User-Agent 的统一解析。
 *
 * 口径：自定义 UA 是全局默认；Start Plan 及其官方网关端点（模型、账单、领取、
 * off-peak / highspeed）必须固定官方 `ZCode/<官方平台最新版本>`，自定义值不生效。
 *
 * 这个模块必须保持浏览器可用：UI 经 `@zcode/services` 根入口会间接引用到它，
 * 在这里引入 Node 专用依赖会让渲染进程启动即崩（整页白屏）。
 */
import { normalizeZCodeSourceHeaderValue } from "./zcode-source-headers.js";
import { getPlatformAppVersion } from "./platformAppVersion.js";

/** 官方网关路径前缀。命中即强制官方 UA，自定义 UA 不参与。 */
export const ZCODE_OFFICIAL_GATEWAY_PATH_PREFIXES = [
  "/api/v1/zcode-plan/",
  "/api/v1/off-peak/",
  "/api/v1/highspeed/",
] as const;

/** 完整 URL 或 path 都接受；忽略 query / hash，大小写不敏感。 */
export function isOfficialGatewayPath(input: string | URL | null | undefined): boolean {
  if (!input) return false;
  let pathname: string;
  if (input instanceof URL) {
    pathname = input.pathname;
  } else {
    const value = input.trim();
    if (!value) return false;
    try {
      pathname = new URL(value).pathname;
    } catch {
      pathname = value.split(/[?#]/u, 1)[0] ?? "";
    }
  }
  const normalized = `/${pathname.replace(/^\/+|\/+$/gu, "")}/`.toLowerCase();
  return ZCODE_OFFICIAL_GATEWAY_PATH_PREFIXES.some((prefix) => normalized.includes(prefix));
}

export function officialSourceUserAgent(appVersion: string | undefined): string {
  return `ZCode/${normalizeZCodeSourceHeaderValue(appVersion) ?? "unknown"}`;
}

/**
 * 官方 UA `ZCode/<官方平台最新版本>`。版本来自官方更新通道（桌面 Host 启动即拉、
 * 每 15 分钟刷新，见 platformAppVersion.ts）：官方发版后自动跟随，不必等 fork 跟进
 * 版本号；拉取失败时保留上次成功值，再退回内置基线，不会发出空版本。
 *
 * 只有 Host 会启动刷新，其它进程里拿到的是内置基线。所以官方网关的模型请求
 * （Start Plan / 闲时 / 高速）由 Host 随鉴权材料下发 `sourceUserAgent`。
 */
export function resolveOfficialSourceUserAgent(): string {
  return officialSourceUserAgent(getPlatformAppVersion());
}

export interface ResolveSourceUserAgentOptions {
  /** 目标请求 URL 或 path；缺省视为非官方网关（使用自定义值）。 */
  requestUrl?: string | URL | null;
  customUserAgent?: string | undefined;
  appVersion?: string | undefined;
}

export function resolveSourceUserAgent(options: ResolveSourceUserAgentOptions = {}): string {
  const official = officialSourceUserAgent(options.appVersion);
  if (isOfficialGatewayPath(options.requestUrl)) {
    return official;
  }
  const custom = normalizeZCodeSourceHeaderValue(options.customUserAgent);
  // 与设置 schema 同界：超出 256 字符的 env 手工值也退回官方，避免异常长头。
  return custom && custom.length <= 256 ? custom : official;
}
