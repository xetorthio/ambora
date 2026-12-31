import {
  ipcMain,
  shell,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Session,
  type WebFrameMain,
} from 'electron'

let appUrl: URL | null = null

/** Declare the one page that may use the preload bridge. */
export function setAppUrl(url: string): void {
  appUrl = new URL(url)
}

export function isAppUrl(candidate: string): boolean {
  if (!appUrl) return false
  try {
    const url = new URL(candidate)
    // The phone remote shares the origin in production, so the path counts too.
    return url.origin === appUrl.origin && url.pathname.startsWith(appUrl.pathname)
  } catch {
    return false
  }
}

export function openExternalSafely(target: string): void {
  try {
    if (new URL(target).protocol !== 'https:') return
  } catch {
    return
  }
  void shell.openExternal(target)
}

/** Keep the window on Ambora's own page, because the preload follows it anywhere. */
export function restrictNavigation(win: BrowserWindow): void {
  const blockForeign = (event: { preventDefault: () => void }, url: string): void => {
    if (!isAppUrl(url)) event.preventDefault()
  }
  win.webContents.on('will-navigate', (event) => blockForeign(event, event.url))
  win.webContents.on('will-redirect', (event) => {
    if (event.isMainFrame) blockForeign(event, event.url)
  })
  win.webContents.setWindowOpenHandler((details) => {
    openExternalSafely(details.url)
    return { action: 'deny' }
  })
}

/** True for Ambora's own page, never for a frame inside it such as YouTube's. */
export function isAppFrame(frame: WebFrameMain | null): boolean {
  return frame !== null && frame.parent === null && isAppUrl(frame.url)
}

/**
 * Refuse every browser permission. Electron grants them all by default, to the
 * YouTube frame too. The exception is the system-audio capture that levels
 * YouTube on Windows, and only Ambora's own page may ask for it.
 */
export function restrictPermissions(session: Session, allowCapture: boolean): void {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(
      allowCapture &&
        permission === 'display-capture' &&
        details.isMainFrame &&
        isAppUrl(details.requestingUrl),
    )
  })
  session.setPermissionCheckHandler(() => false)
}

function isTrustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  if (frame) return isAppFrame(frame)
  // The frame is already gone when a save arrives as the window closes. Judge
  // it by the page the window was showing rather than dropping the save.
  return !event.sender.isDestroyed() && isAppUrl(event.sender.getURL())
}

/** `ipcMain.handle` that only answers Ambora's own page. */
export function handleTrusted<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error(`Refused ${channel} from an unknown page`)
    return handler(event, ...(args as Args))
  })
}

/** `ipcMain.on` that only listens to Ambora's own page. */
export function onTrusted<Args extends unknown[]>(
  channel: string,
  listener: (event: IpcMainEvent, ...args: Args) => void,
): void {
  ipcMain.on(channel, (event, ...args) => {
    if (isTrustedSender(event)) listener(event, ...(args as Args))
  })
}
