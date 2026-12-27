import { createServer, type IncomingMessage, type Server } from 'http'
import { randomUUID } from 'node:crypto'
import { join } from 'path'
import { networkInterfaces } from 'os'
import express from 'express'
import { WebSocketServer, WebSocket } from 'ws'
import { app, BrowserWindow } from 'electron'
import { is } from '@electron-toolkit/utils'
import type { RemoteClientInfo, RemoteFullState, RemoteStateMessage } from '../shared/types'
import { parseRemoteCommand } from '../shared/remoteCommand'
import { REMOTE_KEY_REJECTED } from '../shared/remoteClose'
import {
  isAllowedHost,
  isAllowedOrigin,
  isRemoteKeyValid,
  loadRemoteKey,
  remoteKeyFromRequest,
  renewRemoteKey,
} from './remoteAccess'

/**
 * Preferred port. Tried first on every launch so a phone that bookmarked the
 * pairing URL keeps working, rather than chasing an ephemeral port each time.
 */
export const DEFAULT_PORT = 3000
/** Consecutive ports tried, starting at DEFAULT_PORT, before giving up. */
export const PORT_ATTEMPTS = 10
/**
 * Ports for the desktop window's own server. A range of its own, away from the
 * ones development servers like, and stable so the window keeps its storage.
 */
const DESKTOP_HOST = '127.0.0.1'
const DESKTOP_PORT = 47823
/** Drop oversized remote messages (commands are tiny JSON). */
const WS_MAX_PAYLOAD = 64 * 1024

let httpServer: ReturnType<typeof createServer> | null = null
let desktopServer: Server | null = null
let wss: WebSocketServer | null = null
let cachedState: RemoteFullState | null = null
let mainWindow: BrowserWindow | null = null
let remoteKey: string | null = null

const clients = new Map<WebSocket, RemoteClientInfo>()

function clientLabel(headers: IncomingMessage['headers']): string {
  const userAgent = headers['user-agent']
  if (userAgent) {
    // Check tablets first: Android tablet agents omit "Mobile", while iPad and
    // some older devices advertise their tablet form factor explicitly.
    if (/(iPad|Tablet|PlayBook|Silk)|(Android(?!.*Mobile))/i.test(userAgent)) {
      return 'Tablet'
    }
    if (
      /(Mobile|iPhone|iPod|BlackBerry|Opera Mini|IEMobile|Kindle|Silk-Accelerated)/i.test(userAgent)
    ) {
      return 'Phone'
    }
    return 'Desktop'
  }

  // Chromium's low-entropy Client Hint fills gaps left by reduced user agents.
  return headers['sec-ch-ua-mobile'] === '?1' ? 'Phone' : 'Desktop'
}

function clientInfo(request: IncomingMessage): RemoteClientInfo {
  const address = request.socket.remoteAddress ?? 'Unknown address'
  return {
    id: randomUUID(),
    label: clientLabel(request.headers),
    address: address.replace(/^::ffff:/, ''),
  }
}

export function getConnectedClients(): RemoteClientInfo[] {
  return Array.from(clients.values())
}

function remoteKeyFile(): string {
  return join(app.getPath('userData'), 'ambora-data', 'remote-key')
}

/** The key a phone must present; carried by the pairing URL and its QR code. */
export function getRemoteKey(): string {
  remoteKey ??= loadRemoteKey(remoteKeyFile())
  return remoteKey
}

/** Issue a new key and disconnect every phone that paired with the old one. */
export function renewKey(): string {
  remoteKey = renewRemoteKey(remoteKeyFile())
  for (const client of clients.keys()) {
    client.close(REMOTE_KEY_REJECTED)
  }
  return remoteKey
}

export function setMainWindow(win: BrowserWindow): void {
  mainWindow = win
}

export function getLocalIP(): string {
  const interfaces = networkInterfaces()
  for (const name of Object.keys(interfaces)) {
    const addrs = interfaces[name]
    if (!addrs) continue
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address
      }
    }
  }
  return '127.0.0.1'
}

export function broadcastToClients(message: RemoteStateMessage): void {
  const data = JSON.stringify(message)
  for (const client of clients.keys()) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data)
    }
  }
}

export function updateCachedState(state: RemoteFullState): void {
  cachedState = state
}

/**
 * Bind `server` to the first port in `ports` that is free.
 *
 * A port already taken raises EADDRINUSE and we move on; anything else (a bad
 * host, a privileged port) is a real failure and propagates, because walking
 * the range would only produce the same error ten more times. A Node server
 * can be re-listened after a failed bind, so one server object is reused
 * across attempts.
 */
export function listenOnFirstFreePort(
  server: Server,
  host: string,
  ports: number[],
): Promise<number> {
  return ports.reduce<Promise<number>>(
    (previous, port) =>
      previous.catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EADDRINUSE') throw error
        return bind(server, host, port)
      }),
    Promise.reject<number>(
      Object.assign(new Error('No ports were offered'), { code: 'EADDRINUSE' }),
    ),
  )
}

function bind(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onListening = (): void => {
      server.off('error', onError)
      // Port 0 asks the OS for any free port, so report the one it chose.
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : port)
    }
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      reject(error)
    }

    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(port, host)
  })
}

/**
 * Serve the desktop window its own page and resolve with the URL to load.
 *
 * The window needs an HTTP origin that YouTube accepts for embedding, and its
 * preload trusts whatever that origin serves. So the address must be one only
 * Ambora can answer: an exact loopback address rather than `localhost`, which
 * also means ::1, and not the phone server's wildcard bind, which macOS lets
 * another program shadow. Binding the exact address fails if it is taken.
 */
export async function startDesktopServer(rendererPath: string): Promise<string> {
  const desktopApp = express()
  desktopApp.disable('x-powered-by')

  const server = createServer(desktopApp)
  desktopApp.use((request, response, next) => {
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    if (request.headers.host !== `${DESKTOP_HOST}:${port}`) {
      response.sendStatus(403)
      return
    }
    response.setHeader('X-Content-Type-Options', 'nosniff')
    next()
  })
  desktopApp.use('/desktop', express.static(rendererPath))

  // 0 last: any free port beats not opening at all.
  const ports = [...Array.from({ length: PORT_ATTEMPTS }, (_, i) => DESKTOP_PORT + i), 0]
  const port = await listenOnFirstFreePort(server, DESKTOP_HOST, ports)
  desktopServer = server
  server.on('error', (err) => {
    console.error('[server] Desktop server error:', err)
  })
  return `http://${DESKTOP_HOST}:${port}/desktop/`
}

/** Resolves with the port the phone remote's server actually bound to. */
export async function startServer(): Promise<number> {
  const expressApp = express()
  expressApp.disable('x-powered-by')

  expressApp.use((request, response, next) => {
    if (!isAllowedHost(request.headers.host)) {
      response.sendStatus(403)
      return
    }
    response.setHeader('X-Content-Type-Options', 'nosniff')
    next()
  })

  // Serve phone remote static files
  const remotePath = is.dev ? join(__dirname, '../../remote') : join(app.getAppPath(), '../remote')

  // The remote is updated together with the desktop app. Avoid leaving a
  // phone on an older HTML/JS shell that cannot render newly-added state.
  expressApp.use(
    express.static(remotePath, {
      setHeaders(response) {
        response.setHeader('Cache-Control', 'no-store')
        // The WebSocket is named explicitly: older Safari versions do not count
        // ws: as 'self'. The host was validated above.
        response.setHeader(
          'Content-Security-Policy',
          `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; ` +
            `connect-src 'self' ws://${response.req.headers.host ?? ''}; ` +
            `object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        )
      },
    }),
  )

  const server = createServer(expressApp)
  httpServer = server

  const ports = Array.from({ length: PORT_ATTEMPTS }, (_, i) => DEFAULT_PORT + i)
  const port = await listenOnFirstFreePort(server, '0.0.0.0', ports)

  // Attached only once the port is ours. `ws` forwards the HTTP server's
  // 'error' to the WebSocketServer, which has no error listener of its own, so
  // attaching it before the bind turns a survivable EADDRINUSE into an uncaught
  // exception: the main process event loop dies, no window is ever created, and
  // nothing is logged. That is the silent no-window launch in #47.
  const socketServer = new WebSocketServer({
    server,
    maxPayload: WS_MAX_PAYLOAD,
    verifyClient: ({ origin, req }: { origin?: string; req: IncomingMessage }) =>
      isAllowedHost(req.headers.host) && isAllowedOrigin(origin, req.headers.host),
  })
  wss = socketServer

  // Past the initial bind there is nowhere to return an error to. Log both,
  // rather than letting an unhandled 'error' event take the process down.
  server.on('error', (err) => {
    console.error('[server] Server error:', err)
  })
  socketServer.on('error', (err) => {
    console.error('[server] WebSocket server error:', err)
  })

  function notifyConnectionCount(): void {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('server:connection-status', {
        connectedClients: clients.size,
        clients: getConnectedClients(),
      })
    }
  }

  socketServer.on('connection', (ws, request) => {
    // An oversized or malformed frame raises 'error' on this socket. Unhandled,
    // it becomes an uncaught exception and a modal that freezes the main
    // process. ws closes the connection by itself, so logging is enough.
    ws.on('error', (err) => {
      console.warn('[server] Dropped a remote connection:', err.message)
    })

    // Closed after the handshake, not refused during it: a browser hides the
    // reason for a refusal, and the phone has to be able to ask for a new scan.
    if (!isRemoteKeyValid(remoteKeyFromRequest(request), getRemoteKey())) {
      ws.close(REMOTE_KEY_REJECTED)
      return
    }

    clients.set(ws, clientInfo(request))
    notifyConnectionCount()

    // Send cached state to new connection
    if (cachedState) {
      const msg: RemoteStateMessage = { type: 'full-state', payload: cachedState }
      ws.send(JSON.stringify(msg))
    }

    ws.on('message', (raw) => {
      // A renewed key closes this socket; ignore whatever is still in flight.
      if (ws.readyState !== WebSocket.OPEN) return
      try {
        const parsed: unknown = JSON.parse(raw.toString())
        const command = parseRemoteCommand(parsed)
        if (!command) return
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('remote:command', command)
        }
      } catch {
        // Ignore malformed messages
      }
    })

    ws.on('close', () => {
      clients.delete(ws)
      notifyConnectionCount()
    })
  })

  if (port !== DEFAULT_PORT) {
    console.log(`[server] Port ${DEFAULT_PORT} was in use, fell back to ${port}`)
  }
  console.log(`[server] Listening on http://0.0.0.0:${port}`)
  return port
}

export function stopServer(): void {
  for (const client of clients.keys()) {
    client.close()
  }
  clients.clear()

  wss?.close()
  wss = null

  httpServer?.close()
  httpServer = null

  desktopServer?.close()
  desktopServer = null
}
