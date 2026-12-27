const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { chromium } = require('@playwright/test')
const WebSocket = require('ws')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const installDir = path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'Programs', 'ambora')
const installedExe = path.join(installDir, 'ambora.exe')

const results = []
function check(name, passed, detail) {
  results.push(Boolean(passed))
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : JSON.stringify(detail))
}

function finish() {
  const passed = results.filter(Boolean).length
  console.log(`${passed}/${results.length} passed`)
  process.exitCode = passed === results.length ? 0 : 1
}

/** Poll until `probe` returns something truthy; undefined when time runs out. */
async function until(probe, timeoutMs, everyMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    await wait(everyMs)
  }
  return undefined
}

function launch(exe, args) {
  const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const app = { child, log: '', exited: false }
  child.stdout.on('data', (chunk) => (app.log += chunk))
  child.stderr.on('data', (chunk) => (app.log += chunk))
  child.on('exit', () => (app.exited = true))
  return app
}

async function serverPort(app) {
  const match = await until(() => /Listening on http:\/\/0\.0\.0\.0:(\d+)/.exec(app.log), 60_000)
  if (!match) throw new Error(`server did not start:\n${app.log.slice(-2000)}`)
  return Number(match[1])
}

async function desktopPage(debugPort) {
  const browser = await until(
    () => chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`).catch(() => null),
    30_000,
  )
  if (!browser) throw new Error('could not attach to the app')
  const page = await until(
    () =>
      browser
        .contexts()[0]
        .pages()
        .find((candidate) => /^(http|file):/.test(candidate.url())),
    30_000,
  )
  if (!page) throw new Error('the app opened no window')
  return page
}

function seedCampaign(dataDir, name, climates) {
  fs.mkdirSync(dataDir, { recursive: true })
  const now = new Date().toISOString()
  const campaign = {
    id: 'check',
    name,
    createdAt: now,
    updatedAt: now,
    climates: climates.map(({ id, track }, order) => ({
      id,
      name: id,
      color: '#3B8DD4',
      icon: 'Swords',
      order,
      crossfadeDuration: 2,
      tracks: track ? [{ id: `track-${id}`, title: id, order: 0, ...track }] : [],
    })),
  }
  fs.writeFileSync(path.join(dataDir, 'campaigns.json'), JSON.stringify([campaign]))
}

module.exports = {
  WebSocket,
  check,
  desktopPage,
  finish,
  installDir,
  installedExe,
  launch,
  seedCampaign,
  serverPort,
  until,
  wait,
}
