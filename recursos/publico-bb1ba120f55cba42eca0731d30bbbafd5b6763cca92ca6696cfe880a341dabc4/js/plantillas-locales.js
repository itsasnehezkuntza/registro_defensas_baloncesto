import { createLocalGameWithTemplateVersion, prepareInitialPanel } from './panel-inicial-local.js';
import { idsInDoc } from './configuracion-guardada.js';
import { panelCanonical, validatePanel } from './panel-model.js';
import { transact } from './persistencia.js';
import { assertContext, storageContext } from './sync-storage.js';

const prefix = 'plantillaLocal';
const templateKey = id => `${prefix}:${id}`;
const nonemptyText = value => typeof value === 'string' && Boolean(value.trim());
const invalidTemplate = message => Object.assign(Error(message), { code: 'INVALID_TEMPLATE' });
const creationConflict = 'El ID ya corresponde a otra plantilla.';
const templateChanged = 'La plantilla ha cambiado. Vuelve a abrirla antes de editar.';

function anonymousContext() {
  const context = storageContext();
  if (context.uid !== null || context.scope !== null) {
    throw Object.assign(Error('La biblioteca solo está disponible en el modo local sin cuenta.'), { code: 'LOCAL_ONLY' });
  }
  return context;
}

function checkWriteContext(context, abort) {
  if (storageContext() === context) return true;
  abort('La cuenta o el equipo han cambiado.', 'SCOPE_CHANGED');
  return false;
}

// Referencia informativa al origen. No se consulta ni se modifica el origen.
function prepareProvenance(provenance) {
  if (provenance == null) return null;
  const { kind, id, versionId = null } = provenance;
  if (!nonemptyText(kind) || !nonemptyText(id) || (versionId !== null && !nonemptyText(versionId))) {
    throw invalidTemplate('La procedencia requiere un tipo, un ID y, si se indica, un ID de versión.');
  }
  return { kind, id, versionId };
}

const creationIdentity = ({ name, provenance }, doc) => panelCanonical({ name, provenance, doc });

async function fingerprint(identity) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function prepareCreation(metadata, doc) {
  const { id, name, provenance } = metadata ?? {};
  if (!nonemptyText(id) || !nonemptyText(name)) {
    throw invalidTemplate('El ID y el nombre de la plantilla son obligatorios.');
  }
  const identity = { name: name.trim(), provenance: prepareProvenance(provenance) };
  const panel = prepareInitialPanel(doc);
  return { id, identity, panel, canonical: creationIdentity(identity, panel.version.doc) };
}

function matchesCreation(entry, id, canonical, hash) {
  if (entry.template?.id !== id) return false;
  return entry.creationFingerprint === undefined
    ? creationIdentity(entry.template, entry.panel.version.doc) === canonical
    : entry.creationFingerprint === hash;
}

const publicTemplate = ({ template, panel }) => ({ template, panel });

// El alta desde partido comprueba un intento ya confirmado antes de volver a leer su origen.
export async function hasConfirmedLocalTemplateCreation(metadata, doc) {
  const context = anonymousContext();
  const { id, canonical } = prepareCreation(metadata, doc);
  const hash = await fingerprint(canonical);
  assertContext(context);
  const row = await readRows(context, settings => settings.get(templateKey(id)));
  if (!row) return false;
  if (!matchesCreation(row.value, id, canonical, hash)) {
    throw Object.assign(Error(creationConflict), { code: 'TEMPLATE_CONFLICT' });
  }
  return true;
}

// Un reintento equivalente devuelve la plantilla vigente y conserva el contenido de sus ediciones.
export async function createLocalTemplate(metadata, doc) {
  const context = anonymousContext();
  const { id, identity, panel, canonical } = prepareCreation(metadata, doc);
  const creationFingerprint = await fingerprint(canonical);
  assertContext(context);
  const { id: currentVersionId, createdAt } = panel.version;
  const template = { id, ...identity, createdAt, updatedAt: createdAt, revision: 1, currentVersionId };
  const key = templateKey(id);

  const result = await transact(['settings'], 'readwrite', (tx, done, abort) => {
    const settings = tx.objectStore('settings');
    const request = settings.get(key);
    request.onsuccess = () => {
      if (!checkWriteContext(context, abort)) return;
      if (request.result) {
        const existing = request.result.value;
        if (!matchesCreation(existing, id, canonical, creationFingerprint)) {
          abort(creationConflict, 'TEMPLATE_CONFLICT'); return;
        }
        done({ ...publicTemplate(existing), created: false });
        return;
      }
      const value = { template, panel, creationFingerprint };
      const add = settings.add({ key, value });
      add.onsuccess = () => {
        if (checkWriteContext(context, abort)) done({ template, panel, created: true });
      };
    };
  });
  assertContext(context);
  return result;
}

function preserveUsedIds(previous, next) {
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
  return validatePanel({ version: next.version, usedIds });
}

// Solo se acredita la última solicitud. Una revisión anterior con el recibo sustituido se rechaza.
export async function updateLocalTemplate(metadata, doc) {
  const context = anonymousContext();
  const { id, baseVersionId, operationId } = metadata ?? {};
  if (![id, baseVersionId, operationId].every(nonemptyText)) {
    throw invalidTemplate('La plantilla, su revisión de partida y la operación deben estar identificadas.');
  }
  const panel = prepareInitialPanel(doc);
  const key = templateKey(id);
  const canonical = panelCanonical(panel.version.doc);
  const docFingerprint = await fingerprint(canonical);
  assertContext(context);

  // SHA-256 se calcula fuera de la transacción. Si falta la huella de alta, se comprueba
  // que la fila sigue conteniendo el documento original antes de dejarlo de guardar.
  const previous = (await readRows(context, settings => settings.get(key)))?.value;
  const legacyIdentity = previous && previous.creationFingerprint === undefined
    ? creationIdentity(previous.template, previous.panel.version.doc) : null;
  const legacyFingerprint = legacyIdentity === null ? null : await fingerprint(legacyIdentity);
  assertContext(context);

  const result = await transact(['settings'], 'readwrite', (tx, done, abort) => {
    const settings = tx.objectStore('settings');
    const request = settings.get(key);
    request.onsuccess = () => {
      if (!checkWriteContext(context, abort)) return;
      const entry = request.result?.value;
      if (!entry) { abort('La plantilla ya no existe.', 'TEMPLATE_NOT_FOUND'); return; }
      const { template, lastUpdate } = entry;
      if (template?.id !== id || !entry.panel?.version || template.currentVersionId !== entry.panel.version.id) {
        abort('La identidad o revisión de la plantilla no es válida.', 'TEMPLATE_CONFLICT'); return;
      }
      if (lastUpdate?.id === operationId) {
        if (lastUpdate.baseVersionId !== baseVersionId || lastUpdate.docFingerprint !== docFingerprint) {
          abort('El ID ya corresponde a otra solicitud de edición.', 'TEMPLATE_UPDATE_CONFLICT'); return;
        }
        done({ ...publicTemplate(entry), changed: template.currentVersionId !== baseVersionId, replayed: true });
        return;
      }
      if (template.currentVersionId !== baseVersionId) {
        abort(templateChanged, 'TEMPLATE_CHANGED'); return;
      }
      if (entry.creationFingerprint === undefined &&
          (legacyFingerprint === null || creationIdentity(template, entry.panel.version.doc) !== legacyIdentity)) {
        abort(templateChanged, 'TEMPLATE_CHANGED'); return;
      }

      const changed = panelCanonical(entry.panel.version.doc) !== canonical;
      let updatedPanel = entry.panel;
      if (changed) {
        try { updatedPanel = preserveUsedIds(entry.panel, panel); }
        catch (error) { abort(error.message, error.code ?? 'INVALID_CONFIG'); return; }
      }
      const updatedTemplate = changed ? { ...template, revision: template.revision + 1,
        currentVersionId: panel.version.id, updatedAt: panel.version.createdAt } : template;
      const value = {
        template: updatedTemplate, panel: updatedPanel,
        creationFingerprint: entry.creationFingerprint ?? legacyFingerprint,
        lastUpdate: { id: operationId, baseVersionId, docFingerprint }
      };
      const write = settings.put({ key, value });
      write.onsuccess = () => {
        if (checkWriteContext(context, abort)) done({ ...publicTemplate(value), changed, replayed: false });
      };
    };
  });
  assertContext(context);
  return result;
}

async function readRows(context, select) {
  const result = await transact(['settings'], 'readonly', (tx, done) => {
    const request = select(tx.objectStore('settings'));
    request.onsuccess = () => done(request.result);
  });
  assertContext(context);
  return result;
}

// Devuelve solo los metadatos, en el orden de sus IDs en IndexedDB.
export async function listLocalTemplates() {
  const context = anonymousContext();
  // El límite superior abierto termina el prefijo incluso con IDs Unicode.
  const range = IDBKeyRange.bound(templateKey(''), `${prefix};`, false, true);
  const rows = await readRows(context, settings => settings.getAll(range));
  return rows.map(row => row.value.template);
}

// Devuelve metadatos y versión vigente como copia de IndexedDB, o null si falta.
export async function readLocalTemplate(id) {
  const context = anonymousContext();
  if (!nonemptyText(id)) throw invalidTemplate('El ID de la plantilla es obligatorio.');
  const row = await readRows(context, settings => settings.get(templateKey(id)));
  return row ? publicTemplate(row.value) : null;
}

// game.id identifica el intento, junto con los mismos datos y la misma versión elegida.
export async function createLocalGameFromTemplate(game, templateId, versionId) {
  const context = anonymousContext();
  if (!nonemptyText(templateId) || !nonemptyText(versionId)) {
    throw invalidTemplate('El ID de la plantilla y el de la versión elegida son obligatorios.');
  }
  return createLocalGameWithTemplateVersion(game, { templateId, versionId }, (settings, done, abort) => {
    const request = settings.get(templateKey(templateId));
    request.onsuccess = () => {
      if (!checkWriteContext(context, abort)) return;
      const entry = request.result?.value;
      if (!entry) { abort('La plantilla ya no existe. Elige otra plantilla.', 'TEMPLATE_NOT_FOUND'); return; }
      if (entry.template?.id !== templateId || entry.template.currentVersionId !== versionId ||
          entry.panel?.version?.id !== versionId) {
        abort('La versión elegida ya no está disponible. Vuelve a elegir una plantilla.', 'TEMPLATE_VERSION_UNAVAILABLE');
        return;
      }
      done(entry.panel);
    };
  });
}
