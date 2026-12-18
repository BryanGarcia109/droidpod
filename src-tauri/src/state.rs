//! Estado compartido de la aplicación.

use crate::adb::{Adb, Paths};
use crate::stream::{Pending, Session};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

pub struct State {
    pub paths: Paths,
    pub adb: Adb,
    pub serial: Mutex<Option<String>>,
    /// Sesiones abiertas, por paquete.
    pub sessions: Mutex<HashMap<String, Session>>,
    /// Transmisiones esperando que su ventana se conecte por WebSocket, por token.
    pub pending: Mutex<HashMap<String, Pending>>,
    pub ws_port: OnceLock<u16>,
    pub icons: Mutex<HashMap<String, Option<serde_json::Value>>>,
    /// Caché de íconos en disco: leerlos del APK tarda varios segundos por app.
    pub icons_file: std::path::PathBuf,
    pub last_focused: Mutex<Option<String>>,
    /// Últimos nombres de apps leídos: si una lectura falla, se reutilizan.
    pub labels: Mutex<HashMap<String, (String, bool)>>,
}

impl State {
    pub fn new(paths: Paths, cache_dir: std::path::PathBuf) -> State {
        let icons_file = cache_dir.join("icons.json");
        let icons = std::fs::read(&icons_file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        State {
            icons_file,
            adb: Adb { path: paths.adb.clone() },
            paths,
            serial: Mutex::new(None),
            sessions: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            ws_port: OnceLock::new(),
            icons: Mutex::new(icons),
            labels: Mutex::new(HashMap::new()),
            last_focused: Mutex::new(None),
        }
    }
}

impl State {
    pub fn save_icons(&self) {
        let icons = self.icons.lock().unwrap().clone();
        if let Some(dir) = self.icons_file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_vec(&icons) {
            let _ = std::fs::write(&self.icons_file, json);
        }
    }
}
