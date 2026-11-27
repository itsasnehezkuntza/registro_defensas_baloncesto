import { transact } from './persistencia.js';
import { CONFIG_KEY, USAGE_KEY, configurationFromDoc, docFromConfiguration, idsInDoc, validateDoc } from './configuracion-guardada.js';
import { panelCanonical, validatePanel } from './panel-model.js';
import { makeShotEvent, resolveSelection } from './registro.js';
import { assertContext, claimLocalGame, filterLegacyGames, guardLegacyGame, storageContext } from './sync-storage.js';

const initialPanelKey = gameId => `panelInicialPorPartido:${gameId}`;
const invalidInitialPanel = message => Object.assign(new Error(message), { code: 'INVALID_CONFIG' });
const activeCount = items => items.filter(item => !item.retired).length;
const isSourceId = value => typeof value === 'string' && Boolean(value.trim());
export const OWN_PANEL_SHOTS_LOCK = 'Este partido ya tiene tiros: su panel no se puede cambiar.';
export const OWN_PANEL_RECORDS_LOCK = 'Este partido tiene registros vinculados al panel.';
const selectionChanged = 'El partido seleccionado ha cambiado. Vuelve a abrir el editor.';
const panelChanged = 'El panel del partido ha cambiado. Vuelve a abrir el editor.';

async function fingerprint(canonical) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// El llamador completa este documento en memoria antes de createLocalGameWithInitialPanel.
export function createBlankPanelDraft() {
  return docFromConfiguration({ categories: [] });
}

function validateShotPositions(shots) {
  for (let index = 0; index < shots.length; index++) {
    const shot = shots[index];
    if (!Object.prototype.hasOwnProperty.call(shots, index) || (shot !== 2 && shot !== 3)) {
      throw invalidInitialPanel('Cada posición de una lista de tiros debe contener 2 o 3.');
    }
  }
}

const initialVersion = (doc, id, createdAt) => ({ id, createdAt, source: 'editor', basedOn: null, csvHash: null, doc });

function checkInitialVersion(version) {
  let ids;
  try {
    ids = idsInDoc(version.doc);
  } catch {
    throw invalidInitialPanel('El documento del panel inicial no es válido.');
  }
  const usedIds = { actions: [...ids.actions], defenses: [...ids.defenses] };
  return validateInitialPanel({ version, usedIds });
}

export function prepareInitialPanel(doc) {
  let version;
  try {
    version = initialVersion(structuredClone(doc), `cfg-${crypto.randomUUID()}`, new Date().toISOString());
  } catch {
    throw invalidInitialPanel('El documento del panel inicial no es válido.');
  }
  return checkInitialVersion(version);
}

function copySourcePanel(panel, prepare = prepareInitialPanel) {
  return prepare(validatePanel(panel).version.doc);
}

function validateInitialPanel(panel) {
  validatePanel(panel);
  const { doc } = panel.version;
  const errors = [];
  for (const section of doc.categories) {
    if (section.id === 'directo') {
      for (const item of [...section.types, ...section.defenses]) validateShotPositions(item.shots);
      for (const shots of Object.values(section.cells)) validateShotPositions(shots);
      if (Object.getPrototypeOf(section.cells) !== Object.prototype ||
          Object.keys(section.cells).some(key => key.split('/').length !== 2)) {
        errors.push('Las excepciones del panel inicial deben identificar una celda por tipo y defensa.');
      }
      if (activeCount(section.types) > 8) errors.push('Bloqueo directo admite hasta 8 tipos activos.');
      if (activeCount(section.defenses) > 12) errors.push('Bloqueo directo admite hasta 12 defensas activas.');
    } else {
      for (const item of section.items) validateShotPositions(item.shots);
      if (activeCount(section.items) > 12) errors.push(`${section.name} admite hasta 12 acciones activas.`);
    }
  }
  if ([...panel.usedIds.actions, ...panel.usedIds.defenses].some(id => id.startsWith('tmp-'))) {
    errors.push('El panel inicial necesita IDs definitivos.');
  }
  const allErrors = [...validateDoc(doc), ...errors];
  if (allErrors.length) throw invalidInitialPanel(allErrors.join(' '));
  return panel;
}

function localPanelContext() {
  const c = storageContext();
  if (c.scope) throw Object.assign(new Error('El panel inicial solo está disponible para partidos locales.'), { code: 'LOCAL_ONLY' });
  return c;
}

function gameForInitialPanel(game) {
  const { id, jornada, rival, createdAt } = game ?? {};
  if ([id, jornada, rival].some(value => typeof value !== 'string' || !value.trim()) ||
      typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw Object.assign(new Error('El ID, la jornada, el rival y la fecha del partido son obligatorios.'), { code: 'INVALID_GAME' });
  }
  return { id, jornada, rival, createdAt };
}

// El llamador conserva los mismos datos e ID de partido si vuelve a enviar el alta.
export async function createLocalGameWithInitialPanel(game, doc) {
  const c = localPanelContext();
  const candidate = gameForInitialPanel(game);
  return persistInitialGame(c, candidate, { panel: prepareInitialPanel(doc) });
}

// La biblioteca lee la versión seleccionada mediante un request de la transacción del alta.
export async function createLocalGameWithTemplateVersion(game, templateOrigin, readTemplatePanel) {
  const c = localPanelContext();
  if (c.uid !== null) {
    throw Object.assign(Error('Crear un partido desde una plantilla requiere el modo local sin cuenta.'), { code: 'LOCAL_ONLY' });
  }
  return persistInitialGame(c, gameForInitialPanel(game), {
    templateOrigin,
    readSourcePanel: (tx, done, abort) => readTemplatePanel(tx.objectStore('settings'), done, abort)
  });
}

// El mismo game.id, datos de partido e IDs de origen identifican un reintento.
export async function createLocalGameFromGame(game, sourceGameId, sourceVersionId, { currentOnly = false } = {}) {
  const c = localPanelContext();
  if (![sourceGameId, sourceVersionId].every(isSourceId)) {
    throw Object.assign(Error('El ID del partido de origen y el de su versión elegida son obligatorios.'), { code: 'INVALID_SOURCE' });
  }
  return persistInitialGame(c, gameForInitialPanel(game), {
    gameOrigin: { gameId: sourceGameId, versionId: sourceVersionId },
    readSourcePanel: (tx, done, abort) => readGameSourcePanel(tx, c, sourceGameId, sourceVersionId, done, abort, currentOnly)
  });
}

async function persistInitialGame(c, candidate, { panel, templateOrigin = null, gameOrigin = null, readSourcePanel }) {
  const { id } = candidate;
  const key = initialPanelKey(id);
  const canonical = panel ? panelCanonical(panel.version.doc) : null;
  const creationFingerprint = panel ? await fingerprint(canonical) : null;
  assertContext(c);
  const saved = await transact(['games', 'settings'], 'readwrite', (tx, done, abort) => {
    const games = tx.objectStore('games'), settings = tx.objectStore('settings');
    const storedGame = games.get(id), storedPanel = settings.get(key);
    storedPanel.onsuccess = () => guardLegacyGame(tx, id, abort, () => {
      if (!sameWriteContext(c, abort)) return;
      const row = storedPanel.result;
      const existing = row?.value;
      if (storedGame.result || row) {
        const sameInitialDoc = !panel || (row?.creationFingerprint === undefined
          ? panelCanonical(existing?.version?.doc) === canonical
          : row.creationFingerprint === creationFingerprint);
        if (!storedGame.result || !existing?.version ||
            panelCanonical(storedGame.result) !== panelCanonical(candidate) ||
            panelCanonical(row?.templateOrigin ?? null) !== panelCanonical(templateOrigin) ||
            panelCanonical(row?.gameOrigin ?? null) !== panelCanonical(gameOrigin) ||
            !sameInitialDoc) {
          abort('El ID ya corresponde a otro partido o a otra configuración.', 'GAME_CONFLICT');
          return;
        }
        // El reintento devuelve el panel propio confirmado, aunque su origen ya no exista.
        if (readSourcePanel) {
          try { validateInitialPanel(existing); }
          catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }
        }
        done({ game: storedGame.result, panel: existing, created: false });
        return;
      }
      if (panel) savePanel(panel);
      else readSourcePanel(tx, selected => {
        if (!sameWriteContext(c, abort)) return;
        let copy;
        try { copy = copySourcePanel(selected); }
        catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }
        savePanel(copy);
      }, abort);
    });
    function savePanel(value) {
      games.add(candidate);
      const association = { key, value };
      if (templateOrigin) association.templateOrigin = templateOrigin;
      if (gameOrigin) association.gameOrigin = gameOrigin;
      if (creationFingerprint) association.creationFingerprint = creationFingerprint;
      settings.add(association);
      claimLocalGame(tx, id);
      const active = settings.put({ key: 'activeGame', value: id });
      active.onsuccess = () => {
        if (sameWriteContext(c, abort)) done({ game: candidate, panel: value, created: true });
      };
    }
  });
  assertContext(c);
  return saved;
}

function readAssignedPanel(tx, gameId, done, abort) {
  const game = tx.objectStore('games').get(gameId);
  game.onsuccess = () => {
    if (!game.result) { done(null, null); return; }
    guardLegacyGame(tx, gameId, abort, () => {
      const request = tx.objectStore('settings').get(initialPanelKey(gameId));
      request.onsuccess = () => done(game.result, request.result?.value ?? null, request.result);
    });
  };
}

function unavailableSourceVersion() {
  return Object.assign(Error('La versión elegida ya no está disponible para este partido. Vuelve a seleccionar el panel.'), {
    code: 'SOURCE_VERSION_UNAVAILABLE'
  });
}

function sourcePanelRequired() {
  return Object.assign(Error('El partido de origen no tiene un panel ni una versión vinculada.'), {
    code: 'SOURCE_PANEL_REQUIRED'
  });
}

function ownSourcePanel(panel, versionId) {
  if (panel?.version?.id !== versionId) throw unavailableSourceVersion();
  return validateInitialPanel(panel);
}

function readHistoricalPanels(settings, done) {
  const usage = settings.get(USAGE_KEY), config = settings.get(CONFIG_KEY);
  config.onsuccess = () => {
    const record = config.result?.value;
    const versions = new Map();
    if (Array.isArray(record?.versions)) {
      for (const version of record.versions) {
        const id = version?.id;
        versions.set(id, versions.has(id) ? null : version);
      }
    }
    done({ byGame: usage.result?.value, versions, usedIds: record?.usedIds });
  };
}

function historicalLinks(gameId, byGame) {
  const linked = byGame && Object.hasOwn(byGame, gameId) ? byGame[gameId] : null;
  return Array.isArray(linked) && linked.length ? linked : null;
}

function historicalSourcePanel(linked, history, versionId) {
  if (!linked) throw sourcePanelRequired();
  const version = history.versions.get(versionId);
  if (!linked.includes(versionId) || !version) throw unavailableSourceVersion();
  return { version, usedIds: history.usedIds };
}

// El orden de uso se guarda en USAGE_KEY. El último vínculo identifica el panel vigente.
function currentSourcePanel(gameId, association, history) {
  if (association) {
    const panel = association.value;
    if (!isSourceId(panel?.version?.id)) throw invalidInitialPanel('El panel propio vigente no tiene una revisión válida.');
    return validateInitialPanel(panel);
  }
  const linked = historicalLinks(gameId, history.byGame);
  if (!linked) throw sourcePanelRequired();
  const id = linked.at(-1);
  if (!isSourceId(id) || !history.versions.has(id)) {
    throw Object.assign(Error('No se encuentra la configuración del último vínculo guardado.'), { code: 'SOURCE_VERSION_UNAVAILABLE' });
  }
  const version = history.versions.get(id);
  if (!version) {
    throw Object.assign(Error('El último vínculo es ambiguo porque varias configuraciones comparten su identificador.'), {
      code: 'SOURCE_VERSION_UNAVAILABLE'
    });
  }
  return { version, usedIds: history.usedIds };
}

function readGameSourcePanel(tx, c, gameId, versionId, done, abort, currentOnly = false) {
  const resolve = read => {
    if (!sameWriteContext(c, abort)) return;
    let panel;
    try { panel = read(); }
    catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }
    done(panel);
  };
  readAssignedPanel(tx, gameId, (game, panel, association) => {
    if (!sameWriteContext(c, abort)) return;
    if (!game || (currentOnly && game.deleted)) {
      abort('El partido de origen ya no existe.', 'SOURCE_GAME_NOT_FOUND');
      return;
    }
    if (currentOnly) {
      const readCurrent = history => resolve(() => {
        const current = currentSourcePanel(gameId, association, history);
        if (current.version.id !== versionId) {
          throw Object.assign(Error('El panel de origen ya no está disponible con la configuración elegida.'), {
            code: 'SOURCE_VERSION_UNAVAILABLE'
          });
        }
        return current;
      });
      if (association) readCurrent();
      else readHistoricalPanels(tx.objectStore('settings'), readCurrent);
    } else if (association) {
      resolve(() => ownSourcePanel(panel, versionId));
    } else {
      readHistoricalPanels(tx.objectStore('settings'), history =>
        resolve(() => historicalSourcePanel(historicalLinks(gameId, history.byGame), history, versionId)));
    }
  }, abort);
}

// Comprueba también el tamaño de la copia con los metadatos fijos de un alta.
// Los marcadores tienen la longitud de un UUID y una fecha ISO. No se genera ni devuelve una versión nueva.
function checkSourceDocument(doc) {
  checkInitialVersion(initialVersion(doc, 'cfg-00000000-0000-0000-0000-000000000000', '2000-01-01T00:00:00.000Z'));
}

function describeGameSource({ id: gameId, jornada, rival, createdAt }, association, history) {
  const source = association ? 'own' : 'historical';
  const description = { gameId, jornada, rival, createdAt, source };
  if (!isSourceId(gameId)) {
    return { ...description, eligible: false, versions: [],
      reason: { code: 'INVALID_SOURCE', message: 'El partido de origen no tiene un identificador válido.' } };
  }
  const linked = historicalLinks(gameId, history.byGame);
  const versions = [];
  let reason = null;
  const candidates = association ? [association.value?.version?.id] : new Set(linked);
  for (const versionId of candidates) {
    try {
      const panel = association ? ownSourcePanel(association.value, versionId) : historicalSourcePanel(linked, history, versionId);
      copySourcePanel(panel, checkSourceDocument);
      versions.push({ versionId, createdAt: panel.version.createdAt });
    } catch (error) {
      const code = error.code ?? 'INVALID_CONFIG';
      const message = code === 'SOURCE_VERSION_UNAVAILABLE' ?
        'Una versión vinculada falta o su identificador es ambiguo.' : error.message;
      reason ??= { code, message };
    }
  }
  const eligible = versions.length > 0;
  if (!eligible && !reason) {
    const error = sourcePanelRequired();
    reason = { code: error.code, message: error.message };
  }
  return { ...description, eligible, versions, reason: eligible ? null : reason };
}

// Una instantánea de los orígenes locales visibles, sin abrir los almacenes de tiros ni de cola.
// Las versiones se devuelven con su ID exacto y en el orden de sus vínculos guardados.
export function listLocalGamePanelSources() {
  return listGamePanelSources(describeGameSource);
}

export function listCurrentLocalGamePanelSources() {
  return listGamePanelSources(({ id: gameId, jornada, rival, createdAt, deleted }, association, history) => {
    const description = { gameId, jornada, rival, createdAt };
    try {
      if (!isSourceId(gameId)) throw Object.assign(Error('El partido de origen no tiene un identificador válido.'), { code: 'INVALID_SOURCE' });
      if (deleted) throw Object.assign(Error('El partido de origen ya no existe.'), { code: 'SOURCE_GAME_NOT_FOUND' });
      const panel = currentSourcePanel(gameId, association, history);
      copySourcePanel(panel, checkSourceDocument);
      return { ...description, versionId: panel.version.id, reason: null };
    } catch (error) {
      return { ...description, versionId: null, reason: { code: error.code ?? 'INVALID_CONFIG', message: error.message } };
    }
  });
}

async function listGamePanelSources(describe) {
  const c = localPanelContext();
  const sources = await transact(['games', 'settings'], 'readonly', (tx, done) => {
    const request = tx.objectStore('games').getAll();
    request.onsuccess = () => filterLegacyGames(tx, request.result, games => {
      if (!games.length) { done([]); return; }
      const settings = tx.objectStore('settings');
      readHistoricalPanels(settings, history => {
        const rows = [];
        const collect = (game, association) => {
          rows.push(describe(game, association, history));
          if (rows.length === games.length) done(rows);
        };
        for (const game of games) {
          if (!isSourceId(game.id)) { collect(game); continue; }
          const association = settings.get(initialPanelKey(game.id));
          association.onsuccess = () => collect(game, association.result);
        }
      });
    });
  });
  assertContext(c);
  return sources;
}

// Devuelve { sourceGameId, sourceVersionId, doc } con una copia independiente de la versión elegida.
// Rechaza con INVALID_SOURCE, LOCAL_ONLY, SCOPE_CHANGED, GAME_BOUND, SOURCE_GAME_NOT_FOUND,
// SOURCE_PANEL_REQUIRED, SOURCE_VERSION_UNAVAILABLE o INVALID_CONFIG según la causa.
export function readLocalGamePanelSource(sourceGameId, sourceVersionId) {
  return readLocalGameSource(sourceGameId, sourceVersionId);
}

// Devuelve el panel actual solo si conserva la revisión técnica de la elección.
export function readCurrentLocalGamePanelSource(sourceGameId, sourceVersionId) {
  return readLocalGameSource(sourceGameId, sourceVersionId, true);
}

async function readLocalGameSource(sourceGameId, sourceVersionId, currentOnly = false) {
  const c = localPanelContext();
  if (![sourceGameId, sourceVersionId].every(isSourceId)) {
    throw Object.assign(Error('El ID del partido de origen y el de su versión elegida son obligatorios.'), { code: 'INVALID_SOURCE' });
  }
  const source = await transact(['games', 'settings'], 'readonly', (tx, done, abort) => {
    readGameSourcePanel(tx, c, sourceGameId, sourceVersionId, panel => {
      try {
        copySourcePanel(panel, checkSourceDocument);
        done({ sourceGameId, sourceVersionId, doc: structuredClone(panel.version.doc) });
      } catch (error) {
        abort(error.message, error.code ?? 'INVALID_CONFIG');
      }
    }, abort, currentOnly);
  });
  assertContext(c);
  return source;
}

// Devuelve el panel de un partido local autorizado o null si falta el partido o su asociación.
// version.id identifica la versión y configurationFromDoc(version.doc) proyecta los tiros activos.
// Los ámbitos de equipo y los partidos locales ajenos o importados se rechazan.
export async function readInitialGamePanel(gameId) {
  const c = localPanelContext();
  const panel = await transact(['games', 'settings'], 'readonly', (tx, done, abort) => {
    readAssignedPanel(tx, gameId, (_game, value) => done(value), abort);
  });
  assertContext(c);
  return panel === null ? null : validateInitialPanel(panel);
}

function preservePanelIds(previous, next) {
  const ids = idsInDoc(previous.version.doc);
  const usedIds = {};
  for (const kind of ['actions', 'defenses']) {
    const used = new Set(previous.usedIds[kind]);
    for (const id of next.usedIds[kind]) {
      if (!ids[kind].has(id) && used.has(id)) {
        throw Object.assign(Error('Un elemento nuevo reutiliza un ID retirado. Elige otro nombre para añadirlo.'), { code: 'ID_REUSED' });
      }
      used.add(id);
    }
    usedIds[kind] = [...used];
  }
  return validateInitialPanel({ version: next.version, usedIds });
}

function needsCreationFingerprint(row) {
  return !row.templateOrigin && !row.gameOrigin && row.creationFingerprint === undefined;
}

function validPanelOrigins({ templateOrigin, gameOrigin }) {
  return !(templateOrigin && gameOrigin) &&
    (!templateOrigin || [templateOrigin.templateId, templateOrigin.versionId].every(isSourceId)) &&
    (!gameOrigin || [gameOrigin.gameId, gameOrigin.versionId].every(isSourceId));
}

// Un guardado efectivo sustituye el panel de la misma fila. El recibo solo acredita la última solicitud.
export async function updateLocalGamePanel(metadata, doc, { signal } = {}) {
  const c = localPanelContext();
  const { gameId, baseVersionId, operationId } = metadata ?? {};
  if (![gameId, baseVersionId, operationId].every(isSourceId)) {
    throw Object.assign(Error('El partido, su revisión de partida y la operación deben estar identificados.'), { code: 'INVALID_PANEL_UPDATE' });
  }
  const assertEdit = () => {
    assertContext(c);
    if (signal?.aborted) throw Object.assign(Error(selectionChanged), { code: 'GAME_CHANGED' });
  };
  assertEdit();
  const panel = prepareInitialPanel(doc);
  const canonical = panelCanonical(panel.version.doc);
  const docFingerprint = await fingerprint(canonical);
  assertEdit();

  // Un alta en blanco anterior a la huella se reconoce a partir de su documento aún intacto.
  const initialDoc = await transact(['games', 'settings'], 'readonly', (tx, done, abort) => {
    readAssignedPanel(tx, gameId, (_game, existing, row) => {
      done(row && needsCreationFingerprint(row) && existing?.version?.id === baseVersionId
        ? panelCanonical(existing.version.doc) : null);
    }, abort);
  });
  const creationFingerprint = initialDoc == null ? null : await fingerprint(initialDoc);
  assertEdit();

  const result = await transact(['games', 'settings', 'events'], 'readwrite', (tx, done, abort) => {
    const checkEdit = () => {
      if (!sameWriteContext(c, abort)) return false;
      if (!signal?.aborted) return true;
      abort(selectionChanged, 'GAME_CHANGED');
      return false;
    };
    readAssignedPanel(tx, gameId, (game, existing, row) => {
      if (!checkEdit()) return;
      if (!game || game.id !== gameId || game.deleted) { abort('El partido ya no existe.', 'GAME_NOT_FOUND'); return; }
      if (!row) { abort('El partido no tiene panel propio.', 'PANEL_REQUIRED'); return; }
      if (row.key !== initialPanelKey(gameId) || !validPanelOrigins(row)) {
        abort('La asociación del panel del partido no es válida.', 'INVALID_CONFIG'); return;
      }
      try { validateInitialPanel(existing); }
      catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }
      const { lastUpdate } = row;
      if (lastUpdate?.id === operationId) {
        if (lastUpdate.baseVersionId !== baseVersionId || lastUpdate.docFingerprint !== docFingerprint) {
          abort('El ID ya corresponde a otra edición del panel.', 'PANEL_UPDATE_CONFLICT'); return;
        }
        done({ panel: existing, changed: existing.version.id !== baseVersionId, replayed: true });
        return;
      }
      if (existing.version.id !== baseVersionId) { abort(panelChanged, 'PANEL_CHANGED'); return; }
      const previous = panelCanonical(existing.version.doc);
      if (needsCreationFingerprint(row) && (!creationFingerprint || previous !== initialDoc)) {
        abort(panelChanged, 'PANEL_CHANGED'); return;
      }

      const settings = tx.objectStore('settings');
      const active = settings.get('activeGame');
      const usage = settings.get(USAGE_KEY);
      const count = tx.objectStore('events').index('byGameId').count(gameId);
      count.onsuccess = () => {
        if (!checkEdit()) return;
        if (active.result?.value !== gameId) { abort(selectionChanged, 'GAME_CHANGED'); return; }
        if (count.result) { abort(OWN_PANEL_SHOTS_LOCK, 'HAS_EVENTS'); return; }
        if (usage.result?.value?.[gameId]?.length) { abort(OWN_PANEL_RECORDS_LOCK, 'PANEL_IN_USE'); return; }

        const changed = previous !== canonical;
        let updated = existing;
        if (changed) {
          try { updated = preservePanelIds(existing, panel); }
          catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }
        }
        const value = { ...row, value: updated, lastUpdate: { id: operationId, baseVersionId, docFingerprint } };
        if (needsCreationFingerprint(row)) value.creationFingerprint = creationFingerprint;
        const write = settings.put(value);
        write.onsuccess = () => {
          if (checkEdit()) done({ panel: updated, changed, replayed: false });
        };
      };
    }, abort);
  });
  assertContext(c);
  return result;
}

function shotFromAssignedPanel(game, event, panel) {
  const { version } = validateInitialPanel(panel);
  const selection = resolveSelection(configurationFromDoc(version.doc), {
    category: event.categoria_id, actionId: event.accion_id, strategyId: event.defensa_id
  });
  const invalidShot = 'El tiro no corresponde al partido y al panel guardados.';
  if (!selection || ![2, 3].includes(event.valor_tiro) || !selection.shots.includes(event.valor_tiro) ||
      !['anotado', 'fallado'].includes(event.resultado)) {
    throw Object.assign(new Error(invalidShot), { code: 'INVALID_SHOT' });
  }
  const canonical = makeShotEvent(event.id, game, selection, event.valor_tiro, event.resultado);
  canonical.fecha_hora = event.fecha_hora;
  if (panelCanonical(event) !== panelCanonical(canonical)) {
    throw Object.assign(new Error(invalidShot), { code: 'INVALID_SHOT' });
  }
  return canonical;
}

function sameWriteContext(context, abort) {
  if (storageContext() === context) return true;
  abort('La cuenta o el equipo han cambiado.', 'SCOPE_CHANGED');
  return false;
}

// Acepta un evento de makeShotEvent y la versión usada para resolver su selección.
// Devuelve la secuencia del evento confirmado. Un reintento idéntico conserva la misma secuencia.
export async function addLocalEventWithInitialPanel(gameId, event, expectedVersionId) {
  const c = localPanelContext();
  const { seq: ignored, ...candidate } = structuredClone(event ?? {});
  if ([gameId, candidate.id, expectedVersionId].some(value => typeof value !== 'string' || !value.trim()) ||
      candidate.gameId !== gameId || typeof candidate.fecha_hora !== 'string' || !Number.isFinite(Date.parse(candidate.fecha_hora))) {
    throw Object.assign(new Error('Se requiere un tiro identificado, del partido indicado y con su versión de panel.'), { code: 'INVALID_EVENT' });
  }

  const seq = await transact(['games', 'settings', 'events'], 'readwrite', (tx, done, abort) => {
    readAssignedPanel(tx, gameId, (game, panel) => {
      if (!sameWriteContext(c, abort)) return;
      if (!game) { abort('El partido no existe. No se ha registrado el tiro.', 'GAME_NOT_FOUND'); return; }
      if (!panel) { abort('El partido no tiene panel propio.', 'PANEL_REQUIRED'); return; }
      if (panel.version?.id !== expectedVersionId) {
        abort('El panel del partido ha cambiado. Vuelve a elegir la acción.', 'PANEL_CHANGED');
        return;
      }
      let shot;
      try { shot = shotFromAssignedPanel(game, candidate, panel); }
      catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }

      const records = tx.objectStore('events');
      const existing = records.index('byUuid').get(shot.id);
      existing.onsuccess = () => {
        if (!sameWriteContext(c, abort)) return;
        if (existing.result) {
          const { seq: storedSeq, ...previous } = existing.result;
          if (panelCanonical(previous) !== panelCanonical(shot)) {
            abort('El ID del evento ya corresponde a otro registro.', 'EVENT_CONFLICT');
            return;
          }
          done(storedSeq);
          return;
        }
        const added = records.add(shot);
        added.onsuccess = () => {
          if (sameWriteContext(c, abort)) done(added.result);
        };
      };
    }, abort);
  });
  assertContext(c);
  return seq;
}
