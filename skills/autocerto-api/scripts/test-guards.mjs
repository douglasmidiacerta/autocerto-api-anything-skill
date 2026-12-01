import assert from "node:assert/strict";
import {
  evaluateReplyGuards,
  getStoreRepliesAfterClient,
  hasUnansweredClientMessage,
  withFileLock,
} from "./lead-store.mjs";

// 1. Reproduces Gefson Braga's duplicate bug (00:54:44 vs 00:54:57)
const gefsonAfterFirstStoreReply = {
  id: 51882658,
  lastClientMessageId: 358882682,
  info: { nome: "Gefson Braga" },
  items: [
    { Id: 0, Chave: "teor", EhAgendamento: false, Tipo: 4, Texto: "OI! Quero saber mais sobre FIAT ARGO" },
    { Id: 358882631, EhAgendamento: false, Tipo: 5, Texto: "Olá, Gefson!" },
    { Id: 358882682, EhAgendamento: false, Tipo: 4, Texto: "Quero financiar" },
    { Id: 358882733, EhAgendamento: false, Tipo: 5, Texto: "Perfeito, Gefson! Me passa CPF..." },
  ],
};

assert.equal(getStoreRepliesAfterClient(gefsonAfterFirstStoreReply).length, 1);
assert.equal(hasUnansweredClientMessage(gefsonAfterFirstStoreReply), false);

const guardDuplicate = evaluateReplyGuards({
  entry: gefsonAfterFirstStoreReply,
  expectedLastClientMessageId: 358882682,
  texto: "Perfeito, Gefson! Faço a simulação...",
  journal: {},
});
assert.equal(guardDuplicate.allowed, false);
assert.equal(guardDuplicate.reason, "already_replied_after_client_message");

// 2. Client replied again (358882786) -> allowed
const gefsonWithNewClientReply = {
  ...gefsonAfterFirstStoreReply,
  lastClientMessageId: 358882786,
  items: [
    ...gefsonAfterFirstStoreReply.items,
    { Id: 358882786, EhAgendamento: false, Tipo: 4, Texto: "05833860679\n15/03/1982\nSem entrada" },
  ],
};
assert.equal(hasUnansweredClientMessage(gefsonWithNewClientReply), true);

const guardAllowed = evaluateReplyGuards({
  entry: gefsonWithNewClientReply,
  expectedLastClientMessageId: 358882786,
  texto: "Recebido, Gefson! Já vou rodar sua simulação.",
  journal: {},
});
assert.equal(guardAllowed.allowed, true);

// 3. Stale expectedLastClientMessageId -> blocked (new_client_message_detected_before_send)
const guardRace = evaluateReplyGuards({
  entry: gefsonWithNewClientReply,
  expectedLastClientMessageId: 358882682,
  texto: "Texto antigo",
  journal: {},
});
assert.equal(guardRace.allowed, false);
assert.equal(guardRace.reason, "new_client_message_detected_before_send");
assert.equal(guardRace.unseenClientMessages.length, 1);

// 4. Local journal blocks rapid retry even before AutoCerto lists the sent item
const now = Date.now();
const guardJournal = evaluateReplyGuards({
  entry: gefsonWithNewClientReply,
  expectedLastClientMessageId: 358882786,
  texto: "Recebido, Gefson! Já vou rodar sua simulação.",
  journal: {
    "51882658": {
      lastRepliedClientMessageId: 358882786,
      sentAt: now - 2000,
      normalizedText: "recebido, gefson! já vou rodar sua simulação.",
    },
  },
  nowMs: now,
});
assert.equal(guardJournal.allowed, false);
assert.equal(guardJournal.reason, "already_replied_in_local_journal");

// 5. Followup mode blocks within cooldown, allows after cooldown with new text
const guardCooldown = evaluateReplyGuards({
  entry: gefsonAfterFirstStoreReply,
  expectedLastClientMessageId: 358882682,
  texto: "Oi Gefson, conseguiu ver minha mensagem?",
  allowFollowup: true,
  journal: {
    "51882658": {
      lastRepliedClientMessageId: 358882682,
      sentAt: now - 10_000,
      normalizedText: "perfeito, gefson! me passa cpf...",
    },
  },
  nowMs: now,
});
assert.equal(guardCooldown.allowed, false);
assert.equal(guardCooldown.reason, "duplicate_cooldown_active");

const guardFollowupAllowed = evaluateReplyGuards({
  entry: gefsonAfterFirstStoreReply,
  expectedLastClientMessageId: 358882682,
  texto: "Oi Gefson, conseguiu ver minha mensagem?",
  allowFollowup: true,
  journal: {
    "51882658": {
      lastRepliedClientMessageId: 358882682,
      sentAt: now - 200_000,
      normalizedText: "perfeito, gefson! me passa cpf...",
    },
  },
  nowMs: now,
});
assert.equal(guardFollowupAllowed.allowed, true);

// 6. Exclusive file lock serializes concurrent workers
const trace = [];
await Promise.all([
  withFileLock("test-concurrency", async () => {
    trace.push("A-enter");
    await new Promise((r) => setTimeout(r, 80));
    trace.push("A-exit");
  }),
  withFileLock("test-concurrency", async () => {
    trace.push("B-enter");
    await new Promise((r) => setTimeout(r, 20));
    trace.push("B-exit");
  }),
]);
assert.equal(
  (trace[0] === "A-enter" && trace[1] === "A-exit" && trace[2] === "B-enter" && trace[3] === "B-exit") ||
    (trace[0] === "B-enter" && trace[1] === "B-exit" && trace[2] === "A-enter" && trace[3] === "A-exit"),
  true,
  `Unexpected lock interleaving: ${JSON.stringify(trace)}`
);

console.log(JSON.stringify({ ok: true, testsPassed: 6 }));
