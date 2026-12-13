import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@zcode/services";
import type { IPlatformService } from "@zcode/shared";
import { ConversationDraftEmptyState } from "@/v4/ConversationDraftEmptyState.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider, useZCodeIntl } from "@/i18n/IntlProvider.js";
import "@/styles.css";

// 空态组件现在会读设置（自定义皮肤时隐藏水印），必须有 ServiceProvider / PlatformProvider。
// 空 accessor 让 useSettings 走「读不到设置」分支：settings=null → hasCustomSkin=false → 水印照常渲染；
// platform.onSettingsChanged / syncAppSettings 在组件里都是可选的。
const emptyServices = {} as unknown as IServiceAccessor;
const emptyPlatform = {} as unknown as IPlatformService;

const params = new URLSearchParams(location.search);
const theme = params.get("theme") ?? "light";
document.documentElement.className = `${theme} theme-zai-${theme}`;
const compact = params.has("compact");

function Fixture() {
  const { locale, setLocale } = useZCodeIntl();
  const [revision, setRevision] = useState(0);
  return (
    <main className="min-h-dvh bg-background p-4 text-ui-base text-foreground">
      <button onClick={() => setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}>
        Switch language
      </button>
      <button onClick={() => setRevision(revision + 1)}>Render parent {revision}</button>
      <section
        data-testid="greeting-column"
        className="mt-24"
        style={{ width: compact ? "100%" : 672 }}
      >
        <ConversationDraftEmptyState compactForRemoteControl={compact} />
        {/* 只测量标题对下一兄弟节点的位置影响；真实 composer 由桌面 E2E 覆盖。 */}
        <input
          data-testid="following-input"
          aria-label="Message"
          className="h-24 w-full rounded-2xl border border-input-border bg-input"
        />
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <ServiceProvider services={emptyServices}>
    <PlatformProvider platform={emptyPlatform}>
      <ZCodeIntlProvider initialLocale={params.get("locale") === "en-US" ? "en-US" : "zh-CN"}>
        <Fixture />
      </ZCodeIntlProvider>
    </PlatformProvider>
  </ServiceProvider>,
);
