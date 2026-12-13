import { readFileSync, statSync } from "node:fs";
import { version as readOsVersion } from "node:os";
import { join } from "node:path";
import {
  buildZCodeSourceHeadersFromContext,
  normalizeZCodeSourceHeaderValue,
  resolveSourceUserAgent,
  ZCODE_ENV,
  ZCODE_SOURCE_HEADERS,
  ZCODE_USER_AGENT_ENV,
  getPlatformAppVersion,
} from "@zcode/shared";
import { getAppConfigDir, getSettingsFilePath } from "../paths.js";

export { ZCODE_SOURCE_HEADERS };

interface ZCodeSourceHeaderOptions {
  appVersion?: string;
  arch?: string;
  clientLanguage?: string;
  clientTimezone?: string;
  osVersion?: string;
  platform?: NodeJS.Platform;
  releaseChannel?: string;
  /** 当前激活账号引用（provider:identity）；设置时读取该账号的独立 X-Device-Mid。 */
  accountRef?: string;
  /** 目标请求 URL / path；官方网关端点（zcode-plan / off-peak / highspeed）强制官方 UA。 */
  requestUrl?: string;
}

let cachedDeviceMid: { stateFile: string; accountRef?: string; value: string } | null = null;

function normalizePrintableHeaderValue(value: string | undefined): string | undefined {
  return normalizeZCodeSourceHeaderValue(value);
}

function resolveClientLanguage(): string {
  return normalizePrintableHeaderValue(Intl.DateTimeFormat().resolvedOptions().locale) ?? "unknown";
}

function resolveClientTimezone(): string {
  return (
    normalizePrintableHeaderValue(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? "unknown"
  );
}

function readExistingDeviceMid(accountRef?: string): string | undefined {
  const stateFile = join(getAppConfigDir(), "telemetry-state.json");
  if (
    cachedDeviceMid?.stateFile === stateFile &&
    cachedDeviceMid.accountRef === accountRef
  ) {
    return cachedDeviceMid.value;
  }

  try {
    const raw = readFileSync(stateFile, "utf-8");
    const parsed = JSON.parse(raw) as {
      deviceMid?: unknown;
      accounts?: Record<string, { deviceMid?: unknown }>;
    };
    let deviceMid: string | undefined;
    if (accountRef && typeof parsed.accounts?.[accountRef]?.deviceMid === "string") {
      deviceMid = parsed.accounts[accountRef].deviceMid as string;
    } else if (typeof parsed.deviceMid === "string") {
      deviceMid = parsed.deviceMid;
    }
    const normalized = normalizePrintableHeaderValue(deviceMid);
    if (!normalized) {
      return undefined;
    }

    cachedDeviceMid = { stateFile, accountRef, value: normalized };
    return normalized;
  } catch {
    // deviceMid 的生命周期由 desktop/telemetry 负责；这里仅复用已存在值，不生成新身份。
    return undefined;
  }
}

/**
 * XCode fork：自定义 UA 的当前值（热）。
 *
 * setting.json 的属主是 Host，agent 可能跑在远端读不到它，所以由 Host 在每次模型 attempt
 * 回填。这里不订阅设置事件：每个窗口一个 Host 进程，A 窗口保存不会触发 B 窗口的
 * onDidUpdate，只靠事件会让别的窗口一直发旧 UA。改为按文件 mtime/size 判断是否重读，
 * 文件没变直接返回缓存；读到半截 JSON 时沿用上一份有效值。
 *
 * mtime+size 之外还有一个时间下限：同长度的改值（XCode/4.2.0 → ZCode/4.2.0）如果落在
 * 同一个文件时间戳刻度里，mtime 和 size 都不会变。超过下限后即使没变也重读一次，
 * 把最坏情况的滞后限制在 1 秒内，代价是每个 Host 每秒最多多一次小文件读取。
 */
const CUSTOM_USER_AGENT_REREAD_INTERVAL_MS = 1_000;
let customUserAgentSource: {
  file: string;
  mtimeMs: number;
  size: number;
  checkedAt: number;
  value: string | undefined;
} | null = null;

/** 从未成功读到过设置文件时才用的兜底：spawn 时 Main 下发的启动默认值。 */
function spawnTimeCustomUserAgent(): string | undefined {
  return process.env[ZCODE_USER_AGENT_ENV] || undefined;
}

export function resolveCurrentCustomUserAgent(): string | undefined {
  const file = getSettingsFilePath();
  const cached = customUserAgentSource?.file === file ? customUserAgentSource : null;
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch {
    // 文件不存在：读到过就沿用上一份有效值（含「已清空」），从未读到过才回落 env。
    return cached ? cached.value : spawnTimeCustomUserAgent();
  }
  const now = Date.now();
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    now - cached.checkedAt < CUSTOM_USER_AGENT_REREAD_INTERVAL_MS
  ) {
    return cached.value;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { customUserAgent?: unknown };
    const value =
      typeof parsed.customUserAgent === "string" ? parsed.customUserAgent.trim() : "";
    customUserAgentSource = {
      file,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      checkedAt: now,
      value: value.length > 0 ? value : undefined,
    };
  } catch {
    // 另一次写入可能正在进行；保留上一份有效值，下一次调用再试。
  }
  const source = customUserAgentSource;
  // 读成功或读失败但有旧值：以文件为准（可能是「已清空」）；只有从未读到过才回落 env。
  return source && source.file === file ? source.value : spawnTimeCustomUserAgent();
}

/**
 * 普通供应商的模型请求本次 attempt 应使用的全局 UA：有自定义值用自定义值，否则是官方 UA
 * （`resolveOfficialSourceUserAgent`，定义在 shared——这个文件是 Node 专用，不能被它引用）。
 * 显式下发是为了盖掉 agent 进程里启动时固化的旧自定义值，用户清空设置后不必重启。
 */
export function resolveModelRequestUserAgent(): string {
  return resolveSourceUserAgent({
    customUserAgent: resolveCurrentCustomUserAgent(),
    appVersion: getPlatformAppVersion(),
  });
}

export function buildZCodeSourceHeaders(
  options: ZCodeSourceHeaderOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  // 平台接口按官方版本判定下发内容（营销投放/领取见 shared platformAppVersion 注释）；
  // 显式传 appVersion 时以调用方为准（例如上报产物版本）。
  const appVersion = normalizePrintableHeaderValue(
    options.appVersion ?? getPlatformAppVersion(),
  );
  const releaseChannel = normalizePrintableHeaderValue(options.releaseChannel ?? ZCODE_ENV);
  const clientLanguage =
    normalizePrintableHeaderValue(options.clientLanguage) ?? resolveClientLanguage();
  const clientTimezone =
    normalizePrintableHeaderValue(options.clientTimezone) ?? resolveClientTimezone();
  const osVersion = normalizePrintableHeaderValue(options.osVersion ?? readOsVersion());
  const deviceMid = readExistingDeviceMid(options.accountRef);
  const userAgent = resolveSourceUserAgent({
    requestUrl: options.requestUrl,
    customUserAgent: resolveCurrentCustomUserAgent(),
    appVersion,
  });

  return buildZCodeSourceHeadersFromContext({
    appVersion,
    arch,
    clientLanguage,
    clientTimezone,
    deviceMid,
    osVersion,
    platform,
    releaseChannel,
    sourceTitle: "electron",
    userAgent,
  });
}
