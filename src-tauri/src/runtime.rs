//! Encendido y apagado del emulador de Android (sin ventana).

use crate::adb::{command, Paths, AVD_NAME, IMAGE_DIR};
use crate::state::State;
use serde::Serialize;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Serialize, Clone)]
pub struct RuntimeStatus {
    pub sdk: bool,
    pub running: bool,
    pub booted: bool,
    pub serial: Option<String>,
}

#[derive(Serialize, Clone)]
struct Progress {
    message: String,
    progress: Option<f64>,
}

fn progress(app: &AppHandle, message: &str, value: Option<f64>) {
    let _ = app.emit("runtime-progress", Progress { message: message.into(), progress: value });
}

pub async fn status(state: &State) -> RuntimeStatus {
    let sdk = state.paths.sdk_ready();
    if !sdk {
        return RuntimeStatus { sdk, running: false, booted: false, serial: None };
    }
    let serial = state.adb.emulator_serial().await;
    let booted = match &serial {
        Some(s) => state.adb.shell(s, "getprop sys.boot_completed").await.map(|o| o.trim() == "1").unwrap_or(false),
        None => false,
    };
    if booted {
        *state.serial.lock().unwrap() = serial.clone();
    }
    RuntimeStatus { sdk, running: serial.is_some(), booted, serial }
}

/// Crea el AVD de DroidPod si no existe. La RAM se ajusta a la de la PC.
fn ensure_avd(paths: &Paths) -> Result<(), String> {
    let dir = paths.avd_home.join(format!("{AVD_NAME}.avd"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("no se pudo crear el AVD: {e}"))?;
    let ini = paths.avd_home.join(format!("{AVD_NAME}.ini"));
    if !ini.exists() {
        let content = format!(
            "avd.ini.encoding=UTF-8\npath={}\npath.rel={AVD_NAME}.avd\ntarget=android-34\n",
            dir.display()
        );
        std::fs::write(&ini, content).map_err(|e| e.to_string())?;
    }
    let config = dir.join("config.ini");
    if !config.exists() {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 4);
        let content = format!(
            "AvdId={AVD_NAME}\navd.ini.displayname=DroidPod\nabi.type=x86_64\nhw.cpu.arch=x86_64\n\
             hw.cpu.ncore={cores}\nhw.ramSize=4096\nvm.heapSize=512\nimage.sysdir.1={IMAGE_DIR}\\\n\
             tag.id=google_apis_playstore\ntag.display=Google Play\nPlayStore.enabled=true\n\
             hw.lcd.width=720\nhw.lcd.height=1280\nhw.lcd.density=320\nhw.gpu.enabled=yes\nhw.gpu.mode=auto\n\
             hw.keyboard=yes\nhw.audioInput=no\nhw.camera.back=none\nhw.camera.front=none\n\
             disk.dataPartition.size=8G\nhw.initialOrientation=portrait\nfastboot.forceColdBoot=no\nshowDeviceFrame=no\n"
        );
        std::fs::write(&config, content).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub async fn start(app: &AppHandle, state: &State) -> Result<RuntimeStatus, String> {
    let current = status(state).await;
    if !current.sdk {
        return Err("No encuentro el runtime de Android. Ejecuta: npm run fetch-runtime".into());
    }
    if current.booted {
        after_boot(state, current.serial.as_deref().unwrap()).await?;
        return Ok(current);
    }

    if !current.running {
        ensure_avd(&state.paths)?;
        progress(app, "Encendiendo Android…", Some(0.05));
        let _ = state.adb.run(["start-server"]).await;
        let mut emulator = command(&state.paths.emulator);
        emulator
            .env("ANDROID_SDK_ROOT", &state.paths.sdk)
            .env("ANDROID_HOME", &state.paths.sdk)
            .env("ANDROID_AVD_HOME", &state.paths.avd_home)
            .args(["-avd", AVD_NAME, "-no-window", "-no-boot-anim", "-gpu", "auto"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        emulator.spawn().map_err(|e| format!("no se pudo iniciar el emulador: {e}"))?;
    }

    // Esperar al dispositivo y luego a que Android termine de arrancar.
    let started = Instant::now();
    let limit = Duration::from_secs(300);
    let mut serial = None;
    while started.elapsed() < limit {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let elapsed = started.elapsed().as_secs_f64();
        // Progreso estimado: un arranque en frío ronda 40 s, desde snapshot ~10 s.
        let estimate = (0.08 + elapsed / 50.0).min(0.95);
        if serial.is_none() {
            serial = state.adb.emulator_serial().await;
            progress(app, "Encendiendo Android…", Some(estimate));
            continue;
        }
        let s = serial.as_deref().unwrap();
        let done = state.adb.shell(s, "getprop sys.boot_completed").await.map(|o| o.trim() == "1").unwrap_or(false);
        if done {
            progress(app, "Preparando…", Some(0.97));
            *state.serial.lock().unwrap() = serial.clone();
            after_boot(state, s).await?;
            progress(app, "Listo", Some(1.0));
            return Ok(RuntimeStatus { sdk: true, running: true, booted: true, serial });
        }
        progress(app, "Iniciando Android…", Some(estimate));
    }
    Err("Android tardó demasiado en arrancar. Revisa que la virtualización (WHPX) esté activa.".into())
}

/// Ajustes tras el arranque: pantalla siempre activa.
async fn after_boot(state: &State, serial: &str) -> Result<(), String> {
    let _ = state
        .adb
        .shell(serial, "svc power stayon true; settings put system screen_off_timeout 2147483647; input keyevent KEYCODE_WAKEUP")
        .await;
    Ok(())
}

pub async fn stop(state: &State) {
    let saved = state.serial.lock().unwrap().take();
    let serial = match saved {
        Some(s) => Some(s),
        None => state.adb.emulator_serial().await,
    };
    if let Some(serial) = serial {
        // "emu kill" guarda el snapshot de arranque rápido antes de cerrar.
        let _ = state.adb.run(["-s", &serial, "emu", "kill"]).await;
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(30) && state.adb.emulator_serial().await.is_some() {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

/// Serial del dispositivo listo o error legible.
pub fn serial(state: &State) -> Result<String, String> {
    state.serial.lock().unwrap().clone().ok_or_else(|| "Android no está encendido".to_string())
}

