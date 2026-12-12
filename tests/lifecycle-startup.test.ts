import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { startCore, stopCore, waitForCoreStart, waitForGroupsReady } from '../src/main/core/manager'

const { spawn, setCoreStatus, applyLogLevel, existsSync, waitForMeow, startMihomoTraffic } =
  vi.hoisted(() => ({
    spawn: vi.fn(),
    waitForMeow: vi.fn(
      (_client: unknown, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    ),
    startMihomoTraffic: vi.fn(),
    setCoreStatus: vi.fn(),
    applyLogLevel: vi.fn(async () => {}),
    existsSync: vi.fn((file: string) => file === 'binary')
  }))

// Exercise the manager's startup and shutdown promises without spawning a process or touching DNS.
vi.mock('child_process', () => ({
  spawn,
  execFile: (_file: string, _args: string[], _options: unknown, done: () => void) => done()
}))
vi.mock('electron', () => ({ app: {}, net: { isOnline: () => true } }))
vi.mock('fs', () => ({ existsSync }))
vi.mock('fs/promises', () => ({ rm: async () => {}, writeFile: async () => {} }))
vi.mock('../src/main/windowState', () => ({
  mainWindow: null,
  tray: null,
  customTrayWindow: null,
  showError: vi.fn()
}))
vi.mock('../src/main/utils/dirs', () => ({
  dataDir: () => 'data',
  logPath: () => 'log',
  mihomoCorePath: () => 'binary',
  mihomoIpcPath: () => 'ipc',
  mihomoWorkDir: () => 'work',
  mihomoWorkConfigPath: () => 'config',
  mihomoTestDir: () => 'test'
}))
vi.mock('../src/main/utils/logs', () => ({ RotatingLog: class {} }))
vi.mock('../src/main/config/app', () => ({ getAppConfig: async () => ({}) }))
vi.mock('../src/main/config/profileStore', () => ({ getProfileConfig: async () => ({}) }))
vi.mock('../src/main/config/controledMihomo', () => ({
  getControledMihomoConfig: async () => ({})
}))
vi.mock('../src/main/sys/dns', () => ({ recoverDNS: vi.fn(), setPublicDNS: vi.fn() }))
vi.mock('../src/main/core/factory', () => ({ generateProfile: async () => ({ logLevel: 'info' }) }))
vi.mock('../src/main/core/status', async (original) => ({
  ...(await original<typeof import('../src/main/core/status')>()),
  setCoreStatus
}))
vi.mock('../src/main/core/mihomoApi', () => ({
  getAxios: async () => ({}),
  applyLogLevel,
  startMihomoTraffic,
  setControllerSecret: vi.fn(),
  startMihomoConnections: vi.fn(),
  startMihomoLogs: vi.fn(),
  stopMihomoConnections: vi.fn(),
  stopMihomoLogs: vi.fn(),
  stopMihomoTraffic: vi.fn()
}))
vi.mock('../src/main/sys/sysproxy', () => ({}))
vi.mock('../src/main/service/api', () => ({}))
vi.mock('../src/main/service/manager', () => ({}))
vi.mock('../src/main/utils/i18n', () => ({}))
vi.mock('../src/main/core/meow', async (original) => ({
  ...(await original<typeof import('../src/main/core/meow')>()),
  waitForMeow
}))

afterEach(() => {
  vi.clearAllMocks()
  existsSync.mockImplementation((file: string) => file === 'binary')
  vi.useRealTimers()
})

it('settles startup when stopping an unresponsive child before the controller is ready', async () => {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true)
  })
  spawn.mockReturnValueOnce(child)
  const start = startCore()
  await vi.advanceTimersByTimeAsync(0)
  expect(setCoreStatus).toHaveBeenLastCalledWith('starting')
  const waiting = waitForCoreStart()
  const groupsSettled = vi.fn()
  void waitForGroupsReady(30_000).then(groupsSettled)
  const stopping = stopCore()
  await vi.advanceTimersByTimeAsync(6000)
  await stopping
  await expect(start).resolves.toEqual([])
  await waiting
  expect(setCoreStatus).toHaveBeenLastCalledWith('stopped')
  expect(groupsSettled).toHaveBeenCalledOnce()
  child.emit('close', null, 'SIGKILL')
  await vi.advanceTimersByTimeAsync(1)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

const makeChild = (pid: number) =>
  Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdout: Object.assign(new EventEmitter(), { pipe: vi.fn() }),
    kill: vi.fn(() => true)
  })

it('releases group requests only once the replacement Meow controller is ready', async () => {
  vi.useFakeTimers()
  const old = makeChild(123)
  const replacement = makeChild(124)
  spawn.mockReturnValueOnce(old).mockReturnValueOnce(replacement)
  const first = startCore()
  await vi.advanceTimersByTimeAsync(0)
  const groupsSettled = vi.fn()
  void waitForGroupsReady(30_000).then(groupsSettled)
  const online = Promise.withResolvers<void>()
  waitForMeow.mockReturnValueOnce(online.promise)
  const second = startCore()
  await vi.advanceTimersByTimeAsync(0)
  old.emit('exit', 0)
  await vi.advanceTimersByTimeAsync(1)
  await expect(first).resolves.toEqual([])
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(groupsSettled).not.toHaveBeenCalled()

  expect(spawn.mock.calls[1][1]).toEqual([
    '-d',
    'work',
    '--no-external-plugins',
    process.platform === 'win32' ? '--ext-ctl-pipe' : '--ext-ctl-unix',
    'ipc'
  ])
  online.resolve()
  const readiness = await second
  await Promise.all(readiness)
  expect(readiness).toHaveLength(1)
  expect(groupsSettled).toHaveBeenCalledOnce()
  const stopping = stopCore()
  await vi.advanceTimersByTimeAsync(1)
  replacement.emit('close', 0)
  await vi.advanceTimersByTimeAsync(20)
  await stopping
  await Promise.all(readiness)
  expect(groupsSettled).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not start streams after a delayed log-level patch on a stopped controller', async () => {
  vi.useFakeTimers()
  const child = makeChild(125)
  spawn.mockReturnValueOnce(child)
  waitForMeow.mockResolvedValueOnce()
  const applied = Promise.withResolvers<void>()
  applyLogLevel.mockReturnValueOnce(applied.promise)
  const readiness = await startCore()
  const stopping = stopCore()
  await vi.advanceTimersByTimeAsync(1)
  child.emit('exit', 0)
  await stopping
  applied.resolve()
  await Promise.all(readiness)
  expect(startMihomoTraffic).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('stops an unresponsive controller and surfaces the startup failure', async () => {
  vi.useFakeTimers()
  const child = makeChild(126)
  spawn.mockReturnValueOnce(child)
  waitForMeow.mockRejectedValueOnce(new Error('controller unavailable'))
  const failure = expect(startCore()).rejects.toThrow('controller unavailable')
  await vi.advanceTimersByTimeAsync(6000)
  await failure
  expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  expect(startMihomoTraffic).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
