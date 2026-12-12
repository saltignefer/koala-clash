import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  identifyCore,
  matchesCore,
  stopParkedCore,
  type ParkedCore
} from '../src/main/core/parkedCore'

const ps = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile: ps }))

const host = process
const record: ParkedCore = {
  pid: 71345,
  owner: 71344,
  binary: '/Applications/Koala Clash.app/Contents/Resources/sidecar/meow',
  workDir: '/Users/Test/Library/Application Support/Koala Clash/Работа',
  started: 'Sat Dec  5 10:50:53 2026'
}
const row = `71345   501   501 ${record.started}     meow             ${record.binary} -d ${record.workDir} --no-external-plugins --ext-ctl-unix /tmp/koala-meow-71344.sock\n`
const kill = vi.fn()
let output: string
let failure: NodeJS.ErrnoException | null

function setupPlatform(platform: NodeJS.Platform): void {
  vi.stubGlobal(
    'process',
    Object.create(host, {
      platform: { value: platform },
      pid: { value: 777 },
      getuid: { value: () => 501 },
      kill: { value: kill }
    })
  )
}

beforeEach(() => {
  setupPlatform('darwin')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  kill.mockReset()
  output = row
  failure = null
  ps.mockReset().mockImplementation((_command, _args, _options, reply) => {
    reply(failure, output, '')
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const identify = () => identifyCore(record.pid, record.owner, record.binary, record.workDir)

it('identifies a process with spaces, a single-digit day and a non-ASCII path', async () => {
  expect(await identify()).toEqual(record)
  expect(await matchesCore(record)).toBe(true)
  expect(ps).toHaveBeenCalledWith(
    '/bin/ps',
    ['-ww', '-p', '71345', '-o', 'pid=,ruid=,uid=,lstart=,ucomm=,command='],
    expect.objectContaining({ timeout: 750, env: { LC_TIME: 'C', LC_CTYPE: 'UTF-8', TZ: 'UTC' } }),
    expect.any(Function)
  )
})

it.each([
  { pid: 0 },
  { pid: -1 },
  { pid: 1 },
  { pid: 777 },
  { pid: 4.5 },
  { pid: 2147483648 },
  { owner: 1 },
  { owner: 71345 },
  { binary: '/tmp/other' },
  { binary: 'meow' },
  { workDir: 'relative' },
  { workDir: '/tmp/fake\ncommand' },
  { started: '' }
])('ignores invalid handoff data %o', async (change) => {
  await stopParkedCore({ ...record, ...change })
  expect(ps).not.toHaveBeenCalled()
  expect(kill).not.toHaveBeenCalled()
})

it.each([
  row.replace('71345', '71346'),
  row.replace('501   501', '502   501'),
  row.replace('501   501', '501   0'),
  row.replace('10:50:53', '10:50:54'),
  row.replace(' meow ', ' node '),
  row.replace('/Applications/', '/tmp/'),
  row.replace('Работа', 'Other'),
  row.replace('71344.sock', '71343.sock'),
  row.replace(' --no-external-plugins', ''),
  row.replace('.sock', '.sock --foo'),
  row + row,
  ''
])('never signals a stale or unrelated process (case %#)', async (line) => {
  output = line
  expect(await matchesCore(record)).toBe(false)
  await stopParkedCore(record)
  expect(kill).not.toHaveBeenCalled()
})

it('never signals or inspects on other platforms', async () => {
  setupPlatform('linux')
  expect(await identify()).toBeNull()
  await stopParkedCore(record)
  expect(ps).not.toHaveBeenCalled()
  expect(kill).not.toHaveBeenCalled()
})

it('stops escalation when a pid is reused after the first signal', async () => {
  kill.mockImplementationOnce(() => {
    output = row.replace('10:50:53', '10:50:54')
  })
  const stopping = stopParkedCore(record)
  await vi.advanceTimersByTimeAsync(7000)
  await stopping
  expect(kill.mock.calls).toEqual([[record.pid, 'SIGINT']])
})

it('escalates only for an unchanged process, then detects disappearance', async () => {
  kill.mockImplementation((_pid, signal) => {
    if (signal === 'SIGKILL') {
      output = ''
      failure = Object.assign(new Error('exit 1'), { code: 1 }) as unknown as NodeJS.ErrnoException
    }
  })
  const stopping = stopParkedCore(record)
  await vi.advanceTimersByTimeAsync(7000)
  await stopping
  expect(kill.mock.calls).toEqual([
    [record.pid, 'SIGINT'],
    [record.pid, 'SIGTERM'],
    [record.pid, 'SIGKILL']
  ])
  expect(vi.getTimerCount()).toBe(0)
})

it('bounded shutdown reports a process that never exits', async () => {
  const rejection = expect(stopParkedCore(record)).rejects.toThrow('shutdown deadline')
  await vi.advanceTimersByTimeAsync(7000)
  await rejection
  expect(kill).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not treat a ps timeout as a confirmed shutdown', async () => {
  failure = new Error('timeout')
  expect(await identify()).toBeNull()
  expect(await matchesCore(record)).toBe(false)
  await expect(stopParkedCore(record)).rejects.toThrow('timeout')
  expect(kill).not.toHaveBeenCalled()
})

it('handles a process exiting between inspection and signal delivery', async () => {
  kill.mockImplementationOnce(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' })
  })
  await stopParkedCore(record)
  expect(kill).toHaveBeenCalledOnce()
})
