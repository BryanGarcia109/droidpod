// Preferencias de DroidPod: estilo visual (iOS o Android) y dónde se abren las apps.
// Se guardan en localStorage, que comparten el launcher y las ventanas de app.

const KEY = 'droidpod.prefs.v1';
const DEFAULTS = { skin: 'ios', openIn: 'phone' };

export function getPrefs() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY)) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function setPref(name, value) {
  const prefs = { ...getPrefs(), [name]: value };
  localStorage.setItem(KEY, JSON.stringify(prefs));
  if (name === 'skin') applySkin(value);
  return prefs;
}

// El estilo es una clase en <html>: todo el aspecto cambia solo con CSS.
export function applySkin(skin) {
  const root = document.documentElement;
  root.classList.toggle('skin-android', skin === 'android');
  root.classList.toggle('skin-ios', skin !== 'android');
}

applySkin(getPrefs().skin);

// Otra ventana cambió el estilo: localStorage avisa a las demás.
window.addEventListener('storage', (e) => {
  if (e.key === KEY) applySkin(getPrefs().skin);
});
