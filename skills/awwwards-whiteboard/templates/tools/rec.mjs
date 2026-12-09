#!/usr/bin/env node
// Reference-site recorder (headless Chrome for Testing via playwright-core). Research capture only.
//
//   node tools/rec.mjs submit <id> <url> [--menu] [--hover-cards] [--route <regex>] [--max <sec>] [--no-scroll] [--wait <ms>] [--mobile]
//        writes rec/queue/<id>.json (ids: lowercase a-z0-9-, start with your lane, e.g. ds3-lusion-home)
//   node tools/rec.mjs one <id>            record one queued job now (no daemon)
//   node tools/rec.mjs daemon [--conc 3]   process rec/queue/*.json forever (the lead runs this one)
//   node tools/rec.mjs status              queue / running / done / failed counts
//
// Output per job in rec/<id>/: video.mp4 (1440x900 H.264), sheet.jpg (a frame every 2 s, labelled with its
// second), sheet.txt (per tile: second, scrollY, headings in view, section), timeline.json, meta.json (marks:
// when the intro, scroll, menu, route happened), net.json (media/3D files loaded), stack.json (libraries seen
// at runtime), done.json (written last). Failed jobs get failed.json instead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const V5 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Q = path.join(V5, 'rec', 'queue');

function findFile(candidates) {
  for (const c of candidates) { if (c && fs.existsSync(c)) return c; }
  return null;
}
async function loadPlaywright() {
  const cands = [process.env.PLAYWRIGHT_CORE];
  let cur = V5;
  for (let i = 0; i < 6; i++) {
    cands.push(path.join(cur, 'node_modules/playwright-core/index.mjs'));
    cands.push(path.join(cur, 'node_modules/playwright/index.mjs'));
    cur = path.dirname(cur);
  }
  const hit = findFile(cands);
  if (hit) return import(hit);
  try { return await import('playwright-core'); } catch {}
  try { return await import('playwright'); } catch {}
  throw new Error('playwright-core not found; run npm install playwright-core or set PLAYWRIGHT_CORE');
}
function findChrome() {
  if (process.env.CHROME_FOR_TESTING && fs.existsSync(process.env.CHROME_FOR_TESTING)) return process.env.CHROME_FOR_TESTING;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (fs.existsSync(cache)) {
    const dirs = fs.readdirSync(cache).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      const app = path.join(cache, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
      if (fs.existsSync(app)) return app;
    }
  }
  return undefined; // let playwright use default channel if installed
}
const { chromium } = await loadPlaywright();
const EXE = findChrome();
const FFMPEG = findFile([process.env.FFMPEG, path.join(os.homedir(), '.local/bin/ffmpeg'), '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) || 'ffmpeg';
const FFPROBE = findFile([process.env.FFPROBE, path.join(os.homedir(), '.local/bin/ffprobe'), '/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe']) || 'ffprobe';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(Q, { recursive: true });

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name, dflt = null) => { const i = rest.indexOf(name); return i < 0 ? dflt : (rest[i + 1] ?? true); };
const has = (name) => rest.includes(name);

// In-page sampler: what is on screen right now (headings near the middle, the section under the centre).
const SAMPLE = () => {
  const vh = innerHeight, vw = innerWidth;
  const y = Math.round(scrollY || document.scrollingElement?.scrollTop || 0);
  const docH = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const hs = [...document.querySelectorAll('h1,h2,h3,[role=heading]')].map((h) => ({ r: h.getBoundingClientRect(), t: (h.innerText || h.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 70) }))
    .filter((o) => o.t && o.r.width > 0 && o.r.height > 0 && o.r.bottom > vh * 0.08 && o.r.top < vh * 0.92);
  hs.sort((a, b) => Math.abs(a.r.top + a.r.height / 2 - vh / 2) - Math.abs(b.r.top + b.r.height / 2 - vh / 2));
  let sec = null;
  for (let n = document.elementFromPoint(vw / 2, vh / 2); n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    if (/^(SECTION|FOOTER|HEADER|ARTICLE|MAIN|NAV)$/.test(n.tagName) || n.id) {
      const cls = typeof n.className === 'string' ? n.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
      sec = (n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (cls ? '.' + cls : '')).slice(0, 70);
      break;
    }
  }
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.bottom > 0 && r.top < vh && r.width > vw * 0.25 && r.height > vh * 0.2; };
  return { y, docH, head: hs.slice(0, 2).map((o) => o.t), sec, canvas: [...document.querySelectorAll('canvas')].filter(vis).length, video: [...document.querySelectorAll('video')].filter(vis).length };
};

// Runtime stack probe (facts only: globals and script URLs present on the page).
const STACK = () => {
  const g = globalThis, out = {};
  const pick = (k, v) => { if (v !== undefined && v !== null && v !== false) out[k] = v; };
  pick('three', g.THREE ? (g.THREE.REVISION || 'present') : (g.__THREE__ || undefined));
  pick('gsap', g.gsap ? (g.gsap.version || 'present') : undefined);
  pick('ScrollTrigger', g.ScrollTrigger ? 'present' : undefined);
  pick('lenis', g.Lenis || g.lenis ? 'present' : undefined);
  pick('locomotive', g.LocomotiveScroll ? 'present' : undefined);
  pick('barba', g.barba ? 'present' : undefined);
  pick('swup', g.swup ? 'present' : undefined);
  pick('pixi', g.PIXI ? (g.PIXI.VERSION || 'present') : undefined);
  pick('babylon', g.BABYLON ? 'present' : undefined);
  pick('howler', g.Howler || g.Howl ? 'present' : undefined);
  pick('tone', g.Tone ? 'present' : undefined);
  pick('webflow', g.Webflow ? 'present' : undefined);
  pick('next', g.__NEXT_DATA__ || g.next ? 'present' : undefined);
  pick('nuxt', g.__NUXT__ || g.$nuxt ? 'present' : undefined);
  pick('vue', g.Vue || document.querySelector('[data-v-app],[data-server-rendered]') ? 'present' : undefined);
  pick('framer', document.querySelector('[data-framer-name],[data-framer-component-type]') ? 'present' : undefined);
  pick('generator', document.querySelector('meta[name=generator]')?.content);
  let webgl = 0;
  for (const c of document.querySelectorAll('canvas')) { try { if (c.width && (c.getContext('webgl2') || c.getContext('webgl'))) webgl++; } catch {} }
  out.webglCanvases = webgl;
  out.scripts = [...document.scripts].map((s) => s.src).filter(Boolean).slice(0, 60);
  out.title = document.title;
  return out;
};

async function sweep(page, W, H, y0 = 0.35, y1 = 0.65, steps = 36) {
  for (let i = 0; i <= steps; i++) {
    const a = i / steps;
    await page.mouse.move(W * (0.12 + 0.76 * a), H * (y0 + (y1 - y0) * (0.5 + 0.5 * Math.sin(a * Math.PI * 2))));
    await sleep(45);
  }
}

async function clickByName(page, re, timeout = 2000) {
  for (const role of ['button', 'link']) {
    const el = page.getByRole(role, { name: re }).first();
    if (await el.isVisible().catch(() => false)) {
      const name = ((await el.textContent().catch(() => '')) || (await el.getAttribute('aria-label').catch(() => '')) || '').trim().slice(0, 40);
      await el.click({ timeout }).catch(() => {});
      return name || role;
    }
  }
  return null;
}

async function record(job) {
  const dir = path.join(V5, 'rec', job.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const W = job.mobile ? 390 : 1440, H = job.mobile ? 844 : 900;
  const browser = await chromium.launch({
    executablePath: EXE, headless: true,
    args: ['--use-angle=metal', '--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-blink-features=AutomationControlled', '--hide-scrollbars'],
  });
  const ctx = await browser.newContext({
    viewport: { width: W, height: H }, deviceScaleFactor: 1, userAgent: UA, locale: 'en-US',
    recordVideo: { dir, size: { width: W, height: H } },
    ...(job.mobile ? { isMobile: true, hasTouch: true } : {}),
  });
  const page = await ctx.newPage();
  const t0 = Date.now();
  const at = () => +((Date.now() - t0) / 1000).toFixed(2);
  const marks = {}, timeline = [], net = [], errors = [];
  page.on('response', (r) => {
    try {
      const u = r.url(), ct = r.headers()['content-type'] || '';
      if (/^(audio|video)\//.test(ct) || /\.(mp3|ogg|wav|m4a|aac|flac|webm|mp4|mov|glb|gltf|hdr|exr|ktx2|basis|drc|splat|ply)(\?|$)/i.test(u)) net.push({ t: at(), url: u.slice(0, 300), ct, status: r.status() });
    } catch {}
  });
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      try { timeline.push({ t: at(), ...(await page.evaluate(SAMPLE)) }); } catch {}
      await sleep(400);
    }
  })();
  let status = 'ok', finalUrl = job.url, httpStatus = null;
  try {
    const resp = await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    httpStatus = resp ? resp.status() : null;
  } catch (e) { status = 'load-timeout'; errors.push(String(e).slice(0, 200)); }
  marks.dom = at();
  await page.waitForLoadState('load', { timeout: 25000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  marks.load = at();
  await sleep(3500 + (+job.wait || 0));
  const consent = /^\W*(accept( all)?( cookies)?|i agree|agree|allow( all)?( cookies)?|ok|okay|got it|understood|alle akzeptieren|tout accepter|accepter|aceptar)\W*$/i;
  const c = await clickByName(page, consent, 1500);
  if (c) { marks.consent = { t: at(), name: c }; await sleep(700); }
  const gate = /^\W*(enter|enter (the )?(site|experience|website|world)|explore|start|start (the )?experience|skip( intro)?|discover|continue|let'?s go|begin|sound (on|off)|without sound|no sound|mute)\W*$/i;
  const g = await clickByName(page, gate, 2500);
  if (g) { marks.gate = { t: at(), name: g }; await sleep(3500); }
  marks.introEnd = at();
  await sweep(page, W, H);
  marks.sweep = at();

  let bottom = false, virtualScroll = false;
  if (!job.noScroll) {
    marks.scrollStart = at();
    const cap = (+job.max || 45) * 1000, start = Date.now();
    let lastY = -1, sameSince = Date.now(), lastHover = Date.now(), bottomHits = 0;
    while (Date.now() - start < cap) {
      await page.mouse.wheel(0, 80);
      await sleep(100);
      if ((Date.now() - start) % 1000 < 110) {
        const s = await page.evaluate(() => ({ y: Math.round(scrollY || document.scrollingElement?.scrollTop || 0), docH: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0), vh: innerHeight })).catch(() => null);
        if (s) {
          if (s.y !== lastY) { lastY = s.y; sameSince = Date.now(); }
          if (s.docH - (s.y + s.vh) < 4 && s.docH > s.vh * 1.2) { if (++bottomHits >= 2) { bottom = true; break; } } else bottomHits = 0;
          if (Date.now() - sameSince > 3500 && s.y === 0 && !virtualScroll) virtualScroll = true; // scroll is not native (canvas or transform scroller): run to the cap
          if (Date.now() - sameSince > 6000 && s.y > 0) { bottom = true; break; } // stuck at a non-zero position: treat as the end
        }
      }
      if (job.hoverCards && Date.now() - lastHover > 4000) {
        lastHover = Date.now();
        const box = await page.evaluate(() => {
          const el = document.elementFromPoint(innerWidth / 2, innerHeight * 0.55);
          const a = el && el.closest('a,button,[role=link]');
          if (!a) return null;
          const r = a.getBoundingClientRect();
          return r.width > 80 && r.height > 40 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
        }).catch(() => null);
        if (box) { await page.mouse.move(box.x, box.y, { steps: 8 }); await sleep(1300); marks.hovers = (marks.hovers || 0) + 1; }
      }
    }
    marks.scrollEnd = at();
    await sleep(2500);
    await sweep(page, W, H, 0.4, 0.8, 30);
    marks.endSweep = at();
  }
  if (job.menu) {
    await page.keyboard.press('Home').catch(() => {});
    for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, -1200); await sleep(40); }
    await sleep(1800);
    let name = await clickByName(page, /^\W*(menu|open menu|open navigation|navigation|toggle (menu|navigation)|nav)\W*$/i);
    if (!name) {
      const loc = page.locator('[aria-label*="menu" i], [class*="burger" i], [class*="hamburger" i], [class*="menu-toggle" i], [class*="menu-button" i], [class*="menuButton" i]').first();
      if (await loc.isVisible().catch(() => false)) { await loc.click({ timeout: 2000 }).catch(() => {}); name = 'selector'; }
    }
    if (name) {
      marks.menuOpen = { t: at(), name };
      await sleep(2600);
      for (let i = 0; i <= 24; i++) { await page.mouse.move(W * 0.3 + i * 12, H * (0.25 + 0.5 * (i / 24))); await sleep(60); }
      await sleep(800);
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(600);
      const closed = await clickByName(page, /^\W*(close|close menu|menu|×|x)\W*$/i, 1500);
      marks.menuClose = { t: at(), name: closed || 'escape' };
      await sleep(1800);
    } else marks.menuOpen = null;
  }
  if (job.route) {
    const re = new RegExp(job.route, 'i');
    const href = await page.evaluate((src) => {
      const re = new RegExp(src, 'i');
      const a = [...document.querySelectorAll('a[href]')].find((x) => { const r = x.getBoundingClientRect(); return re.test(x.getAttribute('href')) && r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight; });
      return a ? a.getAttribute('href') : null;
    }, re.source).catch(() => null);
    if (href) {
      const link = page.locator(`a[href="${href.replace(/"/g, '\\"')}"]`).first();
      await link.hover({ timeout: 1500 }).catch(() => {});
      await sleep(500);
      marks.route = { t: at(), href };
      await link.click({ timeout: 2500 }).catch(() => {});
      await sleep(4500);
      marks.routeEnd = at();
    } else marks.route = null;
  }
  let stack = {};
  try { stack = await page.evaluate(STACK); } catch (e) { errors.push('stack: ' + String(e).slice(0, 120)); }
  finalUrl = page.url();
  sampling = false;
  await sampler;
  const video = page.video();
  await ctx.close();
  await browser.close();
  const raw = path.join(dir, 'raw.webm');
  fs.renameSync(await video.path(), raw);
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-i', raw, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', path.join(dir, 'video.mp4')]);
  fs.rmSync(raw);
  const dur = +execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(dir, 'video.mp4')]).toString().trim();
  // contact sheet: a frame every 2 s, 6 columns, each labelled with its second
  const n = Math.max(1, Math.floor(dur / 2));
  const rows = Math.ceil(n / 6);
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-i', path.join(dir, 'video.mp4'), '-vf',
    `fps=1/2,scale=320:-2,drawtext=fontfile=/System/Library/Fonts/Menlo.ttc:text='%{eif\\:n*2\\:d}s':x=6:y=6:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4,tile=6x${rows}:padding=4:color=white`,
    '-frames:v', '1', '-q:v', '4', path.join(dir, 'sheet.jpg')]);
  const lines = [];
  for (let k = 0; k < n; k++) {
    const t = k * 2;
    const s = timeline.reduce((best, x) => (Math.abs(x.t - t) < Math.abs((best?.t ?? 1e9) - t) ? x : best), null);
    lines.push(`${String(t).padStart(3)}s  y=${s ? s.y : '?'}  ${s && s.head.length ? '"' + s.head.join('" | "') + '"' : '-'}  ${s && s.sec ? '[' + s.sec + ']' : ''}${s && s.canvas ? ' canvas' : ''}${s && s.video ? ' video' : ''}`);
  }
  fs.writeFileSync(path.join(dir, 'sheet.txt'), `# ${job.url}\n# tile = 2 s; read left to right, 6 per row\n` + lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(timeline));
  fs.writeFileSync(path.join(dir, 'net.json'), JSON.stringify(net, null, 1));
  fs.writeFileSync(path.join(dir, 'stack.json'), JSON.stringify(stack, null, 1));
  const meta = { id: job.id, url: job.url, finalUrl, httpStatus, status, title: stack.title || null, duration: dur, viewport: `${W}x${H}`, marks, bottom, virtualScroll, errors: errors.slice(0, 12), job, recordedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
  fs.writeFileSync(path.join(dir, 'done.json'), JSON.stringify({ ok: true, duration: dur }));
  return meta;
}

function loadJob(id) { return JSON.parse(fs.readFileSync(path.join(Q, `${id}.json`), 'utf8')); }

let netPauseUntil = 0;
async function netOk() {
  try { const r = await fetch('https://www.google.com/generate_204', { signal: AbortSignal.timeout(8000) }); return r.status === 204; } catch { return false; }
}
// a recording made while the network was down or crawling is useless: retry it later (up to 3 times)
function requeueForNet(job, why) {
  const n = (job.netRetries || 0) + 1;
  if (n > 3) return false;
  const dir = path.join(V5, 'rec', job.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(path.join(Q, `${job.id}.json`), JSON.stringify({ ...job, netRetries: n }, null, 1));
  netPauseUntil = Date.now() + 60000;
  log(`NETRETRY ${job.id} #${n} (${why}); pausing new jobs 60 s`);
  return true;
}

async function runJob(job) {
  try {
    const m = await record(job);
    let content = false;
    try {
      const tl = JSON.parse(fs.readFileSync(path.join(V5, 'rec', job.id, 'timeline.json'), 'utf8'));
      content = tl.some((x) => (x.head && x.head.length) || x.canvas || x.video);
    } catch {}
    const bad = String(m.finalUrl || '').startsWith('chrome-error') ? 'chrome error page'
      : !content ? 'no content ever appeared' : null;
    if (bad && requeueForNet(job, bad)) return;
    if (bad) m.status = 'net-slow';
    if (bad) fs.writeFileSync(path.join(V5, 'rec', job.id, 'meta.json'), JSON.stringify(m, null, 1));
    fs.renameSync(path.join(Q, `${job.id}.json`), path.join(Q, 'done', `${job.id}.json`));
    log(`done ${job.id} ${m.duration.toFixed(1)}s status=${m.status} http=${m.httpStatus} bottom=${m.bottom} virtual=${m.virtualScroll}`);
  } catch (e) {
    if (/Timeout|ERR_|net::|ECONN|ENOTFOUND|EAI_AGAIN/.test(String(e)) && requeueForNet(job, String(e).slice(0, 80))) return;
    const dir = path.join(V5, 'rec', job.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'failed.json'), JSON.stringify({ error: String(e).slice(0, 500), job }, null, 1));
    try { fs.renameSync(path.join(Q, `${job.id}.json`), path.join(Q, 'failed', `${job.id}.json`)); } catch {}
    log(`FAIL ${job.id} ${String(e).slice(0, 200)}`);
  }
}

function log(s) {
  const line = `${new Date().toISOString().slice(11, 19)} ${s}`;
  console.log(line);
  fs.appendFileSync(path.join(V5, 'logs', 'recq.log'), line + '\n');
}

fs.mkdirSync(path.join(Q, 'done'), { recursive: true });
fs.mkdirSync(path.join(Q, 'failed'), { recursive: true });

if (cmd === 'submit') {
  const [id, url] = rest;
  if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(id || '') || !/^https?:\/\//.test(url || '')) { console.error('usage: submit <id a-z0-9-> <http url> [flags]'); process.exit(2); }
  const job = { id, url, menu: has('--menu'), hoverCards: has('--hover-cards'), route: flag('--route'), max: +flag('--max', 45), noScroll: has('--no-scroll'), wait: +flag('--wait', 0), mobile: has('--mobile'), submittedAt: new Date().toISOString() };
  if (fs.existsSync(path.join(V5, 'rec', id, 'done.json'))) { console.log(`already recorded: rec/${id}/`); process.exit(0); }
  fs.writeFileSync(path.join(Q, `${id}.json.part`), JSON.stringify(job, null, 1));
  fs.renameSync(path.join(Q, `${id}.json.part`), path.join(Q, `${id}.json`));
  console.log(`queued ${id} -> wait for rec/${id}/done.json (or rec/${id}/failed.json)`);
} else if (cmd === 'one') {
  await runJob(loadJob(rest[0]));
} else if (cmd === 'daemon') {
  const conc = +flag('--conc', 3);
  const running = new Set();
  log(`daemon up, concurrency ${conc}`);
  let wasDown = false;
  for (;;) {
    if (Date.now() < netPauseUntil) { await sleep(3000); continue; }
    if (running.size < conc && !(await netOk())) {
      if (!wasDown) log('network down: holding new jobs until it is back');
      wasDown = true; await sleep(15000); continue;
    }
    if (wasDown) { log('network back'); wasDown = false; }
    const ids = fs.readdirSync(Q).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((id) => !running.has(id)).sort();
    for (const id of ids) {
      if (running.size >= conc) break;
      let job; try { job = loadJob(id); } catch { continue; }
      running.add(id);
      log(`start ${id} ${job.url}`);
      runJob(job).finally(() => running.delete(id));
    }
    await sleep(3000);
  }
} else if (cmd === 'status') {
  const count = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.json')).length;
  console.log(JSON.stringify({ queued: count(Q), done: count(path.join(Q, 'done')), failed: count(path.join(Q, 'failed')) }));
} else {
  console.error('commands: submit | one | daemon | status');
  process.exit(2);
}
