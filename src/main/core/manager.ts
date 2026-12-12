import { ChildProcess, execFile, spawn } from 'child_process'
import {
  dataDir,
  logPath,
  mihomoCorePath,
  mihomoIpcPath,
  setControllerOwner,
  mihomoProfileWorkDir,
  mihomoTestDir,
  mihomoWorkConfigPath,
  mihomoWorkDir
} from '../utils/dirs'
import { generateProfile } from './factory'
import { getRuntimeConfig, getRuntimeConfigStr } from './runtimeConfig'
import { identifyCore, matchesCore, stopParkedCore, type ParkedCore } from './parkedCore'
import {
  configDigest,
  readStatusSession,
  removeStatusSession,
  saveStatusSession
} from './statusSession'
import { isStopping, stopChildProcess } from './childLifecycle'
import { getAppConfig } from '../config/app'
import { getProfileConfig } from '../config/profileStore'
import { getControledMihomoConfig, patchControledMihomoConfig } from '../config/controledMihomo'
import { recoverDNS, setPublicDNS } from '../sys/dns'
import { app, ipcMain, net, Notification } from 'electron'
import {
  startMihomoTraffic,
  startMihomoConnections,
  startMihomoLogs,
  stopMihomoConnections,
  stopMihomoTraffic,
  stopMihomoLogs,
  applyLogLevel,
  setControllerViaService,
  setControllerSecret,
  reloadGeneratedProfile
} from './mihomoApi'
import { readFile, rm, writeFile } from 'fs/promises'
import { promisify } from 'util'
import { mainWindow, showError } from '../windowState'
import path from 'path'
import os from 'os'
import { existsSync } from 'fs'
import { disableSysProxy, triggerSysProxy } from '../sys/sysproxy'
import { getAxios } from './mihomoApi'
import {
  serviceCoreEvents,
  startCore as startServiceCore,
  stopCore as stopServiceCoreRequest,
  getCoreStatus as getServiceCoreStatus,
  test as testService,
  isServiceConnectionError,
  isServiceUnavailableError,
  type ServiceCore,
  type ServiceCoreEvent
} from '../service/api'
import { serviceStatus } from '../service/manager'
import { t } from '../utils/i18n'
import { RotatingLog } from '../utils/logs'
import { CoreError, getCoreState, reportCoreError, setCoreStatus } from './status'
import { defaultTunConfig } from '../utils/template'

import { meowArgs, needsRestart, startupSettings, waitForMeow } from './meow'

let activeSettings: unknown[] | undefined
let parked: ParkedCore | undefined
let parkedWatch: NodeJS.Timeout | undefined
let firstLaunch = true
const nativeMenu = process.platform === 'darwin' && app.isPackaged

// The native menu keeps no profile or controller credentials. Persist just enough
// identity to reattach on wake, and only when the generated configuration matches.
export async function parkForStatus(stillHidden: () => boolean): Promise<boolean> {
  if (
    !nativeMenu ||
    coreStarting ||
    serviceCoreBusy ||
    getCoreState().status !== 'running' ||
    !activeSettings
  )
    return false
  const workDir = activeSettings[0] as string
  const digest = configDigest(workDir, await getRuntimeConfigStr())
  const pid = child?.process.pid
  if (serviceCore) {
    const info = await getServiceCoreStatus()
    if (typeof info.pid !== 'number' || typeof info.start_time !== 'string') return false
    await saveStatusSession(dataDir(), {
      digest,
      service: { pid: info.pid, start: info.start_time }
    })
  } else {
    const local =
      parked ?? (pid && (await identifyCore(pid, process.pid, mihomoCorePath(), workDir)))
    if (!local || !(await matchesCore(local))) return false
    await saveStatusSession(dataDir(), { digest, local })
  }
  if (
    !stillHidden() ||
    coreStarting ||
    child?.process.pid !== pid ||
    getCoreState().status !== 'running'
  ) {
    await removeStatusSession(dataDir())
    return false
  }
  return true
}

async function resumeParked(
  workDir: string,
  viaService: boolean,
  logLevel: LogLevel
): Promise<boolean> {
  const saved = await readStatusSession(dataDir())
  if (!saved) return false
  const sameConfig = saved.digest === configDigest(workDir, await getRuntimeConfigStr())
  if (saved.local && saved.local.binary === mihomoCorePath() && (await matchesCore(saved.local))) {
    parked = saved.local
    if (!viaService && sameConfig) {
      setControllerOwner(parked.owner)
      try {
        await waitForMeow(await getAxios(true), new AbortController().signal, 2000)
        setCoreStatus('running')
        markGroupsReady()
        await startMihomoTraffic()
        await startMihomoConnections()
        startMihomoLogs(logLevel)
        parkedWatch = setInterval(() => {
          if (!parked) return
          try {
            process.kill(parked.pid, 0)
          } catch {
            void restartCore()
          }
        }, 5000)
        return true
      } catch {
        // The original process will be stopped before a replacement starts.
      }
    }
  } else if (saved.service && viaService && sameConfig) {
    const info = await getServiceCoreStatus().catch(() => null)
    if (info?.pid === saved.service.pid && info.start_time === saved.service.start) {
      await launchServiceCore('meow', workDir, logLevel, true)
      return true
    }
  }
  return false
}

// Shared by stdout, stderr and every restart, so one place tracks the size of the current file
const coreLog = new RotatingLog()

// Lines of core output attached to a crash report
const CORE_OUTPUT_TAIL = 20

// Spawn failures (ENOENT, EACCES, UNKNOWN...) mean the binary itself is gone or blocked
function isSpawnFailure(error: unknown): error is NodeJS.ErrnoException {
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException
  return typeof code === 'string' && !!syscall?.startsWith('spawn')
}

let networkDetectionTimer: NodeJS.Timeout | null = null
let networkDownHandled = false

interface LocalCore {
  process: ChildProcess
  startup: Promise<unknown> | null
  cancelStart?: () => void
}

let child: LocalCore | undefined
let retry = 10

// The (re)start in flight, settled once its controller is up or the start has failed
let coreStarting: Promise<unknown> | null = null

// Settles once the core being started has complete groups, or its start failed
let groupsReady: Promise<void> = Promise.resolve()
let groupsPending = false
let markGroupsReady = (): void => {}

function resetGroupsReady(): void {
  // A start replacing one still pending leaves its waiters waiting for this one
  if (groupsPending) return
  groupsPending = true
  groupsReady = new Promise((resolve) => {
    markGroupsReady = (): void => {
      groupsPending = false
      resolve()
    }
  })
}

// Requests made while the core starts wait for complete groups, instead of failing (and backing
// off) or catching providers half loaded. Bounded, so a core that never reports ready cannot
// block them.
export async function waitForGroupsReady(timeoutMs = 3000): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    groupsReady,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
  ])
  clearTimeout(timer)
}

function trackCoreStart<T>(starting: Promise<T>): Promise<T> {
  coreStarting = starting
  const settle = (): void => {
    if (coreStarting === starting) coreStarting = null
  }
  starting.then(settle, settle)
  return starting
}

// Resolves once no (re)start is in flight; the core state then tells whether the core came up
export async function waitForCoreStart(): Promise<void> {
  while (coreStarting) {
    await coreStarting.catch(() => {})
  }
}

export function startCore(detached = false): Promise<Promise<void>[]> {
  // A detached core is left running on quit, nothing waits for it
  if (detached) return launchCore(true)
  resetGroupsReady()
  const starting = trackCoreStart(launchCore())
  // A failed start has no groups to wait for
  starting.catch(() => markGroupsReady())
  return starting
}

async function launchCore(detached = false): Promise<Promise<void>[]> {
  const { diffWorkDir = false, corePermissionMode = 'elevated' } = await getAppConfig()
  const { current } = await getProfileConfig()

  // A detached core outlives the app, which the service does on its own for the core it runs
  const wantService = corePermissionMode === 'service' && !detached
  const viaService = wantService && (await serviceAvailable())
  if (wantService && !viaService) {
    await runWithoutService()
  }

  const corePath = mihomoCorePath()
  if (!existsSync(corePath)) throw new CoreError('binary-missing', corePath)
  if (
    !viaService &&
    process.platform !== 'win32' &&
    (await getControledMihomoConfig()).tun?.enable
  ) {
    // An unprivileged Unix launch cannot own a TUN interface. Never run Meow setuid.
    await patchControledMihomoConfig({ tun: { enable: false } })
    mainWindow?.webContents.send('controledMihomoConfigUpdated')
  }
  const { tun } = await getControledMihomoConfig()

  const { logLevel } = await generateProfile().catch((e) => {
    throw new CoreError('config-invalid', e)
  })
  await checkProfile(corePath)
  const runtime = await getRuntimeConfig()
  const workDir = diffWorkDir ? mihomoProfileWorkDir(current) : mihomoWorkDir()
  const settings = startupSettings(workDir, runtime)
  setControllerSecret(runtime?.secret ?? '')
  if (nativeMenu && firstLaunch && !detached) {
    firstLaunch = false
    if (await resumeParked(workDir, viaService, logLevel)) {
      activeSettings = settings
      return [Promise.resolve()]
    }
  }
  await stopCore()
  if (tun?.enable) {
    try {
      await setPublicDNS()
    } catch (error) {
      await writeFile(logPath(), `[Manager]: set dns failed, ${error}`, {
        flag: 'a'
      })
    }
  }
  if (viaService) {
    const result = await launchServiceCore('meow', workDir, logLevel)
    activeSettings = settings
    return result
  }
  const launched = spawn(corePath, meowArgs(workDir, mihomoIpcPath()), {
    cwd: workDir,
    detached: detached || nativeMenu,
    stdio: detached ? 'ignore' : undefined,
    env: { PATH: process.env.PATH }
  })
  const local: LocalCore = { process: launched, startup: coreStarting }
  child = local
  if (detached) {
    launched.unref()
    return []
  }
  setCoreStatus('starting')
  const outputTail: string[] = []
  const rememberOutput = (data: Buffer): void => {
    outputTail.push(...data.toString().split('\n').filter(Boolean))
    outputTail.splice(0, outputTail.length - CORE_OUTPUT_TAIL)
  }
  // The log outlives this core, so its exit must not end it
  launched.stdout?.pipe(coreLog, { end: false })
  launched.stderr?.pipe(coreLog, { end: false })
  launched.stdout?.on('data', rememberOutput)
  launched.stderr?.on('data', rememberOutput)
  return new Promise((resolve, reject) => {
    let ready = false
    const isCurrent = (): boolean => child === local && !isStopping(launched)
    const abort = new AbortController()
    local.cancelStart = () => {
      abort.abort()
      resolve([])
    }
    launched.on('error', (error) => {
      if (!isCurrent()) return
      abort.abort()
      reject(isSpawnFailure(error) ? new CoreError('binary-missing', error) : error)
    })
    launched.on('close', async (code, signal) => {
      if (!isCurrent()) return
      void logManager(`Core closed, code: ${code}, signal: ${signal}`)
      const failure = new CoreError(
        'crashed',
        [`code: ${code}, signal: ${signal}`, ...outputTail].join('\n')
      )
      // Exiting before the controller came up would fail the same way on every retry
      if (!ready) {
        abort.abort()
        reject(failure)
        return
      }
      if (retry) {
        void logManager('Try Restart Core')
        retry--
        await restartCore()
      } else {
        await stopCore()
        reportCoreError(failure)
      }
    })
    const connect = async (): Promise<void> => {
      const client = await getAxios(true)
      await waitForMeow(client, abort.signal)
      if (!isCurrent() || abort.signal.aborted) return
      ready = true
      local.cancelStart = undefined
      activeSettings = settings
      setCoreStatus('running')
      markGroupsReady()
      mainWindow?.webContents.send('groupsUpdated')
      mainWindow?.webContents.send('rulesUpdated')
      const subscribe = async (): Promise<void> => {
        await applyLogLevel(logLevel).catch(() => {})
        if (!isCurrent()) return
        await startMihomoTraffic()
        if (!isCurrent()) return
        await startMihomoConnections()
        if (!isCurrent()) return
        startMihomoLogs(logLevel)
        retry = 10
      }
      resolve([subscribe()])
    }
    void connect().catch(async (error) => {
      if (!isCurrent() || abort.signal.aborted) return
      local.cancelStart = undefined
      await stopChildProcess(launched, logManager)
      if (child === local) child = undefined
      reject(new CoreError('crashed', error))
    })
  })
}

// A different listener set requires a new process. A rules-only edit keeps active connections.
export async function mihomoHotReloadConfig(): Promise<void> {
  const { logLevel } = await generateProfile().catch((error) => {
    const failure = new CoreError('config-invalid', error)
    reportCoreError(failure)
    throw failure
  })
  const { current } = await getProfileConfig()
  const { diffWorkDir } = await getAppConfig()
  const workDir = diffWorkDir ? mihomoProfileWorkDir(current) : mihomoWorkDir()
  const next = startupSettings(workDir, await getRuntimeConfig())
  if (!activeSettings || needsRestart(activeSettings, next)) {
    const started = await startCore()
    await Promise.all(started)
    return
  }
  await reloadGeneratedProfile(path.join(workDir, 'config.yaml'), logLevel)
}

// The running core was started by the service, which keeps it running and restarts it on a crash
let serviceCore = false
// Our own start or stop of the service core is in flight, and handles what it causes
let serviceCoreBusy = false
let lastServiceEventKey = ''
let serviceLostTimer: NodeJS.Timeout | null = null
// Said once until the service works again, as every restart would repeat it
let serviceFallbackNotified = false
// A core the service restarts reads the level from its config file, which may differ
let serviceCoreLogLevel: LogLevel = 'info'

function logManager(message: string): Promise<void> {
  return writeFile(logPath(), `[Manager]: ${message}\n`, { flag: 'a' }).catch(() => {})
}

// A service still starting, e.g. at logon, gets a few seconds. One that is not installed, stopped
// or not set up for this user is not waited for.
async function serviceAvailable(): Promise<boolean> {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      await testService()
      return true
    } catch (error) {
      if (!isServiceConnectionError(error)) {
        await logManager(`Service unavailable, ${error}`)
        return false
      }
      const status = await serviceStatus().catch(() => 'unknown')
      if (['not-installed', 'stopped', 'need-init'].includes(status) || Date.now() > deadline) {
        await logManager(`Service unavailable (${status}), ${error}`)
        return false
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

// Without the service the core runs with the app's own rights, which are not enough for TUN
async function runWithoutService(): Promise<void> {
  const { tun } = await getControledMihomoConfig()
  const wasEnabled = !!tun?.enable
  if (wasEnabled) {
    await patchControledMihomoConfig({ tun: { enable: false } })
    mainWindow?.webContents.send('controledMihomoConfigUpdated')
    ipcMain.emit('updateTrayMenu')
  }
  await logManager('Starting the core without the service')
  if (serviceFallbackNotified) return
  serviceFallbackNotified = true
  new Notification({
    title: t('notification.serviceUnavailable'),
    body: wasEnabled
      ? t('notification.serviceUnavailableTunOff')
      : t('notification.serviceUnavailableBody')
  }).show()
}

async function launchServiceCore(
  core: ServiceCore,
  workDir: string,
  logLevel: LogLevel,
  reconnect = false
): Promise<Promise<void>[]> {
  setCoreStatus('starting')
  serviceCoreBusy = true
  try {
    await serviceCoreEvents.start({
      onEvent: handleServiceCoreEvent,
      onDisconnect: handleServiceLost
    })
    // Returns once the core has applied the whole config, providers included
    if (!reconnect)
      await startServiceCore({
        core,
        // The service adds its own private controller endpoint.
        args: ['-d', workDir],
        max_log_file_size_mb: 20
      })
  } catch (error) {
    serviceCoreEvents.stop()
    throw new CoreError('crashed', error)
  } finally {
    serviceCoreBusy = false
  }
  serviceCore = true
  serviceFallbackNotified = false
  serviceCoreLogLevel = logLevel
  await logManager(reconnect ? 'Reconnected to service core' : 'Core started by the service')
  await resumeServiceCore()
  return [Promise.resolve()]
}

// Reconnects the app to a core the service (re)started
async function resumeServiceCore(): Promise<void> {
  setControllerViaService(true)
  await waitForMeow(await getAxios(true), new AbortController().signal)
  setCoreStatus('running')
  markGroupsReady()
  mainWindow?.webContents.send('groupsUpdated')
  mainWindow?.webContents.send('rulesUpdated')
  ipcMain.emit('updateTrayMenu')
  await applyLogLevel(serviceCoreLogLevel).catch(() => {})
  await startMihomoTraffic()
  await startMihomoConnections()
  startMihomoLogs(serviceCoreLogLevel)
}

function pauseServiceCoreStreams(): void {
  stopMihomoTraffic()
  stopMihomoConnections()
  stopMihomoLogs()
}

// Only what the service does on its own: a crash, its restart, or the service being stopped
function handleServiceCoreEvent(event: ServiceCoreEvent): void {
  // Every new subscriber is sent the last event again
  const key = event.seq !== undefined ? `${event.seq}` : `${event.type}|${event.time}|${event.pid}`
  if (key === lastServiceEventKey) return
  lastServiceEventKey = key
  if (!serviceCore || serviceCoreBusy || event.type === 'log') return

  const detail = [event.message, event.error].filter(Boolean).join(': ')
  logManager(`Service core event: ${event.type}${detail ? `, ${detail}` : ''}`)
  switch (event.type) {
    case 'exited':
      pauseServiceCoreStreams()
      setCoreStatus('stopped')
      // A clean exit may be mihomo restarting itself after an upgrade, which the service takes over
      if (event.error) reportCoreError(new CoreError('crashed', detail))
      break
    case 'restarting':
      setCoreStatus('starting')
      break
    case 'started':
    case 'ready':
    case 'takeover':
      if (getCoreState().status !== 'running') resumeServiceCore().catch(() => {})
      break
    case 'failed':
    case 'restart_failed':
      pauseServiceCoreStreams()
      reportCoreError(new CoreError('crashed', detail || event.type))
      break
    case 'stopped':
      pauseServiceCoreStreams()
      setCoreStatus('stopped')
      break
  }
}

// A restarting service is back within moments, with its core only if it did not stop cleanly: a
// clean stop forgets the core. A core that is not back is started again, through the service if
// it is there, or by the app itself.
function handleServiceLost(): void {
  if (!serviceCore || serviceCoreBusy || serviceLostTimer) return
  pauseServiceCoreStreams()
  setCoreStatus('starting')
  serviceLostTimer = setTimeout(async () => {
    serviceLostTimer = null
    if (!serviceCore) return
    try {
      await getServiceCoreStatus()
      await resumeServiceCore()
      return
    } catch (error) {
      if (!isServiceUnavailableError(error)) {
        await logManager(`Service is back without the core, ${error}`)
      }
    }
    await restartCore()
  }, 3000)
}

async function stopServiceCore(): Promise<void> {
  if (serviceLostTimer) {
    clearTimeout(serviceLostTimer)
    serviceLostTimer = null
  }
  // What the service reports about our own stop is not news
  serviceCoreEvents.stop()
  serviceCoreBusy = true
  try {
    await stopServiceCoreRequest()
  } catch (error) {
    // Nothing to stop when the service is gone, or runs no core
    if (!isServiceUnavailableError(error)) await logManager(`Stop service core failed, ${error}`)
  } finally {
    serviceCoreBusy = false
  }
  serviceCore = false
  setControllerViaService(false)
}

export async function stopCore(force = false): Promise<void> {
  try {
    if (!force) {
      await recoverDNS()
    }
  } catch (error) {
    await writeFile(logPath(), `[Manager]: recover dns failed, ${error}`, {
      flag: 'a'
    })
  }

  stopMihomoTraffic()
  stopMihomoConnections()
  stopMihomoLogs()

  // Also a core the service brought back on its own, e.g. after the app quit without stopping it
  const { corePermissionMode = 'elevated' } = await getAppConfig()
  if (serviceCore || corePermissionMode === 'service') {
    await stopServiceCore()
  }

  if (parkedWatch) clearInterval(parkedWatch)
  parkedWatch = undefined
  if (parked) {
    await stopParkedCore(parked)
    parked = undefined
    setControllerOwner(process.pid)
  }
  if (nativeMenu) await removeStatusSession(dataDir())
  if (child) {
    const stopping = child
    const stopped = stopChildProcess(stopping.process, logManager)
    stopping.cancelStart?.()
    await stopped
    if (child !== stopping) return
    // A replacement launch owns pending group requests until it becomes ready.
    if (!coreStarting || coreStarting === stopping.startup) markGroupsReady()
    child = undefined
  }
  activeSettings = undefined
  setCoreStatus('stopped')

  await getAxios(true).catch(() => {})

  if (existsSync(path.join(dataDir(), 'core.pid'))) {
    const pidString = await readFile(path.join(dataDir(), 'core.pid'), 'utf-8')
    const pid = parseInt(pidString.trim())
    if (!isNaN(pid)) {
      try {
        process.kill(pid, 0)
        process.kill(pid, 'SIGINT')
        await new Promise((resolve) => setTimeout(resolve, 1000))
        try {
          process.kill(pid, 0)
          process.kill(pid, 'SIGKILL')
        } catch {
          // ignore
        }
      } catch {
        // ignore
      }
    }
    await rm(path.join(dataDir(), 'core.pid')).catch(() => {})
  }
}

// A failed start leaves no core running, while a rejected readiness promise (e.g. TUN) does not
async function runCore(stop: () => Promise<void>): Promise<void> {
  let promises: Promise<void>[]
  try {
    // Tracked from the stop on, so nobody mistakes the stopped core for one that is down for good
    promises = await trackCoreStart(
      (async (): Promise<Promise<void>[]> => {
        await stop()
        return startCore()
      })()
    )
  } catch (e) {
    reportCoreError(e)
    return
  }
  try {
    await Promise.all(promises)
  } catch (e) {
    showError(t('tray.coreStartError'), `${e}`)
  }
}

export async function restartCore(): Promise<void> {
  await runCore(() => stopCore())
}

export async function quitFromStatus(): Promise<void> {
  const saved = await readStatusSession(dataDir())
  if (saved?.local?.binary === mihomoCorePath()) parked = saved.local
  await triggerSysProxy(false, false).catch(() => {})
  await stopCore()
  app.exit()
}

export async function keepCoreAlive(): Promise<void> {
  // The service keeps running the core it started
  if (serviceCore) return
  try {
    await startCore(true)
    if (child?.process.pid) {
      await writeFile(path.join(dataDir(), 'core.pid'), child.process.pid.toString())
    }
  } catch (e) {
    showError(t('tray.coreStartError'), `${e}`)
  }
}

export async function quitWithoutCore(): Promise<void> {
  await keepCoreAlive()
  app.exit()
}

async function checkProfile(corePath?: string): Promise<void> {
  const { diffWorkDir = false } = await getAppConfig()
  const { current } = await getProfileConfig()
  await testConfigFile(
    diffWorkDir ? mihomoWorkConfigPath(current) : mihomoWorkConfigPath('work'),
    corePath
  )
}

// Report Meow's validation error without interpreting its tracing log format.
export async function testConfigFile(configPath: string, testCorePath?: string): Promise<void> {
  const corePath = testCorePath ?? mihomoCorePath()
  const execFilePromise = promisify(execFile)
  const env = {
    PATH: process.env.PATH
  }
  try {
    await execFilePromise(
      corePath,
      ['-t', '-f', configPath, '-d', mihomoTestDir(), '--no-external-plugins'],
      { env, timeout: 30000 }
    )
  } catch (error) {
    // The promisified execFile attaches stdout even when the binary never ran
    if (isSpawnFailure(error)) {
      throw new CoreError('binary-missing', error)
    }
    const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string }
    const message = (stderr || stdout).trim().split('\n').at(-1)
    throw new CoreError('config-invalid', message || error)
  }
}

export async function startNetworkDetection(): Promise<void> {
  const {
    onlyActiveDevice = false,
    networkDetectionBypass = [],
    networkDetectionInterval = 10,
    sysProxy = { enable: false },
    proxyMode = false
  } = await getAppConfig()
  const writeSysProxy = proxyMode && sysProxy.enable
  const device = (await getRuntimeConfig())?.tun?.device ?? defaultTunConfig.device
  if (networkDetectionTimer) {
    clearInterval(networkDetectionTimer)
  }
  const extendedBypass = networkDetectionBypass.concat(
    [device, 'lo', 'docker0', 'utun'].filter((item): item is string => item !== undefined)
  )

  networkDetectionTimer = setInterval(async () => {
    if (isAnyNetworkInterfaceUp(extendedBypass) && net.isOnline()) {
      if (networkDownHandled && !child) {
        const promises = await startCore()
        await Promise.all(promises)
        if (writeSysProxy) triggerSysProxy(true, onlyActiveDevice)
        networkDownHandled = false
      }
    } else {
      if (!networkDownHandled) {
        if (writeSysProxy) disableSysProxy(onlyActiveDevice)
        await stopCore()
        networkDownHandled = true
      }
    }
  }, networkDetectionInterval * 1000)
}

export async function stopNetworkDetection(): Promise<void> {
  if (networkDetectionTimer) {
    clearInterval(networkDetectionTimer)
    networkDetectionTimer = null
  }
}

function isAnyNetworkInterfaceUp(excludedKeywords: string[] = []): boolean {
  const interfaces = os.networkInterfaces()
  return Object.entries(interfaces).some(([name, ifaces]) => {
    if (excludedKeywords.some((keyword) => name.includes(keyword))) return false

    return ifaces?.some((iface) => {
      return !iface.internal && (iface.family === 'IPv4' || iface.family === 'IPv6')
    })
  })
}
