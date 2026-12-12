import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const repository = 'https://github.com/coolcoala/sparkle-service.git'
const commit = '5dd5695235838b0566a1dadfaca72c5f1151a9ab'
const patch = fileURLToPath(new URL('../patches/koala-meow-service.patch', import.meta.url))
const goOS = new Map([
  ['win32', 'windows'],
  ['linux', 'linux'],
  ['darwin', 'darwin']
])
const goArch = new Map([
  ['ia32', '386'],
  ['x64', 'amd64'],
  ['arm64', 'arm64']
])

// The upstream service only starts Go Mihomo. Always rebuild the patched service for
// the selected architecture, including the second architecture of a macOS release.
export async function buildService(platform, arch, targetPath) {
  const GOOS = goOS.get(platform)
  const GOARCH = goArch.get(arch)
  if (!GOOS || !GOARCH || (GOARCH === '386' && GOOS !== 'windows')) {
    throw new Error(`Unsupported service target: ${platform}-${arch}`)
  }

  const target = resolve(targetPath)
  const dir = dirname(target)
  await mkdir(dir, { recursive: true })
  // Build beside the destination so a failed build never replaces a working binary.
  const cwd = await mkdtemp(join(dir, '.build-service-'))
  try {
    const git = (...args) =>
      run('git', ['-c', 'core.autocrlf=false', ...args], {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
      })

    await git('init', '--quiet')
    await git('fetch', '--quiet', '--no-tags', '--depth=1', repository, commit)
    const { stdout } = await git('rev-parse', '--verify', 'FETCH_HEAD^{commit}')
    if (stdout.trim() !== commit) throw new Error('Unexpected service revision')
    await git('checkout', '--quiet', '--detach', commit)
    // The zero-context patch is tied to the exact source tree verified above.
    await git('apply', '--index', '--unidiff-zero', patch)

    const env = { ...process.env, GOWORK: 'off', CGO_ENABLED: '0', GOOS, GOARCH }
    const { stdout: version } = await run('go', ['env', 'GOVERSION'], { cwd, env })
    if (!/^go1\.26(?:\.|$)/.test(version.trim())) {
      throw new Error(`Go 1.26.x is required for the Koala service, found ${version.trim()}`)
    }
    const binary = join(cwd, GOOS === 'windows' ? 'service.exe' : 'service-bin')
    await run(
      'go',
      [
        'build',
        '-mod=readonly',
        '-buildvcs=false',
        '-trimpath',
        '-ldflags=-s -w -buildid=',
        '-o',
        binary,
        '.'
      ],
      { cwd, env }
    )
    await rename(binary, target)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}
