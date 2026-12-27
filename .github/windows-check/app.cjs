// Drives an Ambora build the way a phone does and measures what it plays.
// Usage: node app.cjs <scratch dir> [executable]
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const ffmpeg = require('ffmpeg-static')
const lib = require('./lib.cjs')
const { check, until, wait } = lib

const scratch = path.resolve(process.argv[2])
const exe = process.argv[3] ?? lib.installedExe
// A space and an accent, because real Windows profiles and music folders have them.
const media = path.join(scratch, 'Música de prueba')
const userData = path.join(scratch, 'userdata')
const dataDir = path.join(userData, 'ambora-data')
const DEBUG_PORT = 9333
const VIDEO_A = 'aqz-KE-bpKQ'
const VIDEO_B = 'eRsGyueVLvQ'

fs.mkdirSync(media, { recursive: true })
const local = (file, frequency) => {
  const localFilePath = path.join(media, file)
  const source = `sine=frequency=${frequency}:duration=30`
  execFileSync(ffmpeg, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', source, localFilePath])
  return { source: 'local', localFilePath }
}
const youtube = (youtubeVideoId) => ({
  source: 'youtube',
  youtubeVideoId,
  youtubeUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
})
const locals = ['mp3', 'm4a', 'flac', 'ogg', 'wav']
lib.seedCampaign(dataDir, 'WINDOWS CHECK', [
  ...locals.map((ext, i) => ({ id: ext, track: local(`pista ${i + 1}.${ext}`, 330 + i * 110) })),
  { id: 'yt-a', track: youtube(VIDEO_A) },
  { id: 'yt-b', track: youtube(VIDEO_B) },
])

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
    window.__taps = { element: [], loopback: [], captures: [], playerErrors: [] }
    window.addEventListener('message', ({ data }) => {
      if (typeof data === 'string' && data.includes('"onError"')) {
        window.__taps.playerErrors.push(JSON.parse(data).info)
      }
    })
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
    const devices = navigator.mediaDevices
    const capture = devices.getDisplayMedia.bind(devices)
    devices.getDisplayMedia = async (options) => {
      try {
        const stream = await capture(options)
        window.__taps.captures.push({ audioTracks: stream.getAudioTracks().length })
        return stream
      } catch (error) {
        window.__taps.captures.push({ error: String(error) })
        throw error
      }
    }
  })
  const peak = (kind) =>
    page.evaluate((name) => {
      const analyser = window.__taps[name].at(-1)
      if (!analyser) return null
      const samples = new Float32Array(4096)
      analyser.getFloatTimeDomainData(samples)
      return Number(Math.max(...samples).toFixed(4))
    }, kind)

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
    const level = await peak('element')
    check(`${ext} plays from the phone`, level > 0.02 && playback?.activeClimateId === ext, level)
  }
  // The call the app makes to level YouTube, here against a tone of known sound.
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

  send('play-pause')
  check('phone stops the music', await until(() => playback?.isPlaying === false, 5000))

  const cache = path.join(dataDir, 'lufs-cache.json')
  const analysed = await until(() => fs.existsSync(cache) && fs.statSync(cache).size > 10, 20_000)
  check('bundled ffmpeg measures loudness', analysed)

  const videos = async () => {
    const found = []
    for (const frame of page.frames().filter((f) => /youtube\.com\/embed/.test(f.url()))) {
      const state = await frame
        .evaluate(() => {
          const video = document.querySelector('video')
          return {
            id: location.pathname.split('/').pop(),
            time: video && Number(video.currentTime.toFixed(1)),
            paused: video?.paused,
            bytes: video?.webkitAudioDecodedByteCount,
            error: document.querySelector('.ytp-error')?.innerText?.slice(0, 160),
          }
        })
        .catch(() => null)
      if (state) found.push(state)
    }
    return found
  }
  const video = async (id) => (await videos()).filter((v) => v.id === id).at(-1)
  const plays = async (name, id) => {
    await until(async () => (await video(id))?.time > 0, 20_000)
    const before = await video(id)
    await wait(4000)
    const after = await video(id)
    check(name, after && after.time - before.time > 2.5 && after.bytes > before.bytes, {
      before,
      after,
    })
  }

  activate('yt-a')
  for (let i = 0; i < 12; i++) {
    await wait(500)
    const texts = []
    for (const f of page.frames().slice(1))
      texts.push(await f.evaluate(() => document.body?.innerText.slice(0, 300)).catch(String))
    console.log(
      'info sample',
      i,
      JSON.stringify([
        await videos(),
        texts,
        await page.evaluate(() => window.__taps.playerErrors),
      ]),
    )
  }
  await plays('YouTube plays', VIDEO_A)
  await page.screenshot({ path: path.join(scratch, 'youtube.png') })
  console.log(
    'info youtube',
    JSON.stringify({
      frames: page.frames().map((frame) => frame.url().slice(0, 80)),
      notices: await page.locator('[data-sonner-toast]').allInnerTexts(),
      playback,
    }),
  )
  const captures = await page.evaluate(() => window.__taps.captures)
  check('system audio capture opens', captures.at(-1)?.audioTracks > 0, captures)
  const loopback = await until(async () => (await peak('loopback')) > 0.001, 10_000)
  check('captured audio has signal', loopback, await peak('loopback'))
  activate('yt-b')
  await plays('switching YouTube climates', VIDEO_B)
  send('play-pause')
  await wait(5000)
  const stopped = await video(VIDEO_B)
  check('stop pauses YouTube', stopped?.paused, stopped)
  send('play-pause')
  await plays('YouTube resumes', VIDEO_B)
  activate('mp3')
  await wait(4000)
  check('local track after YouTube', (await peak('element')) > 0.02, await peak('element'))

  await page.locator('[aria-haspopup=menu]').first().click()
  const items = await page.getByRole('menuitem').allInnerTexts()
  check('campaign menu opens', items.length === 4, items)
  await page.keyboard.press('Escape')
  await page.screenshot({ path: path.join(scratch, 'window.png') })
  phone.close()

  const http = require('node:http')
  const embed = http.createServer((q, r) =>
    r
      .setHeader('content-type', 'text/html')
      .end(
        `<iframe width=640 height=360 allow="autoplay" src="https://www.youtube.com/embed/${VIDEO_A}?autoplay=1&mute=1"></iframe>`,
      ),
  )
  await new Promise((r) => embed.listen(8123, '127.0.0.1', r))
  const { chromium } = require('@playwright/test')
  const edge = await chromium.launch({ channel: 'msedge', headless: false })
  const tab = await edge.newPage()
  await tab.goto('http://127.0.0.1:8123/')
  await wait(12000)
  const frame = tab.frames().find((f) => /youtube/.test(f.url()))
  console.log(
    'info edge',
    JSON.stringify(
      await frame
        .evaluate(() => ({
          t: document.querySelector('video')?.currentTime,
          text: document.body.innerText.slice(0, 400),
        }))
        .catch(String),
    ),
  )
  await edge.close()
}

async function main() {
  const flags = [`--user-data-dir=${userData}`, `--remote-debugging-port=${DEBUG_PORT}`]
  if (process.platform === 'linux') flags.push('--no-sandbox')
  const app = lib.launch(exe, flags)
  try {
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
