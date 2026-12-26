import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Climate } from '../../src/shared/types'
import type { YTPlayerOptions } from '../../src/renderer/src/audio/youtube-api'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

/** Containers currently attached to the page, one per YouTube iframe. */
const attached = new Set<unknown>()
const players: FakeYTPlayer[] = []
let failNextLoad = false

class FakeYTPlayer {
  playVideo = vi.fn()
  pauseVideo = vi.fn()
  setVolume = vi.fn()
  seekTo = vi.fn()
  destroy = vi.fn()
  getDuration = (): number => 600
  getCurrentTime = (): number => 42
  getPlayerState = (): number => 1

  constructor(_element: unknown, options: YTPlayerOptions) {
    players.push(this)
    const fail = failNextLoad
    failNextLoad = false
    queueMicrotask(() => {
      const event = { target: this, data: fail ? 100 : 0 }
      if (fail) options.events?.onError?.(event)
      else options.events?.onReady?.(event)
    })
  }
}

function fakeElement(): unknown {
  const element = {
    style: {},
    appendChild: vi.fn(),
    remove: () => attached.delete(element),
  }
  return element
}

function fakeGain(): unknown {
  const param = {
    value: 0,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
  }
  return { gain: param, connect: vi.fn(), context: { currentTime: 0 } }
}

function climate(id: string, trackIds: string[]): Climate {
  return {
    id,
    name: id,
    color: '#2D9A5D',
    icon: 'TreePine',
    order: 0,
    crossfadeDuration: 1,
    tracks: trackIds.map((trackId, order) => ({
      id: trackId,
      title: trackId,
      source: 'youtube',
      youtubeVideoId: trackId,
      order,
    })),
  }
}

const forest = climate('forest', ['f1', 'f2'])
const tavern = climate('tavern', ['t1'])

describe('releasing YouTube players', () => {
  let engine: import('../../src/renderer/src/audio/AudioEngine').AudioEngine
  let AudioEngine: typeof import('../../src/renderer/src/audio/AudioEngine').AudioEngine
  let useAudioStore: typeof import('../../src/renderer/src/store/audioStore').useAudioStore

  beforeAll(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', {
      api: { platform: 'linux', debugLog: vi.fn() },
      location: { origin: 'http://localhost' },
      YT: { Player: FakeYTPlayer },
    })
    vi.stubGlobal('document', {
      createElement: fakeElement,
      body: { appendChild: (element: unknown) => attached.add(element) },
    })
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        currentTime = 0
        destination = {}
        createGain = fakeGain
        close = async (): Promise<void> => {}
      },
    )
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    ;({ useAudioStore } = await import('../../src/renderer/src/store/audioStore'))
    ;({ AudioEngine } = await import('../../src/renderer/src/audio/AudioEngine'))
  })

  beforeEach(() => {
    engine?.dispose()
    engine = AudioEngine.getInstance()
    players.length = 0
    useAudioStore.setState({
      activeClimateId: null,
      activeTrackId: null,
      isPlaying: false,
      isFadingToSilence: false,
      isTrackLoading: false,
      // Shuffle is on by default and would start forest on a random track.
      isShuffled: false,
    })
  })

  afterAll(() => {
    engine.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function playForestThenTavern(): Promise<void> {
    await engine.activateClimate(forest)
    await vi.advanceTimersByTimeAsync(1500)
    await engine.activateClimate(tavern)
    await vi.advanceTimersByTimeAsync(1500)
  }

  async function silence(): Promise<void> {
    engine.fadeToSilence()
    await vi.advanceTimersByTimeAsync(3100)
    expect(useAudioStore.getState().isPlaying).toBe(false)
  }

  it('pauses the outgoing player but keeps its iframe while another is live', async () => {
    await playForestThenTavern()

    expect(players[0].pauseVideo).toHaveBeenCalled()
    expect(players[1].pauseVideo).not.toHaveBeenCalled()
    expect(attached.size).toBe(2)
  })

  it('resumes the same player within the grace period', async () => {
    await playForestThenTavern()
    await silence()
    await vi.advanceTimersByTimeAsync(30_000)
    engine.resume()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(players).toHaveLength(2)
    expect(players[1].playVideo).toHaveBeenCalledTimes(2)
    expect(attached.size).toBe(2)
  })

  it('removes every iframe after a minute of silence and reloads where it stood', async () => {
    await playForestThenTavern()
    await silence()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(attached.size).toBe(0)
    expect(useAudioStore.getState().activeClimateId).toBe('tavern')
    expect(engine.getPlaybackProgress()).toEqual({ positionSec: 42, durationSec: 600 })

    engine.resume()
    await vi.advanceTimersByTimeAsync(1500)

    expect(attached.size).toBe(1)
    expect(players).toHaveLength(3)
    expect(players[2].playVideo).toHaveBeenCalledOnce()
    expect(players[2].seekTo).toHaveBeenCalledWith(42, true)
    expect(players[2].setVolume).toHaveBeenLastCalledWith(useAudioStore.getState().volume)
    expect(useAudioStore.getState()).toMatchObject({ isPlaying: true, isTrackLoading: false })

    // The reloaded track is fully live again: it can be silenced once more.
    await silence()
  })

  it('moves on to the next track when the released one no longer loads', async () => {
    await engine.activateClimate(forest)
    await vi.advanceTimersByTimeAsync(1500)
    await silence()
    await vi.advanceTimersByTimeAsync(60_000)

    failNextLoad = true
    engine.resume()
    await vi.advanceTimersByTimeAsync(3000)

    expect(useAudioStore.getState()).toMatchObject({ activeTrackId: 'f2', isPlaying: true })
    expect(attached.size).toBe(1)
  })

  it('lets another climate start from a released silence', async () => {
    await playForestThenTavern()
    await silence()
    await vi.advanceTimersByTimeAsync(60_000)
    await engine.activateClimate(forest)
    await vi.advanceTimersByTimeAsync(1500)

    expect(useAudioStore.getState()).toMatchObject({ activeClimateId: 'forest', isPlaying: true })
    expect(attached.size).toBe(1)
  })
})
