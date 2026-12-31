# Remote Protocol

The phone remote is a web page that talks to Ambora over a WebSocket. Anything on
the same network can speak the same protocol: a MIDI or OSC bridge, a Stream Deck
plugin, a script.

Ambora has no MIDI or OSC support built in. A bridge is a separate program that
connects like a phone does.

The message types are defined in `src/shared/types.ts` (`RemoteCommand` and
`RemoteStateMessage`) and validated in `src/shared/remoteCommand.ts`. The protocol
has no version number yet, so check the changelog when updating Ambora.

## Connect

The address under the QR code looks like `http://192.168.1.20:3000/#k7m2p9x4qa`.
The part after `#` is the pairing key. Open the WebSocket with it as a query
parameter:

```
ws://192.168.1.20:3000/?key=k7m2p9x4qa
```

- The key stays the same between launches. It changes only when someone creates a
  new code on the desktop. Treat it like a password.
- The port is 3000, or the next free one up to 3009.
- A missing or outdated key closes the socket with code **4401**. Reconnecting
  won't help until you have the new key. Any other close is worth retrying.
- Address the computer by IP, `localhost`, or a `.local` name.
- A client that sends an `Origin` header must send the address it connects to. A
  program that isn't a browser can leave it out.

Messages are JSON text frames of up to 64 KB, shaped `{ "type": …, "payload": … }`.

## Commands

Ambora doesn't reply to commands. A malformed or unknown one is ignored, and the
result of a valid one arrives as a [state message](#state-messages). Ids come from
the `full-state` message. Volumes are numbers from 0 to 100, and values outside
that range are clamped.

### Playback

| Type               | Payload         | Effect                                                                                           |
| ------------------ | --------------- | ------------------------------------------------------------------------------------------------ |
| `activate-climate` | `{ climateId }` | Crossfade to a climate in the open campaign. Resumes it if it is the one paused                  |
| `stop-climate`     | `{ climateId }` | Fade to silence, only if that climate is the active one                                          |
| `play`             |                 | Resume the paused climate. Does nothing if it is playing, or if none has been chosen             |
| `pause`            |                 | Fade to silence over 3 seconds. Does nothing if already silent                                   |
| `play-pause`       |                 | Switch between the two. Prefer `play` and `pause`, which are safe to send twice                  |
| `skip-track`       |                 | Crossfade to the climate's next track                                                            |
| `toggle-shuffle`   |                 | Turn shuffle on or off. No effect on a climate with `hasOwnPlayOrder: true` in the campaign data |
| `set-volume`       | `{ volume }`    | Set the master volume                                                                            |

Pausing silences the climate's music and ambient layers together. Soundboard sounds
keep playing.

### Ambient layers

These act on the active climate. Changes last until the climate is activated again,
and never alter the campaign.

| Type                | Payload                | Effect                        |
| ------------------- | ---------------------- | ----------------------------- |
| `set-layer-enabled` | `{ layerId, enabled }` | Turn a layer on or off        |
| `set-layer-volume`  | `{ layerId, volume }`  | Set a layer's volume          |
| `trigger-layer`     | `{ layerId }`          | Play a layer in one-shot mode |

### Soundboard

| Type                 | Payload               | Effect                                                                          |
| -------------------- | --------------------- | ------------------------------------------------------------------------------- |
| `trigger-soundboard` | `{ soundId }`         | Same as tapping the pad. What a second trigger does depends on the sound's mode |
| `stop-sound`         | `{ soundId }`         | Stop every playing instance of a sound. Loops fade out                          |
| `set-sound-volume`   | `{ soundId, volume }` | Set a sound's volume, including while it plays                                  |

`set-sound-volume` lasts until Ambora closes or someone moves that sound's volume on
the desktop. It doesn't alter the campaign.

## State messages

| Type                  | Sent                                                              | Payload                                                       |
| --------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------- |
| `full-state`          | On connecting, and when the open campaign or the language changes | `{ campaigns, activeCampaignId, playback, language }`         |
| `playback-update`     | When anything in `playback` changes                               | The whole `playback` object                                   |
| `campaigns-update`    | When a campaign is edited                                         | `{ campaigns }`                                               |
| `soundboard-activity` | When a sound starts or stops, wherever it was triggered           | `{ soundId, playing, voiceCount, startedAtMs?, durationMs? }` |

Sounds already playing when you connect are not reported until they change.

`language` is the desktop's language code: `en`, `es` or `it`.

`playback` holds:

| Field               | Meaning                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `activeCampaignId`  | The open campaign, or `null`                                                             |
| `activeClimateId`   | The climate playing or paused, or `null`                                                 |
| `activeTrackId`     | The current track, or `null` for a climate with only ambient layers                      |
| `isPlaying`         | Stays `true` until a fade to silence ends                                                |
| `isFadingToSilence` | `true` from the pause until the fade ends                                                |
| `isShuffled`        | Whether shuffle is on                                                                    |
| `volume`            | Master volume                                                                            |
| `fadeAnimations`    | Crossfades in progress: `{ climateId, direction, durationMs, startedAt }`                |
| `ambientRuntime`    | By layer id, for the active climate: `{ enabled, volume, triggeredAt?, sounding? }`      |
| `soundVolumes`      | By sound id, volumes set with `set-sound-volume`. Otherwise use the sound's own `volume` |

To follow a motorised fader or an LED, use `playback` rather than what you last
sent: the desktop and other remotes change it too.

## Example

Node 22 or later, with no dependencies. It stops whatever is playing:

```js
const socket = new WebSocket('ws://192.168.1.20:3000/?key=k7m2p9x4qa')

socket.addEventListener('message', (event) => {
  const { type, payload } = JSON.parse(event.data)
  if (type !== 'full-state') return
  console.log('Active climate:', payload.playback.activeClimateId)
  socket.send(JSON.stringify({ type: 'pause' }))
  socket.close()
})
```

## Limit a device to some sections

Add `?view=` to the phone remote's address, before the `#`, to choose what that
device shows:

```
http://192.168.1.20:3000/?view=ambient,soundboard#k7m2p9x4qa
```

| Section      | Shows                                  |
| ------------ | -------------------------------------- |
| `climates`   | The climate pads                       |
| `ambient`    | The active climate's ambient layers    |
| `soundboard` | The campaign's sounds                  |
| `player`     | The current track, playback and volume |

Separate several with commas. Without `climates`, the ambient and soundboard panels
stay open and fill the screen. Unknown names are ignored, and a view with no valid
name shows everything.

This only changes what is on the screen. Every paired device can still send every
command, so it isn't a way to restrict someone.
