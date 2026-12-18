// 本地判分服务（WorkBuddy 积分版）：给智学网阅卷页的 Edge 扩展/脚本用
// 路由：GET / 或 /config 题目设置页；GET /api/question、POST /api/question；GET /api/meta；
//       POST /grade { imageUrl, imageData, prompt } -> 调视觉模型 -> 返回 JSON 分；GET /health
import http from 'node:http'
import { readFileSync, appendFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { wbChat } from './zx_wb.mjs'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.ZX_PORT || 17891)
const ENGINE = process.env.ZX_ENGINE || 'workbuddy'
const WB_MODEL = process.env.ZX_WB_MODEL || 'deepseek-v4.1-flash'
const QUESTION_FILE = path.join(DIR, 'zx_question.json')
const PROMPT_FILE = path.join(DIR, 'zx_prompt.txt')
const LOG_FILE = path.join(DIR, 'zx_grade_server.log')
const REC_DIR = path.join(DIR, 'zx_records')
const REC_JSONL = path.join(DIR, 'zx_records.jsonl')
const STATE_FILE = process.env.YUEJUAN_STATE || path.join(os.homedir(), 'Documents', 'yuejuan-workbench', 'state.json')
const VENDOR = path.join(DIR, 'vendor')
const APP_VERSION = '1.7.1'
const REPORT_DIR = path.join(DIR, 'zx_reports')

const DEFAULT_RULES = `【通用评分规则（默认，可按本次考试修改）】
一、总则
1. 逐空给分，每空分值以题目和标准答案标注为准；除特别标注外，每空 2 分。
2. 一个小问有多个得分点时，分别判断每个得分点，不要整体打包给分。
3. 学生表述与标准答案化学含义相同、表述等价的算对；不要因为措辞不同扣分。
4. 得分只能为整数，且不超过该空满分；1 分空答错不得分（不给部分分）。
5. 拿不准的给 confidence（0-1）。

二、多选
6. 多选空一般为 2 分：全对 2 分；少选（选了部分正确选项、没有错选）给 1 分；错选（选了错误选项）给 0 分。
7. 多选空若为 1 分：全对 1 分，少选或错选均 0 分。

三、填空
8. 多要素填空只写对一部分（漏写）给 1 分（仅限 2 分空）；写错物质或化学式 0 分。

四、方程式（化学方程式、离子方程式、电极反应式、有机反应式）
9. 写错物质或漏写（少写）物质：0 分。漏写物质时，即使其他计量数正确也给 0 分。
10. 仅计量数错误、物质写对：2 分空给 1 分；1 分空给 0 分。
11. 仅笔误写错字母/符号，但物质本身可以明确辨认无误的：2 分空扣 1 分；1 分空给 0 分。
12. 2 分空仅漏标 ↑ 或 ↓：扣 1 分。
13. 1 分方程式：任何细节（计量数、↑↓、条件、符号等）错误均 0 分。
14. 完全反应写成可逆符号（⇌）、可逆反应写成等号（=）、有机反应箭头错误：0 分。

五、原因/文字表述
15. 2 分空：答出核心意思给 2 分；只答到一方面、少一个因素、只写结论没写原因等答不全的给 1 分；方向错误或答非所问 0 分。
16. 1 分空：答出核心意思给 1 分，否则 0 分。
17. 滴定终点现象（2 分空）：完整表述须包含三个采分点：①“最后半滴”标准液；②“刚好变色”（溶液颜色恰好发生变化）；③“半分钟内不变回原色/不褪色”。三个采分点都有给 2 分；少一个或两个给 1 分；三个都没有或方向/颜色描述错误给 0 分。

六、代数式判等
18. 判断学生代数式与标准式是否等价时，必须先做代数化简和等价变形（通分、约分、移项、提取公因式、单位/数量级换算等）；化简后等价即给该空满分，不要要求字面一致。写在分子或分母不同位置、整体或局部乘除、10 的幂次不同写法等，只要代数等价就算对。例如 abM/[12(m1+m3-2m2)]×10⁻¹ 与 abM/[120(m1+m3-2m2)] 等价（0.1/12=1/120），应给 2 分。
`

function log(s) { try { appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + s + '\n') } catch {} }

function sendJson(res, code, obj) {
  const s = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'POST, GET, OPTIONS',
    'access-control-allow-private-network': 'true',
  })
  res.end(s)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('too large')); try { req.destroy() } catch {}; return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function loadAI() {
  const st = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  const ai = (st.settings && st.settings.ai) || {}
  return {
    baseURL: String(ai.baseURL || '').trim(),
    apiKey: String(ai.apiKey || '').trim(),
    model: String(ai.model || '').trim(),
  }
}

function composePrompt(q) {
  const number = String(q.number || '').trim() || '?'
  const full = Number(q.full) || 0
  const exam = String(q.exam || '').trim()
  const head = '你是高中化学阅卷老师。这是' + (exam ? exam + ' ' : '') + '第' + number + '题（共' + full + '分）的答题卡图片，请严格对照题目和给分细则判分。'
  return [
    head,
    '',
    '题目：',
    String(q.question || '').trim(),
    '',
    '标准答案与给分细则：',
    String(q.answer || '').trim(),
    '',
    String(q.rules || '').trim() || DEFAULT_RULES,
    '',
    '请：',
    '1. 先逐空转录学生作答（原文照录，涂改处标注[涂改]）。',
    '2. 再逐空对照标准答案给分（分值见上）。',
    '3. 对每个空判断是否需要老师核对，填 review 和 review_reason：',
    '   - review 只能是 "none"、"识别不清"、"判分存疑"、"依据缺失" 之一。',
    '   - 识别不清：字迹模糊、涂改、结构式/上下标/箭头/单位看不清，无法确认学生写的是什么。',
    '   - 判分存疑：看得懂，但拿不准学生表述与采分点是否等价，或拿不准该给几分（档位边界）。',
    '   - 依据缺失：题目、标准答案或评分细则缺失/冲突，无法确定给分。',
    '   - 学生答错、漏答、缺少采分点但能明确按规则判分的，属正常判分，review 必须填 "none"；语言不规范但题意清楚且判分明确的，也不标。',
    '   - review_reason 仅在 review 非 none 时写一句具体中文疑点（如「涂改处看不清是增大还是减小」）；none 时填空字符串。',
    '4. confidence 仍给出（0-1）。',
    '5. total 必须等于各空 score 之和；score 为整数。',
    '只输出严格 JSON，不要任何其他文字：',
    '{"answers":[{"blank":"' + number + '(1)","student":"...","score":0,"full":2,"confidence":0.9,"review":"none","review_reason":"","reason":"..."}],"total":0}',
  ].join('\n')
}

function loadQuestion() {
  try {
    if (existsSync(QUESTION_FILE)) {
      const q = JSON.parse(readFileSync(QUESTION_FILE, 'utf8'))
      if (q && (q.number || q.question || q.answer)) return q
    }
  } catch {}
  return null
}

function currentPrompt(fallback) {
  const q = loadQuestion()
  if (q) return composePrompt(q)
  try {
    if (existsSync(PROMPT_FILE)) {
      const t = readFileSync(PROMPT_FILE, 'utf8').trim()
      if (t.length > 20) return t
    }
  } catch {}
  return fallback || ''
}

function composeParsePrompt(number) {
  return [
    '你是高中化学教研助理。下面是教师版试卷/参考答案文件（整页图片或文字）。请只针对第 ' + number + ' 题提取信息，输出严格 JSON，不要任何其他文字：',
    '{',
    '  "exam": "考试名称（能看出就填，看不出留空）",',
    '  "number": "' + number + '",',
    '  "full": 该题满分（整数）',
    '  "question": "题目原文：题干 + 所有小问 + 选项 + 必要的装置/流程/表格描述（如果文件里没有题目原文，就留空）",',
    '  "answer": "标准答案与给分细则：逐空/逐小问写全，保留每个给分点的分值；括号里的其他正确答案（如“或其他正确答案”“或A”）一并保留",',
    '  "analysis": "解析/解题依据（简要提取关键逻辑即可，没有就留空）",',
    '  "rules": "通用或补充规则（等价表述、漏写、多选少选、方程式扣分等）；没有就留空",',
    '  "warnings": "识别拿不准的地方；没有就留空"',
    '}',
    '要求：',
    '1. answer 必须是该题的评分细则原文（分值不能丢）；不要把整段解析抄进 answer。',
    '2. full 必须等于该题各小问/各空给分之和，请逐项相加核对后再填；如果文件里该题总分标明了，以标明为准。',
    '3. 如果文件里找不到第 ' + number + ' 题，返回 {"error":"未找到第' + number + '题"}。',
    '4. 如果是整份参考答案含多题，只取第 ' + number + ' 题。',
    '5. 化学式/上下标用普通文本表示即可（如 H2SO4、Fe3+），不要用 LaTeX。',
  ].join('\n')
}

async function callModel(messages, maxTokens, opts = {}) {
  let content = ''
  let reasoningLen = 0
  if (ENGINE === 'api') {
    const ai = loadAI()
    if (!ai.baseURL || !ai.apiKey || !ai.model) throw new Error('ai-not-configured')
    const r = await fetch(ai.baseURL.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ai.apiKey },
      body: JSON.stringify({ model: ai.model, messages, temperature: 0, max_tokens: maxTokens || 8192 }),
      signal: AbortSignal.timeout(180000),
    })
    const tb = await r.text()
    if (!r.ok) throw new Error('upstream-' + r.status + ' ' + tb.slice(0, 300))
    let parsed = null
    try { parsed = JSON.parse(tb) } catch {}
    const msg = parsed && parsed.choices && parsed.choices[0] && parsed.choices[0].message
    content = msg ? String(msg.content || '') : ''
    reasoningLen = msg && msg.reasoning_content ? String(msg.reasoning_content).length : 0
  } else {
    const r = await wbChat({ messages, model: WB_MODEL, maxTokens: maxTokens || 8192, temperature: 0, timeoutMs: opts.timeoutMs || 180000, stream: opts.stream !== false })
    content = r.content || ''
    reasoningLen = r.reasoning ? r.reasoning.length : 0
  }
  return { content, reasoningLen }
}

function extractJson(text) {
  const s = String(text || '')
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) return null
  try { return JSON.parse(m[0]) } catch {}
  // 容错：去掉常见多余逗号
  try { return JSON.parse(m[0].replace(/,\s*([}\]])/g, '$1')) } catch {}
  return null
}

// ===================== 批阅分析（v1.1.0） =====================
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
function r2(n) { const x = Number(n); return isFinite(x) ? Math.round(x * 100) / 100 : 0 }
function fmtLocal(iso) {
  try {
    if (!iso) return ''
    return new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch { return String(iso || '') }
}
function sanitizeKey(s) { return String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'x' }
function sessionKeyOf(s) { return 's_' + sanitizeKey(s) }
function analysisFilePath(key, ext) { return path.join(REPORT_DIR, sanitizeKey(key) + ext) }
function sessionMetaFile(sessionId) { return path.join(REPORT_DIR, sessionKeyOf(sessionId) + '.meta.json') }
function saveSessionMeta(sessionId, q) {
  try {
    mkdirSync(REPORT_DIR, { recursive: true })
    const meta = {
      session: sessionId,
      savedAt: new Date().toISOString(),
      exam: String(q.exam || ''),
      number: String(q.number || ''),
      full: Number(q.full) || 0,
      question: String(q.question || ''),
      answer: String(q.answer || ''),
      rules: String(q.rules || '').trim() || DEFAULT_RULES,
    }
    writeFileSync(sessionMetaFile(sessionId), JSON.stringify(meta), 'utf8')
  } catch {}
}
function loadSessionMeta(sessionId) {
  try {
    const p = sessionMetaFile(sessionId)
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'))
  } catch {}
  return null
}
function loadAllRecords() {
  const out = []
  try {
    if (!existsSync(REC_JSONL)) return out
    for (const line of readFileSync(REC_JSONL, 'utf8').split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try {
        const r = JSON.parse(s)
        if (r && typeof r === 'object' && Array.isArray(r.answers)) out.push(r)
      } catch {}
    }
  } catch {}
  return out
}
function recNumber(r) {
  if (r.number != null && String(r.number).trim()) return String(r.number).trim()
  const a = Array.isArray(r.answers) && r.answers[0]
  const m = a && String(a.blank || '').match(/^(\d+)/)
  return m ? m[1] : ''
}
function recSubmitted(r) { return r.submitted !== false && r.dryRun !== true }
function recKeyOf(r) {
  const s = String(r.session || '').trim()
  if (s) return sessionKeyOf(s)
  return 'legacy_' + (sanitizeKey(recNumber(r)) || 'unknown')
}
function listAnalysisGroups() {
  const map = new Map()
  for (const r of loadAllRecords()) {
    if (!recSubmitted(r)) continue
    const key = recKeyOf(r)
    const ts = String(r.ts || '')
    if (!map.has(key)) {
      map.set(key, {
        key,
        kind: key.startsWith('legacy_') ? 'legacy' : 'session',
        session: String(r.session || '').trim(),
        number: recNumber(r),
        exam: String(r.exam || ''),
        count: 0,
        firstTs: ts,
        lastTs: ts,
      })
    }
    const g = map.get(key)
    g.count++
    if (ts && (!g.firstTs || ts < g.firstTs)) g.firstTs = ts
    if (ts && (!g.lastTs || ts > g.lastTs)) g.lastTs = ts
    if (!g.number) g.number = recNumber(r)
    if (!g.exam && r.exam) g.exam = String(r.exam)
  }
  const arr = [...map.values()]
  for (const g of arr) {
    const meta = g.kind === 'session' ? loadSessionMeta(g.session) : null
    if (meta) {
      if (!g.number) g.number = String(meta.number || '')
      if (!g.exam) g.exam = String(meta.exam || '')
      g.full = Number(meta.full) || 0
    }
    if (g.kind === 'legacy') g.title = '第' + (g.number || '?') + '题（旧记录，未分场次）'
    else g.title = (g.exam ? g.exam + ' ' : '') + '第' + (g.number || '?') + '题'
  }
  arr.sort((a, b) => String(b.lastTs).localeCompare(String(a.lastTs)))
  return arr
}
function resolveAnalysisGroup(key) {
  const k = String(key || '').trim()
  if (!k) return null
  const recs = loadAllRecords().filter((r) => recSubmitted(r) && recKeyOf(r) === k)
  if (!recs.length) return null
  const kind = k.startsWith('legacy_') ? 'legacy' : 'session'
  const g = { key: k, kind, session: '', number: '', exam: '', full: 0, meta: null, records: recs }
  if (kind === 'legacy') {
    g.number = k.slice('legacy_'.length)
    if (g.number === 'unknown') g.number = ''
    const q = loadQuestion()
    if (q && String(q.number || '') === String(g.number)) g.meta = q
  } else {
    g.session = String(recs[0].session || '').trim()
    let meta = loadSessionMeta(g.session)
    if (!meta) {
      const q = loadQuestion()
      if (q && String(q.number || '') === String(recs[0].number || recNumber(recs[0]))) {
        meta = {
          exam: q.exam || '', number: q.number || '', full: Number(q.full) || 0,
          question: q.question || '', answer: q.answer || '', rules: String(q.rules || '').trim() || DEFAULT_RULES,
        }
      }
    }
    g.meta = meta
    g.number = String((meta && meta.number) || recs[0].number || recNumber(recs[0]) || '')
    g.exam = String((meta && meta.exam) || recs[0].exam || '')
    g.full = Number((meta && meta.full) || recs[0].full) || 0
  }
  if (!g.exam) {
    const m = recs.find((r) => r.exam)
    if (m) g.exam = String(m.exam)
  }
  return g
}
function analysisTitle(g) {
  if (g.kind === 'legacy') return '第' + (g.number || '?') + '题（旧记录，未分场次）'
  return (g.exam ? g.exam + ' ' : '') + '第' + (g.number || '?') + '题'
}
// 把同一空的多种写法归到同一编号：如「17(1)①第一空」「17(1)①-1」→「17(1)①」，
// 「17(2)第一空」「17(2)理由」→「17(2)」。只归一结构化后缀，不合并「16(2)仪器A名称」这类不同空。
function canonBlank(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\s+/g, '')
  if (!s) return ''
  const m = s.match(/^(\d+)[（(](\d+)[）)](.*)$/)
  if (!m) return s
  const head = m[1] + '(' + m[2] + ')'
  const tail = m[3]
  if (!tail) return head
  const circle = tail.match(/^([①②③④⑤⑥⑦⑧⑨⑩])/)
  if (circle) {
    // 「①②③」把几个小问合在一项里，视为父级；单个圈号保留（17(1)① 不等于 17(1)）
    if (/^[①②③④⑤⑥⑦⑧⑨⑩]{2,}$/.test(tail)) return head
    return head + circle[1]
  }
  if (/^(第?[0-9一二三四五六七八九十]+(?:小)?空|理由|填空|判断|横线|(?:溶液)?酸碱性|酸性(?:\/|$)|碱性(?:\/|$)|中性(?:\/|$))/.test(tail)) return head
  return s
}
const REVIEW_FALLBACK_CONF = 0.8
function normReview(v) {
  const s = String(v == null ? '' : v).trim()
  if (!s) return ''
  const l = s.toLowerCase()
  if (l === 'none' || l === 'no' || l === 'false' || l === '0') return ''
  if (/识别|ocr|看不清|模糊|涂改/.test(s)) return '识别不清'
  if (/依据|冲突|缺失|标准答案|细则/.test(s)) return '依据缺失'
  if (/判分|给分|等价|采分|尺度|档位|不确定/.test(s)) return '判分存疑'
  if (/^(无|正常|不需要|否|—|-)/.test(s)) return ''
  return s
}
// 有显式 review 字段以 review 为准；没有 review 字段的旧记录/旧服务才回退到 confidence 阈值。
function reviewOf(a) {
  if (!a || typeof a !== 'object') return ''
  if (Object.prototype.hasOwnProperty.call(a, 'review')) return normReview(a.review)
  const c = Number(a.confidence)
  return isFinite(c) && c < REVIEW_FALLBACK_CONF ? '待核对' : ''
}
function mergeRecordAnswers(ans) {
  const by = new Map()
  for (const a of (Array.isArray(ans) ? ans : [])) {
    if (!a) continue
    const blank = canonBlank(a.blank) || '（未标注）'
    let full = Number(a.full)
    if (!isFinite(full) || full <= 0) full = 0
    let score = Number(a.score)
    if (!isFinite(score)) score = 0
    score = Math.max(0, Math.min(full, score))
    const conf = Number(a.confidence)
    const stu = String(a.student == null ? '' : a.student).replace(/\s+/g, ' ').trim()
    const reason = String(a.reason || '').trim()
    const rv = reviewOf(a)
    const rr = String(a.review_reason || '').trim()
    const old = by.get(blank)
    if (!old) {
      by.set(blank, { blank, full, score, student: stu, reason, confidence: isFinite(conf) ? conf : null, review: rv, review_reason: rr })
    } else {
      old.full += full
      old.score += score
      if (stu) old.student = old.student ? old.student + '；' + stu : stu
      if (reason && reason !== old.reason) old.reason = old.reason ? old.reason + '；' + reason : reason
      if (isFinite(conf)) old.confidence = old.confidence == null ? conf : Math.min(old.confidence, conf)
      if (rv && old.review.indexOf(rv) < 0) old.review = old.review ? old.review + '、' + rv : rv
      if (rr && old.review_reason.indexOf(rr) < 0) old.review_reason = old.review_reason ? old.review_reason + '；' + rr : rr
    }
  }
  return [...by.values()].sort((a, b) => a.blank.localeCompare(b.blank))
}
function buildStats(g) {
  const rawRecs = g.records.filter((r) => Array.isArray(r.answers) && r.answers.length)
  // 旧版提示词对不同小空拆法不同（如 17(2) 拆成第一空/理由，或整体一项），
  // 先归一编号，再按出现最多的「空+满分」结构筛选记录，避免把不同拆法的记录混在一起。
  const norm = []
  const buckets = new Map()
  for (const r of rawRecs) {
    const entries = mergeRecordAnswers(r.answers)
    if (!entries.length) continue
    const sig = entries.map((x) => x.blank + '|' + Math.round(x.full * 10) / 10).join(';')
    let b = buckets.get(sig)
    if (!b) {
      b = { sig, count: 0, fullSum: entries.reduce((a, x) => a + (x.full || 0), 0) }
      buckets.set(sig, b)
    }
    b.count++
    norm.push({ r, entries, sig })
  }
  let mode = null
  for (const b of buckets.values()) {
    if (!mode || b.count > mode.count || (b.count === mode.count && b.fullSum > mode.fullSum)) mode = b
  }
  const kept = mode ? norm.filter((x) => x.sig === mode.sig) : []
  const excluded = rawRecs.length - kept.length
  const blanks = new Map()
  let totalSum = 0
  let reviewPapers = 0
  let totalMin = null
  let totalMax = null
  let firstTs = ''
  let lastTs = ''
  for (const { r, entries } of kept) {
    const ts = String(r.ts || '')
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts
      if (!lastTs || ts > lastTs) lastTs = ts
    }
    let sum = 0
    if (entries.some((x) => x.review)) reviewPapers++
    for (const a of entries) {
      const blank = a.blank
      const full = a.full
      const score = a.score
      const conf = a.confidence
      if (!blanks.has(blank)) {
        blanks.set(blank, { blank, full, n: 0, sum: 0, fullCount: 0, partialCount: 0, zeroCount: 0, reviewCount: 0, scores: {}, wrongTotal: 0, wrongs: new Map() })
      }
      const st = blanks.get(blank)
      if (full > st.full) st.full = full
      st.n++
      st.sum += score
      sum += score
      if (full > 0 && score >= full) st.fullCount++
      else if (score <= 0) st.zeroCount++
      else st.partialCount++
      if (a.review) st.reviewCount++
      const sk = String(Math.round(score * 10) / 10)
      st.scores[sk] = (st.scores[sk] || 0) + 1
      if (full > 0 && score < full) {
        st.wrongTotal++
        const stu = String(a.student == null ? '' : a.student).replace(/\s+/g, ' ').trim()
        const wk = stu || '（空白/未识别）'
        const old = st.wrongs.get(wk)
        if (old) {
          old.count++
          const rs = String(a.reason || '').trim()
          if (rs.length > old.reason.length) old.reason = rs
        } else {
          st.wrongs.set(wk, { student: wk, count: 1, score: Math.round(score * 10) / 10, full, reason: String(a.reason || '').trim() })
        }
      }
    }
    totalSum += sum
    totalMin = totalMin == null ? sum : Math.min(totalMin, sum)
    totalMax = totalMax == null ? sum : Math.max(totalMax, sum)
  }
  const list = []
  for (const st of blanks.values()) {
    const wrongs = [...st.wrongs.values()].sort((a, b) => b.count - a.count)
    st.avg = st.n ? r2(st.sum / st.n) : 0
    st.rate = st.full > 0 && st.n ? r2(st.sum / (st.n * st.full) * 100) : 0
    st.uniqueWrongs = wrongs.length
    st.wrongs = wrongs.slice(0, 30)
    delete st.wrongsMap
    list.push(st)
  }
  const blankFullSum = list.reduce((a, b) => a + (b.full || 0), 0)
  let full = (g.kind === 'session' && g.full > 0) ? g.full : blankFullSum
  if (!full) full = blankFullSum
  const n = kept.length
  const avg = n ? r2(totalSum / n) : 0
  const rate = full > 0 && n ? r2(totalSum / (n * full) * 100) : 0
  const wrongTotal = list.reduce((a, b) => a + (b.wrongTotal || 0), 0)
  const reviewTotal = list.reduce((a, b) => a + (b.reviewCount || 0), 0)
  const byRate = list.filter((b) => b.full > 0).slice().sort((a, b) => a.rate - b.rate)
  const summary = []
  if (n) {
    summary.push('共批阅 ' + n + ' 份（不含测试/未提交），平均 ' + avg + ' / ' + full + ' 分（得分率 ' + rate + '%），最高 ' + totalMax + '，最低 ' + totalMin + '。')
    if (excluded > 0) summary.push('另有 ' + excluded + ' 份因空编号或分值与多数记录不一致（多为旧版拆空方式），未计入本次统计。')
    if (reviewTotal > 0) summary.push('模型自报需核对：' + reviewTotal + ' 个空，涉及 ' + reviewPapers + ' 份（详见「待核对」列；只表示模型拿不准，不等于判错）。')
    if (byRate.length) summary.push('得分率较低、建议优先讲评的空：' + byRate.slice(0, Math.min(3, byRate.length)).map((b) => b.blank + '（' + b.rate + '%）').join('、') + '。')
    const zeroTop = list.filter((b) => b.zeroCount > 0).slice().sort((a, b) => b.zeroCount - a.zeroCount)[0]
    if (zeroTop) summary.push('零分人数最多的是 ' + zeroTop.blank + '（' + zeroTop.zeroCount + ' 份零分）。')
  }
  return { records: n, totalRecords: rawRecs.length, excluded, full, avg, rate, max: totalMax == null ? 0 : totalMax, min: totalMin == null ? 0 : totalMin, totalSum, firstTs, lastTs, blankCount: list.length, wrongTotal, reviewTotal, reviewPapers, rev: 2, blanks: list, structure: list.map((b) => ({ blank: b.blank, full: b.full })), summary }
}
function composeBlankCausePrompt(g, stats, b) {
  const meta = g.meta || {}
  const lines = []
  lines.push('你是高中化学教师，正在做讲评用的错因分析。本次只分析下面这一空，不要分析其他空。')
  lines.push('考试：' + (g.exam || meta.exam || '未知') + '；题号：第' + (g.number || '?') + '题；分析空：' + b.blank + '（满分 ' + b.full + ' 分）；批阅份数：' + stats.records + '；该空错答：' + b.wrongTotal + ' 份，不同错答 ' + b.uniqueWrongs + ' 种。')
  if (meta.answer) lines.push('', '标准答案与给分细则（供参考）：', String(meta.answer).slice(0, 5000))
  if (meta.rules) lines.push('', '评分规则（供参考）：', String(meta.rules).slice(0, 4000))
  lines.push('', '以下是【' + b.blank + '】的错答样本，按出现次数从高到低。每行格式：×出现次数；学生作答；该份得分/满分；原判分理由（原判分可能有识别或判断错误，只用来辅助理解，不要盲从）。')
  for (const w of b.wrongs) {
    lines.push('×' + w.count + '；' + String(w.student || '').slice(0, 120) + '；' + w.score + '/' + w.full + '；' + String(w.reason || '').slice(0, 100))
  }
  if (b.uniqueWrongs > b.wrongs.length) lines.push('……另有 ' + (b.uniqueWrongs - b.wrongs.length) + ' 种其他错答未列出。')
  lines.push('',
    '请完成：',
    '1. 归纳 1-3 条主要错因，按影响人数从多到少排列。错因要写出具体化学内容（例如「漏写↑」「把×写成×」「只答结论没答原因」），不要只写空泛标签。',
    '2. 每条错因：label（15 字以内）、count（估计影响人数，基于×次数汇总，不超过该空错答份数）、samples（1-2 条学生作答原文，简短）、teaching（一句具体可执行的讲评或补救建议）。',
    '3. 如果某些错答主要是疑似识别或判分错误（原判理由与原文明显矛盾），单独列一条 label 为「疑似判分/识别误差」的错因，count 只算可疑份数；不要把系统错误算成知识性错误。',
    '4. 只输出严格 JSON，不要任何其他文字：',
    '{"causes":[{"label":"...","count":12,"samples":["..."],"teaching":"..."}]}')
  return lines.join('\n')
}
function normalizeCauses(parsed, stats) {
  if (!parsed || typeof parsed !== 'object') return null
  const exact = new Map(stats.blanks.map((b) => [String(b.blank), b]))
  const loose = new Map(stats.blanks.map((b) => [String(b.blank).replace(/[\s()（）]/g, ''), b]))
  const out = []
  const seen = new Set()
  for (const it of Array.isArray(parsed.blanks) ? parsed.blanks : []) {
    if (!it || typeof it !== 'object') continue
    const raw = String(it.blank || '').trim()
    const b = exact.get(raw) || loose.get(raw.replace(/[\s()（）]/g, ''))
    if (!b || seen.has(b.blank)) continue
    const causes = (Array.isArray(it.causes) ? it.causes : []).slice(0, 5).map((c) => ({
      label: String((c && c.label) || '').trim().slice(0, 50) || '未命名错因',
      count: Math.max(0, Math.min(Number(b.wrongTotal) || 0, Math.round(Number(c && c.count) || 0))),
      samples: (Array.isArray(c && c.samples) ? c.samples : []).slice(0, 3).map((x) => String(x == null ? '' : x).trim().slice(0, 140)).filter(Boolean),
      teaching: String((c && c.teaching) || '').trim().slice(0, 260),
    })).filter((c) => c.label)
    if (!causes.length) continue
    seen.add(b.blank)
    out.push({ blank: b.blank, causes })
  }
  const overall = String(parsed.overall || '').trim().slice(0, 400)
  if (!out.length && !overall) return null
  return { overall, blanks: out }
}
function loadAnalysisCache(key) {
  try {
    const p = analysisFilePath(key, '.json')
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'))
  } catch {}
  return null
}
async function runAnalysis(key, opts) {
  opts = opts || {}
  const g = resolveAnalysisGroup(key)
  if (!g) return null
  const stats = buildStats(g)
  const cached = loadAnalysisCache(key)
  const sameRecords = !!(cached && cached.key === key && cached.recordCount === stats.records && cached.lastTs === stats.lastTs)
  const cacheCauses = sameRecords && Array.isArray(cached.causes) ? cached.causes : null
  // 旧版缓存（stats.rev 不同）里的错因分析只要空编号还能对上，就继续复用，避免升级后已有报告的错因变空。
  const causesMatch = !!(cacheCauses && cacheCauses.length && cacheCauses.every((c) => stats.blanks.some((b) => b.blank === c.blank)))
  let causes = causesMatch ? cacheCauses : null
  let overall = causesMatch ? (cached.overall || '') : ''
  let causeError = causesMatch ? (cached.causeError || '') : ''
  if (opts.withAI) {
    const need = !causes || !causes.length || !!opts.refresh
    if (need) {
      if (stats.wrongTotal > 0) {
        causeError = ''
        overall = ''
        const collected = []
        const errors = []
        try {
          // 逐空调用：WorkBuddy 的响应大小上限为 655360 字节，把所有空塞进一次调用会超限。
          for (const b of stats.blanks) {
            if (!b.wrongTotal) continue
            let got = null
            let lastOut = ''
            let lastErr = ''
            for (let attempt = 1; attempt <= 2 && !got; attempt++) {
              try {
                const prompt = composeBlankCausePrompt(g, stats, b)
                const r = await callModel([{ role: 'user', content: [{ type: 'text', text: prompt }] }], 1024, { timeoutMs: 120000 })
                lastOut = r.content || ''
                const parsed = extractJson(lastOut)
                if (!parsed) {
                  log('analysis blank ' + b.blank + ' attempt ' + attempt + ' unparsed len=' + lastOut.length + ' head=' + lastOut.slice(0, 120).replace(/\n/g, ' '))
                  continue
                }
                const causesRaw = Array.isArray(parsed.causes) ? parsed.causes
                  : (Array.isArray(parsed.blanks) && parsed.blanks[0] && Array.isArray(parsed.blanks[0].causes) ? parsed.blanks[0].causes : null)
                const norm = normalizeCauses({ blanks: [{ blank: b.blank, causes: causesRaw || [] }] }, stats)
                if (norm && norm.blanks.length && norm.blanks[0].causes.length) got = norm.blanks[0].causes
              } catch (e) {
                lastErr = String((e && e.message) || e)
                log('analysis blank ' + b.blank + ' attempt ' + attempt + ' error ' + lastErr.slice(0, 200))
                if (lastErr.includes('E_PAYLOAD_TOO_LARGE') || lastErr.includes('EPERM')) break
              }
            }
            if (got && got.length) collected.push({ blank: b.blank, causes: got })
            else {
              const msg = b.blank + '：' + (lastErr ? lastErr.slice(0, 120) : (lastOut ? '模型输出不是合法 JSON' : '没有有效输出'))
              errors.push(msg)
              log('analysis blank ' + b.blank + ' failed ' + msg)
            }
          }
          if (collected.length) {
            causes = collected
            // 总览单独一次小调用；失败时用确定性的兜底句，不影响各空错因。
            try {
              const brief = collected.map((x) => x.blank + '：' + x.causes.map((c) => c.label + '（' + c.count + '人）').join('；')).join('\n')
              const op = '你是高中化学教师。根据以下各空错因统计，用80字以内总览本卷最主要的失分点和一条教学建议。只输出严格 JSON：{"overall":"..."}\n' + brief.slice(0, 6000)
              const r2 = await callModel([{ role: 'user', content: [{ type: 'text', text: op }] }], 512, { timeoutMs: 120000 })
              const p2 = extractJson(r2.content || '')
              if (p2 && p2.overall) overall = String(p2.overall).trim().slice(0, 400)
            } catch (e) {
              log('analysis overall error ' + String((e && e.message) || e).slice(0, 200))
            }
            if (!overall) {
              const top = collected.flatMap((x) => x.causes.map((c) => ({ blank: x.blank, label: c.label, count: c.count }))).sort((a, b) => b.count - a.count).slice(0, 3)
              overall = '主要失分：' + top.map((c) => c.blank + '「' + c.label + '」').join('、') + '。建议优先讲评这些错因。'
            }
          } else {
            causes = null
          }
          if (errors.length) causeError = errors.join('；').slice(0, 600)
        } catch (e) {
          causeError = String((e && e.message) || e).slice(0, 300)
          log('analysis error ' + causeError)
        }
        if (!causes && causeError) log('analysis error ' + causeError)
      } else {
        causes = null
        overall = ''
        causeError = ''
      }
    }
  }
  const analysis = {
    key,
    kind: g.kind,
    session: g.session || '',
    exam: g.exam || '',
    number: g.number || '',
    title: analysisTitle(g),
    generatedAt: new Date().toISOString(),
    recordCount: stats.records,
    lastTs: stats.lastTs,
    stats,
    causes,
    overall,
    causeError,
    analysisModel: opts.withAI ? (ENGINE === 'api' ? 'api' : WB_MODEL) : 'stats-only',
  }
  if (opts.save) saveAnalysisOutput(key, analysis)
  return analysis
}
function saveAnalysisOutput(key, analysis) {
  try {
    mkdirSync(REPORT_DIR, { recursive: true })
    writeFileSync(analysisFilePath(key, '.json'), JSON.stringify(analysis), 'utf8')
    writeFileSync(analysisFilePath(key, '.html'), renderReportHtml(analysis, false, false), 'utf8')
  } catch (e) { log('analysis save error ' + (e && e.message)) }
}

function basePageCss() {
  return `
:root{--ink:#12243D;--muted:#4E5F78;--line:rgba(18,36,61,.12);--glass:rgba(255,255,255,.62);--accent:#007AFF;--accent-deep:#0062D6;--red:#D92D20;--bg:#EAF1FB;--chip:rgba(255,255,255,.58);--shadow:0 24px 60px rgba(18,36,61,.14), 0 6px 18px rgba(18,36,61,.08);}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;min-height:100vh;color:var(--ink);font:16px/1.65 "Noto Sans SC","Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif;-webkit-text-size-adjust:100%;background:radial-gradient(circle at 12% 6%,rgba(10,132,255,.20),transparent 32%),radial-gradient(circle at 88% 10%,rgba(94,92,230,.18),transparent 34%),radial-gradient(circle at 72% 92%,rgba(50,173,230,.18),transparent 36%),#EAF1FB;background-attachment:fixed;}
a{color:var(--accent-deep);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:1120px;margin:28px auto;padding:0 20px 56px}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:18px;flex-wrap:wrap;margin-bottom:18px;padding:22px 26px;border-radius:24px;background:linear-gradient(148deg,rgba(255,255,255,.80),rgba(234,241,251,.58));border:1px solid rgba(255,255,255,.78);backdrop-filter:blur(28px) saturate(160%);box-shadow:var(--shadow)}
.eyebrow{font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--accent-deep);margin-bottom:6px}
h1{font-size:30px;font-weight:800;letter-spacing:-.01em;margin:0 0 6px;line-height:1.25;color:var(--ink)}
h2{font-size:19px;font-weight:800;letter-spacing:-.01em;margin:32px 0 14px;padding-left:12px;border-left:4px solid var(--accent)}
h3{font-size:16.5px;font-weight:700;margin:0 0 8px}
.muted{color:var(--muted);font-weight:400;font-size:13.5px}
.meta{color:var(--muted);font-size:14px;margin-top:2px}
.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
.btn,.btn2{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:8px 17px;border-radius:999px;font-size:14px;font-weight:600;cursor:pointer;text-decoration:none;border:1px solid rgba(255,255,255,.7);line-height:1.5;min-height:38px;transition:transform .16s ease,box-shadow .16s ease,background .16s ease,filter .16s ease}
.btn{background:linear-gradient(135deg,#0A84FF,#0062E6);color:#fff;box-shadow:0 8px 20px rgba(0,98,230,.28)}
.btn2{background:rgba(255,255,255,.52);color:var(--ink);border-color:rgba(255,255,255,.82);backdrop-filter:blur(12px);box-shadow:0 2px 10px rgba(18,36,61,.06)}
.btn:hover{filter:brightness(1.06);transform:translateY(-1px);text-decoration:none;box-shadow:0 10px 24px rgba(0,98,230,.34)}
.btn2:hover{background:rgba(255,255,255,.8);transform:translateY(-1px);text-decoration:none;box-shadow:0 6px 16px rgba(18,36,61,.10)}
.btn:disabled,.btn2:disabled{opacity:.5;cursor:default;transform:none;box-shadow:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:16px 0}
.card{position:relative;background:linear-gradient(160deg,rgba(255,255,255,.74),rgba(255,255,255,.48));border:1px solid rgba(255,255,255,.8);border-radius:20px;padding:16px 18px;backdrop-filter:blur(18px) saturate(150%);box-shadow:0 10px 28px rgba(18,36,61,.08)}
.card .k{font-size:13px;font-weight:600;color:var(--muted);letter-spacing:.02em}
.card .v{font-size:32px;font-weight:800;letter-spacing:-.03em;line-height:1.2;margin-top:4px;font-variant-numeric:tabular-nums}
.card .s{font-size:13px;color:var(--muted);margin-top:2px}
.panel{background:var(--glass);border:1px solid rgba(255,255,255,.78);border-radius:20px;padding:16px 18px;margin:14px 0;backdrop-filter:blur(18px);box-shadow:0 10px 28px rgba(18,36,61,.07)}
.summary{margin:0;padding-left:18px}
.summary li{margin:4px 0}
.tablewrap{overflow-x:auto;border-radius:18px;background:rgba(255,255,255,.56);border:1px solid rgba(255,255,255,.8);backdrop-filter:blur(18px);box-shadow:0 10px 28px rgba(18,36,61,.07);padding:2px}
table{width:100%;border-collapse:collapse;background:transparent;font-size:14px;line-height:1.55}
th,td{border-bottom:1px solid rgba(18,36,61,.09);padding:9px 11px;text-align:left;vertical-align:top}
th{background:rgba(245,249,255,.72);font-weight:700;white-space:nowrap;color:#2B4364;font-size:12.5px;letter-spacing:.01em}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover td{background:rgba(255,255,255,.38)}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.pill{display:inline-block;background:rgba(255,255,255,.62);border:1px solid rgba(18,36,61,.08);color:#2B4364;border-radius:999px;padding:2px 9px;margin:2px 4px 2px 0;font-size:12.5px;white-space:nowrap}
.blank{background:var(--glass);border:1px solid rgba(255,255,255,.8);border-radius:20px;padding:16px 18px;margin:12px 0;break-inside:avoid;backdrop-filter:blur(18px);box-shadow:0 10px 26px rgba(18,36,61,.06)}
.blank h3 span{font-weight:400}
.tag{display:inline-block;font-size:12px;font-weight:600;padding:2px 9px;border-radius:999px;background:rgba(27,127,75,.10);color:#1B7F4B;margin-left:6px;vertical-align:middle}
.causes{display:grid;gap:9px}
.cause{border:1px solid rgba(255,255,255,.85);border-radius:14px;padding:11px 13px;background:rgba(255,255,255,.58);box-shadow:0 3px 12px rgba(18,36,61,.05)}
.cause-head{display:flex;justify-content:space-between;gap:10px;align-items:baseline;flex-wrap:wrap}
.count{font-size:13px;font-weight:600;color:var(--red);white-space:nowrap}
.samples{font-size:13.5px;color:#334A66;margin-top:4px}
.teach{font-size:13.5px;color:#42566F;margin-top:4px}
.pending{padding:12px 14px;border:1px dashed rgba(18,36,61,.22);border-radius:14px;color:#42566F;background:rgba(255,255,255,.45);font-size:14px}
.overall{background:linear-gradient(135deg,rgba(224,238,255,.72),rgba(255,255,255,.55));border:1px solid rgba(255,255,255,.9);border-radius:14px;padding:13px 15px;margin-bottom:12px;font-size:15px}
.warn{background:rgba(255,236,232,.78);border:1px solid rgba(217,45,32,.22);color:#9B1C14;border-radius:14px;padding:11px 13px;margin:12px 0;font-size:14px;backdrop-filter:blur(10px)}
details.raw{margin-top:8px}
details.raw summary{cursor:pointer;color:var(--accent-deep);font-size:13.5px;padding:4px 0;font-weight:600}
table.small{font-size:12.5px}
table.small td,table.small th{padding:6px 8px}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.tabs a{padding:7px 14px;border-radius:999px;background:rgba(255,255,255,.55);border:1px solid rgba(255,255,255,.82);color:#2B4364;text-decoration:none;font-size:14px;font-weight:600;backdrop-filter:blur(10px)}
.tabs a:hover{background:rgba(255,255,255,.82);text-decoration:none}
.group{display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;padding:16px 18px;margin:10px 0;background:var(--glass);border:1px solid rgba(255,255,255,.82);border-radius:20px;backdrop-filter:blur(18px);box-shadow:0 8px 24px rgba(18,36,61,.06)}
.group b{font-size:16px}
.empty{padding:30px;text-align:center;color:var(--muted);background:rgba(255,255,255,.42);border:1px dashed rgba(18,36,61,.18);border-radius:20px}
.foot{margin-top:30px;font-size:12.5px;color:var(--muted);line-height:1.8;padding-top:14px;border-top:1px solid rgba(18,36,61,.08)}
.rp-reveal{opacity:0;transform:translateY(16px);transition:opacity .6s cubic-bezier(.2,.8,.2,1),transform .6s cubic-bezier(.2,.8,.2,1);transition-delay:var(--d,0ms)}
.rp-reveal.rp-in{opacity:1;transform:none}
.rp-num{display:inline-block;font-variant-numeric:tabular-nums}
.rp-dist{display:grid;gap:10px;margin:12px 0 14px;padding:14px 18px;border-radius:20px;background:rgba(255,255,255,.50);border:1px solid rgba(255,255,255,.82);backdrop-filter:blur(18px);box-shadow:0 8px 24px rgba(18,36,61,.06)}
.rp-dist-legend{display:flex;gap:16px;justify-content:flex-end;font-size:12px;color:var(--muted);flex-wrap:wrap}
.rp-dist-legend span{display:inline-flex;align-items:center;gap:5px}
.rp-dist-legend i{width:9px;height:9px;border-radius:3px;display:inline-block}
.rp-leg-full{background:linear-gradient(135deg,#0A84FF,#0062E6)}
.rp-leg-part{background:linear-gradient(135deg,#FFB340,#FF9F0A)}
.rp-leg-zero{background:linear-gradient(135deg,#FF7A70,#FF453A)}
.rp-dist-row{display:flex;align-items:center;gap:12px}
.rp-dist-name{width:82px;flex:none;font-size:14px;font-weight:700;white-space:nowrap}
.rp-dist-bar{display:flex;gap:3px;flex:1;min-width:100px;height:8px;border-radius:99px;overflow:hidden;background:rgba(18,36,61,.07)}
.rp-dist-bar i{display:block;flex:none;height:100%;width:0;border-radius:99px;transition:width .95s cubic-bezier(.2,.8,.2,1);transition-delay:var(--d,0ms)}
.rp-dist-row.rp-in .rp-dist-bar i{width:var(--w)}
.rp-seg-full{background:linear-gradient(90deg,#0A84FF,#0062E6)}
.rp-seg-part{background:linear-gradient(90deg,#FFB340,#FF9F0A)}
.rp-seg-zero{background:linear-gradient(90deg,#FF7A70,#FF453A)}
.rp-dist-rate{width:58px;flex:none;text-align:right;font-size:13px;font-weight:600;color:var(--muted);font-variant-numeric:tabular-nums}
@media (prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}.rp-reveal{opacity:1!important;transform:none!important}.rp-dist-bar i{width:var(--w)!important}}
html.rp-static .rp-reveal{opacity:1!important;transform:none!important;transition:none!important}
html.rp-static .rp-dist-bar i{width:var(--w)!important;transition:none!important}
@media (max-width:640px){.wrap{padding:0 12px 40px;margin:16px auto}.top{padding:18px}h1{font-size:26px}}
@media print{
 body{background:#fff;color:#111}
 .wrap{max-width:none;margin:0;padding:0}
 .no-print{display:none!important}
 .top,.card,.panel,.blank,.group,.tablewrap{background:#fff!important;box-shadow:none!important;backdrop-filter:none!important;border:1px solid #ccc!important;border-radius:6px!important}
 .blank{break-inside:avoid}
 .rp-reveal{opacity:1!important;transform:none!important;transition:none!important}
 .rp-dist-bar i{width:var(--w)!important;transition:none!important}
}
`
}

function analysisScript(a, hasCauses, autoGen) {
  const keyJs = JSON.stringify(String(a.key || '')).replace(/</g, '\\u003c')
  return `<script>
var ANALYSIS_KEY = ${keyJs};
var AUTO_GEN = ${autoGen ? 'true' : 'false'};
var HAS_CAUSES = ${hasCauses ? 'true' : 'false'};
async function genAnalysis(refresh) {
  var b = document.getElementById('genBtn');
  var m = document.getElementById('genMsg');
  if (b) { b.disabled = true; b.textContent = refresh ? '重新生成中…' : '生成中…'; }
  if (m) m.textContent = '正在调用模型分析错答，请稍候（约 10–40 秒）…';
  try {
    var r = await fetch('/api/analysis', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: ANALYSIS_KEY, withAI: true, refresh: !!refresh }) });
    var j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok || !j || !j.ok) throw new Error((j && (j.error || j.detail)) || ('HTTP ' + r.status));
    location.reload();
  } catch (e) {
    if (m) m.textContent = '生成失败：' + ((e && e.message) || e);
    if (b) { b.disabled = false; b.textContent = HAS_CAUSES ? '重新生成错因分析' : '生成错因分析'; }
  }
}
if (AUTO_GEN && !HAS_CAUSES) { var b0 = document.getElementById('genBtn'); if (b0) genAnalysis(false); }
</script>`
}

function rpNumHtml(v) {
  const s = String(v == null ? 0 : v)
  const dec = s.indexOf('.') >= 0 ? s.split('.')[1].length : 0
  return '<span class="rp-num" data-to="' + escHtml(s) + '" data-dec="' + dec + '">' + escHtml(s) + '</span>'
}
function distributionBarHtml(b) {
  const n = Number(b.n) || 0
  if (!n) return '<span class="rp-dist-bar"></span>'
  const pct = (x) => (Number(x) || 0) * 100 / n
  return '<span class="rp-dist-bar">' +
    (b.fullCount ? '<i class="rp-seg-full" style="--w:' + pct(b.fullCount).toFixed(1) + '%;--d:0ms"></i>' : '') +
    (b.partialCount ? '<i class="rp-seg-part" style="--w:' + pct(b.partialCount).toFixed(1) + '%;--d:80ms"></i>' : '') +
    (b.zeroCount ? '<i class="rp-seg-zero" style="--w:' + pct(b.zeroCount).toFixed(1) + '%;--d:160ms"></i>' : '') +
    '</span>'
}
function reportMotionScript() {
  return `<script>
(function () {
  var reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) || /[?&]nomotion=1/.test(location.search);
  function ease(t) { return 1 - Math.pow(1 - t, 3); }
  function setFinalNums() {
    document.querySelectorAll('.rp-num').forEach(function (el) {
      var to = parseFloat(el.getAttribute('data-to')); var dec = parseInt(el.getAttribute('data-dec') || '0', 10);
      if (!isFinite(to)) return;
      el.textContent = dec ? to.toFixed(dec) : String(to);
    });
  }
  function animateNums() {
    document.querySelectorAll('.rp-num').forEach(function (el) {
      var to = parseFloat(el.getAttribute('data-to')); var dec = parseInt(el.getAttribute('data-dec') || '0', 10);
      if (!isFinite(to)) return;
      if (reduce) { el.textContent = dec ? to.toFixed(dec) : String(to); return; }
      var t0 = null;
      function step(now) {
        if (t0 === null) t0 = now;
        var p = Math.min(1, (now - t0) / 680);
        el.textContent = (to * ease(p)).toFixed(dec);
        if (p < 1) requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }
  function revealInView() {
    document.querySelectorAll('.rp-reveal').forEach(function (el) {
      var r = el.getBoundingClientRect();
      if (r.top < window.innerHeight && r.bottom > 0) el.classList.add('rp-in');
    });
  }
  window.replayReportMotion = function () {
    var els = document.querySelectorAll('.rp-reveal');
    els.forEach(function (el) { el.classList.remove('rp-in'); });
    if (reduce) { setFinalNums(); els.forEach(function (el) { el.classList.add('rp-in'); }); return; }
    requestAnimationFrame(function () { requestAnimationFrame(revealInView); });
    animateNums();
  };
  if (reduce) {
    document.querySelectorAll('.rp-reveal').forEach(function (el) { el.classList.add('rp-in'); });
    setFinalNums();
    return;
  }
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add('rp-in'); io.unobserve(en.target); } });
    }, { threshold: 0.08 });
    document.querySelectorAll('.rp-reveal').forEach(function (el) { io.observe(el); });
  } else { revealInView(); }
  setTimeout(revealInView, 450);
  animateNums();
})();
</script>`
}
function reportActionBar(a, dynamic, hasCauses) {
  const key = encodeURIComponent(String(a.key || ''))
  let s = '<div class="actions no-print">'
  if (dynamic && a.stats && a.stats.wrongTotal > 0) {
    if (hasCauses) s += '<button class="btn2" id="genBtn" onclick="genAnalysis(true)">重新生成错因分析</button>'
    else s += '<button class="btn" id="genBtn" onclick="genAnalysis(false)">生成错因分析</button>'
    s += '<span id="genMsg" class="muted"></span>'
  }
  s += '<a class="btn" href="/data?key=' + key + '">数据</a>'
  s += '<a class="btn" href="/export?key=' + key + '">导出 Excel</a>'
  s += '<button class="btn2" onclick="location.reload()">刷新</button>'
  s += '<a class="btn2" href="/report">全部报告</a>'
  s += '<button class="btn2" onclick="window.print()">打印 / 存 PDF</button>'
  s += '</div>'
  return s
}

function distributionHtml(b) {
  return Object.keys(b.scores || {}).sort((x, y) => Number(x) - Number(y)).map((k) => '<span class="pill">' + escHtml(k) + '分 × ' + escHtml(b.scores[k]) + '</span>').join('')
}

function renderReportHtml(a, dynamic, autoGen) {
  const s = a.stats || {}
  const stats = a.stats || {}
  const blanks = Array.isArray(stats.blanks) ? stats.blanks : []
  const causes = Array.isArray(a.causes) ? a.causes : []
  const causeMap = new Map(causes.map((x) => [x.blank, Array.isArray(x.causes) ? x.causes : []]))
  const hasCauses = causes.length > 0
  const wrongTotal = Number(stats.wrongTotal) || 0
  const overall = String(a.overall || '')
  const err = String(a.causeError || '')
  const range = stats.firstTs ? fmtLocal(stats.firstTs) + ' — ' + fmtLocal(stats.lastTs) : ''
  const date = fmtLocal(a.generatedAt || new Date().toISOString())
  const summary = Array.isArray(stats.summary) ? stats.summary : []
  let html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtml(a.title || '批阅分析报告') + ' · 批阅分析</title><script>if(/[?&]nomotion=1/.test(location.search))document.documentElement.classList.add(\'rp-static\');</script><style>' + basePageCss() + '</style></head><body><div class="wrap">'
  html += '<div class="top"><div><div class="eyebrow">智学网 AI 阅卷 · 批阅分析报告</div><h1>' + escHtml(a.title || ('第' + (a.number || '?') + '题')) + '</h1>'
  html += '<div class="meta">' + escHtml(stats.records) + ' 份 · 满分 ' + escHtml(stats.full) + ' 分 · ' + escHtml(range) + '</div>'
  html += '<div class="meta">报告生成：' + escHtml(date) + ' · 错因模型：' + escHtml(a.analysisModel || '') + '</div></div>'
  html += reportActionBar(a, dynamic, hasCauses) + '</div>'
  html += '<div class="cards">'
  html += '<div class="card rp-reveal" style="--d:0ms"><div class="k">平均分</div><div class="v">' + rpNumHtml(stats.avg) + ' <span class="muted">/ ' + escHtml(stats.full) + '</span></div><div class="s">得分率 ' + escHtml(stats.rate) + '%</div></div>'
  html += '<div class="card rp-reveal" style="--d:70ms"><div class="k">最高分</div><div class="v">' + rpNumHtml(stats.max) + '</div><div class="s">最低分 ' + escHtml(stats.min) + '</div></div>'
  html += '<div class="card rp-reveal" style="--d:140ms"><div class="k">批阅份数</div><div class="v">' + rpNumHtml(stats.records) + '</div><div class="s">不含测试/未提交</div></div>'
  html += '<div class="card rp-reveal" style="--d:210ms"><div class="k">错答空次数</div><div class="v">' + rpNumHtml(wrongTotal) + '</div><div class="s">共 ' + escHtml(stats.blankCount) + ' 个空</div></div>'
  html += '</div>'

  html += '<h2>各空得分情况</h2>'
  if (summary.length) html += '<div class="panel rp-reveal"><ul class="summary">' + summary.map((x) => '<li>' + escHtml(x) + '</li>').join('') + '</ul></div>'
  if (blanks.length) {
    html += '<div class="rp-dist"><div class="rp-dist-legend"><span><i class="rp-leg-full"></i>满分</span><span><i class="rp-leg-part"></i>部分得分</span><span><i class="rp-leg-zero"></i>零分</span></div>'
    blanks.forEach((b, i) => { html += '<div class="rp-dist-row rp-reveal" style="--d:' + (i * 55) + 'ms"><span class="rp-dist-name">' + escHtml(b.blank) + '</span>' + distributionBarHtml(b) + '<span class="rp-dist-rate">' + escHtml(b.rate) + '%</span></div>' })
    html += '</div>'
  }
  html += '<div class="tablewrap rp-reveal"><table><thead><tr><th>空</th><th class="num">满分</th><th class="num">平均分</th><th class="num">得分率</th><th class="num">满分人数</th><th class="num">部分得分</th><th class="num">零分</th><th class="num">待核对</th><th>得分分布（分 × 人数）</th></tr></thead><tbody>'
  for (const b of blanks) {
    html += '<tr><td><b>' + escHtml(b.blank) + '</b></td><td class="num">' + escHtml(b.full) + '</td><td class="num">' + escHtml(b.avg) + '</td><td class="num">' + escHtml(b.rate) + '%</td><td class="num">' + escHtml(b.fullCount) + '</td><td class="num">' + escHtml(b.partialCount) + '</td><td class="num">' + escHtml(b.zeroCount) + '</td><td class="num">' + escHtml(b.reviewCount) + '</td><td>' + distributionHtml(b) + '</td></tr>'
  }
  html += '</tbody></table></div>'

  html += '<h2>错因分析</h2>'
  if (err) html += '<div class="warn">错因分析生成失败：' + escHtml(err) + '。上面的统计仍可用，可点「生成错因分析」重试。</div>'
  if (hasCauses && overall) html += '<div class="overall rp-reveal"><b>总览：</b>' + escHtml(overall) + '</div>'
  let blankHtml = ''
  for (const b of blanks) {
    if (!b.wrongTotal) {
      blankHtml += '<div class="blank rp-reveal"><h3>' + escHtml(b.blank) + ' <span class="tag">全部满分</span></h3><div class="muted">本空 ' + escHtml(b.n) + ' 份均得满分。</div></div>'
      continue
    }
    const list = causeMap.get(b.blank) || []
    let causesHtml = ''
    if (list.length) {
      causesHtml = '<div class="causes">' + list.map((c, idx) =>
        '<div class="cause rp-reveal" style="--d:' + (idx * 55) + 'ms"><div class="cause-head"><b>' + escHtml(c.label) + '</b><span class="count">约 ' + escHtml(c.count) + ' 人</span></div>' +
        (c.samples && c.samples.length ? '<div class="samples">典型作答：' + c.samples.map((x) => '「' + escHtml(x) + '」').join(' ') + '</div>' : '') +
        (c.teaching ? '<div class="teach">讲评建议：' + escHtml(c.teaching) + '</div>' : '') +
        '</div>').join('') + '</div>'
    } else {
      causesHtml = '<div class="pending">该空错因分析尚未生成。</div>'
    }
    const wrongs = Array.isArray(b.wrongs) ? b.wrongs : []
    const wrongTable = wrongs.length ? '<details class="raw"><summary>查看高频错答样本（' + escHtml(b.uniqueWrongs) + ' 种，列出前 ' + wrongs.length + ' 种）</summary><div class="tablewrap"><table class="small"><thead><tr><th>出现次数</th><th>学生作答</th><th>得分</th><th>原判分理由</th></tr></thead><tbody>' +
      wrongs.slice(0, 12).map((w) => '<tr><td>×' + escHtml(w.count) + '</td><td>' + escHtml(w.student) + '</td><td>' + escHtml(w.score) + '/' + escHtml(w.full) + '</td><td>' + escHtml(w.reason || '—') + '</td></tr>').join('') +
      '</tbody></table></div></details>' : ''
    blankHtml += '<div class="blank rp-reveal"><h3>' + escHtml(b.blank) + ' <span class="muted">满分 ' + escHtml(b.full) + ' · 错答 ' + escHtml(b.wrongTotal) + ' 份</span></h3>' + causesHtml + wrongTable + '</div>'
  }
  if (wrongTotal > 0 && !hasCauses) {
    html += '<div class="pending" style="margin-bottom:10px;">错因分析尚未生成。' + (dynamic ? '点上方「生成错因分析」按钮，模型会基于错答样本归纳主要错因（约 10–40 秒）。' : '') + '</div>'
  } else if (!wrongTotal) {
    html += '<div class="overall">本次批阅没有发现失分，暂无错因可分析。</div>'
  }
  html += blankHtml
  html += '<div class="foot">错因分析由模型基于错答样本归纳，count 为估计影响人数，仅供讲评参考；请结合原始作答核对。待核对 = 模型自报 review 为「识别不清」「判分存疑」或「依据缺失」；旧记录没有 review 字段时，回退为 confidence &lt; 0.8。待核对只表示模型拿不准，不代表判错；正常答错、缺采分点不在此列。数据来源：本机 zx_records.jsonl；新提交的记录点上方「刷新」后更新。' + escHtml(' 智学网 AI 阅卷助手 v' + APP_VERSION) + '</div>'
  html += '</div>'
  if (dynamic) html += analysisScript(a, hasCauses, autoGen)
  html += reportMotionScript()
  html += '</body></html>'
  return html
}

function renderGroupIndexHtml(title, intro) {
  const groups = listAnalysisGroups()
  const rows = groups.map((g) =>
    '<div class="group"><div><b>' + escHtml(g.title) + '</b><div class="meta">' + escHtml(g.count) + ' 份 · ' + escHtml(fmtLocal(g.firstTs)) + ' — ' + escHtml(fmtLocal(g.lastTs)) + '</div></div>' +
    '<div class="actions no-print" style="margin:0"><a class="btn2" href="/report?key=' + encodeURIComponent(g.key) + '">批阅分析</a><a class="btn2" href="/data?key=' + encodeURIComponent(g.key) + '">数据</a><a class="btn" href="/export?key=' + encodeURIComponent(g.key) + '">导出 Excel</a></div></div>'
  ).join('')
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtml(title) + '</title><style>' + basePageCss() + '</style></head><body><div class="wrap"><div class="top"><div><div class="eyebrow">智学网 AI 阅卷</div><h1>' + escHtml(title) + '</h1><div class="meta">' + escHtml(intro) + '</div></div><div class="actions no-print"><a class="btn2" href="/config">题目设置</a><a class="btn2" href="/report">全部报告</a><a class="btn2" href="/data">全部数据</a></div></div>' +
    (rows || '<div class="empty">还没有批阅记录。开始自动阅卷后，这里会出现每次批阅的批次。</div>') +
    '<div class="foot">每轮阅卷结束会自动生成统计和错因分析；旧记录（升级前没有场次字段）按题号归为一组，仅用于回顾。' + escHtml(' 智学网 AI 阅卷助手 v' + APP_VERSION) + '</div></div></body></html>'
}

function renderDataHtml(a) {
  const s = a.stats || {}
  const blanks = Array.isArray(s.blanks) ? s.blanks : []
  const causes = Array.isArray(a.causes) ? a.causes : []
  const hasCauses = causes.length > 0
  const err = String(a.causeError || '')
  const wrongTotal = Number(s.wrongTotal) || 0
  const g = resolveAnalysisGroup(a.key)
  const recs = g ? g.records.filter((r) => Array.isArray(r.answers) && r.answers.length) : []
  const range = s.firstTs ? fmtLocal(s.firstTs) + ' — ' + fmtLocal(s.lastTs) : ''
  const k = encodeURIComponent(String(a.key || ''))
  let html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtml(a.title || '批阅数据') + ' · 数据</title><style>' + basePageCss() + '</style></head><body><div class="wrap">'
  html += '<div class="top"><div><div class="eyebrow">智学网 AI 阅卷 · 批阅数据</div><h1>' + escHtml(a.title || ('第' + (a.number || '?') + '题')) + '</h1><div class="meta">' + escHtml(s.records) + ' 份 · 满分 ' + escHtml(s.full) + ' 分 · ' + escHtml(range) + '</div></div>'
  html += '<div class="actions no-print"><a class="btn" href="/export?key=' + k + '">导出 Excel</a><a class="btn2" href="/report?key=' + k + '">查看分析报告</a><button class="btn2" onclick="location.reload()">刷新</button><a class="btn2" href="/data">全部数据</a><button class="btn2" onclick="window.print()">打印 / 存 PDF</button></div></div>'
  html += '<div class="tabs no-print"><a href="#scores">各空得分</a><a href="#causes">错因分析</a><a href="#wrongs">高频错答</a><a href="#records">逐份记录</a></div>'

  html += '<h2 id="scores">各空得分情况</h2>'
  if (Array.isArray(s.summary) && s.summary.length) html += '<div class="panel"><ul class="summary">' + s.summary.map((x) => '<li>' + escHtml(x) + '</li>').join('') + '</ul></div>'
  html += '<div class="tablewrap"><table><thead><tr><th>空</th><th class="num">满分</th><th class="num">批阅份数</th><th class="num">平均分</th><th class="num">得分率</th><th class="num">满分人数</th><th class="num">部分得分</th><th class="num">零分</th><th class="num">待核对</th><th class="num">错答份数</th><th class="num">错答种数</th><th>得分分布（分 × 人数）</th></tr></thead><tbody>'
  for (const b of blanks) {
    html += '<tr><td><b>' + escHtml(b.blank) + '</b></td><td class="num">' + escHtml(b.full) + '</td><td class="num">' + escHtml(b.n) + '</td><td class="num">' + escHtml(b.avg) + '</td><td class="num">' + escHtml(b.rate) + '%</td><td class="num">' + escHtml(b.fullCount) + '</td><td class="num">' + escHtml(b.partialCount) + '</td><td class="num">' + escHtml(b.zeroCount) + '</td><td class="num">' + escHtml(b.reviewCount) + '</td><td class="num">' + escHtml(b.wrongTotal) + '</td><td class="num">' + escHtml(b.uniqueWrongs) + '</td><td>' + distributionHtml(b) + '</td></tr>'
  }
  html += '</tbody></table></div>'

  html += '<h2 id="causes">错因分析数据</h2>'
  if (err) html += '<div class="warn">错因分析生成失败：' + escHtml(err) + '</div>'
  if (a.overall) html += '<div class="overall"><b>总览：</b>' + escHtml(a.overall) + '</div>'
  if (hasCauses) {
    const causeRows = []
    for (const item of causes) {
      for (const c of item.causes || []) {
        causeRows.push('<tr><td><b>' + escHtml(item.blank) + '</b></td><td>' + escHtml(c.label) + '</td><td class="num">' + escHtml(c.count) + '</td><td>' + escHtml((c.samples || []).join(' / ')) + '</td><td>' + escHtml(c.teaching || '') + '</td></tr>')
      }
    }
    html += '<div class="tablewrap"><table><thead><tr><th>空</th><th>错因</th><th class="num">估计人数</th><th>典型作答</th><th>讲评建议</th></tr></thead><tbody>' + causeRows.join('') + '</tbody></table></div>'
  } else if (wrongTotal > 0) {
    html += '<div class="pending">错因分析尚未生成。' + (a.kind === 'legacy' ? '旧记录没有保存当时的题目和标准答案，仍可基于错答样本生成。' : '') + ' <button class="btn" id="genBtn" onclick="genAnalysis(false)" style="margin-left:6px;">生成错因分析</button><span id="genMsg" class="muted" style="margin-left:8px;"></span></div>'
  } else {
    html += '<div class="pending">本次没有失分，无需错因分析。</div>'
  }

  html += '<h2 id="wrongs">高频错答</h2>'
  let wrongRows = ''
  for (const b of blanks) {
    for (const w of (Array.isArray(b.wrongs) ? b.wrongs.slice(0, 8) : [])) {
      wrongRows += '<tr><td><b>' + escHtml(b.blank) + '</b></td><td class="num">×' + escHtml(w.count) + '</td><td>' + escHtml(w.student) + '</td><td class="num">' + escHtml(w.score) + '/' + escHtml(w.full) + '</td><td>' + escHtml(w.reason || '') + '</td></tr>'
    }
  }
  html += wrongRows ? '<div class="tablewrap"><table><thead><tr><th>空</th><th class="num">出现次数</th><th>学生作答</th><th class="num">得分</th><th>原判分理由</th></tr></thead><tbody>' + wrongRows + '</tbody></table></div>' : '<div class="empty">没有错答样本。</div>'

  html += '<h2 id="records">逐份记录</h2>'
  const blankNames = blanks.map((b) => b.blank)
  const structure = Array.isArray(s.structure) && s.structure.length ? s.structure : blanks.map((b) => ({ blank: b.blank, full: b.full }))
  const sigOf = (arr) => arr.map((x) => x.blank + '|' + Math.round((Number(x.full) || 0) * 10) / 10).sort().join(';')
  const targetSig = sigOf(structure)
  const normRecs = recs.map((r) => {
    const merged = mergeRecordAnswers(r.answers)
    return { r, merged, sig: sigOf(merged) }
  }).filter((x) => x.sig === targetSig)
  const recent = normRecs.slice(-100).reverse()
  if (recent.length) {
    let head = '<tr><th>时间</th><th class="num">总分</th>' + blankNames.map((n) => '<th class="num">' + escHtml(n) + '</th>').join('') + '<th class="num">待核对空</th></tr>'
    let body = ''
    for (const { r, merged } of recent) {
      const map = new Map(merged.map((x) => [x.blank, x]))
      let sum = 0, low = 0
      const cells = []
      for (const n of blankNames) {
        const x = map.get(n)
        if (x) {
          const sc = Number(x.score) || 0; sum += sc
          if (x.review) low++
          cells.push('<td class="num">' + escHtml(sc) + '</td>')
        } else cells.push('<td class="num">—</td>')
      }
      body += '<tr><td>' + escHtml(fmtLocal(r.ts)) + '</td><td class="num">' + escHtml(sum) + '</td>' + cells.join('') + '<td class="num">' + escHtml(low) + '</td></tr>'
    }
    html += '<div class="muted" style="margin-bottom:6px;">仅显示最近 ' + recent.length + ' 份（第 ' + escHtml(s.records || 0) + ' 份统计范围内；空结构与多数记录不一致的旧记录未列出，完整逐份数据请导出 Excel）。</div><div class="tablewrap"><table class="small"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>'
  } else html += '<div class="empty">没有记录。</div>'

  html += '<div class="foot">数据由本机 zx_records.jsonl 计算；新提交的记录点「刷新」后更新。待核对 = 模型自报 review 为识别不清/判分存疑/依据缺失；旧记录无 review 字段时回退为 confidence &lt; 0.8。' + escHtml(' 智学网 AI 阅卷助手 v' + APP_VERSION) + '</div></div>'
  html += analysisScript(a, hasCauses, false) + '</body></html>'
  return html
}

// ---------- 最小化 XLSX 导出（无第三方依赖）----------
function xmlEsc(s) {
  return String(s == null ? '' : s).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
function xlColName(n) {
  let s = ''
  while (n > 0) { n--; s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) }
  return s
}
function sheetXml(rows, widths) {
  let out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  if (widths && widths.length) {
    out += '<cols>' + widths.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols>'
  }
  out += '<sheetData>'
  rows.forEach((row, ri) => {
    const r = ri + 1
    out += '<row r="' + r + '">'
    row.forEach((cell, ci) => {
      if (cell == null || cell === '') return
      const addr = xlColName(ci + 1) + r
      let v = cell, style = 0
      if (typeof cell === 'object') { v = cell.v; style = cell.s || 0 }
      if (typeof v === 'number' && isFinite(v)) {
        out += '<c r="' + addr + '"' + (style ? ' s="' + style + '"' : '') + '><v>' + v + '</v></c>'
      } else {
        out += '<c r="' + addr + '" t="inlineStr"' + (style ? ' s="' + style + '"' : '') + '><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>'
      }
    })
    out += '</row>'
  })
  out += '</sheetData></worksheet>'
  return out
}
function crc32(buf) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) {
    let c = (crc ^ buf[i]) & 0xFF
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}
function makeZip(files) {
  const chunks = []
  const central = []
  let offset = 0
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8')
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, data)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += local.length + name.length + data.length
  }
  let cdSize = 0
  for (const c of central) cdSize += c.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, ...central, eocd])
}
function storageInfo() {
  let records = 0
  try {
    if (existsSync(REC_JSONL)) records = readFileSync(REC_JSONL, 'utf8').split('\n').filter((l) => l.trim()).length
  } catch {}
  let images = 0
  let imageBytes = 0
  try {
    if (existsSync(REC_DIR)) {
      for (const f of readdirSync(REC_DIR)) {
        try {
          const st = statSync(path.join(REC_DIR, f))
          if (st.isFile()) { images++; imageBytes += st.size }
        } catch {}
      }
    }
  } catch {}
  let reports = 0
  try {
    if (existsSync(REPORT_DIR)) reports = readdirSync(REPORT_DIR).filter((f) => /\.html$/i.test(f)).length
  } catch {}
  return { records, images, imageBytes, reports }
}

function buildBackupZip() {
  const files = []
  const add = (name, data) => files.push({ name, data })
  try {
    if (existsSync(REC_JSONL)) add('zx_records.jsonl', readFileSync(REC_JSONL))
    if (existsSync(REC_DIR)) {
      for (const f of readdirSync(REC_DIR)) {
        const p = path.join(REC_DIR, f)
        try { if (statSync(p).isFile()) add('zx_records/' + f, readFileSync(p)) } catch {}
      }
    }
    if (existsSync(REPORT_DIR)) {
      for (const f of readdirSync(REPORT_DIR)) {
        if (!/\.(json|html)$/i.test(f)) continue
        const p = path.join(REPORT_DIR, f)
        try { if (statSync(p).isFile()) add('zx_reports/' + f, readFileSync(p)) } catch {}
      }
    }
    if (existsSync(QUESTION_FILE)) add('zx_question.json', readFileSync(QUESTION_FILE))
  } catch {}
  add('README.txt', '智学网 AI 阅卷助手 · 批阅记录备份\r\n\r\n解压后：\r\n- zx_records.jsonl：全部批阅记录（每行一条 JSON）\r\n- zx_records/：答题卡原图\r\n- zx_reports/：批阅分析报告（json/html）\r\n- zx_question.json：备份时的题目与评分规则\r\n\r\n恢复：把 zx_records.jsonl、zx_records、zx_reports、zx_question.json 放回新安装的程序目录即可（覆盖前先备份对方旧文件）。\r\n')
  return files
}

function cleanupOldImages(days, dryRun) {
  const cutoff = Date.now() - days * 86400000
  let removed = 0
  let freedBytes = 0
  try {
    if (existsSync(REC_DIR)) {
      for (const f of readdirSync(REC_DIR)) {
        if (!/\.(jpg|jpeg|png|webp)$/i.test(f)) continue
        const p = path.join(REC_DIR, f)
        try {
          const st = statSync(p)
          if (!st.isFile() || st.mtimeMs >= cutoff) continue
          if (!dryRun) unlinkSync(p)
          removed++
          freedBytes += st.size
        } catch {}
      }
    }
  } catch {}
  return { removed, freedBytes, days, dryRun }
}

function buildXlsx(a) {
  const s = a.stats || {}
  const H = { s: 1 }
  const header = (arr) => arr.map((v) => ({ v, s: 1 }))
  const W = (v) => ({ v, s: 2 })
  const sheet1 = [
    header(['项目', '内容']),
    [W('考试'), W(a.exam || '未记录')],
    [W('题号'), W('第' + (a.number || '?') + '题')],
    [W('满分'), s.full],
    [W('批阅份数'), s.records],
    [W('未计入统计（旧记录空结构/分值不一致）'), Number(s.excluded) || 0],
    [W('平均分'), s.avg],
    [W('得分率(%)'), s.rate],
    [W('最高分'), s.max],
    [W('最低分'), s.min],
    [W('批阅时间'), W((s.firstTs ? fmtLocal(s.firstTs) + ' — ' + fmtLocal(s.lastTs) : ''))],
    [W('报告生成时间'), W(fmtLocal(a.generatedAt || new Date().toISOString()))],
    [W('待核对空数（模型自报）'), Number(s.reviewTotal) || 0],
    [W('待核对涉及份数'), Number(s.reviewPapers) || 0],
    [W('错因总览'), W(a.overall || (s.wrongTotal ? (a.causes && a.causes.length ? '' : '尚未生成错因分析') : '全部作答满分'))],
    [W('说明'), W('统计由本机判分记录计算；错因由模型基于错答样本归纳，count 为估计人数，仅供讲评参考。待核对 = 模型自报 review 为识别不清/判分存疑/依据缺失，旧记录无 review 字段时回退为 confidence<0.8；只表示模型拿不准，不代表判错。')],
  ]
  const sheet2 = [header(['空编号', '满分', '批阅份数', '平均分', '得分率(%)', '满分人数', '部分得分人数', '零分人数', '待核对空数', '错答份数', '不同错答种数', '得分分布（分 × 人数）'])]
  for (const b of s.blanks || []) {
    sheet2.push([
      W(b.blank), b.full, b.n, b.avg, b.rate, b.fullCount, b.partialCount, b.zeroCount, b.reviewCount, b.wrongTotal, b.uniqueWrongs,
      W(Object.keys(b.scores || {}).sort((x, y) => Number(x) - Number(y)).map((k) => k + '分×' + b.scores[k]).join('；')),
    ])
  }
  const sheet3 = [header(['空编号', '错因', '估计人数', '典型作答', '讲评建议'])]
  if (a.overall) sheet3.push([W('（总体）'), W(a.overall), '', '', ''])
  const causeMap = new Map((Array.isArray(a.causes) ? a.causes : []).map((x) => [x.blank, x.causes || []]))
  for (const b of s.blanks || []) {
    const list = causeMap.get(b.blank) || []
    if (list.length) {
      for (const c of list) sheet3.push([W(b.blank), W(c.label), Number(c.count) || 0, W((c.samples || []).join(' ／ ')), W(c.teaching || '')])
    } else if (b.wrongTotal > 0) {
      sheet3.push([W(b.blank), W(a.causeError ? ('生成失败：' + a.causeError) : '尚未生成错因分析'), '', '', ''])
    }
  }
  const sheet4 = [header(['空编号', '出现次数', '学生作答', '得分', '满分', '原判分理由'])]
  for (const b of s.blanks || []) {
    for (const w of (b.wrongs || [])) sheet4.push([W(b.blank), w.count, W(w.student), w.score, w.full, W(w.reason || '')])
  }
  const sheet5 = [header(['序号', '时间', '总分', ...(s.blanks || []).map((b) => b.blank), '待核对空数'])]
  const g = resolveAnalysisGroup(a.key)
  const recs = (g ? g.records : []).filter((r) => Array.isArray(r.answers) && r.answers.length)
  const blankNames = (s.blanks || []).map((b) => b.blank)
  const structure = Array.isArray(s.structure) && s.structure.length ? s.structure : (s.blanks || []).map((b) => ({ blank: b.blank, full: b.full }))
  const sigOf = (arr) => arr.map((x) => x.blank + '|' + Math.round((Number(x.full) || 0) * 10) / 10).sort().join(';')
  const targetSig = sigOf(structure)
  let rowNo = 0
  for (const r of recs) {
    const merged = mergeRecordAnswers(r.answers)
    if (sigOf(merged) !== targetSig) continue
    const m = new Map(merged.map((x) => [x.blank, x]))
    let sum = 0, low = 0
    const cells = blankNames.map((n) => {
      const x = m.get(n)
      if (!x) return ''
      const sc = Number(x.score) || 0
      sum += sc
      if (x.review) low++
      return sc
    })
    rowNo++
    sheet5.push([rowNo, W(fmtLocal(r.ts)), sum, ...cells, low])
  }
  const sheets = [
    { name: '总览', xml: sheetXml(sheet1, [22, 100]) },
    { name: '各空得分', xml: sheetXml(sheet2, [18, 8, 10, 10, 10, 10, 12, 10, 12, 10, 12, 46]) },
    { name: '错因分析', xml: sheetXml(sheet3, [18, 28, 10, 50, 44]) },
    { name: '高频错答', xml: sheetXml(sheet4, [18, 10, 46, 8, 8, 46]) },
    { name: '逐份记录', xml: sheetXml(sheet5, [7, 20, 8, ...blankNames.map(() => 14), 13]) },
  ]
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="宋体"/></font><font><b/><sz val="11"/><name val="宋体"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
  const sheetTags = sheets.map((sh, i) => '<sheet name="' + xmlEsc(sh.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('')
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + sheetTags + '</sheets></workbook>'
  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets.map((sh, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
    '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets.map((sh, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
  const files = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: styles },
  ]
  sheets.forEach((sh, i) => files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sh.xml }))
  return makeZip(files)
}

// ---- 极简 zip / docx 提取（无第三方依赖）----
function unzipEntries(buf) {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('not-a-zip')
  const cdCount = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = {}
  let p = cdOffset
  for (let n = 0; n < cdCount; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    entries[name] = { method, compSize, localOff }
    p += 46 + nameLen + extraLen + commentLen
  }
  return {
    has(name) { return !!entries[name] },
    names() { return Object.keys(entries) },
    read(name) {
      const e = entries[name]
      if (!e) return null
      const lo = e.localOff
      if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) return null
      const nl = buf.readUInt16LE(lo + 26)
      const el = buf.readUInt16LE(lo + 28)
      const start = lo + 30 + nl + el
      const data = buf.subarray(start, start + e.compSize)
      if (e.method === 0) return Buffer.from(data)
      if (e.method === 8) { try { return zlib.inflateRawSync(data) } catch { return null } }
      return null
    },
  }
}

function parseDocx(buf, number) {
  const zip = unzipEntries(buf)
  const docXml = (zip.read('word/document.xml') || Buffer.from('')).toString('utf8')
  const relsXml = (zip.read('word/_rels/document.xml.rels') || Buffer.from('')).toString('utf8')
  const relMap = {}
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = m[0]
    const id = (tag.match(/\bId="([^"]+)"/) || [])[1]
    const target = (tag.match(/\bTarget="([^"]+)"/) || [])[1]
    if (id && target) relMap[id] = target
  }
  const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  const rawParas = docXml.split(/<\/w:p>/)
  const plainOf = (para) => decode((para.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join(''))
  // 按题号切段：从「N．/N./第N题」到下一个不同题号，避免整本 docx 所有图片超帧
  const want = String(number || '').trim()
  let start = 0
  let end = rawParas.length
  if (want) {
    let s = -1
    let e = -1
    for (let i = 0; i < rawParas.length; i++) {
      const t = plainOf(rawParas[i]).trim()
      if (s < 0) {
        if (new RegExp('^\\s*' + want + '\\s*[．.、]').test(t) || new RegExp('^\\s*第\\s*' + want + '\\s*题').test(t)) s = i
      } else {
        const n = t.match(/^\s*(\d{1,2})\s*[．.、]/) || t.match(/^第\s*(\d{1,2})\s*题/)
        if (n && n[1] !== want) { e = i; break }
      }
    }
    if (s >= 0) { start = s; end = e < 0 ? rawParas.length : e }
  }
  const parts = []
  let textBuf = ''
  const images = []
  const skipped = []
  const flushText = () => {
    if (textBuf.trim()) parts.push({ type: 'text', text: textBuf })
    textBuf = ''
  }
  const IMG_CAP = 160
  const BYTES_CAP = 2.5 * 1024 * 1024
  let imgBytes = 0
  const paras = rawParas.slice(start, end)
  for (const para of paras) {
    const re = /<w:t[^>]*>([^<]*)<\/w:t>|<(?:a:blip|v:imagedata)\b[^>]*?(?:r:embed|r:id)="([^"]+)"/g
    let m
    while ((m = re.exec(para)) !== null) {
      if (m[1] !== undefined) {
        textBuf += decode(m[1])
      } else if (m[2]) {
        const target = relMap[m[2]]
        if (!target) continue
        const path = target.startsWith('/') ? target.slice(1) : 'word/' + target.replace(/^\.\//, '')
        const data = zip.read(path)
        if (!data) { skipped.push(path); continue }
        const ext = (path.split('.').pop() || '').toLowerCase()
        const mime = ext === 'png' ? 'image/png' : (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg' : (ext === 'gif' ? 'image/gif' : '')
        if (!mime || images.length >= IMG_CAP || imgBytes + data.length > BYTES_CAP) { skipped.push(path); continue }
        const imgPart = { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + data.toString('base64') } }
        flushText()
        parts.push(imgPart)
        images.push(path)
        imgBytes += data.length
      }
    }
    textBuf += '\n'
  }
  flushText()
  const wholeText = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim()
  return { parts, text: wholeText, images, skipped, range: { start, end, total: rawParas.length } }
}

const CONFIG_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI 阅卷 · 题目设置</title>
<style>
${basePageCss()}
.wrap { max-width: 980px; }
.top { margin-bottom: 16px; }
.top .meta { max-width: 780px; line-height: 1.75; }
.row { display: flex; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
.grow { flex: 1; min-width: 200px; }
label { display: block; font-size: 13.5px; font-weight: 600; color: #334A66; margin-bottom: 5px; }
input, textarea { width: 100%; box-sizing: border-box; border: 1px solid rgba(18,36,61,.14); border-radius: 12px; padding: 10px 12px; font: 14.5px/1.65 "Noto Sans SC","Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif; color: #12243D; background: rgba(255,255,255,.72); transition: border-color .16s, box-shadow .16s, background .16s; }
input:hover, textarea:hover { background: rgba(255,255,255,.86); }
input:focus, textarea:focus { outline: none; border-color: #007AFF; box-shadow: 0 0 0 3px rgba(10,132,255,.16); background: rgba(255,255,255,.94); }
input[type=radio] { width: auto; padding: 0; accent-color: #007AFF; border: none; box-shadow: none; background: transparent; }
.upload-row { align-items: stretch; }
.upload-row .btn2 { align-self: stretch; height: auto; white-space: nowrap; }
.file-box { position: relative; display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 6px 8px; border: 1.5px dashed rgba(0,98,214,.28); border-radius: 14px; background: rgba(255,255,255,.5); transition: border-color .16s, background .16s, box-shadow .16s; }
.file-box:hover { border-color: rgba(0,98,214,.5); background: rgba(255,255,255,.72); }
.file-box.drag { border-color: #007AFF; background: rgba(232,244,255,.92); box-shadow: 0 0 0 3px rgba(10,132,255,.14); }
.file-input { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; opacity: 0; overflow: hidden; pointer-events: none; }
.file-btn { display: inline-flex; align-items: center; gap: 7px; flex: none; height: 34px; margin: 0; padding: 0 14px; border-radius: 10px; border: 1px solid rgba(18,36,61,.12); background: linear-gradient(150deg,#fff,#EEF6FF); color: #0B5FC7; font-size: 13.5px; font-weight: 600; cursor: pointer; box-shadow: 0 2px 6px rgba(18,36,61,.06); transition: transform .15s, box-shadow .15s, border-color .15s, background .15s; }
.file-btn:hover { border-color: rgba(0,98,214,.35); box-shadow: 0 4px 12px rgba(0,98,214,.16); transform: translateY(-1px); }
.file-btn:active { transform: translateY(0) scale(.98); }
.file-btn svg { width: 16px; height: 16px; flex: none; }
.file-input:focus-visible + .file-btn { outline: 2px solid #007AFF; outline-offset: 2px; }
.file-name { flex: 1; min-width: 0; font-size: 14px; color: #6B7B90; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-name.has-file { color: #12243D; font-weight: 500; }
@media (prefers-reduced-motion: reduce) { .file-btn { transition: none; } .file-btn:hover { transform: none; } }
textarea { resize: vertical; line-height: 1.7; }
input::placeholder, textarea::placeholder { color: #8A99AD; }
.card { padding: 20px 22px; border-radius: 22px; }
#msg { margin-left: 4px; font-size: 14px; color: #0062D6; font-weight: 600; }
#parseMsg { font-size: 14px; color: #0062D6; min-height: 20px; line-height: 1.6; }
.tip { margin-top: 10px; font-size: 13.5px; color: #4E5F78; line-height: 1.8; }
.radio-line { display: inline-flex; align-items: center; gap: 6px; margin: 0; font-size: 14.5px; font-weight: 500; color: #12243D; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <div class="eyebrow">智学网 AI 阅卷 · v${APP_VERSION}</div>
      <h1>题目设置</h1>
      <div class="meta">上传教师版试卷/解析文件（PDF、Word、试卷截图或 txt），自动识别并填入题号、满分、题目原文、标准答案与给分细则；核对后点「保存」。保存后切回智学网阅卷页按 F5 刷新，右下角面板就会用新的标准判分。</div>
      <div class="actions" style="margin-top:12px;">
        <a class="btn2" href="/report">批阅报告</a>
        <a class="btn2" href="/data">数据（可导出 Excel）</a>
      </div>
    </div>
  </div>
  <div class="card" style="margin-bottom:14px;">
    <div class="row upload-row" style="margin-bottom:8px;">
      <div class="grow file-box" id="fileBox" title="选择或拖入 PDF、Word、图片、txt 文件">
        <input class="file-input" type="file" id="fileInput" accept=".pdf,.docx,.png,.jpg,.jpeg,.webp,.txt,.md,image/*,application/pdf">
        <label class="file-btn" for="fileInput">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="m8 8 4-4 4 4"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>
          <span id="fileBtnText">选择文件</span>
        </label>
        <span class="file-name" id="fileName">未选择文件</span>
      </div>
      <button class="btn2" id="parseBtn">识别并填入（当前题号）</button>
    </div>
    <div id="parseMsg"></div>
    <div class="tip" style="margin-top:6px;">支持 PDF、Word（.docx）、试卷截图、txt。PDF 会用浏览器把每页渲染成图片再交给视觉模型识别，页数多时需要等一会儿。先在上面的「题号」框填当前题号，再点「识别并填入」。如果答案和试卷是两个文件，分开传：先传带答案/细则的那个，再传带题目原文的那个（空字段不会覆盖已有内容）。识别结果会填进下面的表单，点「保存」才生效。</div>
  </div>
  <div class="card">
    <div class="row">
      <div class="grow"><label>考试名称（可选）</label><input id="exam" placeholder="例如：合肥八中高三12月阶段检测化学"></div>
      <div style="width:110px"><label>题号</label><input id="number" placeholder="16"></div>
      <div style="width:110px"><label>满分</label><input id="full" type="number" min="0" step="1" placeholder="14"></div>
    </div>
    <div class="row">
      <div class="grow"><label>停止方式（二选一）</label>
        <div style="display:flex;gap:18px;align-items:center;flex-wrap:wrap;padding-top:4px;">
          <label class="radio-line"><input type="radio" name="stopMode" value="auto" checked> 自动判定：按页面「初评已阅量/任务量」自动停</label>
          <label class="radio-line"><input type="radio" name="stopMode" value="manual"> 手动限定份数</label>
        </div>
      </div>
      <div style="width:210px"><label>手动限定份数（选手动时填）</label><input id="maxPapers" type="number" min="1" step="1" placeholder="例如 50"></div>
    </div>
    <div class="row"><div class="grow"><label>题目原文（题干、所有小问、选项都写进来）</label><textarea id="question" rows="11" placeholder="把试卷上的题目原文贴进来……"></textarea></div></div>
    <div class="row"><div class="grow"><label>标准答案与给分细则（每个空/小问的分值写清楚）</label><textarea id="answer" rows="8" placeholder="例如：(1) ……（2分）；(2) ……（1分）"></textarea></div></div>
    <div class="row"><div class="grow"><label>通用规则 / 附加规则（已默认填入化学通用评分规则，可按本次考试修改）</label><textarea id="rules" rows="8" placeholder="例如：填空漏写一部分给1分；……"></textarea></div></div>
    <div style="display:flex;align-items:center;gap:10px;margin-top:6px;">
      <button class="btn" id="save">保存</button>
      <button class="btn2" id="reload">重新读取</button>
      <button class="btn2" id="resetRules">恢复默认规则</button>
      <span id="msg"></span>
    </div>
    <div class="tip">判分模型会自动把「题目 + 标准答案与给分细则 + 规则」发给视觉模型，并让它按 JSON 返回每空得分。保存时务必确认题号和满分与智学网当前题目一致。停止方式二选一：<b>自动判定</b>——按页面「初评已阅量/任务量」，读满（已阅=任务量）或页面提示任务完成/锁定时自动停；<b>手动限定份数</b>——提交满你填的份数就停（此时仍会在页面任务已满时停，防止超阅）。开始前和每判一份前都会校验阅卷页当前题号，与这里设置不一致时不会判分，可避免用错标准答案。</div>
  </div>
  <div class="card" style="margin-top:14px;">
    <div class="eyebrow">记录备份与清理</div>
    <div class="meta" id="storageMsg" style="margin:8px 0 12px;">正在读取本机记录…</div>
    <div class="actions">
      <button class="btn2" id="backupBtn">备份全部记录（zip）</button>
      <button class="btn2" id="cleanupBtn">清理 30 天前的答题卡原图</button>
    </div>
    <div class="tip">备份包包含批阅记录（zx_records.jsonl）、答题卡原图、分析报告和题目配置，可自行保存。清理只删除 30 天前的答题卡图片，文字记录、分数和报告都会保留。</div>
    <div id="maintMsg" style="font-size:14px;color:#0062D6;font-weight:600;margin-top:8px;"></div>
  </div>
</div>
<script src="/static/pdf.min.js"></script>
<script>
var DEFAULT_RULES = ${JSON.stringify(DEFAULT_RULES)};
function $(id){return document.getElementById(id)}
function loadScript(src){ return new Promise(function(res, rej){ var s=document.createElement('script'); s.src=src; s.onload=res; s.onerror=rej; document.head.appendChild(s) }) }
async function ensurePdf(){
  if (!window.pdfjsLib) await loadScript('/static/pdf.min.js');
  if (window.pdfjsLib) window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/static/pdf.worker.min.js';
}
function fileToImageDataUrl(file){
  return new Promise(function(resolve, reject){
    var img = new Image();
    var url = URL.createObjectURL(file);
    img.onload = function(){
      try{
        var maxW = 1500;
        var scale = img.width > maxW ? maxW / img.width : 1.5;
        if (scale < 1) scale = 1;
        var c = document.createElement('canvas');
        c.width = Math.floor(img.width * scale); c.height = Math.floor(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.85));
      }catch(e){ reject(e) }
    };
    img.onerror = function(){ URL.revokeObjectURL(url); reject(new Error('图片读取失败')) };
    img.src = url;
  });
}
async function pdfToImages(file){
  await ensurePdf();
  if (!window.pdfjsLib) throw new Error('pdf.js 未加载');
  var buf = await file.arrayBuffer();
  var pdf = await window.pdfjsLib.getDocument({data: buf}).promise;
  var pages = Math.min(pdf.numPages, 12);
  var images = [];
  for (var i = 1; i <= pages; i++){
    var page = await pdf.getPage(i);
    var vp1 = page.getViewport({scale: 1});
    var scale = vp1.width > 1000 ? 1000 / vp1.width : 1.4;
    var vp = page.getViewport({scale: scale});
    var canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
    await page.render({canvasContext: canvas.getContext('2d'), viewport: vp}).promise;
    var dataUrl = '';
    var qualities = [0.75, 0.62, 0.5, 0.4];
    for (var q = 0; q < qualities.length; q++){
      dataUrl = canvas.toDataURL('image/jpeg', qualities[q]);
      if (dataUrl.length <= 280000) break;
    }
    if (dataUrl.length > 340000){
      var sc = 750 / canvas.width;
      var c2 = document.createElement('canvas');
      c2.width = Math.floor(canvas.width * sc); c2.height = Math.floor(canvas.height * sc);
      c2.getContext('2d').drawImage(canvas, 0, 0, c2.width, c2.height);
      dataUrl = c2.toDataURL('image/jpeg', 0.55);
    }
    images.push(dataUrl);
  }
  return images;
}
function showFileName(announce){
  var f = $('fileInput').files[0];
  var el = $('fileName'), bt = $('fileBtnText');
  if (f){
    var kb = f.size / 1024;
    var sz = kb >= 1024 ? (kb / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(kb)) + ' KB';
    el.textContent = f.name + ' · ' + sz;
    el.classList.add('has-file');
    bt.textContent = '更换文件';
    if (announce) $('parseMsg').textContent = '已选择「' + f.name + '」，点右侧「识别并填入」开始';
  } else {
    el.textContent = '未选择文件';
    el.classList.remove('has-file');
    bt.textContent = '选择文件';
  }
}
$('fileInput').addEventListener('change', function(){ showFileName(true) });
(function(){
  var box = $('fileBox');
  ['dragenter','dragover'].forEach(function(ev){
    box.addEventListener(ev, function(e){ e.preventDefault(); e.stopPropagation(); box.classList.add('drag') });
  });
  ['dragleave','drop'].forEach(function(ev){
    box.addEventListener(ev, function(e){ e.preventDefault(); e.stopPropagation(); if (ev === 'dragleave' && box.contains(e.relatedTarget)) return; box.classList.remove('drag') });
  });
  box.addEventListener('drop', function(e){
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    try{
      var dt = new DataTransfer();
      dt.items.add(f);
      $('fileInput').files = dt.files;
    }catch(err){ return }
    showFileName(true);
  });
  box.addEventListener('click', function(e){
    if (e.target === box || e.target === $('fileName')) $('fileInput').click();
  });
})();
async function parseFile(){
  var file = $('fileInput').files[0];
  if (!file){ $('parseMsg').textContent = '先选一个文件（PDF / Word / 图片 / txt）'; return }
  var number = $('number').value.trim();
  if (!number){ $('parseMsg').textContent = '先在上面的「题号」框填当前题号，再点识别'; return }
  $('parseBtn').disabled = true;
  $('parseMsg').textContent = '识别中……' + (file.name.toLowerCase().indexOf('.pdf') >= 0 ? '（PDF 页多要等十几秒）' : '');
  try{
    var images = [], text = '', docxB64 = '';
    var name = file.name.toLowerCase();
    if (name.indexOf('.pdf') >= 0){
      images = await pdfToImages(file);
    } else if (name.indexOf('.docx') >= 0){
      var ab = await file.arrayBuffer();
      var bytes = new Uint8Array(ab);
      var bin = '';
      for (var k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
      docxB64 = btoa(bin);
    } else if (file.type.indexOf('image/') === 0 || /\.(png|jpe?g|webp|bmp)$/.test(name)){
      images = [await fileToImageDataUrl(file)];
    } else {
      text = await file.text();
    }
    if (!images.length && !text.trim() && !docxB64) throw new Error('文件里没读到内容');
    var r = await fetch('/api/parse', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({number: number, images: images, text: text, docxBase64: docxB64, filename: file.name})});
    var j = await r.json();
    if (!r.ok || !j.ok || !j.parsed) throw new Error((j && (j.error || j.detail)) || ('HTTP ' + r.status));
    var p = j.parsed;
    if (p.error){ $('parseMsg').textContent = '识别失败：' + p.error; return }
    if (p.exam) $('exam').value = p.exam;
    if (p.number) $('number').value = p.number;
    if (p.full) $('full').value = p.full;
    if (p.question) $('question').value = p.question;
    if (p.answer){
      var ans = p.answer;
      if (p.analysis && ans.indexOf(p.analysis) < 0) ans += '\\n\\n解析：\\n' + p.analysis;
      $('answer').value = ans;
    }
    if (p.rules && p.rules.trim()) {
      $('rules').value = DEFAULT_RULES + '\\n\\n【识别到的补充规则（请核对）】\\n' + p.rules.trim();
    }
    $('parseMsg').textContent = '已填入下面的表单，请核对后点「保存」' + (p.warnings ? '（提醒：' + p.warnings + '）' : '');
  }catch(e){
    $('parseMsg').textContent = '识别失败：' + e.message;
  }finally{
    $('parseBtn').disabled = false;
  }
}
$('parseBtn').onclick = parseFile;
async function load(){
  try{
    const r = await fetch('/api/question');
    const j = await r.json();
    if(j && j.question){
      $('exam').value = j.question.exam || '';
      $('number').value = j.question.number || '';
      $('full').value = j.question.full || '';
      const mode = j.question.stopMode === 'manual' ? 'manual' : 'auto';
      document.querySelectorAll('input[name=stopMode]').forEach(function(r){ r.checked = (r.value === mode) });
      syncMode();
      $('maxPapers').value = j.question.maxPapers || '';
      $('question').value = j.question.question || '';
      $('answer').value = j.question.answer || '';
      $('rules').value = j.question.rules || DEFAULT_RULES;
      $('msg').textContent = '已读取当前题目';
    } else {
      $('rules').value = DEFAULT_RULES;
      $('msg').textContent = '还没有保存题目，请填写后保存';
    }
  }catch(e){ $('msg').textContent = '读取失败：' + e.message }
}
function currentMode(){
  const el = document.querySelector('input[name=stopMode]:checked');
  return el && el.value === 'manual' ? 'manual' : 'auto';
}
function syncMode(){
  $('maxPapers').disabled = false;
}
document.querySelectorAll('input[name=stopMode]').forEach(function(r){ r.onchange = syncMode; });
async function save(){
  const stopMode = currentMode();
  const q = {
    exam: $('exam').value.trim(),
    number: $('number').value.trim(),
    full: Number($('full').value) || 0,
    stopMode: stopMode,
    maxPapers: Number($('maxPapers').value) || 0,
    question: $('question').value.trim(),
    answer: $('answer').value.trim(),
    rules: $('rules').value.trim(),
  };
  if(!q.number){ $('msg').textContent = '请填题号'; return }
  if(!q.question){ $('msg').textContent = '请填题目原文'; return }
  if(!q.answer){ $('msg').textContent = '请填标准答案与给分细则'; return }
  if(stopMode === 'manual' && !(q.maxPapers > 0)){ $('msg').textContent = '选手动限定时，请填写份数（大于 0）'; return }
  try{
    const r = await fetch('/api/question', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(q)});
    const j = await r.json();
    if(r.ok && j.ok){ $('msg').textContent = '已保存。切回智学网阅卷页，按 F5 刷新后点「开始」' }
    else { $('msg').textContent = '保存失败：' + (j.error || r.status) }
  }catch(e){ $('msg').textContent = '保存失败：' + e.message }
}
$('save').onclick = save;
$('reload').onclick = load;
$('resetRules').onclick = function(){ $('rules').value = DEFAULT_RULES; $('msg').textContent = '已填入默认规则，点「保存」后生效'; };
async function refreshStorage(){
  try{
    const r = await fetch('/api/storage');
    const j = await r.json();
    if(r.ok && j.ok){
      $('storageMsg').textContent = '当前：' + j.records + ' 条记录 · ' + j.images + ' 张原图（' + (j.imageBytes / 1048576).toFixed(1) + ' MB）· ' + j.reports + ' 份报告';
    } else { $('storageMsg').textContent = '读取记录统计失败'; }
  }catch(e){ $('storageMsg').textContent = '读取记录统计失败：' + e.message }
}
$('backupBtn').onclick = function(){
  $('maintMsg').textContent = '正在生成备份…';
  location.href = '/api/backup';
};
$('cleanupBtn').onclick = async function(){
  if(!confirm('清理 30 天前的答题卡原图？只删图片，文字记录、分数和报告保留。')) return;
  $('maintMsg').textContent = '正在清理…';
  try{
    const r = await fetch('/api/cleanup', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({days:30})});
    const j = await r.json();
    if(r.ok && j.ok){
      $('maintMsg').textContent = j.removed ? ('已清理 ' + j.removed + ' 张原图，释放 ' + (j.freedBytes / 1048576).toFixed(1) + ' MB') : '没有需要清理的旧原图（30 天前）';
    } else { $('maintMsg').textContent = '清理失败：' + (j.error || r.status) }
    refreshStorage();
  }catch(e){ $('maintMsg').textContent = '清理失败：' + e.message }
};
load();
refreshStorage();
</script>
</body>
</html>`

async function handle(req, res) {
  const pathname = (req.url || '/').split('?')[0]
  const params = new URL(req.url || '/', 'http://127.0.0.1').searchParams
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, GET, OPTIONS',
      'access-control-allow-private-network': 'true',
    })
    res.end()
    return
  }
  if (req.method === 'GET' && pathname === '/health') {
    const q = loadQuestion()
    return sendJson(res, 200, { ok: true, name: 'zx-grade', version: APP_VERSION, engine: ENGINE, model: WB_MODEL, number: q && q.number, full: q && q.full, stopMode: q && q.stopMode === 'manual' ? 'manual' : 'auto', maxPapers: (q && Number(q.maxPapers)) || 0 })
  }
  if (req.method === 'GET' && (pathname === '/' || pathname === '/config')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(CONFIG_PAGE)
    return
  }
  if (req.method === 'GET' && pathname === '/api/question') {
    return sendJson(res, 200, { ok: true, question: loadQuestion() })
  }
  if (req.method === 'GET' && pathname === '/api/meta') {
    const q = loadQuestion()
    if (!q) return sendJson(res, 200, { ok: false })
    return sendJson(res, 200, { ok: true, version: APP_VERSION, number: String(q.number || ''), full: Number(q.full) || 0, stopMode: q.stopMode === 'manual' ? 'manual' : 'auto', maxPapers: Number(q.maxPapers) || 0, exam: q.exam || '', title: q.exam ? q.exam + ' 第' + q.number + '题' : '第' + q.number + '题' })
  }
  if (req.method === 'POST' && pathname === '/api/question') {
    let body
    try { body = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8')) }
    catch { return sendJson(res, 400, { ok: false, error: 'invalid-json' }) }
    const q = {
      exam: String(body.exam || '').trim(),
      number: String(body.number || '').trim(),
      full: Number(body.full) || 0,
      stopMode: body.stopMode === 'manual' ? 'manual' : 'auto',
      maxPapers: Number(body.maxPapers) || 0,
      question: String(body.question || '').trim(),
      answer: String(body.answer || '').trim(),
      rules: String(body.rules || '').trim(),
    }
    if (!q.number || !q.question || !q.answer) return sendJson(res, 400, { ok: false, error: 'number / question / answer are required' })
    if (q.stopMode === 'manual' && !(q.maxPapers > 0)) return sendJson(res, 400, { ok: false, error: 'manual mode requires maxPapers > 0' })
    try {
      writeFileSync(QUESTION_FILE, JSON.stringify(q, null, 2), 'utf8')
      writeFileSync(PROMPT_FILE, composePrompt(q), 'utf8')
    } catch (e) { return sendJson(res, 500, { ok: false, error: 'save-failed' }) }
    log('question saved ' + q.number + ' full=' + q.full)
    return sendJson(res, 200, { ok: true })
  }
  if (req.method === 'GET' && pathname === '/script') {
    try {
      const code = readFileSync(path.join(DIR, 'zhixue-auto.js'), 'utf8')
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      })
      res.end(code)
      return
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'script-missing' })
    }
  }
  if (req.method === 'GET' && pathname.startsWith('/static/')) {
    const name = pathname.slice('/static/'.length)
    if (name !== 'pdf.min.js' && name !== 'pdf.worker.min.js') return sendJson(res, 404, { ok: false, error: 'not-found' })
    try {
      const data = readFileSync(path.join(VENDOR, name))
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'max-age=3600' })
      res.end(data)
      return
    } catch { return sendJson(res, 404, { ok: false, error: 'vendor-missing' }) }
  }
  if (req.method === 'POST' && pathname === '/api/parse') {
    let body
    try { body = JSON.parse((await readBody(req, 48 * 1024 * 1024)).toString('utf8')) }
    catch { return sendJson(res, 400, { ok: false, error: 'invalid-json' }) }
    const number = String(body.number || '').trim()
    if (!number) return sendJson(res, 400, { ok: false, error: 'number-required' })
    const images = Array.isArray(body.images) ? body.images.filter((s) => typeof s === 'string' && /^data:image\//.test(s)).slice(0, 12) : []
    let srcText = String(body.text || '').trim()
    let docxParts = null
    const docxB64 = String(body.docxBase64 || '').trim()
    if (docxB64) {
      try {
        const d = parseDocx(Buffer.from(docxB64, 'base64'), number)
        if (d.text) srcText = d.text + (srcText ? '\n' + srcText : '')
        docxParts = d.parts
        log('parseDocx number=' + number + ' range=' + JSON.stringify(d.range) + ' imgs=' + d.images.length + ' skipped=' + d.skipped.length + ' textLen=' + d.text.length)
        if (!docxParts.length) return sendJson(res, 400, { ok: false, error: 'no-content' })
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'bad-docx', detail: String((e && e.message) || e) })
      }
    }
    if (!images.length && !srcText && !docxParts) return sendJson(res, 400, { ok: false, error: 'no-content' })
    let prompt = composeParsePrompt(number)
    const content = [{ type: 'text', text: prompt }]
    if (docxParts) {
      for (const p of docxParts) content.push(p)
    } else {
      if (srcText) content.push({ type: 'text', text: '（文件文字内容如下）\n' + srcText.slice(0, 60000) })
      for (const u of images) content.push({ type: 'image_url', image_url: { url: u } })
    }
    const messages = [{ role: 'user', content }]
    const started = Date.now()
    try {
      let parsed = null
      let lastOutput = ''
      if (!docxParts && images.length > 1) {
        // wbipc 单帧上限 1MB：多页 PDF 一页一张分别识别，再纯文本合并，避免 JSON 帧过大 write EOF
        const partials = []
        for (let i = 0; i < images.length; i++) {
          const pp = composeParsePrompt(number) + '\n\n注意：下面只有试卷/答案文件中的其中一页（第 ' + (i + 1) + ' 页，共 ' + images.length + ' 页）。只提取本页上与第' + number + '题相关的题目原文、标准答案、给分细则、解析文字；若本页没有相关内容，就直接输出「本页无相关内容」。不要编造。'
          try {
            const pr = await callModel([{ role: 'user', content: [{ type: 'text', text: pp }, { type: 'image_url', image_url: { url: images[i] } }] }], 3072)
            partials.push('【第' + (i + 1) + '页】\n' + (pr.content || ''))
            log('parse page ' + (i + 1) + '/' + images.length + ' ok len=' + String(pr.content || '').length)
          } catch (e) {
            partials.push('【第' + (i + 1) + '页】\n（识别失败：' + String((e && e.message) || e) + '）')
            log('parse page ' + (i + 1) + ' error ' + String((e && e.message) || e))
          }
        }
        const mergeText = composeParsePrompt(number) + '\n\n下面是从文件各页分别识别出来的内容（可能有重复/缺漏），请据此合并整理成要求的 JSON。\n\n' + partials.join('\n\n')
        for (let attempt = 1; attempt <= 2 && !parsed; attempt++) {
          const r = await callModel([{ role: 'user', content: [{ type: 'text', text: mergeText }] }], 8192)
          lastOutput = r.content || ''
          parsed = extractJson(lastOutput)
          if (!parsed) log('parse merge attempt ' + attempt + ' unparsed len=' + lastOutput.length)
        }
      } else {
        for (let attempt = 1; attempt <= 2 && !parsed; attempt++) {
          const r = await callModel(messages, 8192)
          lastOutput = r.content || ''
          parsed = extractJson(lastOutput)
          if (!parsed) log('parse attempt ' + attempt + ' unparsed len=' + lastOutput.length + ' head=' + lastOutput.slice(0, 120).replace(/\n/g, ' '))
        }
      }
      const ms = Date.now() - started
      if (!parsed) return sendJson(res, 502, { ok: false, error: 'parse-unparsed', output: lastOutput.slice(0, 2000), ms })
      // 用答案里标注的「(N分)」自己求和，覆盖模型口算错误
      try {
        const marks = String(parsed.answer || '').match(/[（(]\s*(\d+)\s*分\s*[)）]/g)
        if (marks) {
          const sum = marks.reduce((a, s) => a + Number(s.replace(/[^\d]/g, '')), 0)
          if (sum > 0) parsed.full = sum
        }
      } catch {}
      log('parse number=' + number + ' imgs=' + images.length + ' parts=' + content.length + ' ms=' + ms)
      return sendJson(res, 200, { ok: true, parsed, ms })
    } catch (err) {
      log('parse error ' + (err && err.message))
      return sendJson(res, 502, { ok: false, error: 'failed', detail: String((err && err.message) || err) })
    }
  }
  // ---- 记录备份与清理（v1.7.1）----
  if (req.method === 'GET' && pathname === '/api/storage') {
    return sendJson(res, 200, Object.assign({ ok: true, version: APP_VERSION }, storageInfo()))
  }
  if (req.method === 'GET' && pathname === '/api/backup') {
    let buf
    try { buf = makeZip(buildBackupZip()) } catch { return sendJson(res, 500, { ok: false, error: 'backup-failed' }) }
    const day = new Date().toISOString().slice(0, 10)
    const ascii = 'zx-backup-' + day + '.zip'
    const zh = '智学网AI阅卷_备份_' + day + '.zip'
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(zh),
      'content-length': buf.length,
      'cache-control': 'no-store',
    })
    res.end(buf)
    return
  }
  if (req.method === 'POST' && pathname === '/api/cleanup') {
    let body = {}
    try { body = JSON.parse((await readBody(req, 4096)).toString('utf8')) } catch { body = {} }
    const days = Math.floor(Number(body.days || 30))
    if (!(days >= 1 && days <= 3650)) return sendJson(res, 400, { ok: false, error: 'days must be 1-3650' })
    const dryRun = !!body.dryRun
    const r = cleanupOldImages(days, dryRun)
    if (!dryRun && r.removed) log('cleanup images days=' + days + ' removed=' + r.removed + ' freed=' + r.freedBytes)
    return sendJson(res, 200, Object.assign({ ok: true }, r))
  }
  // ---- 批阅分析 / 数据页 / Excel 导出（v1.1.0）----
  if (req.method === 'GET' && (pathname === '/report' || pathname === '/data')) {
    const key = String(params.get('key') || '').trim() || (params.get('session') ? sessionKeyOf(params.get('session')) : '')
    const isData = pathname === '/data'
    if (!key) {
      const html = renderGroupIndexHtml(isData ? '批阅数据' : '批阅报告', isData
        ? '各空得分、错因、高频错答和逐份记录；可导出 Excel（5 个工作表）。'
        : '每轮阅卷结束自动生成：各空得分统计 + 错因分析 + 高频错答。')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }
    const a = await runAnalysis(key, { withAI: false, save: false })
    if (!a) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end('<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif;padding:24px;">没有找到这批批阅记录。 <a href="/report">返回全部报告</a></p>')
      return
    }
    const html = isData ? renderDataHtml(a) : renderReportHtml(a, true, params.get('auto') === '1')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
    return
  }
  if (req.method === 'GET' && pathname === '/api/analysis') {
    const key = String(params.get('key') || '').trim() || (params.get('session') ? sessionKeyOf(params.get('session')) : '')
    if (!key) return sendJson(res, 400, { ok: false, error: 'key-required' })
    const a = await runAnalysis(key, { withAI: false, save: false })
    if (!a) return sendJson(res, 404, { ok: false, error: 'not-found' })
    return sendJson(res, 200, { ok: true, key, version: APP_VERSION, analysis: a, reportUrl: '/report?key=' + encodeURIComponent(key), dataUrl: '/data?key=' + encodeURIComponent(key) })
  }
  if (req.method === 'POST' && pathname === '/api/analysis') {
    let body
    try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')) }
    catch { return sendJson(res, 400, { ok: false, error: 'invalid-json' }) }
    const key = String(body.key || '').trim() || (body.session ? sessionKeyOf(String(body.session).trim()) : '') || (body.group ? String(body.group).trim() : '')
    if (!key) return sendJson(res, 400, { ok: false, error: 'key-required' })
    const a = await runAnalysis(key, { withAI: body.withAI !== false, refresh: !!body.refresh, save: true })
    if (!a) return sendJson(res, 404, { ok: false, error: 'not-found' })
    return sendJson(res, 200, { ok: true, key, version: APP_VERSION, analysis: a, reportUrl: '/report?key=' + encodeURIComponent(key), dataUrl: '/data?key=' + encodeURIComponent(key) })
  }
  if (req.method === 'GET' && pathname === '/export') {
    const key = String(params.get('key') || '').trim() || (params.get('session') ? sessionKeyOf(params.get('session')) : '')
    if (!key) return sendJson(res, 400, { ok: false, error: 'key-required' })
    const a = await runAnalysis(key, { withAI: false, save: false })
    if (!a) return sendJson(res, 404, { ok: false, error: 'not-found' })
    const buf = buildXlsx(a)
    const ascii = 'zx-report-' + sanitizeKey(key) + '.xlsx'
    const zh = String((a.exam ? a.exam + '_' : '') + '第' + (a.number || '?') + '题_批阅数据_' + new Date().toISOString().slice(0, 10) + '.xlsx').replace(/[\\/:*?"<>|]/g, '_')
    res.writeHead(200, {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(zh),
      'content-length': buf.length,
      'cache-control': 'no-store',
    })
    res.end(buf)
    return
  }
  if (req.method !== 'POST' || pathname !== '/grade') return sendJson(res, 404, { ok: false, error: 'not-found' })

  let payload
  try { payload = JSON.parse((await readBody(req, 12 * 1024 * 1024)).toString('utf8')) }
  catch { return sendJson(res, 400, { ok: false, error: 'invalid-json' }) }

  const imageUrl = String(payload.imageUrl || '').trim()
  const imageData = String(payload.imageData || '').trim()
  if (!imageUrl && !imageData) return sendJson(res, 400, { ok: false, error: 'no-image' })
  const prompt = currentPrompt(String(payload.prompt || ''))
  if (!prompt) return sendJson(res, 400, { ok: false, error: 'no-prompt' })
  const qNow = loadQuestion() || {}
  const sessionId = String(payload.sessionId || '').trim()
  const isDryRun = !!payload.dryRun
  if (sessionId && !isDryRun) saveSessionMeta(sessionId, qNow)

  let ai = null
  if (ENGINE === 'api') {
    ai = loadAI()
    if (!ai.baseURL || !ai.apiKey || !ai.model) return sendJson(res, 400, { ok: false, error: 'ai-not-configured' })
  }

  const started = Date.now()
  try {
    let mime = 'image/jpeg'
    let buf
    if (imageData) {
      const m = imageData.match(/^data:([^;,]+)?(;base64)?,(.*)$/)
      if (!m) return sendJson(res, 400, { ok: false, error: 'bad-image-data' })
      mime = (m[1] || 'image/jpeg').split(';')[0] || 'image/jpeg'
      buf = Buffer.from(m[3], 'base64')
    } else {
      const ir = await fetch(imageUrl, { signal: AbortSignal.timeout(20000) })
      if (!ir.ok) return sendJson(res, 502, { ok: false, error: 'image-http-' + ir.status })
      mime = (ir.headers.get('content-type') || 'image/jpeg').split(';')[0] || 'image/jpeg'
      buf = Buffer.from(await ir.arrayBuffer())
    }
    let output = ''
    let grade = null
    const imageDataUrl = 'data:' + mime + ';base64,' + buf.toString('base64')
    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: imageDataUrl } },
      ],
    }]
    for (let attempt = 1; attempt <= 2 && !grade; attempt++) {
      let content = ''
      let finish = ''
      let reasoningLen = 0
      if (ENGINE === 'api') {
        const body = { model: ai.model, messages, temperature: 0, max_tokens: 8192 }
        const r = await fetch(ai.baseURL.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ai.apiKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(180000),
        })
        const tb = await r.text()
        if (!r.ok) {
          log('upstream ' + r.status + ' ' + tb.slice(0, 300))
          return sendJson(res, 502, { ok: false, error: 'upstream-' + r.status, detail: tb.slice(0, 2000) })
        }
        let parsed = null
        try { parsed = JSON.parse(tb) } catch {}
        const msg = parsed && parsed.choices && parsed.choices[0] && parsed.choices[0].message
        content = msg ? String(msg.content || '') : ''
        finish = parsed && parsed.choices && parsed.choices[0] ? parsed.choices[0].finish_reason : ''
        reasoningLen = msg && msg.reasoning_content ? String(msg.reasoning_content).length : 0
      } else {
        const r = await wbChat({ messages, model: WB_MODEL, maxTokens: 8192, temperature: 0, timeoutMs: 180000 })
        content = r.content || ''
        reasoningLen = r.reasoning ? r.reasoning.length : 0
      }
      output = content
      const mm = output.match(/\{[\s\S]*\}/)
      if (mm) { try { grade = JSON.parse(mm[0]) } catch { grade = null } }
      if (!grade) {
        log('attempt ' + attempt + ' unparsed finish=' + finish + ' contentLen=' + output.length + ' reasoningLen=' + reasoningLen + ' head=' + output.slice(0, 200).replace(/\n/g, ' '))
        output = ''
      }
    }
    // 兜底：total 与各空分数之和不一致时，以各空之和为准
    if (grade && Array.isArray(grade.answers)) {
      const sum = grade.answers.reduce((a, b) => a + (Number(b && b.score) || 0), 0)
      if (typeof grade.total !== 'number' || grade.total !== sum) grade.total = sum
    }
    const ms = Date.now() - started
    try {
      mkdirSync(REC_DIR, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      if (buf && buf.length) writeFileSync(path.join(REC_DIR, stamp + '.jpg'), buf)
      appendFileSync(REC_JSONL, JSON.stringify({
        ts: new Date().toISOString(),
        total: grade && grade.total,
        answers: grade && grade.answers,
        ms,
        image: stamp + '.jpg',
        session: sessionId || undefined,
        exam: String(qNow.exam || '') || undefined,
        number: String(qNow.number || '') || undefined,
        full: Number(qNow.full) || undefined,
        submitted: !isDryRun,
        dryRun: isDryRun || undefined,
      }) + '\n')
    } catch {}
    log('grade ' + (grade && typeof grade.total === 'number' ? 'total=' + grade.total : 'unparsed') + ' ' + ms + 'ms')
    return sendJson(res, 200, { ok: true, grade, output, ms })
  } catch (err) {
    log('error ' + (err && err.message))
    return sendJson(res, 502, { ok: false, error: 'failed', detail: String((err && err.message) || err) })
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { try { sendJson(res, 500, { ok: false, error: String(e && e.message || e) }) } catch {} })
})
server.listen(PORT, '127.0.0.1', () => {
  log('listening ' + PORT)
  console.log('zx-grade listening on http://127.0.0.1:' + PORT)
  console.log('题目设置页: http://127.0.0.1:' + PORT + '/config')
})
