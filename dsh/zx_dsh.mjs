// DeepSeek Harness（DSH）SDK 调用模块
// 通过本机已登录的 DeepSeek Harness 桌面端内置 SDK 服务判分，不额外填写 API Key。
// 设计要点：
// - 每次调用使用独立的临时 DSH_HOME，调用结束即删除（答题卡图片、会话记录不留在磁盘上）。
// - 通过 --patch 精简系统提示词并关掉工具/联网/遥测/会话日志上传等无关能力，提高速度、减少请求内容。
// - 不读取也不打印登录凭据内容，只把本机已有的 .credentials.yaml 路径交给 DSH 凭据插件。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const DSH_PROVIDER = process.env.ZX_DSH_PROVIDER || 'deepseek-account'
export const DSH_MODEL = process.env.ZX_DSH_MODEL || 'deepseek-flash'
export const DSH_REASONING = process.env.ZX_DSH_REASONING || 'low'

// 关闭的工具、联网、技能、计划任务、遥测等插件。DSH 升级后工具类插件还会按 id 动态追加。
const DISABLE_IDS = [
  'office-kit', 'tool-office', 'workspace-dependencies', 'skill-office', 'connection', 'file-upload',
  'workspace', 'schedule', 'time-context', 'tool-schedule', 'tool-ask-user', 'present',
  'file-reference-local', 'deliverable-file-references',
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-todo',
  'tool-goal', 'tool-agent-team', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork',
  'tool-workflow', 'tool-web', 'tool-plugin-manager', 'tool-working-directory', 'tool-executor-ptc',
  'skill', 'skill-filesystem', 'agent-instructions', 'commands', 'command-feedback', 'command-goal',
  'command-compact', 'goal', 'goal-round-driver', 'plan-mode', 'subagent', 'agent-team',
  'subagent-spawn-in-process', 'subagent-fork-in-process', 'ptc-runtime', 'workflow-ptc',
  'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'mcp-resources',
  'plugin-manager', 'plugin-package-inventory-deepseek', 'repeat-tool-reminder', 'timeout-policy',
  'spill-local', 'spill-policy', 'session-checkpoint-policy', 'tool-result-pruner', 'image-offload',
  'jobs',
  // 隐私相关：不把会话日志附带到官方模型请求里，也不启用 OTel 遥测/日志上传。
  'session-log-deepseek', 'session-telemetry-otel', 'otel',
]

const PERSONA_PREFIX = '你是阅卷辅助模型。严格按用户消息要求输出，不调用工具。'

let cachedInstall = null
let cachedDisableIds = null
let queue = Promise.resolve()

function isFile(p) {
  try { return existsSync(p) && statSync(p).isFile() } catch { return false }
}

function cleanPath(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  // 注册表 DisplayIcon 可能形如 "D:\...\DeepSeek Harness.exe",0
  s = s.replace(/^"(.*)"(?:,\d+)?$/, '$1').replace(/,\d+$/, '')
  return s
}

function asExe(raw) {
  const s = cleanPath(raw)
  if (!s) return ''
  if (s.toLowerCase().endsWith('.exe')) return s
  return path.join(s, 'DeepSeek Harness.exe')
}

function findViaRegistry() {
  if (process.platform !== 'win32') return []
  try {
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      '$out=@()',
      "$roots=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall')",
      'foreach($root in $roots){',
      '  Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {',
      '    $p=Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue',
      "    if($p -and $p.DisplayName -match 'DeepSeek Harness'){",
      '      if($p.InstallLocation){ $out += $p.InstallLocation }',
      '      if($p.DisplayIcon){ $out += $p.DisplayIcon }',
      '    }',
      '  }',
      '}',
      '$out | Select-Object -Unique',
    ].join('; ')
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024,
    })
    if (r && r.status === 0) {
      return String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    }
  } catch {}
  return []
}

function locateInstall() {
  if (cachedInstall) return cachedInstall
  const candidates = []
  if (process.env.ZX_DSH_EXE) candidates.push(process.env.ZX_DSH_EXE)
  if (process.env.ZX_DSH_DIR) candidates.push(process.env.ZX_DSH_DIR)
  candidates.push(...findViaRegistry())
  const local = process.env.LOCALAPPDATA || ''
  candidates.push(
    local && path.join(local, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    local && path.join(local, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  )
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    candidates.push(letter + ':\\DeepSeek Harness\\DeepSeek Harness.exe')
  }
  for (const raw of candidates) {
    const exe = asExe(raw)
    if (!exe || !isFile(exe)) continue
    // cli.js 在 app.asar 内，普通 Node 的 fs 看不到；Electron（ELECTRON_RUN_AS_NODE=1）可以读取。
    const appAsar = path.join(path.dirname(exe), 'resources', 'app.asar')
    if (isFile(appAsar)) {
      const cli = path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
      cachedInstall = { exe, cli, dir: path.dirname(exe) }
      return cachedInstall
    }
  }
  throw new Error('未找到 DeepSeek Harness 桌面端。请先安装并登录 DeepSeek Harness（也可用环境变量 ZX_DSH_EXE 指定 "DeepSeek Harness.exe" 的路径）。')
}

function credentialsPath() {
  if (process.env.ZX_DSH_CREDENTIALS) return path.resolve(process.env.ZX_DSH_CREDENTIALS)
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, '.credentials.yaml')
}

function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }) } catch {}
}

function discoverDisableIds(dsh) {
  if (cachedDisableIds) return cachedDisableIds
  try {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'zx-dsh-dump-'))
    try {
      const r = spawnSync(dsh.exe, ['--expose-internals', dsh.cli, '--profile', 'sdk', '--dump-config'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: tmp },
        encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
      })
      const ids = r && r.status === 0
        ? [...String(r.stdout || '').matchAll(/^- id: (.+)$/gm)].map((m) => m[1].trim().replace(/^["']|["']$/g, ''))
        : []
      if (ids.length) {
        const found = new Set(ids)
        const disabled = new Set(DISABLE_IDS.filter((id) => found.has(id)))
        for (const id of ids) {
          // 默认执行器必须保留，否则 agent 启动时报 "selected tool executor is unavailable"。
          if (/^(tool-|command-)/.test(id) && id !== 'tool-executor-native') disabled.add(id)
        }
        cachedDisableIds = [...disabled]
        return cachedDisableIds
      }
    } finally { safeRm(tmp) }
  } catch {}
  cachedDisableIds = [...new Set(DISABLE_IDS)]
  return cachedDisableIds
}

function buildPatch(dsh, home) {
  const ids = discoverDisableIds(dsh)
  return [
    '- id: system-prompt',
    '  config:',
    '    includeHarnessIdentity: false',
    '    includeRuntimeContext: false',
    '    personaPrefix: ' + JSON.stringify(PERSONA_PREFIX),
    ...ids.flatMap((id) => ['- id: ' + id, '  disabled: true']),
    '- id: credentials',
    '  config:',
    '    path: ' + JSON.stringify(credentialsPath()),
    '- id: session-persistence-jsonl',
    '  config:',
    '    root: ' + JSON.stringify(path.join(home, 'sessions')),
    '',
  ].join('\n')
}

function normalizeMime(mime) {
  let m = String(mime || 'image/jpeg').split(';')[0].trim().toLowerCase()
  if (m === 'image/jpg') m = 'image/jpeg'
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(m)) {
    throw new Error('不支持图片格式 ' + (m || '?') + '（仅支持 PNG/JPEG/WebP/GIF）')
  }
  return m
}

function imageBlockFromDataUrl(url) {
  const s = String(url || '')
  const m = /^data:([^;,]+)?((?:;[^,]*)*),([\s\S]*)$/.exec(s)
  if (!m) throw new Error('图片不是有效的 data URL')
  const mimeType = normalizeMime(m[1] || 'image/jpeg')
  const isBase64 = /;base64(?:;|$)/i.test(m[2] || '')
  let data
  if (isBase64) data = m[3].replace(/\s+/g, '')
  else {
    try { data = Buffer.from(decodeURIComponent(m[3]), 'utf8').toString('base64') }
    catch { data = Buffer.from(m[3], 'utf8').toString('base64') }
  }
  if (!data) throw new Error('图片内容为空')
  return { type: 'image', data, mimeType }
}

function imageBlock(part) {
  if (part.data && part.mimeType) {
    return { type: 'image', data: String(part.data).replace(/\s+/g, ''), mimeType: normalizeMime(part.mimeType) }
  }
  if (part.source && part.source.type === 'base64' && part.source.data) {
    return { type: 'image', data: String(part.source.data).replace(/\s+/g, ''), mimeType: normalizeMime(part.source.media_type) }
  }
  if (part.url) return imageBlockFromDataUrl(part.url)
  throw new Error('图片内容格式不支持')
}

// 把服务端常用的 OpenAI 风格 messages 转成 DSH SDK 的 contentBlocks。
function toContentBlocks(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('没有要发送给模型的内容')
  const blocks = []
  for (const m of messages) {
    if (!m) continue
    const role = String(m.role || 'user')
    const mark = role === 'user' ? '' : ('[' + role + ']\n')
    let prefixed = false
    const addText = (text) => {
      const t = String(text == null ? '' : text)
      if (!t) return
      blocks.push({ type: 'text', text: (!prefixed ? mark : '') + t })
      prefixed = true
    }
    const c = m.content
    if (typeof c === 'string') { addText(c); continue }
    if (!Array.isArray(c)) continue
    for (const part of c) {
      if (!part) continue
      if (part.type === 'text') addText(part.text)
      else if (part.type === 'image_url') {
        const u = typeof part.image_url === 'string' ? part.image_url : (part.image_url && part.image_url.url)
        blocks.push(imageBlockFromDataUrl(u))
      } else if (part.type === 'image') blocks.push(imageBlock(part))
      else if (part.type === 'input_text') addText(part.text)
      else if (part.type === 'input_image') blocks.push(imageBlockFromDataUrl(part.image_url))
    }
  }
  if (!blocks.length) throw new Error('没有可发送的文本或图片')
  return blocks
}

function rpcErrText(error) {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error
  const parts = []
  if (error.message) parts.push(String(error.message))
  if (error.code !== undefined) parts.push('code=' + error.code)
  if (error.data !== undefined) {
    const d = typeof error.data === 'string' ? error.data : JSON.stringify(error.data)
    if (d) parts.push(d.slice(0, 400))
  }
  return parts.join(' ') || JSON.stringify(error).slice(0, 400)
}

function friendlyError(err) {
  const raw = String((err && err.message) || err || '')
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (/ACCOUNT_SIGN_IN_REQUIRED|sign.?in|not signed|未登录|unauthor/i.test(oneLine)) {
    return new Error('DeepSeek Harness 未登录或登录已失效，请打开 DeepSeek Harness 桌面端登录 DeepSeek 账号后重试。')
  }
  if (/^未找到 DeepSeek Harness|^不支持图片|^图片|^没有/.test(oneLine)) return new Error(oneLine.slice(0, 600))
  if (/DeepSeek Harness .*(超时|提前退出|无法启动)|模型没有返回|DeepSeek Harness 调用失败|DeepSeek Harness 未/.test(oneLine)) return new Error(oneLine.slice(0, 800))
  return new Error('DeepSeek Harness 调用失败：' + oneLine.slice(0, 800))
}

function enqueue(fn) {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

async function runOne(dsh, blocks, { model, maxTokens, timeoutMs, reasoningEffort }) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'zx-dsh-'))
  const sessionId = 'zx-' + crypto.randomUUID()
  const creds = credentialsPath()
  const st = isFile(creds) ? statSync(creds).size : 0
  if (!st) {
    safeRm(home)
    throw new Error('DeepSeek Harness 未登录：未找到登录凭据。请打开 DeepSeek Harness 桌面端，登录 DeepSeek 账号后再试。')
  }

  let child = null
  let exited = false
  let timedOut = false
  let stderr = ''
  let stdoutBuf = ''
  let nextId = 1
  const pending = new Map()
  let content = ''
  let reasoningLen = 0
  let turnError = ''

  const cleanupPending = (err) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    pending.clear()
  }

  const exitError = () => {
    const tail = stderr.replace(/\s+/g, ' ').trim().slice(-500)
    const code = child ? child.exitCode : null
    const sig = child ? child.signalCode : null
    return new Error('DeepSeek Harness 提前退出' + (code !== null ? '（' + code + (sig ? '/' + sig : '') + '）' : '') + (tail ? '：' + tail : ''))
  }

  const request = (method, params, waitMs) => new Promise((resolve, reject) => {
    if (exited) { reject(exitError()); return }
    const id = nextId++
    const timer = setTimeout(() => {
      if (!pending.has(id)) return
      pending.delete(id)
      reject(new Error('DeepSeek Harness RPC 超时：' + method))
    }, Math.max(500, waitMs))
    pending.set(id, { resolve, reject, timer })
    try {
      const obj = params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }
      child.stdin.write(JSON.stringify(obj) + '\n')
    } catch (e) {
      clearTimeout(timer)
      pending.delete(id)
      reject(e)
    }
  })

  let totalTimer = null
  try {
    const patchFile = path.join(home, 'patch.yml')
    writeFileSync(patchFile, buildPatch(dsh, home), 'utf8')
    // 给模型的输出预算至少 2048，防止推理 token 把短回答挤没；API 仍会按提示词输出简短结果。
    const outTokens = Math.min(65536, Math.max(2048, Number(maxTokens) || 8192))

    child = spawn(dsh.exe, ['--expose-internals', dsh.cli, '--profile', 'sdk', '--patch', patchFile], {
      cwd: home,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000) })
    child.on('error', (e) => {
      exited = true
      cleanupPending(new Error('DeepSeek Harness 无法启动：' + (e && e.message ? e.message : e)))
    })
    child.on('exit', () => {
      exited = true
      cleanupPending(timedOut ? new Error('DeepSeek Harness 调用超时') : exitError())
    })
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, '').trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && msg.method === undefined) {
          const p = pending.get(msg.id)
          if (p) {
            pending.delete(msg.id)
            clearTimeout(p.timer)
            if (msg.error) p.reject(new Error(rpcErrText(msg.error)))
            else p.resolve(msg.result)
          }
        } else if (msg.method === 'session.event') {
          const e = msg.params && msg.params.event
          if (!e || (msg.params.sessionId && msg.params.sessionId !== sessionId)) continue
          if (e.type === 'assistant/message') {
            const mc = e.data && e.data.message && e.data.message.content
            if (Array.isArray(mc)) {
              for (const b of mc) {
                if (!b) continue
                if (b.type === 'text' && typeof b.text === 'string') content += b.text
                else if (b.type === 'reasoning' && typeof b.text === 'string') reasoningLen += b.text.length
              }
            }
          } else if (e.type === 'turn/end') {
            const reason = e.data && e.data.reason
            if (reason && reason.kind && reason.kind !== 'completed') {
              turnError = 'DeepSeek Harness 模型没有正常完成：' + JSON.stringify(reason).slice(0, 300)
            }
          }
        } else if (msg.id !== undefined && msg.method !== undefined) {
          // 本模块不需要工具/提问，对服务端反向请求统一回 method not found，避免等待。
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported in grading client' } }) + '\n')
          } catch {}
        }
      }
    })

    totalTimer = setTimeout(() => {
      timedOut = true
      cleanupPending(new Error('DeepSeek Harness 调用超时'))
      try { child.kill() } catch {}
    }, Math.max(1000, timeoutMs))

    // 启动前打一个很短的间隔，避免窗口瞬间闪烁空转（不等待；只是让事件循环就绪）。
    await request('initialize', {
      cwd: home,
      provider: process.env.ZX_DSH_PROVIDER || DSH_PROVIDER,
      model,
      reasoningEffort,
      maxTokens: outTokens,
    }, timeoutMs)
    const sessionIdFixed = sessionId
    await request('session/prompt', { sessionId: sessionIdFixed, contentBlocks: blocks }, timeoutMs)
    await request('session/wait', { sessionId: sessionIdFixed }, timeoutMs)
    if (turnError) throw new Error(turnError)
    if (!content) throw new Error('DeepSeek Harness 模型没有返回文本内容')
    return { content, reasoningLen }
  } catch (err) {
    throw friendlyError(err)
  } finally {
    if (totalTimer) clearTimeout(totalTimer)
    cleanupPending(new Error('DeepSeek Harness 调用结束'))
    if (child && !exited) {
      try { await request('shutdown', undefined, 1500) } catch {}
      const waitStart = Date.now()
      while (!exited && Date.now() - waitStart < 2500) await new Promise((r) => setTimeout(r, 80))
      if (!exited) { try { child.kill() } catch {} }
      const killStart = Date.now()
      while (!exited && Date.now() - killStart < 1500) await new Promise((r) => setTimeout(r, 80))
    }
    try { if (child && child.stdin) child.stdin.end() } catch {}
    try { if (child && !exited) child.kill() } catch {}
    safeRm(home)
  }
}

export function getDshInfo() {
  const dsh = locateInstall()
  const creds = credentialsPath()
  let credOk = false
  try { credOk = isFile(creds) && statSync(creds).size > 0 } catch {}
  return {
    exe: dsh.exe,
    cli: dsh.cli,
    provider: process.env.ZX_DSH_PROVIDER || DSH_PROVIDER,
    model: process.env.ZX_DSH_MODEL || DSH_MODEL,
    credentialsPresent: credOk,
  }
}

export function dshChat({ messages, model = process.env.ZX_DSH_MODEL || DSH_MODEL, maxTokens = 8192, timeoutMs = 180000, reasoningEffort = process.env.ZX_DSH_REASONING || DSH_REASONING } = {}) {
  let blocks
  let dsh
  try {
    blocks = toContentBlocks(messages)
    dsh = locateInstall()
  } catch (e) {
    return Promise.reject(friendlyError(e))
  }
  return enqueue(() => runOne(dsh, blocks, {
    model,
    maxTokens,
    timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : 180000,
    reasoningEffort,
  }))
}

export { toContentBlocks }
