import { toast } from 'sonner'
import { CrossfadeManager } from './CrossfadeManager'
import { LocalPlayer } from './LocalPlayer'
import { YouTubePlayer } from './YouTubePlayer'
import {
  GainNodeVolumeController,
  DirectVolumeController,
  type VolumeController,
} from './VolumeController'
import { computeGainCorrection } from './LufsAnalyzer'
import { NormalizationChain } from './NormalizationChain'
import { YouTubeAGC } from './YouTubeAGC'
import {
  TrackSelector,
  nextSequentialIndex,
  resolvePlayOrder,
  trackSetFingerprint,
} from './trackSelection'
import { AmbientEngine } from './AmbientEngine'
import { SoundboardEngine } from './SoundboardEngine'
import { getAudioContext, closeAudioContext } from './audioContext'
import { audioLog, extOf } from './audioLog'
import { useAudioStore } from '@/store/audioStore'
import { useDiagnosticsStore } from '@/store/diagnosticsStore'
import type { Climate, Track, TrackPlayOrder } from '@/lib/types'

export interface NormalizationInfo {
  type: 'lufs' | 'agc' | 'none'
  gainDb: number
  compressorReductionDb: number
  analyser: AnalyserNode | null
}

export interface PlaybackProgress {
  /** Seconds elapsed in the live music track. Always finite and >= 0. */
  positionSec: number
  /**
   * Track length in seconds, or undefined when the player cannot report one
   * yet: YouTube returns 0 until playback starts, and a VBR MP3 with no Xing
   * header reports Infinity until Chromium resolves it.
   */
  durationSec: number | undefined
}

export interface ITrackPlayer {
  load(track: Track): Promise<void>
  play(): void
  pause(): void
  stop(): void
  setVolume(volume: number): void
  getDuration(): number | undefined
  getCurrentTime(): number
  seekTo(timeSec: number): void
  hasEnded(): boolean
  getMediaSource(): MediaElementAudioSourceNode | null
  onEnded(callback: () => void): void
  onError(callback: (error: Error) => void): void
  dispose(): void
}

type ChannelId = 'A' | 'B'
type ChannelState = 'inactive' | 'loading' | 'active' | 'fading-out'
/**
 * `ambient` means a climate with ambient layers but no music tracks is playing:
 * the AmbientEngine is running and no music channel is live, so every
 * channel-touching operation must be skipped.
 */
type EngineState = 'idle' | 'playing' | 'crossfading' | 'fading-to-silence' | 'ambient'

interface Channel {
  id: ChannelId
  gainNode: GainNode
  player: ITrackPlayer | null
  volumeController: VolumeController | null
  state: ChannelState
}

interface ClimatePlaybackSnapshot {
  trackId: string
  positionSec: number
  trackFingerprint: string
  /** Whether `sequential-then-shuffle` had finished its ordered pass. */
  orderedPassDone?: boolean
}

/** Where a YouTube track stood when its paused player was released. */
interface ReleasedTrack {
  trackId: string
  positionSec: number
  durationSec: number | undefined
}

interface ResolvedClimatePlaybackSnapshot {
  trackIndex: number
  positionSec: number
  orderedPassDone?: boolean
}

const FADE_IN_DURATION = 1
const FADE_TO_SILENCE_DURATION = 3
const TRACK_CROSSFADE_DURATION = 2
// How long a silenced YouTube player is kept for an instant resume before it is
// released. A session is usually left silenced rather than idle, so without this
// the iframes would hold their memory for as long as the app stays open.
const SILENCE_RELEASE_MS = 60_000
// Extra lead time (on top of the crossfade length) for loading the next track so
// it is ready to overlap the outgoing one instead of starting from silence.
const NEAR_END_PRELOAD_MARGIN = 1
// How often to poll the active track's position to detect the near-end window.
const POSITION_POLL_MS = 250

export class AudioEngine {
  private static instance: AudioEngine | null = null

  private audioContext: AudioContext | null = null
  private channelA: Channel | null = null
  private channelB: Channel | null = null
  private activeChannelId: ChannelId = 'A'
  private crossfadeManager: CrossfadeManager
  private engineState: EngineState = 'idle'

  private currentClimate: Climate | null = null
  private currentTrackIndex = 0
  private pendingActiveChannelId: ChannelId | null = null
  private activationSeq = 0
  private isActivationLoading = false

  private volumeUnsub: (() => void) | null = null
  private onDurationAvailable: ((trackId: string, duration: number) => void) | null = null
  private climateSnapshots = new Map<string, ClimatePlaybackSnapshot>()
  private channelNormChains = new Map<ChannelId, NormalizationChain>()
  private youtubeAGC = new YouTubeAGC()
  private positionInterval: ReturnType<typeof setInterval> | null = null
  private autoAdvancing = false
  /** A pause that arrived while a track was loading; it takes over once it has. */
  private pauseWhenLoaded = false
  // Tracks that failed to load/play this climate session, so selection skips them
  // instead of repeatedly landing on them. Cleared on (re)activation and goIdle.
  private failedTrackIds = new Set<string>()
  private trackSelector = new TrackSelector()
  private ambient = AmbientEngine.getInstance()
  private ambientPauseTimer: ReturnType<typeof setTimeout> | null = null
  private silenceReleaseTimer: ReturnType<typeof setTimeout> | null = null
  private releasedTrack: ReleasedTrack | null = null
  /** In-flight main-process LUFS job id — cancelled when the channel advances. */
  private activeLufsRequestId: string | null = null

  private constructor() {
    this.crossfadeManager = new CrossfadeManager()
  }

  static getInstance(): AudioEngine {
    if (!AudioEngine.instance) {
      AudioEngine.instance = new AudioEngine()
    }
    return AudioEngine.instance
  }

  setOnDurationAvailable(callback: (trackId: string, duration: number) => void): void {
    this.onDurationAvailable = callback
  }

  private reportDuration(track: Track, player: ITrackPlayer): void {
    if (track.duration !== undefined) return

    const tryReport = (): void => {
      const dur = player.getDuration()
      if (dur !== undefined && dur > 0) {
        this.onDurationAvailable?.(track.id, dur)
      }
    }

    // Try immediately (works for local files)
    tryReport()

    // Retry for YouTube where getDuration() may return 0 until playback starts
    if (track.source === 'youtube') {
      setTimeout(tryReport, 1000)
      setTimeout(tryReport, 3000)
    }
  }

  private ensureContext(): AudioContext {
    if (!this.audioContext) {
      // Shared with the AmbientEngine so music and ambient graph into one output.
      this.audioContext = getAudioContext()

      const gainA = this.audioContext.createGain()
      gainA.gain.value = 0
      gainA.connect(this.audioContext.destination)
      this.channelA = {
        id: 'A',
        gainNode: gainA,
        player: null,
        volumeController: null,
        state: 'inactive',
      }

      const gainB = this.audioContext.createGain()
      gainB.gain.value = 0
      gainB.connect(this.audioContext.destination)
      this.channelB = {
        id: 'B',
        gainNode: gainB,
        player: null,
        volumeController: null,
        state: 'inactive',
      }

      this.subscribeToVolumeChanges()
      this.startPositionMonitor()
    }

    if (this.audioContext.state === 'suspended') {
      this.audioContext.resume()
    }

    return this.audioContext
  }

  private getChannel(id: ChannelId): Channel {
    return id === 'A' ? this.channelA! : this.channelB!
  }

  private getActiveChannel(): Channel {
    return this.getChannel(this.activeChannelId)
  }

  private getInactiveChannelId(): ChannelId {
    return this.activeChannelId === 'A' ? 'B' : 'A'
  }

  private getVolume01(): number {
    return useAudioStore.getState().volume / 100
  }

  private updateStore(
    updates: Partial<{
      isPlaying: boolean
      activeClimateId: string | null
      activeTrackId: string | null
      isFadingToSilence: boolean
      isTrackLoading: boolean
    }>,
  ): void {
    const store = useAudioStore.getState()
    if (updates.isPlaying !== undefined) store.setIsPlaying(updates.isPlaying)
    if (updates.activeClimateId !== undefined) store.setActiveClimateId(updates.activeClimateId)
    if (updates.activeTrackId !== undefined) store.setActiveTrackId(updates.activeTrackId)
    if (updates.isFadingToSilence !== undefined)
      store.setIsFadingToSilence(updates.isFadingToSilence)
    if (updates.isTrackLoading !== undefined) store.setIsTrackLoading(updates.isTrackLoading)
  }

  private subscribeToVolumeChanges(): void {
    this.volumeUnsub = useAudioStore.subscribe((state, prev) => {
      if (state.volume !== prev.volume && this.engineState === 'playing') {
        const channel = this.getActiveChannel()
        if (channel.volumeController) {
          this.crossfadeManager.setImmediate(channel.volumeController, state.volume / 100)
        }
      }
    })
  }

  private createPlayer(track: Track): ITrackPlayer {
    if (track.source === 'youtube') {
      return new YouTubePlayer()
    }
    return new LocalPlayer(this.ensureContext())
  }

  private createVolumeController(player: ITrackPlayer, gainNode: GainNode): VolumeController {
    if (player.getMediaSource() !== null) {
      // Local file — volume through GainNode
      return new GainNodeVolumeController(gainNode)
    }
    // YouTube — volume through player.setVolume() via RAF
    return new DirectVolumeController(player)
  }

  private connectPlayer(player: ITrackPlayer, channel: Channel): void {
    const source = player.getMediaSource()
    if (source) {
      const ctx = this.audioContext!
      const chain = new NormalizationChain(ctx)
      source.connect(chain.input)
      chain.output.connect(channel.gainNode)
      this.channelNormChains.set(channel.id, chain)
    }
  }

  private disposeChannel(channel: Channel): void {
    if (channel.volumeController) {
      if (channel.volumeController instanceof DirectVolumeController) {
        channel.volumeController.dispose()
      }
      channel.volumeController = null
    }
    const normChain = this.channelNormChains.get(channel.id)
    if (normChain) {
      normChain.dispose()
      this.channelNormChains.delete(channel.id)
    }
    if (channel.player) {
      channel.player.stop()
      channel.player.dispose()
      channel.player = null
    }
    channel.state = 'inactive'
    this.releasedTrack = null
    // Reset the GainNode to 0 for local file routing
    const now = channel.gainNode.context.currentTime
    channel.gainNode.gain.cancelScheduledValues(now)
    channel.gainNode.gain.setValueAtTime(0, now)
  }

  private sortedTracks(climate: Climate): Track[] {
    return [...climate.tracks].sort((a, b) => a.order - b.order)
  }

  private getNextTrackIndex(): number {
    if (!this.currentClimate || this.currentClimate.tracks.length === 0) return 0
    const sorted = this.sortedTracks(this.currentClimate)
    const ids = sorted.map((t) => t.id)

    return this.trackSelector.next(
      ids,
      this.failedTrackIds,
      this.currentTrackIndex,
      this.playOrderOf(this.currentClimate),
    )
  }

  private playOrderOf(climate: Climate): TrackPlayOrder {
    return resolvePlayOrder(climate.playOrder, useAudioStore.getState().isShuffled)
  }

  private getTrackSetFingerprint(climate: Climate): string {
    return trackSetFingerprint(climate.tracks.map((track) => track.id))
  }

  private saveClimateSnapshot(): void {
    if (!this.currentClimate) return
    const channel = this.getActiveChannel()
    if (!channel.player) return
    const track = this.sortedTracks(this.currentClimate)[this.currentTrackIndex]
    if (!track) return

    this.climateSnapshots.set(this.currentClimate.id, {
      trackId: track.id,
      positionSec: channel.player.getCurrentTime(),
      trackFingerprint: this.getTrackSetFingerprint(this.currentClimate),
      orderedPassDone: this.trackSelector.orderedPassDone,
    })
  }

  private getClimateSnapshot(climate: Climate): ResolvedClimatePlaybackSnapshot | null {
    const snapshot = this.climateSnapshots.get(climate.id)
    if (!snapshot) return null
    if (snapshot.trackFingerprint !== this.getTrackSetFingerprint(climate)) {
      this.climateSnapshots.delete(climate.id)
      return null
    }
    const trackIndex = this.sortedTracks(climate).findIndex(
      (track) => track.id === snapshot.trackId,
    )
    if (trackIndex === -1) {
      this.climateSnapshots.delete(climate.id)
      return null
    }
    return {
      trackIndex,
      positionSec: snapshot.positionSec,
      orderedPassDone: snapshot.orderedPassDone,
    }
  }

  private async loadAndPlayOnChannel(
    channel: Channel,
    track: Track,
    seekToSec?: number,
    loadSeq?: number,
  ): Promise<boolean> {
    if (channel.player) {
      if (channel.volumeController instanceof DirectVolumeController) {
        channel.volumeController.dispose()
      }
      channel.volumeController = null
      channel.player.stop()
      channel.player.dispose()
      channel.player = null
    }

    channel.state = 'loading'
    const player = this.createPlayer(track)
    channel.player = player

    try {
      await player.load(track)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load track'
      // Suppress the toast when a newer activation superseded this load (e.g. the
      // user skipped tracks rapidly) — the aborted load is expected, not a failure.
      const superseded = loadSeq !== undefined && this.activationSeq !== loadSeq
      if (!superseded) {
        toast.error(`Skipping "${track.title}": ${message}`)
        // Remember genuine failures so selection skips this track for the rest of
        // the session instead of repeatedly landing on it.
        this.failedTrackIds.add(track.id)
        // Surface it in the UI (persists past the engine's per-session reset).
        useDiagnosticsStore.getState().setUnplayable(track.id, {
          source: 'playback',
          reason: message,
        })
      }
      audioLog('playback', 'load-failed', {
        trackId: track.id,
        title: track.title,
        trackSource: track.source,
        localFilePath: track.localFilePath,
        ext: extOf(track.localFilePath),
        outcome: superseded ? 'superseded' : 'skipped',
        detail: message,
      })
      player.dispose()
      channel.player = null
      channel.state = 'inactive'
      return false
    }

    this.connectPlayer(player, channel)

    const controller = this.createVolumeController(player, channel.gainNode)
    channel.volumeController = controller

    // Ensure volume starts at 0 before play — the crossfade will ramp it up.
    // For YouTube this prevents a burst at 100% before the first RAF tick.
    controller.setImmediate(0)

    player.play()
    if (seekToSec && seekToSec > 0) {
      player.seekTo(seekToSec)
    }

    player.onEnded(() => this.handleTrackEnded())
    player.onError((err) => {
      toast.error(`Playback error: ${err.message}`)
      // A track that errors mid-playback is treated as ended; remember it so we
      // don't crossfade straight back into the same broken track.
      this.failedTrackIds.add(track.id)
      useDiagnosticsStore.getState().setUnplayable(track.id, {
        source: 'playback',
        reason: err.message,
      })
      audioLog('playback', 'runtime-error', {
        trackId: track.id,
        title: track.title,
        trackSource: track.source,
        localFilePath: track.localFilePath,
        ext: extOf(track.localFilePath),
        detail: err.message,
      })
      this.handleTrackEnded()
    })

    this.reportDuration(track, player)

    // Apply LUFS normalization for local files
    if (track.source === 'local' && track.localFilePath) {
      this.applyNormalization(channel, player, track.localFilePath)
    }

    return true
  }

  private cancelActiveLufs(): void {
    if (this.activeLufsRequestId) {
      window.api.cancelLufs(this.activeLufsRequestId)
      this.activeLufsRequestId = null
    }
  }

  private applyNormalization(channel: Channel, player: ITrackPlayer, filePath: string): void {
    const chain = this.channelNormChains.get(channel.id)
    if (!chain) return

    // The main process fingerprints, checks its content-addressed cache, and
    // runs FFmpeg only on a miss. Cancel stale work on rapid switches.
    this.cancelActiveLufs()
    const requestId = crypto.randomUUID()
    this.activeLufsRequestId = requestId

    void window.api
      .getLufs(filePath, requestId)
      .then((result) => {
        if (this.activeLufsRequestId === requestId) {
          this.activeLufsRequestId = null
        }
        if (!result.ok) {
          if (!result.cancelled) {
            audioLog('lufs', 'analysis-failed', {
              localFilePath: filePath,
              ext: extOf(filePath),
              detail: result.reason,
            })
          }
          return
        }
        const { gainCorrection } = computeGainCorrection(result.integratedLufs)
        // Only apply if this chain is still driving this same player
        const currentChain = this.channelNormChains.get(channel.id)
        if (currentChain === chain && channel.player === player) {
          // Cache hits are known before playback begins; a short ramp avoids
          // an audible step. Fresh FFmpeg analyses retain the gentler ramp.
          chain.setNormalizationGain(gainCorrection, result.cached ? 0.1 : 0.5)
        }
      })
      .catch((err) => {
        if (this.activeLufsRequestId === requestId) {
          this.activeLufsRequestId = null
        }
        audioLog('lufs', 'analysis-failed', {
          localFilePath: filePath,
          ext: extOf(filePath),
          detail: err instanceof Error ? err.message : String(err),
        })
      })
  }

  private startYouTubeAGC(channel: Channel): void {
    if (!this.audioContext || !(channel.volumeController instanceof DirectVolumeController)) return

    const controller = channel.volumeController
    this.youtubeAGC.start(
      this.audioContext,
      (gain) => {
        // Multiply AGC gain with the user's volume setting
        if (this.engineState === 'playing' && controller === channel.volumeController) {
          const userVolume = this.getVolume01()
          controller.setImmediate(userVolume * gain)
        }
      },
      () => this.getVolume01(),
    )
  }

  private stopYouTubeAGC(): void {
    this.youtubeAGC.stop()
  }

  private startPositionMonitor(): void {
    if (this.positionInterval !== null) return
    this.positionInterval = setInterval(() => this.checkNearEnd(), POSITION_POLL_MS)
  }

  private stopPositionMonitor(): void {
    if (this.positionInterval === null) return
    clearInterval(this.positionInterval)
    this.positionInterval = null
  }

  // Detects when the active track is approaching its end and starts the crossfade
  // to the next track early, so the two overlap (a real crossfade) instead of the
  // next track fading in only after the current one has fully stopped. Tracks with
  // an unknown duration or shorter than the crossfade window fall back to the
  // `ended`-triggered advance in handleTrackEnded().
  private checkNearEnd(): void {
    if (this.engineState !== 'playing' || this.autoAdvancing || !this.currentClimate) return

    const player = this.getActiveChannel().player
    if (!player) return

    const duration = player.getDuration()
    if (duration === undefined || !Number.isFinite(duration) || duration <= 0) return

    const crossfade = this.currentClimate.crossfadeDuration
    // Only worth an overlapping crossfade if the track is longer than the window.
    if (duration <= crossfade + NEAR_END_PRELOAD_MARGIN) return

    const remaining = duration - player.getCurrentTime()
    if (remaining > crossfade + NEAR_END_PRELOAD_MARGIN) return

    this.triggerAdvance(this.getNextTrackIndex(), crossfade)
  }

  // Single guarded entry point for auto-advances. Holds `autoAdvancing` for the
  // whole load phase so a track that ends (or a poll tick) while an advance is
  // still loading cannot spawn a second, concurrent advanceToTrack — the race
  // behind abrupt mid-track cuts.
  private triggerAdvance(nextIndex: number, crossfadeDuration?: number): void {
    if (this.autoAdvancing) return
    this.autoAdvancing = true
    void this.advanceToTrack(nextIndex, crossfadeDuration)
      .catch(() => {})
      .finally(() => {
        this.autoAdvancing = false
      })
  }

  private handleTrackEnded(): void {
    if (this.engineState !== 'playing' || this.isActivationLoading || this.autoAdvancing) {
      return
    }

    if (!this.currentClimate || this.currentClimate.tracks.length <= 1) {
      this.triggerAdvance(this.currentTrackIndex)
      return
    }

    this.triggerAdvance(this.getNextTrackIndex())
  }

  private completePendingCrossfade(): void {
    if (this.engineState !== 'crossfading' || !this.pendingActiveChannelId) return

    this.crossfadeManager.cancelAll()

    const inId = this.pendingActiveChannelId
    const outId: ChannelId = inId === 'A' ? 'B' : 'A'
    const outChannel = this.getChannel(outId)
    const inChannel = this.getChannel(inId)

    this.disposeChannel(outChannel)
    inChannel.state = 'active'
    if (inChannel.volumeController) {
      this.crossfadeManager.setImmediate(inChannel.volumeController, this.getVolume01())
    }
    this.activeChannelId = inId
    this.pendingActiveChannelId = null
    this.engineState = 'playing'
  }

  private async advanceToTrack(
    nextIndex: number,
    crossfadeDuration: number = TRACK_CROSSFADE_DURATION,
  ): Promise<void> {
    if (!this.currentClimate) return
    const mySeq = this.activationSeq

    const sorted = [...this.currentClimate.tracks].sort((a, b) => a.order - b.order)
    if (sorted.length === 0) {
      this.goIdle()
      return
    }

    const ids = sorted.map((t) => t.id)

    // Everything is already known-bad this session — don't churn through
    // guaranteed failures (which would re-toast each one); just stop.
    if (this.failedTrackIds.size >= sorted.length) {
      audioLog('select', 'all-tracks-failed', {
        failedCount: this.failedTrackIds.size,
        trackCount: sorted.length,
      })
      toast.error('All tracks failed to load')
      this.goIdle()
      return
    }

    let idx = nextIndex % sorted.length

    for (let attempts = 0; attempts < sorted.length; attempts++) {
      this.currentTrackIndex = idx
      const track = sorted[idx]

      // Skip tracks already known to fail (unless every track has failed) so a
      // few broken files don't repeatedly interrupt or collapse selection.
      if (this.failedTrackIds.has(track.id) && this.failedTrackIds.size < sorted.length) {
        idx = nextSequentialIndex(idx, ids, this.failedTrackIds)
        continue
      }

      this.updateStore({ activeTrackId: track.id })

      const inId = this.getInactiveChannelId()
      const inChannel = this.getChannel(inId)
      const outChannel = this.getActiveChannel()

      this.stopYouTubeAGC()
      const loaded = await this.loadAndPlayOnChannel(inChannel, track, undefined, mySeq)
      if (this.activationSeq !== mySeq) return
      if (loaded) {
        this.engineState = 'crossfading'
        this.pendingActiveChannelId = inId

        // Clamp the crossfade to the outgoing track's remaining time: a manual
        // skip (lots of time left) stays snappy at the requested length, while a
        // near-end auto-advance fades out exactly as the track ends instead of
        // overrunning into silence.
        let fade = crossfadeDuration
        const outPlayer = outChannel.player
        if (outPlayer) {
          const outDuration = outPlayer.getDuration()
          if (outDuration !== undefined && Number.isFinite(outDuration) && outDuration > 0) {
            const outRemaining = outDuration - outPlayer.getCurrentTime()
            if (outRemaining > 0.3) fade = Math.min(fade, outRemaining)
          }
        }

        const incomingTrackSource = track.source
        const onFadeComplete = (): void => {
          if (this.activationSeq !== mySeq) return
          this.disposeChannel(outChannel)
          inChannel.state = 'active'
          this.activeChannelId = inId
          this.pendingActiveChannelId = null
          this.engineState = 'playing'

          if (incomingTrackSource === 'youtube') {
            this.startYouTubeAGC(inChannel)
          }
          // Track may have ended during crossfade — advance if so
          if (inChannel.player?.hasEnded()) {
            this.handleTrackEnded()
          }
        }
        // Nothing is audible on the outgoing channel when a climate's first track
        // failed to load from silence or an ambient-only scene: just fade in.
        if (outChannel.volumeController) {
          this.crossfadeManager.crossfade(
            outChannel.id,
            outChannel.volumeController,
            inChannel.id,
            inChannel.volumeController!,
            this.getVolume01(),
            fade,
            onFadeComplete,
          )
        } else {
          this.crossfadeManager.fadeChannel(
            inChannel.id,
            inChannel.volumeController!,
            this.getVolume01(),
            fade,
            onFadeComplete,
          )
        }
        this.applyPendingPause()
        return
      }

      idx = nextSequentialIndex(idx, ids, this.failedTrackIds)
    }

    // Nothing in this pass could load. Keep the message honest about how many
    // tracks are unplayable so a mostly-working climate reads differently from a
    // fully-broken one.
    const failedCount = this.failedTrackIds.size
    audioLog('select', 'advance-exhausted', {
      failedCount,
      trackCount: sorted.length,
    })
    toast.error(
      failedCount >= sorted.length
        ? 'All tracks failed to load'
        : `${failedCount} of ${sorted.length} tracks couldn't be played`,
    )
    this.goIdle()
  }

  private goIdle(): void {
    this.stopYouTubeAGC()
    // Short fade rather than a hard cut — goIdle can fire mid-scene when every
    // track fails, and clipping a looping layer to silence is audible.
    this.ambient.stop(0.3)
    this.autoAdvancing = false
    this.pauseWhenLoaded = false
    this.crossfadeManager.cancelAll()
    if (this.channelA) this.disposeChannel(this.channelA)
    if (this.channelB) this.disposeChannel(this.channelB)
    this.engineState = 'idle'
    this.pendingActiveChannelId = null
    this.isActivationLoading = false

    this.currentClimate = null
    this.currentTrackIndex = 0
    this.failedTrackIds.clear()
    this.trackSelector.reset()
    useAudioStore.getState().clearAllFadeAnimations()
    this.updateStore({
      isPlaying: false,
      activeClimateId: null,
      activeTrackId: null,
      isFadingToSilence: false,
      isTrackLoading: false,
    })
  }

  async activateClimate(climate: Climate, startTrackId?: string): Promise<void> {
    const storeState = useAudioStore.getState()

    // Choosing a climate that is still loading but was told to pause: keep it.
    if (!startTrackId && this.pauseWhenLoaded && storeState.activeClimateId === climate.id) {
      this.cancelPendingPause()
      return
    }

    // Every climate entry point uses this method (desktop cards and the
    // phone remote). Re-selecting the active climate after it was stopped is
    // a resume request, not a new activation.
    if (
      !startTrackId &&
      storeState.activeClimateId === climate.id &&
      !storeState.isPlaying &&
      !storeState.isFadingToSilence
    ) {
      this.resume()
      return
    }

    // Already playing this climate — no-op. An explicit track request (startTrackId)
    // always takes effect, even when this climate is already the active one.
    if (
      !startTrackId &&
      storeState.activeClimateId === climate.id &&
      storeState.isPlaying &&
      (this.engineState === 'playing' || this.engineState === 'ambient')
    ) {
      return
    }

    // Ignore duplicate play clicks while this climate is still loading, unless the
    // user asked for a specific track (that should supersede via activationSeq).
    if (!startTrackId && this.isActivationLoading && storeState.activeClimateId === climate.id) {
      return
    }

    if (climate.tracks.length === 0) {
      // A climate can legitimately be ambience only — wind and birds with no
      // score. Only a climate with nothing at all is an error.
      if ((climate.ambientLayers ?? []).length > 0) {
        this.activateAmbientOnly(climate)
        return
      }
      toast.error('This climate has no tracks')
      return
    }

    const previousState = this.engineState
    const supersedesActivation = this.isActivationLoading
    const mySeq = ++this.activationSeq
    this.isActivationLoading = true
    this.pauseWhenLoaded = false
    this.updateStore({ isTrackLoading: true })

    this.ensureContext()

    // New activation session for this climate — forget prior per-session failures.
    this.failedTrackIds.clear()

    if (this.engineState === 'crossfading') {
      this.completePendingCrossfade()
    }
    this.crossfadeManager.cancelAll()

    // Remember where the outgoing climate was, so switching back resumes it. This
    // must run before currentClimate is reassigned below. Skip it when superseding
    // an activation that is still loading: currentClimate already names that
    // climate while the audible channel still belongs to the one before it, whose
    // position was saved when that activation began.
    if (!supersedesActivation && (previousState === 'playing' || previousState === 'crossfading')) {
      this.saveClimateSnapshot()
    }

    const sorted = [...climate.tracks].sort((a, b) => a.order - b.order)

    // A specific track was requested: start it from the beginning. Otherwise
    // restore from snapshot if available, else let the play order choose.
    const snapshot = this.getClimateSnapshot(climate)
    // A fresh shuffle cycle per activation. This comes after the outgoing
    // climate's snapshot, which records how far its own order had got.
    this.trackSelector.reset(!startTrackId && snapshot?.orderedPassDone)
    let startTrackIndex: number
    let startPositionSec: number
    if (startTrackId) {
      const idx = sorted.findIndex((t) => t.id === startTrackId)
      startTrackIndex = idx === -1 ? 0 : idx
      startPositionSec = 0
    } else if (snapshot) {
      startTrackIndex = snapshot.trackIndex % sorted.length
      startPositionSec = snapshot.positionSec ?? 0
    } else {
      startTrackIndex = this.trackSelector.first(
        sorted.map((t) => t.id),
        this.playOrderOf(climate),
      )
      startPositionSec = 0
    }

    this.currentClimate = climate
    this.currentTrackIndex = startTrackIndex

    if (
      this.engineState === 'idle' ||
      this.engineState === 'fading-to-silence' ||
      this.engineState === 'ambient'
    ) {
      // Clean up any existing state
      if (this.channelA) this.disposeChannel(this.channelA)
      if (this.channelB) this.disposeChannel(this.channelB)
      this.activeChannelId = 'A'

      // Coming from an audible ambient-only scene this is a scene change, so the
      // ambient and the music both use the crossfade the incoming climate asks
      // for. From silence there is nothing to blend with: use the short fade.
      const fromLiveAmbient = previousState === 'ambient' && storeState.isPlaying
      const fadeInSec = fromLiveAmbient ? climate.crossfadeDuration : FADE_IN_DURATION
      this.ambient.startClimate(climate, fadeInSec)

      const channel = this.getChannel('A')
      const track = sorted[startTrackIndex]

      this.updateStore({
        activeClimateId: climate.id,
        activeTrackId: track.id,
        isPlaying: true,
        isFadingToSilence: false,
      })

      const loaded = await this.loadAndPlayOnChannel(channel, track, startPositionSec, mySeq)
      if (this.activationSeq !== mySeq) return
      this.isActivationLoading = false
      this.updateStore({ isTrackLoading: false })
      if (loaded) {
        channel.state = 'active'
        this.engineState = 'playing'

        const store = useAudioStore.getState()
        store.clearAllFadeAnimations()
        const startedAt = Date.now()
        const durationMs = fadeInSec * 1000
        const previousClimateId = storeState.activeClimateId
        if (fromLiveAmbient && previousClimateId && previousClimateId !== climate.id) {
          store.startFadeAnimation({
            climateId: previousClimateId,
            direction: 'out',
            durationMs,
            startedAt,
          })
        }
        store.startFadeAnimation({ climateId: climate.id, direction: 'in', durationMs, startedAt })
        this.crossfadeManager.fadeChannel(
          'A',
          channel.volumeController!,
          this.getVolume01(),
          fadeInSec,
          () => {
            // An advance already loading the next track starts its own AGC.
            if (this.activationSeq !== mySeq || this.autoAdvancing) return
            // Only once the fade is done: the AGC sets the volume directly, which
            // would cancel the ramp and jump straight to full volume.
            if (track.source === 'youtube') {
              this.startYouTubeAGC(channel)
            }
          },
        )
        this.applyPendingPause()
      } else {
        // Try next tracks
        await this.advanceToTrack(startTrackIndex + 1, fadeInSec)
      }
    } else {
      // Currently playing — crossfade to new climate
      const previousClimateId = useAudioStore.getState().activeClimateId

      const outChannel = this.getActiveChannel()
      const inId = this.getInactiveChannelId()
      const inChannel = this.getChannel(inId)
      const track = sorted[startTrackIndex]
      const duration = climate.crossfadeDuration

      this.updateStore({
        activeClimateId: climate.id,
        activeTrackId: track.id,
        isPlaying: true,
        isFadingToSilence: false,
      })

      // Ambient rides the same crossfade as the music: the outgoing climate's
      // layers fade out while the incoming climate's fade in.
      this.ambient.startClimate(climate, duration)

      this.stopYouTubeAGC()
      const loaded = await this.loadAndPlayOnChannel(inChannel, track, startPositionSec, mySeq)
      if (this.activationSeq !== mySeq) return
      this.isActivationLoading = false
      this.updateStore({ isTrackLoading: false })
      if (loaded) {
        this.engineState = 'crossfading'
        this.pendingActiveChannelId = inId
        outChannel.state = 'fading-out'
        inChannel.state = 'active'

        const store = useAudioStore.getState()
        store.clearAllFadeAnimations()
        const now = Date.now()
        const durationMs = duration * 1000
        if (previousClimateId) {
          store.startFadeAnimation({
            climateId: previousClimateId,
            direction: 'out',
            durationMs,
            startedAt: now,
          })
        }
        store.startFadeAnimation({
          climateId: climate.id,
          direction: 'in',
          durationMs,
          startedAt: now,
        })

        const incomingTrackSource = track.source
        this.crossfadeManager.crossfade(
          outChannel.id,
          outChannel.volumeController!,
          inChannel.id,
          inChannel.volumeController!,
          this.getVolume01(),
          duration,
          () => {
            if (this.activationSeq !== mySeq) return
            this.disposeChannel(outChannel)
            this.activeChannelId = inId
            this.pendingActiveChannelId = null
            this.engineState = 'playing'

            if (incomingTrackSource === 'youtube') {
              this.startYouTubeAGC(this.getChannel(inId))
            }
            useAudioStore.getState().clearAllFadeAnimations()
            // Track may have ended during crossfade — advance if so
            const activePlayer = this.getChannel(inId).player
            if (activePlayer?.hasEnded()) {
              this.handleTrackEnded()
            }
          },
        )
        this.applyPendingPause()
      } else {
        await this.advanceToTrack(startTrackIndex + 1)
      }
    }
  }

  /**
   * Activate a climate that has ambient layers but no music tracks. Any music
   * that was playing fades out over the scene crossfade while the ambient stack
   * fades in, so the transition sounds the same as a music-to-music switch.
   */
  private activateAmbientOnly(climate: Climate): void {
    const mySeq = ++this.activationSeq
    this.isActivationLoading = false
    this.pauseWhenLoaded = false
    this.updateStore({ isTrackLoading: false })
    this.ensureContext()

    const wasPlayingMusic = this.engineState === 'playing' || this.engineState === 'crossfading'
    const previousClimateId = useAudioStore.getState().activeClimateId
    const duration = climate.crossfadeDuration

    if (this.engineState === 'crossfading') {
      this.completePendingCrossfade()
    }
    this.crossfadeManager.cancelAll()

    if (wasPlayingMusic) {
      this.saveClimateSnapshot()
      this.stopYouTubeAGC()
      const channel = this.getActiveChannel()
      if (channel.volumeController) {
        this.crossfadeManager.fadeChannel(channel.id, channel.volumeController, 0, duration, () => {
          if (this.activationSeq !== mySeq) return
          this.disposeChannel(channel)
        })
      } else {
        this.disposeChannel(channel)
      }
    } else {
      if (this.channelA) this.disposeChannel(this.channelA)
      if (this.channelB) this.disposeChannel(this.channelB)
    }

    this.currentClimate = climate
    this.currentTrackIndex = 0
    this.failedTrackIds.clear()
    this.trackSelector.reset()
    this.autoAdvancing = false
    this.pendingActiveChannelId = null
    this.engineState = 'ambient'

    this.updateStore({
      activeClimateId: climate.id,
      activeTrackId: null,
      isPlaying: true,
      isFadingToSilence: false,
    })

    const store = useAudioStore.getState()
    store.clearAllFadeAnimations()
    const startedAt = Date.now()
    const durationMs = duration * 1000
    if (wasPlayingMusic && previousClimateId && previousClimateId !== climate.id) {
      store.startFadeAnimation({
        climateId: previousClimateId,
        direction: 'out',
        durationMs,
        startedAt,
      })
    }
    store.startFadeAnimation({ climateId: climate.id, direction: 'in', durationMs, startedAt })
    // No crossfade callback to hang the cleanup off here, so clear on a timer.
    setTimeout(() => {
      if (this.activationSeq !== mySeq) return
      useAudioStore.getState().clearAllFadeAnimations()
    }, durationMs)

    this.ambient.startClimate(climate, duration)
  }

  async nextTrack(): Promise<void> {
    if (!this.currentClimate) return

    if (this.engineState === 'crossfading') {
      this.completePendingCrossfade()
    }

    if (this.engineState !== 'playing') return
    if (this.autoAdvancing || useAudioStore.getState().isTrackLoading) return
    ++this.activationSeq
    // Hold the guard for the load so a near-end poll tick can't start a second,
    // competing advance while this user-initiated skip is still loading.
    this.autoAdvancing = true
    this.updateStore({ isTrackLoading: true })
    try {
      await this.advanceToTrack(this.getNextTrackIndex())
    } finally {
      this.autoAdvancing = false
      this.updateStore({ isTrackLoading: false })
    }
  }

  // Crossfade to a specific track within the currently playing climate. Only
  // valid while playing — callers should route to activateClimate() when the
  // climate isn't the active one or is idle/fading-to-silence.
  async skipToTrack(trackId: string): Promise<void> {
    if (!this.currentClimate) return

    const sorted = this.sortedTracks(this.currentClimate)
    const trackIndex = sorted.findIndex((t) => t.id === trackId)
    if (trackIndex === -1) return

    if (this.engineState === 'crossfading') {
      this.completePendingCrossfade()
    }

    if (this.engineState !== 'playing') return
    if (this.autoAdvancing || useAudioStore.getState().isTrackLoading) return
    ++this.activationSeq
    this.autoAdvancing = true
    this.updateStore({ isTrackLoading: true })
    try {
      await this.advanceToTrack(trackIndex)
    } finally {
      this.autoAdvancing = false
      this.updateStore({ isTrackLoading: false })
    }
  }

  /** Keep the active playback snapshot aligned with edits made in the Climate editor. */
  syncClimate(climate: Climate): void {
    if (this.currentClimate?.id !== climate.id) return

    // A newly chosen order starts over rather than inheriting the last one's progress.
    if (this.currentClimate.playOrder !== climate.playOrder) this.trackSelector.reset()
    this.currentClimate = climate
    const activeTrackId = useAudioStore.getState().activeTrackId
    if (!activeTrackId) return

    const activeIndex = this.sortedTracks(climate).findIndex((track) => track.id === activeTrackId)
    if (activeIndex >= 0) {
      this.currentTrackIndex = activeIndex
    } else {
      this.currentTrackIndex = Math.min(
        this.currentTrackIndex,
        Math.max(0, climate.tracks.length - 1),
      )
    }
  }

  /**
   * Fading now would be undone when the load finishes and starts its crossfade,
   * so silence what is audible and let the pause take over from there.
   */
  private pauseOnceLoaded(): void {
    if (this.pauseWhenLoaded) return
    this.pauseWhenLoaded = true
    this.updateStore({ isFadingToSilence: true })
    this.ambient.fadeOut(FADE_TO_SILENCE_DURATION)
    this.fadeOutgoingWhileLoading(0, FADE_TO_SILENCE_DURATION)
  }

  private cancelPendingPause(): void {
    this.pauseWhenLoaded = false
    this.updateStore({ isFadingToSilence: false })
    this.ambient.fadeIn(FADE_IN_DURATION)
    this.fadeOutgoingWhileLoading(this.getVolume01(), FADE_IN_DURATION)
  }

  private applyPendingPause(): void {
    if (!this.pauseWhenLoaded) return
    this.pauseWhenLoaded = false
    this.startFadeToSilence()
  }

  /** The track still audible while its replacement loads, if there is one. */
  private fadeOutgoingWhileLoading(target: number, durationSec: number): void {
    if (this.engineState !== 'playing') return
    const { id, volumeController } = this.getActiveChannel()
    if (volumeController) {
      this.crossfadeManager.fadeChannel(id, volumeController, target, durationSec)
    }
  }

  fadeToSilence(): void {
    if (this.isActivationLoading || this.autoAdvancing) {
      this.pauseOnceLoaded()
      return
    }
    this.startFadeToSilence()
  }

  private startFadeToSilence(): void {
    if (this.engineState === 'ambient') {
      this.fadeAmbientOnlyToSilence()
      return
    }
    if (this.engineState !== 'playing' && this.engineState !== 'crossfading') return

    // Stopping mid-crossfade: the incoming channel becomes the active one, and the
    // outgoing one fades out from wherever its ramp had got to.
    let outgoing: Channel | null = null
    if (this.engineState === 'crossfading' && this.pendingActiveChannelId) {
      this.crossfadeManager.cancelAll()
      outgoing = this.getActiveChannel()
      this.activeChannelId = this.pendingActiveChannelId
      this.pendingActiveChannelId = null
      this.getActiveChannel().state = 'active'
    }

    this.ambient.fadeOut(FADE_TO_SILENCE_DURATION)
    this.stopYouTubeAGC()
    this.saveClimateSnapshot()
    this.engineState = 'fading-to-silence'
    this.updateStore({ isFadingToSilence: true })

    const activeClimateId = useAudioStore.getState().activeClimateId
    const store = useAudioStore.getState()
    store.clearAllFadeAnimations()
    if (activeClimateId) {
      store.startFadeAnimation({
        climateId: activeClimateId,
        direction: 'out',
        durationMs: FADE_TO_SILENCE_DURATION * 1000,
        startedAt: Date.now(),
      })
    }

    if (outgoing?.volumeController) {
      this.crossfadeManager.fadeChannel(
        outgoing.id,
        outgoing.volumeController,
        0,
        FADE_TO_SILENCE_DURATION,
      )
    }

    const channel = this.getActiveChannel()
    this.crossfadeManager.fadeChannel(
      channel.id,
      channel.volumeController!,
      0,
      FADE_TO_SILENCE_DURATION,
      () => {
        if (outgoing) this.disposeChannel(outgoing)
        channel.player?.pause()
        this.updateStore({ isPlaying: false, isFadingToSilence: false })
        useAudioStore.getState().clearAllFadeAnimations()
        this.scheduleSilenceRelease(channel)
      },
    )
  }

  private scheduleSilenceRelease(channel: Channel): void {
    this.cancelSilenceRelease()
    const player = channel.player
    // Local players are cheap to keep, and hold no YouTube iframes back.
    if (!(player instanceof YouTubePlayer)) return
    this.silenceReleaseTimer = setTimeout(() => {
      this.silenceReleaseTimer = null
      // Anything that moved on from this silence replaced or restarted the player.
      if (this.engineState !== 'fading-to-silence' || channel.player !== player) return
      const trackId = useAudioStore.getState().activeTrackId
      if (!trackId) return

      const released: ReleasedTrack = {
        trackId,
        positionSec: player.getCurrentTime(),
        durationSec: player.getDuration(),
      }
      this.disposeChannel(channel)
      this.releasedTrack = released
    }, SILENCE_RELEASE_MS)
  }

  private cancelSilenceRelease(): void {
    if (this.silenceReleaseTimer === null) return
    clearTimeout(this.silenceReleaseTimer)
    this.silenceReleaseTimer = null
  }

  /** Resume a silenced track whose player was released, from where it stood. */
  private async reloadReleasedTrack(climate: Climate, released: ReleasedTrack): Promise<void> {
    const sorted = this.sortedTracks(climate)
    if (sorted.length === 0) {
      this.goIdle()
      return
    }
    // The climate may have been edited meanwhile; syncClimate() keeps the index.
    const track = sorted[this.currentTrackIndex % sorted.length]
    const positionSec = track.id === released.trackId ? released.positionSec : 0

    const mySeq = ++this.activationSeq
    this.isActivationLoading = true
    this.ensureContext()
    this.updateStore({
      activeTrackId: track.id,
      isPlaying: true,
      isFadingToSilence: false,
      isTrackLoading: true,
    })
    this.ambient.fadeIn(FADE_IN_DURATION)

    const channel = this.getActiveChannel()
    const loaded = await this.loadAndPlayOnChannel(channel, track, positionSec, mySeq)
    if (this.activationSeq !== mySeq) return
    this.releasedTrack = null
    this.isActivationLoading = false
    this.updateStore({ isTrackLoading: false })
    if (!loaded) {
      await this.advanceToTrack(this.currentTrackIndex + 1)
      return
    }

    channel.state = 'active'
    this.engineState = 'playing'
    if (track.source === 'youtube') this.startYouTubeAGC(channel)
    this.fadeInActiveChannel(channel, climate.id)
    this.applyPendingPause()
  }

  private fadeInActiveChannel(channel: Channel, climateId: string): void {
    const store = useAudioStore.getState()
    store.clearAllFadeAnimations()
    store.startFadeAnimation({
      climateId,
      direction: 'in',
      durationMs: FADE_IN_DURATION * 1000,
      startedAt: Date.now(),
    })
    this.crossfadeManager.fadeChannel(
      channel.id,
      channel.volumeController!,
      this.getVolume01(),
      FADE_IN_DURATION,
    )
  }

  /**
   * Pause for an ambient-only scene. There is no music channel to ride the fade
   * out, so the ambient stack is faded and the store flipped on a timer.
   */
  private fadeAmbientOnlyToSilence(): void {
    const store = useAudioStore.getState()
    if (!store.isPlaying || store.isFadingToSilence) return

    const mySeq = this.activationSeq
    this.updateStore({ isFadingToSilence: true })

    store.clearAllFadeAnimations()
    if (store.activeClimateId) {
      store.startFadeAnimation({
        climateId: store.activeClimateId,
        direction: 'out',
        durationMs: FADE_TO_SILENCE_DURATION * 1000,
        startedAt: Date.now(),
      })
    }

    this.ambient.fadeOut(FADE_TO_SILENCE_DURATION)
    this.ambientPauseTimer = setTimeout(() => {
      this.ambientPauseTimer = null
      if (this.activationSeq !== mySeq) return
      this.updateStore({ isPlaying: false, isFadingToSilence: false })
      useAudioStore.getState().clearAllFadeAnimations()
    }, FADE_TO_SILENCE_DURATION * 1000)
  }

  resume(): void {
    if (this.pauseWhenLoaded) {
      this.cancelPendingPause()
      return
    }

    const store = useAudioStore.getState()
    if (!store.activeClimateId) return
    // Playing on its way to silence can still be brought back.
    if (store.isPlaying && !store.isFadingToSilence) return

    if (this.engineState === 'ambient') {
      // A fade-out in progress would otherwise still end by marking the scene stopped.
      if (this.ambientPauseTimer !== null) clearTimeout(this.ambientPauseTimer)
      this.ambientPauseTimer = null
      this.ensureContext()
      this.updateStore({ isPlaying: true, isFadingToSilence: false })
      store.clearAllFadeAnimations()
      store.startFadeAnimation({
        climateId: store.activeClimateId,
        direction: 'in',
        durationMs: FADE_IN_DURATION * 1000,
        startedAt: Date.now(),
      })
      this.ambient.fadeIn(FADE_IN_DURATION)
      return
    }

    this.cancelSilenceRelease()
    if (this.releasedTrack && this.currentClimate) {
      void this.reloadReleasedTrack(this.currentClimate, this.releasedTrack)
      return
    }

    const channel = this.getActiveChannel()
    if (!channel.player) return

    // Paused mid-crossfade, then resumed before silence: the track being left
    // behind would otherwise keep running unheard.
    const other = this.getChannel(this.getInactiveChannelId())
    if (other.player) {
      this.crossfadeManager.cancelFade(other.id)
      this.disposeChannel(other)
    }

    this.ensureContext()
    channel.player.play()
    this.engineState = 'playing'
    this.ambient.fadeIn(FADE_IN_DURATION)

    this.updateStore({ isPlaying: true, isFadingToSilence: false })
    this.fadeInActiveChannel(channel, store.activeClimateId)
  }

  setVolume(volume: number): void {
    if (this.engineState === 'playing') {
      const channel = this.getActiveChannel()
      if (channel.volumeController) {
        this.crossfadeManager.setImmediate(channel.volumeController, volume / 100)
      }
    }
  }

  getNormalizationInfo(): NormalizationInfo {
    const none: NormalizationInfo = {
      type: 'none',
      gainDb: 0,
      compressorReductionDb: 0,
      analyser: null,
    }
    // Nothing is graphed through a music channel in either state.
    if (this.engineState === 'idle' || this.engineState === 'ambient') return none

    // During crossfade, prefer the incoming channel
    const channelId = this.pendingActiveChannelId ?? this.activeChannelId

    // Check for local file normalization chain
    const chain = this.channelNormChains.get(channelId)
    if (chain) {
      const linearGain = chain.getNormalizationGainValue()
      const gainDb = linearGain > 0 ? 20 * Math.log10(linearGain) : -Infinity
      return {
        type: 'lufs',
        gainDb,
        compressorReductionDb: chain.getCompressorReduction(),
        analyser: chain.getAnalyser(),
      }
    }

    // Check for YouTube AGC
    if (this.youtubeAGC.isActive()) {
      const linearGain = this.youtubeAGC.getCurrentGain()
      const gainDb = linearGain > 0 ? 20 * Math.log10(linearGain) : -Infinity
      return { type: 'agc', gainDb, compressorReductionDb: 0, analyser: null }
    }

    return none
  }

  /**
   * Read-only playback position for the Now Playing progress indicator.
   *
   * Returns null whenever no music channel is live — idle, or an ambience-only
   * climate whose loop has no natural end — so the UI hides the indicator
   * instead of drawing a fake 0%.
   */
  getPlaybackProgress(): PlaybackProgress | null {
    // Nothing is graphed through a music channel in either state.
    if (this.engineState === 'idle' || this.engineState === 'ambient') return null

    // Released while silent, or reloading from there: hold the position.
    if (this.releasedTrack) {
      const { positionSec, durationSec } = this.releasedTrack
      return { positionSec, durationSec }
    }

    // During a crossfade the incoming channel is the one the UI already labels
    // as the active track, so prefer it — same rule as getNormalizationInfo().
    const channelId = this.pendingActiveChannelId ?? this.activeChannelId
    // Read the field directly rather than via getChannel(), whose non-null
    // assertions do not hold once dispose() has nulled the channels.
    const channel = channelId === 'A' ? this.channelA : this.channelB
    const player = channel?.player
    if (!player) return null

    const rawDuration = player.getDuration()
    const durationSec =
      rawDuration !== undefined && Number.isFinite(rawDuration) && rawDuration > 0
        ? rawDuration
        : undefined

    const rawPosition = player.getCurrentTime()
    const positionSec = Number.isFinite(rawPosition) && rawPosition > 0 ? rawPosition : 0

    return { positionSec, durationSec }
  }

  dispose(): void {
    this.ambient.dispose()
    SoundboardEngine.getInstance().dispose()
    this.youtubeAGC.dispose()
    this.cancelSilenceRelease()
    this.cancelActiveLufs()
    this.stopPositionMonitor()
    this.autoAdvancing = false
    this.pauseWhenLoaded = false
    this.crossfadeManager.cancelAll()
    if (this.channelA) this.disposeChannel(this.channelA)
    if (this.channelB) this.disposeChannel(this.channelB)
    this.volumeUnsub?.()
    closeAudioContext()
    this.audioContext = null
    this.channelA = null
    this.channelB = null
    this.engineState = 'idle'
    this.isActivationLoading = false

    this.failedTrackIds.clear()
    this.trackSelector.reset()
    this.climateSnapshots.clear()
    useAudioStore.getState().setIsTrackLoading(false)
    AudioEngine.instance = null
  }
}
