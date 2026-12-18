// Pantalla de inicio (estilo iOS o Android): páginas de íconos, dock, biblioteca
// o cajón de apps, búsqueda, centro de control, multitarea, apps abiertas dentro
// del teléfono y arranque del runtime de Android.
import { call, on, emit, currentWindow, onFileDrop, isDesktop } from './bridge.js';
import { createAppView } from './app-view.js';
import { getPrefs, setPref } from './prefs.js';
import { iconElement } from './icons.js';
import { mountStatusBar } from './statusbar.js';
import { alertDialog, showBanner, longPress, verticalDrag } from './ui.js';

const PAGE_SIZE = 24;
const DOCK_SIZE = 4;
const LAYOUT_KEY = 'droidpod.layout.v1';
const RECENTS_KEY = 'droidpod.recents.v1';
const DOCK_DEFAULTS = ['com.google.android.dialer', 'com.android.chrome', 'com.android.vending', 'com.google.android.apps.photos'];

const $ = (id) => document.getElementById(id);
const screen = $('screen');
const pagesEl = $('pages');
const dockEl = $('dock');
const dotsEl = $('dots');
const pageNav = $('page-nav');
const spotlight = $('spotlight');
const spotlightInput = $('spotlight-input');
const switcher = $('switcher');
const controlCenter = $('control-center');
const contextEl = $('context');
const bootEl = $('boot');

let apps = [];
let layout = { pages: [], dock: [] };
let sessions = [];
let editing = false;
const thumbs = new Map();
// Apps abiertas dentro del teléfono: paquete -> vista. `active` es la que se ve.
const views = new Map();
let active = null;
const appsLayer = $('apps-layer');
const isAndroid = () => getPrefs().skin === 'android';
const byPackage = () => new Map(apps.map((a) => [a.package, a]));

// ------------------------------------------------------------------ disposición

function readJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function saveLayout() {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
}

// Ajusta la disposición guardada a las apps que existen de verdad.
function reconcileLayout() {
  const known = new Set(apps.map((a) => a.package));
  const saved = readJson(LAYOUT_KEY, null);
  layout = saved || { pages: [], dock: [] };
  layout.dock = layout.dock.filter((p) => known.has(p)).slice(0, DOCK_SIZE);
  layout.pages = layout.pages.map((page) => page.filter((p) => known.has(p)));

  if (!saved) {
    layout.dock = DOCK_DEFAULTS.filter((p) => known.has(p));
  }
  const placed = new Set([...layout.dock, ...layout.pages.flat()]);
  for (const app of apps) {
    if (placed.has(app.package)) continue;
    let page = layout.pages.find((pg) => pg.length < PAGE_SIZE);
    if (!page) {
      page = [];
      layout.pages.push(page);
    }
    page.push(app.package);
  }
  layout.pages = layout.pages.filter((pg) => pg.length);
  if (!layout.pages.length) layout.pages.push([]);
  saveLayout();
}

// Tras un arrastre, la disposición se lee del propio DOM.
function layoutFromDom() {
  layout.pages = [...pagesEl.querySelectorAll('.page:not(.library-page)')]
    .map((page) => [...page.querySelectorAll(':scope > .tile')].map((t) => t.dataset.package))
    .filter((pg) => pg.length);
  if (!layout.pages.length) layout.pages.push([]);
  layout.dock = [...dockEl.querySelectorAll(':scope > .tile')].map((t) => t.dataset.package);
  saveLayout();
}

function pushRecent(pkg) {
  const recents = readJson(RECENTS_KEY, []).filter((p) => p !== pkg);
  recents.unshift(pkg);
  localStorage.setItem(RECENTS_KEY, JSON.stringify(recents.slice(0, 8)));
}

// ------------------------------------------------------------------ íconos

function tile(app, { size, compact } = {}) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.package = app.package;
  el.append(iconElement(app, size));
  if (!compact) {
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = app.label;
    el.append(label);
  }
  if (sessions.some((s) => s.package === app.package)) el.classList.add('running');

  if (!app.system && !compact) {
    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.title = 'Eliminar app';
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      uninstall(app);
    });
    el.append(remove);
  }

  el.addEventListener('click', () => {
    if (!editing) openApp(app, el);
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!editing) showContext(app, el);
  });
  longPress(el, () => {
    if (!editing) showContext(app, el);
  });
  el.addEventListener('pointerdown', (e) => startDrag(e, el));
  return el;
}

function render() {
  const apps_ = byPackage();
  const scroll = pagesEl.scrollLeft;
  pagesEl.replaceChildren();
  for (const page of layout.pages) {
    const pageEl = document.createElement('div');
    pageEl.className = 'page';
    for (const pkg of page) {
      const app = apps_.get(pkg);
      if (app) pageEl.append(tile(app));
    }
    pagesEl.append(pageEl);
  }
  pagesEl.append(renderLibrary());
  pagesEl.scrollLeft = scroll;

  dockEl.replaceChildren();
  for (const pkg of layout.dock) {
    const app = apps_.get(pkg);
    if (app) dockEl.append(tile(app));
  }
  renderDots();
}

function renderLibrary() {
  const page = document.createElement('div');
  page.className = 'page library-page';
  const search = document.createElement('input');
  search.className = 'lib-search';
  search.placeholder = 'Biblioteca de apps';
  search.spellcheck = false;
  const folders = document.createElement('div');
  folders.className = 'lib-folders';
  const list = document.createElement('div');
  list.className = 'lib-list';

  const apps_ = byPackage();
  const recents = readJson(RECENTS_KEY, []).map((p) => apps_.get(p)).filter(Boolean);
  const groups = [
    ['Recientes', recents],
    ['Tus apps', apps.filter((a) => !a.system)],
    ['Sistema', apps.filter((a) => a.system)],
    ['Google', apps.filter((a) => a.package.startsWith('com.google.') || a.package === 'com.android.vending')],
  ];
  for (const [name, items] of groups) {
    if (!items.length) continue;
    const folder = document.createElement('div');
    folder.className = 'lib-folder';
    const box = document.createElement('div');
    box.className = 'box';
    for (const app of items.slice(0, 4)) box.append(tile(app, { size: 52, compact: true }));
    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = name;
    folder.append(box, label);
    folders.append(folder);
  }

  const paintList = (query) => {
    list.replaceChildren();
    const sorted = [...apps].sort((a, b) => a.label.localeCompare(b.label, 'es'));
    for (const app of sorted.filter((a) => matches(a, query))) {
      const row = document.createElement('button');
      row.append(iconElement(app, 34));
      row.append(document.createTextNode(app.label));
      row.addEventListener('click', () => openApp(app, null));
      list.append(row);
    }
    folders.hidden = Boolean(query);
  };
  search.addEventListener('input', () => paintList(search.value));
  search.addEventListener('keydown', (e) => e.stopPropagation());
  paintList('');
  page.append(search, folders, list);
  return page;
}

// En Android no hay Biblioteca de apps: su lugar lo ocupa el cajón de apps.
const pageCount = () => layout.pages.length + (isAndroid() ? 0 : 1);

function renderDots() {
  dotsEl.replaceChildren();
  const total = layout.pages.length + 1;
  for (let i = 0; i < total; i++) {
    const dot = document.createElement('span');
    if (i === total - 1) dot.classList.add('library');
    dot.addEventListener('click', () => goToPage(i));
    dotsEl.append(dot);
  }
  updateDots();
}

function currentPage() {
  return Math.round(pagesEl.scrollLeft / Math.max(1, pagesEl.clientWidth));
}

function updateDots() {
  const index = currentPage();
  [...dotsEl.children].forEach((d, i) => d.classList.toggle('active', i === index));
}

function goToPage(index) {
  const total = pageCount();
  const target = Math.max(0, Math.min(total - 1, index));
  pagesEl.scrollTo({ left: target * pagesEl.clientWidth, behavior: 'smooth' });
}

// ------------------------------------------------------------------ paginado

let navTimer = null;
pagesEl.addEventListener('scroll', () => {
  pageNav.classList.add('scrolling');
  updateDots();
  clearTimeout(navTimer);
  navTimer = setTimeout(() => pageNav.classList.remove('scrolling'), 900);
});

// Rueda del mouse: una página por gesto.
let wheelAccum = 0;
let wheelLock = false;
pagesEl.addEventListener(
  'wheel',
  (e) => {
    if (e.target.closest('.library-page')) return;
    e.preventDefault();
    if (wheelLock) return;
    wheelAccum += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(wheelAccum) > 40) {
      goToPage(currentPage() + Math.sign(wheelAccum));
      wheelAccum = 0;
      wheelLock = true;
      setTimeout(() => (wheelLock = false), 450);
    }
  },
  { passive: false },
);

// Arrastre con mouse: horizontal cambia de página, hacia abajo abre la búsqueda.
let pan = null;
pagesEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || editing || e.pointerType === 'touch') return;
  if (e.target.closest('input, .lib-list')) return;
  pan = { x: e.clientX, y: e.clientY, left: pagesEl.scrollLeft, moved: false, axis: null, id: e.pointerId };
});
pagesEl.addEventListener('pointermove', (e) => {
  if (!pan || dragState) return;
  const dx = e.clientX - pan.x;
  const dy = e.clientY - pan.y;
  if (!pan.axis && Math.hypot(dx, dy) > 8) {
    pan.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    pan.moved = true;
    pagesEl.setPointerCapture(pan.id);
    if (pan.axis === 'x') pagesEl.style.scrollSnapType = 'none';
  }
  if (pan.axis === 'x') pagesEl.scrollLeft = pan.left - dx;
  if (pan.axis === 'y' && dy > 0 && !isAndroid()) {
    $('springboard').style.transform = `translateY(${Math.min(dy, 90) * 0.5}px)`;
  }
});
const endPan = (e) => {
  if (!pan) return;
  const dx = e.clientX - pan.x;
  const dy = e.clientY - pan.y;
  if (pan.axis === 'x') {
    pagesEl.style.scrollSnapType = '';
    const start = Math.round(pan.left / pagesEl.clientWidth);
    goToPage(Math.abs(dx) > 50 ? start - Math.sign(dx) : start);
  }
  if (pan.axis === 'y') {
    $('springboard').style.transform = '';
    // iOS: hacia abajo, búsqueda. Android: hacia abajo, ajustes rápidos; hacia arriba, cajón de apps.
    if (dy > 70) isAndroid() ? openControlCenter() : openSpotlight();
    if (dy < -70 && isAndroid()) openDrawer();
  }
  if (pan.moved) {
    // Un arrastre no es un clic sobre el ícono.
    pagesEl.addEventListener('click', (ev) => ev.stopPropagation(), { capture: true, once: true });
  }
  pan = null;
};
pagesEl.addEventListener('pointerup', endPan);
pagesEl.addEventListener('pointercancel', endPan);

// ------------------------------------------------------------------ edición

function setEditing(value) {
  editing = value;
  screen.classList.toggle('editing', value);
}

$('done').addEventListener('click', () => setEditing(false));

// Mueve elementos con animación FLIP para que los íconos "se acomoden".
function flip(mutate) {
  const items = [...screen.querySelectorAll('.pages .tile, .dock .tile')];
  const before = new Map(items.map((i) => [i, i.getBoundingClientRect()]));
  mutate();
  for (const item of items) {
    const a = before.get(item);
    const b = item.getBoundingClientRect();
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    if (dx || dy) {
      item.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: 320,
        easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
      });
    }
  }
}

let dragState = null;
function startDrag(e, el) {
  if (!editing || e.button !== 0 || e.target.closest('.remove')) return;
  if (el.closest('.library-page')) return;
  e.preventDefault();
  const rect = screen.getBoundingClientRect();
  const ghost = el.querySelector('.app-icon').cloneNode(true);
  ghost.classList.add('drag-ghost');
  screen.append(ghost);
  el.classList.add('dragging');
  el.setPointerCapture(e.pointerId);
  dragState = { el, ghost, rect, lastTarget: null, hoverSince: 0, edgeSince: 0 };
  moveGhost(e);

  const onMove = (ev) => {
    moveGhost(ev);
    const target = document.elementFromPoint(ev.clientX, ev.clientY);
    const overTile = target?.closest('.pages .tile, .dock .tile');
    const overDock = target?.closest('.dock');
    const overPage = target?.closest('.page:not(.library-page)');
    dockEl.classList.toggle('drop-target', Boolean(overDock) && !dockEl.contains(el) && dockEl.children.length < DOCK_SIZE);

    if (overTile && overTile !== el) {
      if (dragState.lastTarget !== overTile) {
        dragState.lastTarget = overTile;
        dragState.hoverSince = performance.now();
      } else if (performance.now() - dragState.hoverSince > 120) {
        const container = overTile.parentElement;
        const full = container === dockEl ? DOCK_SIZE : PAGE_SIZE;
        if (container.contains(el) || container.children.length < full) {
          const after = [...container.children].indexOf(overTile) > [...container.children].indexOf(el) && container.contains(el);
          flip(() => overTile.insertAdjacentElement(after ? 'afterend' : 'beforebegin', el));
        }
        dragState.lastTarget = null;
      }
    } else if (overDock && !dockEl.contains(el) && dockEl.children.length < DOCK_SIZE && !overTile) {
      flip(() => dockEl.append(el));
    } else if (overPage && !overTile && !overPage.contains(el) && overPage.children.length < PAGE_SIZE) {
      flip(() => overPage.append(el));
    }

    // Cerca del borde: pasar de página tras una breve espera.
    const x = ev.clientX - rect.left;
    const nearEdge = x < 24 ? -1 : x > rect.width - 24 ? 1 : 0;
    if (nearEdge) {
      if (!dragState.edgeSince) dragState.edgeSince = performance.now();
      if (performance.now() - dragState.edgeSince > 600) {
        const next = currentPage() + nearEdge;
        if (next >= layout.pages.length && nearEdge > 0) {
          // Página nueva al final, como en iOS.
          const page = document.createElement('div');
          page.className = 'page';
          pagesEl.insertBefore(page, pagesEl.querySelector('.library-page'));
        }
        goToPage(Math.min(next, pagesEl.querySelectorAll('.page:not(.library-page)').length - 1));
        dragState.edgeSince = performance.now() + 400;
      }
    } else {
      dragState.edgeSince = 0;
    }
  };
  const onUp = () => {
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    dockEl.classList.remove('drop-target');
    const target = el.querySelector('.app-icon').getBoundingClientRect();
    ghost.animate(
      [
        { left: ghost.style.left, top: ghost.style.top, transform: ghost.style.transform || 'translate(-50%, -50%) scale(1.15)' },
        {
          left: `${target.left - rect.left + target.width / 2}px`,
          top: `${target.top - rect.top + target.height / 2}px`,
          transform: 'translate(-50%, -50%) scale(1)',
        },
      ],
      { duration: 260, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' },
    ).onfinish = () => {
      ghost.remove();
      el.classList.remove('dragging');
    };
    dragState = null;
    layoutFromDom();
    renderDots();
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
}

function moveGhost(e) {
  const { ghost, rect } = dragState;
  ghost.style.left = `${e.clientX - rect.left}px`;
  ghost.style.top = `${e.clientY - rect.top}px`;
}

// ------------------------------------------------------------------ menú contextual

const MENU_ICONS = {
  open: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/></svg>',
  window: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 9h18"/></svg>',
  phone: '<svg viewBox="0 0 24 24"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>',
  dock: '<svg viewBox="0 0 24 24"><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M12 4v7M9 8l3 3 3-3"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
};

function showContext(app, el) {
  const menu = $('context-menu');
  menu.replaceChildren();
  contextEl.querySelector('.lifted')?.remove();

  const rect = screen.getBoundingClientRect();
  const iconRect = el.querySelector('.app-icon').getBoundingClientRect();
  const lifted = iconElement(app, iconRect.width);
  lifted.classList.add('lifted');
  lifted.style.left = `${iconRect.left - rect.left}px`;
  lifted.style.top = `${iconRect.top - rect.top}px`;
  contextEl.append(lifted);

  const inDock = layout.dock.includes(app.package);
  const running = sessions.some((s) => s.package === app.package);
  const items = [
    ['Abrir', 'open', () => openApp(app, el)],
    getPrefs().openIn === 'window'
      ? ['Abrir dentro del teléfono', 'phone', () => openApp(app, el, { windowed: false })]
      : ['Abrir en ventana aparte', 'window', () => openApp(app, el, { windowed: true })],
    inDock
      ? ['Quitar del Dock', 'dock', () => moveToDock(app.package, false)]
      : layout.dock.length < DOCK_SIZE && ['Añadir al Dock', 'dock', () => moveToDock(app.package, true)],
    running && ['Cerrar app', 'stop', () => closeAppEverywhere(app.package)],
    ['Editar pantalla de inicio', 'edit', () => setEditing(true)],
    !app.system && ['Eliminar app', 'remove', () => uninstall(app), true],
  ].filter(Boolean);

  for (const [label, icon, action, destructive] of items) {
    const button = document.createElement('button');
    if (destructive) button.classList.add('destructive');
    button.innerHTML = `<span></span>${MENU_ICONS[icon]}`;
    button.firstChild.textContent = label;
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      closeContext();
      action();
    });
    menu.append(button);
  }

  const below = iconRect.bottom - rect.top + 14;
  const menuHeight = items.length * 44;
  const top = below + menuHeight < rect.height - 20 ? below : iconRect.top - rect.top - menuHeight - 14;
  const left = Math.min(Math.max(12, iconRect.left - rect.left), rect.width - 242);
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  menu.style.transformOrigin = top > below - 1 ? 'top left' : 'bottom left';
  contextEl.classList.add('open');
}

function closeContext() {
  contextEl.classList.remove('open');
}

contextEl.addEventListener('click', (e) => {
  if (!e.target.closest('.menu')) closeContext();
});

function moveToDock(pkg, toDock) {
  layout.pages = layout.pages.map((pg) => pg.filter((p) => p !== pkg));
  layout.dock = layout.dock.filter((p) => p !== pkg);
  if (toDock) {
    layout.dock.push(pkg);
  } else {
    let page = layout.pages.find((pg) => pg.length < PAGE_SIZE);
    if (!page) layout.pages.push((page = []));
    page.push(pkg);
  }
  layout.pages = layout.pages.filter((pg) => pg.length);
  saveLayout();
  render();
}

// ------------------------------------------------------------------ acciones sobre apps

// Abre una app dentro del teléfono o en su propia ventana, según los ajustes
// (o lo que se pida desde el menú contextual).
async function openApp(app, el, { windowed = getPrefs().openIn === 'window' } = {}) {
  closeSpotlight();
  closeDrawer();
  if (el?.classList.contains('launching')) return;
  pushRecent(app.package);
  const session = sessions.find((s) => s.package === app.package);

  // Ya abierta: se trae al frente donde esté, salvo que se pida moverla.
  if (session && session.windowed !== windowed) {
    await call('close_app', { package: app.package });
    dropView(app.package);
  } else if (session?.windowed) {
    return call('focus_app', { package: app.package });
  } else if (views.has(app.package)) {
    return showView(views.get(app.package), el);
  }

  if (windowed) el?.classList.add('launching');
  try {
    await call('open_app', { package: app.package, label: app.label, icon: app.icon, windowed });
    if (!windowed) showView(mountView(app), el);
  } catch (error) {
    showBanner(screen, { app, title: `No se pudo abrir ${app.label}`, text: String(error) });
  } finally {
    setTimeout(() => el?.classList.remove('launching'), 600);
  }
}

// ------------------------------------------------------------------ apps dentro del teléfono

function mountView(app) {
  const view = createAppView(appsLayer, { ...app }, {
    onHome: ({ fromGesture } = {}) => hideView(view, { fromGesture }),
    onSwitcher: async ({ fromGesture } = {}) => {
      await hideView(view, { fromGesture, toSwitcher: true });
      openSwitcher();
    },
    onThumb: (image) => thumbs.set(app.package, image),
    onChrome: (c) => {
      if (active === view) applyChrome(c);
    },
  });
  view.setVisible(false);
  views.set(app.package, view);
  return view;
}

function dropView(pkg) {
  const view = views.get(pkg);
  if (!view) return;
  if (active === view) {
    active = null;
    screen.classList.remove('in-app');
    applyChrome(null);
  }
  view.destroy();
  views.delete(pkg);
}

// La barra de estado del teléfono toma el color de la app abierta.
function applyChrome(c) {
  screen.style.setProperty('--status-color', c?.status || '');
  if (!c) screen.style.removeProperty('--status-color');
}

// Rectángulo del ícono de una app en la pantalla de inicio (si se ve).
function iconRect(pkg, el) {
  const icon =
    el?.querySelector('.app-icon') ||
    [...screen.querySelectorAll(`.pages .tile[data-package="${CSS.escape(pkg)}"] .app-icon, .dock .tile[data-package="${CSS.escape(pkg)}"] .app-icon`)].find(
      (i) => {
        const r = i.getBoundingClientRect();
        const s = screen.getBoundingClientRect();
        return r.width && r.left >= s.left && r.right <= s.right;
      },
    );
  return icon?.getBoundingClientRect();
}

// Transformación que lleva la pantalla completa al tamaño y lugar del ícono.
function zoomTo(rect) {
  const s = screen.getBoundingClientRect();
  if (!rect) return `translate(0px, ${s.height * 0.25}px) scale(0.3)`;
  const scale = rect.width / s.width;
  const dx = rect.left + rect.width / 2 - (s.left + s.width / 2);
  const dy = rect.top + rect.height / 2 - (s.top + s.height / 2);
  return `translate(${dx}px, ${dy}px) scale(${scale})`;
}

const SPRING = 'cubic-bezier(0.32, 0.72, 0, 1)';

async function showView(view, el) {
  closeSwitcher();
  closeControlCenter();
  if (active && active !== view) {
    active.setVisible(false);
    active.root.classList.remove('front');
  }
  active = view;
  view.setVisible(true);
  view.root.classList.add('front');
  screen.classList.add('in-app');
  applyChrome(view.chrome);
  call('focus_app', { package: view.app.package }).catch(() => {});
  const radius = getComputedStyle(screen).borderRadius;
  await view.root.animate(
    [
      { transform: zoomTo(iconRect(view.app.package, el)), borderRadius: '30%', opacity: 0.2 },
      { opacity: 1, offset: 0.25 },
      { transform: 'none', borderRadius: radius, opacity: 1 },
    ],
    { duration: isAndroid() ? 380 : 520, easing: SPRING },
  ).finished;
}

async function hideView(view, { toSwitcher = false } = {}) {
  if (active !== view) return;
  view.sendThumb();
  active = null;
  screen.classList.remove('in-app');
  applyChrome(null);
  // Si venía de un gesto, la animación parte de donde quedó el dedo.
  const from = getComputedStyle(view.root).transform;
  view.resetGesture();
  const to = toSwitcher ? 'translateY(-4%) scale(0.62)' : zoomTo(iconRect(view.app.package));
  await view.root.animate(
    [
      { transform: from === 'none' ? 'none' : from, opacity: 1 },
      { transform: to, borderRadius: '30%', opacity: toSwitcher ? 0 : 0.15 },
    ],
    { duration: toSwitcher ? 300 : isAndroid() ? 320 : 450, easing: SPRING },
  ).finished;
  if (active !== view) {
    view.setVisible(false);
    view.root.classList.remove('front');
  }
}

async function closeAppEverywhere(pkg) {
  const view = views.get(pkg);
  if (view && active === view) await hideView(view);
  await call('close_app', { package: pkg });
  dropView(pkg);
}

async function uninstall(app) {
  closeContext();
  const choice = await alertDialog(screen, {
    title: `¿Eliminar "${app.label}"?`,
    message: 'Al eliminar esta app también se eliminarán sus datos.',
    actions: [
      { label: 'Cancelar', value: false },
      { label: 'Eliminar', value: true, destructive: true },
    ],
  });
  if (!choice) return;
  const el = screen.querySelector(`.pages .tile[data-package="${CSS.escape(app.package)}"], .dock .tile[data-package="${CSS.escape(app.package)}"]`);
  if (el) {
    await el.animate([{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(0.2)', opacity: 0 }], {
      duration: 260,
      easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
      fill: 'forwards',
    }).finished;
  }
  try {
    await call('uninstall_app', { package: app.package });
    apps = apps.filter((a) => a.package !== app.package);
    flip(() => {
      el?.remove();
    });
    layoutFromDom();
    render();
  } catch (error) {
    showBanner(screen, { app, title: 'No se pudo eliminar', text: String(error) });
    render();
  }
}

async function installApk(path) {
  const name = path.split(/[\\/]/).pop();
  if (!/\.(apk|apks|xapk)$/i.test(name)) {
    showBanner(screen, { title: 'Archivo no compatible', text: `${name} no es un APK` });
    return;
  }
  // Ícono provisional con progreso, en la última página con espacio.
  const placeholder = tile({ label: name.replace(/\.\w+$/, ''), package: 'installing:' + name, system: true });
  placeholder.classList.add('installing');
  const progress = document.createElement('div');
  progress.className = 'progress';
  placeholder.append(progress);
  placeholder.querySelector('.label').textContent = 'Instalando…';
  const pages = pagesEl.querySelectorAll('.page:not(.library-page)');
  const last = pages[pages.length - 1];
  last.append(placeholder);
  goToPage(pages.length - 1);

  let pct = 5;
  const ticker = setInterval(() => {
    pct = Math.min(92, pct + (95 - pct) * 0.08);
    progress.style.setProperty('--p', pct + '%');
  }, 200);

  try {
    const app = await call('install_apk', { path });
    clearInterval(ticker);
    progress.style.setProperty('--p', '100%');
    await new Promise((r) => setTimeout(r, 300));
    apps = await call('list_apps');
    reconcileLayout();
    render();
    showBanner(screen, { app, title: 'App instalada', text: `${app.label} ya está en tu pantalla de inicio` });
  } catch (error) {
    clearInterval(ticker);
    placeholder.remove();
    showBanner(screen, { title: `No se pudo instalar ${name}`, text: String(error), duration: 6000 });
  }
}

// ------------------------------------------------------------------ búsqueda

const normalize = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const matches = (app, query) => !query || normalize(app.label).includes(normalize(query)) || app.package.includes(query.toLowerCase());

function openSpotlight(initial = '') {
  spotlight.classList.add('open');
  spotlightInput.value = initial;
  paintSpotlight();
  setTimeout(() => spotlightInput.focus(), 30);
}

function closeSpotlight() {
  spotlight.classList.remove('open');
  spotlightInput.blur();
}

function paintSpotlight() {
  const results = $('spotlight-results');
  results.replaceChildren();
  const query = spotlightInput.value.trim();
  const found = apps.filter((a) => matches(a, query)).slice(0, 12);
  if (!found.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Sin resultados';
    results.append(empty);
    return;
  }
  found.forEach((app, i) => {
    const t = tile(app);
    if (i === 0 && query) t.classList.add('first');
    t.querySelector('.remove')?.remove();
    results.append(t);
  });
}

spotlightInput.addEventListener('input', paintSpotlight);
spotlightInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = apps.find((a) => matches(a, spotlightInput.value.trim()));
    if (first) openApp(first, null);
  }
});
spotlight.addEventListener('click', (e) => {
  if (!e.target.closest('.field, .tile')) closeSpotlight();
});
$('search-pill').addEventListener('click', () => openSpotlight());

// ------------------------------------------------------------------ cajón de apps (Android)

const drawer = $('drawer');
const drawerInput = $('drawer-input');

function paintDrawer() {
  const grid = $('drawer-grid');
  grid.replaceChildren();
  const query = drawerInput.value.trim();
  const sorted = [...apps].sort((a, b) => a.label.localeCompare(b.label, 'es')).filter((a) => matches(a, query));
  for (const app of sorted) {
    const t = tile(app);
    t.querySelector('.remove')?.remove();
    grid.append(t);
  }
  if (!sorted.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'Sin resultados';
    grid.append(empty);
  }
}

function openDrawer(initial = '', focus = false) {
  drawerInput.value = initial;
  paintDrawer();
  drawer.classList.add('open');
  drawer.scrollTop = 0;
  if (focus || initial) setTimeout(() => drawerInput.focus(), 30);
}

function closeDrawer() {
  drawer.classList.remove('open');
  drawerInput.blur();
}

drawerInput.addEventListener('input', paintDrawer);
drawerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = apps.find((a) => matches(a, drawerInput.value.trim()));
    if (first) openApp(first, null);
  }
});
drawer.addEventListener('click', (e) => {
  if (e.target === drawer) closeDrawer();
});
// Deslizar hacia abajo con el cajón arriba del todo lo cierra.
verticalDrag(drawer, {
  onEnd: (dy) => {
    if (dy > 80 && drawer.scrollTop <= 0) closeDrawer();
  },
});
$('g-search').addEventListener('click', () => openDrawer('', true));

// ------------------------------------------------------------------ ajustes de DroidPod

const prefsEl = $('prefs');

function paintPrefs() {
  const prefs = getPrefs();
  for (const group of prefsEl.querySelectorAll('[data-pref]')) {
    for (const button of group.querySelectorAll('[data-value]')) {
      button.classList.toggle('selected', prefs[group.dataset.pref] === button.dataset.value);
    }
  }
}

function openPrefs() {
  closeControlCenter();
  paintPrefs();
  prefsEl.classList.add('open');
}

function closePrefs() {
  prefsEl.classList.remove('open');
}

for (const group of prefsEl.querySelectorAll('[data-pref]')) {
  for (const button of group.querySelectorAll('[data-value]')) {
    button.addEventListener('click', () => {
      setPref(group.dataset.pref, button.dataset.value);
      paintPrefs();
      if (group.dataset.pref === 'skin') skinChanged();
    });
  }
}
prefsEl.addEventListener('click', (e) => {
  if (e.target === prefsEl) closePrefs();
});
$('prefs-close').addEventListener('click', closePrefs);

// El nuevo estilo se aplica al instante, también en las ventanas aparte.
function skinChanged() {
  emit('skin-changed', getPrefs().skin);
  paintGlance();
  render();
  if (currentPage() >= pageCount()) goToPage(pageCount() - 1);
}

function paintGlance() {
  $('glance-date').textContent = new Date().toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'short' });
}
paintGlance();
setInterval(paintGlance, 60000);

// Android: barra de navegación del launcher.
for (const button of $('launcher-nav').querySelectorAll('[data-nav]')) {
  button.addEventListener('click', () => {
    const nav = button.dataset.nav;
    if (nav === 'back') closeTopmost();
    if (nav === 'home') {
      while (closeTopmost());
      goToPage(0);
    }
    if (nav === 'recents') switcher.classList.contains('open') ? closeSwitcher() : openSwitcher();
  });
}

// ------------------------------------------------------------------ centro de control

let deviceState = {};

async function openControlCenter() {
  controlCenter.classList.add('open');
  try {
    deviceState = (await call('device_state')) || {};
  } catch {
    deviceState = {};
  }
  for (const el of controlCenter.querySelectorAll('[data-toggle]')) {
    el.classList.toggle('on', Boolean(deviceState[el.dataset.toggle]));
  }
  if (deviceState.brightness != null) setSlider('brightness', deviceState.brightness);
  if (deviceState.volume != null) setSlider('volume', deviceState.volume);
}

function closeControlCenter() {
  controlCenter.classList.remove('open');
}

function setSlider(name, value) {
  controlCenter.querySelector(`[data-slider="${name}"]`).style.setProperty('--value', `${Math.round(value * 100)}%`);
}

for (const el of controlCenter.querySelectorAll('[data-toggle]')) {
  el.addEventListener('click', async () => {
    const value = !el.classList.contains('on');
    el.classList.toggle('on', value);
    try {
      await call('device_action', { action: el.dataset.toggle, value });
    } catch (error) {
      el.classList.toggle('on', !value);
      showBanner(screen, { title: 'No se pudo cambiar', text: String(error) });
    }
  });
}

for (const el of controlCenter.querySelectorAll('[data-key]')) {
  el.addEventListener('click', () => call('device_action', { action: 'key', value: el.dataset.key }));
}

for (const slider of controlCenter.querySelectorAll('[data-slider]')) {
  let timer = null;
  const set = (e) => {
    const r = slider.getBoundingClientRect();
    // Vertical en iOS, horizontal en Android.
    const raw = r.width > r.height ? (e.clientX - r.left) / r.width : 1 - (e.clientY - r.top) / r.height;
    const value = Math.max(0, Math.min(1, raw));
    slider.style.setProperty('--value', `${Math.round(value * 100)}%`);
    clearTimeout(timer);
    timer = setTimeout(() => call('device_action', { action: slider.dataset.slider, value }), 80);
  };
  slider.addEventListener('pointerdown', (e) => {
    slider.setPointerCapture(e.pointerId);
    set(e);
    slider.onpointermove = set;
  });
  slider.addEventListener('pointerup', () => (slider.onpointermove = null));
}

controlCenter.querySelector('[data-action="screenshot"]').addEventListener('click', async () => {
  closeControlCenter();
  try {
    const path = await call('device_action', { action: 'screenshot', value: sessions[0]?.package ?? null });
    screen.animate([{ filter: 'brightness(2)' }, { filter: 'none' }], { duration: 300 });
    showBanner(screen, { title: 'Captura guardada', text: path || 'En Imágenes\\DroidPod' });
  } catch (error) {
    showBanner(screen, { title: 'No se pudo capturar', text: String(error) });
  }
});

controlCenter.querySelector('[data-action="prefs"]').addEventListener('click', openPrefs);

controlCenter.querySelector('[data-action="install"]').addEventListener('click', async () => {
  closeControlCenter();
  const path = await call('pick_apk');
  if (path) installApk(path);
});

controlCenter.querySelector('[data-action="settings"]').addEventListener('click', () => {
  closeControlCenter();
  const settings = apps.find((a) => a.package === 'com.android.settings') || { package: 'com.android.settings', label: 'Ajustes', icon: null };
  openApp(settings, null);
});

controlCenter.querySelector('[data-action="power"]').addEventListener('click', async () => {
  const choice = await alertDialog(screen, {
    title: '¿Apagar Android?',
    message: 'Se cerrarán todas las apps abiertas. El estado se guarda para el próximo arranque.',
    actions: [
      { label: 'Cancelar', value: false },
      { label: 'Apagar', value: true, destructive: true },
    ],
  });
  if (!choice) return;
  closeControlCenter();
  bootEl.classList.remove('hidden');
  setBootMessage('Apagando Android…', true);
  await call('runtime_stop');
  setBootMessage('Android está apagado.', false);
  $('boot-start').hidden = false;
  $('boot-start').textContent = 'Encender Android';
});

controlCenter.addEventListener('click', (e) => {
  if (e.target === controlCenter || e.target.classList.contains('cc-hint')) closeControlCenter();
});
verticalDrag(controlCenter, {
  onEnd: (dy) => {
    if (dy < -60) closeControlCenter();
  },
});

// ------------------------------------------------------------------ multitarea

function renderSwitcher() {
  const cards = $('cards');
  cards.replaceChildren();
  if (!sessions.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No hay apps abiertas';
    cards.append(empty);
    return;
  }
  const apps_ = byPackage();
  for (const session of sessions) {
    const app = apps_.get(session.package) || { package: session.package, label: session.label, icon: null };
    const card = document.createElement('div');
    card.className = 'card';
    const header = document.createElement('header');
    header.append(iconElement(app, 28), document.createTextNode(app.label));
    const shot = document.createElement('div');
    shot.className = 'shot';
    const thumb = thumbs.get(session.package);
    if (thumb) shot.style.backgroundImage = `url(${thumb})`;
    else shot.append(iconElement(app, 72));
    card.append(header, shot);

    let moved = false;
    verticalDrag(card, {
      onMove: (dy) => {
        moved = Math.abs(dy) > 6;
        card.style.transition = 'none';
        card.style.transform = `translateY(${Math.min(0, dy)}px)`;
        card.style.opacity = String(1 + Math.min(0, dy) / 500);
      },
      onEnd: async (dy, dx, dt) => {
        card.style.transition = '';
        const fling = dy < -40 && dt < 250;
        if (dy < -160 || fling) {
          card.style.transform = 'translateY(-120%)';
          card.style.opacity = '0';
          await closeAppEverywhere(session.package);
        } else {
          card.style.transform = '';
          card.style.opacity = '';
          if (!moved) {
            closeSwitcher();
            if (views.has(session.package)) showView(views.get(session.package));
            else call('focus_app', { package: session.package });
          }
        }
      },
    });
    cards.append(card);
  }
}

function openSwitcher() {
  renderSwitcher();
  switcher.classList.add('open');
  screen.classList.add('dimmed');
}

function closeSwitcher() {
  switcher.classList.remove('open');
  screen.classList.remove('dimmed');
}

switcher.addEventListener('click', (e) => {
  if (e.target === switcher || e.target.id === 'cards') closeSwitcher();
});
$('clear-all').addEventListener('click', async () => {
  closeSwitcher();
  for (const s of [...sessions]) await closeAppEverywhere(s.package);
});

verticalDrag($('home-indicator'), {
  onMove: (dy) => {
    if (dy < 0) $('springboard').style.transform = `scale(${1 + Math.max(dy, -200) / 1600})`;
  },
  onEnd: (dy) => {
    $('springboard').style.transform = '';
    if (switcher.classList.contains('open')) closeSwitcher();
    else if (dy < -30 || Math.abs(dy) < 4) openSwitcher();
  },
});

// Clic derecho en un hueco de la pantalla de inicio: ajustes de DroidPod.
$('springboard').addEventListener('contextmenu', (e) => {
  if (e.target.closest('.tile, input')) return;
  e.preventDefault();
  openPrefs();
});

// ------------------------------------------------------------------ teclado y gestos globales

function closeTopmost() {
  if (contextEl.classList.contains('open')) return closeContext(), true;
  if ($('prefs').classList.contains('open')) return closePrefs(), true;
  if ($('drawer').classList.contains('open')) return closeDrawer(), true;
  if (spotlight.classList.contains('open')) return closeSpotlight(), true;
  if (controlCenter.classList.contains('open')) return closeControlCenter(), true;
  if (switcher.classList.contains('open')) return closeSwitcher(), true;
  if (editing) return setEditing(false), true;
  return false;
}

const overlayOpen = () =>
  [contextEl, spotlight, controlCenter, switcher, $('drawer'), $('prefs')].some((el) => el.classList.contains('open')) ||
  Boolean(screen.querySelector('.alert.open'));

document.addEventListener('keydown', (e) => {
  if (e.target.matches?.('input')) {
    if (e.key === 'Escape') closeTopmost();
    return;
  }
  // Con una app abierta en el teléfono, el teclado es de la app (Esc = atrás).
  if (active && !overlayOpen()) {
    if (e.key === 'Tab' && e.ctrlKey) {
      e.preventDefault();
      hideView(active, { toSwitcher: true }).then(openSwitcher);
      return;
    }
    if (active.handleKey(e)) return;
  }
  if (e.key === 'Escape') {
    closeTopmost();
    return;
  }
  if (e.ctrlKey && e.key === ',') {
    e.preventDefault();
    openPrefs();
    return;
  }
  if ((e.ctrlKey && e.code === 'Space') || (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && /\S/.test(e.key))) {
    if (!bootEl.classList.contains('hidden') || overlayOpen()) return;
    e.preventDefault();
    const initial = e.key.length === 1 && !e.ctrlKey ? e.key : '';
    isAndroid() ? openDrawer(initial, true) : openSpotlight(initial);
    return;
  }
  if (e.key === 'ArrowRight') goToPage(currentPage() + 1);
  if (e.key === 'ArrowLeft') goToPage(currentPage() - 1);
  if (e.key === 'Tab' && e.ctrlKey) {
    e.preventDefault();
    switcher.classList.contains('open') ? closeSwitcher() : openSwitcher();
  }
});

// ------------------------------------------------------------------ ventana y barra de estado

mountStatusBar($('status'));
{
  const pill = screen.querySelector('.status-bar .pill');
  pill.innerHTML = `
    <button class="minimize" title="Minimizar"><svg width="10" height="10" viewBox="0 0 10 10"><rect x="1" y="4.3" width="8" height="1.4" rx=".7"/></svg></button>
    <button class="close" title="Cerrar"><svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 2l6 6M8 2 2 8" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/></svg></button>`;
  pill.querySelector('.minimize').addEventListener('click', () => currentWindow()?.minimize());
  pill.querySelector('.close').addEventListener('click', () => currentWindow()?.close());
  screen.querySelector('.status-bar .indicators').addEventListener('click', openControlCenter);
  // La zona de la hora también sirve para arrastrar la ventana.
  screen.querySelector('.status-bar .time').setAttribute('data-tauri-drag-region', '');
}

// Deslizar hacia abajo desde la esquina superior derecha: centro de control.
verticalDrag($('status'), {
  onEnd: (dy, dx, dt, e) => {
    const rect = screen.getBoundingClientRect();
    if (dy > 40 && e.clientX - rect.left > rect.width / 2) openControlCenter();
  },
});

// ------------------------------------------------------------------ instalar arrastrando

let dropTimer = null;
onFileDrop(
  (paths) => {
    $('drop-hint').classList.remove('open');
    for (const path of paths) installApk(path);
  },
  () => {
    $('drop-hint').classList.add('open');
    clearTimeout(dropTimer);
    dropTimer = setTimeout(() => $('drop-hint').classList.remove('open'), 400);
  },
);

// ------------------------------------------------------------------ eventos del backend

on('sessions-changed', (list) => {
  sessions = list || [];
  for (const pkg of [...views.keys()]) {
    if (!sessions.some((s) => s.package === pkg && !s.windowed)) dropView(pkg);
  }
  for (const t of screen.querySelectorAll('.pages .tile, .dock .tile')) {
    t.classList.toggle('running', sessions.some((s) => s.package === t.dataset.package));
  }
  if (switcher.classList.contains('open')) renderSwitcher();
});

on('app-thumb', ({ package: pkg, image }) => thumbs.set(pkg, image));

// Los íconos llegan de a uno mientras se leen de los APK.
on('app-icon', ({ package: pkg, icon }) => {
  const app = apps.find((a) => a.package === pkg);
  if (!app) return;
  app.icon = icon;
  for (const old of screen.querySelectorAll(`.tile[data-package="${CSS.escape(pkg)}"] .app-icon`)) {
    const size = old.style.getPropertyValue('--icon-size');
    const fresh = iconElement(app, size ? parseInt(size, 10) : undefined);
    fresh.animate([{ opacity: 0, transform: 'scale(0.85)' }, { opacity: 1, transform: 'none' }], { duration: 300, easing: 'ease-out' });
    old.replaceWith(fresh);
  }
});
on('show-switcher', () => openSwitcher());
on('take-screenshot', (pkg) => views.get(pkg)?.screenshot());
on('apps-changed', async () => {
  apps = await call('list_apps');
  reconcileLayout();
  render();
});
on('runtime-progress', ({ message, progress }) => setBootMessage(message, progress == null, progress));
on('install-requested', (path) => installApk(path));

// ------------------------------------------------------------------ arranque

function setBootMessage(message, waiting, progress) {
  $('boot-message').textContent = message;
  bootEl.classList.toggle('waiting', Boolean(waiting));
  if (progress != null) bootEl.style.setProperty('--progress', `${Math.round(progress * 100)}%`);
}

async function startRuntime() {
  $('boot-start').hidden = true;
  setBootMessage('Encendiendo Android…', true);
  try {
    await call('runtime_start');
    await ready();
  } catch (error) {
    setBootMessage(String(error), false);
    $('boot-start').hidden = false;
    $('boot-start').textContent = 'Reintentar';
  }
}

async function ready() {
  apps = await call('list_apps');
  sessions = (await call('list_sessions')) || [];
  // Si el launcher se recargó, las apps que vivían dentro de él ya no tienen vista.
  for (const s of sessions.filter((s) => !s.windowed)) await call('close_app', { package: s.package });
  sessions = sessions.filter((s) => s.windowed);
  reconcileLayout();
  render();
  bootEl.classList.add('hidden');
}

$('boot-start').addEventListener('click', startRuntime);

async function boot() {
  const status = await call('runtime_status');
  if (status.booted) return ready();
  if (!status.sdk) {
    setBootMessage('No encuentro el runtime de Android. En la carpeta del proyecto ejecuta: npm run fetch-runtime', false);
    return;
  }
  startRuntime();
}

boot();
if (!isDesktop) console.info('DroidPod en modo simulación (navegador).');
