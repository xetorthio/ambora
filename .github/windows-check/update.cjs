// Updates an installed Ambora through its own auto-updater, from a local feed.
// Usage: node update.cjs <dir with latest.yml and the new installer> <new version> <scratch dir>
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const lib = require('./lib.cjs')
const { check, until, wait } = lib

const [feed, version, scratch] = process.argv.slice(2)
const dataDir = path.join(process.env.APPDATA, 'ambora', 'ambora-data')
const DEBUG_PORT = 9334

const powershell = (command) =>
  execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim()
const installedVersion = () => {
  try {
    return powershell(`(Get-Item '${lib.installedExe}').VersionInfo.ProductVersion`)
  } catch {
    return '' // The installer is replacing the file.
  }
}
const running = () =>
  powershell('@(Get-Process ambora -ErrorAction SilentlyContinue).Count') !== '0'

async function run() {
  const requests = []
  const server = http.createServer((request, response) => {
    const name = path.basename(new URL(request.url, 'http://localhost').pathname)
    requests.push(name)
    const file = path.join(feed, name)
    if (!fs.existsSync(file)) return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Length': fs.statSync(file).size })
    fs.createReadStream(file).pipe(response)
  })
  await new Promise((resolve) => server.listen(8099, '127.0.0.1', resolve))
  fs.writeFileSync(
    path.join(lib.installDir, 'resources', 'app-update.yml'),
    'provider: generic\nurl: http://127.0.0.1:8099\nupdaterCacheDirName: ambora-updater\n',
  )
  lib.seedCampaign(dataDir, 'KEEP ME', [{ id: 'tavern' }])

  const before = installedVersion()
  console.log('info installed', before)
  const old = lib.launch(lib.installedExe, [`--remote-debugging-port=${DEBUG_PORT}`])
  const page = await lib.desktopPage(DEBUG_PORT)
  const status = await until(async () => {
    const value = await page.evaluate(() => window.api.getUpdateStatus())
    return value?.state === 'ready' && value
  }, 120_000)
  await page.screenshot({ path: path.join(scratch, 'update-ready.png') })
  check('old version downloads the update', status?.version === version, { status, requests })
  fs.writeFileSync(path.join(scratch, 'old.log'), old.log)

  // Without /F this asks the window to close, like the user does.
  try {
    execFileSync('taskkill', ['/PID', String(old.child.pid)])
  } catch (error) {
    console.log('info taskkill', error.message)
  }
  check('app quits when its window closes', await until(() => old.exited, 20_000))
  const updated = await until(() => installedVersion().startsWith(version), 120_000, 2000)
  check('update installs on quit', updated, { before, after: installedVersion() })
  await wait(5000)
  check('update does not reopen the app', !running())

  const fresh = lib.launch(lib.installedExe, [`--remote-debugging-port=${DEBUG_PORT}`])
  await lib.serverPort(fresh)
  const next = await lib.desktopPage(DEBUG_PORT)
  const kept = await next
    .getByText('KEEP ME', { exact: true })
    .first()
    .waitFor({ timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
  check('campaigns survive the update', kept, next.url())
  await next.screenshot({ path: path.join(scratch, 'after-update.png') })
  fs.writeFileSync(path.join(scratch, 'new.log'), fresh.log)
  fresh.child.kill()
}

run()
  .catch((error) => check('ran to the end', false, error.stack))
  .finally(() => {
    lib.finish()
    process.exit()
  })
