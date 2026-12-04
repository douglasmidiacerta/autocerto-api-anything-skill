import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  callAutocerto,
  hasUnansweredClientMessage,
  loadLeadStore,
  normalizeRows,
  safeReplyLead,
  STORE_DIR,
  saveLeadStore,
  STORE_JSON_PATH,
  STORE_MD_PATH,
  syncLeadToStore,
  withFileLock,
} from "./lead-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTERVAL_MS = Number(process.env.WATCH_INTERVAL_MS || 60_000);
const STATE_DIR = path.join(STORE_DIR, ".locks");
const STATE_FILE = process.env.WATCH_STATE_FILE || path.join(STATE_DIR, "watch-state.json");
const PID_FILE = process.env.WATCH_PID_FILE || path.join(STATE_DIR, "watch-autocerto.pid");
const MAX_CONSECUTIVE_ERRORS = 3;

const FOLDER_MONITORS = [
  { counterKey: "Pendente", pasta: "pend" },
  { counterKey: "PrimeiroAtendimento", pasta: "pri" },
  { counterKey: "SemVendedor", pasta: "semv" },
  { counterKey: "SemApoio", pasta: "semapoio" },
  { counterKey: "AgendadosAtrasados", pasta: "agatr" },
];

const COUNT_ONLY_MONITORS = ["PendenteFinalizacao"];

const args = new Set(process.argv.slice(2));
const SEED_MODE = args.has("--seed");
const ONCE_MODE = args.has("--once");
const DRY_CATEGORIZE = args.has("--dry-categorize");
// Autoatendimento: desligado por padrao. Ligar somente no ambiente onde o
// watcher ja funciona, com WATCH_AUTO_REPLY=1 ou --auto-reply. Com
// --dry-reply, apenas mostra o que seria enviado, sem enviar nada.
const AUTO_REPLY =
  process.env.WATCH_AUTO_REPLY === "1" || args.has("--auto-reply");
const DRY_REPLY = args.has("--dry-reply");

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

function saveState(state) {
  const dir = path.dirname(STATE_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${STATE_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpFile, STATE_FILE);
}

async function fetchFolderLeads(pasta, expectedCount) {
  const leads = [];
  const maxPages = expectedCount > 25 ? Math.min(4, Math.ceil(expectedCount / 25)) : 1;
  for (let pagina = 1; pagina <= maxPages; pagina++) {
    const res = await callAutocerto("listLeads", { pasta, pagina });
    if (!res.ok) return res;
    const pageRows = normalizeRows(res.data);
    leads.push(...pageRows);
    if (pageRows.length < 25) break;
  }
  return { ok: true, data: leads };
}

function handleApiFailure(res) {
  if (res.class === "auth" || res.class === "blocked") {
    console.log(
      JSON.stringify({
        event: "auth_error",
        at: new Date().toISOString(),
        class: res.class,
        reason: res.reason,
        next: res.next,
        action:
          "Sessao expirada ou acesso bloqueado: reimportar os cookies e rodar sync-csrf.mjs. Nao tentar burlar o bloqueio.",
      })
    );
    process.exit(2);
  }
  consecutiveErrors += 1;
  if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    console.log(
      JSON.stringify({
        event: "api_error",
        at: new Date().toISOString(),
        consecutiveErrors,
        res,
      })
    );
    process.exit(1);
  }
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

const SETTLE_MS = Number(process.env.WATCH_SETTLE_MS || 4_000);

async function syncAndCategorizeTriggeredLeads(events, allPendingLeads) {
  if (!ONCE_MODE && SETTLE_MS > 0) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }
  const stockList = await fetchStockSafe();

  const idsToSync = new Set();
  for (const ev of events) {
    if (ev.lead?.id) idsToSync.add(Number(ev.lead.id));
  }
  for (const p of allPendingLeads) {
    if (p.id) idsToSync.add(Number(p.id));
  }

  const enrichmentByLead = await withFileLock("lead-store", async () => {
    const store = loadLeadStore();
    const map = new Map();

    for (const leadId of idsToSync) {
      let synced = await syncLeadToStore(leadId, { store, persist: false });
      if (!synced.ok) continue;

      let entry = synced.entry;
      const info = entry.info || {};
      let autoCategorize = null;

      const currentlyHasVehicle = Boolean(info.idVeiculo || info.veiculoLead);
      if (!currentlyHasVehicle && stockList.length > 0) {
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
                const resynced = await syncLeadToStore(leadId, { store, persist: false });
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

      map.set(leadId, {
        entry,
        autoCategorize,
      });
    }

    saveLeadStore(store);
    return map;
  });

  for (const ev of events) {
    const info = ev.lead?.id ? enrichmentByLead.get(Number(ev.lead.id)) : null;
    if (info) {
      const e = info.entry;
      ev.lastClientMessageId = e.lastClientMessageId;
      ev.needsReply = hasUnansweredClientMessage(e);
      ev.totalConversationItems = e.items.length;
      ev.lastMessage = e.items.length > 0 ? e.items[e.items.length - 1] : null;
      ev.fullConversation = e.items;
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
      p.needsReply = hasUnansweredClientMessage(info.entry);
      p.totalConversationItems = info.entry.items.length;
      p.estadoWhatsapp = info.entry.info.estadoWhatsapp;
    }
  }

  return enrichmentByLead;
}

// ---------------------------------------------------------------------------
// Autoatendimento (aprovado pelo usuario em 2026-12-04, 24h, textos aprovados
// em references/autoatendimento.md e templates em references/templates-whatsapp.md).
// Regra central: o envio depende da janela de 24h do WhatsApp.
//   - Janela aberta (ultima mensagem do cliente ha menos de 24h): replyLead,
//     canal 1, com os textos aprovados.
//   - Janela fechada: somente sendWhatsappTemplate, com modelo aprovado
//     escolhido pelo contexto. Nunca texto livre fora da janela.
// O passo de resposta so roda quando AUTO_REPLY esta ligado. Com --dry-reply
// ele apenas registra o que seria enviado. Por padrao, desligado.
// ---------------------------------------------------------------------------

const APPROVED_TEXTS = {
  welcome: (nome) =>
    `Ola, ${nome}! Aqui e da Acertt Car, obrigado pelo contato! Qual carro voce esta procurando?`,
  welcomeVehicle: (nome, veiculo) =>
    `Ola, ${nome}, aqui e o douglas da Acertt Car, tudo bem? Vi que se interessou pelo ${veiculo}, como posso te ajudar?`,
  confirmVehicle: (veiculo, preco, km) =>
    `Temos o ${veiculo} aqui na loja por R$ ${preco}, com ${km} km. Quer que eu te passe mais detalhes?`,
  tradeIn:
    "Voce tem carro na troca? Me passa: veiculo, km, ano, modelo, FIPE e o que voce esta pedindo nele?",
  visit: (dia, hora) =>
    `Que tal vir conhecer aqui na loja? Posso agendar sua visita para ${dia} as ${hora}?`,
};

// Template (fora da janela) por contexto. O titulo e o que aparece no
// AutoCerto; o ID (modelo) e confirmado por lead com listWhatsappTemplates.
const TEMPLATE_BY_CONTEXT = {
  welcome: "Bem vindo",
  welcomeVehicle: "Bem vindo 2",
  followUpMorning: "Follow UP - Bom dia!",
  followUpAfternoon: "FollowUp - Boa tarde!",
  followUpNight: "Follow Up - Boa noite!",
  reactivate: "Follow Up - Reativar cliente",
};

function firstName(nome) {
  const parts = String(nome || "").trim().split(/\s+/).filter(Boolean);
  return parts.length > 0 ? parts[0] : "amigo";
}

function clientTexts(entry) {
  return (entry.items || [])
    .filter((m) => m.Chave !== "teor" && !m.EhAgendamento && (m.Tipo === 4 || m.Tipo === 8))
    .map((m) => String(m.Texto || ""));
}

function outgoingTexts(entry) {
  return (entry.items || [])
    .filter((m) => m.Chave !== "teor" && !m.EhAgendamento && m.Tipo !== 4 && m.Tipo !== 8)
    .map((m) => String(m.Texto || ""));
}

function isWindowOpen(entry) {
  const at = entry.lastClientMessageAt;
  if (!at) return false;
  const ms = Date.parse(String(at));
  if (Number.isNaN(ms)) return false;
  return Date.now() - ms < 24 * 60 * 60 * 1000;
}

function followUpTemplateForHour(date = new Date()) {
  const h = date.getHours();
  if (h < 12) return TEMPLATE_BY_CONTEXT.followUpMorning;
  if (h < 18) return TEMPLATE_BY_CONTEXT.followUpAfternoon;
  return TEMPLATE_BY_CONTEXT.followUpNight;
}

function vehicleLabel(ev) {
  const lead = ev.lead || {};
  const carro = [lead.carro, lead.versao].filter(Boolean).join(" ").trim();
  const ano = lead.anoModelo ? ` - ${lead.anoModelo}` : "";
  return carro ? `${carro}${ano}` : null;
}

// Decide o que enviar para um lead com mensagem do cliente sem resposta.
// Retorna null quando nao deve responder sozinho (passar para humano).
function chooseAutoReply(ev, entry) {
  const info = entry.info || {};
  const texts = clientTexts(entry);
  const combined = normText(texts.join(" \n "));
  const lastClient = (entry.items || [])
    .filter((m) => m.Chave !== "teor" && !m.EhAgendamento && (m.Tipo === 4 || m.Tipo === 8))
    .slice(-1)[0];

  // Audio sem transcricao: nao responder sem ouvir. Passar para humano.
  if (lastClient && /audio/i.test(String(lastClient.AnexoTipo || ""))) {
    return { skip: true, reason: "audio_needs_transcription" };
  }
  // Cliente ja comprou, pede uma pessoa, ou resposta de bot comercial:
  // nao seguir o fluxo automatico.
  if (/JA\s*COMPREI|COMPREI\s*OUTRO|JA\s*FECHEI/.test(combined)) {
    return { skip: true, reason: "already_bought_needs_human" };
  }
  if (/FALAR\s*COM\s*(UMA\s*)?PESSOA|QUERO\s*(UM\s*)?VENDEDOR|ATENDENTE\s*HUMANO/.test(combined)) {
    return { skip: true, reason: "client_asked_for_human" };
  }
  if (/ATENDIMENTO\s*AUTOMATICO|SOU\s*UM\s*ROBO|SOU\s*UM\s*BOT/.test(combined)) {
    return { skip: true, reason: "client_auto_bot_no_loop" };
  }
  // Financiamento pede dados sensiveis (CPF, nascimento): nao automatizar
  // a coleta sem texto aprovado para essa etapa. Passar para humano.
  if (/FINANCIAMENTO|SIMULACAO|SIMULAR|PARCELA/.test(combined)) {
    return { skip: true, reason: "financing_needs_human" };
  }

  const nome = firstName(info.nome || ev.lead?.nome);
  const veiculo = vehicleLabel(ev) || info.veiculoLead || null;
  const saidTrade = /TROCA/.test(combined);
  const wantsVisit =
    /QUERO\s*VER|POSSO\s*IR|VISITA|CONHECER\s*(A\s*)?LOJA|AGENDAR/.test(combined);
  const outgoing = outgoingTexts(entry);
  const alreadyAskedTrade = outgoing.some((t) => /TROCA/.test(normText(t)));
  const alreadyProposedVisit = outgoing.some((t) => /AGENDAR\s*SUA\s*VISITA/.test(normText(t)));

  // Etapa: visita, somente quando o cliente demonstrou interesse e ainda
  // nao foi proposta. Dia/hora sao preenchidos na conversa, nao inventados:
  // sem dia/hora do cliente, usar a proposta generica sem data fixa e deixar
  // o agendamento para a proxima troca de mensagens.
  if (wantsVisit && !alreadyProposedVisit) {
    return {
      kind: "text",
      stage: "visit",
      texto: "Que tal vir conhecer aqui na loja? Qual dia e horario ficam melhores para voce?",
      templateTitle: null,
    };
  }
  if (saidTrade && !alreadyAskedTrade) {
    return { kind: "text", stage: "trade_in", texto: APPROVED_TEXTS.tradeIn, templateTitle: null };
  }
  if (veiculo && outgoing.length === 0) {
    return {
      kind: "text",
      stage: "welcome_vehicle",
      texto: APPROVED_TEXTS.welcomeVehicle(nome, veiculo),
      templateTitle: TEMPLATE_BY_CONTEXT.welcomeVehicle,
    };
  }
  if (veiculo && ev.lead?.preco && ev.lead?.preco !== null) {
    const km = ev.lead?.km ?? info.km ?? "";
    return {
      kind: "text",
      stage: "confirm_vehicle",
      texto: APPROVED_TEXTS.confirmVehicle(veiculo, ev.lead.preco, km || "?"),
      templateTitle: null,
    };
  }
  return {
    kind: "text",
    stage: "welcome",
    texto: APPROVED_TEXTS.welcome(nome),
    templateTitle: TEMPLATE_BY_CONTEXT.welcome,
  };
}

async function lookupTemplateId(leadId, title) {
  const res = await callAutocerto("listWhatsappTemplates", { id: Number(leadId) });
  if (!res.ok) return null;
  const rows = normalizeRows(res.data);
  const want = normText(title);
  const hit = rows.find((r) => normText(r.titulo || "").includes(want));
  return hit ? Number(hit.id) : null;
}

// Limite de follow-up por template (decisao do usuario, 2026-12-04): no
// maximo 2 templates para a mesma mensagem sem resposta do cliente, com
// pelo menos 24h entre eles. Contagem guardada em arquivo, zerada quando o
// cliente manda uma mensagem nova. Respostas dentro da janela (texto) nao
// entram nesse limite: responder o cliente nao e insistencia.
const FOLLOWUP_LIMIT_FILE = path.join(STATE_DIR, "followup-limits.json");
const FOLLOWUP_MAX_TEMPLATES = 2;
const FOLLOWUP_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

function loadFollowupLimits() {
  try {
    return JSON.parse(fs.readFileSync(FOLLOWUP_LIMIT_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveFollowupLimits(limits) {
  fs.mkdirSync(path.dirname(FOLLOWUP_LIMIT_FILE), { recursive: true });
  const tmpFile = `${FOLLOWUP_LIMIT_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify(limits, null, 2), "utf8");
  fs.renameSync(tmpFile, FOLLOWUP_LIMIT_FILE);
}

async function autoReplyTriggeredLeads(events, enrichmentByLead) {
  if (!AUTO_REPLY && !DRY_REPLY) {
    console.log(JSON.stringify({ event: "auto_reply_disabled", at: new Date().toISOString() }));
    return;
  }
  for (const ev of events) {
    const info = enrichmentByLead.get(Number(ev.lead?.id));
    const entry = info?.entry;
    if (!entry || !ev.needsReply) continue;

    const choice = chooseAutoReply(ev, entry);
    if (!choice || choice.skip) {
      ev.autoReply = { sent: false, skipped: true, reason: choice?.reason || "no_reply_needed" };
      continue;
    }

    const windowOpen = isWindowOpen(entry);
    let send = null;
    if (windowOpen) {
      send = { kind: "text", texto: choice.texto, templateId: null };
    } else {
      // Janela fechada: somente template aprovado, escolhido pelo contexto.
      // Trava de follow-up: no maximo 2 templates para a mesma mensagem sem
      // resposta, com pelo menos 24h entre eles. Passou disso, deixar o lead
      // para o follow-up humano em vez de insistir.
      const limits = loadFollowupLimits();
      const leadKey = String(ev.lead.id);
      const record = limits[leadKey] || {};
      const lastClientId = Number(entry.lastClientMessageId || 0);
      const sameMessage = record.lastClientMessageId === lastClientId;
      const templateCount = sameMessage ? Number(record.templateCount || 0) : 0;
      if (templateCount >= FOLLOWUP_MAX_TEMPLATES) {
        ev.autoReply = {
          sent: false,
          skipped: true,
          reason: "followup_limit_reached",
          templateCount,
        };
        continue;
      }
      if (
        sameMessage &&
        record.lastTemplateAt &&
        Date.now() - Date.parse(record.lastTemplateAt) < FOLLOWUP_MIN_INTERVAL_MS
      ) {
        ev.autoReply = {
          sent: false,
          skipped: true,
          reason: "followup_cooldown",
          templateCount,
        };
        continue;
      }
      const title =
        choice.stage === "welcome_vehicle"
          ? TEMPLATE_BY_CONTEXT.welcomeVehicle
          : choice.stage === "welcome"
            ? TEMPLATE_BY_CONTEXT.welcome
            : followUpTemplateForHour();
      const templateId = await lookupTemplateId(ev.lead.id, title);
      if (!templateId) {
        ev.autoReply = { sent: false, skipped: true, reason: "template_not_found", title };
        continue;
      }
      send = { kind: "template", texto: null, templateId, templateTitle: title };
    }

    ev.autoReply = {
      sent: false,
      dry: DRY_REPLY,
      kind: send.kind,
      stage: choice.stage,
      windowOpen,
      templateId: send.templateId || null,
      texto: send.texto || null,
    };
    if (DRY_REPLY) continue;

    try {
      const res = await safeReplyLead({
        id: Number(ev.lead.id),
        expectedLastClientMessageId: Number(entry.lastClientMessageId || 0),
        texto: send.texto || "",
        canal: 1,
        templateId: send.templateId || null,
      });
      ev.autoReply.sent = Boolean(res?.ok);
      ev.autoReply.result = res?.ok ? "sent" : "failed";
      if (!res?.ok) ev.autoReply.error = res;
      // Registrar o template enviado para a trava de follow-up (maximo 2
      // para a mesma mensagem sem resposta, com 24h entre eles).
      if (res?.ok && send.kind === "template") {
        const limits = loadFollowupLimits();
        const leadKey = String(ev.lead.id);
        const record = limits[leadKey] || {};
        const lastClientId = Number(entry.lastClientMessageId || 0);
        const prev =
          record.lastClientMessageId === lastClientId ? Number(record.templateCount || 0) : 0;
        limits[leadKey] = {
          lastClientMessageId: lastClientId,
          templateCount: prev + 1,
          lastTemplateAt: new Date().toISOString(),
        };
        saveFollowupLimits(limits);
        ev.autoReply.templateCount = prev + 1;
      }
    } catch (err) {
      ev.autoReply.sent = false;
      ev.autoReply.result = "error";
      ev.autoReply.error = err?.message || String(err);
    }
  }
}

async function runPoll({ seedOnly = false } = {}) {
  const prevState = loadState();
  const countersRes = await callAutocerto("leadCounters");
  if (!countersRes.ok) {
    handleApiFailure(countersRes);
    return { triggered: false };
  }

  const pastas = countersRes.data?.pastas || {};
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

    const listRes = await fetchFolderLeads(pasta, count);
    if (!listRes.ok) {
      handleApiFailure(listRes);
      return { triggered: false };
    }
    if (pasta === "pend") {
      allPendingLeads = listRes.data.map(buildLeadSummary);
    }

    const currentFolder = {};
    for (const lead of listRes.data) {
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

  consecutiveErrors = 0;
  saveState(nextState);

  if (seedOnly) {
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

    // Passo de resposta do autoatendimento (desligado por padrao; ligar com
    // WATCH_AUTO_REPLY=1 ou --auto-reply; --dry-reply apenas mostra o envio).
    await autoReplyTriggeredLeads(events, enrichmentByLead);

    // Refresh saved fingerprints if autoCategorize updated DataUltimoAndamento on the server
    let stateMutated = false;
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
          stateMutated = true;
        }
      }
    }
    if (stateMutated) {
      saveState(nextState);
    }

    console.log(
      JSON.stringify({
        event: "activity_detected",
        at: nextState.updatedAt,
        storeMdPath: STORE_MD_PATH,
        storeJsonPath: STORE_JSON_PATH,
        events,
        allPendingLeads,
        pastas,
        chegaramHoje: countersRes.data?.chegaramHoje || null,
      })
    );
    return { triggered: true };
  }

  return { triggered: false, pastas };
}

async function checkOnce() {
  try {
    const outcome = await runPoll({ seedOnly: SEED_MODE });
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
    const message = err?.message || String(err);
    // Erro de autenticacao/bloqueio: nao adianta tentar de novo, precisa de
    // login manual. Sair na hora com a acao clara, em vez de contar 3 erros.
    if (/auth|403|sessao expirada|access denied|blocked/i.test(message)) {
      console.log(
        JSON.stringify({
          event: "watcher_auth_error",
          at: new Date().toISOString(),
          message,
          action:
            "Sessao expirada ou acesso bloqueado: reimportar os cookies e rodar sync-csrf.mjs. Nao tentar burlar o bloqueio.",
        })
      );
      process.exit(2);
    }
    consecutiveErrors += 1;
    console.log(
      JSON.stringify({
        event: "watcher_retry",
        at: new Date().toISOString(),
        consecutiveErrors,
        maxConsecutiveErrors: MAX_CONSECUTIVE_ERRORS,
        message,
      })
    );
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      console.log(
        JSON.stringify({
          event: "watcher_error",
          at: new Date().toISOString(),
          consecutiveErrors,
          message: err?.message || String(err),
        })
      );
      process.exit(1);
    }
    if (SEED_MODE || ONCE_MODE) {
      console.log(
        JSON.stringify({
          event: "watcher_error",
          at: new Date().toISOString(),
          message: err?.message || String(err),
        })
      );
      process.exit(1);
    }
  }

  setTimeout(checkOnce, INTERVAL_MS);
}

function acquireWatcherPidLock() {
  if (SEED_MODE || ONCE_MODE) return;
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  try {
    const existingPid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (existingPid && existingPid !== process.pid) {
      try {
        process.kill(existingPid, 0);
        console.log(
          JSON.stringify({
            event: "watcher_already_running",
            at: new Date().toISOString(),
            existingPid,
            pidFile: PID_FILE,
          })
        );
        process.exit(0);
      } catch (err) {
        if (err?.code === "EPERM") {
          console.log(
            JSON.stringify({
              event: "watcher_already_running",
              at: new Date().toISOString(),
              existingPid,
              pidFile: PID_FILE,
            })
          );
          process.exit(0);
        }
      }
    }
  } catch {
    // no previous pid file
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
}

acquireWatcherPidLock();
checkOnce();
