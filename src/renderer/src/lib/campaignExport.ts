import type {
  AmbientClip,
  AmbientLayer,
  Campaign,
  Climate,
  SoundboardSound,
  Track,
  TrackPlayOrder,
} from '@/lib/types'
import type {
  AmboraExportFile,
  ExportedAmbientClip,
  ExportedAmbientLayer,
  ExportedCampaign,
  ExportedClimate,
  ExportedTrack,
  ExportedSoundboardSound,
} from '../../../shared/exportTypes'
import { AMBORA_FILE_VERSION } from '../../../shared/exportTypes'
import { AMBIENT_DEFAULTS, DEFAULTS, SOUNDBOARD_DEFAULTS } from '@/lib/constants'
import { clampPitchVariation } from '@/audio/playbackVariation'
import { normalizeRemoteLabel } from '../../../shared/remoteLabel'

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback
}

function clampVolume(value: unknown, fallback: number): number {
  return clampNumber(value, 0, 100, fallback)
}

function clampDelay(value: unknown, fallback: number): number {
  return clampNumber(
    value,
    AMBIENT_DEFAULTS.minDelayBound,
    AMBIENT_DEFAULTS.maxDelayBound,
    fallback,
  )
}

/** The ID becomes part of an embed URL, so nothing that could alter the path. */
const YOUTUBE_ID_RE = /^[\w-]{1,64}$/

function normalizePlayOrder(value: unknown): TrackPlayOrder | undefined {
  return value === 'shuffle' ||
    value === 'random' ||
    value === 'sequential' ||
    value === 'sequential-then-shuffle'
    ? value
    : undefined
}

function normalizeShortcutKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.toLocaleLowerCase()
  return /^\p{L}$/u.test(key) ? key : undefined
}

function exportTrack(track: Track): ExportedTrack {
  const exported: ExportedTrack = {
    title: track.title,
    source: track.source,
    order: track.order,
  }
  if (track.youtubeVideoId) exported.youtubeVideoId = track.youtubeVideoId
  if (track.youtubeUrl) exported.youtubeUrl = track.youtubeUrl
  if (track.duration !== undefined) exported.duration = track.duration
  return exported
}

function exportAmbientLayer(layer: AmbientLayer): ExportedAmbientLayer {
  return {
    name: layer.name,
    mode: layer.mode,
    enabled: layer.enabled,
    volume: layer.volume,
    pitchVariation: clampPitchVariation(layer.pitchVariation),
    clipOrder: layer.clipOrder,
    minDelaySec: layer.minDelaySec,
    maxDelaySec: layer.maxDelaySec,
    order: layer.order,
    // Titles only — the paths are machine-specific. The importing GM re-points
    // each clip at their own copy of the file.
    clips: layer.clips.map((clip) => {
      const exported: ExportedAmbientClip = { title: clip.title, order: clip.order }
      if (clip.duration !== undefined) exported.duration = clip.duration
      return exported
    }),
  }
}

function exportClimate(climate: Climate): ExportedClimate {
  const exported: ExportedClimate = {
    name: climate.name,
    color: climate.color,
    icon: climate.icon,
    order: climate.order,
    crossfadeDuration: climate.crossfadeDuration,
    tracks: climate.tracks.map(exportTrack),
  }
  if (climate.remoteLabel) exported.remoteLabel = climate.remoteLabel
  if (climate.playOrder) exported.playOrder = climate.playOrder
  const layers = climate.ambientLayers ?? []
  if (layers.length > 0) {
    exported.ambientLayers = layers.map(exportAmbientLayer)
  }
  return exported
}

function exportCampaign(campaign: Campaign): ExportedCampaign {
  const exported: ExportedCampaign = {
    name: campaign.name,
    climates: campaign.climates.map(exportClimate),
  }
  if (campaign.description) exported.description = campaign.description
  if (campaign.soundboard?.length) {
    exported.soundboard = campaign.soundboard.map((sound): ExportedSoundboardSound => {
      const result: ExportedSoundboardSound = {
        name: sound.name,
        volume: sound.volume,
        playbackMode: sound.playbackMode,
        order: sound.order,
      }
      if (sound.shortcutKey) result.shortcutKey = sound.shortcutKey
      if (sound.icon) result.icon = sound.icon
      if (sound.iconColor) result.iconColor = sound.iconColor
      result.pitchVariation = clampPitchVariation(sound.pitchVariation)
      if (sound.duration !== undefined) result.duration = sound.duration
      return result
    })
  }
  return exported
}

export function serializeCampaignForExport(campaign: Campaign, appVersion: string): string {
  const file: AmboraExportFile = {
    ambora: {
      version: AMBORA_FILE_VERSION,
      exportedAt: new Date().toISOString(),
      appVersion,
    },
    campaign: exportCampaign(campaign),
  }
  return JSON.stringify(file, null, 2)
}

interface ImportSuccess {
  success: true
  campaign: Campaign
  warnings: string[]
}

interface ImportFailure {
  success: false
  error: string
}

export type ImportResult = ImportSuccess | ImportFailure

export function deserializeCampaignFromImport(raw: string): ImportResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { success: false, error: 'Invalid JSON file' }
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return { success: false, error: 'Invalid file format' }
  }

  const file = parsed as Record<string, unknown>

  // Validate envelope
  if (typeof file.ambora !== 'object' || file.ambora === null) {
    return { success: false, error: 'Not an Ambora export file (missing envelope)' }
  }

  const envelope = file.ambora as Record<string, unknown>
  if (typeof envelope.version !== 'number') {
    return { success: false, error: 'Not an Ambora export file (missing version)' }
  }

  if (envelope.version > AMBORA_FILE_VERSION) {
    return {
      success: false,
      error: `This file was created with a newer version of Ambora (v${String(envelope.version)}). Please update the app to import it.`,
    }
  }

  // Validate campaign data
  if (typeof file.campaign !== 'object' || file.campaign === null) {
    return { success: false, error: 'Invalid file: missing campaign data' }
  }

  const exported = file.campaign as Record<string, unknown>
  if (typeof exported.name !== 'string' || !exported.name.trim()) {
    return { success: false, error: 'Invalid file: campaign has no name' }
  }

  const warnings: string[] = []
  const importedShortcutKeys = new Set<string>()
  let discardedShortcutCount = 0
  const timestamp = new Date().toISOString()
  const climates: Climate[] = []

  if (Array.isArray(exported.climates)) {
    for (const rawClimate of exported.climates) {
      const cl = rawClimate as Record<string, unknown>
      let localTrackCount = 0
      const tracks: Track[] = []

      if (Array.isArray(cl.tracks)) {
        for (const rawTrack of cl.tracks) {
          const t = rawTrack as Record<string, unknown>
          const track: Track = {
            id: crypto.randomUUID(),
            title: typeof t.title === 'string' ? t.title : 'Untitled Track',
            source: t.source === 'youtube' ? 'youtube' : 'local',
            order: typeof t.order === 'number' ? t.order : tracks.length,
          }
          if (typeof t.youtubeVideoId === 'string' && YOUTUBE_ID_RE.test(t.youtubeVideoId)) {
            track.youtubeVideoId = t.youtubeVideoId
          }
          if (t.youtubeUrl) track.youtubeUrl = String(t.youtubeUrl)
          if (typeof t.duration === 'number') track.duration = t.duration

          if (track.source === 'local') localTrackCount++

          tracks.push(track)
        }
      }

      if (localTrackCount > 0) {
        warnings.push(
          `Climate "${String(cl.name)}" has ${String(localTrackCount)} local track${localTrackCount > 1 ? 's' : ''} that cannot be imported (file paths are not portable)`,
        )
      }

      const ambientLayers: AmbientLayer[] = []
      let ambientClipCount = 0

      if (Array.isArray(cl.ambientLayers)) {
        for (const rawLayer of cl.ambientLayers) {
          const l = rawLayer as Record<string, unknown>
          const clips: AmbientClip[] = []

          if (Array.isArray(l.clips)) {
            for (const rawClip of l.clips) {
              const c = rawClip as Record<string, unknown>
              const clip: AmbientClip = {
                id: crypto.randomUUID(),
                title: typeof c.title === 'string' ? c.title : 'Untitled Clip',
                // Placeholder: the file lives on the exporting machine. The clip
                // is kept so the layer's shape survives and the UI can show the
                // GM exactly which files to re-point.
                localFilePath: '',
                order: typeof c.order === 'number' ? c.order : clips.length,
              }
              if (typeof c.duration === 'number') clip.duration = c.duration
              clips.push(clip)
            }
          }
          ambientClipCount += clips.length

          ambientLayers.push({
            id: crypto.randomUUID(),
            name: typeof l.name === 'string' ? l.name : 'Untitled Layer',
            mode: l.mode === 'random' || l.mode === 'oneshot' ? l.mode : 'loop',
            enabled: typeof l.enabled === 'boolean' ? l.enabled : true,
            volume: clampVolume(l.volume, AMBIENT_DEFAULTS.volume),
            pitchVariation: clampPitchVariation(
              typeof l.pitchVariation === 'number' ? l.pitchVariation : undefined,
            ),
            clips,
            clipOrder:
              l.clipOrder === 'random' || l.clipOrder === 'sequential' ? l.clipOrder : 'shuffle',
            minDelaySec: clampDelay(l.minDelaySec, AMBIENT_DEFAULTS.minDelaySec),
            maxDelaySec: clampDelay(l.maxDelaySec, AMBIENT_DEFAULTS.maxDelaySec),
            order: typeof l.order === 'number' ? l.order : ambientLayers.length,
          })
        }
      }

      if (ambientClipCount > 0) {
        warnings.push(
          `Climate "${String(cl.name)}" has ${String(ambientClipCount)} ambient clip${ambientClipCount > 1 ? 's' : ''} whose audio files must be re-added (file paths are not portable)`,
        )
      }

      const playOrder = normalizePlayOrder(cl.playOrder)

      climates.push({
        id: crypto.randomUUID(),
        name: typeof cl.name === 'string' ? cl.name : 'Untitled Climate',
        ...(typeof cl.remoteLabel === 'string' && cl.remoteLabel.trim()
          ? { remoteLabel: normalizeRemoteLabel(cl.remoteLabel) }
          : {}),
        color: typeof cl.color === 'string' ? cl.color : '#7B93F5',
        icon: typeof cl.icon === 'string' ? cl.icon : 'Swords',
        order: typeof cl.order === 'number' ? cl.order : climates.length,
        crossfadeDuration: clampNumber(
          cl.crossfadeDuration,
          DEFAULTS.minCrossfade,
          DEFAULTS.maxCrossfade,
          DEFAULTS.crossfadeDuration,
        ),
        ...(playOrder ? { playOrder } : {}),
        tracks,
        ...(ambientLayers.length > 0 ? { ambientLayers } : {}),
      })
    }
  }

  const campaign: Campaign = {
    id: crypto.randomUUID(),
    name: exported.name as string,
    description:
      typeof exported.description === 'string' && exported.description.trim()
        ? exported.description
        : undefined,
    climates,
    soundboard: Array.isArray(exported.soundboard)
      ? exported.soundboard.map((rawSound, order): SoundboardSound => {
          const sound = rawSound as Record<string, unknown>
          const normalizedShortcut = normalizeShortcutKey(sound.shortcutKey)
          const shortcutKey =
            normalizedShortcut && !importedShortcutKeys.has(normalizedShortcut)
              ? normalizedShortcut
              : undefined
          if (sound.shortcutKey !== undefined && shortcutKey === undefined) {
            discardedShortcutCount++
          }
          if (shortcutKey) importedShortcutKeys.add(shortcutKey)
          return {
            id: crypto.randomUUID(),
            name: typeof sound.name === 'string' ? sound.name : 'Untitled Sound',
            // Paths are machine-specific. Keep the row and its assignment so
            // the user can see what needs to be re-added on this computer.
            localFilePath: '',
            volume: clampVolume(sound.volume, SOUNDBOARD_DEFAULTS.volume),
            shortcutKey,
            icon: typeof sound.icon === 'string' ? sound.icon : undefined,
            iconColor: typeof sound.iconColor === 'string' ? sound.iconColor : undefined,
            playbackMode:
              sound.playbackMode === 'ignore' ||
              sound.playbackMode === 'stop' ||
              sound.playbackMode === 'multiple' ||
              sound.playbackMode === 'loop'
                ? sound.playbackMode
                : 'restart',
            pitchVariation: clampPitchVariation(
              typeof sound.pitchVariation === 'number' ? sound.pitchVariation : undefined,
            ),
            duration: typeof sound.duration === 'number' ? sound.duration : undefined,
            order: typeof sound.order === 'number' ? sound.order : order,
          }
        })
      : undefined,
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  if (campaign.soundboard?.length) {
    warnings.push(
      `This campaign has ${String(campaign.soundboard.length)} soundboard audio file${campaign.soundboard.length > 1 ? 's' : ''} that must be re-added (file paths are not portable)`,
    )
  }
  if (discardedShortcutCount > 0) {
    warnings.push(
      `${String(discardedShortcutCount)} invalid or duplicate soundboard shortcut${discardedShortcutCount > 1 ? 's were' : ' was'} removed`,
    )
  }

  return { success: true, campaign, warnings }
}
