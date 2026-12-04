# Changelog

## 2026-12-04 — Correções de robustez (decisões do usuário)

1. **Autoatendimento sem confirmação por ação — confirmado.** Dentro do
   fluxo aprovado (vincular veículo com correspondência única, responder,
   enviar template aprovado, agendar visita combinada), não há confirmação
   individual: esse é o sentido do autoatendimento. A confirmação
   obrigatória vale para escritas fora desse fluxo. Documentado no `SKILL.md`
   (seção 5) e em `references/autoatendimento.md`. Sem mudança de código.
2. **CI com log após o check.** Novo `.github/workflows/ci.yml`: roda
   `node --check` em todos os `.mjs` e valida o `autocerto.json`, grava o
   resultado em `check.log` e mostra o log no passo seguinte; depois roda
   `node --test` nos testes de travas. O `test-watcher.mjs` fica fora do CI
   até o modo serviço ser implementado (ver pendências abaixo).
3. **Versão do `api-anything` fixada.** `install.sh` agora instala
   `api-anything@0.6.0`, a versão testada com esta skill.
4. **Limite de follow-up.** No máximo 2 templates para a mesma mensagem do
   cliente sem resposta, com pelo menos 24h entre eles; passou disso, o lead
   vai para follow-up humano. Contagem guardada por lead em
   `followup-limits.json` (dentro de `.locks/`, fora do git) e zerada quando
   o cliente manda mensagem nova. Respostas dentro da janela não contam.
   Motivos de parada registrados no evento: `followup_limit_reached` e
   `followup_cooldown`.
5. **`sync-github.sh` com `git add` restrito.** Em vez de `git add -A`, só
   adiciona `skills`, `README.md`, `LICENSE`, `.gitignore`, `CHANGELOG.md`
   e `.github`. Se nada desses caminhos mudou, não cria commit vazio.
6. **Erro de autenticação visível na hora.** O watcher já saía com código 2
   em `auth_error` nas chamadas de API; agora erros de autenticação em
   qualquer ponto (ex.: `403`, `Sessão expirada`) geram o evento
   `watcher_auth_error` com a ação ("reimportar os cookies e rodar
   `sync-csrf.mjs`") e saem na hora, sem contar 3 tentativas. Erros
   passageiros geram um evento `watcher_retry` visível a cada tentativa.

## 2026-12-04 — Merge das duas versões + autoatendimento

Unificação da versão do GitHub (base, em inglês, com persona, testes e
`sync-github.sh`) com a versão trabalhada no Muse (autoatendimento, templates
de WhatsApp e regra da janela de 24h). O `autocerto.json` era idêntico nas duas
(23 operações: 12 de leitura + 11 de escrita), então o spec não mudou.

### Adicionado
- `references/autoatendimento.md` — fluxo de atendimento completo até agendar
  a visita, com textos aprovados, regra da janela de 24h e casos de parada.
- `references/templates-whatsapp.md` — 7 templates aprovados com regra de
  escolha por contexto (inclui a correção: o "G" do "Boa noite" é o nome do
  lead).
- `references/operations.md` — lista curta das 23 operações.
- `skill.yaml` e `README.md` da skill.
- Passo de resposta no `watch-autocerto.mjs` (função `autoReplyTriggeredLeads`),
  desligado por padrão (`WATCH_AUTO_REPLY=1` ou `--auto-reply`; prévia com
  `--dry-reply`). Seção 5 nova no `SKILL.md`.
- Seção de autoatendimento no `README.md` do repositório.

### Corrigido (docs diziam mais do que o código/spec fazem)
- `README.md` afirmava 12 operações de escrita e listava `finalizeLead` — o
  spec tem 11 escritas e não tem `finalizeLead`, `createLead`,
  `getVehiclePhotos` nem `sendVehiclePhoto`. Removido das docs.
- `README.md` e `SKILL.md` descreviam modo serviço do watcher (`--service`,
  `--wait-reply`, `--ack`/`--release`, `--status`). O `watch-autocerto.mjs`
  do repositório é o watcher de polling (`--seed` / `--once` / contínuo);
  o modo serviço não está implementado nele. Docs ajustadas para a realidade.

### Pendências conhecidas
- `scripts/test-watcher.mjs` testa o modo serviço (`--service`, `--next`,
  `--wait-reply`, `--ack`, `--release`, `--status`) e o fluxo de boas-vindas
  via `lead-store.mjs`. Como o watcher atual não tem o modo serviço, esses
  testes não passam contra ele. Próximo passo: implementar o modo serviço
  no watcher (a fila, as reservas e os comandos estão especificados pelos
  testes) ou ajustar os testes ao watcher de polling. Rodar os testes com
  `node --test scripts/test-watcher.mjs scripts/test-guards.mjs` no ambiente
  onde o watcher funciona.
- Operações de foto (`getVehiclePhotos` / `sendVehiclePhoto`) e
  `finalizeLead` / `createLead` existiram em commits anteriores e foram
  revertidas na resolução do `autocerto.json`. Se voltarem a ser necessárias,
  precisam ser validadas contra o painel antes de entrar no spec e nas docs.
- Quantidade máxima de tentativas sem resposta antes de deixar o lead para
  follow-up humano: ainda a decidir antes de ativar o autoatendimento.
- O autoatendimento continua desligado por padrão e não foi ativado em
  nenhum ambiente. Ativação somente onde o watcher já funciona.
