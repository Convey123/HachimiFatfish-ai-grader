/* 智学网 AI 阅卷助手（题目和细则在 http://127.0.0.1:17891/config 设置）——在阅卷页运行 */
(async function () {
  'use strict'

  if (window.__zxAuto && window.__zxAutoEl && window.__zxAutoEl.isConnected) return

  const CFG = {
    endpoint: 'http://127.0.0.1:17891/grade',
    metaEndpoint: 'http://127.0.0.1:17891/api/meta',
    configUrl: 'http://127.0.0.1:17891/config',
    reportUrl: 'http://127.0.0.1:17891/report',
    dataUrl: 'http://127.0.0.1:17891/data',
    analysisEndpoint: 'http://127.0.0.1:17891/api/analysis',
    minConfidence: 0.6,
    issueConfidence: 0.8,
    maxPapers: 999,
    ignoreLimit: false,
    autoSubmit: true,
    waitNextMs: 20000,
  }

  window.__zxAuto = { cfg: CFG, log: [], issues: [], running: false, meta: null, lastSession: '' }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  // 找阅卷 iframe 里的 document
  function findDoc() {
    const seen = new Set()
    const walk = (doc) => {
      if (!doc || seen.has(doc)) return null
      seen.add(doc)
      try { if (doc.querySelector('img.marking-answer-image')) return doc } catch {}
      try {
        for (const f of doc.querySelectorAll('iframe')) {
          let cd = null
          try { cd = f.contentDocument } catch {}
          if (cd) { const r = walk(cd); if (r) return r }
        }
      } catch {}
      return null
    }
    return walk(document)
  }

  function curImage() {
    const doc = findDoc()
    if (!doc) return null
    const img = doc.querySelector('img.marking-answer-image')
    if (!img || !img.src) return null
    return { doc, img, src: img.src }
  }

  async function waitLoaded(img, timeout) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeout) {
      if (img.complete && img.naturalWidth > 0) return true
      await sleep(200)
    }
    return false
  }

  async function waitNext(oldSrc) {
    const t0 = Date.now()
    while (Date.now() - t0 < CFG.waitNextMs) {
      await sleep(500)
      const c = curImage()
      if (c && c.src !== oldSrc) {
        if (await waitLoaded(c.img, 5000)) return true
      }
    }
    return false
  }

  async function imagePayload(img) {
    // 1) 用内存里已经加载好的图直接转 base64（不依赖签名有效期）
    try {
      const c = document.createElement('canvas')
      c.width = img.naturalWidth
      c.height = img.naturalHeight
      const ctx = c.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const dataUrl = c.toDataURL('image/jpeg', 0.92)
      if (dataUrl && dataUrl.length > 1000) return { imageData: dataUrl }
    } catch {}
    // 2) 页面里直接 fetch（若 OSS 允许跨域）
    try {
      const r = await fetch(img.src, { credentials: 'omit' })
      if (r.ok) {
        const blob = await r.blob()
        const dataUrl = await new Promise((res, rej) => {
          const fr = new FileReader()
          fr.onload = () => res(fr.result)
          fr.onerror = rej
          fr.readAsDataURL(blob)
        })
        return { imageData: dataUrl }
      }
    } catch {}
    // 3) 交给本地服务去下载（签名未过期时可行）
    return { imageUrl: img.src }
  }

  function scoreInputs(doc) {
    const m = window.__zxAuto.meta
    let topic = null
    if (m && m.number) {
      try { topic = doc.querySelector('#txt_marking_' + m.number) } catch {}
    }
    const all = doc.querySelector('#txt_marking_all')
    return [topic, all].filter(Boolean)
  }

  function setScore(doc, score) {
    const m = window.__zxAuto.meta
    if (m && m.number) {
      let topic = null
      try { topic = doc.querySelector('#txt_marking_' + m.number) } catch {}
      if (!topic) return false
    }
    const inputs = scoreInputs(doc)
    if (!inputs.length) return false
    for (const input of inputs) {
      input.focus()
      const proto = Object.getPrototypeOf(input)
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
      if (desc && desc.set) desc.set.call(input, String(score)); else input.value = String(score)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      input.blur()
    }
    return String(inputs[0].value).trim() === String(score)
  }

  // 读取页面上的「初评已阅量/任务量： 3/393」
  function progressInfo(doc) {
    try {
      const el = doc.querySelector('i.markingProgress') || doc.querySelector('.markingProgress')
      if (el) {
        const m = String(el.textContent || '').match(/(\d+)\s*\/\s*(\d+)/)
        if (m) return { done: Number(m[1]), total: Number(m[2]), raw: String(el.textContent || '').trim() }
      }
      const text = String((doc.body && doc.body.innerText) || '')
      const mm = text.match(/(?:初评)?已阅量\s*\/?\s*任务量[^0-9]{0,12}(\d+)\s*\/\s*(\d+)/)
      if (mm) return { done: Number(mm[1]), total: Number(mm[2]), raw: mm[0].trim() }
    } catch {}
    return null
  }

  // 阅卷页当前题号（从分数输入框 id 识别；用于防止设置题号与页面题号不一致）
  function pageQuestionNos(doc) {
    const out = []
    try {
      const list = doc.querySelectorAll('input[id^="txt_marking_"]')
      for (const el of list) {
        const m = /^txt_marking_(\d+)$/.exec(el.id || '')
        if (m && !out.includes(m[1])) out.push(m[1])
      }
    } catch {}
    return out
  }

  function questionGuard(doc, meta) {
    const want = String((meta && meta.number) || '').trim()
    const nums = pageQuestionNos(doc)
    if (!want || !nums.length) return ''
    if (nums.includes(want)) return ''
    return '题号不一致：设置的是第' + want + '题，当前页面是第' + nums.join('/') + '题。请点右上角齿轮改成当前题目后再开始。'
  }

  // 页面出现「任务已完成 / 任务已锁定 / 阅卷完成」等可见元素 → 返回文字
  function taskOver(doc) {
    try {
      const ids = ['#taskFull_left_content_un', '#taskLock_left_content_un', '#automarking_left_content_un']
      for (const id of ids) {
        const el = doc.querySelector(id)
        if (!el) continue
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window
        const cs = win.getComputedStyle ? win.getComputedStyle(el) : null
        const visible = el.getClientRects && el.getClientRects().length > 0 && (!cs || (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0))
        if (visible) return String(el.textContent || '').trim() || '阅卷任务已结束'
      }
      // 兜底：检查整页可见文字的明确提示
      const text = String((doc.body && doc.body.innerText) || '')
      if (/当前(题)?阅卷任务已(完成|锁定)|阅卷任务已完成/.test(text)) return '阅卷任务已完成'
    } catch {}
    return ''
  }

  // ---- 页面右下角面板（挂在最外层页面，避免 iframe 重绘被清掉）----
  const hostWin = (window.top && window.top.document) ? window.top : window
  const hostDoc = hostWin.document
  const old = hostDoc.getElementById('__zx_auto_panel')
  if (old) old.remove()
  const panel = hostDoc.createElement('div')
  panel.id = '__zx_auto_panel'
  panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:368px;max-width:calc(100vw - 24px);'
  const shadow = panel.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
<style>
  :host { all: initial; display: flex; justify-content: flex-end; align-items: flex-end; }
  .zx, .zx *, .mini, .mini *, .issues, .issues * { box-sizing: border-box; }
  .zx { flex: 1; width: 100%; }
  .zx {
    --text: #243028; --muted: #6b756c; --line: #d9d4c7; --line-soft: #ece7db;
    --paper: #fffdf8; --paper-warm: #f7f3e9; --accent: #3b4a3f; --accent-dark: #2c3930;
    --accent-soft: #edf3ed; --accent-text: #fffdf8; --red: #a13c2f; --cream: #fffdf8;
    --head-bg: #243028; --head-muted: #c7d0c7; --head-text: #dce4dc; --logo-bg: rgba(255,253,248,.12);
    --state-bg: rgba(255,253,248,.1); --state-dot: #8fbf9a; --state-analyze: #e0b467;
    --meta-bg: #fbf8f1; --bar-bg: #e6e0d2; --msg-bg: #f7f3e9; --msg-line: #e7e1d3; --msg-text: #3c463e;
    --btn-bg: #ffffff; --btn-line: #c9c2b1; --btn-hover: #f5f1e7; --btn-hover-line: #b9b2a1;
    --switch-bg: #d9d4c7; --knob: #ffffff; --dash: #d5cfbf; --ver: #9aa39b; --focus: #2f6b4f;
    --shadow: 0 18px 44px rgba(36, 48, 40, .18), 0 2px 6px rgba(36, 48, 40, .08);
    font: 13.5px/1.55 "Noto Sans SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    color: var(--text); background: var(--paper);
    border: 1px solid var(--line); border-radius: 16px; overflow: hidden;
    box-shadow: var(--shadow);
    animation: zxIn .18s ease-out;
    transition: background .2s ease, border-color .2s ease;
  }
  .zx[data-theme="dark"] {
    color-scheme: dark;
    --text: #F1F5F9; --muted: #94A3B8; --line: #334155; --line-soft: #293548;
    --paper: #0F172A; --paper-warm: #172033; --accent: #22C55E; --accent-dark: #16A34A;
    --accent-soft: rgba(34,197,94,.12); --accent-text: #052E16; --red: #F87171; --cream: #F8FAFC;
    --head-bg: #0B1220; --head-muted: #94A3B8; --head-text: #CBD5E1; --logo-bg: rgba(255,255,255,.08);
    --state-bg: rgba(255,255,255,.08); --state-dot: #22C55E; --state-analyze: #FBBF24;
    --meta-bg: #111B2E; --bar-bg: #334155; --msg-bg: #172033; --msg-line: #2A3A52; --msg-text: #CBD5E1;
    --btn-bg: #1E293B; --btn-line: #3B4A61; --btn-hover: #263349; --btn-hover-line: #475569;
    --switch-bg: #334155; --knob: #E2E8F0; --dash: #334155; --ver: #7C8BA1; --focus: #4ADE80;
    --shadow: 0 20px 48px rgba(0, 0, 0, .5), 0 2px 8px rgba(0, 0, 0, .3);
  }
  .zx[data-theme="spatial"] {
    --text: #12243D; --muted: #4E5F78; --line: rgba(255,255,255,.75); --line-soft: rgba(255,255,255,.55);
    --paper: #EAF1FB; --paper-warm: rgba(255,255,255,.55); --accent: #0062D6; --accent-dark: #0055C4;
    --accent-soft: rgba(0,122,255,.12); --accent-text: #FFFFFF; --red: #D92D20; --cream: #12243D;
    --head-bg: rgba(255,255,255,.38); --head-muted: #4E5F78; --head-text: #12243D; --logo-bg: linear-gradient(145deg, #0A84FF, #5E5CE6);
    --state-bg: rgba(255,255,255,.55); --state-dot: #34C759; --state-analyze: #FF9F0A;
    --meta-bg: rgba(255,255,255,.22); --bar-bg: rgba(18,36,61,.10); --msg-bg: rgba(255,255,255,.42); --msg-line: rgba(255,255,255,.65); --msg-text: #2B3E59;
    --btn-bg: rgba(255,255,255,.55); --btn-line: rgba(255,255,255,.72); --btn-hover: rgba(255,255,255,.85); --btn-hover-line: rgba(255,255,255,.9);
    --switch-bg: rgba(18,36,61,.18); --knob: #FFFFFF; --dash: rgba(18,36,61,.16); --ver: #5F718B; --focus: #007AFF;
    --shadow: 0 28px 70px rgba(18,36,61,.22), 0 10px 26px rgba(18,36,61,.12), inset 0 1px 0 rgba(255,255,255,.9);
    font-family: "Noto Sans SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    background:
      radial-gradient(120% 90% at 8% 0%, rgba(255,255,255,.75) 0%, rgba(255,255,255,0) 55%),
      linear-gradient(148deg, rgba(255,255,255,.82) 0%, rgba(234,241,251,.68) 48%, rgba(212,228,255,.62) 100%);
    border: 1px solid rgba(255,255,255,.72);
    border-radius: 24px;
    backdrop-filter: blur(40px) saturate(180%);
    -webkit-backdrop-filter: blur(40px) saturate(180%);
    position: relative;
    isolation: isolate;
    animation: zxFloat .54s cubic-bezier(.2,.8,.2,1);
  }
  .zx[data-theme="spatial"]::before {
    content: ""; position: absolute; inset: -35px; z-index: 0; pointer-events: none;
    background:
      radial-gradient(circle at 10% 6%, rgba(10,132,255,.42), transparent 42%),
      radial-gradient(circle at 90% 12%, rgba(94,92,230,.38), transparent 40%),
      radial-gradient(circle at 74% 94%, rgba(50,173,230,.38), transparent 42%),
      radial-gradient(circle at 6% 94%, rgba(255,159,10,.20), transparent 38%);
    filter: blur(26px);
    opacity: .72;
  }
  .zx[data-theme="spatial"] > * { position: relative; z-index: 1; }
  .zx[data-theme="spatial"] .head { background: rgba(255,255,255,.32); border-bottom: 1px solid rgba(255,255,255,.5); padding: 13px 16px 12px; }
  .zx[data-theme="spatial"] .logo { width: 32px; height: 32px; border-radius: 11px; color: #fff; box-shadow: 0 7px 16px rgba(0,102,214,.30), inset 0 1px 0 rgba(255,255,255,.4); }
  .zx[data-theme="spatial"] .eyebrow { color: #4E5F78; letter-spacing: .12em; }
  .zx[data-theme="spatial"] .title { font-size: 17px; letter-spacing: 0; }
  .zx[data-theme="spatial"] .state { border: 1px solid rgba(255,255,255,.75); background: rgba(255,255,255,.5); color: #12243D; box-shadow: 0 2px 6px rgba(18,36,61,.08); }
  .zx[data-theme="spatial"] .icon-btn { width: 30px; height: 30px; border: 1px solid rgba(255,255,255,.65); border-radius: 10px; background: rgba(255,255,255,.36); color: #42556E; box-shadow: 0 2px 6px rgba(18,36,61,.06); }
  .zx[data-theme="spatial"] .icon-btn:hover { background: rgba(255,255,255,.75); color: #12243D; }
  .zx[data-theme="spatial"] .meta { background: rgba(255,255,255,.20); color: #42556E; }
  .zx[data-theme="spatial"] .score-card { background: rgba(255,255,255,.55); border-color: rgba(255,255,255,.8); border-radius: 17px; padding: 12px 14px; box-shadow: 0 8px 22px rgba(18,36,61,.08), inset 0 1px 0 rgba(255,255,255,.85); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }
  .zx[data-theme="spatial"] .bar i { background: linear-gradient(90deg, #007AFF, #5E5CE6); }
  .zx[data-theme="spatial"] .msg { border-radius: 12px; background: rgba(255,255,255,.40); border-color: rgba(255,255,255,.65); }
  .zx[data-theme="spatial"] .main-actions { gap: 8px; }
  .zx[data-theme="spatial"] .btn { height: 36px; border-radius: 999px; background: rgba(255,255,255,.55); border-color: rgba(255,255,255,.75); box-shadow: 0 4px 12px rgba(18,36,61,.07), inset 0 1px 0 rgba(255,255,255,.8); transition: transform .18s ease, background .18s ease, box-shadow .18s ease, border-color .18s ease; }
  .zx[data-theme="spatial"] .btn:hover:not(:disabled) { transform: translateY(-1px); background: rgba(255,255,255,.85); border-color: rgba(255,255,255,.95); box-shadow: 0 8px 18px rgba(18,36,61,.13); }
  .zx[data-theme="spatial"] .btn:active:not(:disabled) { transform: translateY(0) scale(.985); }
  .zx[data-theme="spatial"] .btn.primary { background: linear-gradient(145deg, #0A84FF 0%, #0062E6 100%); border-color: rgba(255,255,255,.35); color: #fff; box-shadow: 0 8px 18px rgba(0,102,214,.30), inset 0 1px 0 rgba(255,255,255,.35); }
  .zx[data-theme="spatial"] .btn.primary:hover:not(:disabled) { background: linear-gradient(145deg, #0B7AEB 0%, #0058CE 100%); border-color: rgba(255,255,255,.45); box-shadow: 0 10px 22px rgba(0,102,214,.36); }
  .zx[data-theme="spatial"] .sub-actions { border-top-color: rgba(18,36,61,.10); }
  .zx[data-theme="spatial"] .link { height: 30px; border-radius: 10px; color: #0062D6; }
  .zx[data-theme="spatial"] .link:hover { background: rgba(0,122,255,.12); }
  .zx[data-theme="spatial"] .foot { margin-top: 10px; }
  .zx[data-theme="spatial"] .switch { color: #42556E; }
  .zx[data-theme="spatial"] .ver { color: #5F718B; }
  @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    .zx[data-theme="spatial"] { background: linear-gradient(148deg, #F8FBFF 0%, #EAF1FB 55%, #DDEBFF 100%); }
    .zx[data-theme="spatial"] .score-card, .zx[data-theme="spatial"] .btn { background: rgba(255,255,255,.8); }
  }
  .zx button { font: inherit; }
  .zx button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .zx [hidden], .zx[hidden], .mini[hidden], .issues[hidden] { display: none !important; }
  .head {
    display: flex; justify-content: space-between; align-items: center; gap: 10px;
    padding: 13px 16px 12px; background: var(--head-bg); color: var(--cream);
  }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .logo {
    width: 32px; height: 32px; border-radius: 11px; flex: none;
    display: grid; place-items: center; background: var(--logo-bg); color: var(--cream);
  }
  .logo svg { width: 18px; height: 18px; display: block; }
  .brand-text { min-width: 0; }
  .eyebrow {
    font-size: 12px; line-height: 1.25; letter-spacing: .10em; font-weight: 600;
    color: var(--head-muted); text-transform: uppercase;
  }
  .title {
    margin: 1px 0 0; font-size: 17px; line-height: 1.3; font-weight: 700; letter-spacing: 0;
    color: var(--cream); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .head-right { display: flex; align-items: center; gap: 6px; flex: none; }
  .state {
    display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 99px;
    background: var(--state-bg); color: var(--head-text); font-size: 12px; line-height: 1.4;
    font-weight: 500; white-space: nowrap;
  }
  .state i { width: 6px; height: 6px; border-radius: 50%; background: var(--state-dot); display: block; flex: none; }
  .state[data-state="run"] i { animation: zxPulse 1.2s ease-in-out infinite; }
  .state[data-state="analyze"] i { background: var(--state-analyze); animation: zxPulse 1.2s ease-in-out infinite; }
  .icon-btn {
    width: 30px; height: 30px; padding: 0; border: 0; border-radius: 9px;
    display: grid; place-items: center; background: transparent; color: var(--head-muted); cursor: pointer;
    transition: background .16s ease, color .16s ease;
  }
  .icon-btn svg { width: 15px; height: 15px; display: block; }
  .icon-btn .i-spatial, .icon-btn .i-sun, .icon-btn .i-moon { display: none; }
  .zx[data-theme="spatial"] .icon-btn .i-spatial { display: block; }
  .zx[data-theme="paper"] .icon-btn .i-sun { display: block; }
  .zx[data-theme="dark"] .icon-btn .i-moon { display: block; }
  .icon-btn:hover { background: var(--logo-bg); color: var(--cream); }
  .meta {
    padding: 9px 16px; background: var(--meta-bg); border-bottom: 1px solid var(--line-soft);
    color: var(--muted); font-size: 12.5px; line-height: 1.5;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .body { padding: 13px 16px; }
  .score-card {
    display: flex; justify-content: space-between; align-items: stretch; gap: 12px;
    background: var(--paper-warm); border: 1px solid var(--line-soft);
    border-radius: 11px; padding: 10px 12px;
  }
  .k { font-size: 12px; color: var(--muted); letter-spacing: .02em; }
  .score-line { display: flex; align-items: baseline; gap: 4px; margin-top: 2px; }
  .score-num {
    font-size: 34px; line-height: 1.05; font-weight: 800; color: var(--red);
    letter-spacing: -.02em; font-variant-numeric: tabular-nums;
  }
  .score-full { font-size: 14px; font-weight: 600; color: var(--muted); font-variant-numeric: tabular-nums; }
  .score-side {
    min-width: 124px; display: flex; flex-direction: column; justify-content: center;
    border-left: 1px dashed var(--dash); padding-left: 12px;
  }
  .score-side .k b { color: var(--text); font-size: 15px; font-variant-numeric: tabular-nums; }
  .prog-wrap { margin-top: 6px; }
  .bar { height: 5px; border-radius: 99px; background: var(--bar-bg); overflow: hidden; }
  .bar i {
    display: block; height: 100%; width: 0; border-radius: 99px;
    background: var(--accent); transition: width .25s ease;
  }
  .prog-text { margin-top: 5px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .msg {
    margin: 10px 0; min-height: 21px; padding: 9px 11px; border-radius: 10px;
    background: var(--msg-bg); border: 1px solid var(--msg-line); color: var(--msg-text);
    font-size: 13px; line-height: 1.6; word-break: break-word;
  }
  .main-actions { display: grid; grid-template-columns: 1.15fr 1fr .85fr; gap: 7px; }
  .btn {
    height: 36px; padding: 0 10px; border-radius: 9px; border: 1px solid var(--btn-line);
    background: var(--btn-bg); color: var(--text); font-size: 13.5px; font-weight: 600; line-height: 1;
    cursor: pointer; white-space: nowrap; transition: background .16s ease, border-color .16s ease, color .16s ease;
  }
  .btn:hover:not(:disabled) { background: var(--btn-hover); border-color: var(--btn-hover-line); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
  .btn.primary:hover:not(:disabled) { background: var(--accent-dark); border-color: var(--accent-dark); }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .sub-actions {
    display: flex; align-items: center; gap: 2px; margin-top: 9px; padding-top: 8px;
    border-top: 1px solid var(--line-soft);
  }
  .link {
    flex: 1; height: 30px; padding: 0 4px; border: 0; border-radius: 8px;
    background: transparent; color: var(--accent); font-size: 13px; font-weight: 500;
    cursor: pointer; white-space: nowrap; transition: background .16s ease;
  }
  .link:hover { background: var(--accent-soft); }
  .issue-n {
    display: inline-block; min-width: 18px; height: 18px; margin-left: 5px; padding: 0 5px;
    border-radius: 999px; background: #D92D20; color: #fff; font-size: 12px; font-weight: 700;
    line-height: 18px; text-align: center; vertical-align: 1px; font-variant-numeric: tabular-nums;
  }
  .issues {
    position: absolute; right: 0; bottom: calc(100% + 10px); width: 100%; max-height: 300px; z-index: 30;
    display: flex; flex-direction: column; overflow: hidden; color: #12243D;
    font: 13px/1.55 "Noto Sans SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    background: linear-gradient(148deg, rgba(255,255,255,.93), rgba(234,241,251,.88));
    border: 1px solid rgba(255,255,255,.92); border-radius: 18px;
    box-shadow: 0 24px 60px rgba(18,36,61,.25), 0 8px 20px rgba(18,36,61,.12), inset 0 1px 0 rgba(255,255,255,.92);
    backdrop-filter: blur(30px) saturate(160%); -webkit-backdrop-filter: blur(30px) saturate(160%);
    animation: pvIssuesIn .22s ease-out;
  }
  .issues.below { bottom: auto; top: calc(100% + 10px); }
  .issues-head { display: flex; align-items: center; gap: 8px; padding: 11px 14px; border-bottom: 1px solid rgba(18,36,61,.10); flex: none; }
  .issues-head b { font-size: 14px; font-weight: 700; color: #12243D; white-space: nowrap; }
  .issues-meta { flex: 1; font-size: 12px; color: #4E5F78; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .issues-close { width: 26px; height: 26px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: #4E5F78; font-size: 18px; line-height: 1; cursor: pointer; flex: none; }
  .issues-close:hover { background: rgba(18,36,61,.08); color: #12243D; }
  .issues-list { overflow-y: auto; padding: 2px 0; }
  .issue-item { padding: 9px 14px; border-bottom: 1px solid rgba(18,36,61,.07); }
  .issue-item:last-child { border-bottom: 0; }
  .issue-title { font-size: 13.5px; font-weight: 700; color: #12243D; }
  .issue-title span { font-size: 12.5px; font-weight: 600; color: #4E5F78; }
  .issue-reason { margin-top: 2px; font-size: 12.5px; line-height: 1.55; color: #7A3E0C; word-break: break-word; }
  .issues-empty { padding: 20px 14px; text-align: center; font-size: 13px; color: #4E5F78; }
  @keyframes pvIssuesIn { from { opacity: 0; transform: translateY(6px) scale(.98); } to { opacity: 1; transform: none; } }
  .foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 9px; }
  .switch {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 2px;
    border: 0; background: transparent; color: var(--muted); font-size: 12px;
    cursor: pointer; white-space: nowrap;
  }
  .switch .track {
    width: 30px; height: 17px; border-radius: 99px; background: var(--switch-bg);
    position: relative; transition: background .18s ease; flex: none;
  }
  .switch .track i {
    position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%;
    background: var(--knob); box-shadow: 0 1px 2px rgba(0, 0, 0, .18); transition: transform .18s ease;
  }
  .switch[aria-pressed="true"] { color: var(--red); }
  .switch[aria-pressed="true"] .track { background: var(--red); }
  .switch[aria-pressed="true"] .track i { transform: translateX(13px); }
  .ver { font-size: 12px; color: var(--ver); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .mini {
    display: inline-flex; align-items: center; gap: 9px; height: 54px; padding: 0 16px;
    border-radius: 999px; cursor: pointer; user-select: none; color: #12243D;
    font-family: "Noto Sans SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    background: linear-gradient(148deg, rgba(255,255,255,.82), rgba(234,241,251,.68));
    border: 1px solid rgba(255,255,255,.84);
    box-shadow: 0 18px 44px rgba(18,36,61,.22), 0 6px 16px rgba(18,36,61,.12), inset 0 1px 0 rgba(255,255,255,.95);
    backdrop-filter: blur(34px) saturate(180%); -webkit-backdrop-filter: blur(34px) saturate(180%);
    animation: pvMiniIn .38s cubic-bezier(.2,.8,.2,1);
    transition: transform .2s ease, box-shadow .2s ease;
  }
  .mini:hover { transform: translateY(-2px) scale(1.015); box-shadow: 0 22px 50px rgba(18,36,61,.26), 0 8px 18px rgba(18,36,61,.14), inset 0 1px 0 rgba(255,255,255,.95); }
  @keyframes pvMiniIn { from { opacity: 0; transform: translateY(10px) scale(.86); } to { opacity: 1; transform: none; } }
  .mini-dot { width: 8px; height: 8px; border-radius: 50%; background: #34C759; flex: none; box-shadow: 0 0 0 0 rgba(52,199,89,.45); animation: pvPulse 1.25s ease-in-out infinite; }
  .mini-score { font-size: 23px; font-weight: 800; letter-spacing: -.02em; line-height: 1; font-variant-numeric: tabular-nums; color: #12243D; }
  .mini-total { font-size: 12px; font-weight: 600; color: #5F718B; margin-left: -5px; }
  .mini-bar { display: block; width: 48px; height: 5px; border-radius: 99px; overflow: hidden; background: rgba(18,36,61,.12); }
  .mini-bar i { display: block; height: 100%; width: 0; border-radius: 99px; background: linear-gradient(90deg, #007AFF, #5E5CE6); transition: width .5s cubic-bezier(.2,.8,.2,1); }
  .mini-count { font-size: 12px; font-weight: 600; color: #4E5F78; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .mini-chev { width: 14px; height: 14px; color: #5F718B; flex: none; }
  .zx[data-theme="spatial"]::after {
    content: ""; position: absolute; inset: 0; border-radius: 24px; z-index: 0; pointer-events: none;
    background: radial-gradient(340px circle at var(--pv-mx, 50%) var(--pv-my, 0%), rgba(255,255,255,.42), transparent 62%);
    opacity: 0; transition: opacity .25s ease;
  }
  .zx[data-theme="spatial"]:hover::after { opacity: 1; }
  .msg.pv-msg { animation: pvMsg .28s ease; }
  @keyframes pvMsg { from { opacity: .35; transform: translateY(2px); } to { opacity: 1; transform: none; } }
  @keyframes pvScorePop { 0% { transform: scale(1); } 32% { transform: scale(1.16); } 100% { transform: scale(1); } }
  @keyframes pvCardGlowBlue {
    0% { box-shadow: 0 8px 22px rgba(18,36,61,.08), inset 0 1px 0 rgba(255,255,255,.85); }
    35% { box-shadow: 0 0 0 2px rgba(10,132,255,.42), 0 14px 34px rgba(10,132,255,.26), inset 0 1px 0 rgba(255,255,255,.9); }
    100% { box-shadow: 0 8px 22px rgba(18,36,61,.08), inset 0 1px 0 rgba(255,255,255,.85); }
  }
  @keyframes pvCardGlowAmber {
    0% { box-shadow: 0 8px 22px rgba(18,36,61,.08), inset 0 1px 0 rgba(255,255,255,.85); }
    35% { box-shadow: 0 0 0 2px rgba(255,159,10,.50), 0 14px 34px rgba(255,159,10,.30), inset 0 1px 0 rgba(255,255,255,.9); }
    100% { box-shadow: 0 8px 22px rgba(18,36,61,.08), inset 0 1px 0 rgba(255,255,255,.85); }
  }
  .score-card.pv-pop { animation: pvCardGlowBlue .58s ease-out; }
  .score-card.pv-pop-low { animation: pvCardGlowAmber .72s ease-out; }
  .score-num { display: inline-block; transform-origin: left bottom; }
  .score-num.pv-pop { animation: pvScorePop .34s cubic-bezier(.2,.8,.2,1); }
  .score-card.pv-low .score-num { color: #C2410C; }
  .score-card.pv-low .k { color: #9A5A10; }
  .bar { position: relative; overflow: hidden; transition: transform .28s cubic-bezier(.2,.8,.2,1); }
  .bar.pv-bump { transform: scaleY(1.7); }
  .bar i { position: relative; overflow: hidden; transition: width .5s cubic-bezier(.2,.8,.2,1); }
  .bar i::after {
    content: ""; position: absolute; inset: 0;
    background: linear-gradient(100deg, transparent 18%, rgba(255,255,255,.85) 50%, transparent 82%);
    transform: translateX(-110%); animation: pvShimmer 1.8s ease-in-out infinite;
  }
  @keyframes pvShimmer { 0% { transform: translateX(-110%); } 55%, 100% { transform: translateX(110%); } }
  @keyframes pvPulse {
    0%, 100% { opacity: 1; box-shadow: 0 0 0 0 rgba(52,199,89,.50); }
    50% { opacity: .45; box-shadow: 0 0 0 5px rgba(52,199,89,0); }
  }
  .state[data-state="run"] i { animation: pvPulse 1.25s ease-in-out infinite; }
  .state[data-state="analyze"] i { animation: pvPulse 1.1s ease-in-out infinite; }
  .state.pv-flash { animation: pvStateFlash .55s ease-out; }
  @keyframes pvStateFlash {
    0% { transform: scale(1); }
    35% { transform: scale(1.08); box-shadow: 0 0 0 3px rgba(52,199,89,.18); }
    100% { transform: scale(1); }
  }
  .zx .pv-float {
    position: absolute; z-index: 9; pointer-events: none; padding: 2px 8px; border-radius: 999px;
    background: rgba(255,255,255,.94); color: #0062D6; font-size: 12px; font-weight: 700;
    box-shadow: 0 6px 16px rgba(0,102,214,.22); white-space: nowrap;
    animation: pvRise .95s cubic-bezier(.2,.8,.2,1) forwards;
  }
  @keyframes pvRise {
    0% { opacity: 0; transform: translateY(6px) scale(.9); }
    25% { opacity: 1; }
    100% { opacity: 0; transform: translateY(-28px) scale(1.06); }
  }
  .zx.pv-collapse { animation: pvCollapse .28s ease-in forwards; }
  @keyframes pvCollapse { to { opacity: 0; transform: translateY(24px) scale(.72); } }
  .zx.pv-reopen { animation: zxFloat .42s cubic-bezier(.2,.8,.2,1); }
  @keyframes zxIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
  @keyframes zxFloat { from { opacity: 0; transform: translateY(16px) scale(.98); } to { opacity: 1; transform: none; } }
  @keyframes zxPulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) {
    .zx, .zx[data-theme="spatial"], .bar i::after, .state i, .mini, .mini-dot, .msg.pv-msg, .score-num.pv-pop, .score-card.pv-pop, .score-card.pv-pop-low, .state.pv-flash, .zx.pv-reopen, .issues { animation: none !important; }
    .zx, .bar, .bar i, .mini, .mini-bar i, .zx[data-theme="spatial"]::after, .switch .track, .switch .track i, .zx[data-theme="spatial"] .btn { transition: none !important; }
  }
</style>
<div class="zx" id="zxPanel" data-theme="spatial" role="region" aria-label="AI 阅卷助手">
  <header class="head">
    <div class="brand">
      <span class="logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h8l4 4v14H7z"/><path d="M15 3v4h4"/><path d="M10 13l2 2 4-4"/></svg>
      </span>
      <div class="brand-text">
        <div class="eyebrow">AI 阅卷助手</div>
        <div class="title" id="__zx_title">AI 阅卷</div>
      </div>
    </div>
    <div class="head-right">
      <span class="state" id="__zx_state" data-state="idle" aria-live="polite"><i></i><span id="__zx_state_text">待机</span></span>
      <button type="button" class="icon-btn" id="__zx_config" aria-label="设置题目" title="设置题目（打开设置页）">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
      <button type="button" class="icon-btn" id="__zx_min" aria-label="收起为胶囊" title="收起为胶囊">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 12h12"/></svg>
      </button>
      <button type="button" class="icon-btn" id="__zx_close" aria-label="关闭面板" title="关闭">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
  </header>
  <div class="meta" id="__zx_meta">未设置题目</div>
  <div class="body">
    <section class="score-card" aria-label="本轮成绩">
      <div class="score-main">
        <div class="k">本份得分</div>
        <div class="score-line"><span class="score-num" id="__zx_score">—</span><span class="score-full" id="__zx_full"></span></div>
      </div>
      <div class="score-side">
        <div class="k">本轮已交 <b id="__zx_done">0</b> 份</div>
        <div class="prog-wrap" id="__zx_progwrap" hidden>
          <div class="bar"><i id="__zx_bar"></i></div>
          <div class="prog-text" id="__zx_prog"></div>
        </div>
      </div>
    </section>
    <div class="msg" id="__zx_msg" aria-live="polite">点「开始」开跑（连续提交）</div>
    <div class="main-actions">
      <button type="button" class="btn primary" id="__zx_start">开始</button>
      <button type="button" class="btn" id="__zx_dry" title="测试：识别并判分当前这一份，但不填分、不提交">测试</button>
      <button type="button" class="btn" id="__zx_pause">暂停</button>
    </div>
    <div class="sub-actions">
      <button type="button" class="link" id="__zx_data" title="打开数据页：看各空统计、分析报告，或导出 Excel">数据</button>
      <button type="button" class="link" id="__zx_issue" title="查看本轮模型拿不准、需要核对的题">问题卷<span class="issue-n" id="__zx_issue_n" hidden></span></button>
    </div>
    <div class="foot">
      <button type="button" class="switch" id="__zx_ignore" aria-pressed="false" title="打开后不再按任务量/手动限定自动停，可能超阅"><span class="track" aria-hidden="true"><i></i></span><span>忽略限制</span></button>
      <span class="ver" id="__zx_ver"></span>
    </div>
  </div>
</div>
<button type="button" class="mini" id="__zx_mini" hidden aria-label="展开 AI 阅卷面板" title="展开面板">
  <span class="mini-dot" aria-hidden="true"></span>
  <span class="mini-score" id="__zx_mini_score">—</span>
  <span class="mini-total" id="__zx_mini_total"></span>
  <span class="mini-bar" aria-hidden="true"><i id="__zx_mini_bar"></i></span>
  <span class="mini-count" id="__zx_mini_count">0 份</span>
  <svg class="mini-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
</button>
<div class="issues" id="__zx_issues" hidden role="dialog" aria-label="问题卷">
  <div class="issues-head">
    <b>本轮问题卷</b>
    <span class="issues-meta" id="__zx_issues_meta"></span>
    <button type="button" class="issues-close" id="__zx_issues_close" aria-label="关闭问题卷" title="关闭">×</button>
  </div>
  <div class="issues-list" id="__zx_issues_list"></div>
</div>`
  hostDoc.body.appendChild(panel)

  const q = (sel) => shadow.querySelector(sel)
  const $title = q('#__zx_title')
  const $state = q('#__zx_state')
  const $stateText = q('#__zx_state_text')
  const $meta = q('#__zx_meta')
  const $msg = q('#__zx_msg')
  const $score = q('#__zx_score')
  const $full = q('#__zx_full')
  const $done = q('#__zx_done')
  const $progwrap = q('#__zx_progwrap')
  const $bar = q('#__zx_bar')
  const $prog = q('#__zx_prog')
  const $ignore = q('#__zx_ignore')
  const $ver = q('#__zx_ver')
  const $start = q('#__zx_start')
  const $dry = q('#__zx_dry')
  const $pause = q('#__zx_pause')
  const $data = q('#__zx_data')
  const $issue = q('#__zx_issue')
  const $issueN = q('#__zx_issue_n')
  const $issues = q('#__zx_issues')
  const $issuesMeta = q('#__zx_issues_meta')
  const $issuesList = q('#__zx_issues_list')
  const $issuesClose = q('#__zx_issues_close')
  const $config = q('#__zx_config')
  const $close = q('#__zx_close')
  const $minBtn = q('#__zx_min')
  const $mini = q('#__zx_mini')
  const $miniScore = q('#__zx_mini_score')
  const $miniTotal = q('#__zx_mini_total')
  const $miniBar = q('#__zx_mini_bar')
  const $miniCount = q('#__zx_mini_count')
  const $scoreCard = q('.score-card')
  const $head = q('.head')
  const $zx = q('#zxPanel')
  const reduceMotion = !!(hostWin.matchMedia && hostWin.matchMedia('(prefers-reduced-motion: reduce)').matches)

  function paintIgnore() {
    $ignore.setAttribute('aria-pressed', CFG.ignoreLimit ? 'true' : 'false')
  }
  paintIgnore()
  function paintButtons(running) {
    $start.disabled = running
    $dry.disabled = running
    $pause.disabled = !running
  }
  paintButtons(false)
  const setState = (t) => {
    $stateText.textContent = t
    $state.setAttribute('data-state', t === '运行中' ? 'run' : t === '分析中' ? 'analyze' : 'idle')
  }
  const setMsg = (t) => {
    if ($msg.textContent === t) return
    $msg.textContent = t
    $msg.classList.remove('pv-msg'); void $msg.offsetWidth; $msg.classList.add('pv-msg')
  }
  function paintProgress(done, prog) {
    $done.textContent = String(done)
    $miniCount.textContent = done + ' 份'
    if (prog && prog.total > 0) {
      $progwrap.hidden = false
      const pct = Math.max(0, Math.min(100, (prog.done / prog.total) * 100))
      $bar.style.width = pct + '%'
      $miniBar.style.width = pct + '%'
      $prog.textContent = '阅卷进度 ' + prog.done + ' / ' + prog.total
    } else {
      $progwrap.hidden = true
      $miniBar.style.width = '0%'
    }
  }
  let stopFlag = false
  let closed = false

  async function loadMeta() {
    try {
      const r = await fetch(CFG.metaEndpoint, { cache: 'no-store' })
      const j = await r.json()
      if (j && j.ok) {
        window.__zxAuto.meta = {
          number: String(j.number || ''),
          full: Number(j.full) || 0,
          stopMode: j.stopMode === 'manual' ? 'manual' : 'auto',
          maxPapers: Number(j.maxPapers) || 0,
          exam: j.exam || '',
          version: j.version || '',
          title: '第 ' + j.number + ' 题',
        }
      } else {
        window.__zxAuto.meta = null
      }
    } catch {}
    try {
      const m = window.__zxAuto.meta
      if (m) {
        const modeText = (m.stopMode === 'manual' && m.maxPapers > 0) ? ('手动限定 ' + m.maxPapers + ' 份') : '自动判定'
        const parts = []
        if (m.exam) parts.push(m.exam)
        if (m.full) parts.push('满分 ' + m.full)
        parts.push(modeText)
        $title.textContent = m.title
        $meta.textContent = parts.join(' · ')
        $meta.title = parts.join(' · ')
        $ver.textContent = m.version ? 'v' + m.version : ''
        $full.textContent = m.full ? ' / ' + m.full : ''
        $miniTotal.textContent = m.full ? ' / ' + m.full : ''
        const doc0 = findDoc()
        const guard0 = doc0 ? questionGuard(doc0, m) : ''
        setMsg(guard0 || ('就绪：当前第 ' + m.number + ' 题' + (m.full ? '（满分 ' + m.full + '）' : '') + ' · ' + modeText + '，点「开始」'))
      } else {
        $title.textContent = 'AI 阅卷'
        $meta.textContent = '未设置题目'
        $meta.title = ''
        $ver.textContent = ''
        $full.textContent = ''
        $miniTotal.textContent = ''
        setMsg('未设置题目：点右上角齿轮打开设置页，填好保存再点「开始」')
      }
    } catch {}
    return window.__zxAuto.meta
  }

  const keepAlive = hostWin.setInterval(() => {
    if (closed) { hostWin.clearInterval(keepAlive); return }
    try { if (panel.parentNode !== hostDoc.body) hostDoc.body.appendChild(panel) } catch {}
  }, 1000)

  async function analyzeRun(session, doneCount) {
    if (!session) return false
    try {
      window.__zxAuto.lastSession = session
      setMsg('本轮 ' + doneCount + ' 份已提交，正在生成各空分析和错因（约 10–40 秒）…')
      const r = await fetch(CFG.analysisEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: session, withAI: true }),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j || !j.ok) throw new Error((j && (j.error || j.detail)) || ('HTTP ' + r.status))
      setMsg('本轮 ' + doneCount + ' 份已完成；分析已生成。点「数据」看数据 / 导出 Excel，或在数据页打开分析报告。')
      return true
    } catch (e) {
      setMsg('本轮 ' + doneCount + ' 份已完成；分析生成失败（' + ((e && e.message) || e) + '）。点「数据」里的「查看分析报告」可重试。')
      console.warn('[AI阅卷] 分析失败', e)
      return false
    }
  }

  function escIssue(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  }
  function issueConf() {
    const v = Number(CFG.issueConfidence)
    return isFinite(v) && v > 0 ? v : 0.8
  }
  function paintIssuesBadge() {
    const n = window.__zxAuto.issues.length
    $issueN.textContent = n ? String(n) : ''
    $issueN.hidden = !n
  }
  function hideIssues() {
    if ($issues) $issues.hidden = true
  }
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
  function paperIssueReasons(g) {
    const rs = []
    const th = issueConf()
    for (const a of (g && g.answers) || []) {
      if (!a) continue
      // 新格式以模型显式标出的 review 为准；只有没有 review 字段的旧记录/旧服务才回退到置信度。
      if (Object.prototype.hasOwnProperty.call(a, 'review')) {
        const cat = normReview(a.review)
        if (!cat) continue
        const why = String(a.review_reason || '').trim()
        rs.push((a.blank || '小问') + ' ' + cat + (why ? '：' + why : ''))
        continue
      }
      const c = Number(a.confidence)
      if (isFinite(c) && c < th) rs.push((a.blank || '小问') + ' 置信度 ' + c.toFixed(2) + '（旧版判定）')
    }
    return rs
  }
  function renderIssues() {
    const list = window.__zxAuto.issues
    $issuesMeta.textContent = list.length ? ('共 ' + list.length + ' 份 · 模型标出需核对') : '本轮问题卷'
    if (!list.length) {
      $issuesList.innerHTML = '<div class="issues-empty">本轮暂未发现模型拿不准、需要核对的题</div>'
      return
    }
    $issuesList.innerHTML = list.map((it) => {
      const no = (it.n === null || it.n === undefined) ? '份号未知' : ('第 ' + it.n + ' 份')
      return '<div class="issue-item"><div class="issue-title">' + escIssue(no) + ' <span>· 第 ' + escIssue(it.number || '?') + ' 题</span></div><div class="issue-reason">问题原因：' + escIssue((it.reasons || []).join('；')) + '</div></div>'
    }).join('')
  }
  function toggleIssues() {
    if (!$issues.hidden) { hideIssues(); return }
    const r = panel.getBoundingClientRect()
    const above = r.top - 16
    const below = hostWin.innerHeight - r.bottom - 16
    const useBelow = above < 230 && below > above
    $issues.classList.toggle('below', useBelow)
    const room = useBelow ? below : above
    $issues.style.maxHeight = Math.max(150, Math.min(300, room)) + 'px'
    renderIssues()
    $issues.hidden = false
  }

  function popScore(low) {
    $score.classList.remove('pv-pop'); void $score.offsetWidth; $score.classList.add('pv-pop')
    $scoreCard.classList.remove('pv-pop', 'pv-pop-low'); void $scoreCard.offsetWidth
    $scoreCard.classList.add(low ? 'pv-pop-low' : 'pv-pop')
    $scoreCard.classList.toggle('pv-low', !!low)
  }
  function bumpBar() {
    const bar = $bar.parentElement
    bar.classList.remove('pv-bump'); void bar.offsetWidth; bar.classList.add('pv-bump')
    setTimeout(() => bar.classList.remove('pv-bump'), 320)
  }
  function flashState() {
    $state.classList.remove('pv-flash'); void $state.offsetWidth; $state.classList.add('pv-flash')
    setTimeout(() => $state.classList.remove('pv-flash'), 600)
  }
  function floatChip(text, low) {
    if (reduceMotion || $zx.hidden) return
    const zr = $zx.getBoundingClientRect(), sr = $score.getBoundingClientRect()
    if (!zr.width) return
    const chip = hostDoc.createElement('span')
    chip.className = 'pv-float'; chip.textContent = text
    if (low) chip.style.color = '#B45309'
    chip.style.left = Math.max(10, sr.left - zr.left + 48) + 'px'
    chip.style.top = Math.max(8, sr.top - zr.top - 4) + 'px'
    $zx.appendChild(chip)
    setTimeout(() => chip.remove(), 1000)
  }
  function collapse() {
    if ($zx.hidden) return
    hideIssues()
    $zx.classList.remove('pv-reopen')
    if (reduceMotion) { $zx.hidden = true; $mini.hidden = false; return }
    $zx.classList.add('pv-collapse')
    setTimeout(() => { $zx.hidden = true; $zx.classList.remove('pv-collapse'); $mini.hidden = false }, 270)
  }
  function expand() {
    if (!$zx.hidden) return
    $mini.hidden = true; $zx.hidden = false
    if (!reduceMotion) { $zx.classList.add('pv-reopen'); setTimeout(() => $zx.classList.remove('pv-reopen'), 470) }
  }

  async function run(autoSubmit) {
    if (window.__zxAuto.running) return
    stopFlag = false
    window.__zxAuto.running = true
    paintButtons(true)
    let done = 0
    let stopMsg = ''
    $score.textContent = '—'
    $miniScore.textContent = '—'
    $scoreCard.classList.remove('pv-low', 'pv-pop', 'pv-pop-low')
    $full.textContent = (window.__zxAuto.meta && window.__zxAuto.meta.full) ? ' / ' + window.__zxAuto.meta.full : ''
    paintProgress(0, null)
    const sessionId = (autoSubmit ? 's' : 'd') + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    try {
      await loadMeta()
      if (!window.__zxAuto.meta) throw new Error('还没设置题目：点右上角齿轮填写题目和给分细则，保存后再来')
      const metaNow = window.__zxAuto.meta
      const manualLimit = (metaNow.stopMode === 'manual' && Number(metaNow.maxPapers) > 0) ? Number(metaNow.maxPapers) : 0
      const limit = manualLimit > 0 ? manualLimit : CFG.maxPapers
      const skipLimits = (!autoSubmit) || !!CFG.ignoreLimit
      if (autoSubmit) {
        window.__zxAuto.issues = []
        paintIssuesBadge()
        hideIssues()
      }
      while (done < limit && !stopFlag) {
        setState('运行中')
        const docNow = findDoc()
        if (!docNow) throw new Error('找不到阅卷 iframe')
        const guardNow = questionGuard(docNow, metaNow)
        if (guardNow) throw new Error(guardNow)
        const prog = progressInfo(docNow)
        paintProgress(done, prog)
        if (!skipLimits) {
          const over = taskOver(docNow)
          if (over) { stopMsg = '已自动停止：' + over; setMsg(stopMsg); break }
          if (prog && prog.total > 0 && prog.done >= prog.total) {
            stopMsg = '已自动停止：已阅 ' + prog.done + '/' + prog.total + '，本任务已阅满'
            setMsg(stopMsg)
            break
          }
        }
        setMsg((skipLimits && autoSubmit ? '（已开忽略限制）' : '') + '读取当前答题卡' + (prog ? '（已阅 ' + prog.done + '/' + prog.total + '）' : '') + '…')
        const cur = curImage()
        if (!cur) throw new Error('找不到答题卡图片 img.marking-answer-image')
        const src = cur.src
        await waitLoaded(cur.img, 10000)
        setMsg('读图…')
        const payload = await imagePayload(cur.img)
        setMsg('判分中…')
        $score.textContent = '…'
        $miniScore.textContent = '…'
        $full.textContent = ''
        const resp = await fetch(CFG.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({}, payload, { sessionId: sessionId, dryRun: !autoSubmit })),
        })
        if (!resp.ok) { const t = await resp.text(); throw new Error('本地服务 ' + resp.status + ': ' + t.slice(0, 200)) }
        const data = await resp.json()
        if (!data.ok) throw new Error('本地服务: ' + (data.error || '') + (data.detail ? ' / ' + String(data.detail).slice(0, 200) : ''))
        const g = data.grade
        if (!g || !Array.isArray(g.answers) || typeof g.total !== 'number') throw new Error('模型输出不是合法 JSON: ' + String(data.output || '').slice(0, 200))
        const full = g.answers.reduce((a, b) => a + (Number(b.full) || 0), 0)
        const sum = g.answers.reduce((a, b) => a + (Number(b.score) || 0), 0)
        const finalScore = sum
        const lowArr = g.answers.filter((a) => Number(a.confidence) < CFG.minConfidence)
        const low = lowArr.map((a) => a.blank + '(' + a.confidence + ')')
        const issuesNow = paperIssueReasons(g)
        const issueReasons = autoSubmit ? issuesNow : []
        // 页面上这份的全局序号：用「初评已阅量/任务量」里的已阅量 + 1，不是本轮开始后的第几份
        const paperNo = (prog && Number.isFinite(prog.done) && prog.done >= 0) ? prog.done + 1 : null
        if (low.length) console.warn('[AI阅卷] 低置信度（照常提交）：' + low.join('、'))
        window.__zxAuto.log.push({ n: done + 1, pageNo: paperNo, src, total: finalScore, answers: g.answers, ms: data.ms })
        console.log('[AI阅卷] 第' + (done + 1) + '份 总分 ' + finalScore, g.answers)
        $score.textContent = String(finalScore)
        $full.textContent = ' / ' + full
        $miniScore.textContent = String(finalScore)
        popScore(issuesNow.length > 0)
        if (!autoSubmit) {
          setMsg('测试：建议分 ' + finalScore + '，未填分、未提交。' + (issuesNow.length ? '需核对：' + issuesNow.join('；') + '。' : '') + '逐空结果在 console 里。')
          setState('待机')
          window.__zxAuto.running = false
          return
        }
        const doc = findDoc()
        if (!doc) throw new Error('找不到阅卷 iframe')
        if (!setScore(doc, finalScore)) throw new Error('分数填不进输入框')
        await sleep(400)
        const btn = doc.querySelector('#bnt_save')
        if (!btn) throw new Error('找不到提交按钮 #bnt_save')
        btn.click()
        done++
        paintProgress(done, prog)
        window.__zxAuto.lastSession = sessionId
        if (issueReasons.length) {
          window.__zxAuto.issues.push({ n: paperNo, number: String(metaNow.number || ''), reasons: issueReasons })
          paintIssuesBadge()
          if (!$issues.hidden) renderIssues()
        }
        bumpBar(); flashState(); floatChip(issuesNow.length ? '+1 份 · 需核对' : '+1 份', issuesNow.length > 0)
        if (manualLimit > 0 && done >= manualLimit) {
          stopMsg = '已提交 ' + done + ' 份，达到手动限定 ' + manualLimit + ' 份，已自动停止'
          setMsg(stopMsg)
          break
        }
        setMsg('已提交 ' + done + ' 份' + (issuesNow.length ? ' · 本份需核对（点「问题卷」查看）' : '，等下一份…'))
        const changed = await waitNext(src)
        const docAfter = findDoc()
        if (docAfter && !skipLimits) {
          const over2 = taskOver(docAfter)
          if (over2) { stopMsg = '已提交 ' + done + ' 份，' + over2 + '，自动停止'; setMsg(stopMsg); break }
          const prog2 = progressInfo(docAfter)
          if (prog2 && prog2.total > 0 && prog2.done >= prog2.total) {
            stopMsg = '已提交 ' + done + ' 份，任务已满（' + prog2.done + '/' + prog2.total + '），自动停止'
            setMsg(stopMsg)
            break
          }
        }
        if (!changed) throw new Error('提交后没等到下一份（可能阅完了或页面卡住）')
        if (stopFlag) { setMsg('已暂停，共提交 ' + done + ' 份'); break }
      }
      if (!stopFlag) {
        if (autoSubmit && done > 0 && !skipLimits && stopMsg) {
          setState('分析中')
          await analyzeRun(sessionId, done)
        } else {
          setMsg(stopMsg || ('本轮结束，共提交 ' + done + ' 份。看阅卷记录核对。'))
        }
      }
    } catch (err) {
      let m = (err && err.message) || String(err)
      if (m.includes('image-http-403')) m = '答题卡图片链接过期了（OSS 签名约 3 分钟）。按 F5 刷新阅卷页后点「开始」或「测试」。'
      setMsg('已暂停：' + m)
      console.error('[AI阅卷] 暂停：', err)
    } finally {
      window.__zxAuto.running = false
      paintButtons(false)
      setState('待机')
    }
  }

  $start.addEventListener('click', () => run(true))
  $dry.addEventListener('click', () => run(false))
  $pause.addEventListener('click', () => { stopFlag = true; setMsg('已点暂停，等当前这一份处理完停下…') })
  $ignore.addEventListener('click', () => {
    CFG.ignoreLimit = !CFG.ignoreLimit
    paintIgnore()
    setMsg(CFG.ignoreLimit ? '已开启「忽略限制」：点「开始」后不再因任务量已满而自动停（注意可能超阅）' : '已关闭「忽略限制」：按任务量/手动限定自动停')
  })
  $issue.addEventListener('click', (e) => { e.stopPropagation(); toggleIssues() })
  $issuesClose.addEventListener('click', (e) => { e.stopPropagation(); hideIssues() })
  hostDoc.addEventListener('pointerdown', (e) => {
    if ($issues.hidden) return
    const path = e.composedPath ? e.composedPath() : []
    if (!path.includes(panel)) hideIssues()
  }, true)
  $data.addEventListener('click', () => {
    try {
      const s = window.__zxAuto.lastSession
      hostWin.open(s ? (CFG.dataUrl + '?session=' + encodeURIComponent(s)) : CFG.dataUrl, '_blank')
    } catch {}
  })
  $config.addEventListener('click', () => { try { hostWin.open(CFG.configUrl, '_blank') } catch {} })
  $minBtn.addEventListener('click', (e) => { e.stopPropagation(); collapse() })
  $mini.addEventListener('click', expand)
  $mini.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); expand() } })
  $close.addEventListener('click', () => { stopFlag = true; closed = true; panel.remove() })

  /* 拖动标题栏 */
  let drag = null
  $head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return
    const hr = panel.getBoundingClientRect()
    panel.style.left = hr.left + 'px'; panel.style.top = hr.top + 'px'; panel.style.right = 'auto'; panel.style.bottom = 'auto'
    drag = { dx: e.clientX - hr.left, dy: e.clientY - hr.top }
    try { $head.setPointerCapture(e.pointerId) } catch {}
  })
  $head.addEventListener('pointermove', (e) => {
    if (!drag) return
    const hw = panel.offsetWidth, hh = panel.offsetHeight
    const x = Math.max(8, Math.min(hostWin.innerWidth - hw - 8, e.clientX - drag.dx))
    const y = Math.max(8, Math.min(hostWin.innerHeight - hh - 8, e.clientY - drag.dy))
    panel.style.left = x + 'px'; panel.style.top = y + 'px'
  })
  function endDrag() { drag = null }
  $head.addEventListener('pointerup', endDrag)
  $head.addEventListener('pointercancel', endDrag)
  hostWin.addEventListener('pointerup', endDrag)

  /* Spatial 高光跟随与轻微倾斜 */
  let targetRX = 0, targetRY = 0, curRX = 0, curRY = 0, tiltRaf = 0
  function applyTilt() {
    curRX += (targetRX - curRX) * 0.14; curRY += (targetRY - curRY) * 0.14
    panel.style.transform = 'perspective(1000px) rotateX(' + curRX.toFixed(3) + 'deg) rotateY(' + curRY.toFixed(3) + 'deg)'
    if (Math.abs(targetRX - curRX) > 0.01 || Math.abs(targetRY - curRY) > 0.01) tiltRaf = requestAnimationFrame(applyTilt)
    else { tiltRaf = 0; curRX = targetRX; curRY = targetRY; panel.style.transform = targetRX === 0 && targetRY === 0 ? '' : 'perspective(1000px) rotateX(' + curRX.toFixed(3) + 'deg) rotateY(' + curRY.toFixed(3) + 'deg)' }
  }
  if (!reduceMotion) {
    $zx.addEventListener('pointermove', (e) => {
      if (drag) return
      const r = $zx.getBoundingClientRect()
      const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
      const y = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))
      targetRX = -(y - 0.5) * 1.6; targetRY = (x - 0.5) * 2.0
      panel.style.setProperty('--pv-mx', (x * 100).toFixed(1) + '%')
      panel.style.setProperty('--pv-my', (y * 100).toFixed(1) + '%')
      if (!tiltRaf) tiltRaf = requestAnimationFrame(applyTilt)
    })
    $zx.addEventListener('pointerleave', () => { targetRX = 0; targetRY = 0; if (!tiltRaf) tiltRaf = requestAnimationFrame(applyTilt) })
  }

  // 同步挂到当前 window，方便跨 iframe 查找
  window.__zxAutoEl = panel

  await loadMeta()
})()

