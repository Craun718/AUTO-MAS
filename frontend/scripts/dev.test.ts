import { fork } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { expect, test, vi } from 'vite-plus/test'

const require = createRequire(import.meta.url)
const launcher = fileURLToPath(new URL('./dev.cjs', import.meta.url))
const { ensureDevelopmentRuntime } = require(launcher) as {
  ensureDevelopmentRuntime: (
    root: string,
    env: NodeJS.ProcessEnv,
    platform: string
  ) => Promise<void>
}

test('development Runtime is verified on first download and reused offline', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'auto-mas-dev-runtime-'))
  const root = path.join(directory, 'frontend')
  const binary = Buffer.from('runtime fixture')
  const checksum = createHash('sha256').update(binary).digest('hex')
  const fetchMock = vi.fn(async (url: string) =>
    url.endsWith('SHA256SUMS.txt')
      ? new Response(`${checksum}  auto-mas-runtime-v1.2.3.exe\n`)
      : new Response(binary)
  )
  vi.stubGlobal('fetch', fetchMock)
  try {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.join(directory, 'res'))
    writeFileSync(path.join(directory, 'res/runtime-version.txt'), 'v1.2.3\n')
    const first: NodeJS.ProcessEnv = {}
    await ensureDevelopmentRuntime(root, first, 'win32')
    expect(readFileSync(first.AUTO_MAS_RUNTIME_EXE!)).toEqual(binary)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const second: NodeJS.ProcessEnv = {}
    await ensureDevelopmentRuntime(root, second, 'win32')
    expect(second.AUTO_MAS_RUNTIME_EXE).toBe(first.AUTO_MAS_RUNTIME_EXE)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const custom = { AUTO_MAS_RUNTIME_EXE: 'my-runtime.exe' }
    await ensureDevelopmentRuntime(root, custom, 'win32')
    expect(custom.AUTO_MAS_RUNTIME_EXE).toBe('my-runtime.exe')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a Runtime with an incorrect checksum is not cached', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'auto-mas-dev-runtime-'))
  const root = path.join(directory, 'frontend')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('SHA256SUMS.txt')
        ? new Response(`${'0'.repeat(64)}  auto-mas-runtime-v1.2.3.exe\n`)
        : new Response('wrong binary')
    )
  )
  try {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.join(directory, 'res'))
    writeFileSync(path.join(directory, 'res/runtime-version.txt'), 'v1.2.3\n')
    const env: NodeJS.ProcessEnv = {}
    await expect(ensureDevelopmentRuntime(root, env, 'win32')).rejects.toThrow('SHA-256')
    expect(env.AUTO_MAS_RUNTIME_EXE).toBeUndefined()
    expect(existsSync(path.join(root, 'node_modules/.cache/auto-mas-runtime/v1.2.3'))).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('relaunch from will-quit preserves arguments and waits for the launcher', () => {
  let exits = 0
  const app = Object.assign(new EventEmitter(), {
    relaunch: vi.fn(),
    quit() {
      for (const name of ['before-quit', 'will-quit']) {
        let prevented = false
        app.emit(name, { preventDefault: () => (prevented = true) })
        if (prevented) return
      }
      exits++
    },
  })
  class BrowserWindow {
    loadURL() {
      return Promise.resolve()
    }
  }
  const electron = { app, BrowserWindow }
  const moduleLoader = { _load: (_id: string) => electron }
  const child = Object.assign(new EventEmitter(), {
    versions: { electron: '43' },
    type: 'browser',
    send: vi.fn(),
  })
  runInNewContext(readFileSync(launcher, 'utf8'), {
    require: (id: string) => (id === 'node:module' ? moduleLoader : require(id)),
    process: child,
  })
  moduleLoader._load('electron')
  const options = { args: ['.', '--connect-existing-backend'] }
  let requested = false
  app.on('will-quit', () => {
    if (requested) return
    requested = true
    app.relaunch(options)
  })
  app.quit()
  expect(exits).toBe(0)
  expect(child.send).toHaveBeenCalledWith(
    { type: 'auto-mas-dev-relaunch', options },
    expect.any(Function)
  )
  child.emit('message', 'auto-mas-dev-relaunch-accepted')
  expect(exits).toBe(1)
})

test('Electron type checking reports changes without emitting and exits with its parent', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'auto-mas-dev-typecheck-'))
  const source = path.join(directory, 'probe.ts')
  writeFileSync(source, 'export const value: number = 1\n')
  writeFileSync(
    path.join(directory, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, types: [] }, files: ['probe.ts'] })
  )
  const child = fork(
    require.resolve('typescript/bin/tsc'),
    ['-p', path.join(directory, 'tsconfig.json'), '--noEmit', '--watch', '--preserveWatchOutput'],
    { execArgv: ['--require', launcher], silent: true, windowsHide: true }
  )
  let output = ''
  let failure: Error | undefined
  child.stdout?.on('data', data => (output += data))
  child.stderr?.on('data', data => (output += data))
  child.on('error', error => (failure = error))
  const waitForOutput = (pattern: RegExp) =>
    vi.waitFor(
      () => {
        if (failure) throw failure
        expect(output).toMatch(pattern)
      },
      { timeout: 10_000 }
    )
  try {
    await waitForOutput(/Found 0 errors/)
    output = ''
    writeFileSync(source, 'export const value: number = "invalid"\n')
    await waitForOutput(/TS2322/)
    output = ''
    writeFileSync(source, 'export const value: number = 2\n')
    await waitForOutput(/Found 0 errors/)
    expect(existsSync(path.join(directory, 'probe.js'))).toBe(false)
    child.disconnect()
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 5_000 })
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await vi.waitFor(
        () => expect(child.exitCode !== null || child.signalCode !== null).toBe(true),
        { timeout: 5_000 }
      )
    }
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
