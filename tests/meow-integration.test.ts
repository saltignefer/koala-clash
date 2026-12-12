import { spawn } from 'node:child_process'
import { meowArgs } from '../src/main/core/meow'
import { identifyCore } from '../src/main/core/parkedCore'
import { configDigest, saveStatusSession, readStatusSession } from '../src/main/core/statusSession'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { startCore, stopCore, mihomoHotReloadConfig } from '../src/main/core/manager'
import {
  mihomoVersion,
  mihomoProxies,
  mihomoRules,
  mihomoConfig,
  setMihomoConnectionsWanted
} from '../src/main/core/mihomoApi'
import { getCoreState } from '../src/main/core/status'
import { defaultControledMihomoConfig } from '../src/main/utils/template'
import meow from '../src/shared/meow.json'

let folder: string
let owner = process.pid
const binary = resolve('extra/sidecar', process.platform === 'win32' ? 'meow.exe' : 'meow')
const input = { ...defaultControledMihomoConfig, secret: 'koala-fixture-only' }
const { messages } = vi.hoisted(() => ({ messages: vi.fn() }))
vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { emit: vi.fn() },
  net: { isOnline: () => false }
}))
vi.mock('../src/main/utils/dirs', () => ({
  dataDir: () => folder,
  logPath: () => join(folder, 'test.log'),
  mihomoCorePath: () => binary,
  mihomoIpcPath: () =>
    process.platform === 'win32'
      ? '\\\\.\\pipe\\koala-test-' + process.pid
      : '/tmp/koala-meow-' + owner + '.sock',
  setControllerOwner: (value: number) => {
    owner = value
  },
  mihomoWorkDir: () => folder,
  mihomoWorkConfigPath: () => join(folder, 'config.yaml'),
  mihomoTestDir: () => join(folder, 'test'),
  rulePath: () => join(folder, 'rules.yaml')
}))
vi.mock('../src/main/windowState', () => ({ mainWindow: null, customTrayWindow: null, tray: null }))
vi.mock('../src/main/utils/safeSend', () => ({ safeSend: messages }))
vi.mock('../src/main/service/manager', () => ({}))
vi.mock('../src/main/service/api', () => ({}))
vi.mock('../src/main/config/app', () => ({ getAppConfig: async () => ({ proxyMode: false }) }))
vi.mock('../src/main/config/mihomoStore', () => ({ getControledMihomoConfig: async () => input }))
vi.mock('../src/main/config/profileStore', () => ({
  getProfileConfig: async () => ({ current: 'test' }),
  getProfileStr: async () =>
    'dns: { enable: false }\nlogbook: { enable: false }\nrules: ["MATCH,DIRECT"]\n'
}))
vi.mock('../src/main/sys/dns', () => ({ recoverDNS: vi.fn(), setPublicDNS: vi.fn() }))
vi.mock('../src/main/sys/sysproxy', () => ({}))

it.runIf(existsSync(binary))(
  'runs the bundled Rust core on isolated IPC, reloads rules and stops',
  async () => {
    folder = await mkdtemp(join(tmpdir(), 'koala-meow-'))
    await mkdir(join(folder, 'test'))
    try {
      await Promise.all(await startCore())
      expect(getCoreState().status).toBe('running')
      expect((await mihomoVersion()).version.replace(/^v/, '')).toBe(meow.version)
      expect((await mihomoProxies()).proxies.DIRECT).toBeDefined()
      expect((await mihomoConfig()).mode).toBe('rule')
      await setMihomoConnectionsWanted(true)
      await vi.waitFor(
        () => {
          expect(messages.mock.calls.some(([, channel]) => channel === 'mihomoConnections')).toBe(
            true
          )
          expect(messages.mock.calls.some(([, channel]) => channel === 'mihomoTraffic')).toBe(true)
        },
        { timeout: 5000 }
      )
      await writeFile(join(folder, 'rules.yaml'), 'prepend: ["DOMAIN,example.org,REJECT"]\n')
      await mihomoHotReloadConfig()
      expect((await mihomoVersion()).meta).toBe(true)
      expect((await mihomoRules()).rules.some((row) => row.payload === 'example.org')).toBe(true)
    } finally {
      await setMihomoConnectionsWanted(false)
      await stopCore()
      await rm(folder, { recursive: true, force: true })
    }
    expect(getCoreState().status).toBe('stopped')
  },
  75000
)

it.runIf(process.platform === 'darwin' && existsSync(binary))(
  'adopts a running Meow and hands it back to the native menu without a restart',
  async () => {
    vi.resetModules()
    folder = await mkdtemp(join(tmpdir(), 'koala standby-'))
    await mkdir(join(folder, 'test'))
    const { generateProfile } = await import('../src/main/core/factory')
    const { getRuntimeConfigStr } = await import('../src/main/core/runtimeConfig')
    const manager = await import('../src/main/core/manager')
    await generateProfile()
    const endpoint = '/tmp/koala-meow-' + process.pid + '.sock'
    const proc = spawn(binary, meowArgs(folder, endpoint), {
      cwd: folder,
      detached: true,
      stdio: 'ignore'
    })
    try {
      const local = await identifyCore(proc.pid!, process.pid, binary, folder)
      if (!local) throw new Error('Test Meow process could not be identified')
      const digest = configDigest(folder, await getRuntimeConfigStr())
      await saveStatusSession(folder, { local, digest })
      await Promise.all(await manager.startCore())
      expect(await manager.parkForStatus(() => true)).toBe(true)
      expect((await readStatusSession(folder))?.local?.pid).toBe(proc.pid)
      await manager.stopCore()
      expect(await readStatusSession(folder)).toBeUndefined()
      await vi.waitFor(() => expect(proc.exitCode ?? proc.signalCode).not.toBeNull())
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGINT')
      await manager.stopCore()
      await rm(folder, { recursive: true, force: true })
    }
  },
  15000
)
