#!/usr/bin/env node
// Claude Wrapped: reads your local Claude Code history and builds a
// Wrapped-style story page. Everything stays on this computer.
//
//   node wrapped.mjs [--year 2026] [--name Alex] [--chat <claude.ai export .zip or folder>] [--out <dir>] [--no-open]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { scanChatExport } from './chat-export.mjs';
import { scanOtherTools, TOOLS, CONFIG, promptHumano } from './outras-ias.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const CHAT = (v => (v && v !== true ? String(v) : null))(arg('chat', null));
const OUT_DIR = path.resolve(String(arg('out', path.join(os.homedir(), 'ai-wrapped'))));
// AI Wrapped: CLAUDE_CONFIG_DIR aceita várias pastas separadas por vírgula (uma por conta/perfil).
const CLAUDE_DIRS = (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')).split(',').map(s => s.trim()).filter(Boolean);
const CLAUDE_DIR = CLAUDE_DIRS[0];
const USAGE = (v => (v && v !== true ? String(v) : null))(arg('usage', null));          // JSON do `ccusage daily --json --by-agent`
const CLAUDE_MEM = (v => (v && v !== true ? String(v) : null))(arg('claude-mem', null));  // banco do claude-mem (prompts antigos)
const SO_CLAUDE = argv.includes('--so-claude');
const lista = v => (v && v !== true ? String(v).split(',').map(x => x.trim()).filter(Boolean) : []);
const USAGE_SERVIDOR = lista(arg('usage-servidor', null));      // ccusage rodado em outra máquina (ex.: um servidor)
const USAGE_EXTRA = lista(arg('usage-extra', null));            // ccusage de perfis extras desta máquina (ex.: codex2)
const HORAS_REMOTAS = lista(arg('horas-remotas', null));        // saída do remoto-horas.mjs (minutos de agentes em outra máquina)
const CLAUDE_SESSOES = (v => (v && v !== true ? String(v) : null))(arg('claude-sessoes', null)); // `ccusage claude session --json` da pasta principal
const CLAUDE_PRINCIPAL = (v => (v && v !== true ? String(v) : null))(arg('claude-principal', null)); // ccusage só da pasta principal do Claude (régua da estimativa)
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

// ---------- find transcripts ----------
const projectsDir = path.join(CLAUDE_DIR, 'projects');
const projectsDirs = CLAUDE_DIRS.map(d => path.join(d, 'projects')).filter(d => fs.existsSync(d));
if (!projectsDirs.length && !CHAT) {
  log(`No Claude Code history found at ${projectsDir}. Run some Claude Code sessions first, or pass --chat <your claude.ai export zip>.`);
  process.exit(2);
}
function walk(dir, out) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl')) {
      try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() >= YEAR) out.push({ p, size: st.size }); } catch {}
    }
  }
  return out;
}
const groups = [];
for (const pd of projectsDirs) for (const d of fs.readdirSync(pd, { withFileTypes: true })) {
  if (!d.isDirectory()) continue;
  const files = walk(path.join(pd, d.name), []);
  if (files.length) groups.push({ files, size: files.reduce((a, f) => a + f.size, 0) });
}
const totalFiles = groups.reduce((a, g) => a + g.files.length, 0);
const totalBytes = groups.reduce((a, g) => a + g.size, 0);
if (totalFiles) log(`Claude Wrapped ${YEAR}: reading ${totalFiles} session files (${(totalBytes / 1e9).toFixed(2)} GB) from ${projectsDirs.length} pasta(s): ${projectsDirs.join(', ')}`);
const noHistory = () => {
  log(`\nNo Claude Code sessions from ${YEAR} were found on this computer, so there's nothing to wrap yet.`);
  log(`Use Claude Code for a few days and run this again. Older years: add --year ${YEAR - 1}. Claude app user? Export your data from claude.ai (Settings > Privacy > Export data) and add --chat <the zip>.`);
  process.exit(2);
};
if (!totalFiles && !CHAT) noHistory();

// ---------- scan in parallel (one project folder never splits across workers) ----------
const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, groups.length));
const buckets = Array.from({ length: nWorkers }, () => ({ files: [], size: 0 }));
groups.sort((a, b) => b.size - a.size);
for (const g of groups) { const b = buckets.reduce((m, x) => (x.size < m.size ? x : m)); b.files.push(...g.files.map(f => f.p)); b.size += g.size; }

const t0 = Date.now();
let doneFiles = 0, lastPct = 0;
const wall = new Uint8Array(367 * 1440);
const parts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
  const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year: YEAR } });
  w.on('message', m => {
    if (m.progress) {
      doneFiles++;
      const pct = Math.floor((doneFiles / totalFiles) * 10) * 10;
      if (pct > lastPct) { lastPct = pct; log(`  ${pct}%`); }
    } else if (m.done) { for (let i = 0; i < wall.length; i++) wall[i] |= m.minuteMap[i]; resolve(m.done); }
  });
  w.on('error', reject);
})));
if (totalFiles) log(`  scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---------- merge ----------
function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else { const t = (acc[k][kk] ||= {}); for (const [a, b] of Object.entries(vv)) t[a] = (t[a] || 0) + b; }
      }
    }
  }
  return acc;
}
const A = parts.reduce(mergeAgg, {});
A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {};

// ---------- older activity Claude Code keeps outside transcripts ----------
// history.jsonl (typed prompts) and stats-cache.json (/stats daily totals) often reach further back.
const pad = n => (n < 10 ? '0' + n : '' + n);
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const transcriptDays = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
let extraDays = 0, extraPrompts = 0;
const BUILTIN = new Set(['/clear', '/compact', '/model', '/config', '/help', '/resume', '/login', '/logout', '/cost', '/status', '/usage', '/exit', '/quit', '/init', '/memory', '/permissions', '/doctor', '/review', '/agents', '/mcp', '/hooks', '/ide', '/vim', '/terminal-setup', '/upgrade', '/bug', '/add-dir', '/export', '/rewind', '/context', '/output-style', '/statusline', '/stats', '/insights', '/goal', '/loop', '/sandbox', '/btw', '/copy', '/skills', '/remote-control', '/install-github-app', '/fast', '/rename', '/plugin', '/theme', '/feedback', '/release-notes', '/security-review', '/pr-comments', '/privacy-settings', '/effort', '/tasks', '/todos', '/rate-limit-options', '/extra-usage', '/passes', '/mobile', '/chrome', '/terminal', '/keybindings', '/privacy', '/plan', '/approve', '/model-picker']);
try {
  const lines = [];
  for (const d of CLAUDE_DIRS) { try { lines.push(...fs.readFileSync(path.join(d, 'history.jsonl'), 'utf8').split('\n')); } catch {} }
  // Prompts antigos guardados pelo plugin claude-mem (quando o history.jsonl foi zerado).
  if (CLAUDE_MEM && fs.existsSync(CLAUDE_MEM)) {
    try {
      const tmp = path.join(os.tmpdir(), `ai-wrapped-mem-${process.pid}.db`); fs.copyFileSync(CLAUDE_MEM, tmp);
      const out = execSync(`sqlite3 -json "${tmp}" "select p.prompt_text as display, p.created_at_epoch as timestamp, s.project as project from user_prompts p left join sessions s on s.session_id = p.session_id "`, { maxBuffer: 1 << 28 }).toString();
      fs.unlinkSync(tmp);
      const ign = new Set((CONFIG.ignorarPrompts || []).map(t => t.trim()));
      for (const o of JSON.parse(out || '[]')) if (!ign.has(String(o.display || '').trim())) lines.push(JSON.stringify(o));
    } catch (e) { log(`  claude-mem: não li (${e.message})`); }
  }
  const vistos = new Set();
  for (const l of lines) {
    if (!l) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const chave = o.timestamp + '|' + o.display; if (vistos.has(chave)) continue; vistos.add(chave);
    const d = new Date(o.timestamp);
    if (d.getFullYear() !== YEAR) continue;
    const k = dayKey(d);
    if (transcriptDays.has(k)) continue;
    const t = String(o.display || '').trim();
    if (!t) continue;
    const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    dd.prompts++; A.prompts++; extraPrompts++;
    { const m = t.match(/^\/([A-Za-z0-9:_-]+)/); if (m && !BUILTIN.has('/' + m[1])) (A.slashHist ||= {})[m[1]] = ((A.slashHist || {})[m[1]] || 0) + 1; }
    A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
    if (!A.firstPrompt || d.getTime() < A.firstPrompt.ts) A.firstPrompt = { ts: d.getTime(), text: t.replace(/\s+/g, ' ').slice(0, 160), project: o.project ? path.basename(o.project) : null };
  }
} catch {}
try {
  const sc = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'stats-cache.json'), 'utf8'));
  for (const a of sc.dailyActivity || []) {
    if (!a.date?.startsWith(String(YEAR)) || transcriptDays.has(a.date)) continue;
    const dd = (A.days[a.date] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    if (!dd.sessions && a.sessionCount) { dd.sessions = a.sessionCount; A.extraSessions = (A.extraSessions || 0) + a.sessionCount; }
    if (!dd.msgs && a.messageCount) dd.msgs = Math.round(a.messageCount / 2);
  }
} catch {}
for (const k of Object.keys(A.days)) if (!transcriptDays.has(k)) extraDays++;
// Claude Code coverage, before chats fill in the rest of the year.
const codeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();

// ---------- claude.ai chat export (optional) ----------
let chat = null;
if (CHAT) {
  try {
    const t1 = Date.now();
    const r = scanChatExport(CHAT, YEAR);
    if (!r.chat.conversations) {
      // The file was read but nothing in it was usable: say why instead of building an empty chat slide.
      const sn = r.seen, yrs = Object.keys(sn.years).sort().reverse();
      if (!sn.conversations) log(`\nThe chat export has no conversations in it.`);
      else if (!sn.inYear && yrs.length) log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats, but none from ${YEAR}. It has chats from ${yrs.join(', ')}. Try --year ${yrs[0]}.`);
      else {
        log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats and ${sn.messages.toLocaleString()} messages, but none could be read as your prompts. The export format may have changed.`);
        log(`  chat fields: ${(sn.convKeys || []).join(', ') || 'none'}`);
        log(`  message fields: ${(sn.msgKeys || []).join(', ') || 'none'}`);
      }
      throw new Error('nothing to add from it');
    }
    mergeAgg(A, r.agg);
    for (let i = 0; i < wall.length; i++) wall[i] |= r.minuteMap[i];
    chat = r.chat;
    log(`  chat export: ${chat.conversations.toLocaleString()} chats from ${YEAR} read in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  } catch (e) {
    log(`\nCouldn't read the chat export: ${e.message}`);
    if (!totalFiles) process.exit(2);
    log('Continuing with your Claude Code history only.');
  }
}
if (!A.prompts) noHistory();

// ---------- models & value ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function prettyModel(id) {
  const s = id.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
  let m = s.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (m) return { family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}` };
  m = s.match(/^(\d+)(?:-(\d))?-(opus|sonnet|haiku)/);
  if (m) return { family: m[3], ver: Number(m[1] + '.' + (m[2] || 0)), name: `${cap(m[3])} ${m[1]}${m[2] ? '.' + m[2] : ''}` };
  return { family: 'other', ver: 0, name: id };
}
// USD per million tokens: [input, output, cache read]. Cache writes are billed at 1.25x input.
function price(family, v) {
  switch (family) {
    case 'fable': case 'mythos': return v >= 5.2 ? [8, 40, 0.2] : v >= 5.1 ? [10, 50, 0.25] : [10, 50, 1];
    case 'opus': return v >= 5.5 ? [4, 20, 0.2] : v >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return v >= 5.5 ? [2, 10, 0.1] : v >= 5 ? [2, 10, 0.2] : [3, 15, 0.3];
    case 'haiku': return v >= 5.5 ? [0.1, 0.5, 0.01] : v >= 4.5 ? [1, 5, 0.1] : v >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03];
    default: return [3, 15, 0.3];
  }
}
const modelRows = {};
let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0; // AI Wrapped: o ccusage substitui, se --usage vier
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const [pi, po, pr] = price(pm.family, pm.ver);
  const cost = (m.input * pi + m.output * po + m.cacheRead * pr + m.cacheWrite * pi * 1.25) / 1e6;
  usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead; tokCW += m.cacheWrite;
  const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs; r.tokens += m.input + m.output + m.cacheRead + m.cacheWrite; r.output += m.output; r.usd += cost;
}
const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows).sort((a, b) => b.msgs - a.msgs)
  .map(r => ({ ...r, share: r.msgs / totalMsgs, usd: Math.round(r.usd) }));

// ---------- AI Wrapped: todas as outras IAs (horas) + ccusage (custo, tokens, modelos) ----------
let ais = null; let ais_remoto = null;
const WALL_LEN = wall.length;
const voceMap = new Uint8Array(WALL_LEN);
if (!SO_CLAUDE) {
  const t2 = Date.now();
  log('Lendo as outras IAs…');
  const r = await scanOtherTools({ year: YEAR, claudeDirs: CLAUDE_DIRS, claudeMemDb: CLAUDE_MEM, log });
  const Y0x = new Date(YEAR, 0, 1).getTime();
  const porFerramenta = {};
  for (const [k, m] of Object.entries(r.maps)) {
    const [tool, auto] = k.split('|');
    const f = (porFerramenta[tool] ||= { key: tool, ...TOOLS[tool], voceMin: 0, agenteMin: 0, map: new Uint8Array(WALL_LEN) });
    for (let i = 0; i < WALL_LEN; i++) if (m[i]) { wall[i] = 1; f.map[i] = 1; if (auto === '0') { voceMap[i] = 1; f.voceMin++; } else f.agenteMin++; }
  }
  // Horas de outra máquina (servidor): tudo conta como agente trabalhando sozinho.
  ais_remoto = { horas: 0, porTool: {} };
  for (const f of HORAS_REMOTAS) {
    const rr = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const [k, ranges] of Object.entries(rr.maps || {})) {
      const tool = k.split('|')[0];
      const fT = (porFerramenta[tool] ||= { key: tool, ...TOOLS[tool], voceMin: 0, agenteMin: 0, map: new Uint8Array(WALL_LEN) });
      for (const [a, b] of ranges) for (let i = a; i <= b && i < WALL_LEN; i++) { if (!fT.map[i] || voceMap[i] === 0) { if (!fT.map[i]) fT.agenteMin++; } wall[i] = 1; fT.map[i] = 1; }
    }
    for (const [t, x] of Object.entries(rr.stats || {})) { const s0 = (r.stats[t] ||= { sessions: 0, autoSessions: 0, prompts: 0, days: new Set() }); s0.sessions += x.sessions; s0.autoSessions += x.sessions; for (const d of x.days || []) s0.days.add(d); }
  }
  // Dias ativos: qualquer IA com minuto ativo no dia.
  for (let i = 0; i < WALL_LEN; i++) if (wall[i]) {
    const k = dayKey(new Date(Y0x + i * 60000));
    const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, other: true });
    if (!dd.prompts && !dd.msgs) dd.msgs = 1;
  }
  const outrosPrompts = Object.entries(r.stats).filter(([t]) => t !== 'claude').reduce((a, [, x]) => a + x.prompts, 0);
  ais = { tools: [], months: [], outrosPrompts, longest: r.longest, projetos: r.projetos, scanSec: Math.round((Date.now() - t2) / 1000) };
  for (const [tool, f] of Object.entries(porFerramenta)) {
    let tot = 0; for (let i = 0; i < WALL_LEN; i++) tot += f.map[i];
    const s2 = r.stats[tool] || { sessions: 0, prompts: 0, days: new Set(), autoSessions: 0 };
    ais.tools.push({ key: tool, name: f.name, color: f.color, hours: Math.round(tot / 60), voceHours: Math.round(f.voceMin / 60), agenteHours: Math.round(f.agenteMin / 60),
      sessions: s2.sessions, autoSessions: s2.autoSessions, prompts: s2.prompts, days: s2.days.size, usd: 0, tokens: 0, models: [] });
    f.monthMin = new Array(12).fill(0);
    for (let i = 0; i < WALL_LEN; i++) if (f.map[i]) { const mo = new Date(Y0x + i * 60000).getMonth(); if (new Date(Y0x + i * 60000).getFullYear() === YEAR) f.monthMin[mo]++; }
  }
  for (let mo = 0; mo < 12; mo++) {
    const row = { m: mo, hours: {} };
    for (const [tool, f] of Object.entries(porFerramenta)) if (f.monthMin[mo]) row.hours[tool] = Math.round(f.monthMin[mo] / 60);
    ais.months.push(row);
  }
  log(`  outras IAs lidas em ${ais.scanSec}s`);
}

// ---------- days, streaks, time ----------
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, run = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const d = new Date(k + 'T12:00:00');
  run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
  if (run > longest) { longest = run; longestEnd = k; }
  prev = d;
}
const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0); // Claude-time, parallel sessions add up
let wallMinutes = 0; const wallByDay = {};
const Y0 = new Date(YEAR, 0, 1).getTime();
for (let i = 0; i < wall.length; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
let tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
let voceMinutes = 0; for (let i = 0; i < WALL_LEN; i++) voceMinutes += voceMap[i];
// Custo, tokens e modelos de TODAS as IAs, pelo ccusage (preço de API; teto inferior: o que foi apagado não conta).
let usage = null;
if (USAGE) {
  const AG = { claude: 'claude', codex: 'codex', opencode: 'opencode', grok: 'grok', antigravity: 'antigravity', gemini: 'antigravity', hermes: 'hermes', openclaw: 'openclaw', dsh: 'dsh', pi: 'pi' };
  // Lê um arquivo do ccusage (relatório unificado com --by-agent, ou o relatório só do Codex) e devolve linhas {dia, agent, model, in, out, cr, cw, cost}.
  const linhasUso = (f, agentePadrao) => {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8')); const out = [];
    for (const d of (raw.daily || [])) {
      const dia = String(d.period || d.date); if (!dia.startsWith(String(YEAR))) continue;
      if (d.agents) { for (const a of d.agents) for (const mb of (a.modelBreakdowns || [])) out.push({ dia, agent: a.agent, model: mb.modelName, in: mb.inputTokens || 0, out: mb.outputTokens || 0, cr: mb.cacheReadTokens || 0, cw: mb.cacheCreationTokens || 0, cost: mb.cost || 0 }); }
      else if (d.models) { const tot = Object.values(d.models).reduce((x, m) => x + (m.totalTokens || 0), 0) || 1;
        for (const [nm, m] of Object.entries(d.models)) out.push({ dia, agent: agentePadrao, model: nm, in: m.inputTokens || 0, out: m.outputTokens || 0, cr: m.cacheReadTokens || 0, cw: m.cacheCreationTokens || 0, cost: (d.costUSD || 0) * (m.totalTokens || 0) / tot }); }
      else if (d.modelBreakdowns) { for (const mb of d.modelBreakdowns) out.push({ dia, agent: agentePadrao, model: mb.modelName, in: mb.inputTokens || 0, out: mb.outputTokens || 0, cr: mb.cacheReadTokens || 0, cw: mb.cacheCreationTokens || 0, cost: mb.cost || 0 }); }
    }
    return { out, unpriced: raw.totals?.unpricedModels || [] };
  };
  const fontes = [];
  const um = linhasUso(USAGE, 'claude'); fontes.push(...um.out.map(x => ({ ...x, origem: 'mac' })));
  for (const f of USAGE_EXTRA) fontes.push(...linhasUso(f, /codex/i.test(f) ? 'codex' : 'claude').out.map(x => ({ ...x, origem: 'mac' })));
  for (const f of USAGE_SERVIDOR) fontes.push(...linhasUso(f, /codex/i.test(f) ? 'codex' : 'claude').out.map(x => ({ ...x, origem: 'servidor' })));

  // Modelos sem preço: estima pelo preço que o próprio ccusage aplica ao mesmo modelo em outra ferramenta
  // (mínimos quadrados sobre as linhas com custo), ou por uma tabela de referência declarada abaixo.
  const base = m => m.replace(/^\[[^\]]+\]\s*/, '').replace(/-(1017-)?uncensored$/, '').replace(/-free$/, '').replace(/-flash-\d+$/, '-flash');
  const REF = { // US$ por milhão: entrada, saída, leitura de cache, escrita de cache (referência quando não há dado)
    'deepseek-v4.1-flash': [0.27, 1.10, 0.07, 0.27], 'deepseek-v4-1-flash': [0.27, 1.10, 0.07, 0.27],
    'gemini-4-hydrogen-tiered-high': [2, 12, 0.2, 2], 'big-pickle': [0.6, 2.2, 0.11, 0.6],
  };
  const precoAprendido = {};
  const resolver = (A4, y) => { // 4x4 Gauss com pivô, colunas zeradas viram 0
    const n = 4, M = A4.map((r, i) => [...r, y[i]]);
    for (let c = 0; c < n; c++) { let pv = c; for (let r2 = c + 1; r2 < n; r2++) if (Math.abs(M[r2][c]) > Math.abs(M[pv][c])) pv = r2; [M[c], M[pv]] = [M[pv], M[c]]; if (Math.abs(M[c][c]) < 1e-9) continue; for (let r2 = 0; r2 < n; r2++) if (r2 !== c) { const f = M[r2][c] / M[c][c]; for (let k = c; k <= n; k++) M[r2][k] -= f * M[c][k]; } }
    return M.map((r, i) => Math.abs(r[i]) < 1e-9 ? 0 : r[n] / r[i]);
  };
  const porBase = {};
  for (const x of fontes) if (x.cost > 0) (porBase[base(x.model)] ||= []).push(x);
  for (const [bm, xs] of Object.entries(porBase)) {
    const A4 = [[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]], y = [0,0,0,0];
    for (const x of xs) { const v = [x.in, x.out, x.cr, x.cw].map(t => t / 1e6); for (let i = 0; i < 4; i++) { y[i] += v[i] * x.cost; for (let j = 0; j < 4; j++) A4[i][j] += v[i] * v[j]; } }
    const pr = resolver(A4, y);
    const real = xs.reduce((s2, x) => s2 + x.cost, 0), prev = xs.reduce((s2, x) => s2 + (x.in * pr[0] + x.out * pr[1] + x.cr * pr[2] + x.cw * pr[3]) / 1e6, 0);
    // só vale se os 4 preços forem plausíveis e reproduzirem o custo real do ccusage (±15%)
    if (pr.every(v => v >= 0 && v <= 300) && pr.some(v => v > 0) && real > 0 && Math.abs(prev / real - 1) <= 0.15) precoAprendido[bm] = pr;
  }
  let estSemPreco = 0; const semPrecoUsados = {};
  for (const x of fontes) if (!x.cost && (x.in + x.out + x.cr + x.cw) > 0) {
    const bm = base(x.model); const pr = precoAprendido[bm] || REF[bm] || REF[x.model];
    if (!pr) continue;
    const c = (x.in * pr[0] + x.out * pr[1] + x.cr * pr[2] + x.cw * pr[3]) / 1e6;
    x.cost = c; x.estimado = true; estSemPreco += c; semPrecoUsados[x.model] = precoAprendido[bm] ? 'preço do ' + bm + ' no ccusage' : 'tabela de referência';
  }

  const porTool = {}, porModelo = {}; let tIn = 0, tOut = 0, tCR = 0, tCW = 0, custo = 0, custoServidor = 0;
  const dias = new Set();
  for (const x of fontes) {
    let tool = AG[x.agent] || x.agent;
    if (/^muse/i.test(x.model)) tool = 'muse'; else if (/^glm/i.test(x.model)) tool = 'glm';
    const tk = x.in + x.out + x.cr + x.cw;
    const t = (porTool[tool] ||= { usd: 0, tokens: 0, models: {} }); t.usd += x.cost; t.tokens += tk; t.models[x.model] = (t.models[x.model] || 0) + x.cost;
    const nm0 = x.model.replace(/^\[[^\]]+\]\s*/, '');
    const pm = /^claude-/.test(nm0) ? prettyModel(nm0).name : nm0.replace(/^gpt-/i, 'GPT-').replace(/^grok-/i, 'Grok ').replace(/^gemini-/i, 'Gemini ').replace(/-([a-z][a-z]+)$/i, (_, w) => ' ' + w[0].toUpperCase() + w.slice(1));
    const m = (porModelo[pm] ||= { name: pm, tool, usd: 0, tokens: 0, msgs: 0 }); m.usd += x.cost; m.tokens += tk; m.msgs += tk;
    custo += x.cost; if (x.origem === 'servidor') custoServidor += x.cost; tIn += x.in; tOut += x.out; tCR += x.cr; tCW += x.cw; if (x.cost > 0) dias.add(x.dia);
  }

  // Claude apagado: só nos DIAS em que você digitou prompts (history.jsonl / claude-mem) e o ccusage não achou
  // nenhum custo de Claude nesta máquina (nenhuma pasta). Esses dias tiveram as conversas apagadas.
  // Régua: mediana do custo por prompt digitado, dia a dia, nos últimos 30 dias da pasta principal.
  // Cada dia estimado tem teto: o percentil 90 do custo diário da janela.
  let estClaude = 0, regua = null; const estClaudeMes = {};
  if (CLAUDE_PRINCIPAL && fs.existsSync(CLAUDE_PRINCIPAL)) {
    const cp = linhasUso(CLAUDE_PRINCIPAL, 'claude').out;
    const custoDia = {}; for (const x of cp) custoDia[x.dia] = (custoDia[x.dia] || 0) + x.cost;
    const claudeMacDia = {}; for (const x of fontes) if (x.origem === 'mac' && (AG[x.agent] || x.agent) === 'claude') claudeMacDia[x.dia] = (claudeMacDia[x.dia] || 0) + x.cost;
    const promptsPrincipal = {}, promptsTodos = {}, promptsSessao = {}; const vistosP = new Set(), contP = {};
    const addP = (ts, txt, grupo, principal) => {
      const d = new Date(ts); if (!(ts > 0) || d.getFullYear() !== YEAR) return;
      const k = ts + '|' + txt; if (vistosP.has(k)) return; vistosP.add(k);
      const dk = dayKey(d); const c = (contP[grupo + '|' + dk] ||= {});
      if (!promptHumano(txt, c)) return; // mesmo filtro das horas: prompt de máquina e texto repetido não contam
      promptsTodos[dk] = (promptsTodos[dk] || 0) + 1; if (principal) { promptsPrincipal[dk] = (promptsPrincipal[dk] || 0) + 1; promptsSessao[grupo] = (promptsSessao[grupo] || 0) + 1; }
    };
    try { for (const l of fs.readFileSync(path.join(CLAUDE_DIRS[0], 'history.jsonl'), 'utf8').split('\n')) { try { const o = JSON.parse(l); addP(Number(o.timestamp), o.display, o.sessionId || o.project || 'h', true); } catch {} } } catch {}
    if (CLAUDE_MEM && fs.existsSync(CLAUDE_MEM)) {
      try { const tmp = path.join(os.tmpdir(), `ai-wrapped-mem2-${process.pid}.db`); fs.copyFileSync(CLAUDE_MEM, tmp);
        for (const o of JSON.parse(execSync(`sqlite3 -json "${tmp}" "select prompt_text as t, created_at_epoch as e from user_prompts"`, { maxBuffer: 1 << 28 }).toString() || '[]')) addP(Number(o.e), o.t, 'mem', false);
        fs.rmSync(tmp, { force: true }); } catch {}
    }
    const hoje = new Date(); const janela = [];
    for (let i = 1; i <= 30; i++) janela.push(dayKey(new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - i)));
    const diasBons = janela.filter(k => (promptsPrincipal[k] || 0) >= 5 && (custoDia[k] || 0) > 0);
    const mediana = a => { const b = [...a].sort((x, y) => x - y); return b.length ? (b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2) : 0; };
    // Régua preferida: custo só das sessões em que você digitou (as que aparecem no history.jsonl), dividido
    // pelos prompts delas. Assim `claude -p`, rotinas e loops sem prompt seu não inflam o custo por prompt.
    let porSessao = null;
    if (CLAUDE_SESSOES && fs.existsSync(CLAUDE_SESSOES)) {
      try {
        const ini = janela.at(-1); let c = 0, n = 0;
        for (const x of (j => j.sessions || j.session || [])(JSON.parse(fs.readFileSync(CLAUDE_SESSOES, 'utf8')))) {
          const sid = String(x.period || x.sessionId || ''); const ult = String(x.metadata?.lastActivity || x.lastActivity || '').slice(0, 10);
          if (!promptsSessao[sid] || !(ult >= ini)) continue;
          c += x.totalCost || 0; n += promptsSessao[sid];
        }
        if (n >= 50 && c > 0) porSessao = { usd: c / n, custo: c, prompts: n };
      } catch {}
    }
    if (diasBons.length >= 7 || porSessao) {
      const porPrompt = porSessao ? porSessao.usd : mediana(diasBons.map(k => custoDia[k] / promptsPrincipal[k]));
      const custos = diasBons.map(k => Math.min(custoDia[k], promptsPrincipal[k] * porPrompt)).sort((a, b) => a - b);
      const teto = custos.length ? custos[Math.min(custos.length - 1, Math.floor(custos.length * 0.9))] : Infinity;
      regua = porSessao ? { usdPorPrompt: porPrompt, fonte: 'sessões com prompt digitado', custo: Math.round(porSessao.custo), prompts: porSessao.prompts, tetoDia: Math.round(teto) }
        : { usdPorPrompt: porPrompt, fonte: 'mediana diária', dias: diasBons.length, custo: Math.round(diasBons.reduce((a, k) => a + custoDia[k], 0)), prompts: diasBons.reduce((a, k) => a + promptsPrincipal[k], 0), tetoDia: Math.round(teto) };
      let diasEst = 0;
      for (const [dk, np] of Object.entries(promptsTodos)) {
        if (janela.includes(dk) || (claudeMacDia[dk] || 0) > 0) continue; // dia com conversa ainda guardada: já está medido
        const est = Math.min(np * porPrompt, teto); if (!(est > 0)) continue;
        estClaudeMes[dk.slice(0, 7)] = (estClaudeMes[dk.slice(0, 7)] || 0) + est; estClaude += est; diasEst++;
      }
      for (const m of Object.keys(estClaudeMes)) estClaudeMes[m] = Math.round(estClaudeMes[m]);
      regua.diasEstimados = diasEst;
      if (estClaude) { const t = (porTool.claude ||= { usd: 0, tokens: 0, models: {} }); t.usd += estClaude; t.estimado = Math.round(estClaude); }
      log(`  Claude apagado: ${diasEst} dias sem conversa guardada × até US$ ${porPrompt.toFixed(2)}/prompt (teto US$ ${Math.round(teto)}/dia, régua: ${regua.fonte}) = US$ ${Math.round(estClaude).toLocaleString()}`);
    }
  }

  usd = custo + estClaude; tokIn = tIn; tokOut = tOut; tokCR = tCR; tokCW = tCW;
  tokenDays = Math.max(dias.size, activeDayKeys.length) || 1;
  const totU = Object.values(porModelo).reduce((a, m) => a + m.usd, 0) || 1;
  const modelosTodos = Object.values(porModelo).sort((a, b) => b.usd - a.usd).map(m => ({ ...m, share: m.usd / totU, usd: Math.round(m.usd) }));
  models.length = 0; models.push(...modelosTodos);
  usage = { unpriced: um.unpriced, days: dias.size, porTool,
    partes: { medidoMac: Math.round(custo - custoServidor - estSemPreco), medidoServidor: Math.round(custoServidor), estimadoSemPreco: Math.round(estSemPreco), estimadoClaudeApagado: Math.round(estClaude) },
    regua, estClaudeMes, semPrecoUsados };
  if (ais) for (const t of ais.tools) { const u = porTool[t.key]; if (u) { t.usd = Math.round(u.usd); t.usdEstimado = u.estimado || 0; t.tokens = u.tokens; t.models = Object.entries(u.models).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n); } }
  if (ais) for (const [tool, u] of Object.entries(porTool)) if (!ais.tools.find(t => t.key === tool)) ais.tools.push({ key: tool, name: TOOLS[tool]?.name || tool, color: TOOLS[tool]?.color || '#888', hours: null, voceHours: 0, agenteHours: 0, sessions: 0, prompts: 0, days: 0, usd: Math.round(u.usd), tokens: u.tokens, models: Object.keys(u.models).slice(0, 3) });
}
if (ais) ais.tools.sort((a, b) => b.hours - a.hours || b.usd - a.usd);
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
const longestSession = sessionsMain.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

// ---------- projects, use cases, tools ----------
const projMap = {};
for (const s of sessionsMain) {
  const name = s.project || 'unknown';
  const p = (projMap[name] ||= { name, minutes: 0, sessions: 0, prompts: 0 });
  p.minutes += s.activeMin; p.sessions++; p.prompts += s.prompts;
}
const projects = Object.values(projMap).filter(p => !/^agent-[0-9a-f]{6,}/i.test(p.name) && !/^tmp|^T$|^private$/.test(p.name)).sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);
const caseMap = {};
for (const s of sessionsMain) { const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

// ---------- percentile (estimate) ----------
// Benchmark: Anthropic's Claude Code cost docs say the average is about $13 per developer per
// active day, under $30 for 90% of users. Modeled as a log-normal with median $8.33, sigma 1.0.
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const perDay = usd / tokenDays;
const topRaw = perDay > 0 ? (1 - phi((Math.log(perDay) - Math.log(8.33)) / 1.0)) * 100 : 100;
const BUCKETS = [0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const topPct = BUCKETS.find(b => topRaw <= b) ?? null;

// ---------- personality ----------
const T = A.tools || {};
const builds = (T.Edit || 0) + (T.Write || 0) + (T.MultiEdit || 0) + (T.NotebookEdit || 0);
const reads = (T.Read || 0) + (T.Grep || 0) + (T.Glob || 0) + (T.WebFetch || 0) + (T.WebSearch || 0) + (T.LS || 0);
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length);
const activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => (caseMap[name]?.prompts || 0) / caseTotal;
const traits = {
  build: builds / Math.max(1, builds + reads),
  night: share(21, 4),
  early: share(5, 10),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 3),
  marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  toolsmith: clamp((((T.Skill || 0) + (T.MCP || 0)) / Math.max(1, toolTotal)) / 0.08 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
  shipper: clamp((A.gitCommits || 0) / activeDaysN / 3),
  research: reads / Math.max(1, builds + reads),
  variety: clamp(projects.length / 25),
  speed: clamp(sessionsN / activeDaysN / 8),
};
const ARCHETYPES = [
  { key: 'architect', name: 'The Architect', score: traits.build * 0.6 + traits.marathon * 0.4, colors: ['#FF6B35', '#FFD23F'],
    tagline: 'Você veio construir, e construiu muito.', desc: 'A maior parte do seu tempo com IA virou coisa feita: arquivos novos, edições grandes, sistemas inteiros. Você pensa na planta e deixa a IA assentar os tijolos.' },
  { key: 'owl', name: 'The Night Owl', score: traits.night * 1.6, colors: ['#5B2EFF', '#00E5FF'],
    tagline: 'Suas melhores ideias aparecem de noite.', desc: 'Boa parte dos seus prompts chegou depois das 21h. Enquanto todo mundo dormia, você e as IAs entregavam.' },
  { key: 'lark', name: 'The Early Bird', score: traits.early * 1.4, colors: ['#FFB703', '#FF5D8F'],
    tagline: 'Café, depois IA.', desc: 'Você faz o melhor trabalho antes de a maioria abrir o notebook. A mágica acontece de manhã.' },
  { key: 'delegator', name: 'The Delegator', score: traits.delegate * 1.1, colors: ['#00C2A8', '#B4FF39'],
    tagline: 'Por que fazer sozinho se dá pra tocar um time?', desc: 'Você abriu subagentes como um gestor com orçamento infinito de contratação. Você toca a IA como um time, não como um chat.' },
  { key: 'shipper', name: 'The Shipper', score: traits.shipper, colors: ['#FF3D71', '#FFC93C'],
    tagline: 'Se não tem commit, não aconteceu.', desc: 'Suas sessões terminam em commit. Você trata a IA como colega de time que precisa colocar coisa no ar.' },
  { key: 'toolsmith', name: 'The Toolsmith', score: traits.toolsmith * 0.9, colors: ['#7B2FF7', '#F72585'],
    tagline: 'Você construiu as ferramentas que constroem as coisas.', desc: 'Skills, comandos e conectores tocam o seu fluxo. Você transformou a IA numa máquina sob medida.' },
  { key: 'marathoner', name: 'The Marathoner', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'Você não abre uma sessão. Você se muda pra ela.', desc: 'Suas sessões são longas e fundas. Pegou um problema, fica nele até resolver.' },
  { key: 'speedrunner', name: 'The Speedrunner', score: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, colors: ['#FF006E', '#3A86FF'],
    tagline: 'Entra, resolve, próximo.', desc: 'Muitas sessões curtas e certeiras. Você sabe o que quer, pede e segue.' },
  { key: 'wordsmith', name: 'The Wordsmith', score: caseShare('Writing & content') * 1.8, colors: ['#E63946', '#F1FAEE'],
    tagline: 'Seu teclado tem voz.', desc: 'Roteiros, posts, e-mails e estruturas. A IA foi mais parceira de escrita do que de código.' },
  { key: 'detective', name: 'The Detective', score: caseShare('Fixing bugs') * 1.8 + traits.research * 0.15, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'Nenhum bug sobrevive a você.', desc: 'Você passou o ano caçando o que quebrou e por quê. Mensagem de erro não te assusta: ela mostra onde olhar.' },
  { key: 'explorer', name: 'The Explorer', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'Um projeto novo a cada piscada.', desc: 'Você passou por mais projetos do que muita gente toca numa carreira. Curiosidade é o seu sistema operacional.' },
  { key: 'diplomat', name: 'The Diplomat', score: traits.polite * 0.8, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Educado até com máquina.', desc: 'Você disse por favor e obrigado mais que quase todo mundo. Quando a IA dominar, você está na lista dos salvos.' },
];
const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'B' : 'R',
  (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'O' : 'L',
  medianSession >= 20 ? 'M' : 'Q',
].join('');
const codeLegend = {
  B: ['Construtor', 'Escreve mais do que lê.'], R: ['Leitor', 'Explora antes de mexer.'],
  D: ['Delegador', 'Passa trabalho pra subagentes.'], S: ['Solo', 'Você e a IA, um a um.'],
  O: ['Coruja', 'Rende tarde.'], L: ['Cotovia', 'Rende cedo.'],
  M: ['Maratona', 'Sessões longas e fundas.'], Q: ['Rápido', 'Sessões curtas e certeiras.'],
};

const GENERO = { 'Building apps & sites': 'Apps e sites', 'Fixing bugs': 'Correção de bugs', 'Automation & agents': 'Automação e agentes', 'Writing & content': 'Texto e conteúdo',
  'Data & analysis': 'Dados e análise', 'Research & learning': 'Pesquisa e estudo', 'Design & media': 'Design e mídia', 'DevOps & setup': 'DevOps e setup',
  'Refactoring & cleanup': 'Refatoração e limpeza', 'Testing & review': 'Testes e revisão', 'Everything else': 'Outros' };
// ---------- name ----------
let name = arg('name', null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = ais ? Math.max(1, wallByDay[k] || 0) : (A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4)));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h}h`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Coruja' : peakHour < 10 ? 'Madrugador' : peakHour < 13 ? 'Construtor da manhã' : peakHour < 18 ? 'Operário da tarde' : 'Entregador da noite';
const firstDay = activeDayKeys[0] || null;
const yearStart = `${YEAR}-01-01`;
const codeFirstDay = codeDayKeys[0] || null;
const coverageGap = codeFirstDay ? Math.round((new Date(codeFirstDay) - new Date(yearStart)) / 864e5) : 0;

const data = {
  version: 1, year: YEAR, name, generatedAt: new Date().toISOString(),
  coverage: { firstDay, lastDay: activeDayKeys.at(-1) || null, codeFirstDay, partial: coverageGap > 20, fromHistoryDays: extraDays, files: totalFiles, chat: !!chat },
  totals: {
    sessions: sessionsMain.length + (A.extraSessions || 0), prompts: A.prompts || 0, replies: A.assistantTurns || 0,
    activeHours: Math.round(wallMinutes / 60), minutes: Math.round(wallMinutes), voceHours: ais ? Math.round(voceMinutes / 60) : null, agenteHours: ais ? Math.round((wallMinutes - voceMinutes) / 60) : null, allPrompts: (A.prompts || 0) + (ais?.outrosPrompts || 0), claudeHours: Math.round(activeMinutes / 60), activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR + tokCW, input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW,
    claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0, linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0, subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0, webFetches: A.webFetches || 0, toolCalls: toolTotal, projects: projects.length,
    versions: Object.keys(A.versions || {}).length, medianSessionMin: medianSession,
    chats: chat?.conversations || 0, codeSessions: sessionsMain.filter(s => s.entry !== 'claude.ai').length,
  },
  chat,
  ais, usage: usage ? { unpriced: usage.unpriced, days: usage.days, partes: usage.partes, regua: usage.regua ? { usdPorPrompt: Math.round(usage.regua.usdPorPrompt * 100) / 100, custo: usage.regua.custo, prompts: usage.regua.prompts } : null, estClaudeMes: usage.estClaudeMes, semPrecoUsados: usage.semPrecoUsados } : null,
  value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6),
  projects: ais?.projetos ? Object.entries(ais.projetos).map(([name, p]) => ({ name, hours: Math.round(p.voce / 60), allHours: Math.round(p.min / 60), tools: Object.entries(p.tools).sort((a, b) => b[1] - a[1]).map(([k]) => k) })).filter(p => p.allHours > 0).sort((a, b) => b.hours - a.hours || b.allHours - a.allHours).slice(0, 5)
    : projects.slice(0, 5).map(p => ({ name: p.name, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts })),
  // skills: chamadas da ferramenta Skill + comandos que você digitou (nas conversas e no history/claude-mem do ano todo)
  skills: (() => { const ign = new Set(CONFIG.ignorarComandos || []); const t = {}; for (const src of [A.skills, A.slash, A.slashHist]) for (const [k, v] of Object.entries(src || {})) { const kk = k.replace(/^.*:/, ''); if (!ign.has(kk)) t[kk] = (t[kk] || 0) + v; } return top(t, 5); })(),
  slash: top(A.slash, 5), tools: top(A.tools, 8),
  mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5), agentTypes: top(A.agentTypes, 5),
  langs, useCases: useCases.slice(0, 8).map(u => ({ ...u, name: GENERO[u.name] || u.name })),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
  longestSession: ais?.longest ? { project: ais.longest.project, minutes: ais.longest.minutes, date: ais.longest.date, tool: TOOLS[ais.longest.tool]?.name } : longestSession ? { project: longestSession.project, minutes: longestSession.activeMin, date: dayKey(new Date(longestSession.start)), prompts: longestSession.prompts } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0, greatQuestion: A.greatQuestion || 0, please: A.please || 0, thanks: A.thanks || 0,
    sorry: A.sorry || 0, swears: A.swears || 0, pushback: A.pushback || 0, interrupts: A.interrupts || 0, allCaps: A.allCaps || 0,
    questions: A.questions || 0, wow: A.wow || 0,
  },
  firstPrompt: null, // AI Wrapped: o texto do primeiro prompt não vai pra página (dá vergonha de compartilhar)
  entrypoints: A.entrypoints || {},
  personality: { key: persona.key, name: persona.name, tagline: persona.tagline, desc: persona.desc, colors: persona.colors, runnerUp: runnerUp.name,
    code, legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Construtor', value: traits.build }, { label: 'Coruja', value: traits.night },
      { label: 'Delegator', value: traits.delegate }, { label: 'Marathoner', value: traits.marathon },
    ] },
};

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `ai-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const b64 = f => fs.readFileSync(path.join(SKILL, 'assets', f)).toString('base64');
const html = tpl
  .replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'))
  .replaceAll('__ACELERA_LOGO__', 'data:image/png;base64,' + b64('acelera-ia-lockup.png'))
  .replaceAll('__ACELERA_LOGO_BRANCO__', 'data:image/png;base64,' + b64('acelera-ia-lockup-branco.png'));
const htmlPath = path.join(OUT_DIR, `ai-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Done. ${(t.allPrompts || t.prompts).toLocaleString()} prompts, ${t.activeHours.toLocaleString()} hours (você ${t.voceHours ?? '?'}), $${Math.round(usd).toLocaleString()}, ${t.activeDays} active days, top model ${models[0]?.name || 'n/a'}, personality ${persona.name}.`);
if (chat) log(`Claude app: ${chat.conversations.toLocaleString()} chats, ${chat.messages.toLocaleString()} messages, ${chat.artifacts} artifacts.`);
if (data.coverage.partial) log(`Note: your Claude Code history starts ${codeFirstDay}. Claude Code deletes transcripts after 30 days unless cleanupPeriodDays is raised.`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
