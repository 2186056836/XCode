import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";

/** 品牌 X 的顶点，按上游 Z 在 256×218 画布里的包围盒换算成绝对坐标（同高 217.736、同中心）。 */
const X_BADGE_LOGO_PATH =
  "M19.132 0 L101.247 96.165 L19.132 217.736 L89.236 217.736 L139.32 143.556 L204.109 217.081 L230.826 217.736 L154.025 122.881 L236.868 0 L168.73 0 L113.331 79.494 L47.159 2.038 Z M202.144 17.398 L82.611 196.989 L54.511 200.338 L176.082 18.709 Z";

interface RootStartupLoadingProps {
  label: string;
  children?: ReactNode;
  busy?: boolean;
}

export function RootStartupLoading({ label, children, busy = true }: RootStartupLoadingProps) {
  return (
    <div
      // Web 端全局 html/body/#root 为 Electron 透明背景让路，React 接管后会替换 HTML 启动壳。
      // 这里必须由阻塞态自身承接主题背景，否则远控链接会在 Root 恢复期间继续露出浏览器白底。
      className="flex h-full min-h-dvh flex-col items-center justify-center gap-6 bg-background text-foreground"
      role="status"
      aria-busy={busy}
      aria-label={label}
      data-testid="root-startup-loading"
    >
      <ZCodeStartupLogoBadge />
      {children}
    </div>
  );
}

/** 初始化与引导共用品牌图标，保持底色、描边、圆角和标志比例一致。 */
export function ZCodeStartupLogoBadge({
  animated = true,
  size = "default",
}: {
  animated?: boolean;
  size?: "default" | "titlebar";
}) {
  return (
    <div
      data-desktop-logo-badge={size === "titlebar" ? "true" : undefined}
      className={cn(
        "relative flex items-center justify-center bg-[linear-gradient(180deg,#000000_0%,#151718_100%)] text-[#ffffff] before:pointer-events-none before:absolute before:inset-0 before:rounded-[inherit] before:border before:border-[rgba(255,255,255,0.1)] before:content-['']",
        size === "titlebar"
          ? "size-5 rounded shadow-sm/20 before:border-white/20"
          : "size-24 rounded-3xl shadow-xl/20",
      )}
    >
      {/* 品牌 X：自 app-logo 抠出的白色空心 X 矢量化而来（同空态水印）。内联 SVG
          吃 currentColor（此处容器 text-[#ffffff]，黑渐变底上白标），
          fill-rule=evenodd 保留右撇空心；呼吸动画由 CSS keyframes 承接。
          画布用上游 Z 的 256×218：X 按同高同中心放进去，尺寸类与上游一致
          （标题栏 13×11.1、启动页 56×47.7，X 的高度都等于 Z 的高度）。 */}
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 256 218"
        fill="none"
        className={cn(
          "h-auto shrink-0 text-current",
          size === "titlebar" ? "size-auto w-3.25" : "h-auto w-14",
          animated && "app-startup-logo-breathe",
        )}
        aria-hidden="true"
        focusable="false"
      >
        <path fill="currentColor" fillRule="evenodd" d={X_BADGE_LOGO_PATH} />
      </svg>
    </div>
  );
}

export function ZCodeStartupLogo({
  className,
  animated = true,
}: {
  className?: string;
  animated?: boolean;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="118"
      height="100"
      fill="none"
      viewBox="0 0 256 218"
      className={cn("shrink-0 text-current", className)}
      aria-hidden="true"
      focusable="false"
    >
      {animated ? (
        <animate
          attributeName="opacity"
          begin="3s"
          dur="1.8s"
          repeatCount="indefinite"
          values="1;0.4;1"
        />
      ) : null}
      <path
        fill="currentColor"
        d="M134.4 0.130152L116.48 25.6022C113.665 29.5699 109.054 32.0019 104.064 32.0019H6.3999V0C6.3999 0.130149 134.4 0.130152 134.4 0.130152Z"
      />
      <path fill="currentColor" d="M256 0.130127L102.401 217.732H0L153.599 0.130127H256Z" />
      <path
        fill="currentColor"
        d="M121.601 217.732L139.65 192.134C142.465 188.166 147.076 185.734 152.067 185.734H249.604V217.736H121.601V217.732Z"
      />
    </svg>
  );
}
