import {
  app,
  shell,
  BrowserWindow,
  protocol,
  net,
  dialog,
  desktopCapturer,
  session,
} from 'electron'
import {
  appendFileSync,
  createReadStream,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { Readable } from 'node:stream'
import { dirname, extname, join } from 'path'
import { randomUUID } from 'node:crypto'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { AMBORA_FILE_FILTER } from '../shared/exportTypes'
import icon from '../../resources/icon.png?asset'
import { loadCampaigns, saveCampaigns, flushSave } from './data'
import { loadPreferences, savePreferences } from './preferences'
import {
  startServer,
  startDesktopServer,
  stopServer,
  broadcastToClients,
  updateCachedState,
  getLocalIP,
  getConnectedClients,
  getRemoteKey,
  renewKey,
  setMainWindow,
  DEFAULT_PORT,
  PORT_ATTEMPTS,
} from './server'
import { cancelLufsRequest, flushLufsCache, getLufs } from './lufsCache'
import { probeAudioFile } from './audioProbe'
import { tokenFromLocalAudioUrl } from '../shared/localAudioUrl'
import { collectCampaignMedia } from './collectCampaignMedia'
import { initAutoUpdate } from './autoUpdate'
import {
  handleTrusted,
  isAppFrame,
  onTrusted,
  restrictNavigation,
  restrictPermissions,
  setAppUrl,
} from './windowSecurity'
import type {
  Campaign,
  CollectMediaProgress,
  RemoteFullState,
  RemoteStateMessage,
} from '../shared/types'

let mainWindow: BrowserWindow | null = null
// token -> absolute file path, and the reverse index so repeated requests for
// the same file reuse one token instead of growing the registry unbounded.
const audioPathRegistry = new Map<string, string>()
const audioTokenByPath = new Map<string, string>()

type DebugLogRecord = {
  timestamp: string
  rendererTimeMs: number
  event: string
  fields: Record<string, string | number | boolean | null | undefined>
}

function appendDebugLog(record: DebugLogRecord): void {
  const logPath = join(app.getPath('logs'), 'ambora-debug.log')
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf-8')
  } catch (error) {
    console.warn('[debug] failed to write renderer diagnostic:', error)
  }
}

// Map a file extension to a media MIME type so the renderer's <audio>
// element / FFmpeg demuxer gets an accurate content type.
function audioMimeForPath(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.mp3':
      return 'audio/mpeg'
    case '.m4a':
    case '.aac':
    case '.mp4':
      return 'audio/mp4'
    case '.flac':
      return 'audio/flac'
    case '.ogg':
    case '.oga':
      return 'audio/ogg'
    case '.opus':
      return 'audio/opus'
    case '.wav':
      return 'audio/wav'
    case '.webm':
      return 'audio/webm'
    default:
      return 'application/octet-stream'
  }
}

function createWindow(appUrl: string): BrowserWindow {
  // Create the browser window.
  const win = new BrowserWindow({
    title: `Ambora ${is.dev ? '(dev)' : `v${app.getVersion()}`}`,
    width: 900,
    height: 670,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      backgroundThrottling: false,
    },
  })

  win.on('ready-to-show', () => {
    win.show()
  })

  restrictNavigation(win)

  setAppUrl(appUrl)
  win.loadURL(appUrl)

  return win
}

function registerIpcHandlers(serverPort: number): void {
  handleTrusted('data:get-campaigns', () => {
    const startedAt = performance.now()
    const result = loadCampaigns()
    if (is.dev) {
      console.info(
        `[campaigns] loaded ${String(result.campaigns.length)} campaign(s) in ${(performance.now() - startedAt).toFixed(1)}ms`,
      )
    }
    return result
  })

  onTrusted('data:save-campaigns', (_event, campaigns: Campaign[]) => {
    saveCampaigns(campaigns)
  })

  handleTrusted('preferences:get', () => loadPreferences())

  handleTrusted('preferences:save', (_event, patch: unknown) => savePreferences(patch))

  handleTrusted('server:get-info', () => {
    return {
      port: serverPort,
      localIP: getLocalIP(),
      remoteKey: getRemoteKey(),
      clients: getConnectedClients(),
    }
  })

  handleTrusted('server:renew-key', () => renewKey())

  onTrusted('remote:state-update', (_event, message: RemoteStateMessage) => {
    broadcastToClients(message)
  })

  onTrusted('remote:full-state', (_event, state: RemoteFullState, broadcast = false) => {
    updateCachedState(state)
    if (broadcast) {
      broadcastToClients({ type: 'full-state', payload: state })
    }
  })

  handleTrusted('audio:register-path', (_event, filePath: string) => {
    const existing = audioTokenByPath.get(filePath)
    if (existing) return existing
    const token = randomUUID()
    audioPathRegistry.set(token, filePath)
    audioTokenByPath.set(filePath, token)
    return token
  })

  handleTrusted('audio:get-lufs', (_event, filePath: string, requestId: string) => {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      return { ok: false, reason: 'Missing file path' }
    }
    if (typeof requestId !== 'string' || requestId.length === 0) {
      return { ok: false, reason: 'Missing request id' }
    }
    return getLufs(filePath, requestId)
  })

  onTrusted('audio:cancel-lufs', (_event, requestId: string) => {
    if (typeof requestId === 'string' && requestId.length > 0) {
      cancelLufsRequest(requestId)
    }
  })

  handleTrusted('audio:probe-file', (_event, filePath: string) => {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      return { ok: false, reason: 'Missing file path' }
    }
    return probeAudioFile(filePath)
  })

  onTrusted('audio:show-in-folder', (_event, filePath: string) => {
    if (typeof filePath === 'string' && filePath.length > 0) {
      shell.showItemInFolder(filePath)
    }
  })

  onTrusted('debug:log', (_event, record: DebugLogRecord) => {
    if (!record || typeof record.event !== 'string' || record.event.length > 120) return
    appendDebugLog(record)
  })

  handleTrusted('app:get-version', () => {
    return app.getVersion()
  })

  handleTrusted(
    'campaign:export',
    async (_event, json: string, suggestedName: string): Promise<boolean> => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: suggestedName,
        filters: [AMBORA_FILE_FILTER],
      })
      if (canceled || !filePath) return false
      writeFileSync(filePath, json, 'utf-8')
      return true
    },
  )

  handleTrusted('campaign:import', async (): Promise<string | null> => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      filters: [AMBORA_FILE_FILTER],
      properties: ['openFile'],
    })
    if (canceled || filePaths.length === 0) return null
    return readFileSync(filePaths[0], 'utf-8')
  })

  handleTrusted('campaign:collect-media', (event, campaign: Campaign, requestId: string) =>
    collectCampaignMedia(campaign, (progress: CollectMediaProgress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('campaign:collect-media-progress', { requestId, progress })
      }
    }),
  )

  handleTrusted('youtube:get-title', async (_event, videoUrl: string) => {
    try {
      const response = await net.fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
      )
      if (!response.ok) return null
      const data = (await response.json()) as { title?: string }
      return data.title ?? null
    } catch {
      return null
    }
  })
}

// Register custom protocol for serving local audio files.
// Must be called before app is ready.
// `corsEnabled` matters for the fetch() consumers (ambient clip decoding, LUFS
// analysis): the renderer has an http:// origin, so reading this scheme with
// fetch() is a cross-origin request. Without it Chromium blocks the request
// outright and the caller only sees "Failed to fetch". The <audio> element path
// is unaffected either way — media loads are no-cors.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'local-audio',
    privileges: {
      // `standard` + `secure` are required for reliable Chromium media loads on
      // custom schemes (without them, some files intermittently fail to demux
      // with MEDIA_ERR_SRC_NOT_SUPPORTED). See electron#51442.
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
])

function reportFatalStartupError(error: unknown): void {
  console.error('[startup] Ambora could not start:', error)

  const lastPort = DEFAULT_PORT + PORT_ATTEMPTS - 1
  const detail = error instanceof Error ? error.message : String(error)
  const message =
    (error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE'
      ? `Ambora needs a local port to serve its own window and the phone remote, ` +
        `but every port from ${DEFAULT_PORT} to ${lastPort} is already taken.\n\n` +
        `A development server is the usual cause. Quit whatever is holding those ` +
        `ports and open Ambora again.`
      : `Ambora's local server did not start, so there is nothing for the app to load.` +
        `\n\n${detail}`

  dialog.showErrorBox('Ambora could not start', message)
  app.quit()
}

// Runs once Electron has finished initialization and is ready to create
// browser windows. Some APIs can only be used after that point.
async function startup(): Promise<void> {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // Serve local audio files via custom protocol so the renderer
  // can load them regardless of its own origin (http:// in dev, file:// in prod).
  protocol.handle('local-audio', (request) => {
    // Present on every response, including errors: without it a fetch() caller
    // sees a generic "Failed to fetch" instead of the real status.
    // no-store: concurrent HTMLAudio / fetch consumers share a token path;
    // caching by URL can poison a load after another consumer aborts.
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    }

    // Ignore ?r= nonce (and any other query) — identity is the path token only.
    // See tokenFromLocalAudioUrl: with standard:true, Chromium may place the
    // token in hostname for legacy /// URLs; canonical form is //media/<token>.
    const token = tokenFromLocalAudioUrl(request.url)
    const filePath = token ? audioPathRegistry.get(token) : undefined
    if (!filePath) {
      return new Response('Not found', { status: 404, headers: cors })
    }

    let fileSize: number
    try {
      fileSize = statSync(filePath).size
    } catch {
      return new Response('Not found', { status: 404, headers: cors })
    }

    const contentType = audioMimeForPath(filePath)
    const toWebStream = (start: number, end: number): ReadableStream =>
      Readable.toWeb(createReadStream(filePath, { start, end })) as unknown as ReadableStream

    // Honor HTTP Range requests. Chromium's <audio> element / FFmpeg demuxer
    // relies on range requests to seek and to progressively read the file;
    // returning the whole file (200) for a range request causes intermittent
    // PIPELINE_ERROR_READ ("data source error") on some files. See the media
    // pipeline docs: a streamed media source MUST support 206 Partial Content.
    const rangeHeader = request.headers.get('range')
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (match && (match[1] !== '' || match[2] !== '')) {
        let start: number
        let end: number
        if (match[1] === '') {
          // Suffix range: last N bytes.
          start = Math.max(0, fileSize - Number(match[2]))
          end = fileSize - 1
        } else {
          start = Number(match[1])
          end = match[2] === '' ? fileSize - 1 : Math.min(Number(match[2]), fileSize - 1)
        }

        if (start > end || start >= fileSize) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { ...cors, 'Content-Range': `bytes */${fileSize}` },
          })
        }

        return new Response(toWebStream(start, end), {
          status: 206,
          headers: {
            ...cors,
            'Content-Type': contentType,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
          },
        })
      }
    }

    // No (or unparseable) range: return the whole file, but advertise range
    // support so the media pipeline knows it may seek on later requests.
    return new Response(toWebStream(0, fileSize - 1), {
      status: 200,
      headers: {
        ...cors,
        'Content-Type': contentType,
        'Content-Length': String(fileSize),
        'Accept-Ranges': 'bytes',
      },
    })
  })

  // System-audio capture backs the YouTube AGC, and Electron supports
  // `audio: 'loopback'` on Windows only. Registering this handler anywhere else
  // would let the renderer trigger an OS screen-recording prompt for a capture
  // that can never return an audio track — a scary permission dialog in exchange
  // for nothing. With no handler registered, Electron denies getDisplayMedia
  // outright, so the prompt cannot appear at all.
  const canCaptureAudio = process.platform === 'win32'
  restrictPermissions(session.defaultSession, canCaptureAudio)
  if (canCaptureAudio) {
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
      if (!isAppFrame(request.frame)) {
        callback({})
        return
      }
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] })
        if (sources.length === 0) {
          callback({})
          return
        }
        callback({ video: sources[0], audio: 'loopback' })
      } catch (error) {
        // Previously swallowed, which made a failure here look like a mystery
        // "no video stream was provided" rejection further down.
        console.error('[display-media] could not enumerate screen sources:', error)
        callback({})
      }
    })
  }

  // The port the phone server settled on has to reach the pairing URL and the QR
  // code from one place, so it starts before anything can ask for it.
  const serverPort = await startServer()

  // electron-vite's dev server provides hot reload; otherwise serve the build.
  const appUrl =
    (is.dev && process.env['ELECTRON_RENDERER_URL']) ||
    (await startDesktopServer(join(__dirname, '../renderer')))

  registerIpcHandlers(serverPort)

  mainWindow = createWindow(appUrl)
  setMainWindow(mainWindow)
  initAutoUpdate(() => mainWindow)

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow(appUrl)
      setMainWindow(mainWindow)
    }
  })
}

// Without this catch the rejection is unhandled, createWindow() never runs, and
// on macOS the process stays alive with no window at all — indistinguishable
// from a crash or a broken install. Whatever goes wrong, say so.
app.whenReady().then(startup).catch(reportFatalStartupError)

// Flush pending data writes and stop server before quitting
app.on('before-quit', () => {
  stopServer()
  flushSave()
  flushLufsCache()
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
