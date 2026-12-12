import { execFile } from 'node:child_process'
import { posix } from 'node:path'
import { meowArgs } from './meow'

export interface ParkedCore {
  pid: number
  // PID of the Electron instance that chose the socket, not the current parent or UID.
  owner: number
  binary: string
  workDir: string
  started: string
}

function validPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff
}

function validPath(path: string): boolean {
  return typeof path === 'string' && posix.isAbsolute(path) && !/[\r\n\0]/.test(path)
}

async function inspectCore(
  pid: number,
  owner: number,
  binary: string,
  workDir: string
): Promise<ParkedCore | null> {
  if (
    process.platform !== 'darwin' ||
    !validPid(pid) ||
    !validPid(owner) ||
    pid === process.pid ||
    pid === owner ||
    !validPath(binary) ||
    posix.basename(binary) !== 'meow' ||
    !validPath(workDir)
  )
    return null

  // Darwin truncates every command column except the last one. Keep the kernel's
  // short name and the full invocation together in a single process snapshot.
  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      '/bin/ps',
      ['-ww', '-p', String(pid), '-o', 'pid=,ruid=,uid=,lstart=,ucomm=,command='],
      {
        env: { LC_TIME: 'C', LC_CTYPE: 'UTF-8', TZ: 'UTC' },
        timeout: 750,
        killSignal: 'SIGKILL'
      },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout)
        else if (error.code === 1 && !stdout && !stderr)
          resolve('') // exited
        else reject(error)
      }
    )
  })
  const row =
    /^ *(\d+) +(\d+) +(\d+) +([A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}) +meow +(.+)\n?$/.exec(
      output
    )
  const uid = process.getuid?.()
  if (!row || Number(row[1]) !== pid || Number(row[2]) !== uid || Number(row[3]) !== uid)
    return null
  const args = meowArgs(workDir, `/tmp/koala-meow-${owner}.sock`, 'darwin')
  if (row[5] !== [binary, ...args].join(' ')) return null
  return { pid, owner, binary, workDir, started: row[4] }
}

export async function identifyCore(
  pid: number,
  owner: number,
  binary: string,
  workDir: string
): Promise<ParkedCore | null> {
  return inspectCore(pid, owner, binary, workDir).catch(() => null)
}

async function sameProcess(record: ParkedCore): Promise<boolean> {
  if (!record?.started || typeof record.started !== 'string') return false
  const { pid, owner, binary, workDir } = record
  const current = await inspectCore(pid, owner, binary, workDir)
  return current?.started === record.started
}

export async function matchesCore(record: ParkedCore): Promise<boolean> {
  return sameProcess(record).catch(() => false)
}

// No ChildProcess survives the Electron restart. Recheck the complete identity
// immediately before each signal. Propagate inspection failures so the caller can
// retain the handoff record instead of starting a second core on the same ports.
export async function stopParkedCore(record: ParkedCore): Promise<void> {
  const target = { ...record }
  const steps = [
    ['SIGINT', 3000],
    ['SIGTERM', 3000],
    ['SIGKILL', 500]
  ] as const
  for (const [signal, grace] of steps) {
    if (!(await sameProcess(target))) return
    try {
      process.kill(target.pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    const deadline = performance.now() + grace
    while (performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 125))
      if (!(await sameProcess(target))) return
    }
  }
  throw new Error('Meow did not exit after the shutdown deadline')
}
