#!/usr/bin/env node

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  unlinkSync,
} from 'node:fs'
import { connect } from 'node:net'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'

const tokenShape = /^[A-Za-z0-9_-]{43}$/
const planShape = /^[A-Za-z0-9_-]{32}$/
const versionShape = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/
const versionLineShape = /^(?:[A-Za-z][A-Za-z0-9_-]*[ \t]+)?v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/
const runtimes = new Set(['codex', 'claude-code', 'pi'])
const fixedOptions = new Set([
  '--socket',
  '--token-file',
  '--plan',
  '--runtime',
  '--runtime-version',
  '--node',
  '--session',
  '--generation',
  '--runtime-generation',
])
const maximumResponseBytes = 65536
const requestTimeoutMs = 5000
const maximumVersionOutputBytes = 4096
const versionTimeoutMs = 5000

interface WrapperArguments {
  socketPath: string
  tokenFile: string
  planId: string
  runtime: string
  runtimeVersion: string
  nodeId: string
  session: string
  generation: number
  runtimeGeneration: string
  command: string
  args: string[]
}

function fail(): never {
  process.stderr.write('OpenRigWeb runtime credential unavailable\n')
  process.exit(1)
}

function safeText(value: string | undefined, maximum = 300) {
  if (
    !value ||
    value.length > maximum ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    fail()
  return value
}

function absolutePath(value: string | undefined, maximum: number) {
  const path = safeText(value, maximum)
  if (!path.startsWith('/') || path.includes('\0')) fail()
  return path
}

function parseArguments(argv: string[]): WrapperArguments {
  const separator = argv.indexOf('--')
  if (separator < 0) fail()
  const optionArgs = argv.slice(0, separator)
  const commandArgs = argv.slice(separator + 1)
  if (!optionArgs.length || optionArgs.length % 2 !== 0 || !commandArgs.length) fail()

  const values = new Map<string, string>()
  for (let index = 0; index < optionArgs.length; index += 2) {
    const name = optionArgs[index]
    const value = optionArgs[index + 1]
    if (!fixedOptions.has(name) || values.has(name)) fail()
    values.set(name, value)
  }
  if (values.size !== fixedOptions.size) fail()

  const generationText = values.get('--generation')!
  if (!/^(?:0|[1-9]\d{0,14})$/.test(generationText)) fail()
  const generation = Number(generationText)
  if (!Number.isSafeInteger(generation)) fail()
  const planId = values.get('--plan')!
  const runtime = values.get('--runtime')!
  if (!planShape.test(planId) || !runtimes.has(runtime)) fail()
  const runtimeVersion = values.get('--runtime-version')!
  if (!versionShape.test(runtimeVersion)) fail()

  const command = commandArgs[0]
  if (!command || !command.startsWith('/') || /[\x00\r\n]/.test(command)) fail()
  return {
    socketPath: absolutePath(values.get('--socket'), 96),
    tokenFile: absolutePath(values.get('--token-file'), 4096),
    planId,
    runtime,
    runtimeVersion,
    nodeId: safeText(values.get('--node')),
    session: safeText(values.get('--session')),
    generation,
    runtimeGeneration: safeText(values.get('--runtime-generation'), 300),
    command,
    args: commandArgs.slice(1),
  }
}

function probeRuntimeVersion(command: string, expected: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Version probing happens before the credential request. The candidate
    // executable receives neither the service environment nor any provider
    // secret. Its own Node interpreter may still be resolved from a narrow,
    // fixed PATH when OpenRig appended a package launcher with an env shebang.
    const path = [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':')
    const child = spawn(command, ['--version'], {
      env: { PATH: path, LANG: 'C', LC_ALL: 'C' },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const output: Buffer[] = []
    const errors: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    const finish = (value?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (value) resolve(value)
      else reject(new Error())
    }
    const stop = () => {
      if (!child.killed) child.kill('SIGKILL')
      finish()
    }
    const timer = setTimeout(stop, versionTimeoutMs)
    timer.unref()
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > maximumVersionOutputBytes) {
        stop()
        return
      }
      output.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > maximumVersionOutputBytes) stop()
      else errors.push(chunk)
    })
    child.once('error', () => finish())
    child.once('close', (code, signal) => {
      if (settled) return
      if (code !== 0 || signal !== null || errors.length) {
        finish()
        return
      }
      const line = Buffer.concat(output).toString('utf8').trim()
      const match = line.match(versionLineShape)
      if (!match || match[1] !== expected) finish()
      else finish(match[1])
    })
  })
}

function consumeGrant(path: string) {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const entry = fstatSync(fd)
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (
      !entry.isFile() ||
      (entry.mode & 0o077) !== 0 ||
      (uid !== undefined && entry.uid !== uid) ||
      entry.size > 43
    )
      fail()
    const token = readFileSync(fd, 'utf8')
    if (!tokenShape.test(token)) fail()
    try {
      unlinkSync(path)
    } catch {
      fail()
    }
    return token
  } catch {
    fail()
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function requestCredential(
  options: WrapperArguments,
  grantToken: string,
): Promise<{ credentialEnv: string; secret: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(options.socketPath)
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const finish = (value: { credentialEnv: string; secret: string } | undefined) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (value) resolve(value)
      else reject(new Error())
    }
    socket.setTimeout(requestTimeoutMs, () => finish(undefined))
    socket.on('connect', () => {
      socket.end(
        JSON.stringify({
          planId: options.planId,
          grantToken,
          runtime: options.runtime,
          nodeId: options.nodeId,
          session: options.session,
          generation: options.generation,
          runtimeGeneration: options.runtimeGeneration,
        }),
      )
    })
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maximumResponseBytes) {
        finish(undefined)
        return
      }
      chunks.push(chunk)
    })
    socket.on('error', () => finish(undefined))
    socket.on('close', () => {
      if (settled) return
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        const keys = Object.keys(value).sort()
        if (
          keys.length !== 3 ||
          keys[0] !== 'credentialEnv' ||
          keys[1] !== 'ok' ||
          keys[2] !== 'secret' ||
          value.ok !== true ||
          typeof value.credentialEnv !== 'string' ||
          !/^[A-Z][A-Z0-9_]{2,80}$/.test(value.credentialEnv) ||
          typeof value.secret !== 'string' ||
          !value.secret ||
          value.secret.length > 16384 ||
          /[\x00-\x1f\x7f]/.test(value.secret)
        ) {
          finish(undefined)
          return
        }
        finish({ credentialEnv: value.credentialEnv, secret: value.secret })
      } catch {
        finish(undefined)
      }
    })
  })
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const runtimeVersion = await probeRuntimeVersion(options.command, options.runtimeVersion)
  const grantToken = consumeGrant(options.tokenFile)
  const credential = await requestCredential({ ...options, runtimeGeneration: runtimeVersion }, grantToken)
  type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never
  const execve = (process as unknown as { execve?: Execve }).execve
  if (typeof execve !== 'function') fail()
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    [credential.credentialEnv]: credential.secret,
  }
  execve(options.command, [options.command, ...options.args], environment)
}

void main().catch(fail)
