// Drives an Ambora build the way a phone does and measures what it plays.
// It leaves YouTube out: GitHub's machines get "Sign in to confirm you're not a
// bot" from YouTube in any browser, so nothing can play there.
// Usage: node app.cjs <scratch dir> [executable]
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const ffmpeg = require('ffmpeg-static')
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses')
const lib = require('./lib.cjs')
const { check, until, wait } = lib

const scratch = path.resolve(process.argv[2])
const exe = process.argv[3] ?? lib.installedExe
// A space and an accent, because real Windows profiles and music folders have them.
const media = path.join(scratch, 'Música de prueba')
const userData = path.join(scratch, 'userdata')
const dataDir = path.join(userData, 'ambora-data')
const DEBUG_PORT = 9333

fs.mkdirSync(media, { recursive: true })
const local = (file, frequency) => {
  const localFilePath = path.join(media, file)
  const source = `sine=frequency=${frequency}:duration=30`
  execFileSync(ffmpeg, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', source, localFilePath])
  return { source: 'local', localFilePath }
}
const locals = ['mp3', 'm4a', 'flac', 'ogg', 'wav']
lib.seedCampaign(dataDir, 'WINDOWS CHECK', [
  ...locals.map((ext, i) => ({ id: ext, track: local(`pista ${i + 1}.${ext}`, 330 + i * 110) })),
])

async function checkFuses() {
  const wire = await getCurrentFuseWire(exe)
  const expected = {
    RunAsNode: false,
    EnableNodeOptionsEnvironmentVariable: false,
    EnableNodeCliInspectArguments: false,
    EnableEmbeddedAsarIntegrityValidation: true,
    OnlyLoadAppFromAsar: true,
    GrantFileProtocolExtraPrivileges: false,
  }
  // A fuse reads as the character code of '0' or '1'.
  const wrong = Object.keys(expected).filter(
    (name) => String.fromCharCode(wire[FuseV1Options[name]]) !== (expected[name] ? '1' : '0'),
  )
  check('debugging switches are off in the executable', wrong.length === 0, wrong)
}

async function run(app) {
  const port = await lib.serverPort(app)
  const page = await lib.desktopPage(DEBUG_PORT)
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type())) app.log += `[window] ${message.text()}\n`
  })
  await page.getByText('WINDOWS CHECK', { exact: true }).first().click()

  // Tap every signal the app creates: local tracks and the Windows-only
  // loopback capture that levels YouTube.
  await page.evaluate(() => {
    window.__taps = { element: [], loopback: [] }
    const proto = AudioContext.prototype
    const tap = (method, list) => {
      const original = proto[method]
      proto[method] = function (input) {
        const node = original.call(this, input)
        const analyser = this.createAnalyser()
        analyser.fftSize = 4096
        node.connect(analyser)
        list.push(analyser)
        return node
      }
    }
    tap('createMediaElementSource', window.__taps.element)
    tap('createMediaStreamSource', window.__taps.loopback)
  })
  const peak = () =>
    page.evaluate(() => {
      const analyser = window.__taps.element.at(-1)
      if (!analyser) return null
      const samples = new Float32Array(4096)
      analyser.getFloatTimeDomainData(samples)
      return Number(Math.max(...samples).toFixed(4))
    })

  console.log(
    'info',
    JSON.stringify({
      port,
      window: page.url(),
      agent: await page.evaluate(() => navigator.userAgent.match(/(Electron|Chrome)\/\S+/g)),
      outputs: await page.evaluate(async () =>
        (await navigator.mediaDevices.enumerateDevices())
          .filter((device) => device.kind === 'audiooutput')
          .map((device) => device.label || device.deviceId),
      ),
    }),
  )

  const html = await fetch(`http://127.0.0.1:${port}/`)
  check('phone page is served', html.ok && (await html.text()).includes('remote.js'), html.status)

  const key = fs.readFileSync(path.join(dataDir, 'remote-key'), 'utf8').trim()
  const rejected = await new Promise((resolve) => {
    const socket = new lib.WebSocket(`ws://127.0.0.1:${port}/?key=wrong`)
    socket.on('close', resolve)
    socket.on('error', () => {})
  })
  check('phone with a wrong key is rejected', rejected === 4401, rejected)

  let playback
  const phone = new lib.WebSocket(`ws://127.0.0.1:${port}/?key=${key}`)
  phone.on('message', (data) => {
    const message = JSON.parse(data)
    if (message.type === 'playback-update') playback = message.payload
  })
  await new Promise((resolve, reject) => phone.on('open', resolve).on('error', reject))
  const send = (type, payload) => phone.send(JSON.stringify({ type, payload }))
  const activate = (climateId) => send('activate-climate', { climateId })
  send('set-volume', { volume: 50 })

  for (const ext of locals) {
    activate(ext)
    await wait(4000)
    const level = await peak()
    check(`${ext} plays from the phone`, level > 0.02 && playback?.activeClimateId === ext, level)
  }
  // The Windows-only capture that levels YouTube, here against a tone of known sound.
  const captured = await page.evaluate(async () => {
    const context = new AudioContext()
    try {
      const options = { audio: true, video: true }
      const stream = await navigator.mediaDevices.getDisplayMedia(options)
      context.createMediaStreamSource(stream)
      await new Promise((resolve) => setTimeout(resolve, 2000))
      const samples = new Float32Array(4096)
      window.__taps.loopback.at(-1).getFloatTimeDomainData(samples)
      stream.getTracks().forEach((track) => track.stop())
      return { peak: Number(Math.max(...samples).toFixed(4)) }
    } catch (error) {
      return { error: String(error) }
    } finally {
      await context.close()
    }
  })
  check('system audio capture hears the app', captured.peak > 0.01, captured)

  const microphone = await page.evaluate(() =>
    navigator.mediaDevices.getUserMedia({ audio: true }).then(
      () => 'granted',
      (error) => error.name,
    ),
  )
  check('microphone is refused', microphone === 'NotAllowedError', microphone)

  send('play-pause')
  check('phone stops the music', await until(() => playback?.isPlaying === false, 5000))

  const cache = path.join(dataDir, 'lufs-cache.json')
  const analysed = await until(() => fs.existsSync(cache) && fs.statSync(cache).size > 10, 20_000)
  check('bundled ffmpeg measures loudness', analysed)

  await page.locator('[aria-haspopup=menu]').first().click()
  const items = await page.getByRole('menuitem').allInnerTexts()
  check('campaign menu opens', items.length === 4, items)
  await page.keyboard.press('Escape')
  await page.screenshot({ path: path.join(scratch, 'window.png') })
  phone.close()
}

async function main() {
  const flags = [`--user-data-dir=${userData}`, `--remote-debugging-port=${DEBUG_PORT}`]
  if (process.platform === 'linux') flags.push('--no-sandbox')
  const app = lib.launch(exe, flags)
  try {
    await checkFuses()
    await run(app)
  } catch (error) {
    check('ran to the end', false, error.stack)
  } finally {
    app.child.kill()
    fs.writeFileSync(path.join(scratch, 'app.log'), app.log)
    console.log(`--- app log\n${app.log.slice(-6000)}\n---`)
  }
  lib.finish()
  process.exit()
}
main()
