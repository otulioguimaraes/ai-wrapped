---
name: ai-wrapped
description: Use quando alguém disser "ai wrapped", "/ai-wrapped", "meu wrapped de IA", "meu ano com IA", "claude wrapped" ou pedir um resumo no estilo Spotify Wrapped de como usou IA. Lê o histórico local do Claude Code, Codex, Grok, OpenCode, Muse, Antigravity/Gemini, Hermes, OpenClaw, DeepSeek e pi, soma o custo pelo ccusage e monta uma página com slides, música, carta de personalidade e cartão para compartilhar.
argument-hint: [--year 2026] [--name Fulano] [--no-open]
---

# AI Wrapped

Um comando transforma o histórico de IA da pessoa numa história no estilo Spotify Wrapped.

## Rodar

1. Confira o Node, que precisa ser 22.15 ou mais novo: `node --version`. Se for mais velho, peça para instalar o Node LTS e pare.
2. Rode, passando os argumentos que a pessoa deu:

   ```bash
   "<pasta desta skill>/rodar.sh" [--year 2026] [--name Fulano]
   ```

   - O script leva de 1 a 3 minutos, então rode em segundo plano se der.
   - Se a pessoa tiver um servidor com agentes, use `SERVIDOR=<host-ssh>` antes do comando. O acesso é só leitura.
3. Leia `~/ai-wrapped/ai-wrapped-<ano>.json` e dê um aperitivo sem estragar a surpresa: horas com IA (as suas e as dos agentes), valor a preço de API e a IA mais usada. Diga que a personalidade aparece no fim.
4. Passe o caminho da página e diga para ligar o som. No fim da página, o botão "Baixar todos os slides (.zip)" gera as imagens para story.
5. Se o valor tiver uma parte estimada (`usage.partes`), explique em uma linha de onde ela vem.
6. Se a cobertura começar tarde, diga que o Claude Code apaga conversas com mais de 30 dias. A pessoa pode guardar o ano todo pondo `"cleanupPeriodDays": 400` em `~/.claude/settings.json`. Não mude a configuração dela sem pedido.

## Privacidade

- **Tudo roda localmente.** As exceções são o `ccusage`, que baixa a tabela de preços e tem telemetria anônima (`npx ccusage@latest telemetry disable` desliga), e o `ssh`, se a pessoa usar `SERVIDOR`.
- **A página mostra nomes de pasta dos projetos.** Ela nunca mostra texto de prompt.
- **O cartão final não mostra nomes de projeto nem prompts.**

Detalhes de cálculo no `README.md`.
