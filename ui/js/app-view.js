// Vista de una app Android: video de su pantalla virtual, toques, teclado y
// gestos. La usan el launcher (apps dentro del teléfono) y las ventanas aparte.
import { call, isDesktop } from './bridge.js';
import { iconElement } from './icons.js';
import { verticalDrag } from './ui.js';
import { VideoStream, Control, Action, Key, POINTER_FINGER, META_CTRL, META_SHIFT } from './scrcpy.js';

// Píxeles de Android por píxel CSS. 1.5 = 240 dpi: nítido sin forzar el encoder.
const SCALE = 1.5;
const align8 = (n) => Math.max(8, Math.round(n / 8) * 8);

const NAV_ICONS = {
  back: '<svg viewBox="0 0 24 24"><path d="M16 5v14L6 12z"/></svg>',
  home: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></svg>',
  recents: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>',
};

const KEYS = {
  Enter: Key.ENTER,
  Backspace: Key.DEL,
  Delete: Key.FORWARD_DEL,
  Tab: Key.TAB,
  ArrowUp: Key.DPAD_UP,
  ArrowDown: Key.DPAD_DOWN,
  ArrowLeft: Key.DPAD_LEFT,
  ArrowRight: Key.DPAD_RIGHT,
  Home: Key.MOVE_HOME,
  End: Key.MOVE_END,
  PageUp: Key.PAGE_UP,
  PageDown: Key.PAGE_DOWN,
  Escape: Key.BACK,
};
const CTRL_KEYS = { a: Key.A, c: Key.C, x: Key.X, z: Key.Z };

/**
 * Crea la vista de `app` dentro de `host`.
 * hooks: onHome, onSwitcher (gestos), onChrome(colores del borde), onThumb(dataUrl),
 *        gestureTarget (elemento que se encoge al arrastrar el indicador de inicio).
 */
export function createAppView(host, app, hooks = {}) {
  const root = document.createElement('div');
  root.className = 'app-view';
  root.innerHTML = `
    <div class="viewport"><canvas class="video"></canvas></div>
    <div class="splash"><div class="splash-icon"></div><p class="splash-text"></p></div>
    <div class="edge-back"><span class="chevron"></span></div>
    <nav class="app-nav">
      <div class="home-indicator" title="Desliza hacia arriba: inicio · mantén: multitarea"></div>
      <div class="nav-buttons">
        <button data-nav="back" title="Atrás">${NAV_ICONS.back}</button>
        <button data-nav="home" title="Inicio">${NAV_ICONS.home}</button>
        <button data-nav="recents" title="Apps recientes">${NAV_ICONS.recents}</button>
      </div>
    </nav>`;
  host.append(root);

  const q = (sel) => root.querySelector(sel);
  const viewport = q('.viewport');
  const canvas = q('.video');
  const splash = q('.splash');
  const gestureTarget = hooks.gestureTarget || root;

  let stream = null;
  let visible = true;
  let destroyed = false;
  const timers = [];

  const setSplash = (text, error = false) => {
    q('.splash-text').textContent = text;
    splash.classList.toggle('error', error);
  };
  const paintIcon = () => q('.splash-icon').replaceChildren(iconElement(app, 96));
  paintIcon();

  // ---------------------------------------------------------------- tamaño

  // Tamaño de maqueta (clientWidth), no getBoundingClientRect: durante las
  // animaciones de apertura la vista está escalada y el rect sale chico.
  function deviceSize() {
    return {
      width: align8(viewport.clientWidth * SCALE),
      height: align8(viewport.clientHeight * SCALE),
      dpi: Math.round(160 * SCALE),
    };
  }

  // El canvas ocupa exactamente el área dibujada, así las coordenadas son directas.
  function fitCanvas() {
    if (!stream?.width || !viewport.clientWidth) return;
    const scale = Math.min(viewport.clientWidth / stream.width, viewport.clientHeight / stream.height);
    canvas.style.width = `${stream.width * scale}px`;
    canvas.style.height = `${stream.height * scale}px`;
  }

  // Si cambia el tamaño (ventana, estilo iOS/Android), la pantalla de Android se adapta.
  let resizeTimer = null;
  const observer = new ResizeObserver(() => {
    if (!viewport.clientWidth) return; // vista oculta
    fitCanvas();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const { width, height } = deviceSize();
      if (stream?.width && (width !== stream.width || height !== stream.height)) stream.send(Control.resizeDisplay(width, height));
    }, 220);
  });
  observer.observe(viewport);

  // ---------------------------------------------------------------- video

  async function start() {
    setSplash('Abriendo…');
    if (!app.icon) {
      try {
        const info = await call('app_info', { package: app.package });
        if (info?.icon) {
          app.icon = info.icon;
          paintIcon();
        }
      } catch {
        // El ícono es opcional.
      }
    }
    if (!isDesktop) {
      setSplash('Vista previa: el video aparece al correr en DroidPod.');
      return;
    }
    // Esperar a que la vista tenga tamaño (puede estar entrando con animación).
    for (let i = 0; i < 40 && !viewport.clientWidth; i++) await new Promise((r) => setTimeout(r, 25));
    try {
      const { width, height, dpi } = deviceSize();
      const { url } = await call('start_stream', { package: app.package, width, height, dpi });
      if (destroyed) return;
      stream = new VideoStream(canvas, {
        onSession: () => fitCanvas(),
        onFirstFrame: () => setTimeout(() => splash.classList.add('hidden'), 150),
        onClose: () => {
          if (destroyed) return;
          splash.classList.remove('hidden');
          setSplash('Se perdió la conexión con la app. Ciérrala y ábrela de nuevo.', true);
        },
      });
      await stream.connect(url);
    } catch (error) {
      setSplash(String(error), true);
    }
  }

  // ---------------------------------------------------------------- toques y mouse

  const pointers = new Map();

  function toDevice(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * stream.width,
      y: ((e.clientY - rect.top) / rect.height) * stream.height,
    };
  }

  function sendTouch(action, e, id) {
    const { x, y } = toDevice(e);
    const pressure = action === Action.UP ? 0 : 1;
    stream.send(Control.touch(action, id, x, y, stream.width, stream.height, pressure));
  }

  function pressKey(keycode, meta = 0) {
    stream?.send(Control.keycode(Action.DOWN, keycode, 0, meta));
    stream?.send(Control.keycode(Action.UP, keycode, 0, meta));
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!stream?.width) return;
    if (e.button === 2 || e.button === 3) {
      pressKey(Key.BACK);
      return;
    }
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    const id = e.pointerType === 'touch' ? BigInt(e.pointerId) : POINTER_FINGER;
    pointers.set(e.pointerId, id);
    sendTouch(Action.DOWN, e, id);
  });

  canvas.addEventListener('pointermove', (e) => {
    const id = pointers.get(e.pointerId);
    if (id == null) return;
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of events.length ? events : [e]) sendTouch(Action.MOVE, ev, id);
  });

  const endPointer = (e) => {
    const id = pointers.get(e.pointerId);
    if (id == null) return;
    pointers.delete(e.pointerId);
    sendTouch(Action.UP, e, id);
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  // Rueda del mouse: Android ignora los eventos de scroll en pantallas virtuales,
  // así que la rueda se convierte en un arrastre con un dedo virtual.
  const WHEEL_POINTER = -3n;
  let wheel = null;
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!stream?.width) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 40 : 1;
      const rect = canvas.getBoundingClientRect();
      const toPx = stream.width / rect.width;
      if (!wheel) {
        const { x, y } = toDevice(e);
        wheel = { x, y, timer: null };
        stream.send(Control.touch(Action.DOWN, WHEEL_POINTER, x, y, stream.width, stream.height, 1));
      }
      // Mantener el dedo dentro de la pantalla para que Android no corte el gesto.
      wheel.x = Math.max(1, Math.min(stream.width - 1, wheel.x - e.deltaX * unit * toPx));
      wheel.y = Math.max(1, Math.min(stream.height - 1, wheel.y - e.deltaY * unit * toPx));
      stream.send(Control.touch(Action.MOVE, WHEEL_POINTER, wheel.x, wheel.y, stream.width, stream.height, 1));
      clearTimeout(wheel.timer);
      wheel.timer = setTimeout(() => {
        stream.send(Control.touch(Action.UP, WHEEL_POINTER, wheel.x, wheel.y, stream.width, stream.height, 0));
        wheel = null;
      }, 140);
    },
    { passive: false },
  );

  // ---------------------------------------------------------------- teclado

  // Texto que Android no puede inyectar directo: se copia al portapapeles de
  // Android y se pega con Ctrl+V (más apps lo aceptan que la tecla PASTE).
  function pasteText(text) {
    stream.send(Control.setClipboard(text, false));
    pressKey(Key.V, META_CTRL);
  }

  // Devuelve true si la tecla fue para la app.
  function handleKey(e) {
    if (!stream) return false;
    if (e.ctrlKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      navigator.clipboard
        .readText()
        .then((text) => text && pasteText(text))
        .catch(() => {});
      return true;
    }
    const meta = (e.ctrlKey ? META_CTRL : 0) | (e.shiftKey ? META_SHIFT : 0);
    if (KEYS[e.key]) {
      e.preventDefault();
      stream.send(Control.keycode(Action.DOWN, KEYS[e.key], e.repeat ? 1 : 0, meta));
      stream.send(Control.keycode(Action.UP, KEYS[e.key], 0, meta));
      return true;
    }
    if (e.ctrlKey && CTRL_KEYS[e.key.toLowerCase()]) {
      e.preventDefault();
      pressKey(CTRL_KEYS[e.key.toLowerCase()], META_CTRL);
      return true;
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      // Android solo inyecta texto ASCII; lo demás (ñ, tildes, emoji) va por el portapapeles.
      if (/^[\x20-\x7e]$/.test(e.key)) stream.send(Control.text(e.key));
      else pasteText(e.key);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- gestos

  // iOS: arrastrar el indicador hacia arriba va al inicio; si se mantiene, a la multitarea.
  let holdTimer = null;
  let holdIntent = false;
  verticalDrag(q('.home-indicator'), {
    onMove: (dy) => {
      const up = Math.min(0, dy);
      gestureTarget.style.transition = 'none';
      gestureTarget.style.transform = `translateY(${up * 0.35}px) scale(${Math.max(0.7, 1 + up / 900)})`;
      gestureTarget.style.borderRadius = `${Math.min(70, 44 - up / 6)}px`;
      clearTimeout(holdTimer);
      if (up < -70) holdTimer = setTimeout(() => (holdIntent = true), 300);
      else holdIntent = false;
    },
    onEnd: (dy) => {
      clearTimeout(holdTimer);
      const fromGesture = dy < -60;
      if (!fromGesture) {
        gestureTarget.style.transition = '';
        gestureTarget.style.transform = '';
        gestureTarget.style.borderRadius = '';
      }
      if (fromGesture) {
        sendThumb();
        if (holdIntent) hooks.onSwitcher?.({ fromGesture });
        else hooks.onHome?.({ fromGesture });
      }
      holdIntent = false;
    },
  });

  // Android: barra de navegación de tres botones.
  for (const button of root.querySelectorAll('[data-nav]')) {
    button.addEventListener('click', () => {
      const nav = button.dataset.nav;
      if (nav === 'back') pressKey(Key.BACK);
      if (nav === 'home') sendThumb(), hooks.onHome?.({});
      if (nav === 'recents') sendThumb(), hooks.onSwitcher?.({});
    });
  }

  // Atrás: arrastrar desde el borde izquierdo hacia la derecha.
  {
    const edge = q('.edge-back');
    let startX = null;
    edge.addEventListener('pointerdown', (e) => {
      startX = e.clientX;
      edge.setPointerCapture(e.pointerId);
      edge.style.setProperty('--y', `${e.clientY - edge.getBoundingClientRect().top}px`);
    });
    edge.addEventListener('pointermove', (e) => {
      if (startX == null) return;
      const pull = Math.max(0, Math.min(70, e.clientX - startX));
      edge.style.setProperty('--pull', `${pull}px`);
      edge.classList.toggle('armed', pull > 50);
    });
    const end = () => {
      if (startX == null) return;
      if (edge.classList.contains('armed')) pressKey(Key.BACK);
      startX = null;
      edge.classList.remove('armed');
      edge.style.setProperty('--pull', '0px');
    };
    edge.addEventListener('pointerup', end);
    edge.addEventListener('pointercancel', end);
  }

  // ---------------------------------------------------------------- color del marco y miniaturas

  // La barra de estado y la de abajo toman el color del borde de la app,
  // para que el marco parezca parte de ella.
  const probe = document.createElement('canvas');
  probe.width = 8;
  probe.height = 2;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  const average = (data, row) => {
    const sum = [0, 0, 0];
    for (let i = 0; i < 8; i++) for (let c = 0; c < 3; c++) sum[c] += data[(row * 8 + i) * 4 + c];
    return sum.map((v) => Math.round(v / 8));
  };
  const luminance = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  let chrome = null;

  timers.push(
    setInterval(() => {
      if (!stream?.frames || !visible) return;
      probeCtx.drawImage(canvas, 0, 0, canvas.width, 4, 0, 0, 8, 1);
      probeCtx.drawImage(canvas, 0, canvas.height - 4, canvas.width, 4, 0, 1, 8, 1);
      const data = probeCtx.getImageData(0, 0, 8, 2).data;
      const top = average(data, 0);
      const bottom = average(data, 1);
      chrome = {
        top: `rgb(${top.join(',')})`,
        bottom: `rgb(${bottom.join(',')})`,
        status: luminance(top) > 0.6 ? '#000' : '#fff',
        indicator: luminance(bottom) > 0.6 ? 'rgba(0,0,0,0.8)' : 'rgba(255,255,255,0.85)',
      };
      root.style.setProperty('--chrome-top', chrome.top);
      root.style.setProperty('--chrome-bottom', chrome.bottom);
      root.style.setProperty('--indicator-color', chrome.indicator);
      hooks.onChrome?.(chrome);
    }, 400),
  );

  function thumbnail() {
    if (!stream?.frames) return null;
    const thumb = document.createElement('canvas');
    thumb.width = 250;
    thumb.height = Math.round((250 * canvas.height) / canvas.width);
    thumb.getContext('2d').drawImage(canvas, 0, 0, thumb.width, thumb.height);
    return thumb.toDataURL('image/jpeg', 0.7);
  }

  function sendThumb() {
    const image = thumbnail();
    if (image) hooks.onThumb?.(image);
  }

  timers.push(
    setInterval(() => {
      if (visible && document.hasFocus()) sendThumb();
    }, 4000),
  );

  start();

  return {
    root,
    app,
    handleKey,
    sendThumb,
    get chrome() {
      return chrome;
    },
    setVisible(value) {
      visible = value;
      root.hidden = !value;
      if (value) {
        gestureTarget.style.transition = '';
        gestureTarget.style.transform = '';
        gestureTarget.style.borderRadius = '';
      }
    },
    resetGesture() {
      gestureTarget.style.transition = '';
      gestureTarget.style.transform = '';
      gestureTarget.style.borderRadius = '';
    },
    async screenshot() {
      if (!stream?.frames) return null;
      root.animate([{ filter: 'brightness(2.2)' }, { filter: 'none' }], { duration: 280 });
      return call('save_screenshot', { name: app.label, data: canvas.toDataURL('image/png') });
    },
    destroy() {
      destroyed = true;
      observer.disconnect();
      timers.forEach(clearInterval);
      stream?.close();
      root.remove();
    },
  };
}
