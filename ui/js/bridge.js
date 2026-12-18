// Puente entre la interfaz y el backend en Rust (Tauri).
// Si la página se abre en un navegador normal, usa datos simulados para poder
// diseñar la interfaz sin el runtime de Android.

const tauri = window.__TAURI__;
export const isDesktop = Boolean(tauri);

export async function call(command, args = {}) {
  if (isDesktop) return tauri.core.invoke(command, args);
  return mock(command, args);
}

export function on(event, handler) {
  if (isDesktop) return tauri.event.listen(event, (e) => handler(e.payload));
  mockListeners.push({ event, handler });
  return Promise.resolve(() => {});
}

export function emit(event, payload) {
  if (isDesktop) return tauri.event.emit(event, payload);
  for (const l of mockListeners) if (l.event === event) l.handler(payload);
  return Promise.resolve();
}

export function currentWindow() {
  return isDesktop ? tauri.window.getCurrentWindow() : null;
}

export function onFileDrop(handler, onHover) {
  if (isDesktop) {
    return tauri.webview.getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === 'drop') handler(e.payload.paths);
      else if (e.payload.type === 'enter' || e.payload.type === 'over') onHover?.();
    });
  }
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    onHover?.();
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    handler([...e.dataTransfer.files].map((f) => f.name));
  });
  return Promise.resolve(() => {});
}

// ----------------------------------------------------------------- simulación

const mockListeners = [];
const mockSessions = [];
let mockBooted = false;
const mockApps = [
  ['Telegram', 'org.telegram.messenger'],
  ['Spotify', 'com.spotify.music'],
  ['Duolingo', 'com.duolingo'],
  ['Netflix', 'com.netflix.mediaclient'],
  ['Waze', 'com.waze'],
  ['Notion', 'notion.id'],
  ['Pinterest', 'com.pinterest'],
  ['Calculadora', 'com.google.android.calculator'],
  ['Reloj', 'com.google.android.deskclock'],
  ['Play Store', 'com.android.vending'],
  ['Chrome', 'com.android.chrome'],
  ['Fotos', 'com.google.android.apps.photos'],
  ['Ajustes', 'com.android.settings'],
  ['Mapas', 'com.google.android.apps.maps'],
  ['YouTube', 'com.google.android.youtube'],
  ['Gmail', 'com.google.android.gm'],
  ['Archivos', 'com.google.android.documentsui'],
  ['Contactos', 'com.google.android.contacts'],
  ['Teléfono', 'com.google.android.dialer'],
  ['Calendario', 'com.google.android.calendar'],
  ['Clima', 'com.example.weather'],
  ['Notas', 'com.example.notes'],
  ['Brújula', 'com.example.compass'],
  ['Podcasts', 'com.example.podcasts'],
].map(([label, package_name]) => ({ label, package: package_name, icon: null, system: false }));

async function mock(command, args) {
  await new Promise((r) => setTimeout(r, 120));
  switch (command) {
    case 'runtime_status':
      return { sdk: true, running: mockBooted, booted: mockBooted, serial: mockBooted ? 'emulator-5554' : null };
    case 'runtime_start':
      await new Promise((r) => setTimeout(r, 2500));
      mockBooted = true;
      return { sdk: true, running: true, booted: true, serial: 'emulator-5554' };
    case 'runtime_stop':
      mockBooted = false;
      return null;
    case 'list_apps':
      return mockApps;
    case 'install_apk': {
      await new Promise((r) => setTimeout(r, 1800));
      const label = args.path.replace(/\.apk$/i, '').split(/[\\/]/).pop();
      const app = { label, package: 'com.local.' + label.toLowerCase(), icon: null, system: false };
      mockApps.push(app);
      return app;
    }
    case 'uninstall_app': {
      const i = mockApps.findIndex((a) => a.package === args.package);
      if (i >= 0) mockApps.splice(i, 1);
      return null;
    }
    case 'open_app':
      console.info('[simulación] abrir', args.package);
      if (!mockSessions.some((s) => s.package === args.package)) {
        mockSessions.push({ package: args.package, label: args.label });
      }
      setTimeout(() => emit('sessions-changed', [...mockSessions]), 50);
      return null;
    case 'close_app': {
      const i = mockSessions.findIndex((s) => s.package === args.package);
      if (i >= 0) mockSessions.splice(i, 1);
      setTimeout(() => emit('sessions-changed', [...mockSessions]), 50);
      return null;
    }
    case 'list_sessions':
      return [...mockSessions];
    case 'device_state':
      return { wifi: true, data: true, airplane: false, location: false, dark: true, rotation: false, brightness: 0.6, volume: 0.4 };
    case 'pick_apk':
      return 'C:\\Descargas\\MiJuego.apk';
    case 'device_action':
      console.info('[simulación] acción', args.action, args.value);
      return null;
    default:
      return null;
  }
}
