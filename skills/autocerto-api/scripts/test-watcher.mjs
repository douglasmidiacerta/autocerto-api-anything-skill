import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const watcher = fileURLToPath(new URL("watch-autocerto.mjs", import.meta.url));
const leadStore = fileURLToPath(new URL("lead-store.mjs", import.meta.url));
const leadDate = "2026-01-10T10:00:00.000Z";

function setup(t, count = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autocerto-watcher-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(dir, "fixture.json");
  const data = {
    count, leadDate, outgoing: [], authError: false, syncError: false,
    whatsappState: null, fromPortal: false, templates: [], templateAttempts: [], templateError: false,
    internalIds: [], answeredIds: [], inboundCount: 1,
  };
  const save = () => fs.writeFileSync(fixture, JSON.stringify(data));
  save();
  fs.writeFileSync(path.join(dir, "api-anything"), `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.WATCHER_TEST_FIXTURE;
const data = JSON.parse(fs.readFileSync(file));
const [, , , , op, ...args] = process.argv;
const arg = (name) => args.find((item) => item.startsWith(name + '='))?.slice(name.length + 1);
const id = Number(arg('id'));
const result = (value) => console.log(JSON.stringify({ ok: true, data: value }));
const error = (kind) => console.log(JSON.stringify({ ok: false, class: kind }));
const inbound = data.fromPortal ? [] : Array.from({ length: data.inboundCount }, (_, index) => ({
  Id: 101 + index, Chave: 'i' + (101 + index), Tipo: 4, Data: data.leadDate, Texto: 'Carro disponível?',
}));
const answered = data.answeredIds.includes(id)
  ? [{ Id: 199, Chave: 'i199', Tipo: 5, Data: data.leadDate, Texto: 'Já respondido' }]
  : [];
const items = [...inbound, ...answered, ...data.outgoing];
switch (op) {
  case 'leadCounters':
    if (data.authError) error('auth');
    else result({ pastas: { Pendente: data.count } });
    break;
  case 'listLeads': {
    const offset = (Number(arg('pagina')) - 1) * 25;
    const count = Math.min(25, Math.max(0, data.count - offset));
    result(Array.from({ length: count }, (_, i) => ({ id: offset + i + 1, status: 1, dataUltimoAndamento: data.leadDate })));
    break;
  }
  case 'searchStockJson': result([]); break;
  case 'getLeadDetails':
    if (data.syncError) error('api');
    else result({
      IdLead: id, IdVeiculo: 42, DataUltimoAndamento: data.leadDate, EstadoWhatsapp: data.whatsappState,
      Interno: data.internalIds.includes(id),
      Teor: data.fromPortal ? 'Interesse registrado pelo portal' : null,
    });
    break;
  case 'getLeadConversation': result({ Itens: items }); break;
  case 'getLeadNewMessages':
    result({ Itens: items.filter((item) => item.Id > Number(arg('depois').split('-')[0])) });
    break;
  case 'listWhatsappTemplates': result(data.templates); break;
  case 'sendWhatsappTemplate': {
    if (!args.includes('--allow-writes')) throw new Error('Expected a guarded template send');
    const payload = JSON.parse(args[args.indexOf('--json') + 1]);
    data.templateAttempts.push(payload.modelo);
    if (!data.templateError) data.outgoing.push({ Id: 102, Chave: 'i102', Tipo: 5, Data: new Date().toISOString() });
    fs.writeFileSync(file, JSON.stringify(data));
    if (data.templateError) console.log(JSON.stringify({ ok: false, error: { code: 131049 } }));
    else result({});
    break;
  }
  case 'replyLead': {
    if (!args.includes('--allow-writes')) throw new Error('Expected a guarded reply');
    const payload = JSON.parse(args[args.indexOf('--json') + 1]);
    data.outgoing.push({ Id: 102, Chave: 'i102', Tipo: 5, Data: new Date().toISOString(), Texto: payload.texto });
    fs.writeFileSync(file, JSON.stringify(data));
    result({});
    break;
  }
  default: throw new Error('Unexpected mocked operation: ' + op);
}
`, { mode: 0o700 });
  const env = {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    AUTOCERTO_REPO_DIR: dir,
    WATCHER_TEST_FIXTURE: fixture,
    WATCH_STATE_FILE: path.join(dir, "legacy.json"),
    WATCH_SERVICE_STATE_FILE: path.join(dir, "service.json"),
    WATCH_PID_FILE: path.join(dir, "watch.pid"),
    WATCH_INTERVAL_MS: "30000",
    WATCH_SETTLE_MS: "0",
    WATCH_CLAIM_TTL_MS: "2000",
  };

  function run(script, expectedStatus, ...args) {
    const result = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, expectedStatus, result.error || result.stderr || result.stdout);
    return (result.stdout.trim() || result.stderr.trim()).split("\n").filter(Boolean).map(JSON.parse);
  }

  return { env, data, save, run, fixture };
}

test("recupera lead após matar o serviço e entrega novamente após vencer a reserva", async (t) => {
  const { env, run, fixture } = setup(t);
  const child = spawn(process.execPath, [watcher, "--service"], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
  const queued = JSON.parse(line);
  assert.equal(queued.event, "activity_queued");
  child.kill("SIGKILL");
  await exited;

  assert.deepEqual(run(watcher, 0, "--service", "--once"), []);
  const [first] = run(watcher, 0, "--next");
  assert.equal(first.batchId, queued.batchId);
  assert.equal(first.events[0].lastClientMessageId, 101);
  assert.equal(first.events[0].needsReply, true);
  assert.equal(run(watcher, 0, "--next")[0].event, "no_activity");

  const payload = JSON.stringify({ id: 1, expectedLastClientMessageId: 101, texto: "Olá! Está disponível." });
  assert.equal(run(leadStore, 0, "reply", payload)[0].ok, true);
  await wait(Math.max(0, Date.parse(first.claimUntil) - Date.now()) + 10);

  const [retry] = run(watcher, 0, "--next");
  assert.equal(retry.batchId, first.batchId);
  assert.notEqual(retry.claimToken, first.claimToken);
  assert.equal(retry.events[0].needsReply, false);
  assert.equal(run(leadStore, 2, "reply", payload)[0].aborted, true);
  assert.equal(JSON.parse(fs.readFileSync(fixture)).outgoing.length, 1);
  run(watcher, 1, "--ack", first.batchId, first.claimToken);
  run(watcher, 0, "--ack", retry.batchId, retry.claimToken);
  run(watcher, 0, "--ack", retry.batchId, retry.claimToken);
  assert.equal(run(watcher, 0, "--status")[0].queuedBatches, 0);
});

test("pagina além dos 100 primeiros leads e preserva a fila durante erro de sessão", (t) => {
  const { run, data, save } = setup(t, 106);
  assert.equal(run(watcher, 0, "--service", "--once")[0].count, 106);
  const [healthy] = run(watcher, 0, "--status");
  assert.equal(healthy.pendingLeads, 106);
  assert.equal(healthy.awaitingSync, 106);
  assert.equal(healthy.queuedBatches, 1);

  data.authError = true;
  save();
  assert.equal(run(watcher, 2, "--service", "--once")[0].event, "auth_error");
  const [unavailable] = run(watcher, 0, "--status");
  assert.equal(unavailable.lastSuccessfulPollAt, healthy.lastSuccessfulPollAt);
  assert.equal(unavailable.lastError.class, "auth");
  assert.equal(unavailable.queuedBatches, 1);

  data.authError = false;
  save();
  assert.equal(run(watcher, 0, "--service", "--once")[0].event, "watcher_recovered");
  assert.equal(run(watcher, 0, "--status")[0].lastError, null);
});

test("libera a reserva se a sincronização falhar e mantém o modo legado", (t) => {
  const { run, data, save } = setup(t);
  run(watcher, 0, "--service", "--once");
  data.syncError = true;
  save();
  run(watcher, 1, "--next");
  run(watcher, 1, "--once");

  data.syncError = false;
  save();
  const [delivered] = run(watcher, 0, "--next");
  run(watcher, 0, "--release", delivered.batchId, delivered.claimToken);
  const [retry] = run(watcher, 0, "--next");
  assert.equal(retry.batchId, delivered.batchId);
  run(watcher, 0, "--ack", retry.batchId, retry.claimToken);

  assert.equal(run(watcher, 0, "--once")[0].event, "activity_detected");
  assert.equal(run(watcher, 0, "--once")[0].event, "no_changes");
});

const portalReply = JSON.stringify({ id: 1, expectedLastClientMessageId: 0, texto: "Olá! Está disponível." });

function setupPortal(t) {
  const fixture = setup(t);
  fixture.data.whatsappState = "nunca";
  fixture.data.fromPortal = true;
  fixture.data.templates = [{ id: 81, titulo: "Bem-vindo 2" }, { id: 82, titulo: "Bem Vindo" }];
  fixture.save();
  return fixture;
}

test("envia Bem Vindo 2 no primeiro contato do portal e bloqueia duplicata", (t) => {
  const { run, fixture } = setupPortal(t);
  assert.equal(run(leadStore, 0, "reply", portalReply)[0].templateId, 81);
  assert.equal(run(leadStore, 2, "reply", portalReply)[0].aborted, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture)).templateAttempts, [81]);
});

test("pede revisão se o modelo de boas-vindas não estiver disponível", (t) => {
  const { run, fixture, data, save } = setupPortal(t);
  data.templates = [{ id: 82, titulo: "Bem Vindo" }];
  save();
  assert.equal(run(leadStore, 2, "reply", portalReply)[0].reason, "welcome_template_unavailable");
  const saved = JSON.parse(fs.readFileSync(fixture));
  assert.deepEqual(saved.templateAttempts, []);
  assert.deepEqual(saved.outgoing, []);
});

test("um bloqueio registrado pelo Sistema impede o reenvio imediato", (t) => {
  const { run, fixture, data, save } = setupPortal(t);
  data.outgoing = [{
    Id: 102, Chave: "i102", Tipo: 1, Autor: "Sistema", Data: new Date().toISOString(),
    Texto: "This message was not delivered to maintain healthy ecosystem engagement.",
  }];
  save();
  const [blocked] = run(leadStore, 2, "reply", portalReply);
  assert.equal(blocked.code, 131049);
  assert.ok(Date.parse(blocked.retryNotBefore) > Date.now());
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture)).templateAttempts, []);
});

test("uma recusa 131049 da API persiste entre tentativas mesmo antes de aparecer na conversa", (t) => {
  const { run, fixture, data, save } = setupPortal(t);
  data.templateError = true;
  save();
  const [rejected] = run(leadStore, 2, "reply", portalReply);
  assert.equal(rejected.stage, "send");
  assert.equal(rejected.code, 131049);
  const [blocked] = run(leadStore, 2, "reply", portalReply);
  assert.equal(blocked.aborted, true);
  assert.equal(blocked.retryNotBefore, rejected.retryNotBefore);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture)).templateAttempts, [81]);
});

test("wait-reply entrega só o lead que precisa de resposta com as cinco mensagens e a janela fechada", (t) => {
  const { run, data, save } = setup(t, 3);
  data.internalIds = [1];
  data.answeredIds = [2];
  data.inboundCount = 7;
  data.whatsappState = "fechada";
  save();
  run(watcher, 0, "--service", "--once");
  const [activity] = run(watcher, 0, "--wait-reply", "--once");
  assert.equal(activity.event, "activity_detected");
  assert.deepEqual(activity.events.map((event) => event.lead.id), [3]);
  assert.deepEqual(activity.allPendingLeads.map((lead) => lead.id), [3]);
  const [event] = activity.events;
  assert.equal(event.lastClientMessageId, 107);
  assert.equal(event.whatsappClosed, true);
  assert.equal(event.estadoWhatsapp, "fechada");
  assert.deepEqual(event.recentMessages.map((message) => message.Id), [103, 104, 105, 106, 107]);
  assert.equal(Object.hasOwn(event, "fullConversation"), false);
  assert.equal(run(watcher, 0, "--status")[0].waitingForReply, 1);
  run(watcher, 0, "--ack", activity.batchId, activity.claimToken);
});

test("wait-reply passa por um lote interno e preserva a confirmação do próximo lote", (t) => {
  const { run, data, save } = setup(t);
  data.internalIds = [1];
  save();
  const [internalBatch] = run(watcher, 0, "--service", "--once");
  data.count = 2;
  save();
  const [replyBatch] = run(watcher, 0, "--service", "--once");

  const [activity] = run(watcher, 0, "--wait-reply", "--once");
  assert.notEqual(activity.batchId, internalBatch.batchId);
  assert.equal(activity.batchId, replyBatch.batchId);
  assert.equal(run(watcher, 0, "--status")[0].queuedBatches, 1);
  run(watcher, 0, "--ack", activity.batchId, activity.claimToken);
  assert.equal(run(watcher, 0, "--wait-reply", "--once")[0].event, "no_activity");
});

test("atalhos do Antigravity importam o diretório da skill sem iniciar sua CLI", (t) => {
  const { env, fixture } = setup(t);
  const installedModule = path.join(path.dirname(fixture), "skill instalada.mjs");
  const storeDir = path.join(path.dirname(fixture), "dados da skill");
  fs.writeFileSync(installedModule, `
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STORE_DIR = ${JSON.stringify(storeDir)};

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.error("Commands: sync | reply");
  process.exit(1);
}
`);
  delete env.AUTOCERTO_REPO_DIR;
  delete env.WATCH_SERVICE_STATE_FILE;
  delete env.WATCH_PID_FILE;
  env.AUTOCERTO_INSTALLED_LEAD_STORE = installedModule;
  const scriptsDir = path.dirname(watcher);
  const runShortcut = (name) => {
    const result = spawnSync("bash", [name, "--once"], { cwd: scriptsDir, env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.error || result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };

  const queued = runShortcut("AutoCerto-Monitor");
  assert.equal(queued.event, "activity_queued");
  assert.ok(fs.existsSync(path.join(storeDir, ".locks", "watch-service.json")));
  const received = runShortcut("AutoCerto-Atendimento");
  assert.equal(received.event, "activity_detected");
  assert.equal(received.batchId, queued.batchId);
  assert.equal(received.events[0].needsReply, true);
});
