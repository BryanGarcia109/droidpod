// Ícono de una app: el real (PNG en base64 que entrega el backend) o, si no
// hay, uno generado con un degradado estable a partir del nombre del paquete.

const PALETTES = [
  ['#ff5f6d', '#ffc371'],
  ['#2193b0', '#6dd5ed'],
  ['#8e2de2', '#4a00e0'],
  ['#11998e', '#38ef7d'],
  ['#fc4a1a', '#f7b733'],
  ['#4568dc', '#b06ab3'],
  ['#0f2027', '#2c5364'],
  ['#ee0979', '#ff6a00'],
  ['#00b09b', '#96c93d'],
  ['#5433ff', '#20bdff'],
  ['#f857a6', '#ff5858'],
  ['#232526', '#414345'],
];

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function image(src) {
  const img = document.createElement('img');
  img.src = src;
  img.alt = '';
  img.draggable = false;
  return img;
}

export function iconElement(app, size) {
  const el = document.createElement('div');
  el.className = 'app-icon';
  if (size) el.style.setProperty('--icon-size', size + 'px');
  if (typeof app.icon === 'string') {
    // Íconos antiguos con transparencia: sobre blanco, como en iOS.
    el.style.background = '#fff';
    el.append(image(app.icon));
    return el;
  }
  if (app.icon?.foreground) {
    // Ícono adaptativo de Android: fondo + primer plano de 108dp con zona segura
    // de 72dp, por eso el primer plano se dibuja al 150% y centrado.
    el.classList.add('adaptive');
    el.style.background = app.icon.background.startsWith('url(')
      ? `${app.icon.background} center / cover`
      : app.icon.background;
    el.append(image(app.icon.foreground));
    return el;
  }
  const [from, to] = PALETTES[hash(app.package) % PALETTES.length];
  el.style.background = `linear-gradient(160deg, ${from}, ${to})`;
  const glyph = document.createElement('span');
  glyph.className = 'glyph';
  glyph.textContent = (app.label || app.package).trim().charAt(0).toUpperCase();
  el.append(glyph);
  return el;
}
