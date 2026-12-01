import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  callAutocerto,
  hasUnansweredClientMessage,
  loadLeadStore,
  normalizeRows,
  REPO_DIR,
  STORE_JSON_PATH,
  STORE_MD_PATH,
  syncLeadToStore,
  withFileLock,
} from "./lead-store.mjs";

const INTERVAL_MS = Number(process.env.WATCH_INTERVAL_MS || 120_000);
const CLAIM_TTL_MS = Number(process.env.WATCH_CLAIM_TTL_MS || 1_800_000);
const STATE_DIR = path.join(REPO_DIR, ".locks");
const STATE_FILE = process.env.WATCH_STATE_FILE || path.join(STATE_DIR, "watch-state.json");
const SERVICE_STATE_FILE = process.env.WATCH_SERVICE_STATE_FILE || path.join(STATE_DIR, "watch-service.json");
const PID_FILE = process.env.WATCH_PID_FILE || path.join(STATE_DIR, "watch-autocerto.pid");
const MAX_CONSECUTIVE_ERRORS = 3;
const LEADS_PER_PAGE = 25;

const FOLDER_MONITORS = [
  { counterKey: "Pendente", pasta: "pend" },
  { counterKey: "PrimeiroAtendimento", pasta: "pri" },
  { counterKey: "SemVendedor", pasta: "semv" },
  { counterKey: "SemApoio", pasta: "semapoio" },
  { counterKey: "AgendadosAtrasados", pasta: "agatr" },
];

const COUNT_ONLY_MONITORS = ["PendenteFinalizacao"];

const args = new Set(process.argv.slice(2));
const command = process.argv[2];
const SEED_MODE = args.has("--seed");
const ONCE_MODE = args.has("--once");
const SERVICE_MODE = args.has("--service");
const DRY_CATEGORIZE = args.has("--dry-categorize");
const REPLY_ONLY_MODE = command === "--wait-reply";
const COMPACT_MODE = REPLY_ONLY_MODE || args.has("--compact");

let consecutiveErrors = 0;

function normText(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWord(haystackNorm, wordNorm) {
  if (!wordNorm) return false;
  const re = new RegExp(`(^|[^A-Z0-9])${escapeRegex(wordNorm)}([^A-Z0-9]|$)`);
  return re.test(haystackNorm);
}

function matchVehicleInStock(texts, stockList) {
  const combinedRaw = texts.filter(Boolean).join(" \n ");
  const text = normText(combinedRaw);
  if (!text.trim() || !Array.isArray(stockList) || stockList.length === 0) {
    return { matched: null, candidates: [], reason: "no_text_or_stock" };
  }

  const compactText = text.replace(/[^A-Z0-9]/g, "");
  for (const v of stockList) {
    const plateCompact = normText(v.placa).replace(/[^A-Z0-9]/g, "");
    if (plateCompact.length >= 7 && compactText.includes(plateCompact)) {
      return { matched: v, candidates: [v], reason: "exact_plate" };
    }
  }

  const modelMatched = stockList.filter((v) => {
    const mod = normText(v.modelo).trim();
    if (!mod) return false;
    if (mod === "HB20" && hasWord(text, "HB20S")) return false;
    if (hasWord(text, mod)) return true;
    const noHyphen = mod.replace(/-/g, " ");
    const compactMod = mod.replace(/-/g, "");
    return hasWord(text, noHyphen) || (compactMod.length >= 4 && hasWord(text, compactMod));
  });

  if (modelMatched.length === 0) {
    return { matched: null, candidates: [], reason: "no_model_mentioned" };
  }

  if (modelMatched.length === 1) {
    return { matched: modelMatched[0], candidates: modelMatched, reason: "unique_model_in_stock" };
  }

  const scored = modelMatched.map((v) => {
    let score = 0;
    const anoMod = String(v.anoModelo || "");
    const anoFab = String(v.anoFabricacao || "");
    if (anoMod && hasWord(text, anoMod)) score += 10;
    else if (anoFab && hasWord(text, anoFab)) score += 8;

    const verTokens = normText(v.versao)
      .split(/[^A-Z0-9.]+/)
      .filter((t) => t.length >= 2 && !["FLEX", "4P", "2P", "8V", "12V", "16V", "DE"].includes(t));

    for (const tok of verTokens) {
      if (hasWord(text, tok)) score += 3;
    }
    if (hasWord(text, "AUTOMATICO") || hasWord(text, "AUT") || hasWord(text, "AT6") || hasWord(text, "CVT")) {
      if (/AUTOMATICO|AT6|CVT/.test(normText(v.versao))) score += 4;
    }
    if (hasWord(text, "MANUAL") && /MANUAL/.test(normText(v.versao))) {
      score += 3;
    }
    return { vehicle: v, score };
  });

  scored.sort((a, b) => b.score - a.score);
  if (scored[0].score > 0 && scored[0].score > scored[1].score) {
    return {
      matched: scored[0].vehicle,
      candidates: scored.map((s) => s.vehicle),
      reason: `scored_match(${scored[0].score}>${scored[1].score})`,
    };
  }

  return {
    matched: null,
    candidates: scored.map((s) => s.vehicle),
    reason: "ambiguous_model_candidates",
  };
}

function leadFingerprint(lead) {
  return [
    lead.dataUltimoAndamento || "",
    lead.status ?? "",
    lead.subStatus ?? "",
    lead.dataAgendamento || "",
    lead.responsavel || "",
  ].join("|");
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      updatedAt: parsed.updatedAt || null,
      folders: parsed.folders && typeof parsed.folders === "object" ? parsed.folders : {},
      counters: parsed.counters && typeof parsed.counters === "object" ? parsed.counters : {},
    };
  } catch {
    return { updatedAt: null, folders: {}, counters: {} };
  }
}

function saveState(state, file = STATE_FILE) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), { mode: 0o600, flush: true });
  fs.renameSync(tmpFile, file);
}

async function fetchFolderLeads(pasta, expectedCount) {
  const leads = new Map();
  const pages = Math.ceil(expectedCount / LEADS_PER_PAGE);
  for (let pagina = 1; pagina <= pages; pagina++) {
    const res = await callAutocerto("listLeads", { pasta, pagina });
    requireApiSuccess(res, "listLeads");
    const pageRows = normalizeRows(res.data);
    const previousSize = leads.size;
    for (const lead of pageRows) leads.set(String(lead.id), lead);
    if (pageRows.length < LEADS_PER_PAGE) break;
    if (leads.size === previousSize) throw new Error(`Página repetida na fila ${pasta} (${pagina})`);
  }
  return [...leads.values()];
}

function requireApiSuccess(result, operation) {
  if (result.ok) return;
  const error = new Error(`${operation} falhou`);
  error.apiClass = result.class || "api";
  error.operation = operation;
  throw error;
}

async function fetchStockSafe() {
  try {
    const res = await callAutocerto("searchStockJson", { query: "" });
    if (!res.ok) return [];
    return normalizeRows(res.data);
  } catch {
    return [];
  }
}

function buildLeadSummary(lead) {
  return {
    id: lead.id,
    nome: lead.nome,
    telefone: lead.telefone,
    midia: lead.midia,
    carro: lead.carro,
    versao: lead.versao || null,
    placa: lead.placa || null,
    anoModelo: lead.anoModelo || null,
    preco: lead.preco ?? null,
    termometro: lead.termometro,
    dataUltimoAndamento: lead.dataUltimoAndamento,
    needsVehicleCategorization: !lead.carro,
  };
}

function replyContext(entry) {
  const estadoWhatsapp = entry.info?.estadoWhatsapp ?? null;
  const interno = Boolean(entry.info?.interno);
  return {
    interno,
    needsReply: !interno && hasUnansweredClientMessage(entry),
    estadoWhatsapp,
    whatsappClosed: String(estadoWhatsapp ?? "").trim().toLowerCase() === "fechada",
  };
}

const SETTLE_MS = Number(process.env.WATCH_SETTLE_MS || 4_000);

async function syncAndCategorizeTriggeredLeads(events, allPendingLeads) {
  if (!ONCE_MODE && SETTLE_MS > 0) await wait(SETTLE_MS);
  const stockList = await fetchStockSafe();

  const idsToSync = new Set();
  for (const ev of events) {
    if (ev.lead?.id) idsToSync.add(Number(ev.lead.id));
  }
  const triggeredIds = new Set(idsToSync);
  for (const p of allPendingLeads) {
    if (p.id) idsToSync.add(Number(p.id));
  }

  const enrichmentByLead = new Map();
  for (const leadId of idsToSync) {
    const synced = await syncLeadToStore(leadId);
    if (!synced.ok) {
      if (triggeredIds.has(leadId)) requireApiSuccess(synced, "syncLeadToStore");
      continue;
    }

    let entry = synced.entry;
    const info = entry.info || {};
    let autoCategorize = null;

    const currentlyHasVehicle = Boolean(info.idVeiculo || info.veiculoLead);
    if (!info.interno && !currentlyHasVehicle && stockList.length > 0) {
      const clientTextsNewestFirst = (entry.items || [])
        .filter((m) => m.Chave !== "teor" && !m.EhAgendamento && (m.Tipo === 4 || m.Tipo === 8))
        .map((m) => m.Texto)
        .reverse();

      const searchOrder = [
        ...clientTextsNewestFirst,
        info.teor,
        info.teorAnexoTitulo,
      ].filter(Boolean);

      let matchRes = { matched: null, candidates: [], reason: "no_text" };
      for (const textPiece of searchOrder) {
        matchRes = matchVehicleInStock([textPiece], stockList);
        if (matchRes.matched || matchRes.candidates.length > 0) break;
      }
      if (!matchRes.matched && matchRes.candidates.length === 0 && searchOrder.length > 1) {
        matchRes = matchVehicleInStock(searchOrder, stockList);
      }

      if (matchRes.matched) {
        const v = matchRes.matched;
        if (DRY_CATEGORIZE) {
          autoCategorize = {
            applied: false,
            dry: true,
            reason: matchRes.reason,
            vehicle: v,
          };
        } else {
          try {
            const writeRes = await callAutocerto(
              "updateLeadVehicle",
              { id: Number(leadId), idVeiculo: Number(v.id) },
              { allowWrites: true }
            );
            autoCategorize = {
              applied: Boolean(writeRes?.ok),
              reason: matchRes.reason,
              vehicle: v,
              writeResponse: writeRes?.data || null,
            };
            if (writeRes?.ok) {
              const resynced = await syncLeadToStore(leadId);
              if (resynced.ok) entry = resynced.entry;
            }
          } catch (err) {
            autoCategorize = {
              applied: false,
              reason: matchRes.reason,
              vehicle: v,
              error: err?.message || String(err),
            };
          }
        }
      } else {
        autoCategorize = {
          applied: false,
          reason: matchRes.reason,
          candidates: matchRes.candidates.slice(0, 5),
        };
      }
    }

    enrichmentByLead.set(leadId, {
      entry,
      autoCategorize,
    });
  }


  for (const ev of events) {
    const info = ev.lead?.id ? enrichmentByLead.get(Number(ev.lead.id)) : null;
    if (info) {
      const e = info.entry;
      ev.lastClientMessageId = e.lastClientMessageId;
      Object.assign(ev, replyContext(e));
      ev.totalConversationItems = e.items.length;
      if (COMPACT_MODE) {
        ev.recentMessages = e.items.slice(-5);
      } else {
        ev.lastMessage = e.items.at(-1) ?? null;
        ev.fullConversation = e.items;
      }
      ev.details = e.info;
      ev.autoCategorize = info.autoCategorize;
      if (e.info.idVeiculo) {
        ev.lead.carro = [e.info.veiculoMarca, e.info.veiculoModelo, e.info.veiculoVersao]
          .filter(Boolean)
          .join(" ");
        ev.lead.placa = e.info.placa;
        ev.lead.anoModelo = e.info.anoModelo ? String(e.info.anoModelo) : null;
        ev.lead.preco = e.info.precoAtual;
        ev.lead.needsVehicleCategorization = false;
      }
      if (e.info.dataUltimoAndamento) {
        ev.lead.dataUltimoAndamento = e.info.dataUltimoAndamento;
      }
    }
  }

  for (const p of allPendingLeads) {
    const info = enrichmentByLead.get(Number(p.id));
    if (info) {
      p.lastClientMessageId = info.entry.lastClientMessageId;
      Object.assign(p, replyContext(info.entry));
      p.totalConversationItems = info.entry.items.length;
    }
  }

  return enrichmentByLead;
}

async function scanFolders(prevState, { seedOnly = false } = {}) {
  const countersRes = await callAutocerto("leadCounters");
  requireApiSuccess(countersRes, "leadCounters");

  const pastas = countersRes.data?.pastas;
  if (!pastas || typeof pastas !== "object" || Array.isArray(pastas)) {
    throw new Error("Contadores das filas ausentes na resposta da API");
  }
  const nextState = {
    updatedAt: new Date().toISOString(),
    folders: {},
    counters: {},
  };

  const events = [];
  let allPendingLeads = [];

  for (const { counterKey, pasta } of FOLDER_MONITORS) {
    const count = Number(pastas[counterKey] || 0);
    const prevFolder = prevState.folders[pasta] || {};

    if (count <= 0) {
      nextState.folders[pasta] = {};
      continue;
    }

    const leads = await fetchFolderLeads(pasta, count);
    if (pasta === "pend") {
      allPendingLeads = leads.map(buildLeadSummary);
    }

    const currentFolder = {};
    for (const lead of leads) {
      const idStr = String(lead.id);
      const fp = leadFingerprint(lead);
      currentFolder[idStr] = {
        nome: lead.nome || null,
        telefone: lead.telefone || null,
        midia: lead.midia || null,
        dataUltimoAndamento: lead.dataUltimoAndamento || null,
        fp,
      };

      if (!seedOnly) {
        const prevEntry = prevFolder[idStr];
        if (!prevEntry) {
          events.push({
            type: "new_in_folder",
            pasta,
            counterKey,
            lead: buildLeadSummary(lead),
          });
        } else if (prevEntry.fp !== fp) {
          events.push({
            type: "updated_in_folder",
            pasta,
            counterKey,
            previousAt: prevEntry.dataUltimoAndamento,
            lead: buildLeadSummary(lead),
          });
        }
      }
    }

    nextState.folders[pasta] = currentFolder;
  }

  for (const counterKey of COUNT_ONLY_MONITORS) {
    const count = Number(pastas[counterKey] || 0);
    const prevCount = Number(prevState.counters[counterKey] || 0);
    nextState.counters[counterKey] = count;

    if (!seedOnly && count > prevCount) {
      events.push({
        type: "counter_increased",
        counterKey,
        previousCount: prevCount,
        currentCount: count,
      });
    }
  }

  return { nextState, events, allPendingLeads, pastas, chegaramHoje: countersRes.data.chegaramHoje ?? null };
}

async function runPoll({ seedOnly = false } = {}) {
  const { nextState, events, allPendingLeads, pastas, chegaramHoje } = await scanFolders(loadState(), { seedOnly });

  if (seedOnly) {
    saveState(nextState);
    console.log(
      JSON.stringify({
        event: "seeded",
        at: nextState.updatedAt,
        stateFile: STATE_FILE,
        pastas,
      })
    );
    return { triggered: true };
  }

  if (events.length > 0) {
    const enrichmentByLead = await syncAndCategorizeTriggeredLeads(events, allPendingLeads);

    // Refresh saved fingerprints if autoCategorize updated DataUltimoAndamento on the server
    for (const folderMap of Object.values(nextState.folders)) {
      for (const [idStr, saved] of Object.entries(folderMap)) {
        const info = enrichmentByLead.get(Number(idStr));
        const d = info?.entry?.info;
        if (info?.autoCategorize?.applied && d) {
          saved.dataUltimoAndamento = d.dataUltimoAndamento || saved.dataUltimoAndamento;
          saved.fp = leadFingerprint({
            dataUltimoAndamento: d.dataUltimoAndamento,
            status: d.status,
            subStatus: d.subStatus,
            dataAgendamento: d.dataAgendamento,
            responsavel: d.responsavel,
          });
        }
      }
    }
    await emitActivity({ at: nextState.updatedAt, events, allPendingLeads, pastas, chegaramHoje });
    saveState(nextState);
    return { triggered: true };
  }

  saveState(nextState);
  return { triggered: false, pastas };
}

function emitActivity(payload) {
  const line = JSON.stringify({ event: "activity_detected", storeMdPath: STORE_MD_PATH, storeJsonPath: STORE_JSON_PATH, ...payload });
  return new Promise((resolve, reject) => {
    process.stdout.write(`${line}\n`, (error) => error ? reject(error) : resolve());
  });
}

function readServiceState() {
  let content;
  try {
    content = fs.readFileSync(SERVICE_STATE_FILE, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return { snapshot: { folders: {}, counters: {} }, queue: [], allPendingLeads: [] };
  }
  const state = JSON.parse(content);
  if (!state.snapshot?.folders || !state.snapshot?.counters || !Array.isArray(state.queue) || !Array.isArray(state.allPendingLeads)) {
    throw new Error("Estado da fila do watcher inválido");
  }
  return state;
}

function updateServiceState(update) {
  return withFileLock("watch-service-state", () => {
    const state = readServiceState();
    const outcome = update(state);
    if (outcome !== undefined) saveState(state, SERVICE_STATE_FILE);
    return outcome;
  });
}

function describeError(error) {
  const kind = error.apiClass || "watcher";
  return {
    event: kind === "auth" || kind === "blocked" ? "auth_error" : "watcher_error",
    at: new Date().toISOString(),
    class: kind,
    operation: error.operation || null,
    ...(error.code ? { code: error.code } : {}),
  };
}

async function pollService() {
  do {
    try {
      const { nextState, events, allPendingLeads, pastas, chegaramHoje } = await scanFolders(readServiceState().snapshot);
      const outcome = await updateServiceState((state) => {
        const recovered = Boolean(state.lastError);
        Object.assign(state, { snapshot: nextState, allPendingLeads, pastas, chegaramHoje, lastError: null });
        if (!events.length) return { recovered };
        const batch = { id: randomUUID(), at: nextState.updatedAt, events };
        state.queue.push(batch);
        return { id: batch.id, count: events.length, recovered };
      });
      if (outcome.recovered) console.log(JSON.stringify({ event: "watcher_recovered", at: nextState.updatedAt }));
      if (outcome.id) {
        console.log(JSON.stringify({ event: "activity_queued", batchId: outcome.id, count: outcome.count }));
      }
    } catch (error) {
      const details = describeError(error);
      const changed = await updateServiceState((state) => {
        const previous = state.lastError;
        state.lastError = details;
        return previous?.class !== details.class || previous?.operation !== details.operation;
      });
      if (changed || ONCE_MODE) console.error(JSON.stringify(details));
      if (ONCE_MODE) {
        process.exitCode = details.event === "auth_error" ? 2 : 1;
        return;
      }
    }
    if (!ONCE_MODE) await wait(INTERVAL_MS);
  } while (!ONCE_MODE);
}

function completeBatch(action, id, token) {
  if (!id || !token) throw new Error(`Uso: ${action} <batchId> <claimToken>`);
  return updateServiceState((state) => {
    if (action === "--ack" && state.lastAck?.id === id && state.lastAck?.token === token) return true;
    const batch = state.queue[0];
    if (batch?.id !== id || batch.claim?.token !== token) throw new Error("Lote ou token de processamento inválido");
    if (action === "--release") {
      delete batch.claim;
    } else {
      state.queue.shift();
      state.lastAck = { id, token };
    }
    return true;
  });
}

async function nextBatch(waitForActivity) {
  while (true) {
    const delivery = await updateServiceState((state) => {
      const batch = state.queue[0];
      if (!batch || batch.claim?.until > Date.now()) return undefined;
      batch.claim = { token: randomUUID(), until: Date.now() + CLAIM_TTL_MS };
      return { batch, allPendingLeads: state.allPendingLeads, pastas: state.pastas, chegaramHoje: state.chegaramHoje };
    });
    if (delivery) {
      const { batch, allPendingLeads, pastas, chegaramHoje } = delivery;
      try {
        if (!REPLY_ONLY_MODE || batch.events.some((event) => event.lead?.id)) {
          await syncAndCategorizeTriggeredLeads(batch.events, allPendingLeads);
        }
        const events = REPLY_ONLY_MODE ? batch.events.filter((event) => event.needsReply) : batch.events;
        if (events.length === 0) {
          await completeBatch("--ack", batch.id, batch.claim.token);
          continue;
        }
        await emitActivity({
          batchId: batch.id,
          claimToken: batch.claim.token,
          claimUntil: new Date(batch.claim.until).toISOString(),
          at: batch.at,
          events,
          allPendingLeads: REPLY_ONLY_MODE ? allPendingLeads.filter((lead) => lead.needsReply) : allPendingLeads,
          pastas,
          chegaramHoje,
        });
      } catch (error) {
        await updateServiceState((state) => {
          const current = state.queue[0];
          if (current?.id !== batch.id || current.claim?.token !== batch.claim.token) return undefined;
          delete current.claim;
          return true;
        });
        throw error;
      }
      return;
    }
    if (!waitForActivity) {
      console.log(JSON.stringify({ event: "no_activity" }));
      return;
    }
    await wait(2_000);
  }
}

function serviceStatus() {
  const state = readServiceState();
  const store = loadLeadStore();
  let waitingForReply = 0;
  let awaitingSync = 0;
  let oldestWaitingAt = Infinity;
  for (const lead of state.allPendingLeads) {
    const entry = store.leads[lead.id];
    if (!entry || entry.info?.dataUltimoAndamento !== lead.dataUltimoAndamento) {
      awaitingSync++;
      continue;
    }
    if (replyContext(entry).needsReply) {
      waitingForReply++;
      const at = Date.parse(entry.lastClientMessageAt || entry.info?.dataLead);
      if (Number.isFinite(at)) oldestWaitingAt = Math.min(oldestWaitingAt, at);
    }
  }
  const lastSuccessfulPollAt = state.snapshot.updatedAt ?? null;
  return {
    event: "watcher_status",
    lastSuccessfulPollAt,
    stale: !lastSuccessfulPollAt || Date.now() - Date.parse(lastSuccessfulPollAt) > 2 * INTERVAL_MS,
    lastError: state.lastError ?? null,
    pendingLeads: state.allPendingLeads.length,
    waitingForReply,
    awaitingSync,
    oldestWaitingMinutes: Number.isFinite(oldestWaitingAt) ? Math.max(0, Math.floor((Date.now() - oldestWaitingAt) / 60_000)) : null,
    queuedBatches: state.queue.length,
    oldestQueuedAt: state.queue[0]?.at ?? null,
  };
}

async function checkOnce() {
  try {
    const outcome = await runPoll({ seedOnly: SEED_MODE });
    consecutiveErrors = 0;
    if (SEED_MODE || outcome.triggered) {
      process.exit(0);
    }
    if (ONCE_MODE) {
      console.log(
        JSON.stringify({
          event: "no_changes",
          at: new Date().toISOString(),
          pastas: outcome.pastas,
        })
      );
      process.exit(0);
    }
  } catch (err) {
    consecutiveErrors += 1;
    const details = describeError(err);
    if (details.event === "auth_error") {
      console.log(JSON.stringify(details));
      process.exitCode = 2;
      return;
    }
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      console.log(
        JSON.stringify({
          event: "watcher_error",
          at: new Date().toISOString(),
          consecutiveErrors,
          message: err?.message || String(err),
        })
      );
      process.exitCode = 1;
      return;
    }
    if (SEED_MODE || ONCE_MODE) {
      console.log(
        JSON.stringify({
          event: "watcher_error",
          at: new Date().toISOString(),
          message: err?.message || String(err),
        })
      );
      process.exitCode = 1;
      return;
    }
  }

  setTimeout(checkOnce, INTERVAL_MS);
}

function acquireWatcherPidLock() {
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  let existingPid;
  try {
    existingPid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
    let running = true;
    try {
      process.kill(existingPid, 0);
    } catch (error) {
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
      running = error.code === "EPERM";
    }
    if (running) {
      console.log(JSON.stringify({ event: "watcher_already_running", existingPid, pidFile: PID_FILE }));
      return false;
    }
  }
  fs.writeFileSync(PID_FILE, String(process.pid), "utf8");
  const cleanup = () => {
    try {
      const cur = Number(fs.readFileSync(PID_FILE, "utf8").trim());
      if (cur === process.pid) fs.rmSync(PID_FILE, { force: true });
    } catch {
      // ignore
    }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  return true;
}

async function main() {
  const [, id, token] = process.argv.slice(2);
  if (command === "--status") {
    console.log(JSON.stringify(serviceStatus()));
    return;
  }
  if (command === "--ack" || command === "--release") {
    await completeBatch(command, id, token);
    console.log(JSON.stringify({ event: command === "--ack" ? "activity_acknowledged" : "activity_released", batchId: id }));
    return;
  }
  if (command === "--next" || command === "--wait-next" || REPLY_ONLY_MODE) {
    await nextBatch(command !== "--next" && !ONCE_MODE);
    return;
  }
  if (!Number.isFinite(INTERVAL_MS) || INTERVAL_MS <= 0 || !Number.isFinite(CLAIM_TTL_MS) || CLAIM_TTL_MS <= 0) {
    throw new Error("WATCH_INTERVAL_MS e WATCH_CLAIM_TTL_MS devem ser positivos");
  }
  if (SERVICE_MODE && SEED_MODE) throw new Error("Use --service ou --seed separadamente");
  if (!SEED_MODE && (!ONCE_MODE || SERVICE_MODE)) {
    const acquired = await withFileLock("watcher-start", acquireWatcherPidLock);
    if (!acquired) return;
  }
  if (SERVICE_MODE) await pollService();
  else await checkOnce();
}

main().catch((error) => {
  const details = describeError(error);
  console.error(JSON.stringify({ ...details, message: error.message }));
  process.exitCode = details.event === "auth_error" ? 2 : 1;
});
