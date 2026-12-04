// Roda NO OUTRO computador (ex.: um servidor que roda agentes) e imprime, em JSON, os minutos ativos de cada IA
// como intervalos [início, fim] em minutos desde 1º de janeiro. Só lê; não escreve nada.
//   node remoto-horas.mjs 2026 > horas.json
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { scanOtherTools, PERFIS } from './outras-ias.mjs';

const year = Number(process.argv[2] || new Date().getFullYear());
const H = os.homedir();
const claudeDirs = [path.join(H, '.claude')];
const perfis = PERFIS;
for (const p of fs.existsSync(perfis) ? fs.readdirSync(perfis) : []) if (fs.existsSync(path.join(perfis, p, 'projects'))) claudeDirs.push(path.join(perfis, p));
const r = await scanOtherTools({ year, claudeDirs, log: (...a) => process.stderr.write(a.join(' ') + '\n') });
const out = { year, host: os.hostname(), maps: {}, stats: {} };
for (const [k, m] of Object.entries(r.maps)) {
  const ranges = []; let start = -1;
  for (let i = 0; i <= m.length; i++) { if (i < m.length && m[i]) { if (start < 0) start = i; } else if (start >= 0) { ranges.push([start, i - 1]); start = -1; } }
  out.maps[k] = ranges;
}
for (const [t, s] of Object.entries(r.stats)) out.stats[t] = { sessions: s.sessions, autoSessions: s.autoSessions, prompts: s.prompts, days: [...s.days] };
process.stdout.write(JSON.stringify(out));
