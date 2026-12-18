# DroidPod

**Apps de Android en Windows, dentro de un teléfono virtual con aspecto de iOS o de Android.**

![DroidPod en estilo iOS y Android](docs/screenshots/portada.png)

DroidPod abre tus apps de Android (las de Google Play o cualquier `.apk`) en Windows. Se ven dentro
de un teléfono en tu escritorio, y eliges si ese teléfono parece un iPhone o un Pixel. Cada app tiene
su propia pantalla de Android: crece desde su ícono, se maneja con el mouse y el teclado, y vuelve al
inicio con un gesto, igual que en un celular. Si lo prefieres, cada app puede abrirse en su propia
ventana de Windows.

> Proyecto personal y de aprendizaje. No está afiliado a Apple ni a Google y no usa recursos de
> Apple (fuentes, íconos ni marcas): imita el estilo, no los activos.

| iOS | | Android | |
|---|---|---|---|
| ![Inicio iOS](docs/screenshots/ios-home.png) | ![Reloj dentro del teléfono](docs/screenshots/ios-clock.png) | ![Inicio Android](docs/screenshots/android-home.png) | ![Cajón de apps](docs/screenshots/android-drawer.png) |

## Qué hace

- **Apps reales**: corre Android 14 con Google Play. Puedes iniciar sesión, descargar apps de la
  tienda o arrastrar un `.apk`, `.apks` o `.xapk` sobre el teléfono para instalarlo.
- **Dos estilos, un clic**:
  - *iOS*: isla dinámica, dock, Biblioteca de apps, búsqueda, centro de control y multitarea con
    tarjetas.
  - *Android*: cámara perforada, barra de navegación (atrás, inicio, recientes), cajón de apps,
    ajustes rápidos y diálogos Material.

  El cambio es inmediato, incluso con apps abiertas.
- **Dentro del teléfono o en ventanas**: por defecto las apps se abren en la misma pantalla. En los
  ajustes (o en el menú de cada ícono) puedes abrirlas en ventanas aparte, cada una con su ícono en
  la barra de tareas.
- **Se siente como un celular**:
  - El mouse funciona como un dedo y la rueda hace scroll.
  - El teclado escribe con tildes, ñ y emoji; Ctrl+V pega.
  - Gestos: deslizar hacia arriba para ir al inicio, mantener para la multitarea, deslizar desde el
    borde izquierdo para volver.
  - El marco toma el color de la app abierta.
- **Controla el Android de verdad**: Wi-Fi, datos, modo avión, ubicación, modo oscuro, brillo,
  volumen, rotación, controles de música y capturas de pantalla (se guardan en
  `Imágenes\DroidPod`).
- **Íconos reales**: se leen de cada APK, incluidos los íconos adaptativos, y se guardan en caché.

## Cómo funciona

```
┌──────────────── DroidPod (Tauri) ─────────────────┐
│  Interfaz (HTML/CSS/JS)                           │
│   launcher, estilo iOS/Android, vista de cada app │
│        │ comandos              ▲ video H.264      │
│        ▼                       │ (WebSocket local)│
│  Backend en Rust ──────────────┘                  │
└────────┬──────────────────────────────────────────┘
         │ adb
         ▼
 Android Emulator oficial (sin ventana, acelerado con WHPX)
  └─ scrcpy-server: una pantalla virtual por app
```

1. **Runtime**: el backend arranca el Android Emulator oficial de Google con una imagen de Android 14
   (Google Play, x86_64, con traducción de apps ARM), sin su ventana. El primer arranque tarda
   unos 40 segundos; los siguientes parten de un snapshot.
2. **Una pantalla por app**: al abrir una app, el backend lanza
   [scrcpy-server](https://github.com/Genymobile/scrcpy) dentro de Android. Este crea una pantalla
   virtual del tamaño exacto del teléfono de DroidPod, abre la app ahí y transmite su imagen en H.264.
   Si cambia el tamaño (otro estilo, ventana redimensionada), la pantalla de Android también cambia.
3. **Video**: el backend separa los paquetes de video y los envía por un WebSocket local con un token
   por sesión. La interfaz los decodifica con WebCodecs (aceleración por hardware) y los dibuja en un
   `<canvas>`.
4. **Entrada**: toques, arrastres, rueda y teclas viajan de vuelta por el mismo WebSocket como mensajes
   de control de scrcpy. Android no inyecta texto que no sea ASCII: las tildes, la ñ y los emoji pasan
   por el portapapeles de Android y se pegan.
5. **Íconos**: el backend lee `AndroidManifest.xml` (formato binario AXML) y `resources.arsc` de cada
   APK con un lector propio en Rust, resuelve el ícono de mayor densidad y, si es adaptativo, sus capas
   de fondo y primer plano.

## Instalación

Solo funciona en **Windows 10 u 11 de 64 bits**. Necesitas unos **6 GB libres**: unos 4 GB para el
runtime de Android y el resto para compilar.

### 1. Activar la virtualización

El emulador necesita la "Plataforma del hipervisor de Windows" (WHPX).

1. Comprueba que la virtualización esté activa en la BIOS/UEFI (Intel VT-x o AMD-V). En el
   Administrador de tareas → Rendimiento → CPU debe decir *Virtualización: Habilitado*.
2. Abre PowerShell **como administrador**, ejecuta esto y reinicia:

   ```powershell
   Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All
   ```

### 2. Instalar las herramientas de desarrollo

En una terminal normal:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Rustlang.Rustup
winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

- **Node.js 18 o superior**: herramientas de Tauri y scripts del proyecto.
- **Rust** con el compilador MSVC: el backend. Si `rustup` pregunta, elige la opción por defecto
  (`stable-x86_64-pc-windows-msvc`).
- **Visual Studio Build Tools con C++**: el enlazador que usa Rust en Windows.
- **WebView2** ya viene con Windows 11. En Windows 10, si falta, instálalo con
  `winget install Microsoft.EdgeWebView2Runtime`.

Cierra y vuelve a abrir la terminal para que tome las rutas nuevas.

### 3. Descargar el proyecto y el runtime de Android

```powershell
git clone https://github.com/BryanGarcia109/droidpod.git
cd droidpod
npm install
npm run fetch-runtime
```

`fetch-runtime` descarga directo de los servidores de Google, sin Android Studio ni Java:

- el emulador estable;
- `platform-tools` (adb);
- la imagen de Android 14 con Google Play.

Todo queda en `C:\dev\android-sdk`. Para usar otra carpeta, define la variable `DROIDPOD_SDK` antes
de descargar y de abrir DroidPod:

```powershell
$env:DROIDPOD_SDK = "D:\android-sdk"
npm run fetch-runtime
```

### 4. Abrir DroidPod

```powershell
npm run dev
```

La primera compilación de Rust tarda unos minutos. Luego se abre el teléfono y Android se enciende
solo. La primera vez, DroidPod crea el dispositivo virtual en `%USERPROFILE%\.droidpod\avd`.

Para abrir Google Play e iniciar sesión, toca **Play Store** en el dock.

### 5. (Opcional) Crear el instalador

```powershell
npm run build
```

El instalador queda en `src-tauri\target\release\bundle\nsis\`. El runtime de Android no va dentro
del instalador: la app lo busca en `C:\dev\android-sdk` o en la carpeta de `DROIDPOD_SDK`.

### Solo la interfaz, sin Android

Para trabajar en el diseño sin compilar ni encender Android, la interfaz tiene un modo de simulación
con apps de ejemplo:

```powershell
npm run ui    # abre http://127.0.0.1:5175
```

## Uso

| Acción | Cómo |
|---|---|
| Abrir una app | Clic en su ícono |
| Ir al inicio | iOS: arrastra la barra inferior hacia arriba · Android: botón ○ |
| Multitarea | iOS: arrastra hacia arriba y mantén · Android: botón □ · `Ctrl+Tab` |
| Atrás | Arrastra desde el borde izquierdo, clic derecho, `Esc` · Android: botón ◁ |
| Buscar apps | Empieza a escribir en el inicio · iOS: desliza hacia abajo · Android: desliza hacia arriba (cajón) |
| Centro de control / ajustes rápidos | Clic en los íconos de señal y batería, o desliza hacia abajo desde arriba |
| Instalar un APK | Arrástralo sobre el teléfono, o Centro de control → Instalar |
| Opciones de una app | Mantén pulsado el ícono o haz clic derecho: abrir en ventana, Dock, cerrar, eliminar |
| Ordenar el inicio | Mantén pulsado un ícono → Editar pantalla de inicio, y arrastra |
| **Ajustes de DroidPod** | Clic derecho en un hueco del inicio, `Ctrl+,` o Centro de control → DroidPod |
| Ventana | Pasa el mouse sobre la isla (o la cámara): minimizar, cerrar, girar |

En **Ajustes de DroidPod** se elige:

- **Estilo**: iOS o Android.
- **Abrir apps**: dentro del teléfono o en ventana aparte.

Al cerrar el launcher con apps abiertas, DroidPod sigue en la bandeja del sistema. Para apagarlo del
todo, usa *Salir y apagar Android* en el ícono de la bandeja: Android guarda su estado para el próximo
arranque.

## Estructura del proyecto

```
ui/                       interfaz, sin framework ni bundler
  index.html              launcher (pantalla de inicio)
  app.html                ventana aparte de una app
  css/ios.css             tokens y piezas comunes del estilo iOS
  css/android.css         estilo Android: solo reescribe el aspecto
  css/launcher.css        launcher, centro de control, multitarea, ajustes
  css/app-view.css        vista de una app (video, barra inferior, gestos)
  js/launcher.js          pantalla de inicio, búsqueda, multitarea, apps dentro del teléfono
  js/app-view.js          vista de una app: video, toques, teclado, gestos
  js/app-window.js        ventana aparte que contiene una vista de app
  js/scrcpy.js            protocolo de scrcpy 5.x y decodificador WebCodecs
  js/prefs.js             preferencias (estilo y dónde abrir las apps)
  js/bridge.js            puente con el backend (y simulación en el navegador)
src-tauri/src/
  lib.rs                  comandos que usa la interfaz, ventanas y bandeja
  runtime.rs              dispositivo virtual, encendido y apagado del emulador
  stream.rs               servidor scrcpy por app, túnel adb y WebSocket local
  apps.rs                 lista de apps, nombres, íconos, instalar y desinstalar
  apkres.rs               lector de AndroidManifest binario y resources.arsc
  device.rs               ajustes rápidos (Wi-Fi, modo oscuro, brillo, volumen…)
  adb.rs                  rutas del SDK y llamadas a adb
scripts/
  fetch-runtime.mjs       descarga del runtime de Android
  serve-ui.mjs            servidor de la interfaz en modo simulación
```

## Problemas comunes

- **"No encuentro el runtime de Android"**: falta `npm run fetch-runtime`, o `DROIDPOD_SDK` apunta a
  otra carpeta.
- **Android no enciende o va muy lento**: revisa que la virtualización esté activa. Para comprobar la
  aceleración, ejecuta esto; debe decir que WHPX está *installed and usable*:

  ```powershell
  C:\dev\android-sdk\emulator\emulator-check.exe accel
  ```

- **Una app pide actualizarse o no abre**: ábrela en Google Play e instala la actualización. Algunas
  apps (bancos, juegos con anti-trampas) se niegan a correr en un emulador.
- **El video se congela**: cierra la app desde la multitarea y vuelve a abrirla.

## Limitaciones

- Es un emulador: corre Android completo en una máquina virtual. Usa unos 4 GB de RAM y no iguala el
  rendimiento de un teléfono real en juegos exigentes.
- El sonido sale directo del emulador, no por cada app por separado.
- Las apps que exigen un dispositivo certificado (Play Integrity estricto) pueden no funcionar.

## Tecnologías

[Tauri 2](https://tauri.app) · Rust (tokio, tokio-tungstenite) · HTML/CSS/JS sin framework ·
WebCodecs · [scrcpy](https://github.com/Genymobile/scrcpy) · Android Emulator.

## Licencias de terceros

- `src-tauri/resources/scrcpy-server` es de [scrcpy](https://github.com/Genymobile/scrcpy), con
  licencia Apache 2.0 (ver `src-tauri/resources/scrcpy-LICENSE.txt`).
- El emulador y las imágenes de Android se descargan de Google bajo sus propios términos y no se
  distribuyen con este repositorio.
- iOS es una marca de Apple Inc. y Android es una marca de Google LLC; aquí solo se nombran para
  describir el estilo visual.
