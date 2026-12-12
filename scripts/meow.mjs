import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import AdmZip from 'adm-zip'
import targets from './meow-assets.json' with { type: 'json' }
import release from '../src/shared/meow.json' with { type: 'json' }

// Use the exact public release artifact for each platform. Never fall back to a locally
// downloaded Mihomo, even when rebuilding an existing working directory.
export async function prepareMeow(platform, arch, output = resolve('extra')) {
  const asset = targets[platform + '-' + arch]
  if (!asset || !asset.file.startsWith('meow-v' + release.version + '-')) {
    throw new Error('No pinned meow-rs release for ' + platform + '-' + arch)
  }
  const windows = platform === 'win32'
  const binary = windows ? 'meow.exe' : 'meow'
  const dir = join(output, 'sidecar')
  await mkdir(dir, { recursive: true })
  const stage = await mkdtemp(join(dir, '.meow-'))
  try {
    const url =
      'https://github.com/meow-rs/meow-rs/releases/download/v' + release.version + '/' + asset.file
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) })
    if (!response.ok) throw new Error('meow-rs download failed: ' + response.status)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) {
      throw new Error('meow-rs archive checksum mismatch for ' + asset.file)
    }
    const folder = asset.file.replace(/\.(tar\.gz|zip)$/, '')
    if (windows) {
      const zip = new AdmZip(bytes)
      for (const file of [binary, 'LICENSE']) {
        const content = zip.readFile(folder + '/' + file) ?? zip.readFile(file)
        if (!content) throw new Error('Missing ' + file + ' in ' + asset.file)
        await writeFile(join(stage, file), content)
      }
    } else {
      execFileSync(
        'tar',
        ['-xzf', '-', '-C', stage, '--strip-components=1', folder + '/meow', folder + '/LICENSE'],
        { input: bytes }
      )
      await chmod(join(stage, binary), 0o755)
    }
    if (!(await readFile(join(stage, 'LICENSE'), 'utf8')).includes('Copyright')) {
      throw new Error('Missing Meow license')
    }
    await copyFile(join(stage, 'LICENSE'), join(output, 'meow-LICENSE.txt'))
    await rename(join(stage, binary), join(dir, binary))
    for (const old of ['mihomo', 'mihomo.exe', 'mihomo-alpha', 'mihomo-alpha.exe']) {
      await rm(join(dir, old), { force: true })
    }
    console.log('Prepared meow-rs ' + release.version + ' for ' + platform + '-' + arch)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
