/**
 * Map domain campaigns to the sanitized phone-remote projection.
 *
 * Never include filesystem paths, media tokens, or other machine-local metadata.
 */

import type {
  AmbientLayer,
  Campaign,
  Climate,
  PlaybackState,
  RemoteAmbientLayer,
  RemoteCampaign,
  RemoteClimate,
  RemoteFullState,
  RemoteTrack,
  RemoteSoundboardSound,
  SoundboardSound,
  Track,
} from './types'
import type { Language } from './preferences'
import { resolveRemoteLabel } from './remoteLabel'

function toRemoteSound(
  sound: SoundboardSound,
  unavailableIds: ReadonlySet<string>,
): RemoteSoundboardSound {
  return {
    id: sound.id,
    name: sound.name,
    shortcutKey: sound.shortcutKey,
    icon: sound.icon,
    iconColor: sound.iconColor,
    volume: sound.volume,
    order: sound.order,
    ...(unavailableIds.has(sound.id) ? { unavailable: true } : {}),
  }
}

function toRemoteTrack(track: Track): RemoteTrack {
  return {
    id: track.id,
    title: track.title,
    order: track.order,
  }
}

function toRemoteAmbientLayer(layer: AmbientLayer): RemoteAmbientLayer {
  return {
    id: layer.id,
    name: layer.name,
    mode: layer.mode,
    enabled: layer.enabled,
    volume: layer.volume,
    order: layer.order,
  }
}

function toRemoteClimate(climate: Climate): RemoteClimate {
  const remote: RemoteClimate = {
    id: climate.id,
    name: climate.name,
    remoteLabel: resolveRemoteLabel(climate.name, climate.remoteLabel),
    color: climate.color,
    icon: climate.icon,
    order: climate.order,
    tracks: climate.tracks.map(toRemoteTrack),
  }
  if (climate.playOrder) remote.hasOwnPlayOrder = true
  if (climate.ambientLayers && climate.ambientLayers.length > 0) {
    remote.ambientLayers = climate.ambientLayers.map(toRemoteAmbientLayer)
  }
  return remote
}

export function toRemoteCampaign(
  campaign: Campaign,
  unavailableIds: ReadonlySet<string> = new Set(),
): RemoteCampaign {
  const remote: RemoteCampaign = {
    id: campaign.id,
    name: campaign.name,
    climates: campaign.climates.map(toRemoteClimate),
  }
  if (campaign.soundboard?.length) {
    remote.soundboard = campaign.soundboard.map((sound) => toRemoteSound(sound, unavailableIds))
  }
  return remote
}

export function toRemoteCampaigns(
  campaigns: Campaign[],
  unavailableIds: ReadonlySet<string> = new Set(),
): RemoteCampaign[] {
  return campaigns.map((campaign) => toRemoteCampaign(campaign, unavailableIds))
}

export function toRemoteFullState(state: {
  language: Language
  campaigns: Campaign[]
  activeCampaignId: string | null
  playback: PlaybackState
  unavailableIds?: ReadonlySet<string>
}): RemoteFullState {
  return {
    language: state.language,
    campaigns: toRemoteCampaigns(state.campaigns, state.unavailableIds),
    activeCampaignId: state.activeCampaignId,
    playback: state.playback,
  }
}

/** True if a JSON value still looks like it contains absolute local paths. */
export function remotePayloadContainsPaths(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') {
    if (/^\/(?:Users|home|tmp|var|private)\//.test(value)) return true
    if (/^[A-Za-z]:[\\/]/.test(value)) return true
    return false
  }
  if (Array.isArray(value)) {
    return value.some(remotePayloadContainsPaths)
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'localFilePath') return true
      if (remotePayloadContainsPaths(child)) return true
    }
  }
  return false
}
