// Piezas de interfaz compartidas: alertas, banners y gesto de pulsación larga.
import { iconElement } from './icons.js';

export function alertDialog(root, { title, message, actions }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    const box = document.createElement('div');
    box.className = 'alert';
    box.setAttribute('role', 'alertdialog');
    box.innerHTML = `<div class="alert-body"><h3></h3><p></p></div><div class="alert-actions"></div>`;
    box.querySelector('h3').textContent = title;
    box.querySelector('p').textContent = message || '';
    const row = box.querySelector('.alert-actions');
    const close = (value) => {
      box.classList.remove('open');
      backdrop.classList.remove('open');
      document.removeEventListener('keydown', onKey, true);
      setTimeout(() => {
        box.remove();
        backdrop.remove();
      }, 250);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(null);
      }
      if (e.key === 'Enter') {
        e.stopPropagation();
        const primary = actions.find((a) => a.primary) || actions[actions.length - 1];
        close(primary.value);
      }
    };
    for (const action of actions) {
      const button = document.createElement('button');
      button.textContent = action.label;
      if (action.primary) button.classList.add('primary');
      if (action.destructive) button.classList.add('destructive');
      button.addEventListener('click', () => close(action.value));
      row.append(button);
    }
    backdrop.addEventListener('click', () => close(null));
    document.addEventListener('keydown', onKey, true);
    root.append(backdrop, box);
    requestAnimationFrame(() => {
      backdrop.classList.add('open');
      box.classList.add('open');
    });
  });
}

let bannerTimer = null;
export function showBanner(root, { app, title, text, duration = 3200 }) {
  let banner = root.querySelector(':scope > .banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'banner';
    root.append(banner);
  }
  banner.replaceChildren();
  if (app) banner.append(iconElement(app, 38));
  const body = document.createElement('div');
  const strong = document.createElement('strong');
  strong.textContent = title;
  const span = document.createElement('span');
  span.textContent = text || '';
  body.append(strong, span);
  banner.append(body);
  banner.onclick = () => banner.classList.remove('open');
  requestAnimationFrame(() => banner.classList.add('open'));
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => banner.classList.remove('open'), duration);
}

// Llama a onLongPress si el puntero se mantiene quieto `delay` ms.
export function longPress(el, onLongPress, delay = 450) {
  let timer = null;
  let start = null;
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    el.classList.remove('pressed');
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY };
    el.classList.add('pressed');
    timer = setTimeout(() => {
      timer = null;
      el.classList.remove('pressed');
      el.dataset.longPressed = '1';
      onLongPress(e);
    }, delay);
  });
  el.addEventListener('pointermove', (e) => {
    if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) cancel();
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointerleave', cancel);
  el.addEventListener('pointercancel', cancel);
  // El clic que sigue a una pulsación larga no debe abrir la app.
  el.addEventListener(
    'click',
    (e) => {
      if (el.dataset.longPressed) {
        delete el.dataset.longPressed;
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    },
    true,
  );
}

// Arrastre vertical genérico: entrega el desplazamiento y al soltar decide.
export function verticalDrag(el, { onMove, onEnd, onStart }) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const start = { x: e.clientX, y: e.clientY, t: performance.now(), dragging: false, id: e.pointerId };
    onStart?.(e);
    // Se sigue al puntero en toda la ventana: un arrastre rápido sale del
    // elemento en el primer movimiento. Sin capturar el puntero, los clics siguen igual.
    const move = (ev) => {
      if (ev.pointerId !== start.id) return;
      if (!start.dragging && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 6) start.dragging = true;
      if (start.dragging) onMove?.(ev.clientY - start.y, ev.clientX - start.x, ev);
    };
    const end = (ev) => {
      if (ev.pointerId !== start.id) return;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      if (start.dragging) {
        // Un arrastre no es un clic sobre lo que quede debajo (el clic llega justo después de soltar).
        const stopClick = (c) => c.stopPropagation();
        window.addEventListener('click', stopClick, true);
        setTimeout(() => window.removeEventListener('click', stopClick, true), 0);
      }
      onEnd?.(ev.clientY - start.y, ev.clientX - start.x, performance.now() - start.t, ev);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  });
}
