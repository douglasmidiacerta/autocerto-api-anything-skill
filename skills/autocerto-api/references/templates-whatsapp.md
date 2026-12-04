# Templates de WhatsApp — AutoCerto

Templates enviados pelo usuario em 2026-12-04. Usar somente fora da janela de 24h do WhatsApp, via `api-anything` (`sendWhatsappTemplate`, com `id` do lead e `modelo`). Dentro da janela, usar `replyLead` com os textos aprovados em `autoatendimento.md`.

A IA decide qual template enviar conforme o contexto da conversa. Antes de enviar, consultar `listWhatsappTemplates(id)` para o lead e confirmar o `modelo` (ID) correspondente ao nome do template. Nunca enviar texto livre fora da janela.

## Substituicoes

- "Tiago" nos textos e o nome de exemplo. Substituir sempre pelo nome real do cliente.
- No template "Follow Up - Boa noite", o "G" do exemplo enviado era o nome do lead. O template inclui o nome do cliente apos a saudacao.
- "FIAT UNO - 2012" no "Bem vindo 2" e o veiculo de exemplo. Substituir pelo veiculo real de interesse do lead (marca, modelo e ano), confirmado no estoque com `searchStockJson`.
- Manter "loja", nunca usar `patio`.

## Bem vindo

Contexto: primeiro contato, lead novo, ainda sem veiculo identificado, janela fechada.

Texto: "Ola, [nome], me chamo douglas da loja Acertt Car. Como posso ajudar?"

## Bem vindo 2

Contexto: primeiro contato, lead novo, com veiculo de interesse ja identificado.

Texto: "Ola, [nome], aqui e o douglas da Acertt Car, tudo bem? Vi que se interessou pelo [veiculo - ano], como posso te ajudar?"

## Follow Up - Bom dia

Contexto: conversa ja iniciada ha alguns dias sobre troca de carro, cliente sem resposta, e o envio acontece de manha.

Texto: "Bom dia! Nos conversamos esses dias sobre a troca do seu carro. Posso falar com voce rapidinho? Estou com algumas novidades e acredito que podem ser bem interessantes para voce. Tem um minutinho?"

## Follow Up - Boa tarde

Contexto: conversa ja iniciada ha alguns dias sobre troca de carro, cliente sem resposta, e o envio acontece a tarde.

Texto: "Boa tarde! Nos conversamos esses dias sobre a troca do seu carro. Posso falar com voce rapidinho? Estou com algumas novidades e acredito que podem ser bem interessantes para voce. Tem um minutinho?"

## Follow Up - Boa noite

Contexto: conversa ja iniciada ha alguns dias sobre troca de carro, cliente sem resposta, e o envio acontece a noite.

Texto: "Boa noite, [nome]! Nos conversamos esses dias sobre a troca do seu carro. Posso falar com voce rapidinho? Estou com algumas novidades e acredito que podem ser bem interessantes para voce. Tem um minutinho?"

Observacao: no exemplo enviado pelo usuario, o "G" apos "Boa noite!" era o nome do lead, nao um erro de digitacao. Por isso o template inclui o nome do cliente apos a saudacao.

## Follow Up - Reativar cliente

Contexto: cliente sumiu, nao respondeu a mensagem anterior, conversa esfriando. Usar com parcimonia, uma vez por lead, e nao em sequencia com os follow-ups de bom dia/boa tarde/boa noite.

Texto: "Oi, [nome]! Passando aqui porque nao queria deixar nossa conversa morrer. Voce chegou a ver minha mensagem anterior? Se fizer sentido pra voce, me fala e a gente resolve isso rapidinho. Se nao for o momento, pode me falar tambem, sem problema nenhum. So nao quero ficar te perseguindo a toa."

Observacao: o usuario enviou este template duas vezes, uma com e uma sem emoji no final. Usar a versao sem emoji como padrao; a versao com emoji e a mesma mensagem, apenas mais informal.

## Regra de decisao

1. Ler o historico recente do lead (ultimos 2 dias) antes de escolher.
2. Se for primeiro contato e nao houver veiculo identificado, usar "Bem vindo".
3. Se for primeiro contato e houver veiculo identificado, usar "Bem vindo 2".
4. Se ja houve conversa sobre troca e o cliente ficou sem responder, usar o Follow Up do periodo do dia (Bom dia / Boa tarde / Boa noite).
5. Se o cliente ja ignorou um follow-up anterior, usar "Reativar cliente" em vez de repetir outro follow-up.
6. Nunca enviar dois templates em sequencia para o mesmo lead sem resposta do cliente entre eles.
