import { useEffect, useState, type KeyboardEvent } from "react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import type { ProviderApiKeyEntry, ProviderKeyRotation } from "@zcode/provider";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { AccountPaginationBar, useAccountPagination } from "./AccountPagination.js";
import { nextApiKeyPoolSequenceLabel } from "./ApiKeyPoolSequenceLabel.js";
import { ProviderAccountBinding } from "./ProviderAccountBinding.js";
import { DEFAULT_PROVIDER_KEY_ROTATION } from "./ProviderDraftSave.js";

type Rotation = ProviderKeyRotation;

function normalizeRotation(value: ProviderKeyRotation | null | undefined): Required<
  Pick<Rotation, "strategy" | "stickyLimit" | "failoverOnError" | "failoverStatusCodes">
> {
  const strategy = value?.strategy === "fill-first" ? "fill-first" : "round-robin";
  const rawSticky = Number(value?.stickyLimit ?? DEFAULT_PROVIDER_KEY_ROTATION.stickyLimit);
  const stickyLimit = Number.isFinite(rawSticky)
    ? Math.min(20, Math.max(1, Math.round(rawSticky)))
    : (DEFAULT_PROVIDER_KEY_ROTATION.stickyLimit ?? 1);
  return {
    strategy,
    stickyLimit,
    // 失败换 Key 固定开启、界面不渲染；写盘保持完整的默认值（Host 侧同样强制开启）。
    failoverOnError: DEFAULT_PROVIDER_KEY_ROTATION.failoverOnError ?? true,
    failoverStatusCodes: [
      ...(DEFAULT_PROVIDER_KEY_ROTATION.failoverStatusCodes ?? [429, 401, 402, 403]),
    ],
  };
}

/**
 * XCode fork：通用 API Key 池。
 *
 * - 上方「API Key」栏就是默认 Key：拉取模型、连通性测试、agent 静态兜底都用它，
 *   不在池内时也作为默认候选参与轮询；栏位空着时池内第一把有效 Key 自动补位；
 * - 池内非空 Key 在每次模型请求前由 Host 轮询选用，失败时自动换 Key（固定开启）；
 * - **行序即优先级**（对齐 9router 的 priority）：fill-first 按行序取第一条可用的，
 *   round-robin 在没用过的 Key 之间也按行序起步；
 * - 每把 Key 可单独绑定代理池出口（对齐 9router 每条 connection 的 proxyPoolId），
 *   没有启用的代理池时行内不出现选择器；
 * - 空数组 = 未启用，行为与单 Key 完全一致。
 *
 * 每个 Key 一行：↑↓ + 备注 + Key + 显示/隐藏 + 出口 + 删除，不标注默认徽标；新增行的备注默认写序号。
 */
export function ProviderApiKeyPoolSection({
  providerId,
  apiKeys,
  keyRotation,
  defaultKey,
  onChange,
}: {
  providerId: string;
  apiKeys: readonly ProviderApiKeyEntry[];
  keyRotation: ProviderKeyRotation | null;
  defaultKey: string;
  onChange: (
    apiKeys: ProviderApiKeyEntry[],
    keyRotation: ProviderKeyRotation | null,
    defaultKey?: string,
  ) => void;
}) {
  const { intl } = useZCodeIntl();
  const [entries, setEntries] = useState<ProviderApiKeyEntry[]>(() => apiKeys.map((e) => ({ ...e })));
  const [visibleKeys, setVisibleKeys] = useState<Record<string, boolean>>({});
  const rotation = normalizeRotation(keyRotation);
  const stickyLimit = rotation.stickyLimit;
  const [stickyValue, setStickyValue] = useState(String(stickyLimit));
  const page = useAccountPagination(entries);

  useEffect(() => {
    setStickyValue(String(stickyLimit));
  }, [stickyLimit]);

  // 切换供应商或外部保存后以权威配置为准；本地未保存的空行在其它字段保存时会
  // 被丢弃，这是可接受的（空行本来就不参与轮询）。
  useEffect(() => {
    setEntries(apiKeys.map((entry) => ({ ...entry })));
  }, [apiKeys]);

  const emit = (
    nextEntries: ProviderApiKeyEntry[],
    nextRotation: Rotation = rotation,
    nextDefaultKey?: string,
  ) => {
    // 默认 Key 只认「API Key」栏。栏位空着时池内第一把有效 Key 补位：池里没有「设为
    // 默认」入口，不补位的话只填池不填栏会让拉模型 / 连通性测试无 Key 可用。
    const mirroredDefaultKey =
      nextDefaultKey ?? (defaultKey.trim() ? undefined : firstPoolKey(nextEntries));
    onChange(nextEntries, nextRotation, mirroredDefaultKey);
  };

  const updateEntry = (id: string, patch: Partial<ProviderApiKeyEntry>, commit: boolean) => {
    const next = entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
    setEntries(next);
    if (commit) emit(next);
  };

  const addEntry = () => {
    // 新行追加在末尾（= 优先级最低，对齐 9router 新连接取 MAX(priority)+1）：直接翻到
    // 最后一页，否则停在前几页时点了「添加」看不到新行。
    page.setPage(Math.ceil((entries.length + 1) / page.pageSize));
    setEntries((current) => [
      ...current,
      {
        id: globalThis.crypto.randomUUID(),
        label: nextApiKeyPoolSequenceLabel(current),
        key: "",
      },
    ]);
  };

  const removeEntry = (id: string) => {
    const next = entries.filter((entry) => entry.id !== id);
    setEntries(next);
    emit(next);
  };

  // 行序即优先级：与相邻行交换位置。
  const moveEntry = (index: number, offset: -1 | 1) => {
    const target = index + offset;
    if (target < 0 || target >= entries.length) return;
    const next = [...entries];
    [next[index], next[target]] = [next[target]!, next[index]!];
    setEntries(next);
    emit(next);
  };

  const updateRotation = (patch: Partial<Rotation>) => {
    emit(entries, { ...rotation, ...patch });
  };

  const commitSticky = () => {
    const parsed = Number(stickyValue);
    const next = Number.isFinite(parsed)
      ? Math.min(20, Math.max(1, Math.round(parsed)))
      : rotation.stickyLimit;
    setStickyValue(String(next));
    if (next !== rotation.stickyLimit) updateRotation({ stickyLimit: next });
  };

  const activeCount = entries.filter((entry) => entry.key.trim().length > 0).length;

  return (
    <div className="mt-3 space-y-3 rounded-lg border border-border bg-surface p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.title" })}
          </div>
          <div className="mt-0.5 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.description" })}
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={addEntry}>
          <PlusIcon className="size-3.5" />
          {intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.add" })}
        </Button>
      </div>

      {entries.length === 0 ? (
        <div className="text-ui-sm text-foreground-subtlest">
          {intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.empty" })}
        </div>
      ) : (
        <>
          {/* 轮询设置在列表上方：策略名 + 开关 + 连续使用次数同一行。 */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border px-2.5 py-2 text-ui-sm">
            <div className="flex items-center gap-2">
              <span className="font-medium text-foreground">
                {intl.formatMessage({
                  id:
                    rotation.strategy === "round-robin"
                      ? "settings.modelProvider.apiKeyPool.roundRobin"
                      : "settings.modelProvider.apiKeyPool.fillFirst",
                })}
              </span>
              <Switch
                size="sm"
                aria-label={intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.strategy" })}
                checked={rotation.strategy === "round-robin"}
                onCheckedChange={(checked) =>
                  updateRotation({ strategy: checked === true ? "round-robin" : "fill-first" })
                }
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="font-medium text-foreground">
                {intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.sticky" })}
              </span>
              <Input
                className="w-16"
                type="number"
                min={1}
                max={20}
                value={stickyValue}
                disabled={rotation.strategy !== "round-robin"}
                onChange={(event) => setStickyValue(event.target.value)}
                onBlur={commitSticky}
                onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            {page.pageItems.map((entry) => {
              const index = entries.findIndex((item) => item.id === entry.id);
              return (
                <div
                  key={entry.id}
                  className="flex items-center gap-2 rounded-lg border border-border px-2.5 py-1.5"
                >
                  {/* 优先级：行序即优先级，首行禁用上移、末行禁用下移。 */}
                  <div className="flex shrink-0 flex-col items-center">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="text-foreground-subtlest hover:text-foreground"
                      disabled={index <= 0}
                      aria-label={intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.moveUp" })}
                      onClick={() => moveEntry(index, -1)}
                    >
                      <ChevronUpIcon />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="text-foreground-subtlest hover:text-foreground"
                      disabled={index < 0 || index >= entries.length - 1}
                      aria-label={intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.moveDown" })}
                      onClick={() => moveEntry(index, 1)}
                    >
                      <ChevronDownIcon />
                    </Button>
                  </div>
                  <KeyRoundIcon aria-hidden="true" className="size-4 shrink-0 text-foreground-subtle" />
                  {/* 备注是短标注，定宽收窄把空间让给 Key；极窄时才允许压缩。 */}
                  <input
                    className="w-16 min-w-0 shrink rounded-md border border-transparent bg-transparent px-1.5 text-ui-sm text-foreground outline-none placeholder:text-foreground-subtlest hover:border-input-border focus-visible:border-input-border-focused"
                    value={entry.label ?? ""}
                    placeholder={intl.formatMessage({
                      id: "settings.modelProvider.apiKeyPool.labelPlaceholder",
                    })}
                    onChange={(event) => updateEntry(entry.id, { label: event.target.value }, false)}
                    onBlur={() => emit(entries)}
                  />
                  <div className="relative min-w-0 flex-1">
                    <Input
                      {...TECHNICAL_INPUT_ATTRIBUTES}
                      className="pr-9 font-mono"
                      type={visibleKeys[entry.id] ? "text" : "password"}
                      value={entry.key}
                      placeholder={intl.formatMessage({
                        id: "settings.modelProvider.apiKeyPool.keyPlaceholder",
                      })}
                      onChange={(event) => updateEntry(entry.id, { key: event.target.value }, false)}
                      onBlur={() => emit(entries)}
                    />
                    <button
                      type="button"
                      className="absolute inset-y-0 right-2 flex items-center text-foreground-subtle hover:text-foreground"
                      onClick={() =>
                        setVisibleKeys((current) => ({
                          ...current,
                          [entry.id]: !current[entry.id],
                        }))
                      }
                      aria-label={intl.formatMessage({
                        id: visibleKeys[entry.id]
                          ? "settings.modelProvider.apiKeyPool.hideKey"
                          : "settings.modelProvider.apiKeyPool.showKey",
                      })}
                    >
                      {visibleKeys[entry.id] ? (
                        <EyeOffIcon className="size-4" />
                      ) : (
                        <EyeIcon className="size-4" />
                      )}
                    </button>
                  </div>
                  {/* 该 Key 的出口代理池；连接 id 就是池条目 id，与 Host 轮询下发的 connectionId 同源。 */}
                  {entry.key.trim() ? (
                    <ProviderAccountBinding providerId={providerId} accountId={entry.id} compact />
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={intl.formatMessage({
                      id: "settings.modelProvider.apiKeyPool.delete",
                    })}
                    onClick={() => removeEntry(entry.id)}
                  >
                    <Trash2Icon className="size-4" />
                  </Button>
                </div>
              );
            })}
            {page.needsPagination ? (
              <AccountPaginationBar
                page={page.page}
                totalPages={page.totalPages}
                pageSize={page.pageSize}
                onChange={page.setPage}
                onPageSizeChange={page.setPageSize}
              />
            ) : null}
          </div>

          {activeCount === 0 ? (
            <div className="text-ui-sm text-destructive">
              {intl.formatMessage({ id: "settings.modelProvider.apiKeyPool.emptyKeyHint" })}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function firstPoolKey(entries: readonly ProviderApiKeyEntry[]): string | undefined {
  return entries.find((entry) => entry.key.trim().length > 0)?.key.trim() || undefined;
}
