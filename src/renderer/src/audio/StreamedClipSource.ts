/**
 * Plays a long ambient clip straight from disk instead of from a decoded
 * AudioBuffer, which costs about 1.3 GB per stereo hour.
 *
 * It mirrors the parts of AudioBufferSourceNode the ambient engine uses —
 * connect, start, stop, `ended` — so a layer treats both kinds of clip alike.
 *
 * A media element's own `loop` leaves an audible gap, so a looping clip uses two
 * elements on the same file: near the end the second one starts from the top and
 * the two crossfade, then they swap roles.
 */

/** Overlap between the end of a streamed loop and its next pass. */
export const LOOP_CROSSFADE_SEC = 2
/** Head start for the incoming element, whose play() is not instant. */
const LOOP_LEAD_SEC = 1
/** Avoids a click when the incoming pass is late and there is no overlap left. */
const MIN_CROSSFADE_SEC = 0.05
const CURVE_POINTS = 65
const METADATA_TIMEOUT_MS = 30_000

/** A clip that is played from `url` rather than from memory. */
export interface StreamedClip {
  url: string
  duration: number
}

interface StreamedClipOptions {
  loop: boolean
  playbackRate: number
  onError: (detail: string) => void
}

interface Deck {
  audio: HTMLAudioElement
  node: MediaElementAudioSourceNode
  gain: GainNode
}

function createAudio(): HTMLAudioElement {
  const audio = new Audio()
  // `local-audio:` is cross-origin; without a CORS load the graph gets silence.
  audio.crossOrigin = 'anonymous'
  return audio
}

function releaseAudio(audio: HTMLAudioElement): void {
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

function describeError(audio: HTMLAudioElement): string {
  return audio.error?.message || `Audio error (code ${String(audio.error?.code ?? '?')})`
}

/** Equal power, so the level holds steady while two unrelated passages overlap. */
function fadeCurve(direction: 'in' | 'out'): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(CURVE_POINTS)
  for (let i = 0; i < CURVE_POINTS; i++) {
    const angle = (i / (CURVE_POINTS - 1)) * (Math.PI / 2)
    curve[i] = direction === 'in' ? Math.sin(angle) : Math.cos(angle)
  }
  return curve
}

/**
 * Reads a file's length from its headers, without decoding it. Resolves with
 * undefined when the file plays but does not declare a length.
 */
export function readStreamDuration(url: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const audio = createAudio()
    audio.preload = 'metadata'
    let settled = false
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish()
      releaseAudio(audio)
    }
    const timer = setTimeout(
      () => settle(() => reject(new Error('Audio load timed out'))),
      METADATA_TIMEOUT_MS,
    )
    audio.addEventListener('loadedmetadata', () => {
      settle(() => resolve(Number.isFinite(audio.duration) ? audio.duration : undefined))
    })
    audio.addEventListener('error', () => {
      settle(() => reject(new Error(describeError(audio))))
    })
    audio.src = url
  })
}

export class StreamedClipSource extends EventTarget {
  private readonly output: GainNode
  private active: Deck
  /** The other element of a looping clip; null when it plays only once. */
  private idle: Deck | null
  private handingOver = false
  private finished = false
  private handoverTimer: ReturnType<typeof setTimeout> | null = null
  private rewindTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly ctx: AudioContext,
    private readonly clip: StreamedClip,
    private readonly options: StreamedClipOptions,
  ) {
    super()
    this.output = ctx.createGain()
    this.active = this.createDeck(1)
    this.idle = options.loop ? this.createDeck(0) : null
  }

  connect(destination: AudioNode): void {
    this.output.connect(destination)
  }

  disconnect(): void {
    this.output.disconnect()
  }

  start(): void {
    this.play(this.active)
  }

  stop(): void {
    this.finish()
  }

  private createDeck(level: number): Deck {
    const audio = createAudio()
    audio.preload = 'auto'
    // Shift pitch along with speed, as an AudioBufferSourceNode does.
    audio.preservesPitch = false
    // Loading a source resets playbackRate to the default, so set both.
    audio.defaultPlaybackRate = this.options.playbackRate
    audio.playbackRate = this.options.playbackRate

    const node = this.ctx.createMediaElementSource(audio)
    const gain = this.ctx.createGain()
    gain.gain.value = level
    node.connect(gain)
    gain.connect(this.output)

    const deck: Deck = { audio, node, gain }
    audio.addEventListener('playing', () => this.onPlaying(deck))
    audio.addEventListener('ended', () => this.onEnded(deck))
    audio.addEventListener('error', () => this.onError(deck))
    audio.src = this.clip.url
    return deck
  }

  private play(deck: Deck): void {
    // Failures surface through the element's `error` event; the promise also
    // rejects on a harmless pause() before playback began.
    deck.audio.play().catch(() => undefined)
  }

  private onPlaying(deck: Deck): void {
    if (this.finished) return
    if (deck === this.active) this.armHandover()
    else if (this.handingOver) this.completeHandover()
  }

  private onEnded(deck: Deck): void {
    if (this.finished || deck !== this.active) return
    if (!this.idle) {
      this.finish()
    } else if (this.handingOver) {
      // The next pass is late. If it has failed, there is nothing to wait for.
      if (this.idle.audio.error) this.fail(this.idle)
    } else {
      // The file is shorter than it declared.
      this.beginHandover()
    }
  }

  private onError(deck: Deck): void {
    if (this.finished) return
    // A broken next pass must not cut the current one short: onEnded reports it.
    if (deck === this.active || this.active.audio.ended) this.fail(deck)
  }

  /** Seconds of real time left in the current pass. */
  private remainingSec(): number {
    const { audio } = this.active
    const duration = Number.isFinite(audio.duration) ? audio.duration : this.clip.duration
    return Math.max(0, (duration - audio.currentTime) / this.options.playbackRate)
  }

  /** Re-measures when the timer fires, so a stalled read cannot loop early. */
  private armHandover(): void {
    if (!this.idle || this.handingOver) return
    this.clearHandoverTimer()
    const waitSec = this.remainingSec() - LOOP_CROSSFADE_SEC - LOOP_LEAD_SEC
    if (waitSec <= 0) {
      this.beginHandover()
      return
    }
    this.handoverTimer = setTimeout(() => this.armHandover(), Math.max(50, waitSec * 1000))
  }

  private beginHandover(): void {
    if (!this.idle) return
    this.clearHandoverTimer()
    this.handingOver = true
    if (this.idle.audio.error) this.idle.audio.load()
    this.play(this.idle)
  }

  private completeHandover(): void {
    if (!this.idle) return
    const outgoing = this.active
    const incoming = this.idle
    const fadeSec = Math.max(MIN_CROSSFADE_SEC, Math.min(LOOP_CROSSFADE_SEC, this.remainingSec()))

    this.active = incoming
    this.idle = outgoing
    this.handingOver = false
    this.fade(incoming, 'in', fadeSec)
    this.fade(outgoing, 'out', fadeSec)

    this.rewindTimer = setTimeout(
      () => {
        outgoing.audio.pause()
        outgoing.audio.currentTime = 0
      },
      fadeSec * 1000 + 50,
    )
    this.armHandover()
  }

  private fade(deck: Deck, direction: 'in' | 'out', durationSec: number): void {
    const now = this.ctx.currentTime
    deck.gain.gain.cancelScheduledValues(now)
    deck.gain.gain.setValueCurveAtTime(fadeCurve(direction), now, durationSec)
  }

  private fail(deck: Deck): void {
    this.options.onError(describeError(deck.audio))
    this.finish()
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    this.clearHandoverTimer()
    if (this.rewindTimer !== null) clearTimeout(this.rewindTimer)
    for (const deck of [this.active, this.idle]) {
      if (!deck) continue
      releaseAudio(deck.audio)
      deck.node.disconnect()
      deck.gain.disconnect()
    }
    // Asynchronous, as with AudioBufferSourceNode: callers finish their own
    // bookkeeping after stop() before hearing about it.
    queueMicrotask(() => this.dispatchEvent(new Event('ended')))
  }

  private clearHandoverTimer(): void {
    if (this.handoverTimer !== null) clearTimeout(this.handoverTimer)
    this.handoverTimer = null
  }
}
