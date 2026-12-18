// Barra de estado: hora a la izquierda, isla al centro, señal/wifi/batería a la derecha.

const SIGNAL = `<svg width="18" height="12" viewBox="0 0 18 12" aria-hidden="true">
  <rect x="0" y="8" width="3" height="4" rx="1"/><rect x="5" y="5.5" width="3" height="6.5" rx="1"/>
  <rect x="10" y="3" width="3" height="9" rx="1"/><rect x="15" y="0" width="3" height="12" rx="1"/></svg>`;

const WIFI = `<svg width="17" height="12" viewBox="0 0 17 12" aria-hidden="true">
  <path d="M8.5 2.3c2.4 0 4.6.9 6.3 2.5l1.2-1.3A10.6 10.6 0 0 0 8.5.5 10.6 10.6 0 0 0 1 3.5l1.2 1.3A8.9 8.9 0 0 1 8.5 2.3Z"/>
  <path d="M8.5 5.8c1.5 0 2.9.6 3.9 1.5l1.2-1.3a7.4 7.4 0 0 0-10.2 0l1.2 1.3c1-.9 2.4-1.5 3.9-1.5Z"/>
  <path d="M8.5 9.2c.6 0 1.2.2 1.6.6L8.5 11.5 6.9 9.8c.4-.4 1-.6 1.6-.6Z"/></svg>`;

function battery(level) {
  const width = Math.max(2, Math.round(19 * level));
  return `<svg width="27" height="13" viewBox="0 0 27 13" aria-hidden="true">
    <rect x="0.5" y="0.5" width="23" height="12" rx="3.5" fill="none" stroke="currentColor" opacity="0.4"/>
    <rect x="2.5" y="2.5" width="${width}" height="8" rx="2"/>
    <path d="M25 4.5v4c.8-.3 1.4-1.1 1.4-2s-.6-1.7-1.4-2Z" opacity="0.4"/></svg>`;
}

function clock() {
  return new Date().toLocaleTimeString('es', { hour: 'numeric', minute: '2-digit', hour12: false });
}

export function mountStatusBar(root, { island = true } = {}) {
  root.classList.add('status-bar');
  root.innerHTML = `
    <span class="time">${clock()}</span>
    ${island ? '<span class="pill"></span>' : ''}
    <span class="indicators">${SIGNAL}${WIFI}<span class="battery">${battery(1)}</span></span>`;
  const time = root.querySelector('.time');
  const batteryEl = root.querySelector('.battery');
  setInterval(() => {
    time.textContent = clock();
  }, 5000);

  // Batería real de la PC si el WebView la expone.
  if (navigator.getBattery) {
    navigator.getBattery().then((b) => {
      const paint = () => {
        batteryEl.innerHTML = battery(b.level);
      };
      paint();
      b.addEventListener('levelchange', paint);
    });
  }
}
