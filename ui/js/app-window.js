// Ventana aparte de una app: marco de teléfono con barra de estado propia y
// la vista de la app (video, toques, teclado y gestos) dentro.
import { call, on, emit, currentWindow } from './bridge.js';
import { mountStatusBar } from './statusbar.js';
import { createAppView } from './app-view.js';
import { applySkin } from './prefs.js';

// El backend inyecta los datos de la app; en el navegador se usan parámetros de URL.
const params = new URLSearchParams(location.search);
const injected = window.__DROIDPOD_APP__ || {};
const app = {
  package: injected.package || params.get('package') || 'com.example.demo',
  label: injected.label || params.get('label') || 'Demo',
  icon: null,
};
document.title = app.label;

const screen = document.getElementById('screen');

mountStatusBar(document.getElementById('status'));
{
  const pill = screen.querySelector('.status-bar .pill');
  pill.innerHTML = `
    <button class="rotate" title="Girar"><svg width="12" height="12" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v4h-4"/></svg></button>
    <button class="home" title="Inicio"><svg width="12" height="12" viewBox="0 0 24 24"><rect x="4" y="11" width="16" height="2.5" rx="1.2" fill="#fff" stroke="none"/></svg></button>
    <button class="close" title="Cerrar app"><svg width="12" height="12" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`;
  pill.querySelector('.rotate').addEventListener('click', rotate);
  pill.querySelector('.home').addEventListener('click', () => goHome());
  pill.querySelector('.close').addEventListener('click', closeApp);
  screen.querySelector('.status-bar .time').setAttribute('data-tauri-drag-region', '');
}

const view = createAppView(document.getElementById('app-host'), app, {
  gestureTarget: screen,
  onHome: () => goHome(),
  onSwitcher: () => goSwitcher(),
  onThumb: (image) => emit('app-thumb', { package: app.package, image }),
  onChrome: (c) => {
    screen.style.setProperty('--chrome-top', c.top);
    screen.style.setProperty('--chrome-bottom', c.bottom);
    screen.style.setProperty('--status-color', c.status);
  },
});

setTimeout(() => screen.classList.remove('opening'), 30);

async function rotate() {
  const win = currentWindow();
  if (!win) return;
  const size = await win.innerSize();
  const factor = await win.scaleFactor();
  const { LogicalSize } = window.__TAURI__.dpi;
  // El marco (barra de estado + barra inferior) no gira: solo se intercambia el área de la app.
  const style = getComputedStyle(document.documentElement);
  const chrome = parseFloat(style.getPropertyValue('--status-height')) + parseFloat(style.getPropertyValue('--nav-height'));
  const w = size.width / factor;
  const h = size.height / factor - chrome;
  await win.setSize(new LogicalSize(Math.round(h), Math.round(w + chrome)));
}

async function leave(command, delay) {
  view.resetGesture();
  screen.classList.add('closing');
  await new Promise((r) => setTimeout(r, delay));
  view.setVisible(false);
  await call(command, { package: app.package });
}

const goHome = () => leave('hide_app', 320);
const goSwitcher = () => leave('show_switcher', 280);

async function closeApp() {
  screen.classList.add('closing');
  await new Promise((r) => setTimeout(r, 300));
  await call('close_app', { package: app.package });
}

// Al volver a mostrarse la ventana, la app crece de nuevo.
on('app-shown', (pkg) => {
  if (pkg !== app.package) return;
  view.setVisible(true);
  screen.classList.remove('closing');
  screen.classList.add('opening');
  setTimeout(() => screen.classList.remove('opening'), 30);
});

document.addEventListener('keydown', (e) => view.handleKey(e));

// El estilo (iOS o Android) se cambia desde el launcher.
on('skin-changed', (skin) => applySkin(skin));

// Captura pedida desde el centro de control.
on('take-screenshot', (pkg) => {
  if (pkg === app.package) view.screenshot();
});
