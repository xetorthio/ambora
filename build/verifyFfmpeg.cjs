// electron-builder afterPack hook.
//
// ffmpeg-static downloads its binary from GitHub at install time and checks
// nothing. This refuses to package any binary other than the ones listed here,
// which also catches a build that picked up another architecture's ffmpeg.
//
// It runs before signing, because signing rewrites the macOS binary.
//
// When ffmpeg-static is upgraded, replace these with the SHA-256 of each
// unpacked binary of its new `binary-release-tag`.

const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { Arch } = require('electron-builder')

// ffmpeg-static 5.3.0, release b6.1.1
const SHA256 = {
  'darwin-arm64': 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584',
  'darwin-x64': 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894',
  'linux-arm64': '6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce',
  'linux-x64': 'e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99',
  'win32-x64': '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00',
}

exports.default = async function verifyFfmpeg(context) {
  const platform = context.electronPlatformName
  const target = `${platform}-${Arch[context.arch]}`
  const resources =
    platform === 'darwin'
      ? path.join(`${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : 'resources'
  const binary = path.join(
    context.appOutDir,
    resources,
    'app.asar.unpacked/node_modules/ffmpeg-static',
    platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
  )

  const actual = createHash('sha256').update(fs.readFileSync(binary)).digest('hex')
  if (actual !== SHA256[target]) {
    throw new Error(
      `Unexpected ffmpeg for ${target} in ${binary}\n` +
        `  expected ${SHA256[target] ?? 'nothing: no hash is listed for this target'}\n` +
        `  found    ${actual}`,
    )
  }
  console.log(`[afterPack] ffmpeg for ${target} matches its expected hash`)
}
