import { resolveSelection, makeShotEvent } from "./js/registro.js";
import { initializeLayout, initializeMenu } from "./js/interfaz.js";
import { initializeViews } from "./js/vistas.js";
import { renderDashboard } from "./js/dashboard.js";
import { loadConfigurationSource } from "./js/configuracion.js";
import { matchesEvent } from "./js/identidad.js";
import { summarize, attemptsMarkup, pointsAttempted } from "./js/estadisticas.js";
import { simpleActionsMarkup, directMatrixMarkup, updateRegistrationMarkup } from "./js/registro-vista.js";
import { fitRegistro } from "./js/distribucion.js";
import { loadButtonConfiguration, recordGameUsage, readGameUsage, versionForGame, configurationFromDoc, currentVersion, onConfigChange } from "./js/configuracion-guardada.js";
import { editBlankPanel, editExistingPanel, initializeEditor, LOCK_MESSAGE } from "./js/editor.js";
import { buildCsv, csvFilename, triggerDownload } from "./js/exportacion.js";
import { openDatabase, readState, createGameAndSelect, selectGameState,
  deleteGame, clearGameEvents, readExportSnapshot, addEvent, removeLastGameEvent } from "./js/persistencia.js";
import { storageContext, assertContext, canonical } from "./js/sync-storage.js";
import { panelCanonical, panelSnapshot, validatePanel } from "./js/panel-model.js";
import * as initialPanels from "./js/panel-inicial-local.js";
import { createLocalGameFromTemplate, createLocalTemplate, hasConfirmedLocalTemplateCreation, listLocalTemplates,
  readLocalTemplate, updateLocalTemplate } from "./js/plantillas-locales.js";


const $ = (selector) => document.querySelector(selector);
const accountBlocked = () => document.documentElement.hasAttribute("data-login");
const { addLocalEventWithInitialPanel, readInitialGamePanel, updateLocalGamePanel,
  OWN_PANEL_SHOTS_LOCK, OWN_PANEL_RECORDS_LOCK } = initialPanels;

let games = [];
let currentGameId = null;
let events = [];
let chosen = null;
let pendingShot = null;
let busy = true;
let configuration = null;
let configurationError = null;
let storageReady = false;
let pendingOperations = 0;
let revision = 0;
let selectionPending = false;
let deletionTarget = null;
let clearTarget = null;
let localGameForm = null;
let legacyGameAttempt = null;
let blankPanelEditor = null;
let ownPanelEdit = null;
let localScreens = null;
let templateForm = null;
let channel;
let saveError = false;
let mutationQueue = Promise.resolve();
let feedbackVersion = 0;
let activeView = "registro";
// Fase 9B: configuración de botones guardada (versiones), CSV inicial y versión usada por partido.
let buttonRecord = null;
let buttonVersion = null;
let legacyConfiguration = null;
let localPanel = null;
let panelRequest = null;
let updateEditorAccess = () => {};
let csvSource = null;
let gameUsage = {};
let fitState = null;
let gameOptionsMarkup = null;
let lastAppliedContext = null;
let configurationContext = null;
const FIT_QUERY = "(min-width: 900px) and (min-height: 560px), (min-width: 700px) and (min-height: 900px)";
const OWN_PANEL_LEGACY_EDITOR = "Este partido tiene un panel propio. Usa Editar panel desde Registro.";

function htmlSafe(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}

function uniqueId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
}

function queueOperation(task) {
  const context = storageContext();
  pendingOperations++;
  busy = true;
  renderSelection();
  setSaveStatus("saving");
  const operation = mutationQueue.catch(() => {}).then(async () => {
    if (accountBlocked()) throw Object.assign(Error("Espera a recuperar la sesión o continúa sin cuenta."), { code: "SCOPE_CHANGED" });
    assertContext(context);
    const result = await task();
    assertContext(context);
    return result;
  });
  mutationQueue = operation;
  return operation.finally(() => {
    pendingOperations--;
    busy = pendingOperations > 0;
    if (!busy) selectionPending = false;
    renderSelection();
  });
}

function applyState(state, { keepSelection = false, recheckPanel = false } = {}) {
  const c = storageContext();
  if ((state.scope ?? null) !== c.scope || (state.scopeVersion !== undefined && state.scopeVersion !== c.version)) {  return; }
  const previousSelection = keepSelection && state.currentGameId === currentGameId ? chosen : null;
  const previousConfiguration = configuration;
  if (state.currentGameId !== currentGameId) {
    pendingShot = null;
    invalidateOwnPanelEdit();
  }
  games = state.games;
  currentGameId = state.currentGameId;
  events = state.events;
  chosen = null;
  if (deletionTarget && !gameById(deletionTarget.id)) {
    $("#deleteGameDialog").close();
    deletionTarget = null;
  }
  if (clearTarget && (clearTarget.id !== currentGameId || !gameById(clearTarget.id))) $("#clearGameDialog").close();
  const reading = updateLocalPanel(recheckPanel);
  syncGameConfiguration();
  if (previousSelection && configuration) {
    const selection = resolveSelection(configuration, previousSelection);
    if (selection) chosen = { ...selection, panelVersionId: previousSelection.panelVersionId };
  }
  lastAppliedContext = c;
  render({ preserveControls: keepSelection && previousConfiguration === configuration });
  return reading;
}

function markSaved() {
  if (pendingOperations <= 1) setSaveStatus("saved");
}

function notifyChange(gameId, deleted = false, selected = false) {
  const message = { gameId, deleted, selected, scope: storageContext().scope, stamp: uniqueId() };
  if (channel) channel.postMessage(message);
  else {
    try { localStorage.setItem("defensas-change", JSON.stringify(message)); } catch {}
  }
}

async function refreshState() {
  if (!storageReady) {  return; }
  const ticket = ++revision;
  const context = storageContext();

  try {
    // Lectura serializada con las escrituras, sin fingir guardado ni bloquear pulsaciones.
    let reading;
    const operation = mutationQueue.catch(() => {}).then(async () => {
      assertContext(context);
      const state = await readState();
      if (csvSource && (buttonRecord || context.scope)) {
        try {
          const loaded = await loadButtonConfiguration(csvSource ?? {});
          assertContext(context);
          if (configurationContext !== context || loaded.record.revision !== buttonRecord?.revision || loaded.record.currentId !== buttonRecord?.currentId) {
            useButtonConfiguration(loaded); lastAppliedContext = null;
          }
        } catch (error) {
          if (error.code === "SCOPE_CHANGED" || context.scope || localPanel?.context !== context ||
              localPanel.gameId !== state.currentGameId || !localPanel.versionId) throw error;
        }
        const previousUsage = canonical(gameUsage); await refreshUsage();
        if (previousUsage !== canonical(gameUsage)) lastAppliedContext = null;
      }

      assertContext(context);
      if (ticket === revision) {
        if (lastAppliedContext === context && canonical([state.games, state.currentGameId, state.events]) === canonical([games, currentGameId, events])) {
          reading = updateLocalPanel(true);
          if (reading) renderSelection();
        } else {
          reading = applyState(state, { keepSelection: true, recheckPanel: true });
        }
      }
    });
    mutationQueue = operation;
    await operation;
    await reading;
  } catch (error) {

    if (error.code === "SCOPE_CHANGED" || storageContext() !== context || ticket !== revision) return;
    storageReady = false;
    setSaveStatus("error");
    setFeedback(error.message, "error");
    renderSelection();
  }
}

function receiveChange(message) {
  if ((message?.scope ?? null) !== storageContext().scope) return;
  if (message?.selected && message.gameId !== ownPanelEdit?.gameId) invalidateOwnPanelEdit();
  if (message?.deleted && message.gameId === currentGameId) {
    invalidateOwnPanelEdit();
    currentGameId = null;
    chosen = null;
    pendingShot = null;
    panelRequest = null;
    localPanel = null;
    syncGameConfiguration();
    events = [];
    render();
  }
  refreshState();
}

function bindSynchronization() {
  window.addEventListener('defensas-account-access', () => {
    chosen = null; pendingShot = null;
    if (accountBlocked()) {
      panelRequest = null;
      invalidateOwnPanelEdit();
      discardLocalGameForm();
      for (const id of ['#newGameDialog', '#deleteGameDialog', '#clearGameDialog']) if ($(id).open) $(id).close();
    }
    renderSelection();
    if (!accountBlocked()) {
      requestAnimationFrame(refit);
      void refreshState();
    }
  });

  window.addEventListener('defensas-scope-change', () => {
    ++revision;
    invalidateOwnPanelEdit();
    currentGameId = null; games = []; events = []; chosen = null; pendingShot = null; deletionTarget = null;
    panelRequest = null; localPanel = null; configuration = null;
    discardLocalGameForm();
    for (const id of ['#newGameDialog', '#deleteGameDialog', '#clearGameDialog']) if ($(id).open) $(id).close();
    render(); void refreshState();
  });
  window.addEventListener('defensas-sync-remote', () => {  notifyChange(currentGameId); void refreshState(); });
  // Importación/otras escrituras locales también actualizan la vista; no dependen de un eco remoto.
  window.addEventListener('defensas-sync-local', () => { notifyChange(currentGameId); void refreshState(); });
  if (globalThis.BroadcastChannel) {
    channel = new BroadcastChannel("registro-defensivo-changes");
    channel.onmessage = event => receiveChange(event.data);
  } else {
    window.addEventListener("storage", event => {
      if (event.key === "defensas-change") {
        try { receiveChange(JSON.parse(event.newValue)); } catch {}
      }
    });
  }
  window.addEventListener("focus", refreshState);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshState();
  });
  window.addEventListener("defensas-storage-closed", () => {
    storageReady = false;
    invalidateOwnPanelEdit();
    chosen = null;
    panelRequest = null;
    setSaveStatus("error", "Recarga la página");
    renderSelection();
  });
}

function setSaveStatus(status, description) {
  if (status === "error") saveError = true;
  if (status === "saved") saveError = false;
  const element = $("#saveStatus");
  element.classList.toggle("is-saving", status === "saving");
  element.classList.toggle("is-error", status === "error");
  if (!description && status === "saved") $("#saveStatusText").textContent = 'Guardado en este dispositivo';
  else $("#saveStatusText").textContent = description || ({ saving: "Guardando…", error: "Error al guardar" })[status];
}

function setFeedback(message, type = "normal") {
  feedbackVersion += 1;
  const element = $("#feedback");
  element.textContent = message;
  element.classList.toggle("is-success", type === "success");
  element.classList.toggle("is-error", type === "error");
  // Reinicia la animación de desaparición aunque se repita el mismo tipo de aviso.
  if (element.style && element.offsetWidth !== undefined) {
    element.style.animation = "none";
    void element.offsetWidth;
    element.style.animation = "";
  }
  const statsFeedback = $("#statisticsFeedback");
  if (statsFeedback) {
    statsFeedback.textContent = type === "normal" ? "" : message;
    statsFeedback.classList.toggle("is-success", type === "success");
    statsFeedback.classList.toggle("is-error", type === "error");
  }
}

function gameById(id) {
  return games.find((game) => game.id === id);
}

function labelForGame(game) {
  const name = `J${game.jornada || "—"} - ${game.rival || "Sin rival"}`;
  const date = typeof game.createdAt === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(game.createdAt)
    ? game.createdAt.slice(0, 10) : "";
  if (!date || !Number.isFinite(Date.parse(game.createdAt))) return name;
  // Date.parse admite algunos días inexistentes normalizándolos al mes siguiente.
  return new Date(date).toISOString().slice(0, 10) === date ? `${name} (${date})` : name;
}

function gameChoiceLabels(rows, idOf) {
  const groups = new Map();
  for (const row of rows) {
    const label = labelForGame(row);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  const labels = new Map();
  for (const [label, group] of groups) {
    if (group.length === 1) {
      labels.set(idOf(group[0]), label);
      continue;
    }
    group.sort((a, b) => {
      const byDate = String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));
      const left = idOf(a), right = idOf(b);
      return byDate || (left < right ? -1 : left > right ? 1 : 0);
    });
    let number = 0;
    for (const row of group) {
      labels.set(idOf(row), `${label} · Partido ${++number}`);
    }
  }
  return labels;
}

function renderGameOptions() {
  const selector = $("#gameSelect");
  const labels = gameChoiceLabels(games, game => game.id);
  const markup = '<option value="">Selecciona o crea un partido</option>' + games
    .slice()
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
    .map(game => `<option value="${htmlSafe(game.id)}">${htmlSafe(labels.get(game.id))}</option>`)
    .join("");
  if (markup !== gameOptionsMarkup) { selector.innerHTML = markup; gameOptionsMarkup = markup; }
  selector.value = currentGameId || "";
}

async function selectGame(gameId) {
  if (accountBlocked()) return;
  if (!storageReady || (busy && !selectionPending)) { renderGameOptions(); return; }
  if ((gameId || null) !== currentGameId) invalidateOwnPanelEdit();
  const ticket = ++revision;
  selectionPending = true;
  chosen = null;
  panelRequest = null;
  try {
    await queueOperation(async () => {
      const state = await selectGameState(gameId || null);
      if (ticket === revision) {
        applyState(state, { recheckPanel: true });
      }
      // La transacción ya terminó aunque un refresco de Sync haya invalidado
      // la presentación capturada. No dejar «Guardando» por una selección vieja.
      markSaved();
      notifyChange(gameId || null, false, true);
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED') return;
    if (ticket === revision) {
      try {
        const state = await readState();
        if (ticket === revision) applyState(state, { recheckPanel: true });
      } catch { if (ticket === revision) storageReady = false; }
      if (ticket === revision) {
        setSaveStatus("error");
        setFeedback(error.message, "error");
      }
    }
  }
}

// La pantalla de acceso bloquea el arranque y la restauración de cuenta antes de usar el ámbito.
const localWithoutAccount = context => context.uid === null && context.scope === null && !accountBlocked();
const currentLocalGameForm = form => localGameForm === form && $("#newGameDialog").open &&
  storageContext() === form.context && localWithoutAccount(form.context);

function initializeLocalScreens() {
  const navigation = $("#viewToggle");
  const main = $("#registrationView")?.parentElement;
  if (!navigation?.prepend || !main?.prepend) return;
  // Presentación en styles.css (sección «Inicio y biblioteca de plantillas»).
  const icon = paths => `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const home = document.createElement("section");
  home.id = "localHomeView";
  home.className = "local-screen";
  home.hidden = true;
  home.setAttribute("aria-labelledby", "localHomeTitle");
  home.innerHTML = `
    <div class="local-screen-heading"><h2 id="localHomeTitle" tabindex="-1">Inicio</h2></div>
    <div class="local-screen-actions home-hub">
      <button type="button" id="continueGameBtn" class="hub-card hub-continue" hidden>
        <span class="hub-icon">${icon('<path d="M8 5.5v13l10.5-6.5z"/>')}</span>
        <span class="hub-title">Continuar partido</span> <span id="continueGameLabel" class="hub-note"></span></button>
      <button type="button" id="openTemplatesBtn" class="hub-card hub-templates">
        <span class="hub-icon">${icon('<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M3.5 10h17M10 10v10"/>')}</span>
        <span class="hub-title">Plantillas</span></button>
    </div>`;
  const library = document.createElement("section");
  library.id = "localLibraryView";
  library.className = "local-screen";
  library.hidden = true;
  library.setAttribute("aria-labelledby", "localLibraryTitle");
  library.innerHTML = `
    <button type="button" id="backToHomeBtn" class="back-link">${icon('<path d="m15 6-6 6 6 6"/>')}<span>Volver a Inicio</span></button>
    <div class="local-screen-heading">
      <h2 id="localLibraryTitle" tabindex="-1">Plantillas</h2>
      <div class="local-screen-tools">
        <button type="button" id="unavailableTemplateCopy" class="pill" disabled>Crear a partir de otra plantilla</button>
        <button type="button" id="newTemplateFromGameBtn" class="pill" disabled>${icon('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>')}<span>Crear a partir de un partido</span></button>
        <button type="button" id="newTemplateBtn" class="pill pill-new">${icon('<path d="M12 5v14M5 12h14"/>')}<span>Nueva plantilla</span></button>
      </div>
    </div>
    <p id="localTemplateStatus" role="status"></p>
    <p id="localTemplateEmpty" class="local-screen-empty" hidden>No hay plantillas guardadas.</p>
    <ul id="localTemplateList" class="local-template-list" aria-label="Plantillas guardadas"></ul>`;
  main.prepend(home, library);

  const link = document.createElement("button");
  link.type = "button";
  link.id = "viewHomeBtn";
  link.className = "pill home-button";
  link.innerHTML = `${icon('<path d="M4 11 12 4l8 7"/><path d="M6 9.5V20h12V9.5"/>')}<span>Inicio</span>`;
  link.hidden = true;
  link.setAttribute("aria-controls", home.id);
  // Inicio queda fuera del conmutador: Registro y Estadísticas son vistas de un partido.
  (document.querySelector(".header > .brand") ?? navigation).after(link);
  const newGame = $("#newGameBtn");
  localScreens = {
    home, library, link, newGame,
    newGameParent: newGame.parentNode, newGameNext: newGame.nextSibling,
    newGameLabel: newGame.querySelector("span"), screen: null, request: null, canCopyGame: false
  };
  link.addEventListener("click", () => { if (localWithoutAccount(storageContext())) location.hash = "inicio"; });
  $("#continueGameBtn").addEventListener("click", () => {
    if (activeLocalHomeGame()) location.hash = "registro";
  });
  $("#openTemplatesBtn").addEventListener("click", () => { if (localWithoutAccount(storageContext())) location.hash = "plantillas"; });
  $("#backToHomeBtn").addEventListener("click", () => { location.hash = "inicio"; });
  $("#newTemplateBtn").addEventListener("click", openTemplateForm);
  $("#newTemplateFromGameBtn").addEventListener("click", event => { void openTemplateGamePicker(event.currentTarget); });
  window.addEventListener("hashchange", () => renderLocalScreens(true));
  window.addEventListener("focus", () => {
    if (localScreens.screen === "plantillas" && !busy && !templateForm) void loadLocalLibrary();
  });
}

function activeLocalHomeGame() {
  const context = storageContext();
  if (!localWithoutAccount(context) || lastAppliedContext !== context) return null;
  return gameById(currentGameId);
}

function renderLocalScreens(focus = false) {
  const ui = localScreens;
  if (!ui) return;
  const context = storageContext();
  const allowed = storageReady && localWithoutAccount(context);
  const hash = location.hash;
  const next = !allowed ? null : hash === "#plantillas" ? "plantillas" :
    (!hash || hash === "#inicio") ? "inicio" : null;
  const previous = ui.screen;
  const contextChanged = ui.context !== context;
  ui.context = context;
  ui.link.hidden = !allowed;
  document.body.toggleAttribute("data-local-navigation", allowed);
  if (previous === "plantillas" && (previous !== next || contextChanged)) {
    ui.request = null;
    ui.canCopyGame = false;
    $("#localTemplateList").replaceChildren();
    discardTemplateForm();
  }
  if (previous !== next) {
    ui.screen = next;
    ui.home.hidden = next !== "inicio";
    ui.library.hidden = next !== "plantillas";
    if (next) document.body.dataset.localScreen = next;
    else delete document.body.dataset.localScreen;
    if (next === "inicio") {
      // El orden de lectura y de tabulación sigue al visual: continuar, nuevo, plantillas.
      $("#continueGameBtn").after(ui.newGame);
      ui.newGameLabel.textContent = "Nuevo partido";
    } else if (previous === "inicio") {
      ui.newGameParent.insertBefore(ui.newGame, ui.newGameNext);
      ui.newGameLabel.textContent = "Nuevo";
    }
    if (next) document.title = `${next === "inicio" ? "Inicio" : "Plantillas"} · Baloncesto`;
    else if (activeView === "registro") {
      document.title = "Registro defensivo · Baloncesto";
      refit();
    }
  }
  if (next === "plantillas" && (previous !== next || contextChanged)) void loadLocalLibrary();
  const game = activeLocalHomeGame();
  ui.home.classList.toggle("has-game", Boolean(game));
  $("#continueGameBtn").hidden = !game;
  $("#continueGameLabel").textContent = game ? labelForGame(game) : "";
  renderTemplateActions();
  if (focus && next) {
    $(next === "inicio" ? "#localHomeTitle" : "#localLibraryTitle").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  } else if (focus && allowed && hash === "#registro") $("#viewRecordBtn").focus();
}

async function listUsableLocalTemplates() {
  const listed = await listLocalTemplates();
  const checked = await Promise.all(listed.map(async row => {
    if (typeof row?.id !== "string" || !row.id.trim()) return null;
    const source = await readLocalTemplate(row.id);
    const template = source?.template;
    if (template?.id !== row.id || !template.currentVersionId || template.currentVersionId !== source.panel?.version?.id ||
        typeof template.name !== "string" || !template.name.trim() || !Number.isFinite(Date.parse(template.createdAt))) return null;
    try {
      const panel = validatePanel(source.panel);
      initialPanels.prepareInitialPanel(panel.version.doc);
      return template;
    } catch (error) {
      if (error.code !== "INVALID_CONFIG") throw error;
      return null;
    }
  }));
  const templates = checked.filter(Boolean);
  return { templates, unavailable: templates.length !== listed.length };
}

function setSourceStatus(node, message, error = false) {
  node.textContent = message;
  node.classList.toggle("source-error", error);
}

async function loadLocalLibrary(message = "") {
  const context = storageContext();
  const request = {};
  localScreens.request = request;
  const current = () => localScreens.screen === "plantillas" && localScreens.request === request &&
    storageContext() === context && localWithoutAccount(context);
  const list = $("#localTemplateList"), status = $("#localTemplateStatus"), empty = $("#localTemplateEmpty");
  setSourceStatus(status, "Cargando plantillas…");
  empty.hidden = true;
  const [library, gameSources] = await Promise.allSettled([
    listUsableLocalTemplates(), initialPanels.listCurrentLocalGamePanelSources()
  ]);
  if (!current()) return;
  localScreens.canCopyGame = gameSources.status === "fulfilled" && gameSources.value.some(row => row.versionId);
  const gameError = gameSources.status === "rejected" ? "No se pudieron consultar los partidos." : "";
  try {
    if (library.status === "rejected") throw library.reason;
    const { templates, unavailable } = library.value;
    const namesAndDates = new Map();
    const ordered = templates.sort((a, b) => a.name.localeCompare(b.name, "es")).map(template => {
      const dateLabel = new Date(template.createdAt).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" });
      const labelKey = JSON.stringify([template.name, dateLabel]);
      namesAndDates.set(labelKey, (namesAndDates.get(labelKey) ?? 0) + 1);
      return { ...template, dateLabel, labelKey };
    });
    const buttons = [];
    const rows = ordered.map(({ id, currentVersionId, name, createdAt, dateLabel, labelKey }) => {
      const row = document.createElement("li"), meta = document.createElement("div");
      const label = document.createElement("strong"), time = document.createElement("time");
      const actions = document.createElement("div");
      actions.className = "local-template-actions";
      label.textContent = name;
      time.dateTime = createdAt;
      time.textContent = dateLabel;
      meta.append(label, time);
      const reference = namesAndDates.get(labelKey) > 1 ? `Referencia ${id}` : "";
      if (reference) {
        const caption = document.createElement("small");
        caption.textContent = reference;
        meta.append(caption);
      }
      for (const { text, key, editing } of [
        { text: "Editar", key: "editTemplateId", editing: true },
        { text: "Crear copia", key: "templateId", editing: false }
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "pill";
        button.textContent = text;
        button.setAttribute("aria-label", `${text}: ${name} (${[dateLabel, reference].filter(Boolean).join(", ")})`);
        button.dataset[key] = id;
        button.addEventListener("click", () => { void openTemplatePanel(button, id, currentVersionId, editing); });
        buttons.push(button);
        actions.append(button);
      }
      row.append(meta, actions);
      return row;
    });
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset : {};
    const focusedAction = focused.editTemplateId ? "editTemplateId" : "templateId";
    const focusedId = focused[focusedAction];
    list.replaceChildren(...rows);
    renderTemplateActions();
    if (focusedId) (buttons.find(button => button.dataset[focusedAction] === focusedId) || $("#newTemplateBtn")).focus();
    empty.hidden = Boolean(rows.length || unavailable);
    const unavailableMessage = unavailable ? "Hay plantillas guardadas que no se pueden utilizar." : "";
    setSourceStatus(status, [message, unavailableMessage, gameError].filter(Boolean).join(" "), Boolean(gameError));
  } catch {
    list.replaceChildren();
    renderTemplateActions();
    setSourceStatus(status, ["No se pudo leer la biblioteca. Vuelve a Inicio y abre Plantillas de nuevo.", gameError]
      .filter(Boolean).join(" "), true);
  }
}

const currentTemplateSession = form => templateForm === form && localScreens.screen === "plantillas" &&
  storageContext() === form.context && localWithoutAccount(form.context);
const currentTemplateForm = form => currentTemplateSession(form) && form.dialog?.open;

function renderTemplateActions() {
  const locked = busy || Boolean(blankPanelEditor) || Boolean(templateForm);
  $("#newTemplateBtn").disabled = locked;
  $("#newTemplateFromGameBtn").disabled = locked || !localScreens.canCopyGame;
  const list = $("#localTemplateList");
  $("#unavailableTemplateCopy").hidden = list.childElementCount > 0;
  list.querySelectorAll("button").forEach(button => { button.disabled = locked; });
}

function beginTemplateForm(opener) {
  const context = storageContext();
  if (busy || blankPanelEditor || templateForm || localScreens?.screen !== "plantillas" || !localWithoutAccount(context)) return;
  const form = { context, opener };
  templateForm = form;
  renderTemplateActions();
  return form;
}

function finishTemplateForm(form) {
  if (templateForm !== form) return;
  templateForm = null;
  form.sourcePicker?.remove();
  form.dialog?.remove();
  renderTemplateActions();
  if (localScreens.screen === "plantillas") {
    (form.opener.isConnected && !form.opener.disabled ? form.opener : $("#newTemplateBtn")).focus();
  }
}

function openTemplateForm() {
  const form = beginTemplateForm($("#newTemplateBtn"));
  if (form) showTemplateForm(form);
}

async function openTemplatePanel(opener, id, versionId, editing) {
  const form = beginTemplateForm(opener);
  if (!form) return;
  if (editing) form.edit = { id, baseVersionId: versionId, operationId: uniqueId() };
  $("#localTemplateStatus").textContent = "Abriendo la plantilla…";
  try {
    const source = await readLocalTemplate(id);
    if (!currentTemplateSession(form)) return;
    if (source?.template?.id !== id || source.template.currentVersionId !== versionId || source.panel?.version?.id !== versionId) {
      finishTemplateForm(form);
      void loadLocalLibrary("La versión elegida ya no está disponible. Vuelve a elegir una plantilla.");
      return;
    }
    const { doc } = source.panel.version;
    initialPanels.prepareInitialPanel(doc);
    $("#localTemplateStatus").textContent = "";
    const draft = await editIsolatedPanel({
      dialogId: editing ? "editLocalTemplateDialog" : "newTemplateCopyDialog",
      statusId: editing ? "editLocalTemplateStatus" : "newTemplateCopyStatus",
      title: editing ? "Editar plantilla" : "Editar copia de plantilla", doc
    });
    if (!currentTemplateSession(form)) return;
    if (!draft) { finishTemplateForm(form); return; }
    form.doc = draft;
    if (editing) { await saveTemplateEdit(form); return; }
    form.provenance = { kind: "template", id, versionId };
    showTemplateForm(form);
  } catch {
    if (!currentTemplateSession(form)) return;
    finishTemplateForm(form);
    $("#localTemplateStatus").textContent = editing ?
      "No se pudo abrir la plantilla para editarla. Vuelve a elegirla." :
      "No se pudo abrir la copia. Vuelve a elegir una plantilla.";
  }
}

function populateGameSourceChoices(select, exclusions, rows) {
  const labels = gameChoiceLabels(rows, row => row.gameId);
  const sources = new Map();
  const options = [], unavailable = [];
  for (const row of rows) {
    const label = labels.get(row.gameId);
    if (row.versionId) {
      sources.set(row.gameId, { ...row, label });
      options.push(new Option(label, row.gameId));
    } else {
      const item = document.createElement("li");
      item.textContent = `${label}. ${row.reason.message}`;
      unavailable.push(item);
    }
  }
  setNewGameChoices(select, "Selecciona un partido", options);
  exclusions.querySelector("ul").replaceChildren(...unavailable);
  exclusions.hidden = !unavailable.length;
  select.disabled = !options.length;
  return sources;
}

const gameSourceNeedsReselection = error => [
  "SOURCE_GAME_NOT_FOUND", "SOURCE_VERSION_UNAVAILABLE", "SOURCE_PANEL_REQUIRED", "GAME_BOUND", "INVALID_CONFIG"
].includes(error.code);

async function openTemplateGamePicker(opener) {
  if (opener.disabled) return;
  const form = beginTemplateForm(opener);
  if (!form) return;
  const picker = document.createElement("dialog");
  picker.id = "templateGameSourceDialog";
  picker.className = "game-dialog";
  picker.setAttribute("aria-labelledby", "templateGameSourceTitle");
  picker.innerHTML = `
    <form>
      <h2 id="templateGameSourceTitle">Crear a partir de un partido</h2>
      <label class="dialog-field">Partido de origen
        <select id="templateSourceGame" aria-describedby="templateGameSourceDescription templateGameSourceStatus" required disabled></select>
      </label>
      <p id="templateGameSourceDescription" class="game-source-description" aria-live="polite"></p>
      <p id="templateGameSourceStatus" role="status"></p>
      <details class="game-source-exclusions" id="templateGameSourceExclusions" hidden>
        <summary>Partidos sin un panel disponible</summary>
        <ul></ul>
      </details>
      <p id="templateGameSourceError" class="dialog-error" role="alert"></p>
      <div class="dialog-buttons">
        <button type="button" id="cancelTemplateGameSourceBtn" class="pill">Cancelar</button>
        <button type="submit" id="openTemplateGamePanelBtn" class="pill pill-new" disabled>Editar copia</button>
      </div>
    </form>`;
  form.sourcePicker = picker;
  document.body.append(picker);
  const source = $("#templateSourceGame"), description = $("#templateGameSourceDescription");
  const status = $("#templateGameSourceStatus"), error = $("#templateGameSourceError");
  const exclusions = $("#templateGameSourceExclusions");
  const cancel = $("#cancelTemplateGameSourceBtn"), submit = $("#openTemplateGamePanelBtn");
  const current = () => currentTemplateSession(form) && form.sourcePicker === picker && picker.open;
  let sources = new Map(), loading = false;
  const selected = () => sources.get(source.value);
  const renderSelection = () => {
    const row = selected();
    description.textContent = row?.label ?? "";
    submit.disabled = loading || !row;
  };
  async function loadSources() {
    sources = new Map();
    source.disabled = true;
    setNewGameChoices(source, "Selecciona un partido");
    exclusions.hidden = true;
    setSourceStatus(status, "Cargando partidos…");
    renderSelection();
    try {
      const rows = await initialPanels.listCurrentLocalGamePanelSources();
      if (!current()) return;
      sources = populateGameSourceChoices(source, exclusions, rows);
      setSourceStatus(status, sources.size ? "" : "No hay partidos locales con un panel disponible.");
    } catch {
      if (current()) setSourceStatus(status, "No se pudieron consultar los partidos. Cierra y vuelve a abrir la selección.", true);
    }
  }
  cancel.addEventListener("click", () => picker.close());
  picker.addEventListener("close", () => { if (form.sourcePicker === picker) finishTemplateForm(form); });
  source.addEventListener("change", () => {
    error.textContent = "";
    renderSelection();
  });
  picker.querySelector("form").addEventListener("submit", async event => {
    event.preventDefault();
    const choice = selected();
    if (!current() || !choice || loading) return;
    loading = source.disabled = true;
    renderSelection();
    let panel;
    try {
      panel = await initialPanels.readCurrentLocalGamePanelSource(choice.gameId, choice.versionId);
    } catch (failure) {
      if (!current()) return;
      loading = false;
      if (gameSourceNeedsReselection(failure)) await loadSources();
      else source.disabled = false;
      if (!current()) return;
      renderSelection();
      error.textContent = failure.message + (gameSourceNeedsReselection(failure) ? " Vuelve a elegir el partido." : "");
      (source.disabled ? cancel : source).focus();
      return;
    }
    if (!current()) return;
    form.sourcePicker = null;
    picker.close();
    picker.remove();
    await editTemplateGameCopy(form, panel);
  });
  picker.showModal();
  cancel.focus();
  await loadSources();
  if (current() && !source.disabled && document.activeElement === cancel) source.focus();
}

async function editTemplateGameCopy(form, { sourceGameId, sourceVersionId, doc }) {
  form.gameSourceDocument = panelCanonical(doc);
  form.provenance = { kind: "game", id: sourceGameId, versionId: sourceVersionId };
  try {
    const copy = await editIsolatedPanel({
      dialogId: "newTemplateGameCopyDialog", statusId: "newTemplateGameCopyStatus", title: "Editar copia del panel", doc
    });
    if (!currentTemplateSession(form)) return;
    if (!copy) { finishTemplateForm(form); return; }
    form.doc = copy;
    showTemplateForm(form);
  } catch {
    if (!currentTemplateSession(form)) return;
    finishTemplateForm(form);
    $("#localTemplateStatus").textContent = "No se pudo abrir la copia del panel. Vuelve a elegir el partido.";
  }
}

function showTemplateForm(form) {
  const editing = Boolean(form.edit);
  const dialog = document.createElement("dialog");
  dialog.id = "newTemplateDialog";
  dialog.className = "game-dialog";
  dialog.setAttribute("aria-labelledby", "newTemplateTitle");
  dialog.innerHTML = `
    <form>
      <h2 id="newTemplateTitle">Nueva plantilla</h2>
      ${editing ? "" : `<label class="dialog-field">Nombre
        <input id="newTemplateName" type="text" required autocomplete="off">
      </label>`}
      <p id="newTemplateError" class="dialog-error" role="alert"></p>
      <div class="dialog-buttons">
        <button type="button" id="cancelNewTemplateBtn" class="pill">Cancelar</button>
        <button type="submit" id="submitNewTemplateBtn" class="pill pill-new">Configurar panel</button>
      </div>
    </form>`;
  document.body.append(dialog);
  Object.assign(form, {
    dialog, name: $("#newTemplateName"), submit: $("#submitNewTemplateBtn"),
    cancel: $("#cancelNewTemplateBtn"), error: $("#newTemplateError")
  });
  if (form.doc) $("#newTemplateTitle").textContent = editing ? "Guardar cambios" : "Guardar nueva plantilla";
  renderTemplateForm();
  form.name?.addEventListener("input", () => {
    form.name.setCustomValidity("");
    form.error.textContent = "";
    renderTemplateForm();
  });
  form.cancel.addEventListener("click", () => { if (!busy) dialog.close(); });
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", () => finishTemplateForm(form));
  dialog.querySelector("form").addEventListener("submit", event => {
    event.preventDefault();
    if (editing) void saveTemplateEdit(form);
    else void saveNewTemplate(form);
  });
  dialog.showModal();
  (form.name ?? form.submit).focus();
}

function discardTemplateForm() {
  const form = templateForm;
  if (!form) return;
  templateForm = null;
  form.sourcePicker?.close();
  form.sourcePicker?.remove();
  form.dialog?.close();
  form.dialog?.remove();
  if (blankPanelEditor) {
    blankPanelEditor.status.textContent = form.edit ?
      "La edición se ha cancelado. Puedes cerrar el editor sin guardar." :
      "La creación se ha cancelado. Puedes cerrar el editor sin guardar.";
  }
}

function renderTemplateForm() {
  const form = templateForm;
  if (!form?.dialog) return;
  const locked = busy || Boolean(blankPanelEditor);
  form.submit.disabled = form.cancel.disabled = locked;
  if (form.edit) {
    form.submit.textContent = "Reintentar guardado";
    return;
  }
  form.name.disabled = locked;
  form.submit.textContent = form.doc || form.attempt?.name === form.name.value.trim() ? "Guardar plantilla" : "Configurar panel";
}

async function saveTemplateEdit(form) {
  if (busy || blankPanelEditor || !currentTemplateSession(form)) return;
  $("#localTemplateStatus").textContent = "Guardando cambios…";
  if (form.error) form.error.textContent = "";
  try {
    const saved = await queueOperation(() => {
      if (currentTemplateSession(form)) return updateLocalTemplate(form.edit, form.doc);
    });
    if (!currentTemplateSession(form) || !saved) return;
    markSaved();
    form.dialog?.close();
    finishTemplateForm(form);
    void loadLocalLibrary(saved.changed ? "Plantilla actualizada." : "La plantilla no tiene cambios.");
  } catch (error) {
    if (!currentTemplateSession(form) || error.code === "SCOPE_CHANGED") return;
    setSaveStatus("error");
    if (["TEMPLATE_CHANGED", "TEMPLATE_NOT_FOUND", "TEMPLATE_CONFLICT", "TEMPLATE_UPDATE_CONFLICT", "ID_REUSED"].includes(error.code)) {
      form.dialog?.close();
      finishTemplateForm(form);
      void loadLocalLibrary(error.message);
      return;
    }
    $("#localTemplateStatus").textContent = "";
    if (!form.dialog) showTemplateForm(form);
    form.error.textContent = "No se ha guardado la edición. " + error.message;
  }
}

async function saveTemplateFromGame(form, { id, name, doc }) {
  const { provenance } = form;
  const metadata = { id, name, provenance };
  if (await hasConfirmedLocalTemplateCreation(metadata, doc)) return;
  if (!currentTemplateForm(form)) return;

  // La revalidación y el alta usan transacciones separadas. El borrador conserva su procedencia original.
  let source;
  try {
    source = await initialPanels.readCurrentLocalGamePanelSource(provenance.id, provenance.versionId);
  } catch (error) {
    const action = gameSourceNeedsReselection(error) ? " Vuelve a elegir el partido." : "";
    throw new Error("No se pudo revalidar el panel de origen. " + error.message + action);
  }
  if (!currentTemplateForm(form)) return;
  if (panelCanonical(source.doc) !== form.gameSourceDocument) {
    throw new Error("El panel de origen ha cambiado. Vuelve a elegir el partido para abrir una copia actualizada.");
  }
  await createLocalTemplate(metadata, doc);
}

async function saveNewTemplate(form) {
  if (busy || blankPanelEditor || !currentTemplateForm(form)) return;
  const name = form.name.value.trim();
  form.name.value = name;
  form.name.setCustomValidity(name ? "" : "Introduce el nombre de la plantilla.");
  if (!form.name.reportValidity()) return;
  form.error.textContent = "";
  try {
    let attempt = form.attempt;
    if (!attempt || attempt.name !== name) {
      const doc = form.doc ?? await editIsolatedPanel({
        dialogId: "newTemplateBlankDialog", statusId: "newTemplateBlankStatus", title: "Nueva plantilla",
        returnDialog: form.dialog, returnButton: form.submit
      });
      if (!currentTemplateForm(form)) return;
      if (!doc) { form.dialog.close(); return; }
      const id = form.gameSourceDocument && attempt ? attempt.id : uniqueId();
      form.attempt = attempt = { id, name, doc };
    }
    await queueOperation(async () => {
      if (currentTemplateForm(form)) {
        if (form.gameSourceDocument) await saveTemplateFromGame(form, attempt);
        else await createLocalTemplate({ id: attempt.id, name: attempt.name, provenance: form.provenance }, attempt.doc);
      }
    });
    if (!currentTemplateForm(form)) return;
    markSaved();
    form.dialog.close();
    finishTemplateForm(form);
    void loadLocalLibrary("Plantilla guardada.");
  } catch (error) {
    if (!currentTemplateForm(form) || error.code === "SCOPE_CHANGED") return;
    form.error.textContent = "No se ha guardado la plantilla. " + error.message;
    setSaveStatus("error");
  }
}

const NEW_GAME_MODES = [
  { value: "blank", title: "En blanco",
    paths: '<rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M12 9v6M9 12h6"/>' },
  { value: "template", title: "Elegir plantilla",
    paths: '<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M3.5 10h17M10 10v10"/>' },
  { value: "copy", title: "Copiar panel de otro partido",
    paths: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>' }
];

function openLocalGameForm(context) {
  // Presentación en styles.css (sección «Nuevo partido»).
  const fields = document.createElement("fieldset");
  fields.id = "newGamePanelFields";
  fields.innerHTML = `
    <div class="dialog-field mode-field">
      <span id="newGameModeLabel">Panel inicial</span>
      <div class="mode-cards" role="radiogroup" aria-labelledby="newGameModeLabel">${NEW_GAME_MODES.map(({ value, title, paths }) => `
        <label class="mode-card"><input type="radio" name="newGameModeChoice" value="${value}" ${value === "blank" ? "" : "disabled"}>
          <span class="mode-icon"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg></span>
          <strong class="mode-text">${title}</strong><span class="mode-mark" aria-hidden="true"></span></label>`).join("")}
      </div>
      <select id="newGamePanelMode" class="mode-select" required tabindex="-1" aria-hidden="true">
        <option value="" disabled selected>Elige cómo crear el panel</option>
        ${NEW_GAME_MODES.map(({ value, title }) => `<option value="${value}" ${value === "blank" ? "" : "disabled"}>${title}</option>`).join("")}
      </select>
    </div>
    <label class="dialog-field" id="newGameSourceField" hidden>
      <span id="newGameSourceLabel"></span>
      <select id="newGamePanelSource" aria-describedby="newGameSourceDescription newGameSourceStatus"></select>
    </label>
    <p id="newGameSourceDescription" class="game-source-description" aria-live="polite"></p>
    <p id="newGameSourceStatus" role="status"></p>
    <details class="game-source-exclusions" id="newGameSourceExclusions" hidden>
      <summary>Partidos sin un panel disponible</summary>
      <ul></ul>
    </details>
  `;
  $("#newGameError").before(fields);
  const form = {
    context, fields, mode: $("#newGamePanelMode"), source: $("#newGamePanelSource"),
    description: $("#newGameSourceDescription"), status: $("#newGameSourceStatus"),
    exclusions: $("#newGameSourceExclusions"), gameSources: new Map(), templates: [], gameRows: [],
    choices: [...fields.querySelectorAll('input[name="newGameModeChoice"]')],
    request: null, attempt: null
  };
  localGameForm = form;
  form.focusMode = () => (form.choices.find(choice => choice.checked && !choice.disabled) ?? form.choices[0]).focus();
  for (const choice of form.choices) choice.addEventListener("change", () => {
    if (choice.disabled) return;
    form.mode.value = choice.value;
    form.mode.dispatchEvent(new Event("change", { bubbles: true }));
  });
  form.mode.addEventListener("focus", form.focusMode);
  form.mode.addEventListener("change", () => {
    if (form.mode.selectedOptions[0]?.disabled) form.mode.value = "";
    $("#newGameError").textContent = "";
    renderNewGameSources(form);
  });
  form.source.addEventListener("change", () => {
    $("#newGameError").textContent = "";
    form.description.textContent = form.gameSources.get(form.source.value)?.label ?? "";
    renderLocalGameControls();
  });
  renderLocalGameControls();
}

function discardLocalGameForm() {
  if (!localGameForm) return;
  localGameForm.fields.remove();
  localGameForm = null;
  $("#createGameBtn").textContent = "Crear partido";
  if (blankPanelEditor) {
    blankPanelEditor.status.textContent = "La cuenta o el equipo han cambiado. Puedes cancelar el borrador para continuar.";
  }
}

function setNewGameChoices(select, prompt, options = []) {
  const first = new Option(prompt, "", true, true);
  first.disabled = true;
  select.replaceChildren(first, ...options);
}

function renderNewGameSources(form) {
  const mode = form.mode.value;
  for (const choice of form.choices) choice.checked = choice.value === mode;
  form.gameSources = new Map();
  form.description.textContent = "";
  form.exclusions.hidden = true;
  const template = mode === "template";
  $("#newGameSourceField").hidden = !mode || mode === "blank";
  $("#newGameSourceLabel").textContent = template ? "Plantilla" : "Partido de origen";
  form.source.disabled = true;
  if (template) {
    setNewGameChoices(form.source, "Selecciona una plantilla", form.templates.map(row => new Option(row.name, row.id)));
    form.source.disabled = !form.templates.length;
  } else if (mode === "copy") {
    form.gameSources = populateGameSourceChoices(form.source, form.exclusions, form.gameRows);
  } else setNewGameChoices(form.source, "Selecciona un partido");
  renderLocalGameControls();
}

async function loadNewGameSources(form) {
  if (!currentLocalGameForm(form)) return;
  const request = {};
  form.request = request;
  form.templates = [];
  form.gameRows = [];
  renderNewGameSources(form);
  setSourceStatus(form.status, "Consultando orígenes…");
  const [templates, games] = await Promise.allSettled([
    listUsableLocalTemplates(), initialPanels.listCurrentLocalGamePanelSources()
  ]);
  if (!currentLocalGameForm(form) || form.request !== request) return;
  form.templates = templates.status === "fulfilled" ? templates.value.templates : [];
  form.gameRows = games.status === "fulfilled" ? games.value : [];
  const available = { blank: true, template: Boolean(form.templates.length), copy: form.gameRows.some(row => row.versionId) };
  for (const choice of form.choices) choice.disabled = !available[choice.value];
  for (const option of form.mode.options) option.disabled = !available[option.value];
  if (!available[form.mode.value]) form.mode.value = "";
  const failures = [
    templates.status === "rejected" && "No se pudieron consultar las plantillas.",
    games.status === "rejected" && "No se pudieron consultar los partidos."
  ].filter(Boolean);
  const invalidTemplates = templates.value?.unavailable ? "Hay plantillas guardadas que no se pueden utilizar." : "";
  setSourceStatus(form.status, [...failures, invalidTemplates].filter(Boolean).join(" "), Boolean(failures.length));
  renderNewGameSources(form);
}

function selectedNewGamePanel(form) {
  if (!form.mode.value || form.mode.selectedOptions[0]?.disabled) return null;
  const mode = form.mode.value;
  if (mode === "blank") return { mode };
  if (mode === "template") {
    const template = form.templates.find(row => row.id === form.source.value);
    return template?.currentVersionId ? { mode, templateId: template.id, versionId: template.currentVersionId } : null;
  }
  if (mode === "copy") {
    const game = form.gameSources.get(form.source.value);
    if (game) return { mode, sourceGameId: game.gameId, versionId: game.versionId };
  }
  return null;
}

function renderLocalGameControls() {
  const form = localGameForm;
  if (!form) return;
  const locked = busy || accountBlocked() || Boolean(blankPanelEditor);
  form.fields.disabled = locked;
  const button = $("#createGameBtn");
  button.disabled = locked || !selectedNewGamePanel(form);
  const blank = form.mode.value === "blank";
  const hasDraft = form.attempt?.selection.mode === "blank" && form.attempt.doc &&
    form.attempt.game.jornada === $("#roundInput").value.trim() && form.attempt.game.rival === $("#rivalInput").value.trim();
  button.textContent = blank && !hasDraft ? "Configurar panel" : "Crear partido";
}

async function editIsolatedPanel({
  dialogId = "newGameBlankDialog", statusId = "newGameBlankStatus", title = "Panel del nuevo partido", doc, returnDialog, returnButton
}) {
  const dialog = document.createElement("dialog");
  dialog.id = dialogId;
  dialog.className = "game-dialog isolated-panel-dialog";
  dialog.setAttribute("aria-label", title);
    dialog.innerHTML = '<p class="dialog-warning blank-panel-status" role="status"></p><div class="editor-view"></div>';
  const host = dialog.querySelector(".editor-view");
  const status = dialog.querySelector(".blank-panel-status");
  status.id = statusId;
  dialog.addEventListener("cancel", event => event.preventDefault());
  dialog.addEventListener("keydown", event => {
    if (event.key !== "Escape" || host.querySelector("dialog[open]")) return;
    const cancel = host.querySelector('[data-act="cancel"]');
    if (cancel) { event.preventDefault(); cancel.click(); }
  }, true);
  document.body.append(dialog);
  blankPanelEditor = { dialog, status };
  try {
    dialog.showModal();
    renderLocalGameControls();
    renderTemplateForm();
    const draft = doc ? editExistingPanel(host, doc, { title }) : editBlankPanel(host, { title });
    host.querySelector('[data-act="cancel"]')?.focus();
    return await draft;
  } finally {
    dialog.close();
    dialog.remove();
    blankPanelEditor = null;
    renderLocalGameControls();
    renderTemplateForm();
    if (localScreens?.screen === "plantillas") renderTemplateActions();
    if (returnDialog?.open) returnButton.focus();
  }
}

function currentOwnPanelEdit(edit) {
  return ownPanelEdit === edit && currentGameId === edit.gameId &&
    storageContext() === edit.context && !accountBlocked() && storageReady;
}

function invalidateOwnPanelEdit() {
  const edit = ownPanelEdit;
  if (!edit) return;
  ownPanelEdit = null;
  edit.controller.abort();
  edit.retryDialog?.remove();
  if (blankPanelEditor?.dialog.id === "editOwnGamePanelDialog") {
    blankPanelEditor.status.textContent = "El partido, la cuenta o el equipo han cambiado. Este borrador no se guardará.";
  }
}

function finishOwnPanelEdit(edit) {
  if (ownPanelEdit !== edit) return;
  ownPanelEdit = null;
  edit.retryDialog?.remove();
  $("#moreBtn")?.focus({ preventScroll: true });
}

function showOwnPanelRetry(edit, message) {
  if (!edit.retryDialog) {
    const dialog = document.createElement("dialog");
    dialog.className = "game-dialog";
    dialog.setAttribute("aria-labelledby", "ownPanelRetryTitle");
    dialog.innerHTML = `<h2 id="ownPanelRetryTitle">Guardar cambios del partido</h2>
      <p class="dialog-error" role="alert"></p>
      <div class="dialog-buttons">
        <button type="button" class="pill" data-action="cancel">Cancelar</button>
        <button type="button" class="pill pill-new" data-action="retry">Reintentar guardado</button>
      </div>`;
    edit.retryDialog = dialog;
    dialog.querySelector('[data-action="cancel"]').addEventListener("click", () => { if (!busy) dialog.close(); });
    dialog.querySelector('[data-action="retry"]').addEventListener("click", () => { void saveOwnPanelEdit(edit); });
    dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
    dialog.addEventListener("close", () => finishOwnPanelEdit(edit));
    document.body.append(dialog);
    dialog.showModal();
  }
  edit.retryDialog.querySelector(".dialog-error").textContent = message;
  edit.retryDialog.querySelectorAll("button").forEach(button => { button.disabled = false; });
  edit.retryDialog.querySelector('[data-action="retry"]').focus();
}

async function saveOwnPanelEdit(edit) {
  if (busy || !currentOwnPanelEdit(edit)) return;
  const buttons = edit.retryDialog?.querySelectorAll("button");
  buttons?.forEach(button => { button.disabled = true; });
  try {
    const saved = await queueOperation(async () => {
      if (!currentOwnPanelEdit(edit)) return null;
      const result = await updateLocalGamePanel(edit, edit.doc, { signal: edit.controller.signal });
      if (result.changed) notifyChange(edit.gameId);
      if (currentOwnPanelEdit(edit)) await updateLocalPanel(true);
      return result;
    });
    if (!saved || !currentOwnPanelEdit(edit)) return;
    finishOwnPanelEdit(edit);
    markSaved();
    setFeedback(saved.changed ? "Panel del partido guardado." : "El panel del partido no tiene cambios.", "success");
  } catch (error) {
    if (!currentOwnPanelEdit(edit) || error.code === "SCOPE_CHANGED") return;
    setSaveStatus("error");
    if (["GAME_CHANGED", "GAME_NOT_FOUND", "PANEL_REQUIRED", "PANEL_CHANGED", "PANEL_UPDATE_CONFLICT",
      "HAS_EVENTS", "PANEL_IN_USE", "ID_REUSED", "INVALID_CONFIG", "GAME_BOUND"].includes(error.code)) {
      finishOwnPanelEdit(edit);
      setFeedback(error.message, "error");
      await refreshState();
      return;
    }
    showOwnPanelRetry(edit, "No se ha guardado la edición. " + error.message);
  } finally {
    buttons?.forEach(button => { button.disabled = false; });
  }
}

async function openOwnPanelEditor() {
  const context = storageContext(), gameId = currentGameId, baseVersionId = panelVersionId();
  if (busy || ownPanelEdit || blankPanelEditor || !gameId || !baseVersionId || accountBlocked() ||
      !storageReady || awaitingPanel() || lastAppliedContext !== context || editorPanelMessage()) return;
  const edit = { context, gameId, baseVersionId, operationId: uniqueId(), controller: new AbortController() };
  ownPanelEdit = edit;
  try {
    const initial = await readInitialGamePanel(gameId);
    if (!currentOwnPanelEdit(edit)) return;
    if (initial?.version.id !== baseVersionId) {
      finishOwnPanelEdit(edit);
      setFeedback("El panel del partido ha cambiado. Vuelve a abrir el editor.", "error");
      await refreshState();
      return;
    }
    edit.doc = await editIsolatedPanel({
      dialogId: "editOwnGamePanelDialog", statusId: "editOwnGamePanelStatus",
      title: "Editar panel del partido", doc: initial.version.doc
    });
    if (!currentOwnPanelEdit(edit)) return;
    if (!edit.doc) { finishOwnPanelEdit(edit); return; }
    await saveOwnPanelEdit(edit);
  } catch {
    if (!currentOwnPanelEdit(edit)) return;
    finishOwnPanelEdit(edit);
    setFeedback("No se ha podido abrir el panel propio del partido.", "error");
  }
}

function createGameWithPanel({ game, selection, doc }) {
  if (selection.mode === "blank") return initialPanels.createLocalGameWithInitialPanel(game, doc);
  if (selection.mode === "template") return createLocalGameFromTemplate(game, selection.templateId, selection.versionId);
  return initialPanels.createLocalGameFromGame(game, selection.sourceGameId, selection.versionId, { currentOnly: true });
}

async function createLocalGame(form, jornada, rival) {
  if (!currentLocalGameForm(form) || blankPanelEditor) return;
  const selection = selectedNewGamePanel(form);
  if (!selection) return;
  const key = JSON.stringify([jornada, rival, selection]);
  let attempt = form.attempt?.key === key ? form.attempt : null;
  let confirmed = false;
  $("#newGameError").textContent = "";
  try {
    if (!attempt) {
      const doc = selection.mode === "blank" ? await editIsolatedPanel({
        returnDialog: $("#newGameDialog"), returnButton: $("#createGameBtn")
      }) : null;
      if (!currentLocalGameForm(form) || (selection.mode === "blank" && !doc)) return;
      const game = { id: uniqueId(), jornada, rival, createdAt: new Date().toISOString() };
      form.attempt = attempt = { key, game, selection, doc };
    }
    ++revision;
    await queueOperation(async () => {
      if (!currentLocalGameForm(form)) return;
      await createGameWithPanel(attempt);
      confirmed = true;
      if (!currentLocalGameForm(form)) return;
      notifyChange(attempt.game.id, false, true);
      const state = await readState();
      if (!currentLocalGameForm(form)) return;
      applyState(state, { recheckPanel: true });
      $("#newGameDialog").close();
      if (localScreens?.screen === "inicio") {
        location.hash = "registro";
        renderLocalScreens();
      }
      markSaved();
      setFeedback("Partido creado.", "success");
    });
  } catch (error) {
    if (!currentLocalGameForm(form) || error.code === "SCOPE_CHANGED") return;
    if (confirmed) {
      markSaved();
      $("#newGameError").textContent = "El partido se guardó. Vuelve a pulsar Crear partido para actualizar la lista.";
      return;
    }
    $("#newGameError").textContent = "No se ha confirmado el alta. " + error.message;
    setSaveStatus("error");
    if (selection.mode === "copy" && gameSourceNeedsReselection(error)) {
      $("#newGameError").textContent += " Vuelve a elegir el partido.";
      await loadNewGameSources(form);
      if (!currentLocalGameForm(form)) return;
      if (form.source.disabled) form.focusMode();
      else form.source.focus();
    } else if (selection.mode === "template" && ["TEMPLATE_NOT_FOUND", "TEMPLATE_VERSION_UNAVAILABLE",
      "GAME_BOUND", "INVALID_CONFIG"].includes(error.code)) {
      await loadNewGameSources(form);
      if (currentLocalGameForm(form)) form.focusMode();
    }
  }
}

function openNewGame() {
  if (accountBlocked()) return;
  if (busy || !storageReady || blankPanelEditor) return;
  discardLocalGameForm();
  legacyGameAttempt = null;
  $("#newGameForm").reset();
  $("#roundInput").setCustomValidity("");
  $("#rivalInput").setCustomValidity("");
  $("#newGameError").textContent = "";
  const context = storageContext();
  if (localWithoutAccount(context)) openLocalGameForm(context);
  $("#newGameDialog").showModal();
  $("#roundInput").focus();
  if (localGameForm) void loadNewGameSources(localGameForm);
}

async function createGame(event) {
  event.preventDefault();
  if (accountBlocked()) return;
  if (busy || !storageReady || !$("#newGameDialog").open) return;
  const round = $("#roundInput"), rival = $("#rivalInput");
  round.value = round.value.trim();
  rival.value = rival.value.trim();
  round.setCustomValidity(round.value ? "" : "Introduce la jornada.");
  rival.setCustomValidity(rival.value ? "" : "Introduce el rival.");
  if (!$("#newGameForm").reportValidity()) return;
  if (localGameForm) { await createLocalGame(localGameForm, round.value, rival.value); return; }
  const context = storageContext();
  const attempt = !context.scope && legacyGameAttempt?.context === context &&
    legacyGameAttempt.game.jornada === round.value && legacyGameAttempt.game.rival === rival.value ? legacyGameAttempt : null;
  const game = attempt?.game ?? { id: uniqueId(), jornada: round.value, rival: rival.value, createdAt: new Date().toISOString() };
  const expectedRecord = configurationContext === context ? buttonRecord : null;
  ++revision;
  chosen = null;
  try {
    await queueOperation(async () => {
      const panel = context.scope ? panelSnapshot(buttonRecord) : attempt?.panel ?? panelSnapshot(expectedRecord);
      if (!context.scope) {
        if (!panel) throw Object.assign(Error("No hay un panel guardado disponible."), { code: "PANEL_REQUIRED" });
        legacyGameAttempt = { context, game, panel };
      }
      const state = await createGameAndSelect(game, panel);
      if (context.scope) {
        try { gameUsage = (await recordGameUsage(game.id, buttonRecord && currentVersion(buttonRecord).id)) ?? gameUsage; } catch {}
      } else {
        await refreshUsage();
      }
      assertContext(context);
      applyState(state);
      $("#newGameDialog").close();
      markSaved();
      setFeedback("Partido creado.", "success");
      notifyChange(game.id, false, context.scope !== null || state.currentGameId === game.id);
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED' || storageContext() !== context) return;
    if (!context.scope && ["PANEL_CHANGED", "PANEL_REQUIRED"].includes(error.code)) {
      legacyGameAttempt = null;
      $("#newGameError").textContent = "El panel del nuevo partido ha cambiado. Revisa los datos y vuelve a pulsar Crear partido.";
      setSaveStatus("error");
      await reloadButtonConfiguration();
      return;
    }
    $("#newGameError").textContent = "No se ha creado el partido. " + error.message;
    setSaveStatus("error");
    setFeedback("No se ha podido crear el partido.", "error");
  }
}

function askDeleteGame() {
  if (accountBlocked()) return;
  const game = gameById(currentGameId);
  if (busy || !storageReady || !game) return;
  deletionTarget = { ...game };
  $("#deleteGameMessage").textContent = `¿Seguro que quieres eliminar el partido ${game.jornada} - ${game.rival}? También se eliminarán todas sus acciones defensivas registradas. Esta operación no se puede deshacer.`;
  $("#deleteGameError").textContent = "";
  $("#deleteGameDialog").showModal();
  $("#cancelDeleteBtn").focus();
}

async function confirmDeleteGame() {
  if (accountBlocked()) return;
  if (busy || !storageReady || !deletionTarget || !$("#deleteGameDialog").open) return;
  const gameId = deletionTarget.id;
  ++revision;
  chosen = null;
  try {
    await queueOperation(async () => {
      const state = await deleteGame(gameId);
      $("#deleteGameDialog").close();
      deletionTarget = null;
      applyState(state);
      markSaved();
      setFeedback("Partido eliminado. Selecciona o crea un partido.", "success");
      notifyChange(gameId, true);
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED') return;
    $("#deleteGameError").textContent = "No se ha eliminado el partido. " + error.message;
    setSaveStatus("error");
    setFeedback("No se ha podido eliminar el partido.", "error");
    if (error.code === "GAME_NOT_FOUND") await refreshState();
  }
}

// Fase 10: vaciar partido. Conserva el partido (ID, jornada, rival) y borra todos sus tiros de forma atómica.
function clearMessage(game, count) {
  const account = storageContext().scope ? " También se borrarán en tus otros dispositivos con esta cuenta." : "";
  return `Se borrarán los ${count === 1 ? "1 tiro" : count + " tiros"} de ${labelForGame(game)}. El partido se conserva (jornada y rival) para empezar de cero.${account} Esta operación no se puede deshacer.`;
}

function askClearGame() {
  if (accountBlocked()) return;
  const game = gameById(currentGameId);
  if (busy || !storageReady || !game || !events.length) return;
  clearTarget = { id: game.id, ids: events.map(event => event.id) };
  $("#clearGameMessage").textContent = clearMessage(game, events.length);
  $("#clearGameError").textContent = "";
  $("#clearGameDialog").showModal();
  $("#cancelClearBtn").focus();
}

async function confirmClearGame() {
  if (accountBlocked()) return;
  if (busy || !storageReady || !clearTarget || !$("#clearGameDialog").open) return;
  const { id: gameId, ids } = clearTarget;
  ++revision;
  chosen = null;
  pendingShot = null;
  try {
    await queueOperation(async () => {
      const state = await clearGameEvents(gameId, ids);
      $("#clearGameDialog").close();
      applyState(state);
      markSaved();
      setFeedback("Partido vaciado: se han borrado sus tiros.", "success");
      notifyChange(gameId);
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED') return;
    setSaveStatus("error");
    if (error.code === "GAME_CHANGED") {
      await refreshState();
      const game = gameById(gameId);
      if (game && $("#clearGameDialog").open) {
        clearTarget = { id: gameId, ids: events.map(event => event.id) };
        $("#clearGameMessage").textContent = clearMessage(game, events.length);
      }
    }
    $("#clearGameError").textContent = "No se ha vaciado el partido. " + error.message;
    setFeedback("No se ha podido vaciar el partido.", "error");
    if (error.code === "GAME_NOT_FOUND") await refreshState();
  }
}

function categoryFor(id) {
  return configuration?.categories.find(category => category.id === id);
}

function isChosen(category, action, strategy = null) {
  return chosen?.category === category && chosen?.actionId === action && chosen?.strategyId === strategy;
}

function buildSimpleActions(category, targetId, preserveControls = false) {
  const actions = categoryFor(category)?.actions ?? [];
  const markup = simpleActionsMarkup(category, actions,
    id => summarize(events.filter(event => matchesEvent(event, category, id))), id => isChosen(category, id));
  if (!preserveControls || !updateRegistrationMarkup($(targetId), markup)) $(targetId).innerHTML = markup;
}

function buildDirectActions(preserveControls = false) {
  const actions = categoryFor("directo")?.actions ?? [];
  const markup = directMatrixMarkup(actions, {
    statFor: (action, defense) => summarize(events.filter(event => matchesEvent(event, "directo", action, defense))),
    typeStat: action => summarize(events.filter(event => matchesEvent(event, "directo", action))),
    chosen, isChosen: (action, defense) => isChosen("directo", action, defense)
  });
  if (!preserveControls || !updateRegistrationMarkup($("#directActions"), markup)) $("#directActions").innerHTML = markup;
}

// Distribución adaptable: filas equilibradas y pasos 0–3 hasta que todo cabe (js/distribucion.js).
function refit() {
  const root = $("#registrationView");
  if (localScreens?.screen || !root?.getClientRects || root.hidden || !configuration) return;
  delete root.dataset.fits;
  const result = fitRegistro(root, { narrow: root.clientWidth < 660, checkHeight: matchMedia(FIT_QUERY).matches });
  if (!result) return;
  fitState = result;
  root.dataset.rows = String(result.rows);
  root.dataset.fits = String(result.fits);
}

// La lectura no ocupa la cola de mutaciones. Solo la petición vigente puede cambiar la vista.
function updateLocalPanel(recheck) {
  const context = storageContext();
  const gameId = currentGameId;
  if (context.scope || !gameById(gameId)) {
    localPanel = null;
    panelRequest = null;
    return;
  }
  if (localPanel?.gameId !== gameId || localPanel.context !== context) {
    localPanel = { gameId, context, status: "loading" };
    panelRequest = null;
  } else if (!recheck && (panelRequest || localPanel.status !== "loading")) return;
  if (accountBlocked()) return;

  const request = {};
  panelRequest = request;
  const isCurrent = () => panelRequest === request && currentGameId === gameId &&
    storageContext() === context && !accountBlocked();
  const previous = localPanel;
  return (async () => {
    let next;
    try {
      const panel = await readInitialGamePanel(gameId);
      if (panel) {
        next = previous.status === "own" && previous.versionId === panel.version.id && previous.configuration
          ? previous
          : { ...previous, status: "own", versionId: panel.version.id, configuration: configurationFromDoc(panel.version.doc) };
      } else if (previous.versionId) {
        throw new Error("Falta la asociación del panel propio.");
      } else {
        next = { gameId, context, status: "legacy" };
      }
    } catch {
      next = { ...previous, status: "error", configuration: null };
    }
    if (!isCurrent()) return;
    panelRequest = null;
    localPanel = next;
    if (next.status !== previous.status || next.versionId !== previous.versionId || next.configuration !== previous.configuration) {
      chosen = null;
      pendingShot = null;
      syncGameConfiguration();
      render();
    } else renderSelection();
  })();
}

// Estadísticas de cada partido con la configuración con la que registró (las anteriores no se reescriben).
// Fase 9C: cada partido registra y muestra Estadísticas con su propia configuración de pantalla.
// Sin partido activo se muestra la predeterminada (la que recibirán los partidos nuevos).
function syncGameConfiguration() {
  if (localPanel && localPanel.status !== "legacy") {
    configuration = localPanel.configuration ?? null;
    return;
  }
  if (buttonRecord && configurationContext === storageContext()) {
    const version = currentGameId ? versionForGame(buttonRecord, gameUsage, currentGameId, events.length > 0) : currentVersion(buttonRecord);
    if (version.id !== buttonVersion?.id) {
      buttonVersion = version;
      legacyConfiguration = configurationFromDoc(version.doc);
      if (chosen) {
        const selection = resolveSelection(legacyConfiguration, chosen);
        chosen = selection && { ...selection, panelVersionId: null };
      }
    }
  }
  configuration = configurationContext === storageContext() ? legacyConfiguration : null;
}

function panelVersionId() {
  return localPanel?.status === "own" ? localPanel.versionId : null;
}

function awaitingPanel() {
  return Boolean(panelRequest) || localPanel?.status === "loading";
}

function editorPanelMessage() {
  if (localPanel?.status === "error") return "No se ha podido verificar qué panel utiliza este partido.";
  if (localPanel?.status === "own") {
    if (events.length) return OWN_PANEL_SHOTS_LOCK;
    if (gameUsage[currentGameId]?.length) return OWN_PANEL_RECORDS_LOCK;
  }
  return "";
}

function statsConfiguration() {
  return configuration;
}

async function refreshUsage() {
  const context = storageContext();
  const usage = await readGameUsage().catch(() => ({}));
  if (storageContext() === context) gameUsage = usage;
}

function useButtonConfiguration(loaded) {
  configurationContext = storageContext();
  buttonRecord = loaded.record;
  if (loaded.usage) gameUsage = loaded.usage;
  buttonVersion = loaded.version;
  legacyConfiguration = loaded.configuration;
  if (!localPanel || localPanel.status === "legacy") {
    syncGameConfiguration();
    if (chosen) {
      const selection = resolveSelection(configuration, chosen);
      chosen = selection && { ...selection, panelVersionId: null };
    }
    pendingShot = null;
  }
}

// Otra pestaña (o el editor) ha guardado: se relee sin recargar la página.
async function reloadButtonConfiguration() {
  try {
    const context = storageContext();
    const loaded = await loadButtonConfiguration(csvSource ?? {});
    assertContext(context);
    useButtonConfiguration(loaded);
    await refreshUsage();
    assertContext(context);
    syncGameConfiguration();
    render();
  } catch (error) { if (error.code !== "SCOPE_CHANGED") setFeedback(error.message, "error"); }
}

function renderSelection() {
  const locked = busy || accountBlocked();
  const waiting = awaitingPanel();
  const panelError = localPanel?.status === "error" ? "No se ha podido leer el panel de este partido. Vuelve a seleccionar el partido o recarga la página." : "";
  $("#selectedCategory").textContent = chosen ? categoryFor(chosen.category).name : "Selección";
  const selectedText = chosen
    ? `${chosen.action}${chosen.strategy ? ` · ${chosen.strategy}` : ""}`
    : (gameById(currentGameId) ? "Selecciona una acción o defensa" : "Selecciona o crea un partido");
  $("#selectedDescription").textContent = selectedText;
  for (const button of $("#resultButtons").querySelectorAll("button")) {
    button.disabled = activeView !== "registro" || locked || waiting || !storageReady || !configuration || !gameById(currentGameId) || !chosen || !chosen.shots.includes(Number(button.dataset.points));
  }
  document.querySelectorAll(".action-btn, .defense-btn").forEach(button => {
    if (blankPanelEditor?.dialog.contains(button)) return;
    button.disabled = locked || waiting || !storageReady || !configuration || !gameById(currentGameId);
  });
  const hasGame = storageReady && Boolean(gameById(currentGameId));
  $("#undoBtn").disabled = locked || !hasGame || events.length === 0;
  $("#deleteGameBtn").disabled = locked || !hasGame;
  // Vaciar solo tiene sentido con tiros.
  $("#clearGameBtn").disabled = locked || !hasGame || events.length === 0;
  $("#noGameNotice").hidden = Boolean(hasGame);
  $("#noGameNotice").textContent = activeView === "estadisticas"
    ? "Selecciona o crea un partido para consultar sus estadísticas."
    : "Selecciona o crea un partido para registrar.";
  $("#gameSelect").disabled = locked || !storageReady;
  $("#newGameBtn").disabled = locked || !storageReady;
  for (const id of ["#createGameBtn", "#confirmDeleteBtn", "#cancelNewGameBtn", "#cancelDeleteBtn", "#roundInput", "#rivalInput",
    "#confirmClearBtn", "#cancelClearBtn", "#clearExportBtn"]) $(id).disabled = locked;
  renderLocalGameControls();
  renderLocalScreens();
  renderTemplateForm();
  $("#exportCsvBtn").disabled = locked || !hasGame;
  // Fase 9D: un partido con tiros no puede cambiar su panel (deshacer, eliminar o crear otro partido).
  const editMessage = editorPanelMessage() || (hasGame && events.length > 0 ? LOCK_MESSAGE : "");
  $("#editButtonsBtn").disabled = locked || waiting || !storageReady || Boolean(editMessage);
  $("#editLockNote").textContent = editMessage;
  $("#editLockNote").hidden = !editMessage;
  const loadingMessage = waiting && !configuration ? "Cargando el panel del partido…" : "";
  const configMessage = panelError || loadingMessage ||
    ((!localPanel || localPanel.status === "legacy") ? configurationError : "");
  $("#configurationError").textContent = configMessage || "";
  $("#configurationError").hidden = !configMessage;
  const statsState = $("#statisticsState");
  if (statsState) {
    statsState.textContent = !storageReady ? "Estadísticas no actualizadas: almacenamiento no disponible." : panelError || loadingMessage;
    statsState.hidden = !statsState.textContent;
  }
  updateEditorAccess();
}

function render({ preserveControls = false } = {}) {
  renderGameOptions();
  for (const [id, title, fallback] of [["transicion", "#transitionTitle", "Transición"], ["estatico", "#staticTitle", "Estático"], ["directo", "#directTitle", "Bloqueo directo"]]) {
    ($(title).querySelector?.(".category-title") || $(title)).textContent = categoryFor(id)?.name.toUpperCase() ?? fallback;
  }
  buildSimpleActions("transicion", "#transitionActions", preserveControls);
  buildSimpleActions("estatico", "#staticActions", preserveControls);
  buildDirectActions(preserveControls);
  for (const [category, id] of [
    ["transicion", "#transitionTotal"], ["estatico", "#staticTotal"], ["directo", "#directTotal"]
  ]) {
    $(id).innerHTML = attemptsMarkup(summarize(events.filter((e) => matchesEvent(e, category))));
  }
  const total = summarize(events);
  $("#gameTotal").innerHTML = `Anotados/intentos · ${total.attempts ? `<b class="made">${total.made}</b>/<b>${total.attempts}</b>` : "—"}`;
  // Marcador: puntos concedidos / puntos intentados (suma de valores 2/3).
  const scoreboard = $("#scoreboardValue");
  if (scoreboard) {
    const attempted = pointsAttempted(events);
    scoreboard.innerHTML = events.length ? `<span class="made">${total.pointsAllowed}</span>/${attempted}` : "—";
    scoreboard.setAttribute?.("aria-label", events.length ? `${total.pointsAllowed} puntos concedidos de ${attempted} intentados` : "Sin tiros registrados");
  }
  renderSelection();
  refit();
  renderDashboard(statsConfiguration(), events, gameById(currentGameId));
}

function onActionPick(button) {
  if (accountBlocked()) return;
  if (busy || awaitingPanel() || !configuration || !gameById(currentGameId) || button.disabled) return;
  const { category, action, strategy } = button.dataset;
  const value = resolveSelection(configuration, { category, actionId: action, strategyId: strategy ?? null });
  if (!value) return;
  chosen = isChosen(category, action, value.strategyId) ? null : { ...value, panelVersionId: panelVersionId() };
  pendingShot = null;
  render();
  setFeedback(chosen ? "Selecciona uno de los resultados habilitados." : "Selección cancelada.");
}

async function recordResult(points, resultado) {
  if (accountBlocked()) return;
  if (busy || awaitingPanel() || !storageReady || !gameById(currentGameId) || !chosen) return;
  const selection = resolveSelection(configuration, chosen);
  if (!selection || !selection.shots.includes(points) || !["anotado", "fallado"].includes(resultado)) return;
  const expectedVersionId = chosen.panelVersionId;
  if (expectedVersionId !== panelVersionId()) return;
  const context = storageContext();
  const game = { ...gameById(currentGameId) };
  const legacyLocal = !context.scope && !expectedVersionId;
  const panel = legacyLocal && configurationContext === context && buttonRecord && buttonVersion
    ? { version: buttonVersion, usedIds: buttonRecord.usedIds } : null;
  // Mantener el ID y fecha del intento fallido cuando se repite el mismo resultado.
  const previous = pendingShot?.event;
  const event = previous?.gameId === game.id && pendingShot.panelVersionId === expectedVersionId &&
    previous.categoria_id === selection.category && previous.accion_id === selection.actionId &&
    previous.defensa_id === selection.strategyId && previous.valor_tiro === points && previous.resultado === resultado
      ? previous : makeShotEvent(uniqueId(), game, selection, points, resultado);
  pendingShot = { event, panelVersionId: expectedVersionId };
  chosen = null; // Consumir antes de esperar IndexedDB: respuesta inmediata.
  ++revision;
  render();
  let committed = false;
  try {
    await queueOperation(async () => {
      if (expectedVersionId) await addLocalEventWithInitialPanel(game.id, event, expectedVersionId);
      else if (legacyLocal) {
        if (!panel) throw Object.assign(Error("No hay un panel guardado disponible."), { code: "PANEL_REQUIRED" });
        await addEvent(event, selection.shots, panel);
      } else {
        await addEvent(event, selection.shots, buttonRecord && buttonVersion ? { version: buttonVersion, usedIds: buttonRecord.usedIds } : null);
      }
      committed = true;
      pendingShot = null;
      if (context.scope) {
        try { gameUsage = (await recordGameUsage(game.id, buttonVersion?.id)) ?? gameUsage; } catch {}
      } else if (legacyLocal) {
        await refreshUsage();
      }
      assertContext(context);
      notifyChange(game.id);
      applyState(await readState());
      markSaved();
      setFeedback("Tiro registrado.", "success");
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED' || storageContext() !== context) return;
    if (expectedVersionId && ["PANEL_CHANGED", "PANEL_REQUIRED"].includes(error.code)) {
      chosen = null;
      pendingShot = null;
      setSaveStatus("error");
      if (currentGameId === game.id && localPanel?.context === context) {
        localPanel = { ...localPanel, status: "loading", configuration: null };
        const reading = updateLocalPanel(true);
        syncGameConfiguration();
        render();
        setFeedback("El tiro no se ha guardado. El panel ha cambiado. Vuelve a elegir la acción.", "error");
        await reading;
      }
      return;
    }
    if (legacyLocal && ["PANEL_CHANGED", "PANEL_REQUIRED"].includes(error.code)) {
      chosen = null;
      pendingShot = null;
      setSaveStatus("error");
      await refreshState();
      if (storageContext() === context) {
        render();
        setFeedback("El tiro no se ha guardado. Actualiza el panel si sigue sin estar disponible y vuelve a elegir la acción.", "error");
      }
      return;
    }
    if (error.code === "EVENT_CONFLICT") pendingShot = null;
    if (!committed && currentGameId === game.id && expectedVersionId === panelVersionId() && error.code !== "GAME_NOT_FOUND") {
      chosen = { ...selection, panelVersionId: expectedVersionId };
    }
    // La selección restaurada permite repetir con una sola pulsación (la relectura puede no volver a pintar).
    renderSelection();
    setSaveStatus("error");
    setFeedback(committed ? "El tiro está guardado, pero no se han podido actualizar las estadísticas. Recarga para recuperarlas."
      : error.code === "GAME_NOT_FOUND" ? error.message
      : expectedVersionId && error.code === "EVENT_CONFLICT" ? "No se ha guardado el tiro. Su identificador ya pertenece a otro registro."
      : "No se ha guardado el tiro. Vuelve a pulsar el resultado para reintentarlo.", "error");
    await refreshState();
  }
}

async function undoLast() {
  if (accountBlocked()) return;
  if (busy || !storageReady || !gameById(currentGameId) || !events.length) return;
  const gameId = currentGameId;
  ++revision;
  chosen = null;
  pendingShot = null;
  let committed = false;
  try {
    await queueOperation(async () => {
      const removed = await removeLastGameEvent(gameId);
      committed = true;
      notifyChange(gameId);
      applyState(await readState());
      markSaved();
      setFeedback(removed ? "Última acción deshecha." : "No hay registros para deshacer.", "success");
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED') return;
    setSaveStatus("error");
    setFeedback(committed ? "Deshacer está guardado, pero no se han podido actualizar las estadísticas. Recarga para recuperarlas."
      : error.code === "GAME_NOT_FOUND" ? error.message : "No se ha podido deshacer. Los eventos no se han modificado.", "error");
    await refreshState();
  }
}

async function exportCsv(gameId = currentGameId) {
  if (accountBlocked()) return;
  if (busy || !storageReady || !gameById(gameId)) return;
  try {
    await queueOperation(async () => {
      const snapshot = await readExportSnapshot(gameId);
      triggerDownload(csvFilename(snapshot.game), "text/csv;charset=utf-8", buildCsv(snapshot.events, snapshot.game));
      markSaved();
      setFeedback(`CSV descargado: ${snapshot.events.length} acciones de ${labelForGame(snapshot.game)}.`, "success");
    });
  } catch (error) {
    if (error.code === 'SCOPE_CHANGED') return;
    setSaveStatus("error");
    setFeedback(error.message, "error");
    if (error.code === "GAME_NOT_FOUND") await refreshState();
  }
}

function bindEvents() {
  $("#transitionActions").addEventListener("click", onPickClick);
  $("#staticActions").addEventListener("click", onPickClick);
  $("#directActions").addEventListener("click", onPickClick);
  $("#resultButtons").addEventListener("click", (evt) => {
    const button = evt.target.closest("button[data-points]");
    if (button && !button.disabled) recordResult(Number(button.dataset.points), button.dataset.result);
  });
  $("#undoBtn").addEventListener("click", undoLast);
  $("#newGameBtn").addEventListener("click", openNewGame);
  $("#newGameForm").addEventListener("submit", createGame);
  $("#deleteGameBtn").addEventListener("click", askDeleteGame);
  $("#confirmDeleteBtn").addEventListener("click", confirmDeleteGame);
  $("#gameSelect").addEventListener("change", (evt) => selectGame(evt.target.value));
  for (const id of ["#roundInput", "#rivalInput"]) {
    $(id).addEventListener("input", () => {
      $(id).setCustomValidity("");
      renderLocalGameControls();
    });
  }
  for (const [dialog, cancel] of [["#newGameDialog", "#cancelNewGameBtn"], ["#deleteGameDialog", "#cancelDeleteBtn"], ["#clearGameDialog", "#cancelClearBtn"]]) {
    $(cancel).addEventListener("click", () => { if (!busy) $(dialog).close(); });
    $(dialog).addEventListener("cancel", event => { if (busy) event.preventDefault(); });
    if (dialog === "#deleteGameDialog") $(dialog).addEventListener("close", () => { deletionTarget = null; });
    // El evento close llega en otra tarea: si el diálogo ya se ha reabierto, se conserva el objetivo nuevo.
    if (dialog === "#newGameDialog") $(dialog).addEventListener("close", () => {
      if ($(dialog).open) return;
      legacyGameAttempt = null;
      if (!localGameForm) return;
      discardLocalGameForm();
      if (!accountBlocked() && !busy) $("#newGameBtn").focus({ preventScroll: true });
    });
    if (dialog === "#clearGameDialog") $(dialog).addEventListener("close", () => { if (!$(dialog).open) clearTarget = null; });
  }
  $("#exportCsvBtn").addEventListener("click", () => exportCsv());
  $("#clearGameBtn").addEventListener("click", askClearGame);
  $("#confirmClearBtn").addEventListener("click", confirmClearGame);
  $("#clearExportBtn").addEventListener("click", () => { if (clearTarget) void exportCsv(clearTarget.id); });
}

function onPickClick(evt) {
  const button = evt.target.closest("button[data-category][data-action]");
  if (button) onActionPick(button);
}

// Fase 10: pedir almacenamiento persistente. No bloquea ni cambia el guardado; el resultado queda en
// data-storage-persisted para diagnóstico. Safari puede negarlo fuera de la pantalla de inicio.
function requestPersistentStorage() {
  const root = document.documentElement;
  try {
    const storage = globalThis.navigator?.storage;
    if (!storage?.persist) { if (root?.dataset) root.dataset.storagePersisted = "no-disponible"; return; }
    void (storage.persisted ? storage.persisted() : Promise.resolve(false))
      .then(already => already || storage.persist())
      .then(granted => { if (root?.dataset) root.dataset.storagePersisted = granted ? "si" : "no"; })
      .catch(() => { if (root?.dataset) root.dataset.storagePersisted = "error"; });
  } catch { /* Sin efecto sobre el registro. */ }
}

export async function initialize() {
  initializeLayout();
  initializeMenu();
  // Declarado antes de la navegación: una recarga en #editar abre el editor sin error.
  let editor = null;
  let editorContext = null;
  let rejectedEditor = false;
  const views = initializeViews(view => {
    activeView = view;
    if (view !== "editar") { editorContext = null; rejectedEditor = false; }
    renderSelection();
    if (view === "registro") refit();
    renderDashboard(statsConfiguration(), events, gameById(currentGameId));
  }, { canLeave: next => editor?.canLeave(next) ?? true });
  initializeLocalScreens();
  const editorMessage = () => editorPanelMessage() || (panelVersionId() ? OWN_PANEL_LEGACY_EDITOR : "") ||
    (editorContext && editorContext !== storageContext() ? "La cuenta o el equipo ha cambiado. Vuelve a abrir el editor." : "");
  const editorBlocked = () => accountBlocked() || !storageReady || lastAppliedContext !== storageContext() ||
    awaitingPanel() || Boolean(editorMessage());
  editor = initializeEditor({
    state: () => ({
      buttonRecord: editorBlocked() ? null : buttonRecord, buttonVersion, csvSource, configuration,
      events, game: gameById(currentGameId), storageReady
    }),
    onSaved: async loaded => {
      useButtonConfiguration(loaded);
      await refreshUsage();
      syncGameConfiguration();
      render();
      setFeedback("Panel guardado: se aplica a los registros siguientes de este partido y a los partidos nuevos.", "success");
    },
    setFeedback,
    navigate: view => {
      if (view === "editar" && localPanel?.status === "own") { void openOwnPanelEditor(); return; }
      if (view !== "editar" || !editorBlocked()) views.go(view);
    }
  });
  const editorView = $("#editorView");
  editorView?.addEventListener?.("click", event => {
    if (editorBlocked()) event.stopImmediatePropagation();
  }, true);
  updateEditorAccess = () => {
    if (editorView) editorView.inert = editorBlocked();
    if (activeView !== "editar" || accountBlocked() || !storageReady) return;
    const message = editorMessage();
    if (message) {
      if (!rejectedEditor) {
        rejectedEditor = true;
        views.go("registro");
        setFeedback(message, "error");
      }
    } else if (!editorBlocked() && !editorContext) {
      rejectedEditor = false;
      editorContext = storageContext();
      void editor.open();
    }
  };
  // Girar el iPad o cambiar el tamaño de la ventana recalcula la distribución sin recargar.
  let fitFrame = 0;
  const scheduleFit = () => { cancelAnimationFrame(fitFrame); fitFrame = requestAnimationFrame(refit); };
  window.addEventListener("resize", scheduleFit);
  window.addEventListener("orientationchange", scheduleFit);
  // Las fuentes locales cambian las medidas: se recalcula al terminar cada carga.
  document.fonts?.ready?.then(scheduleFit);
  document.fonts?.addEventListener?.("loadingdone", scheduleFit);
  window.addEventListener("load", scheduleFit);
  bindEvents();
  renderSelection();
  try {
    if (!globalThis.indexedDB) throw new Error("El navegador no admite IndexedDB.");
    await openDatabase();
    requestPersistentStorage();
    const state = await readState();
    // categorias.csv es la configuración inicial; la vigente vive en IndexedDB (Fase 9B).
    try { csvSource = await loadConfigurationSource(); csvSource = { csvText: csvSource.text, csvConfiguration: csvSource.configuration }; }
    catch (error) { csvSource = { csvError: error.message }; }
    try { useButtonConfiguration(await loadButtonConfiguration(csvSource)); await refreshUsage(); }
    catch (error) {
      // Sin almacén de configuración disponible se usa el CSV, como antes de la Fase 9B.
      if (csvSource.csvConfiguration && error.message !== csvSource.csvError) {
        configurationContext = storageContext();
        legacyConfiguration = csvSource.csvConfiguration;
      }
      else configurationError = csvSource.csvError || error.message;
    }
    onConfigChange(() => { void reloadButtonConfiguration(); });
    storageReady = true;
    busy = false;
    const reading = applyState(state);
    bindSynchronization();
    await reading;
    // Releer tras suscribirse evita perder cambios de otra pestaña durante el arranque.
    await refreshState();
    if (configurationError && (!localPanel || localPanel.status === "legacy")) {
      setSaveStatus("error", "Configuración incorrecta");
      setFeedback("Registro bloqueado. Corrige categorias.csv y recarga.", "error");
    } else if (storageReady) setSaveStatus("saved");
    return storageReady;
  } catch (error) {
    busy = false;
    storageReady = false;
    setSaveStatus("error", "Guardado no disponible");
    setFeedback(error.message, "error");
    renderSelection();
    return false;
  }
}

// Los HTML generados llaman al arranque tras verificar la entrega y abrir v3.
if (!document.getElementById?.("actualizacion-config")) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
  } else {
    void initialize();
  }
}
