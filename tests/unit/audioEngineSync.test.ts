import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Climate } from '../../src/shared/types'

interface AudioEngineState {
  currentClimate: Climate | null
  currentTrackIndex: number
  climateSnapshots: Map<string, { trackId: string; positionSec: number; trackFingerprint: string }>
  getTrackSetFingerprint: (climate: Climate) => string
  getClimateSnapshot: (
    climate: Climate,
  ) => { trackIndex: number; positionSec: number; orderedPassDone?: boolean } | null
  trackSelector: { reset: (orderedPassDone?: boolean) => void; orderedPassDone: boolean }
  engineState: string
  isActivationLoading: boolean
  activeChannelId: 'A' | 'B'
  channelA: unknown
  channelB: unknown
  ensureContext: () => void
  loadAndPlayOnChannel: (channel: unknown) => Promise<boolean>
  pendingActiveChannelId: 'A' | 'B' | null
  ambient: {
    startClimate?: (climate: Climate, fadeSec: number) => void
    fadeOut?: () => void
    fadeIn?: () => void
  }
  startYouTubeAGC: (channel: unknown) => void
  crossfadeManager: { cancelAll: () => void }
}

function climate(trackIds: string[], id = 'climate-1'): Climate {
  return {
    id,
    name: 'Forest',
    color: '#2D9A5D',
    icon: 'TreePine',
    order: 0,
    crossfadeDuration: 4,
    tracks: trackIds.map((id, order) => ({
      id,
      title: id,
      source: 'local',
      localFilePath: `/${id}.mp3`,
      order,
    })),
  }
}

describe('AudioEngine climate synchronisation', () => {
  let engine: import('../../src/renderer/src/audio/AudioEngine').AudioEngine
  let internal: AudioEngineState
  let useAudioStore: typeof import('../../src/renderer/src/store/audioStore').useAudioStore

  beforeAll(async () => {
    vi.stubGlobal('window', { api: { platform: 'linux' } })
    ;({ useAudioStore } = await import('../../src/renderer/src/store/audioStore'))
    const { AudioEngine } = await import('../../src/renderer/src/audio/AudioEngine')
    engine = AudioEngine.getInstance()
    internal = engine as unknown as AudioEngineState
  })

  beforeEach(() => {
    internal.currentClimate = climate(['track-a', 'track-b', 'track-c'])
    internal.currentTrackIndex = 1
    internal.climateSnapshots.clear()
    useAudioStore.setState({ activeTrackId: 'track-b' })
  })

  it('updates the active Climate and follows the active track when tracks are reordered', () => {
    const reordered = climate(['track-c', 'track-a', 'track-b'])

    engine.syncClimate(reordered)

    expect(internal.currentClimate).toBe(reordered)
    expect(internal.currentTrackIndex).toBe(2)
  })

  it('clamps the playback index when the active track is deleted', () => {
    const withoutActiveTrack = climate(['track-a'])

    engine.syncClimate(withoutActiveTrack)

    expect(internal.currentClimate).toBe(withoutActiveTrack)
    expect(internal.currentTrackIndex).toBe(0)
  })

  it('ignores edits to a Climate that is not active in the engine', () => {
    const otherClimate = { ...climate(['track-x']), id: 'climate-2' }
    const currentClimate = internal.currentClimate

    engine.syncClimate(otherClimate)

    expect(internal.currentClimate).toBe(currentClimate)
    expect(internal.currentTrackIndex).toBe(1)
  })

  it('resumes the same track after its position in the Climate changes', () => {
    const original = climate(['track-a', 'track-b', 'track-c'])
    internal.climateSnapshots.set(original.id, {
      trackId: 'track-b',
      positionSec: 150,
      trackFingerprint: internal.getTrackSetFingerprint(original),
    })

    const snapshot = internal.getClimateSnapshot(climate(['track-b', 'track-a', 'track-c']))

    expect(snapshot).toEqual({ trackIndex: 0, positionSec: 150 })
  })

  it('resumes when the active climate is selected after playback stopped', async () => {
    const current = climate(['track-a'])
    const resume = vi.spyOn(engine, 'resume').mockImplementation(() => {})
    internal.engineState = 'fading-to-silence'
    useAudioStore.setState({
      activeClimateId: current.id,
      activeTrackId: 'track-a',
      isPlaying: false,
      isFadingToSilence: false,
    })

    await engine.activateClimate(current)

    expect(resume).toHaveBeenCalledOnce()
    resume.mockRestore()
  })

  describe('switching climates while music plays', () => {
    const forest = climate(['track-a', 'track-b', 'track-c'], 'forest')
    const tavern = climate(['track-x', 'track-y'], 'tavern')
    let positionSec: number

    function channel(id: 'A' | 'B'): unknown {
      return {
        id,
        state: 'active',
        player: { getCurrentTime: () => positionSec, stop: vi.fn(), dispose: vi.fn() },
        volumeController: null,
      }
    }

    beforeEach(() => {
      // Stop each activation at its first await: the snapshot is saved before it.
      internal.ensureContext = (): void => {}
      internal.loadAndPlayOnChannel = (): Promise<boolean> => new Promise(() => {})
      internal.ambient = { startClimate: (): void => {} }
      internal.channelA = channel('A')
      internal.channelB = channel('B')
      internal.activeChannelId = 'A'
      internal.engineState = 'playing'
      internal.isActivationLoading = false
      internal.currentClimate = forest
      internal.currentTrackIndex = 1
      positionSec = 95
      useAudioStore.setState({ activeClimateId: 'forest', activeTrackId: 'track-b' })
    })

    it('saves the outgoing climate, not the incoming one', () => {
      void engine.activateClimate(tavern)

      expect(internal.climateSnapshots.has('tavern')).toBe(false)
      expect(internal.getClimateSnapshot(forest)).toMatchObject({ trackIndex: 1, positionSec: 95 })
    })

    it('remembers that the ordered pass was over when returning to a climate', () => {
      internal.trackSelector.reset(true)

      void engine.activateClimate(tavern)

      expect(internal.trackSelector.orderedPassDone).toBe(false)
      expect(internal.getClimateSnapshot(forest)?.orderedPassDone).toBe(true)

      internal.isActivationLoading = false
      void engine.activateClimate(forest)
      expect(internal.trackSelector.orderedPassDone).toBe(true)
    })

    it('does not save while superseding an activation that is still loading', () => {
      void engine.activateClimate(tavern)
      positionSec = 97

      // Tavern is still loading, so the audible channel is still Forest's.
      void engine.activateClimate(climate(['track-q'], 'dungeon'))

      expect(internal.climateSnapshots.has('tavern')).toBe(false)
      expect(internal.getClimateSnapshot(forest)).toMatchObject({ trackIndex: 1, positionSec: 95 })
    })
  })

  it('stops both channels when stopped during a crossfade', () => {
    vi.useFakeTimers()
    try {
      const forest = climate(['track-a'], 'forest')
      // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- mock shape is inferred
      const channel = (id: 'A' | 'B') => ({
        id,
        state: 'active',
        gainNode: {
          context: { currentTime: 0 },
          gain: { cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn() },
        },
        player: { getCurrentTime: () => 12, pause: vi.fn(), stop: vi.fn(), dispose: vi.fn() },
        volumeController: { rampTo: vi.fn(), cancelRamp: vi.fn(), setImmediate: vi.fn() },
      })
      const outgoing = channel('A')
      const incoming = channel('B')
      const outgoingController = outgoing.volumeController
      const outgoingPlayer = outgoing.player
      internal.ambient = { fadeOut: vi.fn() }
      internal.channelA = outgoing
      internal.channelB = incoming
      internal.activeChannelId = 'A'
      internal.pendingActiveChannelId = 'B'
      internal.engineState = 'crossfading'
      internal.isActivationLoading = false
      internal.currentClimate = forest
      internal.currentTrackIndex = 0
      useAudioStore.setState({
        activeClimateId: 'forest',
        activeTrackId: 'track-a',
        isPlaying: true,
      })

      engine.fadeToSilence()

      expect(outgoingController.rampTo).toHaveBeenCalledWith(0, 3)
      expect(incoming.volumeController.rampTo).toHaveBeenCalledWith(0, 3)
      expect(internal.activeChannelId).toBe('B')
      expect(internal.pendingActiveChannelId).toBeNull()

      vi.advanceTimersByTime(3100)

      expect(outgoingPlayer.dispose).toHaveBeenCalledOnce()
      expect(incoming.player.pause).toHaveBeenCalledOnce()
      expect(incoming.player.dispose).not.toHaveBeenCalled()
      expect(useAudioStore.getState().isPlaying).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('pausing at an awkward moment', () => {
    const tavern: Climate = { ...climate(['track-x'], 'tavern'), crossfadeDuration: 5 }
    let finishLoad: (loaded: boolean) => void

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- mock shape is inferred
    function channel(id: 'A' | 'B') {
      return {
        id,
        state: 'active',
        gainNode: {
          context: { currentTime: 0 },
          gain: { cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn() },
        },
        player: {
          getCurrentTime: () => 12,
          hasEnded: () => false,
          play: vi.fn(),
          pause: vi.fn(),
          stop: vi.fn(),
          dispose: vi.fn(),
        },
        volumeController: { rampTo: vi.fn(), cancelRamp: vi.fn(), setImmediate: vi.fn() },
      }
    }
    let a: ReturnType<typeof channel>
    let b: ReturnType<typeof channel>

    beforeEach(() => {
      vi.useFakeTimers()
      a = channel('A')
      b = channel('B')
      internal.ensureContext = (): void => {}
      internal.ambient = { startClimate: vi.fn(), fadeOut: vi.fn(), fadeIn: vi.fn() }
      internal.channelA = a
      internal.channelB = b
      internal.activeChannelId = 'A'
      internal.pendingActiveChannelId = null
      internal.engineState = 'playing'
      internal.isActivationLoading = false
      internal.currentClimate = climate(['track-a'], 'forest')
      internal.currentTrackIndex = 0
      internal.loadAndPlayOnChannel = (): Promise<boolean> =>
        new Promise((resolve) => {
          finishLoad = resolve
        })
      useAudioStore.setState({
        activeClimateId: 'forest',
        activeTrackId: 'track-a',
        isPlaying: true,
        isFadingToSilence: false,
        volume: 80,
      })
    })

    afterEach(() => {
      internal.crossfadeManager.cancelAll()
      vi.useRealTimers()
    })

    it('stays silent when paused while the next climate loads', async () => {
      const activation = engine.activateClimate(tavern)
      const outgoing = a.volumeController
      engine.fadeToSilence()
      expect(outgoing.rampTo).toHaveBeenLastCalledWith(0, 3)

      finishLoad(true)
      await activation
      expect(b.volumeController.rampTo).toHaveBeenLastCalledWith(0, 3)

      vi.advanceTimersByTime(3100)
      expect(useAudioStore.getState()).toMatchObject({
        activeClimateId: 'tavern',
        isPlaying: false,
        isFadingToSilence: false,
      })
      expect(b.player.pause).toHaveBeenCalledOnce()
    })

    it('plays on when resumed before the paused load finishes', async () => {
      const activation = engine.activateClimate(tavern)
      engine.fadeToSilence()
      engine.resume()
      finishLoad(true)
      await activation

      expect(b.volumeController.rampTo).toHaveBeenLastCalledWith(0.8, 5)
      vi.advanceTimersByTime(5100)
      expect(useAudioStore.getState()).toMatchObject({ isPlaying: true, isFadingToSilence: false })
    })

    it('comes back up when resumed during the fade to silence', () => {
      internal.engineState = 'crossfading'
      internal.pendingActiveChannelId = 'B'
      const outgoingPlayer = a.player
      engine.fadeToSilence()
      vi.advanceTimersByTime(1000)

      engine.resume()

      expect(outgoingPlayer.dispose).toHaveBeenCalledOnce()
      expect(b.volumeController.rampTo).toHaveBeenLastCalledWith(0.8, 1)
      vi.advanceTimersByTime(5000)
      expect(b.player.pause).not.toHaveBeenCalled()
      expect(useAudioStore.getState()).toMatchObject({ isPlaying: true, isFadingToSilence: false })
    })

    it('resumes an ambient-only climate during its fade to silence', () => {
      internal.engineState = 'ambient'
      engine.fadeToSilence()
      vi.advanceTimersByTime(1000)
      engine.resume()
      vi.advanceTimersByTime(5000)

      expect(useAudioStore.getState()).toMatchObject({ isPlaying: true, isFadingToSilence: false })
    })
  })

  describe('starting music after an ambient-only climate', () => {
    const swamp: Climate = { ...climate([], 'swamp'), crossfadeDuration: 8 }
    const tavern: Climate = { ...climate(['track-x'], 'tavern'), crossfadeDuration: 5 }
    let rampTo: ReturnType<typeof vi.fn>
    let startAmbient: ReturnType<typeof vi.fn>

    function channel(id: 'A' | 'B'): unknown {
      const gain = { cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn() }
      return {
        id,
        state: 'inactive',
        player: null,
        volumeController: null,
        gainNode: { gain, context: { currentTime: 0 } },
      }
    }

    beforeEach(() => {
      vi.useFakeTimers()
      rampTo = vi.fn()
      startAmbient = vi.fn()
      internal.ensureContext = (): void => {}
      internal.ambient = { startClimate: startAmbient }
      internal.channelA = channel('A')
      internal.channelB = channel('B')
      internal.loadAndPlayOnChannel = async (): Promise<boolean> => {
        Object.assign(internal.channelA as object, {
          volumeController: { rampTo, cancelRamp: vi.fn(), setImmediate: vi.fn() },
        })
        return true
      }
      internal.engineState = 'ambient'
      internal.isActivationLoading = false
      internal.currentClimate = swamp
      useAudioStore.setState({
        activeClimateId: 'swamp',
        activeTrackId: null,
        isPlaying: true,
        isFadingToSilence: false,
        volume: 80,
        fadeAnimations: [],
      })
    })

    afterEach(() => {
      internal.crossfadeManager.cancelAll()
      vi.useRealTimers()
    })

    it("fades music, ambient and cards over the incoming climate's crossfade", async () => {
      await engine.activateClimate(tavern)

      expect(startAmbient).toHaveBeenCalledWith(tavern, 5)
      expect(rampTo).toHaveBeenCalledWith(0.8, 5)
      expect(useAudioStore.getState().fadeAnimations).toMatchObject([
        { climateId: 'swamp', direction: 'out', durationMs: 5000 },
        { climateId: 'tavern', direction: 'in', durationMs: 5000 },
      ])
    })

    it.each(['idle', 'ambient'])('keeps the short fade from silence (%s)', async (state) => {
      internal.engineState = state
      useAudioStore.setState({ isPlaying: false })

      await engine.activateClimate(tavern)

      expect(startAmbient).toHaveBeenCalledWith(tavern, 1)
      expect(rampTo).toHaveBeenCalledWith(0.8, 1)
      expect(useAudioStore.getState().fadeAnimations).toMatchObject([
        { climateId: 'tavern', direction: 'in', durationMs: 1000 },
      ])
    })

    it('holds the YouTube gain control until the fade-in is done', async () => {
      const startAGC = vi.spyOn(internal, 'startYouTubeAGC').mockImplementation(() => {})
      const youtube: Climate = {
        ...tavern,
        tracks: [{ id: 'yt', title: 'yt', source: 'youtube', youtubeVideoId: 'x', order: 0 }],
      }

      await engine.activateClimate(youtube)
      vi.advanceTimersByTime(4900)
      expect(startAGC).not.toHaveBeenCalled()

      vi.advanceTimersByTime(200)
      expect(startAGC).toHaveBeenCalledOnce()
      startAGC.mockRestore()
    })

    it.each([
      ['a live ambient scene', 'ambient', true, 5],
      ['silence', 'idle', false, 1],
    ])(
      'fades in the next track when the first fails, from %s',
      async (_from, state, isPlaying, fadeSec) => {
        let attempts = 0
        internal.loadAndPlayOnChannel = async (channel): Promise<boolean> => {
          if (attempts++ === 0) return false
          Object.assign(channel as object, {
            volumeController: { rampTo, cancelRamp: vi.fn(), setImmediate: vi.fn() },
          })
          return true
        }
        internal.engineState = state
        useAudioStore.setState({ isPlaying, isShuffled: false })

        await engine.activateClimate({
          ...climate(['broken', 'good'], 'tavern'),
          crossfadeDuration: 5,
        })

        expect(useAudioStore.getState().activeTrackId).toBe('good')
        expect(rampTo).toHaveBeenCalledExactlyOnceWith(0.8, fadeSec)

        vi.advanceTimersByTime(fadeSec * 1000 + 100)
        expect(internal.engineState).toBe('playing')
        expect(internal.activeChannelId).toBe('B')
      },
    )
  })
})
