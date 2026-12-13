/* oxlint-disable eslint(max-lines) -- 批量导入弹窗承载拉取/勾选列表与统一模型配置两块紧耦合 UI；与单个添加模型对话框的字段集有意保持同构，拆分会造成两套字段映射漂移。 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { DownloadCloud, Loader2Icon, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { ModelConfigObject } from "@zcode/provider";
import type { UpstreamModelEntry, UpstreamModelListResult } from "@zcode/shared";
import { sortReasoningLevelsByIntensity } from "@zcode/shared";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { formatQoderPriceFactor } from "@/lib/qoderModelDisplayNames.js";
import {
  ModelConfigHelp,
  ModelConfigInputLabel,
} from "@/settings/model-provider-section/ModelConfigHelp.js";
import {
  BooleanModelOption,
} from "@/settings/model-provider-section/ProviderModelMetadataFields.js";
import { ProviderModelInputModalityOptions } from "@/settings/model-provider-section/ProviderModelModalityOptions.js";
import { ModelEditorAdvanced } from "@/settings/model-provider-section/ModelEditorAdvanced.js";
import { ProviderModelReasoningSettings } from "@/settings/model-provider-section/ProviderModelSettingsGroups.js";
import {
  type ProviderModelDraftValues,
  type ProviderModelInputFormatDraft,
} from "@/settings/model-provider-section/ProviderModelMetadata.js";
import { cn } from "@/components/lib/utils.js";

/**
 * 从自定义供应商上游拉取模型列表并批量添加。
 *
 * 打开即自动拉取（GET {baseUrl}/models，Host 直连）；列表勾选要导入的模型，
 * 已存在的置灰防重复。「统一模型配置」开关默认关闭：关闭时上下文窗口/最大输出
 * 等**取自上游模型信息**（缺失字段继承系统默认规则），不套用统一表单；开启后
 * 勾选的所有模型共用弹窗内这套统一配置。行为对齐单个"添加模型"：导入中等待
 * 完成，全部成功才关闭；结果 toast 由 Card 层一次性汇总。
 */

type FetchPhase = "idle" | "fetching" | "ready" | "error";

interface UpstreamFetchError {
  code?: string;
  message: string;
}

const ERROR_MESSAGE_KEY_BY_CODE: Record<string, string> = {
  "provider-unavailable": "settings.modelProvider.importModels.error.providerUnavailable",
  "endpoint-unavailable": "settings.modelProvider.importModels.error.endpointUnavailable",
  auth: "settings.modelProvider.importModels.error.auth",
  network: "settings.modelProvider.importModels.error.network",
  timeout: "settings.modelProvider.importModels.error.timeout",
  server: "settings.modelProvider.importModels.error.server",
  "invalid-response": "settings.modelProvider.importModels.error.invalidResponse",
};

/** 批量导入统一配置的草稿（复用单个添加模型的字段结构，去掉 idValue）。 */
interface BatchModelConfigDraft {
  contextWindowValue: string;
  maxOutputTokensValue: string;
  inputFormatValue: ProviderModelInputFormatDraft;
  supportsJsonSchemaOutputValue: boolean;
  supportsNativeWebSearchValue: boolean;
  supportsMidConversationSystemValue: boolean;
  reasoningLevelValuesValue: readonly string[];
  reasoningLevelMapValue: string;
}

const DEFAULT_BATCH_CONFIG: BatchModelConfigDraft = {
  contextWindowValue: "200000",
  maxOutputTokensValue: "32000",
  inputFormatValue: {
    supportsText: true,
    // 输入类型没有上游元数据：产品默认勾选「文本 + 图片」。
    supportsImage: true,
    supportsVideo: false,
    supportsAudio: false,
    supportsPdf: false,
  },
  supportsJsonSchemaOutputValue: false,
  supportsNativeWebSearchValue: false,
  supportsMidConversationSystemValue: false,
  // 元数据缺失时的默认档位：关 / 低 / 标准 / 高 / 更高 / 最高 六档（从低到高），
  // 不再用「关闭/开启」开关档（产品决策）。
  reasoningLevelValuesValue: ["disabled", "low", "medium", "high", "xhigh", "max"],
  reasoningLevelMapValue: "{}",
};

type BatchConfigField = "contextWindow" | "maxOutputTokens" | "reasoningLevelValues";

function parsePositiveInteger(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 校验统一配置并构造所有勾选模型共用的 personalConfig；无效时返回字段名。 */
function buildBatchPersonalConfig(
  draft: BatchModelConfigDraft,
): { config: ModelConfigObject } | { invalidField: BatchConfigField } {
  const contextWindow = parsePositiveInteger(draft.contextWindowValue);
  if (contextWindow === null) return { invalidField: "contextWindow" };
  const maxOutputTokens = parsePositiveInteger(draft.maxOutputTokensValue);
  if (maxOutputTokens === null) return { invalidField: "maxOutputTokens" };
  const reasoningLevelValues = draft.reasoningLevelValuesValue.map((value) => value.trim());
  if (
    reasoningLevelValues.length === 0 ||
    reasoningLevelValues.some((value) => !value) ||
    new Set(reasoningLevelValues).size !== reasoningLevelValues.length
  ) {
    return { invalidField: "reasoningLevelValues" };
  }
  if (!draft.inputFormatValue.supportsText) {
    return { invalidField: "reasoningLevelValues" };
  }
  return {
    config: {
      // 键集必须与 manualModelConfigSchema(provider/src/config/manual-model-config.ts)
      // 的 strict 白名单严格一致：inputFormat 只允许 image/video/pdf 三个叶子
      // （text 是必选基线、audio 不在手动面），properties 不允许 supportsToolCall
      // （系统字段，不属于个人手动配置）。多余键会被 setExact 的 zod 校验拒绝——
      // 曾导致批量导入每个模型都失败（ZodError: unrecognized_keys）。
      properties: {
        contextWindow,
        inputFormat: {
          supportsImage: draft.inputFormatValue.supportsImage,
          supportsVideo: draft.inputFormatValue.supportsVideo,
          supportsPdf: draft.inputFormatValue.supportsPdf,
        },
        supportsJsonSchemaOutput: draft.supportsJsonSchemaOutputValue,
        supportsNativeWebSearch: draft.supportsNativeWebSearchValue,
        supportsMidConversationSystem: draft.supportsMidConversationSystemValue,
      },
      optionSpecs: {
        maxOutputTokens: { max: maxOutputTokens },
        reasoningLevel: {
          values: [...reasoningLevelValues],
          ...(draft.reasoningLevelMapValue.trim()
            ? { map: draft.reasoningLevelMapValue.trim() }
            : {}),
        },
      },
    },
  };
}

/**
 * 未启用统一配置时按上游模型信息构造个人配置：上下文窗口/最大输出取上游，
 * 上游未提供的字段不写（继承系统默认规则），两者皆无则为空覆盖。
 */
/**
 * 思考强度选项对齐上游：disabled + 上游档位；payload 只读 reasoning_effort。
 *
 * 必须手写 JSON，**不能** `JSON.stringify({ reasoning_effort: '<CEL>' })`：
 * 那样表达式会变成带引号的字符串字面量，求值结果是表达式原文，
 * 上游收到 `reasoning_effort: 'reasoningLevel == "disabled" ? ...'` 直接 400
 * （CodeBuddy 业务码 11133，Intl / CN 同源）。键值这里的 `...` 必须是裸表达式。
 */
const QODER_REASONING_LEVEL_MAP =
  '{"reasoning_effort": reasoningLevel == "disabled" ? "none" : reasoningLevel}';

function buildUpstreamEntryConfig(entry: UpstreamModelEntry | undefined): ModelConfigObject {
  if (!entry) return {};
  // maxOutputTokens 与思考档位同属 optionSpecs，必须合成一个对象——
  // 两个条件展开会让后写的键覆盖前一个，导致 maxOutputTokens 静默丢失。
  const optionSpecs: NonNullable<ModelConfigObject["optionSpecs"]> = {};
  if (entry.maxOutputTokens !== undefined) {
    optionSpecs.maxOutputTokens = { max: entry.maxOutputTokens };
  }
  // XCode fork：思考强度档位对齐上游（Qoder thinking_config.efforts /
  // CodeBuddy reasoning.supportedEfforts），聊天的思考强度选择器即可选
  // 上游档位；payload 只读 reasoning_effort。
  if (entry.thinkingEfforts?.length) {
    // XCode fork：上游档位按强度升序写入。上游把档位放在 JSON 对象键里
    // （Qoder thinking_config.enabled.efforts），键序与强度无关；不排序就会把
    // 「关闭/极高/低/中/高」这种序列持久化进 optionSpecs。
    optionSpecs.reasoningLevel = {
      values: sortReasoningLevelsByIntensity(["disabled", ...entry.thinkingEfforts]),
      map: QODER_REASONING_LEVEL_MAP,
    };
  }
  return {
    properties: {
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      // 上游模型条目没有输入类型元数据：产品默认勾选「文本 + 图片」，
      // 视频/PDF 保持关闭。显式写全三个手动叶子，避免 manual 规则校验缺键。
      inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: false },
    },
    ...(Object.keys(optionSpecs).length > 0 ? { optionSpecs } : {}),
  };
}

export function UpstreamModelsImportDialog({
  open,
  onOpenChange,
  providerId,
  existingModelIds,
  onFetchUpstreamModels,
  onImportModels,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providerId: string;
  existingModelIds: readonly string[];
  onFetchUpstreamModels: (providerId: string) => Promise<UpstreamModelListResult>;
  /** 批量导入整批勾选的模型（每项可带各自配置）；串行保存与一次性汇总通知由 Card 层负责。 */
  onImportModels: (
    items: ReadonlyArray<{
      modelId: string;
      config: ModelConfigObject;
      /** XCode fork：上游可读名与倍率，仅用于展示与元数据表，不进模型配置。 */
      displayName?: string;
      priceFactor?: number;
      contextTiers?: ReadonlyArray<{ name: string; tokenCount: number }>;
      thinkingEfforts?: ReadonlyArray<string>;
    }>,
  ) => Promise<{ added: number; failed: number; failedModelIds: readonly string[] }>;
}) {
  const { intl } = useZCodeIntl();
  const [phase, setPhase] = useState<FetchPhase>("idle");
  const [models, setModels] = useState<readonly string[]>([]);
  const [entriesById, setEntriesById] = useState<ReadonlyMap<string, UpstreamModelEntry>>(
    () => new Map(),
  );
  const [fetchError, setFetchError] = useState<UpstreamFetchError | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [importing, setImporting] = useState(false);
  const [useSharedConfig, setUseSharedConfig] = useState(false);
  const [configDraft, setConfigDraft] = useState<BatchModelConfigDraft>(DEFAULT_BATCH_CONFIG);
  const [invalidField, setInvalidField] = useState<BatchConfigField | null>(null);

  const existingSet = useMemo(() => new Set(existingModelIds), [existingModelIds]);

  const runFetch = useCallback(async () => {
    setPhase("fetching");
    setFetchError(null);
    try {
      const result = await onFetchUpstreamModels(providerId);
      if (result.success) {
        setModels(result.models);
        setEntriesById(
          new Map((result.entries ?? []).map((entry) => [entry.id, entry] as const)),
        );
        // 默认不选任何模型：上游列表常有几十项，全选后误点「添加所选 N 个模型」
        // 会一次写入大量用户并不需要的模型。改为由用户主动勾选（全选仍有入口）。
        setSelected(new Set());
        setPhase("ready");
      } else {
        setFetchError(result.error);
        setPhase("error");
      }
    } catch (error) {
      logger.warn("[UpstreamModelsImport] 拉取上游模型列表失败", error);
      setFetchError({ message: error instanceof Error ? error.message : String(error) });
      setPhase("error");
    }
  }, [existingSet, onFetchUpstreamModels, providerId]);

  useEffect(() => {
    if (open && phase === "idle") void runFetch();
  }, [open, phase, runFetch]);

  const resetState = useCallback(() => {
    setPhase("idle");
    setModels([]);
    setEntriesById(new Map());
    setFetchError(null);
    setSelected(new Set());
    setFilter("");
    setUseSharedConfig(false);
    setConfigDraft(DEFAULT_BATCH_CONFIG);
    setInvalidField(null);
  }, []);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      // 保存进行中禁止关闭，与单个添加模型一致：等待本批提交完成再结束编辑。
      if (importing) return;
      if (!next) resetState();
      onOpenChange(next);
    },
    [importing, onOpenChange, resetState],
  );

  const visibleModels = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return [...models];
    return models.filter((id) => id.toLowerCase().includes(keyword));
  }, [filter, models]);

  const selectableVisibleIds = useMemo(
    () => visibleModels.filter((id) => !existingSet.has(id)),
    [existingSet, visibleModels],
  );
  const allVisibleSelected =
    selectableVisibleIds.length > 0 && selectableVisibleIds.every((id) => selected.has(id));

  const toggleModel = (id: string) => {
    if (existingSet.has(id)) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of selectableVisibleIds) {
        if (allVisibleSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const updateConfig = (patch: Partial<BatchModelConfigDraft>) => {
    setConfigDraft((prev) => ({ ...prev, ...patch }));
    setInvalidField(null);
  };

  const handleImport = async () => {
    const ids = [...selected];
    if (ids.length === 0) return;
    let items: Array<{ modelId: string; config: ModelConfigObject }>;
    if (useSharedConfig) {
      const built = buildBatchPersonalConfig(configDraft);
      if ("invalidField" in built) {
        setInvalidField(built.invalidField);
        return;
      }
      items = ids.map((modelId) => ({ modelId, config: built.config }));
    } else {
      // 默认：上下文/最大输出等取自上游模型信息，缺失字段继承系统默认规则。
      items = ids.map((modelId) => {
        const entry = entriesById.get(modelId);
        return {
          modelId,
          config: buildUpstreamEntryConfig(entry),
          // XCode fork：可读名与倍率只写 provider overlay 的元数据表，不进模型配置。
          ...(entry?.displayName ? { displayName: entry.displayName } : {}),
          ...(entry?.priceFactor !== undefined ? { priceFactor: entry.priceFactor } : {}),
          ...(entry?.contextTiers ? { contextTiers: entry.contextTiers } : {}),
          ...(entry?.thinkingEfforts?.length
            ? { thinkingEfforts: entry.thinkingEfforts }
            : {}),
        };
      });
    }
    setImporting(true);
    try {
      const summary = await onImportModels(items);
      if (summary.failed === 0) {
        // 全部成功：与单个添加一致，保存完成后关窗；结果由 Card 层 toast 汇总。
        setImporting(false);
        resetState();
        onOpenChange(false);
        return;
      }
      // 有失败：保持打开供重试——成功项已随 existingModelIds 更新自动置灰，
      // 勾选收敛到失败项，明细在 Card 层红色 toast。
      setSelected(new Set(summary.failedModelIds));
    } catch (error) {
      // 批量回调自身抛错（装配缺失等）：保持打开，具体原因已由其内部记录。
      logger.warn("[UpstreamModelsImport] 批量导入失败", error);
    }
    setImporting(false);
  };

  const errorMessage = fetchError
    ? `${intl.formatMessage({
        id:
          ERROR_MESSAGE_KEY_BY_CODE[fetchError.code ?? ""] ??
          "settings.modelProvider.importModels.error.unknown",
      })}${fetchError.code === "server" ? ` (${fetchError.message})` : ""}`
    : null;

  const invalidFieldMessage = invalidField
    ? intl.formatMessage({
        id: `settings.modelProvider.importModels.invalid.${invalidField}`,
      })
    : null;

  const reasoningDraftValue: ProviderModelDraftValues = {
    idValue: "",
    contextWindowValue: configDraft.contextWindowValue,
    maxOutputTokensValue: configDraft.maxOutputTokensValue,
    inputFormatValue: configDraft.inputFormatValue,
    useRecommendedConfigValue: false,
    clearPersonalConfigValue: false,
    supportsJsonSchemaOutputValue: configDraft.supportsJsonSchemaOutputValue,
    supportsNativeWebSearchValue: configDraft.supportsNativeWebSearchValue,
    supportsMidConversationSystemValue: configDraft.supportsMidConversationSystemValue,
    reasoningLevelValuesValue: configDraft.reasoningLevelValuesValue,
    reasoningLevelMapValue: configDraft.reasoningLevelMapValue,
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[min(48rem,calc(100vh-4rem))] grid-rows-[auto_minmax(0,1fr)_auto] overflow-clip sm:max-w-lg">
        <DialogHeader className="pr-8">
          <DialogTitle>
            {intl.formatMessage({ id: "settings.modelProvider.importModels.title" })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "settings.modelProvider.importModels.description" })}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 min-w-0 -mr-3 space-y-4 overflow-y-auto pr-4">
          {phase === "fetching" && (
            <div className="flex h-32 items-center justify-center gap-2 text-ui-base text-foreground-subtle">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              {intl.formatMessage({ id: "settings.modelProvider.importModels.loading" })}
            </div>
          )}

          {phase === "error" && (
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center text-ui-base text-destructive">{errorMessage}</p>
              <Button type="button" variant="secondary" onClick={() => void runFetch()}>
                <RefreshCw data-icon="inline-start" aria-hidden="true" />
                {intl.formatMessage({ id: "settings.modelProvider.importModels.retry" })}
              </Button>
            </div>
          )}

          {phase === "ready" && (
            models.length === 0 ? (
              <p className="py-6 text-center text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "settings.modelProvider.importModels.empty" })}
              </p>
            ) : (
              <>
                {/* 统一模型配置开关：默认关闭——上下文/最大输出等取自上游模型信息；
                    开启后勾选的所有模型共用弹窗内这一套（与单个添加模型对话框同款字段）。 */}
                <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3">
                  <Checkbox
                    checked={useSharedConfig}
                    onCheckedChange={(checked) => {
                      setUseSharedConfig(checked === true);
                      setInvalidField(null);
                    }}
                    disabled={importing}
                  />
                  <span className="min-w-0">
                    <span className="block text-ui-base font-medium text-foreground">
                      {intl.formatMessage({
                        id: "settings.modelProvider.importModels.sharedConfig",
                      })}
                    </span>
                    <span className="mt-0.5 block text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({
                        id: useSharedConfig
                          ? "settings.modelProvider.importModels.sharedConfigHintEnabled"
                          : "settings.modelProvider.importModels.sharedConfigHintDisabled",
                      })}
                    </span>
                  </span>
                </label>
                {useSharedConfig ? (
                <div className="space-y-3 rounded-lg border border-border p-3">
                  <div className="text-ui-base font-medium text-foreground">
                    {intl.formatMessage({
                      id: "settings.modelProvider.importModels.sharedConfigValues",
                    })}
                  </div>
                  <div>
                    <div className="mb-1 block text-ui-base text-foreground-subtle">
                      <ModelConfigInputLabel field="contextWindow" htmlFor="" />
                    </div>
                    <Input
                      {...TECHNICAL_INPUT_ATTRIBUTES}
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      size="lg"
                      value={configDraft.contextWindowValue}
                      aria-invalid={invalidField === "contextWindow"}
                      className={cn(
                        invalidField === "contextWindow" &&
                          "border-destructive focus-visible:ring-destructive/30",
                      )}
                      disabled={importing}
                      onChange={(event) => {
                        updateConfig({ contextWindowValue: event.target.value });
                      }}
                    />
                  </div>
                  <div data-model-max-output="true">
                    <div className="mb-1 block text-ui-base text-foreground-subtle">
                      <ModelConfigInputLabel field="maxOutputTokens" htmlFor="" />
                    </div>
                    <Input
                      {...TECHNICAL_INPUT_ATTRIBUTES}
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      size="lg"
                      value={configDraft.maxOutputTokensValue}
                      aria-invalid={invalidField === "maxOutputTokens"}
                      className={cn(
                        invalidField === "maxOutputTokens" &&
                          "border-destructive focus-visible:ring-destructive/30",
                      )}
                      disabled={importing}
                      onChange={(event) => {
                        updateConfig({ maxOutputTokensValue: event.target.value });
                      }}
                    />
                  </div>
                  <ModelEditorAdvanced open={open} errorField={null} validationAttempt={0}>
                    <div className="space-y-3">
                      <div>
                        <div className="mb-1 block text-ui-base text-foreground-subtle">
                          {intl.formatMessage({
                            id: "settings.modelProvider.inputModalities",
                          })}
                          <ModelConfigHelp field="inputModalities" />
                        </div>
                        <ProviderModelInputModalityOptions
                          value={configDraft.inputFormatValue}
                          onChange={(inputFormatValue) => updateConfig({ inputFormatValue })}
                        />
                      </div>
                      <div>
                        <div
                          className="mb-1 block text-ui-base text-foreground-subtle"
                          data-model-capabilities-label="true"
                        >
                          {intl.formatMessage({
                            id: "settings.modelProvider.capabilities",
                          })}
                          <ModelConfigHelp field="capabilities" />
                        </div>
                        <div
                          className="flex flex-wrap gap-2"
                          data-model-capabilities-options="true"
                        >
                          {(
                            [
                              "supportsJsonSchemaOutput",
                              "supportsNativeWebSearch",
                              "supportsMidConversationSystem",
                            ] as const
                          ).map((property) => {
                            const label = intl.formatMessage({
                              id: `settings.modelProvider.${property}`,
                            });
                            return (
                              <BooleanModelOption
                                key={property}
                                label={label}
                                selected={
                                  configDraft[
                                    `${property}Value` as keyof BatchModelConfigDraft
                                  ] as boolean
                                }
                                onToggle={() =>
                                  updateConfig({
                                    [`${property}Value`]: !(
                                      configDraft[
                                        `${property}Value` as keyof BatchModelConfigDraft
                                      ] as boolean
                                    ),
                                  } as Partial<BatchModelConfigDraft>)
                                }
                              />
                            );
                          })}
                        </div>
                      </div>
                      <ProviderModelReasoningSettings
                        draft={reasoningDraftValue}
                        onDraftChange={(patch) => {
                          updateConfig({
                            reasoningLevelValuesValue:
                              patch.reasoningLevelValuesValue ??
                              configDraft.reasoningLevelValuesValue,
                            reasoningLevelMapValue:
                              patch.reasoningLevelMapValue ?? configDraft.reasoningLevelMapValue,
                          });
                        }}
                      />
                    </div>
                  </ModelEditorAdvanced>
                  {invalidFieldMessage ? (
                    <p className="text-ui-base text-destructive" role="alert">
                      {invalidFieldMessage}
                    </p>
                  ) : null}
                </div>
                ) : null}

                <Input
                  value={filter}
                  disabled={importing}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={intl.formatMessage({
                    id: "settings.modelProvider.importModels.searchPlaceholder",
                  })}
                />
                <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto rounded-lg border border-input-border bg-input p-2">
                  <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-ui-base hover:bg-accent">
                    <Checkbox
                      checked={allVisibleSelected}
                      onCheckedChange={toggleAllVisible}
                      disabled={selectableVisibleIds.length === 0 || importing}
                    />
                    <span className="text-foreground-subtle">
                      {intl.formatMessage({
                        id: "settings.modelProvider.importModels.selectAll",
                      })}
                    </span>
                  </label>
                  {visibleModels.map((id) => {
                    const alreadyAdded = existingSet.has(id);
                    return (
                      <label
                        key={id}
                        className={
                          alreadyAdded
                            ? "flex items-center gap-2 rounded px-2 py-1 text-ui-base opacity-60"
                            : "flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-ui-base hover:bg-accent"
                        }
                      >
                        <Checkbox
                          checked={selected.has(id)}
                          onCheckedChange={() => toggleModel(id)}
                          disabled={alreadyAdded || importing}
                        />
                        <span className="truncate text-ui-sm">{id}</span>
                        {/* XCode fork：上游给了可读名/倍率时在旁边补小字标注
                            （Qoder：qmodel_38max → Qwen3.8-Max · 0.2×）。 */}
                        {entriesById.get(id)?.displayName ? (
                          <span
                            className="min-w-0 shrink truncate text-ui-sm text-foreground-subtle"
                            title={entriesById.get(id)?.displayName}
                          >
                            {entriesById.get(id)?.displayName}
                          </span>
                        ) : null}
                        {entriesById.get(id)?.priceFactor !== undefined ? (
                          <span
                            className="shrink-0 font-mono text-ui-sm text-foreground-subtle"
                            title={intl.formatMessage({
                              id: "settings.modelProvider.qoderPriceFactorHint",
                            })}
                          >
                            {formatQoderPriceFactor(entriesById.get(id)!.priceFactor!)}
                          </span>
                        ) : null}
                        {alreadyAdded && (
                          <span className="ml-auto shrink-0 text-ui-sm text-foreground-subtle">
                            {intl.formatMessage({
                              id: "settings.modelProvider.importModels.alreadyAdded",
                            })}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </>
            )
          )}
        </div>

        {phase === "ready" && models.length > 0 ? (
          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              onClick={() => handleOpenChange(false)}
              disabled={importing}
            >
              {intl.formatMessage({ id: "settings.modelProvider.importModels.cancel" })}
            </Button>
            <Button
              type="button"
              onClick={() => void handleImport()}
              disabled={importing || selected.size === 0}
            >
              {importing ? (
                <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <DownloadCloud data-icon="inline-start" aria-hidden="true" />
              )}
              {intl.formatMessage(
                { id: "settings.modelProvider.importModels.import" },
                { count: selected.size },
              )}
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
