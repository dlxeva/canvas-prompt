// Remove after upstream replaces its deprecated window unload listener.
// This Excalidraw callback only resets input state via onBlur. Keep its
// registration and cleanup paired, including on bfcache navigation.
import { readFile, writeFile } from 'node:fs/promises'

const base = new URL('./node_modules/@excalidraw/excalidraw/', import.meta.url)
const { version } = JSON.parse(await readFile(new URL('package.json', base), 'utf8'))
if (version !== '0.18.1') throw new Error('Recheck the Excalidraw pagehide patch against ' + version)
for (const [build, registration] of [
  ['dev', 'addEventListener(window, "unload" /* UNLOAD */, this.onUnload, false)'],
  ['prod', 'Ae(window,"unload",this.onUnload,!1)'],
]) {
  const file = new URL('dist/' + build + '/index.js', base)
  const source = await readFile(file, 'utf8')
  const replacement = registration.replace('"unload"', '"pagehide"')
  if (!source.includes(registration) && source.split(replacement).length === 2) continue
  if (source.split(registration).length !== 2 || source.includes(replacement)) {
    throw new Error('Unexpected Excalidraw ' + build + ' listener; review upstream before proceeding')
  }
  await writeFile(file, source.replace(registration, replacement))
}
