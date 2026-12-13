import {
  isApiKeyAccess,
  type ProviderApiKeyEntry,
  type ProviderApiType,
  type ProviderKeyRotation,
} from "@zcode/provider";
import {
  getProviderFormLabel,
  type ProviderSettingsFormProvider,
} from "@/lib/providerSettingsFormTypes.js";
import { DEFAULT_PERSONAL_PROVIDER_API_FORMAT } from "./constants.js";

/**
 * 通用 API Key 池的 UI 默认策略（与 services 的 DEFAULT_API_KEY_ROTATION_SETTINGS 同值；
 * 渲染进程不能 import services 运行时，故在此保留一份）。
 */
export const DEFAULT_PROVIDER_KEY_ROTATION: ProviderKeyRotation = {
  strategy: "round-robin",
  stickyLimit: 1,
  failoverOnError: true,
  failoverStatusCodes: [429, 401, 402, 403],
};

export interface ProviderDraftValues {
  nameValue: string;
  apiFormat: ProviderApiType;
  baseUrlValue: string;
  apiKeyValue: string;
  /** XCode fork：多 Key 池；空数组表示未启用（行为与单 Key 一致）。 */
  apiKeysValue: ProviderApiKeyEntry[];
  /** XCode fork：Key 池轮询策略；null 表示沿用默认。 */
  keyRotationValue: ProviderKeyRotation | null;
}

function normalizeConfiguredBaseUrl(value: string): string {
  const normalized = value.trim().replace(/\/+$/, "");
  if (!normalized) return "";

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return normalized;
    const marker = `${parsed.protocol}//${parsed.host}`;
    const duplicateIndex = normalized.indexOf(marker, marker.length);
    if (duplicateIndex < 0) return normalized;
    const firstUrl = normalized.slice(0, duplicateIndex).replace(/\/+$/, "");
    const secondUrl = normalized.slice(duplicateIndex).replace(/\/+$/, "");
    // 旧设置页曾把完整 Base URL 再作为 path 拼接；仅折叠两段完全相同的安全形态。
    return firstUrl === secondUrl ? firstUrl : normalized;
  } catch {
    return normalized;
  }
}

export function resolvePendingProviderDraftSave({
  provider,
  draft,
  readOnlyEndpoints,
  nameConfirmed = false,
}: {
  provider: ProviderSettingsFormProvider;
  draft: ProviderDraftValues;
  readOnlyEndpoints?: boolean;
  nameConfirmed?: boolean;
  now: () => number;
}): ProviderSettingsFormProvider | null {
  const label = draft.nameValue.trim();
  const baseURL = normalizeConfiguredBaseUrl(draft.baseUrlValue);
  // ID 和默认协议只用于空配置的表单展示，不是用户覆盖；脏检查与表单初始化必须同源。
  // 名称只在 Enter/失焦确认；连接的闲时保存、测试和卸载不能夹带未确认的名称。
  const labelChanged = nameConfirmed && label !== getProviderFormLabel(provider);
  const typeChanged =
    !readOnlyEndpoints && draft.apiFormat !== (provider.config.api?.type ?? DEFAULT_PERSONAL_PROVIDER_API_FORMAT);
  const urlChanged = !readOnlyEndpoints && baseURL !== (provider.config.api?.baseUrl ?? "");
  const keyChanged =
    isApiKeyAccess(provider.config.access) &&
    draft.apiKeyValue !== (provider.config.access.apiKey ?? "");
  const apiKeyAccess = isApiKeyAccess(provider.config.access) ? provider.config.access : undefined;
  const poolChanged =
    apiKeyAccess !== undefined &&
    (JSON.stringify(draft.apiKeysValue) !== JSON.stringify(apiKeyAccess.apiKeys ?? []) ||
      JSON.stringify(draft.keyRotationValue) !==
        JSON.stringify(apiKeyAccess.keyRotation ?? null));
  if (!labelChanged && !typeChanged && !urlChanged && !keyChanged && !poolChanged) return null;

  // 表单只拥有名称、连接类型、地址和 Key；重建整个 api 会删除隐藏 headers，
  // 保存 Effective 对象又会把继承字段物化。分别在各自基线上只应用修改过的叶子。
  const apiChanges = {
    ...(typeChanged || (urlChanged && !provider.config.api?.type) ? { type: draft.apiFormat } : {}),
    ...(urlChanged ? { baseUrl: baseURL || undefined } : {}),
  };
  const api =
    typeChanged || urlChanged ? { ...provider.config.api, ...apiChanges } : provider.config.api;
  const accessChanges = {
    ...(keyChanged ? { apiKey: draft.apiKeyValue } : {}),
    ...(poolChanged
      ? { apiKeys: draft.apiKeysValue, keyRotation: draft.keyRotationValue }
      : {}),
  };
  const access =
    apiKeyAccess && (keyChanged || poolChanged)
      ? { ...apiKeyAccess, ...accessChanges }
      : provider.config.access;
  const config = {
    ...provider.config,
    access,
    api,
  };

  const personalConfig = {
    ...provider.personalConfig,
    ...((keyChanged || poolChanged) && apiKeyAccess
      ? {
          access: {
            ...provider.personalConfig.access,
            type: apiKeyAccess.type,
            ...accessChanges,
          },
        }
      : {}),
    ...(typeChanged || urlChanged
      ? { api: { ...provider.personalConfig.api, ...apiChanges } }
      : {}),
  };

  if (!labelChanged && JSON.stringify(config) === JSON.stringify(provider.config)) {
    return null;
  }
  return {
    ...provider,
    ...(labelChanged ? { providerName: label || null, providerNameUpdate: label || null } : {}),
    config,
    personalConfig,
  };
}
