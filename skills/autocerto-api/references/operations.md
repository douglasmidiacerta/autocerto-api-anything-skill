# Operacoes do AutoCerto (`autocerto`)

Painel oficial: https://sistema.autocerto.com (nao .com.br).

## Somente leitura (readOnly: true)

- `listStock`: lista/filtra estoque (`query`, `placa`, `anoDe`, `anoAte`, `precoDe`, `precoAte`, `page`).
- `searchStockJson`: estoque completo em JSON com `km`, `preco`, `reservado` (`query`).
- `leadCounters`: contadores de pastas (`Pendente`, `Andamento`, `AgendadosAtrasados`, `chegaramHoje`).
- `listLeads`: lista leads por pasta (`pend`, `pri`, `semv`, `semapoio`, `and`, `atr`, `ag`, `agatr`, `aghoje`, `agfut`, `aprov`, `todos`), `busca`, `pagina`.
- `searchLeads`: busca avancada em todos os leads (`nome`, `telefone`, `veiculo`, `dataInicial`, `dataFinal`, `pagina`).
- `getLeadConversation`: mensagens e audios do lead (`id`, `antes?`).
- `getLeadNewMessages`: novas mensagens apos cursor `depois` (`id`, `depois`).
- `getLeadDetails`: detalhes completos do card (`id`).
- `getLeadHistory`: historico de negociacao (`id`).
- `listAgenda`: agendamentos de visitas/ligacoes (`pagina`).
- `listLeadStatuses`: situacoes/substatus ativos (`id`, `nome`).
- `listWhatsappTemplates`: templates aprovados de WhatsApp (`id`, `titulo`, `texto`) para um lead (`id`).

## Escrita (readOnly: false — exigem --allow-writes e confirmacao explicita)

- `scheduleLead`: agendar visita (`tipo=1`) ou ligacao (`tipo=2`) (`id`, `dia` dd/mm/aaaa, `hora` HH:MM, `tipo?`, `responsavel?`, `observacao?`, `situacao?`).
- `replyLead`: enviar mensagem ao cliente (`id`, `texto`, `canal?`: 1=WhatsApp, 2=Messenger, 3=Direct, 4=E-mail, 5=OLX).
- `sendWhatsappTemplate`: enviar template aprovado de WhatsApp (`id`, `modelo`).
- `commentLead`: adicionar nota interna na timeline sem enviar ao cliente (`id`, `texto`, `situacao?`).
- `updateLeadTemperature`: alterar temperatura (`id`, `temperatura`: 1=Frio, 2=Morno, 3=Quente).
- `updateLeadStatus`: alterar situacao (`id`, `situacao`).
- `updateLeadVehicle`: vincular veiculo do estoque (`id`, `idVeiculo`).
- `updateLeadVehicleManual`: definir veiculo manual fora do estoque (`id`, `descricao`, `preco?`).
- `completeAppointment`: concluir agendamento (`id`, `idAgendamento`, `observacao`, `como?`: 3=Realizada, 6=Nao compareceu, 2=Cancelada, 5=Reagendada, ""=Ligacao, `dia?`, `hora?`, `situacao?`).
- `confirmAppointment`: confirmar agendamento na agenda (`idAgendamento`).
- `rescheduleAppointmentTime`: alterar horario no mesmo dia (`idAgendamento`, `hora` HH:MM, `observacao?`).
