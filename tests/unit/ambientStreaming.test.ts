/**
 * Long ambient clips are streamed from disk instead of decoded into memory, and
 * must otherwise behave like any other clip. Drives the real AmbientEngine
 * against fake media elements.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AmbientLayer, Climate } from '../../src/shared/types'

class FakeParam {
  value = 1
  curves: Float32Array[] = []
  cancelScheduledValues(): void {
    /* no scheduling in the fake */
  }
  setValueAtTime(v: number): void {
    this.value = v
  }
  linearRampToValueAtTime(v: number): void {
    this.value = v
  }
  setValueCurveAtTime(curve: Float32Array): void {
    this.curves.push(curve)
    this.value = curve[curve.length - 1]
  }
}

class FakeNode {
  gain = new FakeParam()
  target: FakeNode | null = null
  connect(target: FakeNode): void {
    this.target = target
  }
  disconnect(): void {
    this.target = null
  }
}

/** What the next probe or playback of any file will find. */
let fileDuration = 3600
let fileError: { code: number; message: string } | null = null
const elements: FakeAudio[] = []
let decodes = 0

class FakeAudio extends EventTarget {
  crossOrigin = ''
  preload = ''
  preservesPitch = true
  defaultPlaybackRate = 1
  playbackRate = 1
  currentTime = 0
  duration = NaN
  ended = false
  playing = false
  error: { code: number; message: string } | null = null
  output: FakeNode | null = null
  private url = ''

  constructor() {
    super()
    elements.push(this)
  }
  get src(): string {
    return this.url
  }
  set src(url: string) {
    this.url = url
    this.load()
  }
  load(): void {
    this.error = null
    if (!this.url) return
    queueMicrotask(() => {
      if (!this.url) return
      if (fileError) this.break(fileError)
      else {
        this.duration = fileDuration
        this.dispatchEvent(new Event('loadedmetadata'))
      }
    })
  }
  removeAttribute(): void {
    this.url = ''
  }
  play(): Promise<void> {
    if (this.error) return Promise.reject(new Error('no source'))
    this.ended = false
    this.playing = true
    queueMicrotask(() => {
      if (this.playing) this.dispatchEvent(new Event('playing'))
    })
    return Promise.resolve()
  }
  pause(): void {
    this.playing = false
  }
  finish(): void {
    this.currentTime = this.duration
    this.playing = false
    this.ended = true
    this.dispatchEvent(new Event('ended'))
  }
  break(error: { code: number; message: string }): void {
    this.error = error
    this.playing = false
    this.dispatchEvent(new Event('error'))
  }
}

class FakeAudioContext {
  currentTime = 0
  state = 'running'
  destination = new FakeNode()
  createGain(): FakeNode {
    return new FakeNode()
  }
  createMediaElementSource(audio: FakeAudio): FakeNode {
    audio.output = new FakeNode()
    return audio.output
  }
  createBufferSource(): unknown {
    return {
      playbackRate: { value: 1 },
      connect: () => undefined,
      disconnect: () => undefined,
      addEventListener: () => undefined,
      start: () => undefined,
      stop: () => undefined,
    }
  }
  decodeAudioData(): Promise<unknown> {
    decodes++
    return Promise.resolve({ duration: 3 })
  }
}

type Engine = import('../../src/renderer/src/audio/AmbientEngine').AmbientEngine
let engine: Engine

function layer(overrides: Partial<AmbientLayer> = {}, duration?: number): AmbientLayer {
  return {
    id: 'layer-1',
    name: 'Rain',
    mode: 'loop',
    enabled: true,
    volume: 60,
    clips: [{ id: 'clip-1', title: 'a.mp3', localFilePath: '/sfx/a.mp3', order: 0, duration }],
    clipOrder: 'shuffle',
    minDelaySec: 1,
    maxDelaySec: 2,
    order: 0,
    ...overrides,
  }
}

const climate = (l: AmbientLayer): Climate => ({
  id: 'climate-1',
  name: 'Forest',
  color: '#2D9A5D',
  icon: 'TreePine',
  order: 0,
  crossfadeDuration: 4,
  tracks: [],
  ambientLayers: [l],
})

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const playing = (): FakeAudio[] => elements.filter((e) => e.playing)
const gainOf = (audio: FakeAudio): FakeParam => audio.output!.target!.gain

async function unplayableReason(): Promise<string | undefined> {
  const { useDiagnosticsStore } = await import('../../src/renderer/src/store/diagnosticsStore')
  return useDiagnosticsStore.getState().unplayable['clip-1']?.reason
}

async function isSounding(): Promise<boolean> {
  const { useAudioStore } = await import('../../src/renderer/src/store/audioStore')
  return useAudioStore.getState().ambientRuntime['layer-1']?.sounding ?? false
}

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  elements.length = 0
  decodes = 0
  fileDuration = 3600
  fileError = null
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('window', { api: { registerAudioPath: () => Promise.resolve('token') } })
  vi.stubGlobal('fetch', () =>
    Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }),
  )
  const mod = await import('../../src/renderer/src/audio/AmbientEngine')
  engine = mod.AmbientEngine.getInstance()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('choosing how to play a clip', () => {
  it('streams a long clip without decoding it', async () => {
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()

    expect(playing()).toHaveLength(1)
    expect(decodes).toBe(0)
    expect(await isSounding()).toBe(true)
  })

  it('decodes a clip known to be short without opening a media element', async () => {
    engine.startClimate(climate(layer({}, 120)), 0)
    await flush()

    expect(decodes).toBe(1)
    expect(elements).toHaveLength(0)
  })

  it('reads the length of a clip stored without one, and reports it', async () => {
    const durations: number[] = []
    engine.setOnClipDurationAvailable((_, duration) => durations.push(duration))
    engine.startClimate(climate(layer()), 0)
    await flush()

    expect(playing()).toHaveLength(1)
    expect(decodes).toBe(0)
    expect(durations).toEqual([3600])
  })

  it('streams a file that hides its length when the clip already knows it', async () => {
    fileDuration = Infinity
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()

    expect(playing()).toHaveLength(1)
    expect(decodes).toBe(0)
  })

  it('reports a long clip that cannot be read', async () => {
    fileError = { code: 4, message: 'HTTP 404' }
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()

    expect(await unplayableReason()).toBe('Audio file is missing')
    expect(decodes).toBe(0)
    expect(await isSounding()).toBe(false)
  })
})

describe('looping a streamed clip', () => {
  /** Starts the loop and puts it three seconds from the end. */
  async function nearTheEnd(): Promise<FakeAudio> {
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()
    const [first] = playing()
    vi.advanceTimersByTime(3596_000)
    expect(playing()).toEqual([first])
    first.currentTime = 3597
    vi.advanceTimersByTime(1000)
    return first
  }

  it('crossfades into a second pass, and back again on the third', async () => {
    const first = await nearTheEnd()
    await flush()

    const second = playing().find((e) => e !== first)!
    expect(playing()).toHaveLength(2)
    expect(gainOf(second).curves[0][0]).toBeCloseTo(0)
    expect(gainOf(second).value).toBeCloseTo(1)
    expect(gainOf(first).value).toBeCloseTo(0)

    vi.advanceTimersByTime(2100)
    expect(playing()).toEqual([second])
    expect(first.currentTime).toBe(0)

    second.currentTime = 3597
    vi.advanceTimersByTime(3600_000)
    await flush()
    expect(first.playing).toBe(true)
    expect(gainOf(first).value).toBeCloseTo(1)
    expect(await isSounding()).toBe(true)
  })

  it('waits when playback has fallen behind the clock', async () => {
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()
    playing()[0].currentTime = 1000
    vi.advanceTimersByTime(3598_000)
    expect(playing()).toHaveLength(1)
  })

  it('starts over at once when the file ends sooner than it declared', async () => {
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()
    const [first] = playing()
    first.finish()
    await flush()

    expect(playing()).toHaveLength(1)
    expect(playing()[0]).not.toBe(first)
  })

  it('finishes the current pass when the next one cannot be read', async () => {
    engine.startClimate(climate(layer({}, 3600)), 0)
    await flush()
    const [first] = playing()
    const next = elements.find((e) => e !== first && e.src)!
    fileError = { code: 2, message: 'read failed' }
    next.break(fileError)
    expect(first.playing).toBe(true)

    first.finish()
    await flush()
    expect(playing()).toHaveLength(0)
    expect(await isSounding()).toBe(false)
    expect(await unplayableReason()).toBe('read failed')
  })

  it('releases both elements when the scene stops mid-crossfade', async () => {
    await nearTheEnd()
    await flush()
    engine.stop(0)
    vi.advanceTimersByTime(5000)

    expect(playing()).toHaveLength(0)
    expect(elements.every((e) => e.src === '')).toBe(true)
  })
})

describe('streamed clips on the other layer modes', () => {
  it('schedules the next random clip once a streamed one ends', async () => {
    engine.startClimate(climate(layer({ mode: 'random' }, 3600)), 0)
    await vi.advanceTimersByTimeAsync(1000)
    const [first] = playing()
    first.finish()
    await flush()
    expect(playing()).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(2000)
    expect(playing()).toHaveLength(1)
  })

  it('shifts pitch together with speed', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    engine.startClimate(climate(layer({ pitchVariation: 10 }, 3600)), 0)
    await flush()

    expect(playing()[0].defaultPlaybackRate).toBeCloseTo(0.9)
    expect(playing()[0].preservesPitch).toBe(false)
  })

  it('auditions a long clip and releases it on stop', async () => {
    await engine.auditionLayer(layer({}, 3600))
    expect(playing()).toHaveLength(1)

    engine.stopAudition()
    expect(playing()).toHaveLength(0)
    expect(elements.every((e) => e.src === '')).toBe(true)
  })
})
