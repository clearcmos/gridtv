import assert from 'assert'
import {
  app,
  BrowserWindow,
  Event as ElectronEvent,
  Input,
  ipcMain,
  screen,
  WebContents,
  WebContentsView,
} from 'electron'
import EventEmitter from 'events'
import {
  boxesFromViewContentMap,
  computeBoxRect,
  computeLiveTileContentLayout,
  ContentDisplayOptions,
  StreamData,
  StreamList,
  StreamwallState,
  StreamWindowConfig,
  ViewContent,
  ViewContentMap,
  ViewState,
  wallControlCommandSchema,
  type Rectangle,
  type WallAudioMode,
  type WallControlCommand,
  type WallFitMode,
} from 'gridtv-shared'
import intersection from 'lodash/intersection'
import isEqual from 'lodash/isEqual'
import path from 'path'
import { createActor, EventFrom, SnapshotFrom } from 'xstate'
import {
  DEFAULT_STREAM_MEDIA_CONFIG,
  type StreamMediaConfig,
} from '../mediaConfig'
import {
  buildTwitchChatEmbedURL,
  computeTwitchChatDockWidth,
  TWITCH_CHAT_REFERRER,
} from '../twitchChat'
import { twitchQualityArgument } from '../twitchPlayer'
import {
  parseWallShortcutInput,
  WallShortcutRouter,
  type WallShortcutInput,
} from '../wallShortcuts'
import { devServerOrigin, loadHTML } from './loadHTML'
import log from './logger'
import { secureStreamView } from './navigationSecurity'
import { hardenSession, streamViewPartition } from './partitions'
import viewStateMachine, {
  DEFAULT_RETRY_CONFIG,
  RetryConfig,
  ViewActor,
} from './viewStateMachine'
import { resolveWindowPlacement } from './windowPlacement'

function getDisplayOptions(stream: StreamData): ContentDisplayOptions {
  if (!stream) {
    return {}
  }
  const { rotation } = stream
  return { rotation }
}

/**
 * Picks the work area a maximized wall should be laid out within.
 *
 * The obvious `screen.getDisplayMatching(contentBounds)` resolves the monitor
 * from the window's global position, but KDE/Wayland routinely reports a
 * maximized window's position as the left origin (x:0) regardless of which
 * monitor it actually occupies. When a narrower or rotated display sits at that
 * origin (e.g. a portrait panel left of a landscape monitor), the mismatched
 * position makes getDisplayMatching pick the wrong, smaller monitor, whose work
 * area then shrinks the wall (a 1707px-wide landscape wall clamped down to a
 * 960px portrait monitor's width).
 *
 * A maximized window's content *width* equals its own monitor's work-area
 * width, and that width reliably distinguishes monitors even when the reported
 * position does not. So match on it: choose the narrowest work area that still
 * fits the content width (tie-broken by the closest height). A monitor
 * narrower than the wall can never be chosen, so it can no longer shrink it.
 * When no monitor is wide enough (an empty display list under test, or a
 * transient over-report), fall back to the position-matched work area, which is
 * always correct on a single-monitor setup.
 */
export function selectMaximizedWorkArea(
  contentSize: readonly [number, number],
  displays: ReadonlyArray<{ workArea: Rectangle }>,
  fallbackWorkArea: Rectangle,
): Rectangle {
  const [width, height] = contentSize
  let best: Rectangle | undefined
  let bestScore = Infinity
  for (const { workArea } of displays) {
    if (workArea.width < width) {
      continue
    }
    // Weight the horizontal fit far above the vertical one so the monitor whose
    // width matches the wall always wins; height only breaks ties between
    // equally wide monitors.
    const score =
      (workArea.width - width) * 100_000 + Math.abs(workArea.height - height)
    if (score < bestScore) {
      bestScore = score
      best = workArea
    }
  }
  return best ?? fallbackWorkArea
}

/**
 * KDE/Wayland can briefly report a maximized content rectangle extending
 * beneath a reserved panel. Clamp it to the display work area so the grid is
 * laid out only inside pixels the operator can actually see.
 */
export function clampContentSizeToWorkArea(
  contentSize: readonly [number, number],
  contentBounds: Rectangle,
  workArea: Rectangle,
): [number, number] {
  const [width, height] = contentSize
  // If the reported window rectangle does not intersect the work area at all,
  // the compositor is withholding usable global coordinates. The clamp would be
  // meaningless, so keep Electron's size and let the delayed probes converge.
  const overlapsX =
    contentBounds.x < workArea.x + workArea.width &&
    contentBounds.x + width > workArea.x
  const overlapsY =
    contentBounds.y < workArea.y + workArea.height &&
    contentBounds.y + height > workArea.y
  if (!overlapsX || !overlapsY) {
    return [width, height]
  }
  // Subtract only a *positive* offset of the content past the work-area origin,
  // i.e. a reserved panel pushing the content down or right. A negative offset
  // means the reported position sits left of / above the work area, which on
  // multi-monitor Wayland just reflects the unreliable global position of a
  // window that is really on another monitor; it must not shrink the axis.
  const usableWidth = workArea.width - Math.max(0, contentBounds.x - workArea.x)
  const usableHeight =
    workArea.height - Math.max(0, contentBounds.y - workArea.y)
  return [Math.min(width, usableWidth), Math.min(height, usableHeight)]
}

/**
 * Map the Wayland surface before requesting maximization. In the real KDE
 * startup path a maximize request made while the window was still hidden was
 * silently lost, leaving the 1920x1080 default window underneath the panel.
 */
export function showInitialStreamWindow(
  win: Pick<BrowserWindow, 'show' | 'maximize'>,
  fullscreen: boolean,
) {
  win.show()
  if (!fullscreen) {
    win.maximize()
  }
}

export interface StreamWindowEventMap {
  load: []
  close: [ElectronEvent]
  state: [ViewState[]]
  resize: []
  control: [WallControlCommand]
  /** Native fullscreen was left outside the normal tile-collapse path. */
  tileFullscreenExited: []
}

export default class StreamWindow extends EventEmitter<StreamWindowEventMap> {
  config: StreamWindowConfig
  retryConfig: RetryConfig
  // Whether a parked (hidden) view also has its underlying media playback
  // paused, instead of being kept fully live off-screen. Optional (issue
  // #374): trades the parked view's instant-resume smoothness for lower
  // CPU/network usage while it's hidden behind a fullscreen expansion.
  pauseParkedViews: boolean
  mediaConfig: StreamMediaConfig
  win: BrowserWindow
  // One hidden host is enough for every view being loaded or temporarily
  // parked. Upstream created a BrowserWindow (and blank renderer) per stream.
  offscreenWin: BrowserWindow
  backgroundView: WebContentsView
  overlayView: WebContentsView
  chatView: WebContentsView | undefined
  chatChannel: string | undefined
  fullscreenChatVisible: boolean
  views: Map<number, ViewActor>
  // Actors temporarily excluded from `views` (and therefore from
  // `emitState()`) while a fullscreen expansion hides them behind the
  // expanded view, kept alive instead of torn down so a later collapse can
  // reposition them without a reload (issue #369). Populated by `setViews`
  // when called with `{ parkUnused: true }`; cleared and re-considered as
  // reuse candidates on every subsequent `setViews` call.
  parkedViews: Map<number, ViewActor>
  // Routes IPC messages from a specific WebContentsView back to whichever
  // actor owns it. Keyed by live `webContents.id`, unlike `views` (keyed by
  // each actor's stable `context.id`, fixed at creation): once a content swap
  // (see viewStateMachine's `running.swap`) promotes a preloaded view to be
  // an actor's current one, that view's webContents.id generally differs
  // from the actor's original `context.id`, so routing needs its own map.
  viewsByWebContentsId: Map<number, ViewActor>
  // Wayland can emit maximize/restore before getContentSize() reflects the
  // compositor's final allocation. Keep short follow-up probes so every layer
  // converges without requiring a manual unmaximize/remaximize cycle.
  resizeSyncTimers: Array<ReturnType<typeof setTimeout>>
  // Native Wayland window-state requests are asynchronous and can be dropped
  // during initial surface mapping. Retry briefly until KWin acknowledges the
  // maximized state.
  initialMaximizeTimers: Array<ReturnType<typeof setTimeout>>
  // `undefined` means no tile owns native fullscreen. Otherwise this records
  // whether the wall was already fullscreen before that tile was expanded, so
  // collapsing it can restore the exact previous window mode.
  nativeFullscreenBeforeTile: boolean | undefined
  // Wayland may emit a stale leave-full-screen event while an asynchronous
  // fullscreen request is still pending. Only a leave after an acknowledged
  // entry is a real external exit.
  tileNativeFullscreenEntered: boolean
  private readonly wallShortcutRouter: WallShortcutRouter

  constructor(
    config: StreamWindowConfig,
    retryConfig: RetryConfig = DEFAULT_RETRY_CONFIG,
    pauseParkedViews = false,
    mediaConfig: StreamMediaConfig = DEFAULT_STREAM_MEDIA_CONFIG,
  ) {
    super()
    // StreamWindow owns its mutable runtime geometry. Published state receives
    // snapshots through LiveWallSession rather than sharing this reference.
    this.config = { ...config }
    this.retryConfig = retryConfig
    this.pauseParkedViews = pauseParkedViews
    this.mediaConfig = mediaConfig
    this.views = new Map()
    this.parkedViews = new Map()
    this.viewsByWebContentsId = new Map()
    this.nativeFullscreenBeforeTile = undefined
    this.tileNativeFullscreenEntered = false
    this.wallShortcutRouter = new WallShortcutRouter()
    this.resizeSyncTimers = []
    this.initialMaximizeTimers = []
    this.chatView = undefined
    this.chatChannel = undefined
    this.fullscreenChatVisible = false

    const {
      width,
      height,
      x,
      y,
      frameless,
      fullscreen,
      display,
      backgroundColor,
    } = this.config
    // Resolve which monitor and geometry to open on. Done here (not at config
    // parse time) because the display list only exists once Electron is ready.
    const { placement, warning } = resolveWindowPlacement(
      { x, y, width, height, display, fullscreen },
      screen.getAllDisplays(),
    )
    if (warning) {
      console.warn(warning)
    }
    const win = new BrowserWindow({
      title: 'gridtv',
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      fullscreen: placement.fullscreen,
      frame: !frameless,
      backgroundColor,
      icon: app.isPackaged
        ? path.join(process.resourcesPath, 'icon.png')
        : path.join(app.getAppPath(), 'assets', 'icon.png'),
      useContentSize: true,
      show: false,
    })
    win.removeMenu()
    win.loadURL('about:blank')
    win.webContents.on('before-input-event', (event, input) =>
      this.forwardWallKeyboardShortcut(event, input, 'window'),
    )
    win.on('close', (event) => this.emit('close', event))
    win.on('blur', () => this.wallShortcutRouter.reset())

    win.once('ready-to-show', () => {
      log.debug(
        `Showing StreamWindow ${fullscreen ? 'fullscreen' : 'maximized'}...`,
      )
      showInitialStreamWindow(win, fullscreen)
      if (!fullscreen) {
        this.scheduleInitialMaximizeSync()
      }
      this.scheduleResizeSync()
    })

    // Keep the wall responsive: when the window is resized / maximized /
    // fullscreened, rescale the background, overlay and stream views to fill
    // the new content area.
    const scheduleResizeSync = () => this.scheduleResizeSync()
    win.on('resize', scheduleResizeSync)
    win.on('move', scheduleResizeSync)
    win.on('maximize', scheduleResizeSync)
    win.on('unmaximize', scheduleResizeSync)
    win.on('restore', scheduleResizeSync)
    win.on('show', scheduleResizeSync)
    win.on('enter-full-screen', () => {
      log.debug('Fullscreen diagnostic: Electron enter-full-screen event', {
        nativeFullscreenBeforeTile: this.nativeFullscreenBeforeTile,
        tileNativeFullscreenEntered: this.tileNativeFullscreenEntered,
        isFullScreen: win.isFullScreen(),
      })
      scheduleResizeSync()
      this.handleNativeFullscreenEnter()
    })
    win.on('leave-full-screen', () => {
      log.debug('Fullscreen diagnostic: Electron leave-full-screen event', {
        nativeFullscreenBeforeTile: this.nativeFullscreenBeforeTile,
        tileNativeFullscreenEntered: this.tileNativeFullscreenEntered,
        isFullScreen: win.isFullScreen(),
      })
      scheduleResizeSync()
      this.handleNativeFullscreenExit()
    })
    const handleDisplayMetricsChanged = () => scheduleResizeSync()
    screen.on('display-metrics-changed', handleDisplayMetricsChanged)

    this.win = win

    const offscreenWin = new BrowserWindow({
      width,
      height,
      show: false,
    })
    this.offscreenWin = offscreenWin
    win.on('closed', () => {
      this.clearResizeSyncTimers()
      this.clearInitialMaximizeTimers()
      screen.off('display-metrics-changed', handleDisplayMetricsChanged)
      if (!offscreenWin.isDestroyed()) {
        offscreenWin.destroy()
      }
      if (this.chatView && !this.chatView.webContents.isDestroyed()) {
        this.chatView.webContents.close()
      }
    })

    const backgroundView = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'layerPreload.cjs'),
      },
    })
    backgroundView.setBackgroundColor('#0000')
    win.contentView.addChildView(backgroundView)
    backgroundView.setBounds({
      x: 0,
      y: 0,
      width,
      height,
    })
    loadHTML(backgroundView.webContents, 'background')
    this.backgroundView = backgroundView
    backgroundView.webContents.on('before-input-event', (event, input) =>
      this.forwardWallKeyboardShortcut(event, input, 'background'),
    )

    const overlayView = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        preload: path.join(__dirname, 'layerPreload.cjs'),
      },
    })
    overlayView.setBackgroundColor('#0000')
    win.contentView.addChildView(overlayView)
    overlayView.setBounds({
      x: 0,
      y: 0,
      width,
      height,
    })
    loadHTML(overlayView.webContents, 'overlay')
    this.overlayView = overlayView
    ipcMain.handle('layer:load', (ev) => {
      if (
        ev.sender !== this.backgroundView.webContents &&
        ev.sender !== this.overlayView.webContents
      ) {
        return
      }
      this.emit('load')
    })

    // Whether this IPC message came from the view an actor is currently
    // preloading in the background (see viewStateMachine's `running.swap`),
    // as opposed to the one it's actively displaying -- so the two can be
    // routed to distinct events instead of being conflated.
    const isFromNextView = (actor: ViewActor, senderId: number) =>
      actor.getSnapshot().context.next?.view.webContents.id === senderId

    ipcMain.handle('view-init', async (ev) => {
      const view = this.viewsByWebContentsId.get(ev.sender.id)
      if (!view) {
        return
      }
      const { content, options, volume, fitMode } = view.getSnapshot().context
      view.send({
        type: isFromNextView(view, ev.sender.id)
          ? 'NEXT_VIEW_INIT'
          : 'VIEW_INIT',
      })
      return { content, options, volume, fitMode, media: this.mediaConfig }
    })
    ipcMain.on('view-loaded', (ev) => {
      const view = this.viewsByWebContentsId.get(ev.sender.id)
      if (!view) {
        return
      }
      view.send({
        type: isFromNextView(view, ev.sender.id)
          ? 'NEXT_VIEW_LOADED'
          : 'VIEW_LOADED',
      })
    })
    ipcMain.on('view-stalled', (ev) => {
      this.viewsByWebContentsId.get(ev.sender.id)?.send({
        type: 'VIEW_STALLED',
      })
    })
    ipcMain.on('view-info', (ev, { info }) => {
      this.viewsByWebContentsId.get(ev.sender.id)?.send({
        type: 'VIEW_INFO',
        info,
      })
    })
    ipcMain.on('view-error', (ev, { error }) => {
      const view = this.viewsByWebContentsId.get(ev.sender.id)
      if (!view) {
        return
      }
      view.send({
        type: isFromNextView(view, ev.sender.id)
          ? 'NEXT_VIEW_ERROR'
          : 'VIEW_ERROR',
        error,
      })
    })
    ipcMain.on('devtools-overlay', () => {
      overlayView.webContents.openDevTools()
    })
    ipcMain.on('wall-control', (ev, rawCommand: unknown) => {
      // Only the trusted local overlay may control wall media. Stream pages
      // use separate WebContentsViews and cannot reach this channel through
      // the layer preload bridge.
      if (ev.sender !== overlayView.webContents) {
        return
      }
      const command = wallControlCommandSchema.safeParse(rawCommand)
      if (!command.success) {
        console.warn('Ignoring invalid wall control command')
        return
      }
      this.handleWallControl(command.data)
      this.emit('control', command.data)
    })
    ipcMain.on('wall:shortcut-input', (ev, rawInput: unknown) => {
      if (ev.sender !== overlayView.webContents) {
        return
      }
      const input = parseWallShortcutInput(rawInput)
      if (input) {
        this.forwardWallKeyboardShortcut(undefined, input, 'overlay')
      }
    })
  }

  private forwardWallKeyboardShortcut(
    event: ElectronEvent | undefined,
    input: Input | WallShortcutInput,
    source: 'window' | 'background' | 'stream' | 'chat' | 'overlay',
    includeTileKeys = true,
  ) {
    if (input.type !== 'keyDown' && input.type !== 'keyUp') {
      return
    }
    const result = this.wallShortcutRouter.route(
      {
        type: input.type,
        key: input.key,
        code: input.code,
        alt: input.alt,
        control: input.control,
        meta: input.meta,
        shift: input.shift,
        isAutoRepeat: input.isAutoRepeat,
      },
      includeTileKeys,
    )
    if (result.handled) {
      event?.preventDefault()
    }
    if (result.shortcut) {
      log.debug('Forwarding wall shortcut', {
        shortcut: result.shortcut,
        source,
      })
      this.overlayView?.webContents.send('wall:shortcut', result.shortcut)
    }
  }

  private syncOverlayAndChatBounds() {
    const { width, height } = this.config
    const chatWidth = this.fullscreenChatVisible
      ? computeTwitchChatDockWidth(width)
      : 0
    this.overlayView.setBounds({
      x: 0,
      y: 0,
      width: width - chatWidth,
      height,
    })
    if (this.fullscreenChatVisible && this.chatView) {
      this.chatView.setBounds({
        x: width - chatWidth,
        y: 0,
        width: chatWidth,
        height,
      })
    }
  }

  /** Shows or hides the interactive Twitch chat dock beside fullscreen video. */
  setFullscreenChat(channel: string | undefined, visible: boolean) {
    const shouldShow = visible && channel !== undefined
    this.fullscreenChatVisible = shouldShow

    if (!shouldShow) {
      if (
        this.chatView &&
        this.win.contentView.children.includes(this.chatView)
      ) {
        this.win.contentView.removeChildView(this.chatView)
      }
      this.syncOverlayAndChatBounds()
      return
    }

    if (!this.chatView) {
      const chatView = new WebContentsView({
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          backgroundThrottling: false,
          partition: streamViewPartition(this.mediaConfig.sessionMode),
        },
      })
      chatView.setBackgroundColor('#18181b')
      hardenSession(chatView.webContents.session)
      secureStreamView(chatView.webContents)
      // Keep function keys available after the operator clicks into chat, but
      // leave letter keys alone so the chat input remains fully usable.
      chatView.webContents.on('before-input-event', (event, input) =>
        this.forwardWallKeyboardShortcut(event, input, 'chat', false),
      )
      this.chatView = chatView
    }

    const chatView = this.chatView
    if (!this.win.contentView.children.includes(chatView)) {
      const overlayIndex = this.win.contentView.children.indexOf(
        this.overlayView,
      )
      this.win.contentView.addChildView(
        chatView,
        overlayIndex === -1
          ? this.win.contentView.children.length
          : overlayIndex,
      )
    }
    this.syncOverlayAndChatBounds()

    if (this.chatChannel !== channel) {
      this.chatChannel = channel
      void chatView.webContents
        .loadURL(buildTwitchChatEmbedURL(channel), {
          httpReferrer: TWITCH_CHAT_REFERRER,
        })
        .catch((error) => log.warn('Failed to load Twitch chat:', error))
    }
  }

  handleResize() {
    if (this.win.isDestroyed()) {
      return
    }
    const [contentWidth, contentHeight] = this.win.getContentSize()
    if (contentWidth === undefined || contentHeight === undefined) {
      return
    }
    let width = contentWidth
    let height = contentHeight
    if (this.win.isMaximized() && !this.win.isFullScreen()) {
      const contentBounds = this.win.getContentBounds()
      const workArea = selectMaximizedWorkArea(
        [width, height],
        screen.getAllDisplays(),
        screen.getDisplayMatching(contentBounds).workArea,
      )
      ;[width, height] = clampContentSizeToWorkArea(
        [width, height],
        contentBounds,
        workArea,
      )
    }
    if (width <= 0 || height <= 0) {
      return
    }
    if (width === this.config.width && height === this.config.height) {
      return
    }
    this.config.width = width
    this.config.height = height
    this.backgroundView.setBounds({ x: 0, y: 0, width, height })
    this.syncOverlayAndChatBounds()
    this.offscreenWin.setContentSize(width, height)
    // Let the main process re-layout the stream views and rebroadcast state
    // (config is shared by reference, so the overlay gets the new dimensions).
    this.emit('resize')
  }

  scheduleResizeSync() {
    this.handleResize()
    this.clearResizeSyncTimers()
    // KDE can finish its maximize/work-area negotiation well after the first
    // resize event. Probe until the compositor has had ample time to settle.
    this.resizeSyncTimers = [50, 250, 750, 1500].map((delay) =>
      setTimeout(() => this.handleResize(), delay),
    )
  }

  clearResizeSyncTimers() {
    for (const timer of this.resizeSyncTimers) {
      clearTimeout(timer)
    }
    this.resizeSyncTimers = []
  }

  scheduleInitialMaximizeSync() {
    this.clearInitialMaximizeTimers()
    this.initialMaximizeTimers = [50, 250, 750, 1500].map((delay) =>
      setTimeout(() => {
        if (this.win.isDestroyed() || this.win.isFullScreen()) {
          return
        }
        if (!this.win.isMaximized()) {
          log.debug(
            `Retrying dropped initial maximize request after ${delay}ms...`,
          )
          this.win.maximize()
        }
        if (delay === 1500) {
          log.debug('Initial StreamWindow geometry:', {
            windowSize: this.win.getSize(),
            contentSize: this.win.getContentSize(),
            maximized: this.win.isMaximized(),
            fullscreen: this.win.isFullScreen(),
          })
        }
      }, delay),
    )
  }

  clearInitialMaximizeTimers() {
    for (const timer of this.initialMaximizeTimers) {
      clearTimeout(timer)
    }
    this.initialMaximizeTimers = []
  }

  /**
   * Gives a wall tile true OS-level fullscreen, then restores the wall's prior
   * native window mode when that tile collapses. Repeated calls are idempotent
   * so renderer/state refreshes cannot overwrite the original restore point.
   */
  setTileNativeFullscreen(enabled: boolean) {
    if (this.win.isDestroyed()) {
      return
    }
    log.debug('Fullscreen diagnostic: native fullscreen request', {
      enabled,
      isFullScreen: this.win.isFullScreen(),
      nativeFullscreenBeforeTile: this.nativeFullscreenBeforeTile,
      tileNativeFullscreenEntered: this.tileNativeFullscreenEntered,
    })
    if (enabled) {
      if (this.nativeFullscreenBeforeTile !== undefined) {
        return
      }
      const wasFullscreen = this.win.isFullScreen()
      this.nativeFullscreenBeforeTile = wasFullscreen
      this.tileNativeFullscreenEntered = wasFullscreen
      if (!wasFullscreen) {
        log.debug('Requesting native fullscreen for expanded tile...')
        this.win.setFullScreen(true)
      }
      return
    }

    const restoreFullscreen = this.nativeFullscreenBeforeTile
    if (restoreFullscreen === undefined) {
      return
    }
    // Clear ownership before asking Electron to leave fullscreen. Its
    // `leave-full-screen` event is asynchronous and must not be mistaken for
    // an external compositor/window-manager exit.
    this.nativeFullscreenBeforeTile = undefined
    this.tileNativeFullscreenEntered = false
    // Always send the windowed restore request: on Wayland isFullScreen() can
    // still report false while an earlier fullscreen request is in flight.
    if (!restoreFullscreen || !this.win.isFullScreen()) {
      this.win.setFullScreen(restoreFullscreen)
    }
  }

  /** Records compositor acknowledgement of a pending tile-fullscreen entry. */
  handleNativeFullscreenEnter() {
    if (this.nativeFullscreenBeforeTile === undefined) {
      return
    }
    this.tileNativeFullscreenEntered = true
    log.debug('Native fullscreen entered for expanded tile.')
  }

  /** Collapses the tile if native fullscreen is exited externally. */
  handleNativeFullscreenExit() {
    if (this.nativeFullscreenBeforeTile === undefined) {
      return
    }
    if (!this.tileNativeFullscreenEntered) {
      log.debug(
        'Ignoring stale native fullscreen exit while entry is still pending.',
      )
      return
    }
    this.nativeFullscreenBeforeTile = undefined
    this.tileNativeFullscreenEntered = false
    log.debug('Native fullscreen exited externally; collapsing expanded tile.')
    this.emit('tileFullscreenExited')
  }

  /**
   * Creates a bare WebContentsView and returns the shared hidden host used
   * while views load or are parked, with no actor/routing attached yet.
   */
  private createRawView(): {
    view: WebContentsView
    offscreenWin: BrowserWindow
  } {
    const {
      config: { backgroundColor },
    } = this
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'mediaPreload.cjs'),
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
        partition: streamViewPartition(this.mediaConfig.sessionMode),
        additionalArguments: [
          twitchQualityArgument(this.mediaConfig.twitchQuality),
        ],
      },
    })
    hardenSession(view.webContents.session, {
      // In development the HLS renderer page and its assets are served from the
      // Vite dev server on loopback; allow that origin so the SSRF request guard
      // does not cancel them.
      allowedOrigins: [devServerOrigin()].filter((o) => o !== undefined),
    })
    view.setBackgroundColor(backgroundColor)

    // Lock the view to its stream URL: deny popups and block navigation/redirect
    // escapes while still allowing the page to reload itself.
    secureStreamView(view.webContents)
    view.webContents.on('before-input-event', (event, input) =>
      this.forwardWallKeyboardShortcut(event, input, 'stream'),
    )

    return { view, offscreenWin: this.offscreenWin }
  }

  /**
   * Wires up routing/failure-reporting for a view created by
   * `createRawView()` so it's addressable by `viewsByWebContentsId` and its
   * load failures reach the given actor as the right event. Split out from
   * `createRawView()` because it needs the actor, which doesn't exist yet
   * when the very first view for a new cell is created.
   */
  private registerView(view: WebContentsView, actor: ViewActor) {
    const viewId = view.webContents.id
    this.viewsByWebContentsId.set(viewId, actor)

    // Surface main-frame load failures (e.g. ERR_NAME_NOT_RESOLVED) as view
    // errors so the state machine leaves the loading state instead of hanging.
    // loadPage intentionally does not await loadURL — awaiting would delay the
    // navigate->waitForInit transition past the preload's early VIEW_INIT and
    // hang every view — so failures are reported here instead.
    view.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
        // -3 is ERR_ABORTED: superseded navigation or self-reload, not a failure.
        if (!isMainFrame || errorCode === -3) {
          return
        }
        const error = new Error(
          `Failed to load (${errorCode}): ${errorDescription}`,
        )
        const { context } = actor.getSnapshot()
        if (context.next?.view.webContents.id === viewId) {
          actor.send({ type: 'NEXT_VIEW_ERROR', error })
        } else if (context.view.webContents.id === viewId) {
          // Otherwise this view has since been retired (e.g. a swap promoted
          // a different one to current) -- ignore the stale event.
          actor.send({ type: 'VIEW_ERROR', error })
        }
      },
    )
  }

  /** Tears down a view while retaining the app-wide shared hidden host. */
  private disposeRawView(view: WebContentsView, offscreenWin: BrowserWindow) {
    this.viewsByWebContentsId.delete(view.webContents.id)
    offscreenWin.contentView.removeChildView(view)
    this.win.contentView.removeChildView(view)
    view.webContents.close()
  }

  /**
   * Moves a running actor's view off the visible wall onto the shared offscreen
   * host window, without touching the actor's state. Used to keep a
   * non-focused view alive (rather than torn down) across a fullscreen
   * expansion: `setViews`' own matchers can then find and reposition it again
   * on collapse -- via a normal `DISPLAY` event -- instead of recreating it
   * from scratch (issue #369). Mirrors `viewStateMachine`'s `offscreenView`
   * action, which the actor itself uses while a fresh view is loading.
   */
  private hideView(actor: ViewActor) {
    const { view, win, offscreenWin, pos } = actor.getSnapshot().context
    win.contentView.removeChildView(view)
    offscreenWin.contentView.addChildView(view)
    const hostBounds = offscreenWin.getBounds()
    // Keep the hidden viewport at its tile size so adaptive players do not
    // jump to wall-sized/high-resolution variants while parked.
    const width = Math.max(1, pos?.width ?? hostBounds.width)
    const height = Math.max(1, pos?.height ?? hostBounds.height)
    view.setBounds({ x: 0, y: 0, width, height })
    if (this.pauseParkedViews) {
      actor.send({ type: 'PAUSE' })
    }
  }

  createView() {
    const { win } = this
    assert(win != null, 'Window must be initialized')

    const { view, offscreenWin } = this.createRawView()
    const viewId = view.webContents.id

    // Forward-declared: `createNextView` closes over `actor` but must be
    // built before `createActor()` returns it, since it's part of that same
    // call's `input`. Assigned exactly once, right below.
    // eslint-disable-next-line prefer-const
    let actor!: ViewActor
    const createNextView = () => {
      const next = this.createRawView()
      this.registerView(next.view, actor)
      return next
    }

    actor = createActor(viewStateMachine, {
      input: {
        id: viewId,
        view,
        win,
        offscreenWin,
        retry: this.retryConfig,
        twitchPlayer: this.mediaConfig.twitchPlayer,
        createNextView,
        disposeView: (v: WebContentsView, w: BrowserWindow) =>
          this.disposeRawView(v, w),
      },
    })
    this.registerView(view, actor)

    let lastSnapshot: SnapshotFrom<typeof viewStateMachine> | undefined
    actor.subscribe((snapshot) => {
      if (snapshot === lastSnapshot) {
        return
      }
      lastSnapshot = snapshot
      this.emitState()
    })

    actor.start()

    return actor
  }

  emitState() {
    const states = Array.from(this.views.values(), (actor) => {
      const { value, context } = actor.getSnapshot()
      return {
        state: value,
        context: {
          id: context.id,
          content: context.content,
          info: context.info,
          pos: context.pos,
          error: context.error,
          volume: context.volume,
          wallAudioMode:
            (context.desiredAudio ?? 'muted') === 'muted' ? 'muted' : 'unmuted',
          isPaused: context.desiredPaused,
          wallFitMode: context.fitMode,
        },
      } satisfies ViewState
    })
    this.emit('state', states)
  }

  /**
   * Reconfigures the grid dimensions at runtime. The actual re-layout happens on
   * next `setViews()` call, which reads `cols`/`rows` from the owned runtime
   * config. LiveWallSession publishes a copied config snapshot after the
   * transition completes.
   */
  setGridSize(cols: number, rows: number) {
    this.config.cols = cols
    this.config.rows = rows
  }

  /** Switches the live-only wall to an exact number of edge-to-edge slots. */
  setTileCount(count: number) {
    this.config.tileCount = count
    // Keep the legacy grid fields internally consistent for state consumers
    // that have not learned about tileCount; the live layout uses tileCount.
    this.config.cols = count
    this.config.rows = 1
  }

  setViews(
    viewContentMap: ViewContentMap,
    streams: StreamList,
    {
      parkUnused = false,
      fillWall = false,
    }: { parkUnused?: boolean; fillWall?: boolean } = {},
  ) {
    const { width, height, cols, rows } = this.config
    const { views } = this
    const tileCount = this.config.tileCount
    const gridBoxes = boxesFromViewContentMap(cols, rows, viewContentMap)
    const firstContent = viewContentMap.values().next().value as
      ViewContent | undefined
    const fullscreenWidth =
      width -
      (fillWall && this.fullscreenChatVisible
        ? computeTwitchChatDockWidth(width)
        : 0)
    const boxes = fillWall
      ? firstContent
        ? [
            {
              content: firstContent,
              spaces: [...Array(tileCount ?? Math.max(1, cols * rows)).keys()],
              rect: { x: 0, y: 0, width: fullscreenWidth, height },
            },
          ]
        : []
      : tileCount == null
        ? gridBoxes.map((box) => ({
            content: box.content,
            spaces: box.spaces,
            rect: computeBoxRect(cols, rows, width, height, box),
          }))
        : computeLiveTileContentLayout(tileCount, width, height, viewContentMap)
    const remainingBoxes = new Set(boxes)
    // Views parked by a previous `parkUnused` call are reuse candidates too,
    // so a fullscreen collapse can find and reposition them via the matchers
    // below instead of creating new ones (issue #369).
    const unusedViews = new Set([
      ...views.values(),
      ...this.parkedViews.values(),
    ])
    // Snapshot which actor ids were parked coming into this call, so a view
    // matched back into a box below can be told to resume playback (issue
    // #374) -- `this.parkedViews` itself is cleared right after and
    // repopulated with whatever is still unused once this call is done.
    const previouslyParkedIds = new Set(this.parkedViews.keys())
    this.parkedViews.clear()
    const viewsToDisplay = []

    // We try to find the best match for moving / reusing existing views to match the new positions.
    const matchers: Array<
      (
        v: SnapshotFrom<typeof viewStateMachine>,
        content: ViewContent | undefined,
        spaces?: number[],
      ) => boolean
    > = [
      // First try to find a loaded view of the same URL in the same space...
      (v, content, spaces) =>
        isEqual(v.context.content, content) &&
        v.matches({ displaying: 'running' }) &&
        intersection(v.context.pos?.spaces, spaces).length > 0,
      // Then try to find a loaded view of the same URL...
      (v, content) =>
        isEqual(v.context.content, content) &&
        v.matches({ displaying: 'running' }),
      // Then try view with the same URL that is still loading...
      (v, content) => isEqual(v.context.content, content),
      // Finally, if no view already shows this content, reuse whichever
      // running view already occupies the box's space regardless of its
      // content, so a genuine content change (a playlist advance, a
      // drag-to-place reassignment) reuses the actor already there via a
      // DISPLAY event -- letting `running`'s own swap handling take over --
      // instead of always tearing it down and creating a brand-new one.
      // Scoped to `running` only: `loading`/`error` have no DISPLAY handler
      // of their own for changed content, so the event would bubble up to
      // `displaying`'s handler, whose `contentUnchanged` guard would then
      // silently drop it and strand the actor on its old content.
      (v, _content, spaces) =>
        v.matches({ displaying: 'running' }) &&
        intersection(v.context.pos?.spaces, spaces).length > 0,
    ]

    for (const matcher of matchers) {
      for (const box of remainingBoxes) {
        const { content, spaces } = box
        let foundView
        for (const view of unusedViews) {
          const snapshot = view.getSnapshot()
          if (matcher(snapshot, content, spaces)) {
            foundView = view
            break
          }
        }
        if (foundView) {
          viewsToDisplay.push({ box, view: foundView })
          unusedViews.delete(foundView)
          remainingBoxes.delete(box)
        }
      }
    }

    for (const box of remainingBoxes) {
      const view = this.createView()
      viewsToDisplay.push({ box, view })
    }

    const newViews = new Map()
    for (const { box, view } of viewsToDisplay) {
      const { content, spaces } = box
      if (!content) {
        // Route through the teardown path below instead of dropping the
        // reference outright, or the actor/WebContentsView/offscreen
        // BrowserWindow behind it leaks permanently.
        unusedViews.add(view)
        continue
      }

      const stream = streams.byURL?.get(content.url)
      if (!stream) {
        // Same leak risk as above, for a box whose URL isn't in `streams.byURL`.
        unusedViews.add(view)
        continue
      }

      const pos = { ...box.rect, spaces }

      view.send({ type: 'DISPLAY', pos, content })
      if (previouslyParkedIds.has(view.getSnapshot().context.id)) {
        // A parked actor deliberately retains its last logical position. On
        // collapse that position can be byte-for-byte identical, causing the
        // running state's DISPLAY fast path to no-op. RESTORE explicitly moves
        // its still-playing WebContentsView back from the hidden host.
        view.send({ type: 'RESTORE' })
      }
      view.send({ type: 'OPTIONS', options: getDisplayOptions(stream) })
      const viewId = view.getSnapshot().context.id
      if (this.pauseParkedViews && previouslyParkedIds.has(viewId)) {
        view.send({ type: 'RESUME' })
      }
      newViews.set(viewId, view)
    }
    for (const view of unusedViews) {
      if (parkUnused) {
        // Keep the actor alive, just hidden -- see `hideView` and the
        // `parkedViews` field.
        this.hideView(view)
        this.parkedViews.set(view.getSnapshot().context.id, view)
        continue
      }
      view.stop()
      const {
        view: contentView,
        offscreenWin,
        next,
        disposeView,
      } = view.getSnapshot().context
      disposeView(contentView, offscreenWin)
      // A preload can still be in flight for a cell being torn down entirely
      // (as opposed to just interrupted -- see viewStateMachine's `running.
      // exit` -- this covers the case where the whole actor is discarded);
      // dispose it too so its WebContentsView/offscreen window don't leak.
      if (next) {
        disposeView(next.view, next.offscreenWin)
      }
    }
    this.views = newViews
    this.emitState()
  }

  setListeningView(viewIdx: number | null) {
    const { views } = this
    for (const view of views.values()) {
      const snapshot = view.getSnapshot()
      if (!snapshot.matches('displaying')) {
        continue
      }
      const { context } = snapshot
      const isSelectedView =
        viewIdx != null
          ? (context.pos?.spaces.includes(viewIdx) ?? false)
          : false
      view.send({ type: isSelectedView ? 'UNMUTE' : 'MUTE' })
    }
  }

  findViewByIdx(viewIdx: number) {
    for (const view of this.views.values()) {
      if (view.getSnapshot().context.pos?.spaces?.includes?.(viewIdx)) {
        return view
      }
    }
  }

  sendViewEvent(viewIdx: number, event: EventFrom<typeof viewStateMachine>) {
    const view = this.findViewByIdx(viewIdx)
    if (view) {
      view.send(event)
    }
  }

  setViewBackgroundListening(viewIdx: number, listening: boolean) {
    const view = this.findViewByIdx(viewIdx)
    view?.send({
      type: listening ? 'BACKGROUND' : 'UNBACKGROUND',
    })
  }

  setViewBlurred(viewIdx: number, blurred: boolean) {
    this.sendViewEvent(viewIdx, { type: blurred ? 'BLUR' : 'UNBLUR' })
  }

  setViewVolume(viewIdx: number, volume: number) {
    this.sendViewEvent(viewIdx, { type: 'SET_VOLUME', volume })
  }

  setWallAudioMode(viewId: number, mode: WallAudioMode) {
    const view = this.views.get(viewId)
    if (!view) {
      return
    }
    view.send({ type: mode === 'muted' ? 'MUTE' : 'UNMUTE' })
  }

  setWallPlayback(viewId: number, paused: boolean) {
    this.views.get(viewId)?.send({ type: paused ? 'PAUSE' : 'RESUME' })
  }

  setWallVolume(viewId: number, volume: number) {
    this.views.get(viewId)?.send({ type: 'SET_VOLUME', volume })
  }

  setWallFitMode(viewId: number, mode: WallFitMode) {
    this.views.get(viewId)?.send({ type: 'SET_FIT_MODE', mode })
  }

  setAllWallFitModes(mode: WallFitMode) {
    for (const view of this.views.values()) {
      view.send({ type: 'SET_FIT_MODE', mode })
    }
  }

  /** Restores persisted live-wall controls for the actor occupying one slot. */
  applyWallTileSettings(
    viewIdx: number,
    settings: {
      audioMode: WallAudioMode
      volume: number
      paused: boolean
      fitMode: WallFitMode
    },
  ) {
    const view = this.findViewByIdx(viewIdx)
    if (!view) {
      return
    }
    const viewId = view.getSnapshot().context.id
    this.setWallVolume(viewId, settings.volume)
    this.setWallAudioMode(viewId, settings.audioMode)
    this.setWallPlayback(viewId, settings.paused)
    this.setWallFitMode(viewId, settings.fitMode)
  }

  handleWallControl(command: WallControlCommand) {
    switch (command.type) {
      case 'set-wall-playback':
        this.setWallPlayback(command.viewId, command.paused)
        break
      case 'set-wall-volume':
        this.setWallVolume(command.viewId, command.volume)
        break
      case 'set-wall-audio-mode':
        this.setWallAudioMode(command.viewId, command.mode)
        break
      case 'set-wall-fit-mode':
        this.setWallFitMode(command.viewId, command.mode)
        break
      case 'set-wall-fit-mode-all':
        this.setAllWallFitModes(command.mode)
        break
      case 'set-wall-tile-count':
      case 'set-wall-stream':
      case 'set-wall-fullscreen':
      case 'set-wall-chat-visible':
      case 'swap-wall-streams':
      case 'resize-wall-tile':
        // Main owns the persisted layout/source data and handles these after
        // the validated command is emitted through StreamWindowEventMap.
        break
    }
  }

  reloadView(viewIdx: number) {
    this.sendViewEvent(viewIdx, { type: 'RELOAD' })
  }

  openDevTools(viewIdx: number, inWebContents: WebContents) {
    this.sendViewEvent(viewIdx, { type: 'DEVTOOLS', inWebContents })
  }

  onState(state: StreamwallState) {
    this.overlayView.webContents.send('state', state)
    this.backgroundView.webContents.send('state', state)

    for (const view of this.views.values()) {
      const { content } = view.getSnapshot().context
      if (!content) {
        continue
      }

      const { url } = content
      const stream = state.streams.byURL?.get(url)
      if (stream) {
        view.send({
          type: 'OPTIONS',
          options: getDisplayOptions(stream),
        })
      }
    }
  }
}
