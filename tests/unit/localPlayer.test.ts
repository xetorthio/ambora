import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Track } from '../../src/shared/types'
import { LocalPlayer } from '../../src/renderer/src/audio/LocalPlayer'

class FakeAudio extends EventTarget {
  crossOrigin: string | null = null
  crossOriginAtLoad: string | null = null
  src = ''
  error = null

  load(): void {
    this.crossOriginAtLoad = this.crossOrigin
    this.dispatchEvent(new Event('canplaythrough'))
  }
}

describe('LocalPlayer', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads with CORS, or Web Audio would output silence', async () => {
    const audio = new FakeAudio()
    vi.stubGlobal(
      'Audio',
      vi.fn(function () {
        return audio
      }),
    )
    vi.stubGlobal('window', { api: { registerAudioPath: vi.fn().mockResolvedValue('token') } })
    const source = {}
    const context = {
      createMediaElementSource: vi.fn(() => source),
    } as unknown as AudioContext
    const track: Track = {
      id: 't',
      title: 'Tavern',
      source: 'local',
      localFilePath: '/music/tavern.mp3',
      order: 0,
    }

    const player = new LocalPlayer(context)
    await player.load(track)

    expect(audio.crossOriginAtLoad).toBe('anonymous')
    expect(player.getMediaSource()).toBe(source)
  })
})
