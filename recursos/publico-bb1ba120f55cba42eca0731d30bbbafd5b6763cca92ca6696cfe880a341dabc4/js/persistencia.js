import { upgradeSyncSchema, storageContext, filterLegacyGames, guardLegacyGame, claimLocalGame, stampState,
  readCloudState, createCloudGame, selectCloudGame, deleteCloudGame, clearCloudGame, addCloudEvent, undoCloudEvent, exportCloudGame,
  sameIds } from './sync-storage.js';
import { CONFIG_KEY, USAGE_KEY, configurationFromDoc, versionForGame } from './configuracion-guardada.js';
import { panelCanonical, validatePanel } from './panel-model.js';
import { makeShotEvent, resolveSelection } from './registro.js';

const DB_NAME = "registro_defensivo_baloncesto";
const DB_VERSION = 3;
let db;
let opening;
export const hasSyncStorage = () => Boolean(db?.objectStoreNames.contains('syncQueue'));

export function openDatabase() {
  if (db) return Promise.resolve();
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const error = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
    const migrationFailed = cause => error('DB_UPGRADE_FAILED',
      'No se ha podido completar la actualización del almacenamiento. No se ha confirmado el guardado.', cause);
    let blocked = false;
    let migrationError;
    let request;
    try { request = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (cause) { reject(migrationFailed(cause)); return; }

    request.onupgradeneeded = event => {
      if (blocked) { request.transaction.abort(); return; }
      const database = request.result;
      try {
        if (event.oldVersion < 1) {
          database.createObjectStore("games", { keyPath: "id" });
          const records = database.createObjectStore("events", { keyPath: "seq", autoIncrement: true });
          records.createIndex("byGameId", "gameId");
          records.createIndex("byGameSeq", ["gameId", "seq"]);
          records.createIndex("byUuid", "id", { unique: true });
          database.createObjectStore("settings", { keyPath: "key" });
        }
        if (event.oldVersion < 2) upgradeSyncSchema(database);
      } catch (cause) {
        migrationError = cause;
        request.transaction.abort();
      }
    };
    request.onsuccess = () => {
      if (blocked) { request.result.close(); return; }
      db = request.result;
      db.onversionchange = () => {
        db.close();
        db = null;
        globalThis.dispatchEvent?.(new Event("defensas-storage-closed"));
      };
      resolve();
    };
    request.onerror = () => {
      const cause = request.error;
      if (cause?.name === 'VersionError') {
        const incompatible = error('DB_VERSION_INCOMPATIBLE', 'Este dispositivo necesita una versión compatible de la aplicación.', cause);
        incompatible.name = 'VersionError';
        reject(incompatible);
      } else {
        reject(migrationFailed(migrationError ?? cause));
      }
    };
    request.onblocked = () => {
      blocked = true;
      reject(error('DB_UPGRADE_BLOCKED', 'Otra pestaña mantiene abierto el almacenamiento. Ciérrala y vuelve a intentarlo.'));
    };
  }).finally(() => { opening = null; });
  return opening;
}

// Todos los resultados se entregan al confirmar la transacción, nunca al
// completar únicamente una petición. Las comprobaciones y escrituras comparten tx.
export function transact(stores, mode, work) {
  return new Promise((resolve, reject) => {
    if (!db) { reject(new Error("Almacenamiento no disponible. Recarga la página.")); return; }
    const names = hasSyncStorage() && stores.includes('games') ? [...new Set([...stores, 'syncMeta'])] : stores;
    const tx = db.transaction(names, mode);
    let result, reason;
    const abort = (message, code = "GAME_NOT_FOUND") => {
      reason = new Error(message);
      reason.code = code;
      tx.abort();
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(reason || tx.error || new Error("Transacción cancelada."));
    tx.onerror = () => {};
    try { work(tx, value => { result = value; }, abort); }
    catch (error) { reason = error; tx.abort(); }
  });
}

function snapshot(tx, setResult, activeId) {
  const c = storageContext();
  const gamesRequest = tx.objectStore("games").getAll();
  gamesRequest.onsuccess = () => {
    filterLegacyGames(tx, gamesRequest.result, games => {
    const id = games.some(game => game.id === activeId) ? activeId : null;
    if (!id) { setResult(stampState({ games, currentGameId: null, events: [] }, c)); return; }
    const request = tx.objectStore("events").index("byGameId").getAll(IDBKeyRange.only(id));
    request.onsuccess = () => setResult(stampState({
      games, currentGameId: id, events: request.result.sort((a, b) => a.seq - b.seq)
    }, c));
    });
  };
}

export function readState() {
  if (storageContext().scope) return readCloudState();
  return transact(["games", "events", "settings"], "readonly", (tx, result) => {
    const request = tx.objectStore("settings").get("activeGame");
    request.onsuccess = () => snapshot(tx, result, request.result?.value ?? null);
  });
}

function sameLegacyContext(context, abort) {
  if (storageContext() === context) return true;
  abort('La cuenta o el equipo han cambiado.', 'SCOPE_CHANGED');
  return false;
}

function readLegacyPanelState(tx, context, gameId, done, abort) {
  const settings = tx.objectStore('settings');
  const own = settings.getKey(`panelInicialPorPartido:${gameId}`);
  const config = settings.get(CONFIG_KEY);
  const usageRequest = settings.get(USAGE_KEY);
  usageRequest.onsuccess = () => {
    if (!sameLegacyContext(context, abort)) return;
    if (own.result !== undefined) {
      abort('El partido tiene un panel propio. Vuelve a seleccionarlo.', 'PANEL_CHANGED');
      return;
    }
    const usage = usageRequest.result?.value ?? {};
    const links = Object.hasOwn(usage, gameId) ? usage[gameId] : [];
    if (!Array.isArray(links)) {
      abort('El vínculo histórico del partido no es válido.', 'PANEL_CHANGED');
      return;
    }
    done(config.result?.value, usage, links);
  };
}

function uniqueLegacyVersion(record, id) {
  if (typeof id !== 'string' || !id.trim() || !Array.isArray(record?.versions)) return null;
  const matches = record.versions.filter(version => version?.id === id);
  return matches.length === 1 ? matches[0] : null;
}

function matchesLegacyVersion(stored, expected) {
  // usedIds pertenece al registro general y puede crecer sin que cambie la versión del partido.
  return stored && expected?.id === stored.id && panelCanonical(expected) === panelCanonical(stored);
}

function linkLegacyVersion(tx, usage, gameId, links, versionId) {
  if (links.at(-1) === versionId) return;
  const next = [...links.filter(id => id !== versionId), versionId];
  tx.objectStore('settings').put({ key: USAGE_KEY, value: { ...usage, [gameId]: next }, scope: null });
}

const legacyPanelChanged = 'El panel guardado ha cambiado. Actualiza la selección antes de reintentar.';

export function createGameAndSelect(game, panel = null) {
  if (!game.id || !game.jornada?.trim() || !game.rival?.trim()) {
    return Promise.reject(new Error("Jornada y rival son obligatorios."));
  }
  const context = storageContext();
  if (context.scope) return createCloudGame(game, context, panel);
  return transact(["games", "events", "settings"], "readwrite", (tx, result, abort) => {
    const localGames = tx.objectStore('games'), settings = tx.objectStore('settings');
    const readStateAfterWrite = id => snapshot(tx, state => {
      if (sameLegacyContext(context, abort)) result(state);
    }, id);
    const save = () => {
      localGames.add(game);
      claimLocalGame(tx, game.id);
      const active = settings.put({ key: 'activeGame', value: game.id });
      active.onsuccess = () => {
        if (sameLegacyContext(context, abort)) readStateAfterWrite(game.id);
      };
    };
    if (!panel) { save(); return; }

    const existing = localGames.get(game.id);
    existing.onsuccess = () => guardLegacyGame(tx, game.id, abort, () => {
      readLegacyPanelState(tx, context, game.id, (record, usage, links) => {
        if (existing.result) {
          const linked = uniqueLegacyVersion(record, panel.version?.id);
          if (existing.result.deleted || panelCanonical(existing.result) !== panelCanonical(game) ||
              !linked || !links.includes(linked.id) || !matchesLegacyVersion(linked, panel.version)) {
            abort('El ID ya corresponde a otro partido o panel.', 'GAME_CONFLICT');
            return;
          }
          const active = settings.get('activeGame');
          active.onsuccess = () => {
            if (sameLegacyContext(context, abort)) readStateAfterWrite(active.result?.value ?? null);
          };
          return;
        }
        if (links.length) {
          abort('El ID ya tiene un vínculo histórico.', 'GAME_CONFLICT');
          return;
        }
        const current = uniqueLegacyVersion(record, record?.currentId);
        if (!matchesLegacyVersion(current, panel.version)) {
          abort(legacyPanelChanged, 'PANEL_CHANGED');
          return;
        }
        try { validatePanel({ version: current, usedIds: record.usedIds }); }
        catch (error) { abort(error.message, error.code); return; }
        linkLegacyVersion(tx, usage, game.id, links, current.id);
        save();
      }, abort);
    });
  });
}

export function selectGameState(gameId) {
  if (storageContext().scope) return selectCloudGame(gameId);
  return transact(["games", "events", "settings"], "readwrite", (tx, result, abort) => {
    if (!gameId) {
      tx.objectStore("settings").delete("activeGame");
      snapshot(tx, result, null);
      return;
    }
    const request = tx.objectStore("games").get(gameId);
    request.onsuccess = () => guardLegacyGame(tx, gameId, abort, () => {
      if (!request.result) { abort("El partido ya no existe. Selecciona otro."); return; }
      tx.objectStore("settings").put({ key: "activeGame", value: gameId });
      snapshot(tx, result, gameId);
    });
  });
}

export function deleteGame(gameId) {
  if (storageContext().scope) return deleteCloudGame(gameId);
  return transact(["games", "events", "settings"], "readwrite", (tx, result, abort) => {
    const request = tx.objectStore("games").get(gameId);
    request.onsuccess = () => guardLegacyGame(tx, gameId, abort, () => {
      if (!request.result) { abort("El partido ya ha sido eliminado."); return; }
      tx.objectStore("games").delete(gameId);
      tx.objectStore("settings").delete(`panelInicialPorPartido:${gameId}`);
      const cursorRequest = tx.objectStore("events").index("byGameId").openCursor(IDBKeyRange.only(gameId));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
      const active = tx.objectStore("settings").get("activeGame");
      active.onsuccess = () => {
        if (active.result?.value === gameId) tx.objectStore("settings").delete("activeGame");
      };
      snapshot(tx, result, null);
    });
  });
}

// Fase 10: vaciar partido. Borra todos sus tiros en una sola transacción y conserva el partido
// (ID, jornada y rival). Solo si los tiros siguen siendo exactamente los que vio el usuario al confirmar.
export function clearGameEvents(gameId, expectedIds) {
  if (!Array.isArray(expectedIds)) return Promise.reject(new Error("Faltan los tiros confirmados."));
  if (storageContext().scope) return clearCloudGame(gameId, expectedIds);
  return transact(["games", "events", "settings"], "readwrite", (tx, result, abort) => {
    const game = tx.objectStore("games").get(gameId);
    game.onsuccess = () => guardLegacyGame(tx, gameId, abort, () => {
      if (!game.result) { abort("El partido ya no existe. No se ha borrado nada."); return; }
      const request = tx.objectStore("events").index("byGameId").getAll(IDBKeyRange.only(gameId));
      request.onsuccess = () => {
        if (!sameIds(request.result.map(event => event.id), expectedIds)) {
          abort("El partido ha cambiado mientras confirmabas. No se ha borrado nada.", "GAME_CHANGED"); return;
        }
        for (const event of request.result) tx.objectStore("events").delete(event.seq);
        snapshot(tx, result, gameId);
      };
    });
  });
}

function checkLegacyShot(version, game, event, abort) {
  const invalid = 'El tiro no corresponde al partido y al panel guardados.';
  try {
    const selection = resolveSelection(configurationFromDoc(version.doc), {
      category: event.categoria_id, actionId: event.accion_id, strategyId: event.defensa_id
    });
    const expected = makeShotEvent(event.id, game, selection, event.valor_tiro, event.resultado);
    expected.fecha_hora = event.fecha_hora;
    const { seq, ...candidate } = event;
    if (typeof event.id === 'string' && event.id.trim() && typeof event.fecha_hora === 'string' &&
        Number.isFinite(Date.parse(event.fecha_hora)) && panelCanonical(candidate) === panelCanonical(expected)) return true;
  } catch {
    // Una selección inválida o un documento dañado no permiten registrar.
  }
  abort(invalid, 'INVALID_SHOT');
  return false;
}

export function addEvent(event, allowedShots = event.tiros_permitidos, panel = null) {
  if (![2, 3].includes(event.valor_tiro) || !["anotado", "fallado"].includes(event.resultado) ||
      (allowedShots && !allowedShots.includes(event.valor_tiro))) {
    return Promise.reject(new Error("El resultado no está permitido para esta acción."));
  }
  const context = storageContext();
  if (context.scope) return addCloudEvent(event, context, panel);
  const stores = panel ? ['games', 'events', 'settings'] : ['games', 'events'];
  return transact(stores, 'readwrite', (tx, result, abort) => {
    const game = tx.objectStore('games').get(event.gameId);
    game.onsuccess = () => guardLegacyGame(tx, event.gameId, abort, () => {
      if (!sameLegacyContext(context, abort)) return;
      if (!game.result || (panel && game.result.deleted)) { abort("El partido fue eliminado. No se ha registrado el tiro."); return; }
      const records = tx.objectStore('events');
      const save = () => {
        const { seq, ...candidate } = event;
        const request = records.add(panel ? candidate : event);
        request.onsuccess = () => {
          if (sameLegacyContext(context, abort)) result(request.result);
        };
      };
      const existing = records.index('byUuid').get(event.id);
      existing.onsuccess = () => {
        if (!sameLegacyContext(context, abort)) return;
        if (existing.result) {
          const { seq, ...original } = existing.result;
          const { seq: ignored, ...candidate } = event;
          const keys = new Set([...Object.keys(original), ...Object.keys(candidate)]);
          if ([...keys].some(key => JSON.stringify(original[key]) !== JSON.stringify(candidate[key]))) {
            abort("El ID del evento ya corresponde a otro registro.", "EVENT_CONFLICT");
            return;
          }
          result(seq);
          return;
        }
        if (!panel) { save(); return; }

        readLegacyPanelState(tx, context, event.gameId, (record, usage, links) => {
          const count = records.index('byGameId').count(event.gameId);
          count.onsuccess = () => {
            if (!sameLegacyContext(context, abort)) return;
            const hasEvents = count.result > 0;
            const initialId = links.length ? links.at(-1) : hasEvents ? record?.baselineId : record?.currentId;
            if (!uniqueLegacyVersion(record, initialId)) {
              abort(legacyPanelChanged, 'PANEL_CHANGED');
              return;
            }
            let effective;
            try { effective = versionForGame(record, usage, event.gameId, hasEvents); }
            catch { abort(legacyPanelChanged, 'PANEL_CHANGED'); return; }
            const stored = uniqueLegacyVersion(record, effective?.id);
            if (!matchesLegacyVersion(stored, panel.version)) {
              abort(legacyPanelChanged, 'PANEL_CHANGED');
              return;
            }
            if (!checkLegacyShot(stored, game.result, event, abort)) return;
            // Los partidos con tiros y sin vínculo explícito conservan su dependencia de baselineId.
            if (links.length || !hasEvents) linkLegacyVersion(tx, usage, event.gameId, links, stored.id);
            save();
          };
        }, abort);
      };
    });
  });
}

export function removeLastGameEvent(gameId) {
  if (storageContext().scope) return undoCloudEvent(gameId);
  return transact(["games", "events"], "readwrite", (tx, result, abort) => {
    const game = tx.objectStore("games").get(gameId);
    game.onsuccess = () => guardLegacyGame(tx, gameId, abort, () => {
      if (!game.result) { abort("El partido fue eliminado. No se puede deshacer."); return; }
      const range = IDBKeyRange.bound([gameId, 0], [gameId, Number.MAX_SAFE_INTEGER]);
      const request = tx.objectStore("events").index("byGameSeq").openCursor(range, "prev");
      request.onsuccess = () => {
        const cursor = request.result;
        result(cursor?.value ?? null);
        if (cursor) cursor.delete();
      };
    });
  });
}

// Snapshot del partido capturado al pulsar Exportar, independiente del activeGame
// que pueda cambiar en otra pestaña durante la lectura.
export function readExportSnapshot(gameId) {
  if (!gameId) return Promise.reject(new Error("Selecciona o crea un partido."));
  if (storageContext().scope) return exportCloudGame(gameId);
  return transact(["games", "events"], "readonly", (tx, result, abort) => {
    const game = tx.objectStore("games").get(gameId);
    game.onsuccess = () => guardLegacyGame(tx, gameId, abort, () => {
      if (!game.result) { abort("El partido ya no existe. No se ha exportado ningún dato."); return; }
      const range = IDBKeyRange.bound([gameId, 0], [gameId, Number.MAX_SAFE_INTEGER]);
      const events = tx.objectStore("events").index("byGameSeq").getAll(range);
      events.onsuccess = () => result({ game: game.result, events: events.result });
    });
  });
}

// Lectura general disponible para comprobaciones, nunca usada por la descarga.
export function allEvents() {
  return transact(["events"], "readonly", (tx, result) => {
    const request = tx.objectStore("events").getAll();
    request.onsuccess = () => result(request.result);
  });
}
