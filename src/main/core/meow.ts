import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AxiosInstance } from 'axios'

export function meowArgs(
  directory: string,
  endpoint: string,
  platform = process.platform
): string[] {
  return [
    '-d',
    directory,
    '--no-external-plugins',
    platform === 'win32' ? '--ext-ctl-pipe' : '--ext-ctl-unix',
    endpoint
  ]
}

// Meow can keep running if binding one of its controllers failed. A log line or a
// running process is insufficient, and release builds do not support post-up.
export async function waitForMeow(
  client: AxiosInstance,
  signal: AbortSignal,
  timeout = 60_000
): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const options = { signal, timeout: Math.min(1000, Math.max(1, deadline - Date.now())) }
    try {
      const hello = await client.get<unknown, { hello: string }>('/', options)
      if (hello.hello !== 'meow') throw new Error('Unexpected controller')
      const info = await client.get<unknown, { version: string }>('/version', options)
      if (info.version) return
    } catch {
      signal.throwIfAborted()
    }
    await sleep(Math.min(150, Math.max(0, deadline - Date.now())), undefined, { signal })
  }
  throw new Error('meow-rs controller did not respond in time')
}

// A PUT can update rules, providers and DNS, but these settings are applied at startup.
// Keep a snapshot of what was launched, separate from the most recently generated YAML.
const startupKeys = [
  'port',
  'socks-port',
  'mixed-port',
  'redir-port',
  'tproxy-port',
  'listeners',
  'allow-lan',
  'bind-address',
  'lan-allowed-ips',
  'lan-disallowed-ips',
  'authentication',
  'skip-auth-prefixes',
  'external-controller',
  'external-controller-tls',
  'external-controller-cors',
  'secret',
  'tls',
  'geodata',
  'geox-url',
  'geo-auto-update',
  'geo-update-interval',
  'max-connections',
  'sniffer',
  'tun'
]

export function startupSettings(
  workDir: string,
  config: Partial<MihomoConfig> | undefined
): unknown[] {
  const values = config as Record<string, unknown> | undefined
  return [workDir, ...startupKeys.map((key) => structuredClone(values?.[key]))]
}

export function needsRestart(before: unknown[], after: unknown[]): boolean {
  return !isDeepStrictEqual(before, after)
}
