import { afterEach, expect, it, vi } from 'vitest'
import { canEnableTun, setConnectionEnabled } from '@renderer/utils/connection'

const { service, runtime, reload } = vi.hoisted(() => ({
  service: vi.fn<() => Promise<boolean>>(),
  runtime: { platform: 'linux' },
  reload: vi.fn()
}))
vi.mock('@renderer/utils/init', () => runtime)
vi.mock('@renderer/utils/ipc', () => ({
  testServiceConnection: service,
  mihomoHotReloadConfig: reload,
  updateTrayIcon: vi.fn()
}))

afterEach(() => {
  runtime.platform = 'linux'
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function fixture(mode: AppConfig['corePermissionMode']) {
  return {
    appConfig: { mainSwitchMode: 'tun', corePermissionMode: mode } as AppConfig,
    mixedPort: 7890,
    onTunUnavailable: vi.fn(),
    patchAppConfig: vi.fn(),
    patchControledMihomoConfig: vi.fn()
  }
}

it.each(['linux', 'darwin'])('avoids changing TUN on %s without a running service', async (os) => {
  runtime.platform = os
  const standard = fixture('elevated')
  await setConnectionEnabled(true, standard)
  expect(standard.onTunUnavailable).toHaveBeenCalledOnce()
  expect(standard.patchControledMihomoConfig).not.toHaveBeenCalled()
  expect(service).not.toHaveBeenCalled()
  const stopped = fixture('service')
  service.mockRejectedValueOnce(new Error('not running'))
  await setConnectionEnabled(true, stopped)
  expect(stopped.onTunUnavailable).toHaveBeenCalledOnce()
  expect(stopped.patchControledMihomoConfig).not.toHaveBeenCalled()
  expect(reload).not.toHaveBeenCalled()
  service.mockResolvedValueOnce(true)
  expect(await canEnableTun(stopped.appConfig)).toBe(true)
})

it('allows switching off TUN even after the service becomes unavailable', async () => {
  vi.stubGlobal('window', { electron: { ipcRenderer: { send: vi.fn() } } })
  const deps = fixture('elevated')
  await setConnectionEnabled(false, { ...deps, controledMihomoConfig: { tun: { enable: true } } })
  expect(deps.patchControledMihomoConfig).toHaveBeenCalledWith({ tun: { enable: false } })
  expect(service).not.toHaveBeenCalled()
  expect(reload).toHaveBeenCalledOnce()
})

it('keeps the Windows task scheduler path independent of the service', async () => {
  runtime.platform = 'win32'
  expect(await canEnableTun(fixture('elevated').appConfig)).toBe(true)
  expect(service).not.toHaveBeenCalled()
})
