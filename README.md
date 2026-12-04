# AI Wrapped

O seu ano com **todas** as IAs, no formato do Spotify Wrapped. Ele lê o histórico que já está no seu
computador (Claude Code, Codex, Grok, OpenCode, Muse, GLM, Antigravity/Gemini, Hermes, OpenClaw,
DeepSeek e pi) e monta uma história de uns 20 slides, com trilha sonora e um cartão para compartilhar no final.

![Slides do AI Wrapped com dados de demonstração](docs/hero.jpg)

*Imagens geradas no modo demonstração (`?demo=1`), com dados inventados.*

## Jeito mais fácil: cole isto na sua IA

Funciona no Claude Code, no Codex ou em qualquer agente com terminal. Copie o bloco inteiro e cole:

```text
Instale e rode o AI Wrapped para mim: https://github.com/otulioguimaraes/ai-wrapped

1. Clone o repositório em ~/ai-wrapped-app. Se a pasta já existir, rode git pull nela.
2. Leia o README.md e o SKILL.md do repositório antes de rodar.
3. Confira se eu tenho Node 22.15 ou mais novo e sqlite3. Se faltar algo, me diga como instalar e pare.
4. Pergunte meu primeiro nome, se você não souber, e rode: ~/ai-wrapped-app/rodar.sh --name <meu nome>
5. Quando terminar, abra a página no navegador e me dê um resumo curto: horas com IA (minhas e dos agentes), valor a preço de API e a IA que mais usei. Não conte qual é a minha personalidade: ela é a surpresa do final.

Tudo roda no meu computador. Não envie meus dados para nenhum serviço.
```

No fim da página, o botão **Baixar todos os slides (.zip)** gera uma imagem 1080×1920 de cada slide, pronta para story.

## O que aparece

- **Horas com IA**, separando as horas **com você no comando** das horas de **agentes trabalhando sozinhos** (loops, automações, rotinas).
- **Suas IAs:** horas e custo de cada ferramenta.
- **Mês a mês:** as horas empilhadas por IA.
- **Seus projetos:** onde você mais trabalhou, com as IAs usadas em cada um.
- **Modelo do ano:** o modelo que levou a maior parte do custo.
- **O valor a preço de API**, separado em medido e estimado.
- **Top %:** onde você está contra a referência pública de uso.
- **Skills e comandos mais usados**, gêneros de trabalho, linguagens, relógio de uso, maior dia e "recibos" (quantas vezes você disse por favor, apertou Esc etc.).
- **Sua personalidade de IA**, numa carta ilustrada (12 tipos), e o **cartão final** em 1080×1920, que não mostra nomes de projeto nem texto de prompt.
- **Baixar todos os slides:** um `.zip` com uma imagem 1080×1920 de cada slide. As bibliotecas `html-to-image` e `JSZip` (código aberto) só são baixadas quando você clica.

## Instalar e rodar

Precisa de Node 22.15 ou mais novo, `sqlite3` e `npx`.

```bash
git clone https://github.com/otulioguimaraes/ai-wrapped.git
cd ai-wrapped
./rodar.sh --name SeuNome
```

A página abre no navegador. Os arquivos ficam em `~/ai-wrapped/ai-wrapped-<ano>.html` (a página) e `ai-wrapped-<ano>.json` (os números).

| Opção | O que faz |
|---|---|
| `--year 2026` | Ano do Wrapped (padrão: o atual) |
| `--name Fulano` | Nome na capa e no cartão (padrão: o do `git config`) |
| `--no-open` | Não abre o navegador |
| `SERVIDOR=meu-servidor ./rodar.sh` | Também lê outra máquina por `ssh`, só leitura (ex.: um servidor que roda agentes) |
| `AI_WRAPPED_PERFIS=~/pasta` | Pasta com perfis extras de CLI, uma subpasta por conta (padrão: `~/.claude-perfis`) |

### Como skill do Claude Code

```bash
git clone https://github.com/otulioguimaraes/ai-wrapped.git ~/.claude/skills/ai-wrapped
```

Depois é só digitar `/ai-wrapped` no Claude Code.

## De onde vem cada número

| Número | Fonte |
|---|---|
| Custo, tokens e modelos | [`ccusage`](https://ccusage.com) (`daily --json --by-agent`), com o preço de tabela de cada modelo |
| Horas por ferramenta | Horário de cada registro, ferramenta por ferramenta (`scripts/outras-ias.mjs`) |
| Skills, ferramentas, gêneros, recibos, personalidade | Transcrições do Claude Code (`scripts/scan-worker.mjs`), mais os comandos digitados no `history.jsonl` |
| Prompts antigos do Claude | `history.jsonl` de cada perfil e o banco do plugin `claude-mem`, quando existir |

### Regras das horas

- **Minuto ativo:** a cada evento de uma sessão, conta o intervalo desde o evento anterior, até 10 minutos. Pausa maior não conta.
- **Paralelo conta uma vez:** todas as ferramentas viram um mapa de minutos do ano, e o total é a união.
- **Você × agentes:** um minuto é seu se houve um prompt seu naquela sessão nos 30 minutos anteriores.
  - Prompt escrito por máquina não conta como seu: avisos de sistema, `/loop`, `<task-notification>`, `<heartbeat>`, prompts de papel ("You are a judge…") e o mesmo texto repetido mais de 3 vezes na sessão.
  - Algumas fontes contam sempre como agente: `claude -p` (`sdk-cli`), `codex exec`, sessões de cron e subagentes do Hermes, OpenClaw, pi e perfis marcados como automação.
- **Prompts sem transcrição** (`history.jsonl`, `claude-mem`) entram só nos dias em que nenhuma transcrição sobrou. As horas desses dias são estimadas pelo horário dos prompts.

### Valor: medido + estimado

| Parte | Como sai |
|---|---|
| Medido | `ccusage` desta máquina, mais os perfis `codex*` da pasta de perfis (`CODEX_HOME`) |
| Medido no servidor | `ccusage` da máquina em `SERVIDOR`, por `ssh` |
| Claude apagado (estimado) | Só nos dias em que você digitou prompts e o `ccusage` não achou nenhum custo de Claude nesta máquina (conversas apagadas). Cada dia vale prompts digitados × custo por prompt, com teto. O custo por prompt vem das sessões dos últimos 30 dias em que você digitou algo (sem `claude -p`, rotinas e loops). O teto é o percentil 90 do custo diário dessa janela |
| Sem preço (estimado) | Tokens de modelos sem preço × o preço que o próprio `ccusage` aplica ao mesmo modelo em outra ferramenta. O preço aprendido só vale se reproduzir o custo real do `ccusage` com erro de até 15%. Se não houver, vale a tabela `REF` em `scripts/wrapped.mjs` |

O **top %** compara o custo médio por dia ativo com a referência publicada pela Anthropic para o Claude Code: média de US$ 13 por dia, e 90% das pessoas gastam menos de US$ 30. A comparação usa uma curva log-normal. É uma estimativa, e o slide diz isso.

## Personalizar (`config.local.json`)

Copie `config.exemplo.json` para `config.local.json`. Esse arquivo fica fora do git.

```json
{
  "promptsMaquina": ["^<command-message>minha-rotina", "^Leia o arquivo /caminho/das/tarefas/"],
  "ignorarPrompts": ["prompt de teste de algum plugin"],
  "ignorarComandos": ["minha-ronda-agendada"],
  "perfisAutomacao": ["claude2", "codex2"]
}
```

| Campo | Para que serve |
|---|---|
| `promptsMaquina` | Expressões regulares de prompts que as **suas** automações escrevem. Não contam como "você" |
| `ignorarPrompts` | Textos exatos a ignorar |
| `ignorarComandos` | Comandos agendados que não devem aparecer em "skills mais usadas" |
| `perfisAutomacao` | Perfis da pasta de perfis que só rodam automação. Tudo neles conta como agente |

## Privacidade

- **Tudo roda localmente.** As exceções são o `ccusage`, que baixa a tabela de preços, o `ssh` para o servidor, se você usar `SERVIDOR`, e o botão de download, que baixa duas bibliotecas de CDN (jsDelivr e cdnjs) para gerar as imagens no navegador.
- **O `ccusage` tem telemetria anônima ligada por padrão.** Para desligar: `npx ccusage@latest telemetry disable`.
- **A página traz nomes de pasta dos seus projetos.** Ela não traz o texto de nenhum prompt.
- **O cartão final não mostra nomes de projeto nem prompts.** É a parte feita para postar.
- **`dados/` e `config.local.json` estão no `.gitignore`.** Esses arquivos ficam só no seu computador.

## Limites

- **O valor é um piso**, a menos que a estimativa esteja ligada. O Claude Code apaga as conversas depois de 30 dias por padrão. `"cleanupPeriodDays": 400` em `~/.claude/settings.json` guarda o ano todo.
- **A estimativa do Claude apagado é a parte mais incerta.** Ela usa o custo por prompt dos últimos 30 dias, que pode ser mais caro ou mais barato que o resto do ano.
- **A divisão entre você e os agentes é heurística.** Confira o JSON antes de publicar números.
- **Ferramentas sem linha do tempo de mensagens** (o DeepSeek `dsh`, por exemplo) aparecem com custo e sem horas.

## Créditos

Fork do [Claude Wrapped](https://github.com/nateherkai/claude-wrapped), de Nate Herk (licença MIT). A licença original está em `LICENSE`. As mudanças incluem as outras IAs, o custo pelo `ccusage`, a divisão entre você e os agentes, as estimativas, os slides novos, as cartas de personalidade e a tradução para pt-BR.

Apresentado pela Acelera IA. Projeto independente, sem vínculo com Anthropic, OpenAI, xAI, Google, Meta ou Spotify.
