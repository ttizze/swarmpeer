/** Writes the installers of a release, and the page that shows them, next to its programs. usage: node install/make.ts FOLDER ADDRESS */
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'

/** An installer takes nothing but the very programs that it was made for. `address` is where they are downloaded from. */
export function makeInstallers(folder: string, address: string) {
  for (const name of ['index.html', 'install.sh', 'install.ps1']) {
    const text = readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\{\{([\w.-]+)\}\}/g, (_, what: string) =>
      what === 'address' ? address : createHash('sha256').update(readFileSync(`${folder}/${what}`)).digest('hex'))
    writeFileSync(`${folder}/${name}`, text)
  }
  for (const name of ['board-light.png', 'board-dark.png']) copyFileSync(new URL(`../docs/${name}`, import.meta.url), `${folder}/${name}`)
}

if (import.meta.main) makeInstallers(process.argv[2]!, process.argv[3]!)
