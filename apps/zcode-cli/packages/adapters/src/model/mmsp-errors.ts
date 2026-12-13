// MMSP 错误映射：HTTP 错误体与流内错误事件（RFC-0007 §4）→ APICallError。两者都带上服务端的
// type / status / 错误体，上层的分类、换号与业务码识别才能看到它们。

import { APICallError } from "@ai-sdk/provider";
import { isRecord, nonEmptyString } from "./mmsp-wire.js";

/**
 * 没带 status 的服务端错误里，按类型名就能确定可重试的那些（各 SDK 的限流 / 超时 / 连接 /
 * 过载类异常，以及服务端自己报的 IncompleteStreamError：上游断在 stop 之前，调用方应当重试）。
 */
const RETRYABLE_ERROR_TYPES: ReadonlySet<string> = new Set([
  "RateLimitError",
  "OverloadedError",
  "APITimeoutError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "InternalServerError",
  "ServiceUnavailableError",
  "GatewayTimeoutError",
  "IncompleteStreamError",
]);

/**
 * 流内错误事件：`{"error": {"type", "message", ...fields}}`。状态码在流开始时已经发出去了，
 * 服务端把之后的失败都放在这里；按 HTTP 错误同样的字段交给上层。
 */
export function streamCallError(
  error: Record<string, unknown>,
  url: string,
  requestBodyValues: Record<string, unknown>,
): APICallError {
  const type = nonEmptyString(error.type);
  const status = Number.isInteger(error.status) ? (error.status as number) : undefined;
  const message = nonEmptyString(error.message) ?? type ?? "unknown error";
  return new APICallError({
    message: `MMSP stream error: ${type === undefined ? "" : `${type}: `}${message}`,
    url,
    requestBodyValues,
    ...(status === undefined ? {} : { statusCode: status }),
    responseBody: JSON.stringify({ error }),
    data: { error },
    isRetryable:
      status !== undefined
        ? status === 429 || status >= 500
        : type !== undefined && RETRYABLE_ERROR_TYPES.has(type),
  });
}

/**
 * HTTP 错误体是 `{"error": {"type", "message", ...fields}}`（wire.ts）；错误体不是这个形状时
 * 退回原文开头。
 */
export function describeHttpError(
  status: number,
  responseBody: string,
): { message: string; data?: Record<string, unknown> } {
  const fallback = `MMSP request failed: HTTP ${status} ${responseBody.slice(0, 500)}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    return { message: fallback };
  }
  const error = isRecord(parsed) ? parsed.error : undefined;
  if (isRecord(error)) {
    const type = nonEmptyString(error.type);
    const message = nonEmptyString(error.message) ?? responseBody.slice(0, 200);
    return {
      message: `MMSP request failed: HTTP ${status}${type === undefined ? "" : ` ${type}`}: ${message}`,
      data: { error },
    };
  }
  if (nonEmptyString(error)) return { message: `MMSP request failed: HTTP ${status}: ${error}` };
  return { message: fallback };
}
