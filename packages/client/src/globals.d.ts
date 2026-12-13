import type {
  ArmsCustomEventPayload,
  DesktopCommandId,
  DesktopZoomState,
  DesktopWindowChromeState,
  DesktopTitleBarTheme,
  CuaAccessibilitySettingsResult,
  OpenCuaPermissionOnboardingOptions,
  PrepareCuaHelperPermissionDragResult,
  AppSettings,
  BrowserViewOperationPayload,
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReadyPayload,
  BrowserViewScreenshotSurfaceReleasePayload,
  BrowserViewViewportChangedPayload,
  BrowserViewCloseTabNotification,
  BrowserViewCloseTabRequest,
  BrowserViewPromoteDraftTabsRequest,
  BrowserViewResidencyReportPayload,
  BrowserViewResidencyTransitionPayload,
  BrowserViewRestoredTabShell,
  BrowserViewRestoreTabsRequest,
  BrowserViewportSize,
  ChromeBrowserDataImportResult,
  ChromeExtensionBridgeStatus,
  ChromeExtensionDirectoryOpenResult,
  BrowserExtensionsPageOpenResult,
  BrowserUseExtensionBrowser,
  DockerContainerInfo,
  EmbeddedBrowserOpenUrlRequest,
  EmbeddedBrowserPermissionPromptEvent,
  EmbeddedBrowserPermissionResolveRequest,
  EmbeddedBrowserSitePermissionUpdateRequest,
  EmbeddedBrowserSitePermissionResetRequest,
  EmbeddedBrowserSitePermissionsSnapshot,
  EditorInfo,
  ApplicationIconInfo,
  ApplicationIconRequest,
  Locale,
  WebRemoteControlContext,
  WebRemoteControlReconnectWorkspaceRequest,
  WebRemoteControlReconnectWorkspaceResult,
  WebRemoteControlRendererActionRequest,
  WebRemoteControlRendererActionResult,
  WebRemoteControlStartOperationResult,
  WebRemoteControlStatus,
  WebRemoteControlWorkspaceTarget,
  OAuthStateRegistration,
  WebRemoteControlAuthStateChange,
  PostUpdateReleaseNotesPayload,
  RemoteConnectionRuntimeLog,
  RemoteSessionClosedEvent,
  RemoteTarget,
  SSHConfigAliasOption,
  RendererTelemetryEventPayload,
  RendererActionTraceBatchV1,
  RendererActionTraceConfigV1,
  RendererHeapSample,
  TelemetryRendererContext,
  TaskNotificationPayload,
  WindowScreenshotResult,
  EmbeddedBrowserDataClearResult,
  WSLDistro,
  UpdateCheckResultPayload,
  UpdateStatePayload,
  OpenInEditorOptions,
  PetOverlayConfigBridge,
} from "@zcode/shared";

/**
 * window.zcode 类型定义 —— 仅包含需要 main 进程参与的平台操作
 *
 * 凭据管理已迁移到 ICredentialService（通过 RPC），不再经过此接口。
 */
declare global {
  interface Window {
    /** 插件 UI 沙箱 preload 命名空间；旧 preload 下为 undefined。 */
    zcodePluginSandbox?: {
      supportsRetainedMove?: boolean;
      setExecutionActive?(sandboxId: string, initId: number, active: boolean): Promise<void>;
      copyImage?(
        input: import("@zcode/shared/mcp-apps").PluginSandboxCaptureRequest,
      ): Promise<void>;
      getOwnerWebContentsId(): Promise<number>;
      disposeSandbox(sandboxId: string, initId?: number): Promise<void>;
      consumeUserGesture(sandboxId: string): Promise<boolean>;
    };
    zcode: {
      /** 桌宠悬浮窗（设置页）：配置读写/开关与状态转发。 */
      petOverlay?: {
        getConfig(): Promise<PetOverlayConfigBridge>;
        setConfig(patch: Partial<PetOverlayConfigBridge>): Promise<PetOverlayConfigBridge>;
        toggle(): Promise<PetOverlayConfigBridge>;
        onConfig(callback: (config: PetOverlayConfigBridge) => void): () => void;
        setState(
          state: string,
          attentionCount?: number,
          source?: string,
          title?: string,
          waitingKind?: string,
          actions?: {
            interactionId: string;
            options: Array<{ optionId: string; label: string }>;
          },
        ): void;
        resolvePetAction(payload: { interactionId: string; optionId: string }): void;
        onActionRequest(
          callback: (payload: { interactionId: string; optionId: string }) => void,
        ): () => void;
        clearState(source: string): void;
        listCustomPets(): Promise<
          Array<{
            id: string;
            displayName: string;
            description: string;
            spriteVersionNumber: number;
          }>
        >;
        installCustomPet(input: {
          name: string;
          description?: string;
          sourceImagePath: string;
        }): Promise<{ id: string } | { error: string }>;
        deleteCustomPet(petId: string): Promise<void>;
        prepareCustomPetZipImport(zipPath: string): Promise<
          | {
              manifest: {
                displayName: string;
                description: string;
                suggestedId: string;
                declaredRows: number;
              };
              spriteBase64: string;
              spriteMime: string;
            }
          | { error: string }
        >;
        commitCustomPetImport(input: {
          displayName: string;
          description: string;
          suggestedId: string;
          rows: number;
          pngBase64: string;
        }): Promise<{ id: string } | { error: string }>;
        getCustomSpriteDataUrl(petId: string): Promise<string | null>;
        installHatchPetSkill(): Promise<string>;
      };
      connectRemote(
        options: RemoteTarget,
        requestId?: string,
        context?: {
          workspacePath?: string;
          workspaceIdentity?: string;
          connectTrigger?: import("@zcode/shared").RemoteWorkspaceConnectTrigger;
          confirmSourceServerInstall?: boolean;
        },
      ): Promise<{ success: boolean; error?: string; sessionId?: string }>;
      requestSourceSettingsAttachment?(sourceServerId: string): Promise<{ attachmentId: string }>;
      /** 取消当前窗口尚未建立完成的远程连接 */
      cancelPendingRemoteConnection?(requestId?: string): Promise<void>;
      /**
       * 绑定远程 logical session 的 canonical workspace context。
       * 失败时不 reject，而是返回 `{ success: false, reasonCode }`：preload 抛出的 Error 跨
       * contextBridge 会丢失 code/retryable。调用方必须用 `unwrapRemoteWorkspaceBindResult` 还原。
       */
      bindRemoteWorkspaceSessionContext?(context: {
        remoteSessionId: string;
        workspacePath: string;
        workspaceIdentity?: string;
      }): Promise<import("@zcode/shared").BindRemoteWorkspaceSessionContextIpcResult>;
      /** 为当前 workspace 开启 Web 远程控制 */
      startWebRemoteControl(
        context: WebRemoteControlContext,
      ): Promise<WebRemoteControlStartOperationResult>;
      /** 关闭当前窗口的 Web 远程控制 */
      stopWebRemoteControl(): Promise<void>;
      /** 查询当前窗口 Web 远程控制状态 */
      getWebRemoteControlStatus(): Promise<WebRemoteControlStatus>;
      /** 订阅当前窗口 Web 远程控制状态变化 */
      onWebRemoteControlStatusChanged?(
        handler: (status: WebRemoteControlStatus) => void,
      ): () => void;
      /** 释放当前窗口里的远程 session */
      disposeRemoteSession(sessionId: string): Promise<void>;
      /** 检查本机 Docker daemon 是否可用 */
      isDockerAvailable(): Promise<boolean>;
      /** 列出本机可用的 WSL 发行版 */
      listWSLDistros(): Promise<WSLDistro[]>;
      /** 列出当前可连接的 Docker 容器 */
      listDockerContainers(): Promise<DockerContainerInfo[]>;
      /** 列出当前机器 SSH config 里可用于快速填表的 alias */
      listSSHConfigAliases(): Promise<SSHConfigAliasOption[]>;
      /** 读取宿主环境中的原生 MCP 用户目录配置 */
      loadMcpFromUserDirectory(
        payload?: import("@zcode/shared").LoadCliMcpFromUserDirectoryRequest,
      ): Promise<import("@zcode/shared").LoadCliMcpFromUserDirectoryResult>;
      /** 写入宿主环境中的原生 MCP 用户目录配置 */
      saveMcpToUserDirectory(
        payload: import("@zcode/shared").SaveCliMcpToUserDirectoryRequest,
      ): Promise<{ success: boolean; error?: string }>;
      /** 迁移旧版 Common MCP 配置 */
      migrateLegacyCommonMcp(
        payload?: import("@zcode/shared").MigrateLegacyCommonMcpRequest,
      ): Promise<import("@zcode/shared").MigrateLegacyCommonMcpResult>;
      /** renderer 日志通过 IPC 传到 main 进程统一存储 */
      log(level: "info" | "warn" | "error", args: unknown[]): void;
      /** 打开系统目录选择框，返回选中路径或 null */
      selectDirectory(): Promise<string | null>;
      updateDataBaseDir(dataBaseDir: string | undefined): Promise<void>;
      /** 打开系统多目录选择框；取消时返回空数组 */
      selectDirectories(): Promise<string[]>;
      /** 打开系统文件选择框，返回选中文件路径或 null */
      selectFile(): Promise<string | null>;
      /** 打开系统多文件选择框，返回选中文件路径；取消时返回空数组 */
      selectFiles?(): Promise<string[]>;
      /** 通过系统原生另存为对话框保存文件 */
      saveFile?(
        payload: import("@zcode/shared").SaveFileRequest,
      ): Promise<import("@zcode/shared").SaveFileResult>;
      /** 将当前页面的 print 媒体版面导出为 PDF（Chromium 打印引擎，矢量文本） */
      printPageToPdf?(): Promise<import("@zcode/shared").PrintPageToPdfResult>;
      /** 在 main 截取内置浏览器 guest 当前视口为 PNG（renderer 侧 <webview>.capturePage 会崩溃） */
      captureBrowserGuestPage?(
        payload: import("@zcode/shared").CaptureBrowserGuestPageRequest,
      ): Promise<import("@zcode/shared").CaptureBrowserGuestPageResult>;
      /** 从系统拖拽/文件输入得到的 Web File 解析真实本地路径 */
      getPathForFile?(file: File): string | null;
      /** 长文本粘贴落盘为真正的本地附件 */
      createTempTextAttachment(
        payload: import("@zcode/shared").CreateTempTextAttachmentRequest,
      ): Promise<import("@zcode/shared").CreateTempTextAttachmentResult>;
      /** dwf 产物「作为文件打开」：把某一版的字节落成本机副本，返回其路径 */
      materializeWorkflowArtifactFile(
        payload: import("@zcode/shared").MaterializeWorkflowArtifactFileRequest,
      ): Promise<import("@zcode/shared").MaterializeWorkflowArtifactFileResult>;
      /** 订阅当前窗口内远程连接过程日志，返回 disposer */
      onRemoteConnectionLog(handler: (entry: RemoteConnectionRuntimeLog) => void): () => void;
      /** 订阅远程 workspace session 关闭事件，返回 disposer */
      onRemoteSessionClosed(handler: (event: RemoteSessionClosedEvent) => void): () => void;
      /** 订阅 Source 自动重连后的 logical session 换代事件，返回 disposer */
      onRemoteSessionReconnected?(
        handler: (event: import("@zcode/shared").RemoteSessionReconnectedEvent) => void,
      ): () => void;
      /** 检查目录是否已在其他窗口打开 */
      activateOrSetWorkspace?(path: string): Promise<{ activated: boolean }>;
      /** 同步当前窗口所有 tab 的 workspace 路径到 main 进程 */
      syncWindowTabs(paths: string[]): void;
      /** 同步当前窗口里 Web 远程控制允许切换的 workspace */
      syncWebRemoteControlWorkspaces?(workspaces: WebRemoteControlWorkspaceTarget[]): void;
      /** 同步当前窗口里 Web 远程控制可展示的 task 快照 */
      /** 注册手机端 Web 远控请求重连 workspace 的回调 */
      onWebRemoteControlReconnectWorkspace?(
        handler: (
          request: WebRemoteControlReconnectWorkspaceRequest,
        ) => Promise<WebRemoteControlReconnectWorkspaceResult>,
      ): () => void;
      /** 注册手机远控动作（置顶/归档/新建本地项目）的回调 */
      onWebRemoteControlRendererAction?(
        handler: (
          request: WebRemoteControlRendererActionRequest,
        ) => Promise<WebRemoteControlRendererActionResult>,
      ): () => void;
      /** 同步当前窗口的未读 task 数到 main 进程 */
      syncWindowUnreadCount(count: number): void;
      syncActiveTaskSession(sessionId: string | null): void;
      /** 同步需要 main 进程即时感知的应用设置 */
      syncAppSettings?(patch: Partial<AppSettings>): void;
      /** 查询关闭驻留托盘能力（Linux 置灰判断；spec：docs/desktop/linux-close-to-tray.md） */
      getCloseToTrayCapability?(): Promise<import("@zcode/shared").DesktopCloseToTrayCapability>;
      /** 快捷键设置页录制态开关：main 暂时摘除可配置菜单 accelerator */
      setShortcutRecordingActive?(active: boolean): void;
      /** 注册 main 进程要求聚焦指定 workspace tab 的回调，返回 disposer */
      onFocusTab(handler: (path: string) => void): () => void;
      /** 注册 main 进程触发新建 tab 的回调，返回 disposer */
      onNewTab(handler: () => void): () => void;
      /** 注册内置浏览器 webview 请求打开新页面的回调，返回 disposer */
      onOpenBrowserUrl?(handler: (request: EmbeddedBrowserOpenUrlRequest) => void): () => void;
      /** 注册内置浏览器网页权限/源选择/设备选择弹窗请求，返回 disposer */
      onEmbeddedBrowserPermissionPrompt?(
        handler: (event: EmbeddedBrowserPermissionPromptEvent) => void,
      ): () => void;
      /** 回传用户对内置浏览器权限弹窗的决策 */
      resolveEmbeddedBrowserPermissionPrompt?(
        request: EmbeddedBrowserPermissionResolveRequest,
      ): void;
      /** 读取内置浏览器站点权限记录（设置页「网站权限」） */
      getEmbeddedBrowserSitePermissions?(): Promise<EmbeddedBrowserSitePermissionsSnapshot>;
      /** 修改/删除单条站点权限 */
      setEmbeddedBrowserSitePermission?(
        request: EmbeddedBrowserSitePermissionUpdateRequest,
      ): Promise<EmbeddedBrowserSitePermissionsSnapshot>;
      /** 清空全部站点权限记录 */
      clearEmbeddedBrowserSitePermissions?(): Promise<EmbeddedBrowserSitePermissionsSnapshot>;
      /** 重置单个站点的全部权限记录 */
      resetEmbeddedBrowserSitePermission?(
        request: EmbeddedBrowserSitePermissionResetRequest,
      ): Promise<EmbeddedBrowserSitePermissionsSnapshot>;
      onBrowserViewReady?(
        handler: (payload: {
          workspaceKey: string;
          remoteSessionId?: string;
          sessionId: string;
          tabId: string;
          browserId: string;
          browserGeneration: number;
        }) => void,
      ): () => void;
      onBrowserViewOperation?(handler: (payload: BrowserViewOperationPayload) => void): () => void;
      onBrowserViewVisibility?(
        handler: (payload: {
          visible: boolean;
          workspaceKey: string;
          remoteSessionId: string | undefined;
          sessionId: string;
          tabId?: string;
          browserId: string;
          browserGeneration: number;
        }) => void,
      ): () => void;
      onBrowserViewViewportChanged?(
        handler: (payload: BrowserViewViewportChangedPayload) => void,
      ): () => void;
      onBrowserViewScreenshotSurfacePrepare?(
        handler: (payload: BrowserViewScreenshotSurfacePreparePayload) => void,
      ): () => void;
      onBrowserViewScreenshotSurfaceRelease?(
        handler: (payload: BrowserViewScreenshotSurfaceReleasePayload) => void,
      ): () => void;
      browserViewScreenshotSurfaceReady?(payload: BrowserViewScreenshotSurfaceReadyPayload): void;
      onBrowserViewCloseTab?(
        handler: (payload: BrowserViewCloseTabNotification) => void,
      ): () => void;
      onBrowserViewSuspend?(
        handler: (payload: BrowserViewResidencyTransitionPayload) => void,
      ): () => void;
      onBrowserViewRestore?(
        handler: (payload: BrowserViewResidencyTransitionPayload) => void,
      ): () => void;
      /** 注册 main 进程触发新建任务的回调，返回 disposer */
      onNewTask(handler: () => void): () => void;
      /** 注册 main 进程请求关闭当前上下文的回调，返回 disposer */
      onCloseActiveContextRequest?(handler: () => void): () => void;

      /** 语音输入：查询/请求本 App 的麦克风授权（macOS） */
      ensureMicrophoneAccess?(): Promise<import("@zcode/shared").MicrophoneAccessResult>;
      /** 语音输入：macOS 重置本 App 的麦克风授权记录并重新请求 */
      resetMicrophoneAccess?(): Promise<import("@zcode/shared").MicrophoneAccessResetResult>;
      /** 语音输入：打开系统麦克风权限 / 声音输入设置页 */
      openMicrophoneSettings?(target: import("@zcode/shared").MicrophoneSettingsTarget): Promise<boolean>;
      /** 内置浏览器下载开始（main → renderer 通知），返回 disposer */
      onBrowserViewDownloadStarted?(
        handler: (payload: { webContentsId: number; urls: string[] }) => void,
      ): () => void;
      /** 扩展通知点击（main → renderer 通知），返回 disposer */
      onExtensionNotificationClick?(handler: (click: import("@zcode/shared").ExtensionNotificationClick) => void): () => void;
      /** App Control 导航消息（main → renderer 订阅），返回 disposer */
      onAppControlNavigationMessage?(handler: (message: import("@zcode/shared").AppNavigationRendererMessage) => void): () => void;
      /** App Control 导航回传（renderer → main） */
      sendAppControlNavigation?(payload: unknown): void;
      /** 用指定 URL 加载内置浏览器 view */
      browserViewLoadUrl?(payload: { webContentsId: number; url: string }): Promise<void>;
      /** 查询可用「打开方式」应用列表 */
      getFileApplications?(target: import("@zcode/shared").FileApplicationTarget): Promise<import("@zcode/shared").ApplicationInfo[]>;
      /** 用指定应用打开文件 */
      openFileWithApplication?(
        applicationId: string,
        target: import("@zcode/shared").FileApplicationTarget,
      ): Promise<{ success: boolean; error?: string }>;
      /** 设备 ID（desktop 注入的稳定标识） */
      getDeviceId?(): string;
      /** 扩展的系统通知（§18.1 H8） */
      showExtensionNotification(
        payload: import("@zcode/shared").ExtensionNotificationPayload,
      ): Promise<import("@zcode/shared").NotificationsShowResult>;
      /** 注册 main 转来的验证码出票请求（Host 自动领取借渲染进程跑无感验证） */
      onMarketingCaptchaRequest?(
        handler: (request: import("@zcode/shared").MarketingCaptchaProofRequest) => void,
      ): () => void;
      /** 回传验证码出票结果（票据或失败原因） */
      reportMarketingCaptchaProof?(result: import("@zcode/shared").MarketingCaptchaProofResult): void;
      /** 注册 main 进程触发打开工作区的回调，返回 disposer */
      onOpenWorkspace?(handler: () => void): () => void;
      /** 注册 main 进程通过 deep link 直接打开本地工作区目录的回调，返回 disposer */
      onOpenWorkspacePath?(handler: (path: string) => void): () => void;
      /** 注册 main 进程打开内置反馈对话框的回调，返回 disposer */
      onOpenFeedbackDialog?(handler: () => void): () => void;
      /** 注册 main 进程打开我的工单面板的回调，返回 disposer */
      onOpenTicketsPanel?(handler: () => void): () => void;
      /** 注册窗口全屏状态变化回调，返回 disposer */
      onWindowFullscreenChanged(handler: (isFullscreen: boolean) => void): () => void;
      /** 读取窗口最大化状态与系统原生圆角能力 */
      getDesktopWindowChromeState?(): Promise<DesktopWindowChromeState>;
      /** 订阅窗口最大化状态与系统原生圆角能力变化 */
      onDesktopWindowChromeStateChanged?(
        handler: (state: DesktopWindowChromeState) => void,
      ): () => void;
      /** 同步读取当前原生窗口控制区安全边距 */
      getWindowControlsOverlayMetrics?(): import("@zcode/shared").WindowControlsOverlayMetrics | null;
      /** 注册原生窗口控制区安全边距变化回调，返回 disposer */
      onWindowControlsOverlayChanged?(
        handler: (metrics: import("@zcode/shared").WindowControlsOverlayMetrics) => void,
      ): () => void;
      /** 读取当前桌面窗口页面缩放档位 */
      getDesktopZoomLevel?(): Promise<DesktopZoomState>;
      /** 订阅当前桌面窗口页面缩放档位变化 */
      onDesktopZoomLevelChanged?(handler: (state: DesktopZoomState) => void): () => void;
      /** 注册用户点击系统通知后跳转到对应任务的回调，返回 disposer */
      onTaskNotificationClick(handler: (taskId: string) => void): () => void;
      /** 打开外部 URL */
      openExternal(url: string): void;
      /** 查询当前语言下是否存在可用的用户社群入口 */
      canOpenCommunity(locale: Locale): Promise<boolean>;
      /** 在系统文件管理器中打开指定路径 */
      openInFileManager(path: string): Promise<{ success: boolean; error?: string }>;
      /** 使用系统默认应用打开本地文件 */
      openExternalFile(path: string): Promise<{ success: boolean; error?: string }>;
      /** 打开 XCode Computer Use 完整权限引导 */
      openCuaPermissionOnboarding?(
        options?: OpenCuaPermissionOnboardingOptions,
      ): Promise<CuaAccessibilitySettingsResult>;
      /** 只取消当前 renderer 以 operationId 发起的 onboarding participant。 */
      cancelCuaPermissionOnboarding?(operationId: string): void;
      /** 预热并缓存已验证的 Helper 路径，使 dragstart 能同步 startDrag */
      prepareCuaHelperPermissionDrag?(): Promise<PrepareCuaHelperPermissionDragResult>;
      /** 从权限浮窗拖拽 Helper.app 到 macOS 权限列表 */
      startCuaHelperPermissionDrag?(): void;
      /** 上报 OAuth state 用于 deep link 路由 */
      registerOAuthState(payload: OAuthStateRegistration): void;
      notifyWebRemoteControlAuthStateChanged(change: WebRemoteControlAuthStateChange): void;
      /** 注册 OAuth deep link 回调，返回 disposer */
      onOAuthCallback(cb: (url: string) => void): () => void;
      /** 注册支付 deep link 回调，返回 disposer */
      onPaymentCallback(cb: (url: string) => void): () => void;
      /** 注册分享链接导入的回调，返回 disposer */
      onShareImport?(callback: (payload: { shareCode: string }) => void): () => void;
      /** 通知 main process renderer 已就绪 */
      notifyRendererReady(): void;
      /** 同步当前 renderer 的 telemetry 上下文到 main process */
      syncTelemetryContext(context: TelemetryRendererContext): void;
      /** 通过 main process 统一上报业务 telemetry 事件 */
      reportTelemetryEvent(payload: RendererTelemetryEventPayload): Promise<void>;
      /** 通过 main process 统一上报 ARMS 自定义事件 */
      reportArmsCustomEvent(payload: ArmsCustomEventPayload): Promise<void>;
      /** 读取 Desktop Renderer 用户操作 Trace 灰度配置。 */
      getRendererActionTraceConfig?(): Promise<RendererActionTraceConfigV1>;
      /** 订阅 Renderer 用户操作 Trace 灰度配置变化。 */
      onRendererActionTraceConfigChanged?(
        callback: (config: RendererActionTraceConfigV1) => void,
      ): () => void;
      /** 发送已结束的 ui_action batch；Main 不返回业务结果。 */
      reportRendererActionTraceBatch?(batch: RendererActionTraceBatchV1): void;
      /** 发送已结束的本地首字延迟 batch；单向 send，Main 不回执。 */
      reportLocalTtftBatch(batch: import("@zcode/shared").LocalTtftBatch): void;
      /** 主窗口 renderer 的 60 秒 heap 读数；单向 send，Main 不回执。 */
      reportRendererHeapSample?(sample: RendererHeapSample): void;
      /** 触发任务状态对应的系统通知 */
      showTaskNotification(payload: TaskNotificationPayload): void;
      /** 导出日志：打包 ~/.xcode/v2 及外部 agent 日志为 zip 并在 Finder 中显示 */
      exportLogs(): Promise<{
        success: boolean;
        path?: string;
        error?: string;
      }>;
      /** 截取当前窗口，用于错误反馈携带现场画面 */
      captureWindowScreenshot?(): Promise<WindowScreenshotResult | null>;
      /** main 验签后把本地预览地址还原为源 HTML 的 file URL；不可信或非 HTML 为 null */
      resolveBrowserPreviewSource?(url: string): Promise<string | null>;
      browserViewAttachGuest?(payload: {
        key: string;
        webContentsId: number;
        active?: boolean;
        workspaceKey?: string;
        remoteSessionId?: string;
        sessionId?: string;
        residencyGeneration?: number;
      }): Promise<import("@zcode/shared").BrowserGuestAttachResult>;
      /** 重建 `<webview>` 前让 main 精确断开旧 guest 的 CDP。 */
      browserViewDetachGuest?(payload: { key: string; webContentsId: number }): Promise<boolean>;
      browserViewCloseTab?(payload: BrowserViewCloseTabRequest): Promise<void>;
      browserViewReportResidency?(payload: BrowserViewResidencyReportPayload): Promise<void>;
      browserViewPromoteDraftTabs?(payload: BrowserViewPromoteDraftTabsRequest): Promise<string[]>;
      browserViewSuspendReady?(payload: { tabId: string; generation: number }): Promise<void>;
      browserViewEnsureResident?(payload: BrowserViewCloseTabRequest): Promise<void>;
      browserViewRestoreTabs?(
        payload: BrowserViewRestoreTabsRequest,
      ): Promise<BrowserViewRestoredTabShell[]>;
      /** renderer 自由尺寸回写 main。 */
      browserViewUpdateViewport?(payload: {
        tabId: string;
        viewport: BrowserViewportSize | null;
      }): Promise<void>;
      /** 从自动发现的 Chrome Profile 一次性导入内置浏览器数据。 */
      importChromeBrowserData?(
        options?: import("@zcode/shared").ChromeBrowserDataImportOptions,
      ): Promise<ChromeBrowserDataImportResult>;
      /** 清理内置浏览器缓存或全部站点数据。 */
      clearEmbeddedBrowserData?(mode: "cache" | "all"): Promise<EmbeddedBrowserDataClearResult>;
      /** 读取 Chrome 扩展连接器状态。 */
      getChromeExtensionBridgeStatus?(): Promise<ChromeExtensionBridgeStatus>;
      /** Chrome 扩展连接或断开时回调最新状态，返回 disposer。 */
      onChromeExtensionBridgeStatusChanged?(
        callback: (status: ChromeExtensionBridgeStatus) => void,
      ): () => void;
      /** 同步并打开 Chrome 扩展目录。 */
      openChromeExtensionDirectory?(): Promise<ChromeExtensionDirectoryOpenResult>;
      /** 打开所选浏览器的扩展页；macOS 直接打开，其他平台复制地址。 */
      openBrowserExtensionsPage?(
        browser: BrowserUseExtensionBrowser,
      ): Promise<BrowserExtensionsPageOpenResult>;
      /** 注册新版本已下载完毕的回调，返回 disposer */
      onUpdateReady(callback: (version: string) => void): () => void;
      /** 注册"手动检查更新"结果的回调，返回 disposer */
      onUpdateCheckResult(callback: (payload: UpdateCheckResultPayload) => void): () => void;
      /** 注册自动更新持续状态变化，返回 disposer */
      onUpdateStateChanged?(callback: (payload: UpdateStatePayload) => void): () => void;
      /** 主动读取当前自动更新状态 */
      getUpdateState?(): Promise<UpdateStatePayload>;
      /** 开始下载当前已发现的更新 */
      downloadUpdate?(): Promise<void>;
      /** 取消当前正在下载的更新 */
      cancelUpdateDownload?(): Promise<void>;
      /** 打开或聚焦独立更新窗口 */
      openUpdateStatusWindow?(): Promise<void>;
      /** 读取自动更新偏好 */
      getAutoUpdatePreferences?(): Promise<{
        autoDownloadAndInstallUpdates: boolean;
      }>;
      /** 写入“自动下载并安装更新”偏好 */
      setAutoDownloadAndInstallUpdates?(enabled: boolean): Promise<void>;
      /** 跳过当前已发现的更新版本 */
      skipUpdateVersion?(version: string): Promise<void>;
      /** 注册应用语言变化，返回 disposer */
      onApplicationLocaleChanged?(callback: (locale: Locale) => void): () => void;
      /** 订阅 main 进程修改 settings 后的通知 */
      onSettingsChanged?(callback: () => void): () => void;
      /** 查询桌面端正在运行的会话数量 */
      getDesktopSessionActivity?(): Promise<{
        runningAgentSessionCount: number;
      }>;
      /** 注册更新安装后的版本说明，返回 disposer */
      onPostUpdateReleaseNotes(
        callback: (payload: PostUpdateReleaseNotesPayload) => void,
      ): () => void;
      /** 标记当前版本说明已读 */
      acknowledgePostUpdateReleaseNotes(version: string): Promise<void>;
      /** 用户确认重启安装更新 */
      quitAndInstallUpdate(): Promise<void>;
      /** 获取已安装的编辑器/终端列表（含图标） */
      getInstalledEditors(filePath?: string): Promise<EditorInfo[]>;
      /** 按兼容 bundle id 或结构化 locator 获取系统应用图标 */
      getApplicationIcon?(
        request: string | ApplicationIconRequest,
      ): Promise<ApplicationIconInfo | null>;
      /** 用指定编辑器打开路径 */
      openInEditor(
        editorId: string,
        path: string,
        options?: OpenInEditorOptions,
      ): Promise<{ success: boolean; error?: string }>;
      /** 执行桌面窗口级命令 */
      executeDesktopCommand(command: DesktopCommandId): Promise<void>;
      /** 同步应用菜单语言 */
      setApplicationLocale(locale: Locale): Promise<void>;
      /** 保存 Agent 回复语言（空串清除） */
      setReplyLanguage(language: string): Promise<void>;
      /** 读取宿主系统语言 */
      getSystemLocale?(): Promise<Locale>;
      /** 读取操作系统首选语言的原始标签 */
      getSystemLanguageTag?(): Promise<string | null>;
      /** 同步标题栏亮暗色 */
      setTitleBarTheme(theme: DesktopTitleBarTheme): Promise<void>;
      /** 读取开发态 stdio tap proxy 开关状态 */
      getZCodeStdioTapDevState?(): Promise<import("@zcode/shared").ZCodeStdioTapDevState>;
    };
  }
}
