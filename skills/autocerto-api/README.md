# autocerto-api — AutoCerto + api-anything

Skill para operar o painel AutoCerto (`https://sistema.autocerto.com`) pela CLI `api-anything`, com o site `autocerto`.

## O que tem aqui

- `SKILL.md`: guia completo, regras de seguranca e de escrita, operacoes e watcher.
- `skill.yaml`: descritor da skill.
- `resources/autocerto.json`: especificacao do site (23 operacoes: 12 de leitura, 11 de escrita).
- `scripts/install.sh`: instalador (Node >= 22.13.0, `api-anything`, copia da spec, ajuste OpenSSL no Termux).
- `scripts/sync-csrf.mjs`: sincroniza o `__RequestVerificationToken` na sessao local.
- `scripts/lead-store.mjs`: sincroniza historico de conversas e faz envios protegidos contra duplicidade (`safeReplyLead`).
- `scripts/watch-autocerto.mjs`: autoatendimento (ver abaixo).
- `references/operations.md`: lista completa de operacoes e parametros.
- `references/cookies-export.md`: como exportar os cookies com seguranca.
- `references/followup-playbook.md`: playbook de follow-up de vendas.
- `references/autoatendimento.md`: fluxo de autoatendimento completo ate agendar a visita.
- `references/templates-whatsapp.md`: templates de WhatsApp e regra de escolha por contexto.

## Autoatendimento (atualizado em 2026-12-04)

- Atendimento completo ate agendar a visita, para leads em `pend` e `pri`, 24h.
- A parte que so monitorava sem responder foi removida.
- Textos aprovados em `references/autoatendimento.md`.
- Envio depende da janela de 24h do WhatsApp: dentro da janela, `replyLead`; fora da janela, somente `sendWhatsappTemplate` com modelo aprovado, nunca texto livre.
- Templates fora da janela em `references/templates-whatsapp.md`, com escolha por contexto (primeiro contato com/sem veiculo, follow-up de troca por periodo do dia, reativacao apos silencio).
- Passo de resposta implementado em `watch-autocerto.mjs` (`autoReplyTriggeredLeads`): desligado por padrao, ligar com `WATCH_AUTO_REPLY=1` ou `--auto-reply`; `--dry-reply` apenas mostra o que seria enviado.
- Terminologia: sempre `loja`, nunca `patio`.
- `getVehiclePhotos` nao existe na especificacao (23 operacoes verificadas).

## Como ativar (onde o watcher ja funciona)

```bash
bash ./scripts/install.sh
api-anything login autocerto --cookies /caminho/para/autocerto-cookies.json
node ./scripts/sync-csrf.mjs
api-anything call autocerto leadCounters
node ./scripts/watch-autocerto.mjs --seed
node ./scripts/watch-autocerto.mjs --once --dry-reply
# so depois de conferir o dry-run:
WATCH_AUTO_REPLY=1 node ./scripts/watch-autocerto.mjs
```

## Limitacao conhecida (2026-12-04)

Nesta maquina (VM do Muse) as chamadas diretas do `api-anything` retornam HTTP 403 Access Denied, mesmo com cookies validos e recem-exportados (`loggedIn: true`). O teste pelo navegador do celular funciona. Nao criar cron `*/5` aqui enquanto as chamadas diretas retornarem 403, e nao tentar burlar o bloqueio.

## Seguranca

- Nunca pedir senha ou cookies/tokens no chat, nunca imprimir valores de cookies/tokens.
- Nunca burlar CAPTCHA ou protecoes de login.
- Fora do fluxo de autoatendimento aprovado, confirmacao obrigatoria antes de QUALQUER escrita.
- Nunca reenviar automaticamente se o retorno for `accepted` ou `may_have_applied`.
