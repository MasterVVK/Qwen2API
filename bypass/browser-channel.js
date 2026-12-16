#!/usr/bin/env node
/**
 * Browser channel (CONCURRENT) — runs qwen prompts by DRIVING THE CHAT UI like a human inside a
 * pool of logged-in chrome-solver containers. Same WAF-safe approach as the serial version (only
 * xdotool real input + bare Runtime.evaluate reads; NO navigate/Runtime.enable/CDP Input/fetch).
 *
 * Difference from the serial channel: each account is driven by its OWN driver context (its own
 * CDP client, screen offset, container, display), so up to POOL.length requests run AT THE SAME
 * TIME on different accounts. An incoming request acquires a free, non-cooling account; if all are
 * busy it waits; account-level failures (quota/stuck) cool that account and fail over to another.
 *
 * HTTP: POST /complete {model, content, stream?}  → SSE (OpenAI-ish) or JSON {content}
 *       POST /image    {prompt, ratio?}           → {url, width, height, mime, b64, thumbnail}
 *       GET  /health
 * Env: SOLVER_CTR (default qwen2api-chrome-solver), BROWSER_CHANNEL_PORT (default 9100)
 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const CDP = require('chrome-remote-interface')
const captcha = require('./captcha-solve')
const { sanitizeText, createLineSanitizer } = require('./sanitize-text')

const DEFAULT_CTR = process.env.SOLVER_CTR || 'qwen2api-chrome-solver'
const LISTEN = Number(process.env.BROWSER_CHANNEL_PORT || 9100)
const RESP_TIMEOUT_MS = Number(process.env.BC_RESP_TIMEOUT_MS || 50 * 60 * 1000) // qwen3.7-max thinks 10-15 min
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Every CDP call on the request path needs a deadline: a frozen Chromium never answers, and one
// un-timed await left an account "busy" for 3 days (acc4-qoder, 13–16.12.2026) with nothing in the log.
const withTimeout = (p, ms, msg = 'eval_timeout') => Promise.race([p, sleep(ms).then(() => { throw new Error(msg) })])
const CAPTCHA_SOLVE_TIMEOUT_MS = 15 * 60 * 1000
// How long a request may wait for a free account before giving up (kept under qwen2api's 25-min
// upstream timeout, so the caller gets a clear 503 instead of its own timeout).
const QUEUE_TTL_MS = Number(process.env.BC_QUEUE_TTL_MS || 20 * 60 * 1000)
const log = (...a) => console.log(new Date().toISOString(), '[bc]', ...a)

// ── account pool ──
function mkAccount(o) {
    return {
        name: o.name || o.ctr, ctr: o.ctr, cdpPort: Number(o.cdpPort) || 9563,
        dbg: Number(o.dbg) || 9561, disp: o.disp || ':1', proxy: o.proxy || null, email: o.email || null,
        client: null, off: null, coolUntil: 0, coolReason: null, lastUsed: 0, busy: false, driver: null,
        ok: 0, fail: 0, lastError: null,   // status counters (surfaced in /health)
        reqDay: '', reqToday: 0,           // per-account daily request count vs Qwen ~DAILY_CAP/day quota
        modelSkip: {},                     // model label -> ms until this account is tried again for it
    }
}
function loadPool() {
    try {
        const arr = JSON.parse(fs.readFileSync(path.join(__dirname, 'pool.json'), 'utf8'))
        if (Array.isArray(arr) && arr.length) return arr.map(mkAccount)
    } catch (e) { /* no pool.json → single-account fallback */ }
    return [mkAccount({ name: 'solver', ctr: DEFAULT_CTR, cdpPort: 9563 })]
}
const POOL = loadPool()
// JWT for auto-relogin: read FRESH from data.json by email (the token can be rotated by the
// dashboard, so don't cache via require). Returns null if not found — caller leaves the account as-is.
function accToken(email) {
    if (!email) return null
    try {
        const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'data.json'), 'utf8'))
        const acc = (d.accounts || []).find(x => x.email === email)
        return (acc && acc.token) || null
    } catch (e) { return null }
}
// Plain password for the UI-form re-login (same data.json record the dashboard logs in with).
function accPassword(email) {
    if (!email) return null
    try {
        const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'data.json'), 'utf8'))
        const acc = (d.accounts || []).find(x => x.email === email)
        return (acc && acc.password) || null
    } catch (e) { return null }
}
// Hot-reload: append accounts newly added to pool.json (by sync-pool.js) WITHOUT a restart, so an
// in-flight edit request is never dropped. Triggered by SIGHUP (sent after the clone is provisioned
// & logged in). ADDS new accounts, and refreshes the `proxy` LABEL of existing ones — proxy is only
// used for /health reporting (real routing is baked into the container's Chrome at provision), so
// updating it never disturbs a busy driver, and keeps /health honest after a dashboard proxy change.
function reloadPool() {
    let arr
    try { arr = JSON.parse(fs.readFileSync(path.join(__dirname, 'pool.json'), 'utf8')) } catch (e) { log('reloadPool: cannot read pool.json:', e.message); return }
    if (!Array.isArray(arr)) return
    const byPort = new Map(POOL.map(a => [a.cdpPort, a]))
    let added = 0, updated = 0
    for (const o of arr) {
        const port = Number(o.cdpPort) || 9563
        const existing = byPort.get(port)
        if (existing) {
            const np = o.proxy || null
            if ((existing.proxy || null) !== np) { log(`reloadPool: ~ ${existing.name} proxy ${existing.proxy || 'direct'} → ${np || 'direct'}`); existing.proxy = np; updated++ }
            continue
        }
        POOL.push(mkAccount(o)); added++
        log(`reloadPool: + account ${o.name || o.email || o.ctr} @ cdp ${port}`)
    }
    if (added || updated) log(`reloadPool: ${POOL.length} accounts (+${added} new, ~${updated} proxy label)`)
    else log('reloadPool: no changes')
}
// Override Node's default SIGHUP (terminate) so the signal hot-reloads instead of killing the
// process (which Restart=always would turn into a full restart — the very drop we avoid).
process.on('SIGHUP', () => { log('SIGHUP — reloading pool'); reloadPool() })
function coolAccount(a, ms, why) { a.coolUntil = Date.now() + ms; a.coolReason = why; log(`account ${a.name} cooling ${Math.round(ms / 60000)}min (${why})`) }
// One model failing on an account (missing from its catalog, or that model's own daily quota spent) says
// nothing about the tab: the account still serves other models. So skip just that model for a while —
// no account cooling, no tab recreate, no pool-wedge count. Qwen4-Max has a much smaller daily quota than
// 3.8-Max, and noomb/oliver never get Qwen4-Max at all; treating either as drive_failed recreated their
// tabs ~40 times in two days and repeatedly armed the pool self-restart.
function skipModel(a, label, ms, why) { a.modelSkip[label] = Date.now() + ms; log(`account ${a.name} skip ${label} ${Math.round(ms / 60000)}min (${why})`) }
const skipsModel = (a, label, now) => Boolean(label) && a.modelSkip[label] > now
// API model id -> label in the chat.qwen.ai model picker. On 16.11.2026 Qwen4-Max-Preview was released as
// "Qwen4-Max" (id qwen4-max) and the preview entry disappeared; the old preview ids stay as aliases.
const MODEL_LABEL = { 'qwen3.7-max': 'Qwen3.7-Max', 'qwen3.7-max-thinking': 'Qwen3.7-Max', 'qwen3.8-max': 'Qwen3.8-Max', 'qwen3.8-max-thinking': 'Qwen3.8-Max', 'qwen3.7-plus': 'Qwen3.7-Plus', 'qwen3.6-plus': 'Qwen3.6-Plus', 'qwen3-max': 'Qwen3.7-Max', 'qwen4-max': 'Qwen4-Max', 'qwen4-max-thinking': 'Qwen4-Max', 'qwen4.0-max-preview': 'Qwen4-Max', 'qwen4.0-max-preview-thinking': 'Qwen4-Max' }
// No model -> the historical default; an id we don't know -> undefined (rejected with 400, never silently
// served by some other model).
const modelLabel = (model) => (model ? MODEL_LABEL[String(model).toLowerCase()] : 'Qwen3.7-Max')
// Pseudo-label for image requests, so per-account image failures (limit, no "Create Image") skip only
// images on that account via modelSkip.
const IMAGE_LABEL = 'image'
// Frozen-renderer recovery. A hung page target makes every Runtime.evaluate time out (eval_timeout) AND
// is unreachable by Page.* (even Page.enable/captureScreenshot hang/error) — only the BROWSER-level /json
// HTTP endpoints stay alive. So recover by recreating the tab through those: open a fresh chat.qwen.ai
// target, close the stale one(s), and drop the cached CDP client so the next getClient reconnects to the
// fresh tab. Login survives (persistent /config profile). Verified live against a frozen solver tab.
async function recreateTab(a) {
    const host = '127.0.0.1', port = a.cdpPort
    let before = []
    try { before = (await CDP.List({ host, port })).filter(t => t.type === 'page') } catch (e) {}
    await CDP.New({ host, port, url: 'https://chat.qwen.ai/?temporary-chat=true' })
    await sleep(1500)
    for (const t of before) { if (/qwen\.ai/.test(t.url || '')) { try { await CDP.Close({ host, port, id: t.id }) } catch (e) {} } }
    if (a.client) { try { await a.client.close() } catch (e) {} a.client = null; a.off = null }
    log(`account ${a.name} tab recreated (frozen-renderer recovery)`)
}
// Park an account's tab on about:blank after each request. An idle chat.qwen.ai tab keeps
// repainting (~1-1.5 CPU cores) even when nothing drives it (finished/animated chat never stops);
// about:blank drops it to ~5%. The driver re-navigates to chat.qwen.ai (temporaryChat) at the START
// of every request, so parking is transparent to the pipeline and invisible to Qwen (they already
// see a fresh temporary-chat load per request). Uses xdotool — the SAME nav path the driver uses —
// so no CDP-write quirks. Synchronous+best-effort; called while the account is still busy so no
// concurrent request grabs it mid-navigation.
function parkTab(a) {
    try {
        execFileSync('docker', ['exec', '-e', `DISPLAY=${a.disp}`, a.ctr, 'sh', '-c',
            'W=$(xdotool search --onlyvisible --class chromium | head -1); [ -n "$W" ] && xdotool windowactivate "$W" 2>/dev/null; xdotool key ctrl+l; sleep 0.3; xdotool type --clearmodifiers "about:blank"; xdotool key Return'],
            { stdio: 'pipe', timeout: 8000 })
    } catch (e) {}
}
// Qwen caps successful requests per account per day (~100 observed before "daily usage limit").
// Track it so /health can warn before the pool exhausts. Resets at local-day rollover.
const DAILY_CAP = Number(process.env.BC_DAILY_CAP || 100)
function bumpReq(a) { const d = new Date().toISOString().slice(0, 10); if (a.reqDay !== d) { a.reqDay = d; a.reqToday = 0 } a.reqToday++; if (a.reqToday === Math.floor(DAILY_CAP * 0.85)) log(`account ${a.name} at ${a.reqToday}/${DAILY_CAP} daily requests — approaching cap`) }

// Force the container's virtual display to 1920×1080 — matching the proven solver-1 (whose
// display got sized to 1920 when its noVNC was opened). Fresh clones default to 1024×768 (no
// noVNC client), and the captcha/UI-drive was tuned on 1920. Idempotent: skips if already 1920
// wide (never disturbs solver-1's 1920xNNN). One docker exec; re-maximizes chromium too.
function ensureResolution(ctr, disp) {
    try {
        const cur = execFileSync('docker', ['exec', '-e', `DISPLAY=${disp}`, ctr, 'sh', '-c', 'xrandr 2>/dev/null | sed -n "s/.*current \\([0-9]*\\) x.*/\\1/p"'], { stdio: 'pipe' }).toString().trim()
        if (cur === '1920') return
        execFileSync('docker', ['exec', '-e', `DISPLAY=${disp}`, ctr, 'sh', '-c', 'xrandr --newmode "1920x1080_60" 173.00 1920 2048 2248 2576 1080 1083 1088 1120 -hsync +vsync 2>/dev/null; xrandr --addmode screen 1920x1080_60 2>/dev/null; xrandr --output screen --mode 1920x1080_60 2>/dev/null; W=$(xdotool search --onlyvisible --class chromium | head -1); [ -n "$W" ] && { xdotool windowsize "$W" 1920 1080; xdotool windowmove "$W" 0 0; }'], { stdio: 'pipe', timeout: 15000 })
    } catch (e) {}
}

// socat CDP bridge inside a container (kept top-level so the watchdog can touch every container)
function ensureSocat(ctr, cdpPort, dbg) {
    try { execFileSync('docker', ['exec', '-u', 'root', ctr, 'sh', '-c', `which socat >/dev/null 2>&1 || (apt-get update -qq >/dev/null 2>&1; apt-get install -y -qq socat xclip xdotool >/dev/null 2>&1)`], { stdio: 'pipe', timeout: 90000 }) } catch (e) {}
    // Use `docker exec -d` (honest detach) — a backgrounded `sh -c '… &'` does NOT survive the
    // exec session closing, so the bridge silently vanished after a container restart/reboot and
    // the watchdog never actually re-created it (CDP connect failed storm). Same approach as
    // pool-login.js. pgrep guard keeps it idempotent.
    try {
        // Liveness check probes the bridge end-to-end (curl the CDP port), NOT `pgrep -f 'TCP-LISTEN:<port>'`:
        // that pattern is present in the `sh -c` wrapper's own argv, so pgrep -f self-matches and ALWAYS
        // reports "up" — the bridge could be dead and this watchdog would never rebuild it (silent CDP-storm).
        // `|| true`: когда мост лежит, curl выходит ненулевым кодом → без этого execFileSync
        // бросает исключение → catch → спавн socat ниже НИКОГДА не выполняется (self-heal
        // чинил мост только когда тот и так жив). Ровно так канал встал после ребута.
        const up = execFileSync('docker', ['exec', ctr, 'sh', '-c', `curl -s -m2 http://127.0.0.1:${cdpPort}/json/version >/dev/null 2>&1 && echo up || true`], { stdio: 'pipe' }).toString().trim()
        if (up !== 'up') execFileSync('docker', ['exec', '-d', ctr, 'socat', `TCP-LISTEN:${cdpPort},fork,reuseaddr`, `TCP:127.0.0.1:${dbg}`], { stdio: 'pipe' })
    } catch (e) {}
}

// ── per-account driver: ALL UI-driving scoped to one account/container, so drivers run concurrently ──
function createDriver(a) {
    const dlog = (...m) => log(`[${a.name}]`, ...m)
    const xdo = cmd => { try { return execFileSync('docker', ['exec', '-e', `DISPLAY=${a.disp}`, a.ctr, 'sh', '-c', cmd], { stdio: 'pipe' }).toString() } catch (e) { return '' } }
    const setClip = text => { try { execFileSync('docker', ['exec', '-i', '-e', `DISPLAY=${a.disp}`, a.ctr, 'sh', '-c', 'xclip -selection clipboard'], { input: text, stdio: ['pipe', 'pipe', 'pipe'] }) } catch (e) {} }

    async function getClient() {
        if (a.client) { try { await Promise.race([a.client.Runtime.evaluate({ expression: '1' }), sleep(8000).then(() => { throw new Error('eval_timeout') })]); return a.client } catch (e) { try { await a.client.close() } catch (_) {} a.client = null; a.off = null } }
        ensureSocat(a.ctr, a.cdpPort, a.dbg)
        // a refused connection is retried quickly; a connection that hangs means a frozen browser — stop at once
        for (let i = 0; i < 50 && !a.client; i++) {
            try { a.client = await withTimeout(CDP({ host: '127.0.0.1', port: a.cdpPort }), 15000) }
            catch (e) { if (e.message === 'eval_timeout') break; await sleep(300) }
        }
        if (!a.client) throw new Error('CDP connect failed')
        dlog('CDP connected (read-only)')
        return a.client
    }
    // CDP evals are wrapped in a 30s timeout: a hung Runtime.evaluate (dead socat/CDP) must NOT
    // freeze readResponse forever (that defeats RESP_TIMEOUT). On timeout we throw eval_timeout,
    // which withAccount treats as an account-level failure → cool + failover.
    const ev = expr => withTimeout(a.client.Runtime.evaluate({ returnByValue: true, expression: expr }).then(r => r.result.value), 30000)
    const evA = expr => withTimeout(a.client.Runtime.evaluate({ returnByValue: true, awaitPromise: true, expression: expr }).then(r => r.result.value), 30000)

    async function activateAndOffset() {
        ensureResolution(a.ctr, a.disp); await sleep(200)   // match proven solver-1 (1920) before calibrating offset
        const loc = xdo(`xdotool mousemove 500 400; xdotool getmouselocation --shell 2>/dev/null`)
        const wm = loc.match(/WINDOW=(\d+)/)
        if (wm) xdo(`xdotool windowactivate ${wm[1]} 2>/dev/null; xdotool windowfocus ${wm[1]} 2>/dev/null; true`)
        await sleep(300)
        await ev(`window.__le=null;document.onmousemove=e=>{window.__le=[Math.round(e.clientX),Math.round(e.clientY)]}`)
        for (const py of [400, 350, 300]) {
            xdo(`xdotool mousemove 501 ${py}`); await sleep(180)
            const p = await ev(`window.__le`)
            if (p) { a.off = { x: 501 - p[0], y: py - p[1] }; return a.off }
        }
        a.off = { x: 0, y: 87 }; return a.off
    }
    const clickScreen = async (x, y) => { xdo(`xdotool mousemove ${Math.round(x)} ${Math.round(y)}; xdotool click 1`); await sleep(400) }
    async function clickCss(sel) {
        const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`)
        if (!r) return false
        await clickScreen(r[0] + a.off.x, r[1] + a.off.y); return true
    }
    async function clickByText(text, opts = {}) {
        const r = await ev(`(()=>{const e=[...document.querySelectorAll("*")].filter(x=>x.children.length===0&&x.textContent.trim()===${JSON.stringify(text)}&&x.getBoundingClientRect().width>0)[0];if(!e)return null;const b=e.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`)
        if (!r) return false
        await clickScreen(r[0] + a.off.x, r[1] + a.off.y); return true
    }

    async function ensureNoCaptcha() {
        if (!(await withTimeout(captcha.isCaptcha(a.client), 30000))) return true
        dlog('WAF captcha appeared — auto-solving (retries)...')
        const ok = await withTimeout(captcha.solve(a.client, { maxTries: 25, offset: a.off, ctr: a.ctr, disp: a.disp, log: m => dlog('  captcha:', m) }), CAPTCHA_SOLVE_TIMEOUT_MS)
        dlog(ok ? 'captcha cleared' : 'captcha NOT cleared after retries')
        return ok
    }
    // Session can drop despite the persistent profile (SPA renders "Log in / Sign up", URL /c/guest) →
    // every request then stalls (completion_stalled) until a manual pool-login. Auto-recover by
    // re-injecting the account JWT exactly like pool-login.js (localStorage.token + `token` cookie on
    // .qwen.ai) and reloading via the WAF-safe omnibox nav, so the account self-heals on next use.
    // The v2 SPA first renders "logged in" from a stale localStorage JWT, then ~2–5 s later its
    // refresh call gets "Token is revoked" and it logs out (sets qwen_token_logged_out_marker, wipes
    // the token) — mid-request, so the send never takes. A single instant check passed that window.
    // Poll until auth settles: logged in only with the access-token state and no logged-out marker.
    const sessionLost = async () => {
        const q = `(()=>{const b=document.body.innerText||"";if(localStorage.getItem("qwen_token_logged_out_marker")||/Log in|Sign up/i.test(b)||!localStorage.getItem("token"))return "lost";return localStorage.getItem("qwen_access_token_state")?"ok":"wait";})()`
        let s = 'wait'
        for (let i = 0; i < 8 && s === 'wait'; i++) { s = await ev(q).catch(() => 'ok'); if (s === 'wait') await sleep(1000) }
        return s === 'lost'
    }
    async function ensureLoggedIn() {
        if (!(await sessionLost())) return true
        const token = accToken(a.email)
        if (!token) { dlog('session lost but no JWT in data.json for re-login'); return false }
        dlog('session lost — auto re-login (re-injecting JWT)')
        await ev(`localStorage.setItem('token', ${JSON.stringify(token)})`).catch(() => {})
        try { await a.client.Network.setCookie({ name: 'token', value: token, domain: '.qwen.ai', path: '/', secure: true, httpOnly: false, sameSite: 'Lax' }) } catch (e) {}
        xdo('xdotool key ctrl+l'); await sleep(600)
        xdo('xdotool type --clearmodifiers --delay 20 "https://chat.qwen.ai/?temporary-chat=true"'); await sleep(500)
        xdo('xdotool key Return'); await sleep(9000)
        await ensureNoCaptcha().catch(() => {})
        if (!(await sessionLost())) { dlog('auto re-login OK'); return true }
        // Qwen moved the SPA to auth.qwen.ai v2 (15-min access_token renewed via a `refresh_token`
        // cookie). Once that refresh_token is revoked, the SPA wipes an injected JWT and sets
        // qwen_token_logged_out_marker — injection can no longer heal it (seen 13–15.10.2026 on
        // alexgodikov/noootik00). Fall back to a real password login through the UI form, which
        // issues a fresh refresh_token. Rate-limited so a bad password can't hammer the account.
        const ok = await passwordLogin().catch(e => { dlog('password re-login error:', e.message); return false })
        dlog(ok ? 'auto re-login OK (password form)' : 'auto re-login FAILED')
        return ok
    }
    const PW_LOGIN_EVERY_MS = 30 * 60 * 1000
    const nav = async (url, wait) => { xdo('xdotool key ctrl+l'); await sleep(600); xdo(`xdotool type --clearmodifiers --delay 20 "${url}"`); await sleep(500); xdo('xdotool key Return'); await sleep(wait) }
    // explicitPw: a password handed in by POST /login (dashboard «add account») — not rate-limited,
    // since it is a one-off manual action rather than the self-heal loop.
    async function passwordLogin(explicitPw) {
        const pw = explicitPw || accPassword(a.email)
        if (!pw) { dlog('no password in data.json for form re-login'); return false }
        if (!explicitPw && Date.now() - (a.lastPwLogin || 0) < PW_LOGIN_EVERY_MS) { dlog('password re-login skipped (tried <30min ago)'); return false }
        a.lastPwLogin = Date.now()
        dlog(explicitPw ? 'login requested — logging in via password form' : 'session still lost — logging in via password form')
        await nav('https://chat.qwen.ai/auth?action=signin', 9000)
        await ensureNoCaptcha().catch(() => {})
        const clickText = t => ev(`(()=>{const b=[...document.querySelectorAll('button,a,span,div')].filter(x=>x.innerText&&x.innerText.trim()===${JSON.stringify(t)}&&x.getBoundingClientRect().width>0).pop();if(!b)return false;b.click();return true})()`)
        // the form opens on "login with verification code"; switch to the password variant
        if (!(await ev(`!!document.querySelector('input[type=password]')`))) { await clickText('Log in with a password'); await sleep(2500) }
        const fill = (sel, val) => ev(`(()=>{const i=document.querySelector(${JSON.stringify(sel)});if(!i)return false;i.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(val)});i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
        if (!(await fill('input[name=email]', a.email)) || !(await fill('input[type=password]', pw))) { dlog('password form not found'); return false }
        await sleep(500)
        if (!(await clickText('Log in'))) { dlog('password form: no "Log in" button'); return false }
        for (let i = 0; i < 20; i++) {   // signin → SPA redirects off /auth and stores the access_token state
            await sleep(1000)
            if (await ev(`!/\\/auth/.test(location.pathname)&&!!localStorage.getItem('qwen_access_token_state')`).catch(() => false)) break
        }
        await nav('https://chat.qwen.ai/?temporary-chat=true', 9000)
        await ensureNoCaptcha().catch(() => {})
        return !(await sessionLost())
    }
    const isTemp = () => ev(`/temporary-chat=true/.test(location.href)`)
    const pageError = () => ev(`(()=>{const u=location.href||'';const b=(document.body&&document.body.innerText)||'';return /^chrome-error|^about:neterror/i.test(u)||/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|This site can.t be reached|can.t be reached/i.test(b);})()`)
    async function temporaryChat() {
        for (let attempt = 0; attempt < 6; attempt++) {
            xdo(`xdotool windowactivate $(xdotool getmouselocation --shell 2>/dev/null | sed -n 's/WINDOW=//p') 2>/dev/null; true`)
            xdo('xdotool key ctrl+l'); await sleep(700)
            xdo('xdotool type --clearmodifiers --delay 20 "https://chat.qwen.ai/?temporary-chat=true"'); await sleep(500)
            xdo('xdotool key Return')
            for (let i = 0; i < 14; i++) { await sleep(900); if (await isTemp().catch(() => false)) break }
            if (await pageError().catch(() => false)) {
                dlog(`upstream unreachable (proxy/internet down) — attempt ${attempt + 1}, waiting for connection`)
                await sleep(8000); continue
            }
            if (await isTemp().catch(() => false)) {
                await ensureLoggedIn().catch(() => {})   // #2: self-heal a dropped session before sending
                for (let i = 0; i < 20; i++) { if (await ev(`!!document.querySelector("textarea")`).catch(() => false)) break; await sleep(500) }
                dlog('temporary chat: on'); return true
            }
            dlog(`temporary chat attempt ${attempt + 1} → off, retrying`)
        }
        if (await pageError().catch(() => false)) { dlog('upstream unreachable — proxy/internet down, bailing'); throw new Error('upstream_unreachable') }
        dlog('temporary chat: off (could not enter — translation may be unreliable)')
        return false
    }
    // Qwen rolls the flagship out IN PLACE and per account (3.6 -> 3.7 -> 3.8 ...; on 03.08.2026 one
    // account already showed Qwen3.8-Max while the rest were on 3.7). Match a version RANGE and accept
    // the same tier under a new name — otherwise a rename leaves selectModel empty-handed, which cools
    // every account with drive_failed and stalls editing.
    // Qwen4-Max-Preview (11.11.2026) sits next to 3.8-Max, so the header can show it too; a point
    // release of 4 (e.g. Qwen4.1-Max) must still match, or the header reads empty on every account.
    const MODEL_RE = String.raw`Qwen(?:3\.[6-9]|4(?:\.\d)?)-(?:Max|Plus)(?:-Preview)?`
    // The major version is part of the tier: a page stuck on Qwen4 must not pass for a renamed 3.8-Max.
    const tierOf = (s) => ((s.match(/^Qwen(\d)/) || [])[1] || '') + (/-Max/.test(s) ? 'Max' : /-Plus/.test(s) ? 'Plus' : '')
    const versionOf = (s) => parseFloat((s.match(/^Qwen(\d+(?:\.\d+)?)/) || [])[1] || '0')
    const modelAlias = {}   // wanted label -> label this UI actually offers (learned once per account)
    // The header may also contain the adjacent Upgrade button. Cache only the
    // model name, otherwise the next request searches for "Qwen3.8-MaxUpgrade".
    const curModel = () => ev(`(()=>{const e=[...document.querySelectorAll("*")].find(x=>x.children.length<5&&/${MODEL_RE}/.test(x.textContent)&&x.textContent.replace(/\\s/g,"").length<20&&x.getBoundingClientRect().y<120&&x.getBoundingClientRect().x<700);return e?(e.textContent.match(/${MODEL_RE}/)||[""])[0]:"";})()`)
    // true = selected; 'unavailable' = the picker works but this model is not on offer here (not in the
    // account's catalog, or Qwen swapped it for Plus after its quota ran out); false = UI unusable.
    async function selectModel(model) {
        const want = modelLabel(model)
        const label = modelAlias[want] || want
        for (let attempt = 0; attempt < 4; attempt++) {
            if (await curModel() === label) { if (attempt) dlog('model =>', label); return true }
            const sel = await ev(`(()=>{const e=[...document.querySelectorAll("*")].filter(x=>x.children.length<5&&/${MODEL_RE}/.test(x.textContent)&&x.textContent.replace(/\\s/g,"").length<20&&x.getBoundingClientRect().y<120&&x.getBoundingClientRect().x<700&&x.getBoundingClientRect().width<200)[0];if(!e)return null;const b=e.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`)
            if (sel) { await clickScreen(sel[0] + a.off.x, sel[1] + a.off.y); await sleep(1300) }
            await clickByText(label); await sleep(1300)
            if (await curModel() === label) { dlog('model =>', label); return true }
            xdo('xdotool key Escape'); await sleep(500)
        }
        const cur = await curModel()
        // Same tier under a newer (or equal) version = renamed in place -> take it and remember it. Never an
        // older one: the catalog lists 3.8-Max and 3.7-Max side by side, so a picker that merely failed to
        // switch must not pin every later 3.8 request on this account to 3.7-Max.
        if (cur && tierOf(cur) === tierOf(want) && versionOf(cur) >= versionOf(want)) {
            modelAlias[want] = cur
            dlog('model =>', cur, `(renamed upstream, wanted ${want})`)
            return true
        }
        dlog('model =>', cur, `(WANTED ${label}!)`)
        return cur ? 'unavailable' : false
    }
    const thinkSel = `(()=>{const t=document.querySelector("textarea");if(!t)return null;const tr=t.getBoundingClientRect();return [...document.querySelectorAll("*")].filter(x=>x.children.length<=2&&/^(Thinking|Fast)$/.test(x.textContent.trim())&&x.getBoundingClientRect().width>0&&Math.abs(x.getBoundingClientRect().y-tr.y)<70&&x.getBoundingClientRect().x>tr.x)[0]||null;})()`
    const curThink = () => ev(`(()=>{const e=${thinkSel};return e?e.textContent.trim():"";})()`)
    async function setThinkingMode(want) {
        const label = want ? 'Thinking' : 'Fast'
        for (let attempt = 0; attempt < 3; attempt++) {
            const cur = await curThink()
            if (!cur) { dlog('thinking toggle not found'); return false }
            if (cur === label) { if (attempt) dlog('thinking =>', label); return true }
            const tg = await ev(`(()=>{const e=${thinkSel};if(!e)return null;const b=e.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`)
            if (tg) { await clickScreen(tg[0] + a.off.x, tg[1] + a.off.y); await sleep(1000) }
            await clickByText(label); await sleep(900)
            if (await curThink() === label) { dlog('thinking =>', label); return true }
            xdo('xdotool key Escape'); await sleep(400)
        }
        dlog('thinking => failed to set', label)
        return false
    }
    async function clickSendBtn() {
        const r = await ev(`(()=>{const sb=[...document.querySelectorAll(".chat-prompt-send-button,[class*=send-button]")].find(e=>!/disabled/.test((e.className||'').toString())&&e.getBoundingClientRect().width>0);if(!sb)return null;const b=sb.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`)
        if (!r) return false
        await clickScreen(r[0] + a.off.x, r[1] + a.off.y); return true
    }
    async function sendPrompt(content) {
        setClip(content); await sleep(300)
        await clickCss('textarea'); await sleep(400)
        // a paste >~150KB becomes a FILE attachment whose UPLOAD takes several seconds; the send
        // button is a NO-OP until the upload finishes. Poll: each round (re)click send and check
        // whether generation ACTUALLY started — stop icon appears or a response shows. Never key off
        // the body "Thinking" text (that's the Thinking/Fast toggle label). Enter won't submit a file.
        xdo('xdotool key ctrl+v'); await sleep(1500)
        for (let i = 0; i < 14; i++) {
            if (!(await clickSendBtn())) xdo('xdotool key Return')
            await sleep(2500)
            if (await ev(`(()=>{const stop=!!document.querySelector("[class*=icon-stop],[class*=stop-icon],[class*=stopButton]");const resp=[...document.querySelectorAll(".response-message-content")].some(e=>e.innerText.trim().length>0);return stop||resp;})()`).catch(() => false)) return true
            if (i === 4 || i === 9) dlog('waiting for send to take (file still uploading?)')
        }
        return false
    }
    async function readResponse(onDelta) {
        let last = '', stableCount = 0, sawGenerating = false, stallCount = 0, emptyGenCount = 0
        const t0 = Date.now()
        while (Date.now() - t0 < RESP_TIMEOUT_MS) {
            await sleep(3000)
            if (await withTimeout(captcha.isCaptcha(a.client), 30000)) { await ensureNoCaptcha() }
            const st = await ev(`(()=>{const b=document.body.innerText||"";const m=[...document.querySelectorAll(".response-message-content")].map(e=>e.innerText.trim()).filter(Boolean);const generating=!!document.querySelector("[class*=icon-stop],[class*=stop-icon],[class*=stopButton]");const err=/Oops! There was an issue|unexpected error occurred|Content Security Warning|inappropriate content|出错了|网络错误/i.test(b);const contentBlock=/Content Security Warning|inappropriate content|内容安全|违规内容/i.test(b);return {text:m[m.length-1]||"",generating,err,contentBlock};})()`)
            const t = st.text
            if (t.length > last.length && onDelta) onDelta(t.slice(last.length))
            if (t === last && t.length > 0) stableCount++; else stableCount = 0
            last = t
            if (st.generating) sawGenerating = true
            if (st.err && t.length === 0) {
                if (st.contentBlock) { dlog('content blocked by qwen moderation'); throw new Error('content_filter') }
                dlog('qwen error (Oops) — bailing'); throw new Error('qwen_error')
            }
            if (t.length === 0 && !st.generating) stallCount++; else stallCount = 0
            if (stallCount >= 50) { dlog('no generation/response 150s after send — stalled, bailing'); throw new Error('completion_stalled') }
            // server-side generation hang: stop-icon shows "generating" but NO content for >35 min
            // (legit heavy thinking produces content within ~20-25 min). Bail → cool + failover,
            // instead of riding the full 50-min timeout (or hanging if an eval wedged).
            if (st.generating && t.length === 0) emptyGenCount++; else emptyGenCount = 0
            if (emptyGenCount >= 700) { dlog('generating but empty >35min — server-side stall, bailing'); throw new Error('completion_stalled') }
            // Завершаем ТОЛЬКО когда генерация остановилась И контент стабилен несколько опросов
            // подряд — НЕ по одному !st.generating: stop-иконка может мигнуть/дать ложный негатив
            // посреди ответа, и прежний мгновенный выход по `!st.generating && sawGenerating` резал
            // чистые ответы (напр. гл.98: 1789 симв вместо ~9k). Подтверждение стабильностью:
            // при стриминге контент растёт → stableCount сбрасывается → мигание не обрывает.
            // Открытый <think> = ждём дольше (страховка от зависшей stop-иконки и предел спирали ~90с;
            // дальше /complete пометит это усечением).
            const thinkOpen = /<think>/i.test(t) && !/<\/think>/i.test(t)
            const stableNeeded = thinkOpen ? 30 : 5   // ~15с подтверждения для ответа, ~90с при открытом think
            if (t.length > 0 && !st.generating && stableCount >= stableNeeded) break
        }
        return last
    }
    async function runViaUI(opts, onDelta) {
        await getClient()
        await activateAndOffset()
        const MAX_CONTENT_RETRIES = 3
        let lastErr
        for (let attempt = 1; attempt <= MAX_CONTENT_RETRIES; attempt++) {
            await ensureNoCaptcha()
            await temporaryChat()
            const picked = await selectModel(opts.model)
            if (picked === 'unavailable') throw new Error('model_unavailable')
            if (!picked) throw new Error('drive_failed')
            await setThinkingMode(opts.thinking !== false)
            await ensureNoCaptcha()
            // The model is selected and the composer works, so a send that never starts generating is that
            // model's daily limit ("waiting for send to take"), not a broken tab.
            if (!(await sendPrompt(opts.content != null ? String(opts.content) : ''))) throw new Error('send_blocked')
            await sleep(2500)
            await ensureNoCaptcha()
            try {
                return await readResponse(onDelta)
            } catch (e) {
                lastErr = e
                if (e.message === 'content_filter' && attempt < MAX_CONTENT_RETRIES) {
                    dlog(`content blocked — internal retry ${attempt + 1}/${MAX_CONTENT_RETRIES} (moderation is non-deterministic)`)
                    continue
                }
                throw e
            }
        }
        throw lastErr
    }

    // ── image generation (Create Image mode) ──
    async function clickPlus() {
        const r = await ev(`(()=>{const t=document.querySelector("textarea");if(!t)return null;const tr=t.getBoundingClientRect();const b=[...document.querySelectorAll("button,[role=button],div")].filter(e=>{const r=e.getBoundingClientRect();return e.querySelector("svg")&&r.width>15&&r.width<55&&Math.abs(r.y+r.height/2-(tr.y+tr.height/2))<40&&r.x<tr.x;}).sort((a,b)=>a.getBoundingClientRect().x-b.getBoundingClientRect().x)[0];if(!b)return null;const r=b.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)];})()`)
        if (!r) return false
        await clickScreen(r[0] + a.off.x, r[1] + a.off.y); await sleep(1300); return true
    }
    async function setImageRatio(ratio) {
        if (!ratio) return
        const sel = await ev(`(()=>{const e=[...document.querySelectorAll("*")].filter(x=>x.children.length<=2&&/^\\s*(16:9|1:1|9:16|4:3|3:4)\\s*$/.test(x.textContent.trim())&&x.getBoundingClientRect().width>0&&x.getBoundingClientRect().y>350)[0];if(!e)return null;const b=e.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`)
        if (!sel) { dlog('ratio selector not found'); return }
        await clickScreen(sel[0] + a.off.x, sel[1] + a.off.y); await sleep(1000)
        const ok = await clickByText(ratio); await sleep(800)
        dlog('ratio =>', ok ? ratio : 'failed')
    }
    // A generated image takes ~2 min; past this the account is stuck, so fail over instead of riding the
    // 50-min text timeout (25.11 an image request hung 50 min and came back empty).
    const IMAGE_TIMEOUT_MS = Number(process.env.BC_IMAGE_TIMEOUT_MS || 5 * 60 * 1000)
    // How long to keep re-reading the original while only the UI thumbnail loads, before failing over.
    const IMAGE_THUMB_GRACE_MS = Number(process.env.BC_IMAGE_THUMB_GRACE_MS || 2 * 60 * 1000)
    async function readImage() {
        const t0 = Date.now()
        let thumbSince = 0
        while (Date.now() - t0 < IMAGE_TIMEOUT_MS) {
            await sleep(4000)
            if (await withTimeout(captcha.isCaptcha(a.client), 30000)) await ensureNoCaptcha()
            if (await ev(`/daily usage limit|usage limit\\. Please wait/i.test(document.body.innerText||"")`).catch(() => false)) throw new Error('image_limit')
            if (await ev(`/Oops! There was an issue|Content Security Warning|inappropriate content/i.test(document.body.innerText||"")`).catch(() => false)) throw new Error('qwen_error')
            // The UI shows a thumbnail (x-oss-process=image/resize…); the original is the same URL without
            // that parameter. Drop only that parameter: the signing `key` may come after it, and cutting
            // the string there lost the key — the original then failed to load and we returned an 806x450
            // thumbnail. The bytes are read here, inside chat.qwen.ai (the CDN allows that origin via CORS),
            // because the bare URL fetched from outside the browser can 404 (24.11).
            const r = await withTimeout(a.client.Runtime.evaluate({ returnByValue: true, awaitPromise: true, expression: `(async()=>{
                const im=[...document.querySelectorAll("img")].filter(i=>/cdn\\.qwenlm\\.ai\\/output|\\/t2i\\//i.test(i.src||"")&&i.naturalWidth>50);
                const i=im[im.length-1]; if(!i) return null;
                const u=new URL(i.src,location.href); u.searchParams.delete("x-oss-process");
                const read=async src=>{const ctl=new AbortController();const tm=setTimeout(()=>ctl.abort(),60000);try{const r=await fetch(src,{signal:ctl.signal});if(!r.ok)return null;const blob=await r.blob();const bmp=await createImageBitmap(blob).catch(()=>null);const data=await new Promise(res=>{const fr=new FileReader();fr.onload=()=>res(String(fr.result));fr.onerror=()=>res("");fr.readAsDataURL(blob);});const m=data.match(/^data:([^;,]+);base64,(.*)$/);if(!m)return null;return {src,mime:m[1],b64:m[2],w:bmp?bmp.width:0,h:bmp?bmp.height:0};}catch(e){return null}finally{clearTimeout(tm)}};
                return (await read(u.toString()))||{src:u.toString(),w:i.naturalWidth,h:i.naturalHeight,thumb:true};
            })()` }).then(r => r.result.value), 90000)
            if (!r) continue
            if (!r.thumb) {
                dlog(`image: ${r.w}x${r.h} (full-res)${r.b64 ? `, ${Math.round(r.b64.length * 3 / 4 / 1024)}KB bytes` : ', no bytes'}`)
                return r
            }
            // Only the UI thumbnail loads. Returning it as a success handed a 16:9 request an 806x450 image
            // (01.12), so keep re-reading the original for a while, then fail over to another account.
            if (!thumbSince) { thumbSince = Date.now(); dlog(`image: only the ${r.w}x${r.h} thumbnail loads — retrying the original`) }
            if (Date.now() - thumbSince > IMAGE_THUMB_GRACE_MS) throw new Error('image_thumbnail_only')
        }
        throw new Error('image_timeout')
    }
    // The menu item has been "Create Image"; also accept a renamed / localized item. Log what the menu
    // did show when nothing matched, so the next rename is visible in the journal.
    const CREATE_IMAGE_RE = String.raw`^(create image|image generation|generate image|生成图像|图像生成|创建图像)$`
    async function openCreateImage() {
        for (let i = 0; i < 20; i++) { if (await ev(`!!document.querySelector("textarea")`).catch(() => false)) break; await sleep(500) }
        for (let attempt = 0; attempt < 4; attempt++) {
            if (!(await clickPlus())) { dlog('image: "+" button not found'); await sleep(1500); continue }
            let pos = null
            for (let i = 0; i < 20 && !pos; i++) {   // the menu renders slowly on its first opening after a page load
                pos = await ev(`(()=>{const re=new RegExp(${JSON.stringify(CREATE_IMAGE_RE)},"i");const e=[...document.querySelectorAll("*")].filter(x=>x.children.length===0&&re.test(x.textContent.trim())&&x.getBoundingClientRect().width>0)[0];if(!e)return null;const b=e.getBoundingClientRect();return [Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)];})()`).catch(() => null)
                if (!pos) await sleep(400)
            }
            if (pos) { await clickScreen(pos[0] + a.off.x, pos[1] + a.off.y); await sleep(900); return true }
            const menu = await ev(`[...document.querySelectorAll("[role=menu] *,[role=menuitem],[class*=dropdown] *,[class*=popover] *")].filter(x=>x.children.length===0&&x.textContent.trim()&&x.getBoundingClientRect().width>0).map(x=>x.textContent.trim()).slice(0,20).join(" | ")`).catch(() => '')
            dlog(`image: "Create Image" not in "+" menu (attempt ${attempt + 1}); menu: ${menu || '(nothing open)'}`)
            xdo('xdotool key Escape'); await sleep(800)
        }
        return false
    }
    async function generateImage(opts) {
        await getClient()
        await activateAndOffset()
        await ensureNoCaptcha()
        await temporaryChat()
        if (!(await openCreateImage())) throw new Error('create_image_not_found')
        await setImageRatio(opts.ratio)
        // In image mode a started generation shows no text, so sendPrompt can report "not taken" while the
        // image is in fact being drawn; readImage decides (image, limit banner, error or timeout).
        await sendPrompt(opts.content != null ? String(opts.content) : '')
        await sleep(2000)
        await ensureNoCaptcha()
        return readImage()
    }

    // POST /login: Qwen's WAF blocks qwen2api's server-side signin (405), so the dashboard signs in
    // through this account's own browser. A live session is reused as is (its token returned
    // without re-entering the password); otherwise the password form is filled with `pw`.
    async function loginWithPassword(pw) {
        await getClient()
        await activateAndOffset()
        // the drive's own navigation (window activate + verified, retried) — a bare omnibox nav from
        // the parked about:blank tab could miss focus and leave the page blank
        if (!(await temporaryChat())) throw new Error('login_failed')
        // right after load the SPA paints the guest header (Log in / Sign up) until it restores the
        // session, so one check reads a live session as lost — it must stay lost for ~12 s
        let lost = true
        for (let i = 0; i < 6 && lost; i++) { await sleep(2000); lost = await sessionLost() }
        if (lost && !(await passwordLogin(pw))) throw new Error('login_failed')
        const token = await ev(`localStorage.getItem('token')`)
        if (!token) throw new Error('login_failed')
        return token
    }

    return { runViaUI, generateImage, loginWithPassword }
}
function driverFor(a) { return a.driver || (a.driver = createDriver(a)) }

// ── concurrent dispatch: each request takes a free account; up to POOL.length run at once ──
function pickFree(tried, label) {
    const now = Date.now()
    const free = POOL.filter(x => !x.busy && now >= x.coolUntil && !tried.has(x) && !skipsModel(x, label, now))
    free.sort((x, y) => x.lastUsed - y.lastUsed)   // least-recently-used first
    return free[0] || null
}
async function acquireAccount(tried, label, isGone) {
    const waitStart = Date.now()
    for (;;) {
        // A caller that gave up (qwen2api drops the connection after its 25-min timeout) must not stay
        // queued: once quota returned, such requests used to run anyway and burn it (≈28 answers on 15.12).
        if (isGone()) throw new Error('client_gone')
        if (Date.now() - waitStart > QUEUE_TTL_MS) throw new Error('queue_timeout')
        const a = pickFree(tried, label)
        if (a) { a.busy = true; a.lastUsed = Date.now(); return a }
        // none free right now: wait only if some not-yet-tried account is busy (will free up) and could
        // serve this model. If every remaining account is cooling/tried/skipping it, give up so the
        // caller can fail the request.
        if (!POOL.some(x => !tried.has(x) && x.busy && !skipsModel(x, label, Date.now()))) return null
        await sleep(800)
    }
}
// label = the requested model's picker label; omit it for requests that don't pick a model (images).
async function withAccount(fn, label, isGone = () => false) {
    const tried = new Set()
    let lastErr
    for (let i = 0; i < POOL.length; i++) {
        const a = await acquireAccount(tried, label, isGone)
        if (!a) break
        tried.add(a)
        if (POOL.length > 1) log(`using account ${a.name} (cdp ${a.cdpPort})`)
        try { const r = await fn(driverFor(a), a); a.busy = false; a.ok++; a.evalTO = 0; a.driveFail = 0; bumpReq(a); return r }
        catch (e) {
            a.busy = false; a.fail++; a.lastError = e.message; lastErr = e
            if (e.message === 'usage_limit') { coolAccount(a, 14 * 3600 * 1000, 'usage_limit'); continue }
            // Image failures say nothing about the account's text quota: skip images on it, keep it for text.
            if (e.message === 'image_limit') { skipModel(a, label, 14 * 3600 * 1000, e.message); continue }
            if (e.message === 'create_image_not_found' || e.message === 'image_timeout' || e.message === 'image_thumbnail_only') { skipModel(a, label, 30 * 60 * 1000, e.message); continue }
            if (e.message === 'model_unavailable') { skipModel(a, label, 30 * 60 * 1000, e.message); continue }
            if (e.message === 'send_blocked') { skipModel(a, label, 20 * 60 * 1000, e.message); continue }
            // upstream_unreachable = this account's proxy/internet is down. Each account has its OWN
            // proxy (often on different hosts), so a dead proxy is per-account, NOT global: cool this
            // one (5min, proxy may come back) and fail over to healthy accounts instead of throwing —
            // a single dead proxy must not drop the whole request nor leave the account 'available'
            // (it'd be re-picked straight into the same dead proxy). If ALL proxies are down, every
            // account cools in turn and withAccount throws upstream_unreachable below → 503 retry, as before.
            // eval_timeout = this account's page renderer is hung: every Runtime.evaluate times out and even
            // Page.* is unreachable, so cooling+retrying the SAME tab loops forever (reqToday stuck at 0). After
            // 2 in a row, recreate the tab via the browser-level /json endpoints (which stay alive) so the
            // account self-heals instead of silently dying. Cool first so it isn't re-picked mid-recreation.
            if (e.message === 'eval_timeout') {
                a.evalTO = (a.evalTO || 0) + 1
                coolAccount(a, 5 * 60 * 1000, 'eval_timeout')
                if (a.evalTO >= 2) { try { await withTimeout(recreateTab(a), 30000, 'recreateTab timeout') } catch (re) { log(`account ${a.name} recreateTab failed: ${re.message}`) } a.evalTO = 0 }
                continue
            }
            // drive_failed = page loaded but UI unusable (SPA rendered blank / no textarea / model picker never
            // appeared) — a wedged-but-authenticated tab where selectModel keeps failing and reqToday
            // freezes. Like eval_timeout, cooling+retrying the same tab loops forever, so after 3 in a row
            // recreate the tab so the account self-heals. A spent daily limit is send_blocked/model_unavailable
            // (handled above), not this; the nearCap guard stays as a backstop — a capped account needs the
            // daily reset, NOT a tab recreate.
            if (e.message === 'drive_failed') {
                a.driveFail = (a.driveFail || 0) + 1
                coolAccount(a, 5 * 60 * 1000, 'drive_failed')
                const rtToday = a.reqDay === new Date().toISOString().slice(0, 10) ? a.reqToday : 0
                if (a.driveFail >= 3 && rtToday < DAILY_CAP * 0.85) { try { await withTimeout(recreateTab(a), 30000, 'recreateTab timeout') } catch (re) { log(`account ${a.name} recreateTab (drive_failed) failed: ${re.message}`) } a.driveFail = 0 }
                continue
            }
            if (['CDP connect failed', 'completion_stalled', 'qwen_error', 'upstream_unreachable'].includes(e.message)) { coolAccount(a, 5 * 60 * 1000, e.message); continue }
            throw e
        }
        finally { try { parkTab(a) } catch (pe) {} }
    }
    throw lastErr || new Error('no_account_available')
}

// ── HTTP ──
const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/health')) {
        const now = Date.now()
        const today = new Date().toISOString().slice(0, 10)
        const todayReq = a => (a.reqDay === today ? a.reqToday : 0)
        const skippedModels = a => Object.fromEntries(Object.entries(a.modelSkip).filter(([, until]) => until > now).map(([m, until]) => [m, Math.round((until - now) / 60000)]))
        const accounts = POOL.map(a => ({ name: a.name, cdpPort: a.cdpPort, proxy: a.proxy, busy: a.busy, available: now >= a.coolUntil, coolForMin: a.coolUntil > now ? Math.round((a.coolUntil - now) / 60000) : 0, coolReason: a.coolUntil > now ? a.coolReason : null, skipModelsMin: skippedModels(a), ok: a.ok, fail: a.fail, lastError: a.lastError, reqToday: todayReq(a), remaining: Math.max(0, DAILY_CAP - todayReq(a)), nearCap: todayReq(a) >= DAILY_CAP * 0.85 }))
        const free = accounts.filter(x => x.available && !x.busy).length
        const usedToday = accounts.reduce((s, x) => s + x.reqToday, 0)
        res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, pool: accounts.length, free, day: today, dailyCap: DAILY_CAP, usedToday, capacityToday: DAILY_CAP * accounts.length, accounts }))
    }
    if (req.method === 'POST' && req.url.startsWith('/complete')) {
        const chunks = []; req.on('data', d => chunks.push(d))
        req.on('end', async () => {
            let body; try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch (e) { res.writeHead(400); return res.end('bad json') }
            const label = modelLabel(body.model)
            if (!label) {
                log(`error: unknown model ${body.model}`)
                res.writeHead(400, { 'Content-Type': 'application/json' })
                return res.end(JSON.stringify({ error: { message: `unknown model: ${body.model}`, type: 'invalid_request_error' } }))
            }
            const wantStream = body.stream !== false
            const id = 'chatcmpl-' + Math.random().toString(36).slice(2, 10), created = Math.floor(Date.now() / 1000)
            // report which pool account handled this so the proxy can attribute token usage to it.
            // writeHead is LAZY (set once, on first stream chunk or at the end) so the x-pool-email
            // header carries the account picked inside withAccount() — for stream and non-stream alike.
            let usedEmail = '', headDone = false
            const streamHead = () => { if (!headDone) { headDone = true; res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'x-pool-email': usedEmail }) } }
            const send = c => { if (wantStream) { streamHead(); if (c) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] })}\n\n`) } }
            // Qwen may return poisoned text (look-alike letters + invisible characters) — see sanitize-text.js.
            // Streamed deltas are cleaned a complete line at a time, so the stream equals the cleaned text.
            const cleanStream = createLineSanitizer(send)
            let clientGone = false
            res.on('close', () => { if (!res.writableFinished) clientGone = true })
            try {
                const raw = await withAccount((drv, a) => { usedEmail = a.email || ''; return drv.runViaUI(body, cleanStream.push) }, label, () => clientGone)
                cleanStream.flush()
                const clean = sanitizeText(raw)
                const text = clean.text
                if (clean.invisible || clean.lookalike) log(`sanitized: ${clean.invisible} invisible, ${clean.lookalike} look-alike letters [${usedEmail || '?'}]`)
                // incomplete = an open <think> survives after removing balanced <think>…</think>
                // blocks → reasoning never reached an answer (mid-think read or thinking-cap spiral).
                // Don't pass it off as finish_reason:'stop' (a false success) — signal truncation
                // (finish_reason:'length' + incomplete_details) so the caller treats it as failure
                // (the novel tool maps length → its own non-thinking fallback). Same OpenAI-standard
                // signal for stream and non-stream; the streamed deltas are discarded on length.
                const incomplete = /<\/?think>/i.test(String(text).replace(/<think>[\s\S]*?<\/think>\s*/gi, ''))
                const finishReason = incomplete ? 'length' : 'stop'
                const incompleteDetails = incomplete ? { reason: 'thinking_incomplete' } : undefined
                if (wantStream) { streamHead(); res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: finishReason, ...(incompleteDetails ? { incomplete_details: incompleteDetails } : {}) }] })}\n\n`); res.write('data: [DONE]\n\n'); res.end() }
                else { res.writeHead(200, { 'Content-Type': 'application/json', 'x-pool-email': usedEmail }); res.end(JSON.stringify({ id, object: 'chat.completion', created, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finishReason, ...(incompleteDetails ? { incomplete_details: incompleteDetails } : {}) }] })) }
                log(incomplete ? `incomplete: unclosed <think>, ${text.length} chars → finish_reason=length [${usedEmail || '?'}]` : `done: ${text.length} chars [${usedEmail || '?'}]`)
            } catch (e) {
                log('error:', e.message)
                const blocked = e.message === 'content_filter'
                const unreachable = e.message === 'upstream_unreachable'
                const queueTimeout = e.message === 'queue_timeout'
                const code = blocked ? 400 : unreachable || queueTimeout ? 503 : 502
                const errMsg = blocked ? 'PROHIBITED_CONTENT: qwen content moderation blocked this input after retries'
                    : unreachable ? 'upstream unreachable: proxy/internet down (retry)'
                    : queueTimeout ? `no free account within ${Math.round(QUEUE_TTL_MS / 60000)} min (retry)` : e.message
                const type = blocked ? 'content_filter' : unreachable || queueTimeout ? 'service_unavailable' : 'browser_channel_error'
                try {
                    if (wantStream) { streamHead(); res.write(`data: ${JSON.stringify({ error: { message: errMsg, type } })}\n\n`); res.end() }
                    else { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: errMsg, type } })) }
                } catch (_) {}
            }
        })
        return
    }
    if (req.method === 'POST' && req.url.startsWith('/login')) {
        const chunks = []; req.on('data', d => chunks.push(d))
        req.on('end', async () => {
            let body; try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch (e) { res.writeHead(400); return res.end('bad json') }
            const reply = (code, obj) => { try { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) } catch (_) {} }
            const email = String(body.email || '').toLowerCase()
            const a = POOL.find(x => (x.email || '').toLowerCase() === email)
            if (!a) return reply(404, { error: 'account_not_in_pool' })
            if (!body.password) return reply(400, { error: 'password_required' })
            // the account may be mid-request: wait for it rather than drive its tab concurrently
            for (let i = 0; i < 600 && a.busy; i++) await sleep(1000)
            if (a.busy) return reply(409, { error: 'account_busy' })
            a.busy = true
            try {
                const token = await driverFor(a).loginWithPassword(String(body.password))
                log(`login ok [${a.email}]`)
                reply(200, { token })
            } catch (e) {
                log(`login failed [${a.email}]: ${e.message}`)
                reply(502, { error: e.message })
            } finally {
                a.busy = false
                try { parkTab(a) } catch (pe) {}
            }
        })
        return
    }
    if (req.method === 'POST' && req.url.startsWith('/image')) {
        const chunks = []; req.on('data', d => chunks.push(d))
        req.on('end', async () => {
            let body; try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch (e) { res.writeHead(400); return res.end('bad json') }
            let clientGone = false
            res.on('close', () => { if (!res.writableFinished) clientGone = true })
            try {
                const img = await withAccount((drv) => drv.generateImage({ content: body.prompt || body.content, ratio: body.ratio }), IMAGE_LABEL, () => clientGone)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ url: img.src, width: img.w, height: img.h, mime: img.mime || null, b64: img.b64 || null, thumbnail: Boolean(img.thumb) }))
                log(`image done: ${img.w}x${img.h}${img.b64 ? ' +bytes' : ''}`)
            } catch (e) {
                log('image error:', e.message)
                const limited = e.message === 'image_limit'
                const code = limited ? 429 : 502
                const errMsg = limited ? 'IMAGE_USAGE_LIMIT: qwen daily image-generation limit reached on this account' : e.message
                try { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: errMsg })) } catch (_) {}
            }
        })
        return
    }
    res.writeHead(404); res.end('not found')
})
server.listen(LISTEN, process.env.BROWSER_CHANNEL_HOST || '0.0.0.0', () => log(`browser-channel (CONCURRENT) on :${LISTEN} — pool(${POOL.length}): ${POOL.map(a => `${a.name}@${a.cdpPort}`).join(', ')}`))
// watchdog: keep the socat CDP bridge alive on EVERY pool container
setInterval(() => { for (const a of POOL) { try { ensureSocat(a.ctr, a.cdpPort, a.dbg) } catch (e) {} } }, 120000)

// watchdog: pool-wide wedge recovery. Per-account healing (cool -> recreateTab) can run out of road:
// on 03.08.2026 every account recreated its tab and STILL could not drive the UI, so the whole pool sat
// cooled for an hour until the service was restarted by hand. A process restart rebuilds every CDP
// session and does clear it, so do that automatically once the pool has been dead long enough.
// Deliberately narrow — restart ONLY for wedge-type reasons. upstream_unreachable / qwen_error mean the
// uplink or Qwen itself is down: restarting fixes nothing there, those cooldowns just expire once the
// outage ends. A quota-capped pool is skipped too — it needs the daily reset, not a restart.
const WEDGE_REASONS = new Set(['drive_failed', 'eval_timeout', 'CDP connect failed'])
const POOL_WEDGE_MS = Number(process.env.BC_POOL_WEDGE_MS || 10 * 60 * 1000)
let wedgedSince = 0, lastSelfRestart = 0
setInterval(() => {
    const now = Date.now()
    const day = new Date().toISOString().slice(0, 10)
    const cooled = POOL.filter(a => now < a.coolUntil)
    const wedged = cooled.filter(a => WEDGE_REASONS.has(a.coolReason)).length
    const used = POOL.reduce((s, a) => s + (a.reqDay === day ? a.reqToday : 0), 0)
    const capped = used >= DAILY_CAP * POOL.length * 0.85
    if (!(cooled.length === POOL.length && wedged > POOL.length / 2 && !capped)) { wedgedSince = 0; return }
    if (!wedgedSince) {
        wedgedSince = now
        log(`pool fully wedged (${wedged}/${POOL.length} ${[...WEDGE_REASONS][0]}-class, used ${used}) — self-restart in ${Math.round(POOL_WEDGE_MS / 60000)}min unless it clears`)
        return
    }
    if (now - wedgedSince < POOL_WEDGE_MS || now - lastSelfRestart < 30 * 60 * 1000) return
    lastSelfRestart = now
    log(`pool wedged ${Math.round((now - wedgedSince) / 60000)}min — SELF-RESTART (systemd Restart=always brings us back in a few seconds)`)
    for (const a of POOL) { try { if (a.client) a.client.close() } catch (e) {} }
    process.exit(1)
}, 60000)
process.on('SIGTERM', () => { for (const a of POOL) { try { if (a.client) a.client.close() } catch (e) {} } process.exit(0) })
