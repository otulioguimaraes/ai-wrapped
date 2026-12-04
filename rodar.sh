#!/usr/bin/env bash
# AI Wrapped: gera o Wrapped do ano com todas as IAs desta máquina (e, se quiser, de um servidor).
#   ./rodar.sh [--year 2026] [--name Fulano] [--no-open]
#   SERVIDOR=meu-servidor ./rodar.sh   # também lê outra máquina por ssh (só leitura)
#   AI_WRAPPED_PERFIS=~/.claude-perfis    # pasta opcional com perfis extras (padrão: ~/.claude-perfis)
# 1. ccusage: custo, tokens e modelos de cada ferramenta (aqui e no servidor).
# 2. remoto-horas.mjs: horários das IAs no servidor (tudo conta como agente).
# 3. wrapped.mjs: horas por ferramenta, estimativas e a página em ~/ai-wrapped/.
set -euo pipefail
AQUI="$(cd "$(dirname "$0")" && pwd)"
D="$AQUI/dados"; mkdir -p "$D"
ANO="$(date +%Y)"
for ((i=1; i<=$#; i++)); do [ "${!i}" = "--year" ] && { j=$((i+1)); ANO="${!j}"; }; done
CCU="npx -y ccusage@latest"

PERFIS="${AI_WRAPPED_PERFIS:-$HOME/.claude-perfis}"
# Pastas do Claude Code: a principal + todo perfil em $PERFIS que tenha projects/
DIRS="$HOME/.claude"
for d in "$PERFIS"/*/; do [ -d "${d}projects" ] && DIRS="$DIRS,${d%/}"; done
echo "Pastas do Claude: $DIRS" >&2

echo "ccusage (todas as IAs)…" >&2
CLAUDE_CONFIG_DIR="$DIRS" $CCU daily --json --by-agent --since "${ANO}-01-01" > "$D/ccusage-daily.json"
echo "ccusage (só a pasta principal do Claude: régua da estimativa)…" >&2
CLAUDE_CONFIG_DIR="$HOME/.claude" $CCU claude daily --json --since "${ANO}-01-01" > "$D/ccusage-claude-principal.json"
CLAUDE_CONFIG_DIR="$HOME/.claude" $CCU claude session --json --since "$(date -v-31d +%Y%m%d 2>/dev/null || date -d '31 days ago' +%Y%m%d)" > "$D/ccusage-claude-sessoes.json" || true

EXTRA=()
for d in "$PERFIS"/codex*/; do
  [ -d "${d}sessions" ] || continue
  n="$(basename "$d")"; CODEX_HOME="${d%/}" $CCU codex daily --json --since "${ANO}-01-01" > "$D/ccusage-mac-$n.json" && EXTRA+=("$D/ccusage-mac-$n.json")
done

SRV=(); HRS=()
if [ -n "${SERVIDOR:-}" ]; then
  echo "Servidor $SERVIDOR (só leitura)…" >&2
  ssh -n "$SERVIDOR" 'P=${AI_WRAPPED_PERFIS:-$HOME/.claude-perfis}; DIRS=$HOME/.claude; for d in $P/*/; do [ -d "${d}projects" ] && DIRS="$DIRS,${d%/}"; done; CLAUDE_CONFIG_DIR="$DIRS" npx -y ccusage@latest daily --json --by-agent --since '"${ANO}"'-01-01 2>/dev/null' > "$D/ccusage-servidor.json" && SRV+=("$D/ccusage-servidor.json")
  ssh -n "$SERVIDOR" 'P=${AI_WRAPPED_PERFIS:-$HOME/.claude-perfis}; for d in $P/codex*/; do [ -d "${d}sessions" ] && CODEX_HOME="${d%/}" npx -y ccusage@latest codex daily --json --since '"${ANO}"'-01-01 2>/dev/null; done' > "$D/ccusage-servidor-codex.json" && [ -s "$D/ccusage-servidor-codex.json" ] && SRV+=("$D/ccusage-servidor-codex.json")
  ssh -n "$SERVIDOR" 'mkdir -p /tmp/ai-wrapped-scan/scripts'
  scp -q "$AQUI/scripts/outras-ias.mjs" "$AQUI/scripts/common.mjs" "$AQUI/scripts/remoto-horas.mjs" "$SERVIDOR:/tmp/ai-wrapped-scan/scripts/"
  [ -f "$AQUI/config.local.json" ] && scp -q "$AQUI/config.local.json" "$SERVIDOR:/tmp/ai-wrapped-scan/"
  ssh -n "$SERVIDOR" "cd /tmp/ai-wrapped-scan/scripts && node remoto-horas.mjs $ANO" > "$D/horas-servidor.json" 2>/dev/null && HRS+=("$D/horas-servidor.json")
fi

ARGS=(--usage "$D/ccusage-daily.json" --claude-principal "$D/ccusage-claude-principal.json")
[ -s "$D/ccusage-claude-sessoes.json" ] && ARGS+=(--claude-sessoes "$D/ccusage-claude-sessoes.json")
[ ${#EXTRA[@]} -gt 0 ] && ARGS+=(--usage-extra "$(IFS=,; echo "${EXTRA[*]}")")
[ ${#SRV[@]} -gt 0 ] && ARGS+=(--usage-servidor "$(IFS=,; echo "${SRV[*]}")")
[ ${#HRS[@]} -gt 0 ] && ARGS+=(--horas-remotas "$(IFS=,; echo "${HRS[*]}")")
[ -f "$HOME/.claude-mem/claude-mem.db" ] && ARGS+=(--claude-mem "$HOME/.claude-mem/claude-mem.db")
CLAUDE_CONFIG_DIR="$DIRS" node "$AQUI/scripts/wrapped.mjs" "${ARGS[@]}" "$@"
