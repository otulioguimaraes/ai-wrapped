// AI Wrapped: lê os horários de uso de todas as IAs desta máquina (não só o Claude Code)
// e marca os minutos ativos no mesmo mapa do ano que o wrapped.mjs usa.
//
// Regra de minuto ativo = a mesma do scan do Claude (scan-worker.mjs): a cada evento de
// uma sessão, conta o intervalo desde o evento anterior, limitado a GAP_CAP_MS (10 min).
// Sessões em paralelo contam uma vez só, porque tudo vira um mapa de minutos (OR).
//
// Custo, tokens e modelos NÃO vêm daqui: vêm do ccusage (arquivo passado com --usage).
// Nada sai da máquina.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { GAP_CAP_MS } from './common.mjs';
import { fileURLToPath } from 'node:url';

// Configuração local opcional (fora do git): config.local.json na raiz do repo, ou AI_WRAPPED_CONFIG.
//   promptsMaquina: regex (texto) de prompts escritos por automação sua, que não devem contar como "você"
//   ignorarPrompts: textos exatos a ignorar (ex.: prompt de teste de um plugin)
//   perfisAutomacao: nomes de pastas em PERFIS (ex.: "claude2", "codex2") que só rodam automação
export const CONFIG = (() => {
  const f = process.env.AI_WRAPPED_CONFIG || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.local.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; }
})();
// Pasta com perfis extras de CLI (cada subpasta = um CLAUDE_CONFIG_DIR ou CODEX_HOME). Opcional.
export const PERFIS = process.env.AI_WRAPPED_PERFIS || path.join(os.homedir(), '.claude-perfis');
const perfilAuto = nome => (CONFIG.perfisAutomacao || []).includes(nome);

const H = os.homedir();
const MAP_LEN = 367 * 1440;

// Cada fonte: ferramenta (como aparece nos slides), se é uso seu ou de agente rodando sozinho,
// e como achar os arquivos. auto=true = automação/agente em segundo plano.
export const TOOLS = {
  claude:      { name: 'Claude Code', color: '#D97757' },
  codex:       { name: 'Codex',       color: '#10A37F' },
  opencode:    { name: 'OpenCode',    color: '#F5A623' },
  grok:        { name: 'Grok',        color: '#B8B8B8' },
  muse:        { name: 'Muse',        color: '#E040FB' },
  glm:         { name: 'GLM',         color: '#3D7BFF' },
  antigravity: { name: 'Antigravity / Gemini', color: '#4285F4' },
  hermes:      { name: 'Hermes',      color: '#FFD166' },
  openclaw:    { name: 'OpenClaw', color: '#FF5C8A' },
  dsh:         { name: 'DeepSeek',    color: '#4D6BFE' },
  pi:          { name: 'pi',          color: '#9B5DE5' },
};

// (regex antiga mantida só para parseTs de números)
const TS_RE = /"(?:timestamp|created_at|createdAt|time_created|updated_at|updatedAt|started_at|startTime|ts)"\s*:\s*(?:"(\d{4}-\d\d-\d\d[T ][\d:.]+(?:Z|[+-]\d\d:?\d\d)?)"|(\d{13}|\d{10}(?:\.\d+)?))/g;

function parseTs(iso, num) {
  if (iso) { const t = Date.parse(iso.replace(' ', 'T')); return Number.isFinite(t) ? t : null; }
  if (num) { const n = Number(num); return n > 1e12 ? n : n * 1000; }
  return null;
}

function walk(dir, test, out = []) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'venv') walk(p, test, out); }
    else if (e.isFile() && test(p)) out.push(p);
  }
  return out;
}

function readText(p) {
  try {
    const buf = fs.readFileSync(p);
    return p.endsWith('.zst') ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8');
  } catch (e) { process.stderr.write(`  aviso: não li ${p} (${e.code || e.message})\n`); return ''; }
}

// Lê linha a linha (há sessões do Codex com mais de 512 MB descompactadas).
async function* linhas(p) {
  let st = fs.createReadStream(p);
  if (p.endsWith('.zst')) st = st.pipe(zlib.createZstdDecompress());
  const rl = readline.createInterface({ input: st, crlfDelay: Infinity });
  try { for await (const l of rl) yield l; } catch {}
}

function sqlite(db, sql) {
  // Lê uma cópia: o banco pode estar aberto pelo app.
  const tmp = path.join(os.tmpdir(), `ai-wrapped-${process.pid}-${path.basename(db)}`);
  try {
    fs.copyFileSync(db, tmp);
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(db + ext)) fs.copyFileSync(db + ext, tmp + ext);
    return execFileSync('sqlite3', ['-separator', '\t', tmp, sql], { maxBuffer: 1 << 30 }).toString().split('\n').filter(Boolean).map(l => l.split('\t'));
  } catch { return []; }
  finally { for (const ext of ['', '-wal', '-shm']) try { fs.unlinkSync(tmp + ext); } catch {} }
}

// Prompt escrito por máquina (loop agendado, aviso de sistema, despacho de automação) não é "você".
const MAQUINA = /^(<task-notification|<system-reminder|<command-name>\/loop|<<autonomous|\[SYSTEM|This session is being continued|Caveat: The messages below|<local-command-stdout>|<heartbeat>|<recommended_plugins>|You are (?:a |an |the )?(?:judge|reviewer|evaluator|grader|extractor)|Você é (?:o |a |um |uma )?(?:juiz|advisor|extrator|estrategista|revisor|executor|avaliador))/;
const MAQUINA_LOCAL = (CONFIG.promptsMaquina || []).map(r => new RegExp(r));
const IGNORAR = new Set((CONFIG.ignorarPrompts || []).map(t => t.trim()));
export function promptHumano(texto, contagem) {
  const t = String(texto || '').trimStart();
  if (!t || MAQUINA.test(t) || MAQUINA_LOCAL.some(r => r.test(t)) || IGNORAR.has(t.trim())) return false;
  const k = t.slice(0, 200); contagem[k] = (contagem[k] || 0) + 1;
  return contagem[k] <= 3; // o mesmo texto mais de 3 vezes na sessão = loop agendado
}

export async function scanOtherTools({ year, claudeDirs = [], claudeMemDb = null, log = () => {} }) {
  const Y0 = new Date(year, 0, 1).getTime();
  const Y1 = new Date(year + 1, 0, 1).getTime();
  const maps = {};            // `${tool}|${auto}` -> Uint8Array
  const stats = {};           // tool -> { sessions, prompts, days:Set, autoSessions }
  const mapFor = (tool, auto) => (maps[`${tool}|${auto ? 1 : 0}`] ||= new Uint8Array(MAP_LEN));
  const st = tool => (stats[tool] ||= { sessions: 0, autoSessions: 0, prompts: 0, days: new Set() });

  // Minuto é "seu" se houve um prompt seu na sessão nos últimos SEU_MS; depois disso é o agente
  // trabalhando sozinho (loops longos, /goal, automações). Sem horário de prompt, vale o tipo da fonte.
  const SEU_MS = 30 * 60 * 1000;
  let longest = null; // sessão com mais minutos SEUS
  const projetos = {}; // pasta -> { min, voce, tools }
  const usuario = (() => { try { return os.userInfo().username; } catch { return ''; } })();
  const nomeValido = n => n && n !== usuario && n !== '/' && !/^(tmp|T|private|var|home|Users)$/i.test(n) && !/^tmp[.\-]/i.test(n) && !/^agent-[0-9a-f]{6,}/i.test(n) && !/^[0-9a-f-]{20,}$/i.test(n);
  function session(tool, auto, tsList, prompts = 0, promptTs = null, label = null) {
    const ts = tsList.filter(t => t >= Y0 && t < Y1).sort((a, b) => a - b);
    if (!ts.length) return;
    const s = st(tool);
    s.sessions++; if (auto) s.autoSessions++; s.prompts += prompts;
    const pts = promptTs ? promptTs.filter(Number.isFinite).sort((a, b) => a - b) : null;
    let prev = null, pi = -1, minSeu = 0, minTot = 0;
    for (const t of ts) {
      const d = new Date(t); s.days.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
      let isAuto = auto;
      if (!auto && pts) { while (pi + 1 < pts.length && pts[pi + 1] <= t) pi++; isAuto = pi < 0 || t - pts[pi] > SEU_MS; }
      const m = mapFor(tool, isAuto);
      const add = prev == null ? 0 : Math.min(t - prev, GAP_CAP_MS);
      const a = Math.max(0, Math.floor((t - add - Y0) / 60000)), b = Math.min(MAP_LEN - 1, Math.floor((t - Y0) / 60000));
      for (let i = a; i <= b; i++) m[i] = 1;
      if (prev != null) { minTot += add / 60000; if (!isAuto) minSeu += add / 60000; }
      prev = t;
    }
    if (nomeValido(label)) { const pj = (projetos[label] ||= { min: 0, voce: 0, tools: {} }); pj.min += minTot; pj.voce += minSeu; pj.tools[tool] = (pj.tools[tool] || 0) + minTot; }
    if (!longest || minSeu > longest.minutes) {
      const d = new Date(ts[0]);
      longest = { tool, minutes: Math.round(minSeu), project: label, date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` };
    }
  }
  // Só o horário do PRÓPRIO registro (chave no topo do objeto), nunca datas de dentro do conteúdo.
  const KEYS = ['timestamp', 'created_at', 'createdAt', 'time_created', 'started_at', 'startTime', 'updated_at', 'updatedAt', 'ts'];
  const tsOf = o => {
    if (!o || typeof o !== 'object') return null;
    for (const k of KEYS) { const v = o[k]; if (v == null) continue; const t = typeof v === 'number' ? parseTs(null, String(v)) : parseTs(String(v), null); if (t) return t; }
    return null;
  };
  const fileTs = text => {
    const out = [];
    const t0 = text.trimStart();
    if (t0.startsWith('{') && !t0.includes('\n{')) {
      // arquivo .json com um objeto só: o horário dele + o de cada mensagem, se houver lista
      try {
        const o = JSON.parse(t0); const t = tsOf(o); if (t) out.push(t);
        for (const k of ['messages', 'history', 'turns', 'steps']) if (Array.isArray(o[k])) for (const m of o[k]) { const x = tsOf(m); if (x) out.push(x); }
        return out;
      } catch {}
    }
    for (const line of text.split('\n')) {
      if (!line || line[0] !== '{') continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const t = tsOf(o) ?? tsOf(o.payload); if (t) out.push(t);
    }
    return out;
  };
  const KEYS2 = KEYS;
  async function jsonlTs(p, onObj) {
    const out = [];
    for await (const line of linhas(p)) {
      if (!line || line[0] !== '{') continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const t = tsOf(o) ?? tsOf(o.payload); if (t) out.push(t);
      if (onObj) onObj(o, line);
    }
    return out;
  }
  const recentFile = p => { try { return fs.statSync(p).mtimeMs >= Y0; } catch { return false; } };

  // ---- Claude Code, por perfil (horas por ferramenta; os detalhes ricos vêm do scan original) ----
  for (const dir of claudeDirs) {
    const base = path.basename(dir);
    const tool = base === 'muse' ? 'muse' : base === 'glm' ? 'glm' : 'claude';
    const auto = perfilAuto(base); // perfis só de automação (config.local.json)
    const files = walk(path.join(dir, 'projects'), p => p.endsWith('.jsonl') && recentFile(p));
    log(`  ${TOOLS[tool].name}${auto ? ' (automação)' : ''}: ${files.length} sessões em ${dir}`);
    for (const f of files) {
      let sdk = false; const pts = []; const cont = {}; let cwd = null;
      const ts = await jsonlTs(f, o => {
        if (!cwd && o.cwd) cwd = path.basename(o.cwd);
        if (o.entrypoint && /^sdk/.test(o.entrypoint)) sdk = true;
        if (o.type === 'user' && !o.isMeta && typeof o.message?.content === 'string' && promptHumano(o.message.content, cont)) pts.push(tsOf(o));
      });
      session(tool, auto || sdk, ts, pts.length, pts, cwd);
    }
  }

  // ---- Claude: prompts do history.jsonl e do claude-mem (só o horário do prompt: horas ESTIMADAS) ----
  // Entram só nos dias em que nenhuma transcrição do Claude Code sobrou, para não contar duas vezes.
  {
    const claudeMap = mapFor('claude', false), claudeAuto = mapFor('claude', true);
    const diaComTranscricao = new Set();
    for (let i = 0; i < MAP_LEN; i++) if (claudeMap[i] || claudeAuto[i]) diaComTranscricao.add(Math.floor(i / 1440));
    const dia = t => Math.floor((t - Y0) / 864e5);
    const bySes = {}; let n = 0;
    const rotulo = {};
    const add = (sid, t, proj) => { if (t >= Y0 && t < Y1 && !diaComTranscricao.has(dia(t))) { (bySes[sid] ||= []).push(t); if (proj) rotulo[sid] = proj; n++; } };
    const vistos = new Set();
    for (const dir of claudeDirs) {
      let txt = ''; try { txt = fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8'); } catch {}
      for (const l of txt.split('\n')) { try { const o = JSON.parse(l); const k = o.timestamp + '|' + o.display; if (vistos.has(k)) continue; vistos.add(k); add('h:' + (o.sessionId || o.project || 'x') + ':' + dia(o.timestamp), Number(o.timestamp), o.project ? path.basename(o.project) : null); } catch {} }
    }
    if (claudeMemDb && fs.existsSync(claudeMemDb)) {
      for (const [sid, e, txt] of sqlite(claudeMemDb, "select session_id, created_at_epoch, replace(replace(prompt_text, char(9), ' '), char(10), ' ') from user_prompts")) if (!IGNORAR.has(String(txt || '').trim())) add('m:' + sid, Number(e));
    }
    for (const [sid, ts] of Object.entries(bySes)) session('claude', false, ts, ts.length, ts, rotulo[sid] || null);
    log(`  Claude (history.jsonl + claude-mem, horas estimadas pelos prompts): ${n} prompts em dias sem transcrição`);
  }

  // ---- Codex (TUI = você; exec/perfil de automação = agente) ----
  const codexFiles = [
    ...walk(path.join(H, '.codex/sessions'), p => /rollout-.*\.jsonl(\.zst)?$/.test(p)),
    ...walk(path.join(H, '.codex/archived_sessions'), p => /rollout-.*\.jsonl(\.zst)?$/.test(p)),
  ].map(p => ({ p, automacao: false })); // automacao = perfil só de automação
  for (const prof of fs.existsSync(PERFIS) ? fs.readdirSync(PERFIS) : []) {
    if (/^codex/.test(prof)) for (const p of walk(path.join(PERFIS, prof, 'sessions'), p => /rollout-.*\.jsonl(\.zst)?$/.test(p))) codexFiles.push({ p, automacao: perfilAuto(prof) });
  }
  log(`  Codex: ${codexFiles.length} sessões`);
  const seenCodex = new Set();
  for (const { p, automacao } of codexFiles) {
    const id = path.basename(p).replace(/\.zst$/, '');
    if (seenCodex.has(id)) continue; seenCodex.add(id);
    let orig = '', cwd = null; const pts = []; const cont = {};
    const ts = await jsonlTs(p, o => {
      if (o.type === 'session_meta') { orig = o.payload?.originator || ''; cwd = o.payload?.cwd ? path.basename(o.payload.cwd) : null; }
      const pl = o.payload || {};
      if (o.type === 'response_item' && pl.role === 'user') {
        const txt = (pl.content || []).map(c => c.text || '').join(' ').trimStart();
        if (!/^(<environment_context|<user_instructions|# AGENTS\.md|<permissions|<INSTRUCTIONS|<turn_aborted)/.test(txt) && promptHumano(txt, cont)) pts.push(tsOf(o));
      }
    });
    const auto = automacao || /exec/i.test(orig);
    session('codex', auto, ts, pts.length, pts, cwd);
  }

  // ---- Muse (CLI da Meta) ----
  {
    const files = walk(path.join(H, '.local/share/muse/sessions'), p => p.endsWith('/session.jsonl') && recentFile(p));
    for (const f of files) {
      const ts = [], pts = []; const cont = {}; let exec = false, cwd = null;
      for await (const line of linhas(f)) {
        if (!line || line[0] !== '{') continue;
        let r; try { r = JSON.parse(line); } catch { continue; }
        const recs = r.children ? r.children.map(c => { try { return JSON.parse(c.record_json); } catch { return null; } }).filter(Boolean) : [r];
        for (const x of recs) {
          const t = Number(x.recorded_at) / 1000; if (Number.isFinite(t) && t > 0) ts.push(t);
          if (x.payload_type === 'runtime.session.metadata' && x.payload?.record?.workspace_root) cwd = path.basename(x.payload.record.workspace_root);
          if (/command_intake|session_start/.test(x.payload_type || '') && /"exec"|headless|non_interactive/i.test(JSON.stringify(x.payload || {}))) exec = true;
          if (x.payload_type === 'runtime.user_intent.accepted') {
            const txt = (x.payload?.refill_blocks || []).map(b => b.text || '').join(' ');
            if (promptHumano(txt, cont)) pts.push(t);
          }
        }
      }
      session('muse', exec, ts, pts.length, pts, cwd);
    }
    if (files.length) log(`  Muse (CLI): ${files.length} sessões`);
  }

  // ---- OpenCode (SQLite) ----
  const ocDb = path.join(H, '.local/share/opencode/opencode.db');
  if (fs.existsSync(ocDb)) {
    const rows = sqlite(ocDb, "select session_id, time_created, json_extract(data,'$.role') from message order by time_created");
    const by = {};
    for (const [sid, t, role] of rows) { const x = (by[sid] ||= { ts: [], pts: [] }); x.ts.push(Number(t)); if (role === 'user') x.pts.push(Number(t)); }
    for (const x of Object.values(by)) session('opencode', false, x.ts, x.pts.length, x.pts);
    log(`  OpenCode: ${Object.keys(by).length} sessões`);
  }

  // ---- Grok: uma pasta por sessão (<cwd>/<id>/); prompts no prompt_history.jsonl do cwd, com session_id ----
  {
    const base = path.join(H, '.grok/sessions');
    const promptsPorSessao = {}; const contG = {};
    for (const f of walk(base, p => p.endsWith('prompt_history.jsonl'))) {
      for await (const l of linhas(f)) {
        let o; try { o = JSON.parse(l); } catch { continue; }
        if (!o.session_id || o.is_bash) continue;
        if (!promptHumano(o.prompt, contG)) continue;
        const t = parseTs(o.timestamp, null); if (t) (promptsPorSessao[o.session_id] ||= []).push(t);
      }
    }
    let n = 0;
    for (const cwdDir of fs.existsSync(base) ? fs.readdirSync(base) : []) {
      const full = path.join(base, cwdDir);
      let ents; try { ents = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
      const auto = /OpenBot|%2Fprivate%2Fvar|%2Ftmp/.test(cwdDir);
      const label = path.basename(decodeURIComponent(cwdDir)) || null;
      for (const e of ents) {
        if (!e.isDirectory()) continue;
        const ts = [];
        for (const f of ['events.jsonl', 'updates.jsonl', 'chat_history.jsonl']) { const fp = path.join(full, e.name, f); if (fs.existsSync(fp)) ts.push(...await jsonlTs(fp)); }
        const pts = promptsPorSessao[e.name] || [];
        session('grok', auto, ts, pts.length, pts, label); n++;
      }
    }
    log(`  Grok: ${n} sessões`);
  }

  // ---- Antigravity / Gemini ----
  let ag = 0;
  for (const root of ['antigravity-cli', 'antigravity', 'antigravity-ide']) {
    const brain = path.join(H, '.gemini', root, 'brain');
    for (const id of fs.existsSync(brain) ? fs.readdirSync(brain) : []) {
      const files = walk(path.join(brain, id), p => /transcript_full\.jsonl$|\/messages\/.*\.json$/.test(p));
      const ts = []; for (const f of files) ts.push(...fileTs(readText(f)));
      if (ts.length) { session('antigravity', false, ts); ag++; }
    }
  }
  for (const f of walk(path.join(H, '.gemini/tmp'), p => /\/chats\/.*\.json$/.test(p))) { session('antigravity', false, fileTs(readText(f))); ag++; }
  log(`  Antigravity / Gemini: ${ag} sessões`);

  // ---- Hermes (SQLite; tui/desktop/acp = você, cron/subagent/telegram = agente) ----
  const hDb = path.join(H, '.hermes/state.db');
  if (fs.existsSync(hDb)) {
    const src = Object.fromEntries(sqlite(hDb, 'select id, source from sessions'));
    const rows = sqlite(hDb, 'select session_id, timestamp, role from messages order by timestamp');
    const by = {};
    for (const [sid, t, role] of rows) { const x = (by[sid] ||= { ts: [], pts: [] }); x.ts.push(Number(t) * 1000); if (role === 'user') x.pts.push(Number(t) * 1000); }
    for (const [sid, x] of Object.entries(by)) session('hermes', !['tui', 'desktop', 'acp'].includes(src[sid]), x.ts, x.pts.length, x.pts);
    log(`  Hermes: ${Object.keys(by).length} sessões`);
  }

  // ---- OpenClaw, DeepSeek dsh, pi: agentes ----
  const simples = [
    ['openclaw', path.join(H, '.openclaw/agents'), p => /\/sessions\/.*\.jsonl$/.test(p), true],
    ['openclaw', path.join(H, '.clawdbot/agents'), p => /\/sessions\/.*\.jsonl$/.test(p), true],
    ['openclaw', path.join(H, '.clawdbot/cron/runs'), p => p.endsWith('.jsonl'), true],
    ['dsh', path.join(H, '.dsh/storages/session_projcache/sessions'), p => p.endsWith('.json'), false],
    ['pi', path.join(H, '.pi/agent/sessions'), p => p.endsWith('.jsonl'), true],
  ];
  for (const [tool, dir, test, auto] of simples) {
    const files = walk(dir, test);
    for (const f of files) session(tool, auto, fileTs(readText(f)));
    if (files.length) log(`  ${TOOLS[tool].name}: ${files.length} sessões`);
  }

  return { maps, stats, Y0, longest, projetos };
}
