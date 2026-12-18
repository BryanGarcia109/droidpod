//! Rutas del runtime y llamadas a adb.

use std::ffi::OsStr;
use std::path::PathBuf;
use std::process::Stdio;
use tauri::{AppHandle, Manager};
use tokio::process::Command;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const IMAGE_DIR: &str = r"system-images\android-34\google_apis_playstore\x86_64";
pub const AVD_NAME: &str = "droidpod";
pub const SERVER_VERSION: &str = "5.0.1";

/// Proceso oculto (sin ventana de consola) y sin entrada estándar.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    let mut c = Command::new(program);
    c.creation_flags(CREATE_NO_WINDOW);
    c.stdin(Stdio::null());
    c.kill_on_drop(false);
    c
}

#[derive(Clone)]
pub struct Paths {
    pub sdk: PathBuf,
    pub adb: PathBuf,
    pub emulator: PathBuf,
    pub avd_home: PathBuf,
    pub server: PathBuf,
}

impl Paths {
    pub fn resolve(app: &AppHandle) -> Paths {
        let sdk = std::env::var_os("DROIDPOD_SDK")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\dev\android-sdk"));
        let home = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_default();
        let bundled = app
            .path()
            .resolve("scrcpy-server", tauri::path::BaseDirectory::Resource)
            .ok()
            .filter(|p| p.exists());
        let server = bundled.unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("scrcpy-server"));
        Paths {
            adb: sdk.join("platform-tools").join("adb.exe"),
            emulator: sdk.join("emulator").join("emulator.exe"),
            avd_home: home.join(".droidpod").join("avd"),
            server,
            sdk,
        }
    }

    pub fn sdk_ready(&self) -> bool {
        self.adb.exists() && self.emulator.exists() && self.sdk.join(IMAGE_DIR).join("system.img").exists()
    }
}

pub struct Adb {
    pub path: PathBuf,
}

impl Adb {
    pub async fn run<I, S>(&self, args: I) -> Result<String, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = command(&self.path)
            .args(args)
            .output()
            .await
            .map_err(|e| format!("no se pudo ejecutar adb: {e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout).replace("\r\n", "\n");
        if output.status.success() {
            Ok(stdout)
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr);
            Err(format!("{}{}", stdout.trim(), stderr.trim()).trim().to_string())
        }
    }

    pub async fn shell(&self, serial: &str, cmd: &str) -> Result<String, String> {
        self.run(["-s", serial, "shell", cmd]).await
    }

    /// Salida binaria sin conversión de fin de línea (exec-out).
    pub async fn exec_out(&self, serial: &str, cmd: &str) -> Result<Vec<u8>, String> {
        let output = command(&self.path)
            .args(["-s", serial, "exec-out", cmd])
            .output()
            .await
            .map_err(|e| format!("no se pudo ejecutar adb: {e}"))?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    }

    /// Serial del emulador conectado, si hay.
    pub async fn emulator_serial(&self) -> Option<String> {
        let out = self.run(["devices"]).await.ok()?;
        out.lines()
            .filter_map(|l| l.split_once('\t'))
            .find(|(serial, state)| serial.starts_with("emulator-") && *state == "device")
            .map(|(serial, _)| serial.to_string())
    }
}

/// Comillas simples para pasar un argumento al shell de Android.
pub fn quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', r"'\''"))
}
