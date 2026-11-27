// Edición del panel (Fase 9C), como en el lienzo V4 «Registro con modo edición»:
// se edita sobre el propio Registro. Tocar un botón abre su editor en la cabecera;
// la barra inferior añade Transición, Estático, Tipo de bloqueo o Defensa si caben en iPad.
// En la edición habitual, «Guardar» crea una versión nueva y la asigna al partido activo.
// Fase 9D: un partido con tiros no puede cambiar su panel (deshacer, eliminar o crear otro partido).
import { configurationFromDoc, validateDoc, newId, idsInDoc, eventCounts, saveButtonConfiguration, MAX_NAME } from './configuracion-guardada.js';
import { createBlankPanelDraft, prepareInitialPanel } from './panel-inicial-local.js';
import { simpleActionsMarkup, directMatrixMarkup, htmlSafe } from './registro-vista.js';
import { fitRegistro } from './distribucion.js';
import { matchesEvent } from './identidad.js';
import { summarize, attemptsMarkup } from './estadisticas.js';

// Geometría real del Registro en cada iPad (Safari): ancho útil y alto entre cabecera y barra.
// tests/diseno-v4/distribucion.mjs comprueba que la predicción coincide con la aplicación.
export const PREVIEW_DEVICES = Object.freeze([
  { id: 'ipad', label: 'iPad 1180×740', width: 1180, height: 740, record: { width: 1140, height: 528 } },
  { id: 'mini', label: 'iPad mini 1133×670', width: 1133, height: 670, record: { width: 1093, height: 458 } },
  { id: 'vertical', label: 'iPad vertical 820×1180', width: 820, height: 1180, record: { width: 780, height: 918 } }
]);
// Límites: 12 acciones por sección, 8 tipos y 12 defensas (Fase 9E, antes 8); además, nada se añade si no cabe en los tres iPad.
export const LIMITS = Object.freeze({ items: 12, types: 8, defenses: 12 });
// Contador de muestra para las comprobaciones de espacio: dos cifras, caso exigente pero realista.
const SAMPLE_STAT = { attempts: 20, made: 10, missed: 10, pointsAllowed: 25 };
const SECTION_ICONS = {
  transicion: '<rect x="1.5" y="5" width="21" height="14" rx="2"/><path d="M12 5v14" stroke-opacity=".45"/><path d="M4.5 12h14.5"/><path d="m16 9 3 3-3 3"/>',
  estatico: '<path d="M2 3.5h20"/><path d="M8.5 3.5v8h7v-8"/><path d="M8.5 11.5a3.5 3.5 0 0 0 7 0"/><path d="M3.5 3.5v3c0 7 3.8 11.5 8.5 11.5s8.5-4.5 8.5-11.5v-3"/><circle cx="12" cy="6" r="1.1"/>',
  directo: '<circle cx="5" cy="18.5" r="2.2"/><path d="M6.8 16.8C9 11.5 12.5 7.5 19 5.5"/><path d="m16.2 3.6 2.9 1.9-1.6 3"/><circle cx="18" cy="18" r="1.8"/><path d="M16.7 16.7 14 14"/><path d="M12.4 15.6l3.2-3.2"/>'
};
const icon = id => `<svg class="section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SECTION_ICONS[id]}</svg>`;
const svg = (d, width = 2.2) => `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const LOGO = '<svg class="brand-logo" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><g transform="rotate(-22 16 16)"><path d="M27.6 12.2A12 12 0 1 0 25.2 23.8"/><path d="M4 16h24"/><path d="M16 4v24"/><path d="M7.6 7.4c2.9 2.4 4.4 5.3 4.4 8.6s-1.5 6.2-4.4 8.6"/><path d="M24.4 7.4c-2.9 2.4-4.4 5.3-4.4 8.6s1.5 6.2 4.4 8.6"/></g></svg>';
const SPECS = {
  'transicion:items': { key: 'transicion', field: 'items', section: 'Transición', kind: 'acción', add: 'Transición', fresh: 'Nueva acción', prefix: 'transicion', axis: 'h', minimum: 'una acción de Transición' },
  'estatico:items': { key: 'estatico', field: 'items', section: 'Estático', kind: 'acción', add: 'Estático', fresh: 'Nueva acción', prefix: 'estatico', axis: 'h', minimum: 'una acción de Estático' },
  'directo:types': { key: 'directo', field: 'types', section: 'Bloqueo directo', kind: 'tipo de bloqueo', add: 'Tipo de bloqueo', fresh: 'Nuevo bloqueo', prefix: '', axis: 'v', minimum: 'un tipo de bloqueo directo' },
  'directo:defenses': { key: 'directo', field: 'defenses', section: 'Bloqueo directo', kind: 'defensa', add: 'Defensa', fresh: 'Nueva defensa', prefix: '', axis: 'h', minimum: 'una defensa de bloqueo directo' }
};
const minimumList = new Intl.ListFormat('es', { type: 'conjunction' });

// Registro de muestra (mismo marcado y CSS que la aplicación) para medir si una configuración cabe.
export function previewMarkup(configuration) {
  const category = id => configuration.categories.find(c => c.id === id);
  const sample = () => SAMPLE_STAT;
  const heading = (id, name) => `<div class="panel-heading"><h2>${icon(id)}<span class="category-title">${htmlSafe(name)}</span></h2><span class="panel-summary"><span class="made">30</span>/<b>60</b></span></div>`;
  const simple = id => `<section class="stat-panel">${heading(id, category(id)?.name ?? '')}
    <div class="action-list" data-fit-list="${id}">${simpleActionsMarkup(id, category(id)?.actions ?? [], sample)}</div></section>`;
  return `<div class="top-grid">${simple('transicion')}${simple('estatico')}</div>
    <section class="stat-panel direct-panel">${heading('directo', category('directo')?.name ?? 'Bloqueo directo')}
      <div class="direct-list">${directMatrixMarkup(category('directo')?.actions ?? [], { statFor: sample, typeStat: sample })}</div></section>`;
}

// ¿Cabe en un iPad? Mismo ajustador que la aplicación, en un contenedor fuera de pantalla.
export function fitOnDevice(configuration, device, host) {
  const root = document.createElement('div');
  root.className = 'record-view preview-record';
  root.setAttribute('aria-hidden', 'true');
  root.inert = true;
  root.style.width = `${device.record.width}px`;
  root.style.height = `${device.record.height}px`;
  root.innerHTML = previewMarkup(configuration);
  host.append(root);
  const result = fitRegistro(root, { narrow: false, checkHeight: true });
  return { root, result };
}
export function fitsAllDevices(configuration) {
  const holder = document.createElement('div');
  holder.className = 'preview-measure';
  document.body.append(holder);
  try {
    return PREVIEW_DEVICES.map(device => {
      const { result } = fitOnDevice(configuration, device, holder);
      holder.replaceChildren();
      return { device, ...result };
    });
  } finally { holder.remove(); }
}

// Explicación común para el menú y el editor.
export const LOCK_MESSAGE = 'Este partido ya tiene tiros: su panel no se puede cambiar. Deshaz sus tiros, elimina el partido o crea uno nuevo.';
export const isLocked = ({ game, events }) => Boolean(game && events.length);

export function initializeEditor(options) {
  const view = document.querySelector('#editorView');
  const openButton = document.querySelector('#editButtonsBtn');
  if (!view?.querySelector || !openButton?.addEventListener) return { canLeave: () => true, open() {} };
  const { state, navigate } = options;
  openButton.addEventListener('click', () => { if (!isLocked(state())) navigate('editar'); });
  const { open, canLeave, isDirty } = createEditor({ ...options, view });
  return { open, canLeave, isDirty };
}

let isolatedEditorOpen = false;
// Guardar devuelve el borrador validado al llamador. Cancelar devuelve null.
export async function editBlankPanel(view, { title = 'Panel del nuevo partido' } = {}) {
  return editPanelDraft(view, createBlankPanelDraft(), title);
}

// El llamador aporta un documento de panel ya validado, sin los metadatos de su versión.
export async function editExistingPanel(view, doc, { title = 'Editar copia del panel' } = {}) {
  return editPanelDraft(view, doc, title, prepareInitialPanel);
}

async function editPanelDraft(view, doc, title, validateResult) {
  const legacyView = document.querySelector('#editorView');
  if (!(view instanceof HTMLElement) || !view.isConnected || view.hasChildNodes() || legacyView?.contains(view)) {
    throw new Error('El borrador necesita un contenedor vacío e independiente del editor habitual.');
  }
  if (isolatedEditorOpen) throw new Error('Ya hay un borrador de panel abierto.');
  const initialDraft = structuredClone(doc);
  const lifetime = new AbortController();
  const previousFocus = document.activeElement;
  isolatedEditorOpen = true;
  try {
    return await new Promise(resolve => {
      const completeDraft = result => {
        if (result !== null) validateResult?.(result);
        resolve(result);
      };
      const editor = createEditor({ view, signal: lifetime.signal, completeDraft, draftTitle: title });
      editor.openDraft(initialDraft);
    });
  } finally {
    lifetime.abort();
    const restoreFocus = view.contains(document.activeElement);
    view.replaceChildren();
    isolatedEditorOpen = false;
    if (restoreFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  }
}

function createEditor({ view, state = () => ({ game: null, events: [] }), onSaved, navigate,
  setFeedback = () => {}, completeDraft, draftTitle, signal }) {
  const nameInputId = completeDraft ? 'blankEditNameInput' : 'editNameInput';
  const panelId = completeDraft ? 'blankEditPanel' : 'editPanel';
  let draft = null, baseRevision = null, counts = null, dirty = false, tempSeq = 0;
  let baseDraft = '', originalNames, sourceIds;
  let selected = null, confirming = null, alertText = '', capacity = null, capacityTimer = 0;

  globalThis.addEventListener?.('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } }, { signal });
  signal?.addEventListener('abort', () => clearTimeout(capacityTimer), { once: true });

  const list = spec => draft.categories.find(c => c.id === spec.key)[spec.field];
  const active = spec => list(spec).filter(item => !item.retired);
  const isSourceId = id => sourceIds?.actions.has(id) || sourceIds?.defenses.has(id);
  const isNew = item => item.id.startsWith('tmp-') && !isSourceId(item.id);
  const eventsFor = (spec, id) => spec.field === 'defenses' ? counts?.defenses.get(id) ?? 0 : counts?.actions.get(id) ?? 0;
  const selectedItem = () => selected && list(SPECS[selected.list])[selected.index];
  const nameChanged = item => item.name !== originalNames.get(item);
  const draftChanged = () => JSON.stringify(draft) !== baseDraft;

  let dialogOpen = false;
  function confirmDialog({ title, message, accept, cancel = 'Cancelar', danger = false, warning = false }) {
    const template = document.querySelector('#confirmDialog');
    const dialog = completeDraft ? template.cloneNode(true) : template;
    const heading = dialog.querySelector('#confirmTitle'), description = dialog.querySelector('#confirmMessage');
    const ok = dialog.querySelector('#confirmAcceptBtn'), no = dialog.querySelector('#confirmCancelBtn');
    if (completeDraft) {
      dialog.removeAttribute('id');
      dialog.removeAttribute('open');
      for (const element of [heading, description, ok, no]) element.id = 'blank-' + element.id;
      dialog.setAttribute('aria-labelledby', heading.id);
      dialog.setAttribute('aria-describedby', description.id);
      view.append(dialog);
    }
    dialogOpen = true;
    return new Promise(resolve => {
      heading.textContent = title;
      description.textContent = message;
      description.classList.toggle('dialog-warning', warning);
      ok.textContent = accept; no.textContent = cancel ?? ''; no.hidden = cancel === null;
      ok.classList.toggle('pill-new', !danger && !warning);
      ok.classList.toggle('pill-primary', warning);
      ok.classList.toggle('delete-confirm-button', danger);
      const finish = value => {
        ok.onclick = no.onclick = dialog.oncancel = null;
        if (dialog.open) dialog.close();
        if (completeDraft) dialog.remove();
        dialogOpen = false;
        resolve(value);
      };
      ok.onclick = () => finish(true); no.onclick = () => finish(false);
      dialog.oncancel = event => { event.preventDefault(); finish(false); };
      dialog.showModal();
      (no.hidden ? ok : no).focus();
    });
  }

  const confirmDiscard = () => confirmDialog({
    title: 'Descartar cambios',
    message: 'Los cambios del panel no se han guardado. Si sales ahora se pierden; el Registro no cambia.',
    accept: 'Descartar cambios', cancel: 'Seguir editando', danger: true
  });

  function begin(doc) {
    draft = doc;
    baseDraft = JSON.stringify(draft);
    originalNames = new WeakMap(Object.values(SPECS).flatMap(spec => list(spec).map(item => [item, item.name])));
    dirty = false;
  }

  async function open() {
    const { buttonRecord, buttonVersion, storageReady } = state();
    selected = null; confirming = null; alertText = ''; capacity = null;
    if (!buttonRecord || !storageReady) {
      draft = null;
      view.innerHTML = '<div class="edit-bar"><p class="edit-warn">La configuración del panel no está disponible en este navegador. Recarga la página.</p></div>';
      return;
    }
    // Con tiros no se entra (p. ej. al recargar en #editar): se vuelve al Registro con la explicación.
    if (isLocked(state())) { draft = null; view.replaceChildren(); navigate('registro'); setFeedback(LOCK_MESSAGE, 'error'); return; }
    begin(structuredClone(buttonVersion.doc));
    baseRevision = buttonRecord.revision;
    try { counts = await eventCounts(); } catch { counts = null; }
    render(); scheduleCapacity();
  }

  // ---- Panel en modo edición (mismas clases que el Registro: el ajustador lo distribuye igual). ----
  function statFor(category, action, defense) {
    const { events } = state();
    return summarize(events.filter(event => matchesEvent(event, category, action, defense)));
  }
  const shotsChips = shots => `<span class="edit-shots" aria-hidden="true">${shots.map(v => `<span>${v}</span>`).join('')}</span>`;
  function tile(spec, item, index) {
    const on = selected?.list === `${spec.key}:${spec.field}` && selected.index === index;
    const label = `${spec.section}, ${item.name || 'sin nombre'}, tiros ${item.shots.join(' y ') || 'ninguno'}. Editar`;
    return `<button type="button" class="action-btn edit-tile" data-edit="${spec.key}:${spec.field}:${index}" aria-pressed="${on}" aria-label="${htmlSafe(label)}" title="${htmlSafe(item.name)}">
      <span class="action-name">${htmlSafe(item.name || '—')}</span>${shotsChips(item.shots)}</button>`;
  }
  function panelMarkup() {
    const simple = id => {
      const spec = SPECS[`${id}:items`], section = draft.categories.find(c => c.id === id);
      return `<section class="stat-panel"><div class="panel-heading"><h2>${icon(id)}<span class="category-title">${htmlSafe(section.name)}</span></h2><span class="panel-summary">${attemptsMarkup(statFor(id))}</span></div>
        <div class="action-list" data-fit-list="${id}">${list(spec).map((item, index) => item.retired ? '' : tile(spec, item, index)).join('')}</div>${active(spec).length ? '' : `<p class="edit-empty">Sin botones. Añade el primero con «${spec.add}».</p>`}</section>`;
    };
    const direct = draft.categories.find(c => c.id === 'directo');
    const types = SPECS['directo:types'], defenses = SPECS['directo:defenses'];
    const columns = list(defenses).map((item, index) => ({ item, index })).filter(({ item }) => !item.retired);
    const heads = columns.map(({ item, index }) => {
      const on = selected?.list === 'directo:defenses' && selected.index === index;
      return `<button type="button" class="defense-heading edit-col" data-edit="directo:defenses:${index}" aria-pressed="${on}" aria-label="${htmlSafe(`Defensa ${item.name || 'sin nombre'}. Editar`)}" title="${htmlSafe(item.name)}"><span class="defense-heading-text">${htmlSafe(item.name || '—').replace(/([+/])/g, '$1<wbr>')}</span></button>`;
    }).join('');
    const rows = list(types).map((type, index) => {
      if (type.retired) return '';
      const on = selected?.list === 'directo:types' && selected.index === index;
      const cells = columns.map(({ item }) => `<div class="defense-btn edit-cell" aria-hidden="true"><span class="defense-score">${isNew(type) || isNew(item) ? '<span class="score-empty">—</span>' : attemptsMarkup(statFor('directo', type.id, item.id))}</span></div>`).join('');
      return `<div class="direct-row"><button type="button" class="direct-type edit-row" data-edit="directo:types:${index}" aria-pressed="${on}" aria-label="${htmlSafe(`Tipo de bloqueo ${type.name || 'sin nombre'}, tiros ${type.shots.join(' y ') || 'ninguno'}. Editar`)}" title="${htmlSafe(type.name)}"><strong>${htmlSafe(type.name || '—')}</strong>${shotsChips(type.shots)}</button><div class="defense-options">${cells}</div></div>`;
    }).join('');
    const missing = [!active(types).length && `«${types.add}»`, !columns.length && `«${defenses.add}»`].filter(Boolean).join(' y ');
    return `<div class="top-grid">${simple('transicion')}${simple('estatico')}</div>
      <section class="stat-panel direct-panel${missing ? ' is-incomplete' : ''}"><div class="panel-heading"><h2>${icon('directo')}<span class="category-title">${htmlSafe(direct.name)}</span></h2><span class="panel-summary">${attemptsMarkup(statFor('directo'))}</span></div>
        ${missing ? `<p class="edit-empty">Faltan filas o columnas. Añade ${missing}.</p>` : ''}
        <div class="direct-list"><div class="direct-matrix"><div class="direct-matrix-inner" style="--cols:${Math.max(1, columns.length)};--rows:${Math.max(1, active(types).length)}">
          <div class="direct-matrix-head"><span class="direct-corner" aria-hidden="true"></span><div class="defense-headings">${heads}</div></div>${rows}
        </div></div></div></section>`;
  }

  // ---- Cabecera: general, editor del botón elegido o confirmación de quitar. ----
  function gameChip() {
    const { game } = state();
    return `<div class="edit-game"><span class="edit-game-label">Partido</span><strong>${game ? htmlSafe(`J${game.jornada || '—'} · ${game.rival || 'Sin rival'}`) : 'Partidos nuevos'}</strong></div>`;
  }
  function barMarkup() {
    if (confirming) {
      return `<div class="edit-bar edit-bar-confirm" role="alertdialog" aria-label="Confirmar"><p class="edit-warn">${confirming.text}</p>
        <button type="button" class="pill" data-act="cancel-remove">Cancelar</button>
        <button type="button" class="pill edit-confirm-remove" data-act="confirm-remove">Eliminar</button></div>`;
    }
    const item = selectedItem();
    if (item) {
      const spec = SPECS[selected.list];
      const visible = active(spec), position = visible.indexOf(item);
      const back = spec.axis === 'h' ? 'm15 6-6 6 6 6' : 'M12 19V5M5 12l7-7 7 7', fwd = spec.axis === 'h' ? 'm9 6 6 6-6 6' : 'M12 5v14M5 12l7 7 7-7';
      return `<div class="edit-bar edit-bar-item">
        <label class="edit-field"><span>Nombre · ${spec.section}${spec.field === 'types' ? ' · tipo' : spec.field === 'defenses' ? ' · defensa' : ''}</span>
          <input id="${nameInputId}" type="text" value="${htmlSafe(item.name)}" maxlength="${MAX_NAME}" autocomplete="off" enterkeyhint="done"></label>
        <button type="button" class="pill edit-undo-name" data-act="undo-name" ${nameChanged(item) ? '' : 'hidden'}>Deshacer cambio de nombre</button>
        <div class="edit-shots-group" role="group" aria-label="Tiros posibles"><span class="edit-shots-label">Tiros</span>
          ${[2, 3].map(v => `<button type="button" data-act="shot" data-shot="${v}" aria-pressed="${item.shots.includes(v)}" aria-label="Tiro de ${v}">${v}</button>`).join('')}</div>
        <div class="edit-shots-group edit-order" role="group" aria-label="Orden en el panel"><span class="edit-shots-label">Orden</span>
          <button type="button" data-act="back" aria-label="Mover antes" ${position <= 0 ? 'disabled' : ''}>${svg(back)}</button>
          <button type="button" data-act="forward" aria-label="Mover después" ${position >= visible.length - 1 ? 'disabled' : ''}>${svg(fwd)}</button></div>
        <button type="button" class="pill edit-remove" data-act="remove">${svg('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13', 2)}Eliminar</button>
        <button type="button" class="pill pill-dark edit-close" data-act="close">${svg('m5 12.5 4.5 4.5L19 7', 2.6)}Listo</button></div>`;
    }
    return `<div class="edit-bar edit-bar-main">
      <div class="brand">${LOGO}</div>
      <div class="edit-title"><span class="edit-title-main">${completeDraft ? htmlSafe(draftTitle) : 'Editando panel'}</span></div>
      ${completeDraft ? '' : gameChip()}
      <div class="edit-actions">
        <button type="button" class="pill" data-act="cancel">Cancelar</button>
        <button type="button" class="pill pill-new" data-act="done">${svg('m5 12.5 4.5 4.5L19 7', 2.6)}Guardar</button>
      </div></div>`;
  }

  // ---- Barra inferior: qué hacer y añadir botones (desactivado si no cabría en iPad). ----
  function dockMarkup() {
    const { game } = state();
    const item = selectedItem(), spec = item && SPECS[selected.list];
    const kicker = alertText ? `<span class="edit-alert" role="alert">${htmlSafe(alertText)}</span>` : '';
    const side = item ? (spec.field === 'defenses' ? 'Se aplica a todos los tipos de bloqueo' : '')
      : completeDraft ? '' : game ? 'Se aplica a este partido y a los partidos nuevos' : 'Se aplicará a los partidos nuevos';
    const adds = Object.entries(SPECS).map(([key, s]) => {
      const why = capacity?.add?.[key];
      const off = why !== undefined && why !== null;
      return `<button type="button" class="result-btn edit-add" data-act="add" data-list="${key}" ${off || !capacity ? 'disabled' : ''} aria-label="Añadir ${s.kind} en ${s.section}${off ? `: ${why}` : ''}">
        <span class="result-value">${svg('M12 5v14M5 12h14', 2.6)}</span><span class="edit-add-label"><span>${s.add}</span><small>${!capacity ? 'Calculando…' : off ? why : 'Añadir'}</small></span></button>`;
    }).join('');
    return `<footer class="edit-dock${item ? ' is-editing' : ''}" aria-label="Añadir botones"><div class="result-inner">
      ${kicker || side ? `<div class="selection-line">${kicker}${side ? `<span class="selection-meta edit-side">${side}</span>` : ''}</div>` : ''}
      <div class="result-buttons edit-add-buttons">${adds}</div></div></footer>`;
  }

  function render() {
    if (!draft) return;
    const focused = document.activeElement;
    const restoreFocus = !completeDraft || view.contains(focused);
    const focusId = restoreFocus && focused?.id;
    const focusEdit = restoreFocus && focused?.dataset?.edit;
    view.innerHTML = `${barMarkup()}<div class="record-view edit-panel" id="${panelId}">${panelMarkup()}</div>${dockMarkup()}`;
    measureDock();
    refit();
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
    else if (focusEdit) view.querySelector(`[data-edit="${focusEdit}"]`)?.focus({ preventScroll: true });
  }
  function measureDock() {
    if (!completeDraft) {
      const dock = view.querySelector('.edit-dock');
      document.documentElement.style.setProperty('--edit-dock-height', `${Math.ceil(dock.offsetHeight)}px`);
    }
  }
  function refit() {
    const panel = view.querySelector('.edit-panel');
    if (!panel) return;
    fitRegistro(panel, { narrow: panel.clientWidth < 660, checkHeight: matchMedia('(min-width: 900px) and (min-height: 560px), (min-width: 700px) and (min-height: 900px)').matches });
  }
  const renderParts = ({ updateBar = true } = {}) => {
    if (!draft) return;
    const focusAct = document.activeElement?.dataset?.act, focusList = document.activeElement?.dataset?.list;
    if (updateBar) view.querySelector('.edit-bar').outerHTML = barMarkup();
    view.querySelector('.edit-dock').outerHTML = dockMarkup();
    measureDock();
    if (focusAct) view.querySelector(`[data-act="${focusAct}"]${focusList ? `[data-list="${focusList}"]` : ''}:not(:disabled)`)?.focus({ preventScroll: true });
  };

  // Capacidad: ¿cabe un botón más de cada tipo en los tres iPad?
  function computeCapacity() {
    const add = {};
    for (const [key, spec] of Object.entries(SPECS)) {
      const limit = LIMITS[spec.field];
      if (active(spec).length >= limit) { add[key] = `Máximo ${limit}`; continue; }
      const probe = structuredClone(draft);
      probe.categories.find(c => c.id === spec.key)[spec.field].push({ id: `tmp-probe-${key}`, name: spec.fresh, shots: [2, 3], retired: false });
      add[key] = fitsAllDevices(configurationFromDoc(probe)).every(r => r.fits) ? null : 'No cabe sin deslizar';
    }
    return { add };
  }
  function scheduleCapacity() {
    clearTimeout(capacityTimer);
    capacityTimer = setTimeout(() => {
      if (!draft) return;
      capacity = computeCapacity();
      // Solo cambian los botones de añadir. Conservar el campo evita perder
      // foco, selección y teclado virtual al terminar el recálculo diferido.
      renderParts({ updateBar: false });
    }, 120);
  }

  function change(mutator) {
    mutator();
    // La capacidad anterior deja de valer: «Añadir» queda desactivado hasta recalcularla.
    dirty = draftChanged(); alertText = ''; capacity = null;
    render();
    scheduleCapacity();
  }

  // IDs estables definitivos para los elementos nuevos, a partir del nombre final.
  function finalizeIds(doc, usedIds = {}) {
    const used = { actions: new Set(usedIds.actions), defenses: new Set(usedIds.defenses) };
    const present = idsInDoc(doc);
    present.actions.forEach(id => used.actions.add(id)); present.defenses.forEach(id => used.defenses.add(id));
    for (const spec of Object.values(SPECS)) {
      const set = spec.field === 'defenses' ? used.defenses : used.actions;
      for (const item of doc.categories.find(c => c.id === spec.key)[spec.field]) {
        item.name = item.name.trim();
        if (!isNew(item)) continue;
        item.id = newId(item.name, set, spec.prefix);
        set.add(item.id);
      }
    }
    return doc;
  }

  async function done() {
    if (!completeDraft && !dirty) { navigate('registro'); return; }
    // Otra pestaña puede haber registrado mientras se editaba.
    if (!completeDraft && isLocked(state())) { alertText = LOCK_MESSAGE; selected = null; renderParts(); return; }
    const errors = validateDoc(draft);
    if (!errors.length) {
      const tooBig = fitsAllDevices(configurationFromDoc(draft)).filter(r => !r.fits);
      if (tooBig.length) errors.push(`No cabe sin deslizar en ${tooBig.map(r => r.device.label).join(', ')}.`);
    }
    if (errors.length) {
      const missing = Object.values(SPECS).filter(spec => !active(spec).length).map(spec => spec.minimum);
      if (missing.length) {
        if (alertText) { alertText = ''; renderParts(); }
        await confirmDialog({
          title: 'Panel incompleto',
          message: `Añade al menos ${minimumList.format(missing)} antes de guardar.`,
          accept: 'Aceptar', cancel: null, warning: true
        });
        view.querySelector('[data-act="done"]')?.focus({ preventScroll: true });
        return;
      }
      alertText = completeDraft ? errors.join(' ') : errors[0];
      selected = null;
      renderParts();
      return;
    }
    try {
      if (completeDraft) {
        completeDraft(finalizeIds(structuredClone(draft), sourceIds));
        return;
      }
      const { buttonRecord, buttonVersion, game } = state();
      const doc = finalizeIds(structuredClone(draft), buttonRecord.usedIds);
      const loaded = await saveButtonConfiguration(doc, baseRevision, { source: 'editor', gameId: game?.id ?? null, baseVersionId: buttonVersion?.id ?? null });
      dirty = false;
      await onSaved(loaded);
      navigate('registro');
    } catch (error) { alertText = error.message; renderParts(); }
  }

  function move(direction) {
    const spec = SPECS[selected.list], all = list(spec), item = all[selected.index];
    const visible = active(spec), target = visible[visible.indexOf(item) + direction];
    if (!target) return;
    const to = all.indexOf(target);
    change(() => { [all[selected.index], all[to]] = [all[to], all[selected.index]]; selected = { ...selected, index: to }; });
    view.querySelector(`[data-act="${direction < 0 ? 'back' : 'forward'}"]:not(:disabled)`)?.focus();
  }

  let discarding = false;
  async function act(button) {
    if (dialogOpen) return;
    const name = button.dataset.act;
    if (button.dataset.edit) {
      const [key, field, index] = button.dataset.edit.split(':');
      selected = { list: `${key}:${field}`, index: Number(index) }; confirming = null; alertText = '';
      render(); return;
    }
    if (name === 'done') return done();
    if (name === 'cancel') {
      if (discarding) return;
      discarding = true;
      try {
        if (dirty && !await confirmDiscard()) return;
        dirty = false;
        if (completeDraft) completeDraft(null);
        else navigate('registro');
      } finally { discarding = false; }
      return;
    }
    if (name === 'add') {
      const spec = SPECS[button.dataset.list], all = list(spec);
      if (!capacity || capacity.add[button.dataset.list] || active(spec).length >= LIMITS[spec.field]) return;
      const names = new Set(active(spec).map(i => i.name.trim().toLocaleLowerCase('es')));
      let fresh = spec.fresh;
      for (let n = 2; names.has(fresh.toLocaleLowerCase('es')); n++) fresh = `${spec.fresh} ${n}`;
      let id = `tmp-${++tempSeq}`;
      while (isSourceId(id)) id = `tmp-${++tempSeq}`;
      const item = { id, name: fresh, shots: [2, 3], retired: false };
      originalNames.set(item, fresh);
      change(() => {
        all.push(item);
        selected = { list: button.dataset.list, index: all.length - 1 };
        confirming = null;
      });
      const input = view.querySelector(`#${nameInputId}`); input?.focus(); input?.select();
      return;
    }
    const item = selectedItem();
    if (!item) return;
    if (name === 'undo-name') {
      change(() => { item.name = originalNames.get(item); });
      view.querySelector(`#${nameInputId}`)?.focus({ preventScroll: true });
      return;
    }
    const spec = SPECS[selected.list];
    if (name === 'close') { const key = `${selected.list}:${selected.index}`; selected = null; render(); view.querySelector(`[data-edit="${key}"]`)?.focus({ preventScroll: true }); return; }
    if (name === 'back' || name === 'forward') { move(name === 'back' ? -1 : 1); return; }
    if (name === 'shot') {
      const value = Number(button.dataset.shot);
      change(() => {
        item.shots = item.shots.includes(value) ? item.shots.filter(v => v !== value) : [2, 3].filter(v => v === value || item.shots.includes(v));
        // Cambiar los tiros de un tipo o defensa sustituye sus excepciones por celda heredadas del CSV.
        const cells = draft.categories.find(c => c.id === 'directo').cells;
        if (spec.key === 'directo') for (const cell of Object.keys(cells)) {
          const [t, d] = cell.split('/');
          if ((spec.field === 'types' && t === item.id) || (spec.field === 'defenses' && d === item.id)) delete cells[cell];
        }
      });
      view.querySelector(`[data-act="shot"][data-shot="${value}"]`)?.focus();
      return;
    }
    if (name === 'remove') {
      const shots = eventsFor(spec, item.id);
      const question = `¿Eliminar <b>«${htmlSafe(item.name)}»</b> del panel?`;
      const text = shots ? `${question} Se conservan ${shots === 1 ? 'su tiro' : `sus ${shots} tiros`} y los nombres registrados.` : question;
      confirming = { text }; renderParts(); view.querySelector('[data-act="cancel-remove"]')?.focus();
    }
  }
  function confirmRemove(accept) {
    const item = selectedItem(), spec = item && SPECS[selected.list];
    confirming = null;
    if (!accept || !item) { renderParts(); view.querySelector('[data-act="remove"]')?.focus(); return; }
    change(() => {
      // Con tiros se retira (oculto, historial conservado); sin tiros se borra del todo.
      if (!isNew(item) && eventsFor(spec, item.id)) item.retired = true;
      else {
        list(spec).splice(selected.index, 1);
        const cells = draft.categories.find(c => c.id === 'directo').cells;
        if (spec.key === 'directo') for (const cell of Object.keys(cells)) if (cell.split('/').includes(item.id)) delete cells[cell];
      }
      selected = null;
    });
    view.querySelector('[data-act="done"]')?.focus({ preventScroll: true });
  }

  view.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || !view.contains(button)) return;
    if (button.dataset.act === 'confirm-remove') { confirmRemove(true); return; }
    if (button.dataset.act === 'cancel-remove') { confirmRemove(false); return; }
    void act(button);
  }, { signal });
  view.addEventListener('input', event => {
    const item = selectedItem();
    if (event.target.id !== nameInputId || !item) return;
    item.name = event.target.value; dirty = draftChanged(); alertText = '';
    // Actualiza el botón del panel sin reconstruir la cabecera: el campo conserva el foco.
    view.querySelector('[data-act="undo-name"]').hidden = !nameChanged(item);
    const target = view.querySelector(`[data-edit="${selected.list}:${selected.index}"]`);
    const text = target?.querySelector('.action-name, strong, .defense-heading-text');
    if (text) text.textContent = item.name || '—';
    target?.setAttribute('title', item.name);
    refit(); scheduleCapacity();
  }, { signal });
  view.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.id === nameInputId) { event.preventDefault(); view.querySelector('[data-act="close"]')?.click(); return; }
    if (event.key !== 'Escape' || dialogOpen) return;
    if (confirming) { confirmRemove(false); return; }
    if (selected) view.querySelector('[data-act="close"]')?.click();
  }, { signal });
  globalThis.addEventListener?.('resize', () => { if (!view.hidden && draft) refit(); }, { signal });

  let leaving = false;
  return {
    open,
    openDraft(doc) {
      sourceIds = idsInDoc(doc);
      begin(doc);
      render(); scheduleCapacity();
    },
    canLeave(next) {
      if (dialogOpen) return false;
      if (!dirty || leaving) { if (next !== 'editar') { draft = null; selected = null; view.replaceChildren(); } return true; }
      void confirmDiscard()
        .then(discard => { if (discard) { dirty = false; leaving = true; navigate(next); leaving = false; } });
      return false;
    },
    isDirty: () => dirty
  };
}
