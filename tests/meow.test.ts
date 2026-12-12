import type { AxiosInstance } from 'axios'
import { expect, it, vi } from 'vitest'
import { meowArgs, needsRestart, startupSettings, waitForMeow } from '../src/main/core/meow'

it('uses Meow flags for each IPC transport without shell hooks', () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    expect(meowArgs('test folder', 'test socket', platform)).toEqual([
      '-d',
      'test folder',
      '--no-external-plugins',
      platform === 'win32' ? '--ext-ctl-pipe' : '--ext-ctl-unix',
      'test socket'
    ])
  }
})

it('requires a new process for listeners, workdir, TUN and controller changes, but not routing edits', () => {
  const original = startupSettings('folder', { 'mixed-port': 9080, mode: 'rule' })
  expect(
    needsRestart(original, startupSettings('folder', { 'mixed-port': 9080, mode: 'global' }))
  ).toBe(false)
  for (const patch of [
    { 'mixed-port': 9081 },
    { 'allow-lan': true },
    { secret: 'fixture' },
    { tun: { enable: true } }
  ]) {
    expect(
      needsRestart(original, startupSettings('folder', { 'mixed-port': 9080, ...patch }))
    ).toBe(true)
  }
  expect(needsRestart(original, startupSettings('other', { 'mixed-port': 9080 }))).toBe(true)
})

it('does not accept an unrelated process on the controller endpoint', async () => {
  const get = vi.fn().mockResolvedValue({ hello: 'other' })
  await expect(
    waitForMeow({ get } as unknown as AxiosInstance, new AbortController().signal, 25)
  ).rejects.toThrow('controller did not respond')
  expect(get).not.toHaveBeenCalledWith('/version', expect.anything())
})
