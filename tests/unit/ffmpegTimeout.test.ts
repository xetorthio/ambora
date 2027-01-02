import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill = vi.fn((signal: string) => {
    this.emit('close', null, signal)
    return true
  })
}

const { children } = vi.hoisted(() => ({ children: [] as unknown[] }))

vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = new FakeChild()
    children.push(child)
    return child
  },
}))
vi.mock('../../src/main/ffmpegPaths', () => ({ getFfmpegPath: () => '/ffmpeg' }))

import { probeAudioFile } from '../../src/main/audioProbe'
import { analyzeLufs, cancelLufs } from '../../src/main/lufsAnalyze'
import { LUFS_TIMEOUT_MS, PROBE_TIMEOUT_MS } from '../../src/shared/audioTools'

beforeEach(() => {
  children.length = 0
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

describe('ffmpeg that never finishes', () => {
  it('is stopped while probing a file', async () => {
    const result = probeAudioFile('/song.mp3')
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
    expect(await result).toEqual({
      ok: false,
      reason: 'Could not probe audio file: ffmpeg took too long to read it',
    })
    expect((children[0] as FakeChild).kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('is stopped while measuring loudness, and the next file still runs', async () => {
    const stuck = analyzeLufs('/stuck.mp3', 'a')
    const next = analyzeLufs('/next.mp3', 'b')
    expect(children).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(LUFS_TIMEOUT_MS)
    const result = await stuck
    expect(result).toMatchObject({ ok: false })
    expect(result).not.toHaveProperty('cancelled')
    expect(children).toHaveLength(2)

    cancelLufs('b')
    expect(await next).toMatchObject({ cancelled: true })
  })
})
