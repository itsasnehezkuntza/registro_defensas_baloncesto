const config = JSON.parse(document.getElementById('actualizacion-config').textContent);
const status = document.getElementById('actualizacion-aviso');
const message = status.querySelector('p');
const content = document.getElementById('actualizacion-contenido');
const root = new URL('./', import.meta.url);
const phase = value => { document.documentElement.dataset.actualizacion = value; };

function resourceURL(path) {
  const url = new URL(path, root);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)
    || !Object.hasOwn(config.resources, path)) throw Error('Recurso fuera del manifiesto.');
  return url;
}

async function verify([path, { integrity, mime }]) {
  try {
    const response = await fetch(resourceURL(path), { integrity, redirect: 'error', cache: 'force-cache' });
    const receivedMime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const matchesMime = receivedMime === mime
      || (mime === 'text/javascript' && receivedMime === 'application/javascript');
    if (!response.ok || !matchesMime) throw Error();
    return [path, await response.arrayBuffer()];
  } catch {
    throw Error('Recurso incompleto o alterado: ' + path);
  }
}

function install(tag, path, attributes) {
  const element = document.createElement(tag);
  Object.assign(element, attributes, { integrity: config.resources[path].integrity, crossOrigin: 'anonymous' });
  return new Promise((resolve, reject) => {
    element.addEventListener('load', resolve, { once: true });
    element.addEventListener('error', () => reject(Error('No se pudo activar ' + path)), { once: true });
    document.head.append(element);
  });
}

async function checkIntegritySupport() {
  if (!HTMLScriptElement.supports?.('importmap')
    || !('integrity' in HTMLScriptElement.prototype)
    || !('integrity' in HTMLLinkElement.prototype)
    || !('integrity' in Request.prototype)
    || !document.createElement('link').relList.supports('modulepreload')) {
    throw Error('Este navegador no admite la verificación de recursos.');
  }
  const { controls, invalid, remote, token } = config.probe;
  const map = JSON.parse(document.querySelector('script[type="importmap"]').textContent);
  for (const { url, integrity } of [...controls, invalid]) {
    if (map.integrity?.[url] !== integrity) throw Error('Faltan huellas de la sonda de integridad.');
  }

  // Los dos controles confirman que ambas huellas están permitidas por CSP.
  // La discrepancia usa los mismos bytes válidos que el primer control, con
  // otra clave de módulo y la huella del segundo. Aquí no interviene HTTP.
  for (const { url } of controls) {
    if ((await import(url)).default !== token) throw Error('Sonda de integridad incorrecta.');
  }
  const mismatched = await import(invalid.url).then(() => true, () => false);
  if (mismatched) throw Error('Este navegador no aplica la integridad a las importaciones.');

  // Las dos importaciones HTTP deben completar con huellas correctas. Un
  // fallo efectivo de red, contenido o evaluación nunca confirma la sonda.
  for (const path of remote) {
    if ((await import(new URL(path, root).href)).default !== token) throw Error('Sonda HTTP incorrecta.');
  }
}

async function activate() {
  phase('comprobando');
  const buffers = new Map(await Promise.all(Object.entries(config.resources).map(verify)));
  await checkIntegritySupport();
  const styles = config.styles.map(path => install('link', path, { rel: 'stylesheet', href: resourceURL(path) }));
  const modules = config.modules.map(path => install('link', path, { rel: 'modulepreload', href: resourceURL(path) }));
  const fonts = Object.entries(config.fonts).map(async ([path, { family, weight }]) => {
    document.fonts.add(await new FontFace(family, buffers.get(path), { weight }).load());
  });
  await Promise.all([...styles, ...modules, ...fonts]);
  const load = path => import(resourceURL(path).href);
  const configuration = await load(config.configuration);
  configuration.useVerifiedConfiguration(buffers.get(config.csv));
  phase('componentes-verificados');
  if (config.storage) {
    const app = await load(config.entry);
    const storage = await load(config.storage);
    await install('script', config.startup, { src: resourceURL(config.startup) });
    phase('abriendo');
    await storage.openDatabase();
    phase('almacenamiento-abierto');
    if (!await app.initialize()) throw Error('No se pudo activar el registro.');
    await load(config.account);
  } else {
    await load(config.entry);
  }
  content.hidden = false;
  content.inert = false;
  status.hidden = true;
  phase('activo');
}

try {
  await activate();
} catch (error) {
  const messages = {
    DB_UPGRADE_BLOCKED: 'Otra pestaña mantiene abierto el almacenamiento. Ciérrala y vuelve a intentar la actualización.',
    DB_VERSION_INCOMPATIBLE: 'Este dispositivo necesita una versión compatible de la aplicación. El intento de guardado no se ha confirmado.',
    DB_UPGRADE_FAILED: 'No se ha podido completar la actualización del almacenamiento. El intento de guardado no se ha confirmado.'
  };
  message.textContent = messages[error.code]
    ?? 'No se ha podido cargar correctamente la aplicación. Vuelve a intentarlo.';
  phase('bloqueado');
  console.error(error.message);
}
