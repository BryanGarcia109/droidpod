//! Apps instaladas: lista con nombres, íconos, instalación y desinstalación.

use crate::adb::{quote, SERVER_VERSION};
use crate::apkres;
use crate::runtime;
use crate::state::State;
use base64::Engine;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone)]
pub struct AppEntry {
    pub label: String,
    pub package: String,
    /// Data URL de una imagen, u objeto {background, foreground} si es adaptativo.
    pub icon: Option<Value>,
    pub system: bool,
}

/// Paquetes con actividad de inicio (los que aparecen en un launcher).
async fn launcher_packages(state: &State, serial: &str) -> Result<Vec<String>, String> {
    let out = state
        .adb
        .shell(serial, "cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER")
        .await?;
    let mut seen = HashSet::new();
    Ok(out
        .lines()
        .map(str::trim)
        .filter(|l| l.contains('/') && !l.contains('='))
        .filter_map(|l| l.split('/').next())
        .filter(|p| seen.insert(p.to_string()))
        .map(String::from)
        .collect())
}

/// Nombres visibles de las apps, usando el listado del servidor de scrcpy.
/// Copia el servidor de scrcpy con un nombre único y devuelve su ruta en Android.
pub async fn push_server(state: &State, serial: &str, id: u32) -> Result<String, String> {
    let jar = format!("/data/local/tmp/droidpod-{id:08x}.jar");
    let local = state.paths.server.to_string_lossy().to_string();
    state
        .adb
        .run(["-s", serial, "push", local.as_str(), jar.as_str()])
        .await
        .map_err(|e| format!("no se pudo copiar el servidor de video: {e}"))?;
    Ok(jar)
}

async fn labels(state: &State, serial: &str) -> HashMap<String, (String, bool)> {
    // Cada lectura usa su propia copia del servidor (se borra al arrancar), así dos
    // lecturas a la vez no se pisan.
    let Ok(jar) = push_server(state, serial, crate::stream::random_u32()).await else {
        return state.labels.lock().unwrap().clone();
    };
    let cmd = format!("CLASSPATH={jar} app_process / com.genymobile.scrcpy.Server {SERVER_VERSION} list_apps=true log_level=info");
    let out = state.adb.shell(serial, &cmd).await.unwrap_or_default();
    let same_line = Regex::new(r"^ ([*-]) (.+?)\s{2,}(\S+)\s*$").unwrap();
    let name_only = Regex::new(r"^ ([*-]) (.+?)\s*$").unwrap();
    let package_only = Regex::new(r"^\s{20,}(\S+)\s*$").unwrap();
    let mut result = HashMap::new();
    let mut pending: Option<(String, bool)> = None;
    for line in out.lines() {
        if let Some(c) = same_line.captures(line) {
            result.insert(c[3].to_string(), (c[2].trim().to_string(), &c[1] == "*"));
            pending = None;
        } else if let Some(c) = package_only.captures(line) {
            if let Some((name, system)) = pending.take() {
                result.insert(c[1].to_string(), (name, system));
            }
        } else if let Some(c) = name_only.captures(line) {
            pending = Some((c[2].trim().to_string(), &c[1] == "*"));
        }
    }
    let mut cache = state.labels.lock().unwrap();
    if result.is_empty() {
        return cache.clone();
    }
    *cache = result.clone();
    result
}

pub async fn list(state: &State) -> Result<Vec<AppEntry>, String> {
    let serial = runtime::serial(state)?;
    let packages = launcher_packages(state, &serial).await?;
    let names = labels(state, &serial).await;
    let icons = state.icons.lock().unwrap().clone();
    let mut apps: Vec<AppEntry> = packages
        .into_iter()
        .map(|package| {
            let (label, system) = names.get(&package).cloned().unwrap_or_else(|| (fallback_label(&package), false));
            let icon = icons.get(&package).cloned().flatten();
            AppEntry { label, package, icon, system }
        })
        .collect();
    apps.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    Ok(apps)
}

fn fallback_label(package: &str) -> String {
    let last = package.rsplit('.').next().unwrap_or(package);
    let mut chars = last.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => package.to_string(),
    }
}

// ------------------------------------------------------------------ íconos

/// Densidad de una carpeta de recursos (mayor es mejor).
fn density_rank(folder: &str) -> i32 {
    for (tag, rank) in [("xxxhdpi", 6), ("xxhdpi", 5), ("xhdpi", 4), ("hdpi", 3), ("mdpi", 2), ("ldpi", 1)] {
        if folder.contains(tag) {
            return rank;
        }
    }
    0
}

/// Elige el PNG/WebP con más probabilidad de ser el ícono del launcher.
fn pick_icon(entries: &[String]) -> Option<String> {
    let re = Regex::new(r"^res/(mipmap|drawable)[^/]*/([^/]+)\.(png|webp)$").unwrap();
    entries
        .iter()
        .filter_map(|e| {
            let c = re.captures(e)?;
            let name = c[2].to_lowercase();
            let mut score = match name.as_str() {
                "ic_launcher" => 100,
                "app_icon" | "icon" | "ic_app" | "launcher_icon" => 90,
                n if n.starts_with("ic_launcher") && !n.contains("round") && !n.contains("background") && !n.contains("monochrome") => {
                    if n.contains("foreground") {
                        40
                    } else {
                        70
                    }
                }
                n if n.starts_with("ic_launcher_round") => 60,
                _ => return None,
            };
            if &c[1] == "mipmap" {
                score += 5;
            }
            Some((score * 10 + density_rank(e), e.clone()))
        })
        .max_by_key(|(score, _)| *score)
        .map(|(_, e)| e)
}

fn data_url(path: &str, bytes: &[u8]) -> String {
    let mime = if path.to_lowercase().ends_with(".webp") { "image/webp" } else { "image/png" };
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Lee un archivo de dentro del APK sin copiar el APK completo a la PC.
async fn apk_file(state: &State, serial: &str, apk: &str, entry: &str) -> Option<Vec<u8>> {
    let bytes = state.adb.exec_out(serial, &format!("unzip -p {} {}", quote(apk), quote(entry))).await.ok()?;
    (bytes.len() > 16).then_some(bytes)
}

/// Ícono resuelto como lo hace Android: android:icon del manifiesto, buscado en
/// resources.arsc. Si es adaptativo, devuelve sus dos capas.
async fn resolve_icon(state: &State, serial: &str, apk: &str) -> Option<Value> {
    let manifest = apk_file(state, serial, apk, "AndroidManifest.xml").await?;
    let arsc = apk_file(state, serial, apk, "resources.arsc").await?;
    let table = apkres::Table::parse(&arsc)?;
    for id in apkres::manifest_icon(&manifest) {
        let files = table.icon_files(id);
        if let Some(image) = files.iter().find(|f| apkres::is_image(f)) {
            let bytes = apk_file(state, serial, apk, image).await?;
            return Some(Value::String(data_url(image, &bytes)));
        }
        for xml in files.iter().filter(|f| f.ends_with(".xml")) {
            let Some(bytes) = apk_file(state, serial, apk, xml).await else { continue };
            let Some((background, foreground)) = apkres::adaptive_layers(&bytes) else { continue };
            let Some(foreground) = foreground else { continue };
            let Some(fg_file) = table.files(foreground).into_iter().find(|f| apkres::is_image(f)) else { continue };
            let fg = apk_file(state, serial, apk, &fg_file).await?;
            let bg = match background {
                Some(b) => match table.color(b) {
                    Some(color) => apkres::css_color(color),
                    None => match table.files(b).into_iter().find(|f| apkres::is_image(f)) {
                        Some(file) => match apk_file(state, serial, apk, &file).await {
                            Some(bytes) => format!("url({})", data_url(&file, &bytes)),
                            None => "#fff".into(),
                        },
                        None => "#fff".into(),
                    },
                },
                None => "#fff".into(),
            };
            return Some(json!({ "background": bg, "foreground": data_url(&fg_file, &fg) }));
        }
    }
    None
}

/// Plan B: buscar por nombre de archivo (ic_launcher…) en la lista del APK.
async fn guess_icon(state: &State, serial: &str, apk: &str) -> Option<Value> {
    let listing = state.adb.shell(serial, &format!("unzip -l {}", quote(apk))).await.ok()?;
    let entries: Vec<String> = listing.lines().filter_map(|l| l.split_whitespace().last()).map(String::from).collect();
    let entry = pick_icon(&entries)?;
    let bytes = apk_file(state, serial, apk, &entry).await?;
    Some(Value::String(data_url(&entry, &bytes)))
}

/// Ícono de una app, leído del APK dentro del dispositivo (con caché).
pub async fn icon(state: &State, package: &str) -> Option<Value> {
    if let Some(cached) = state.icons.lock().unwrap().get(package) {
        return cached.clone();
    }
    let serial = runtime::serial(state).ok()?;
    let result = async {
        let paths = state.adb.shell(&serial, &format!("pm path {}", quote(package))).await.ok()?;
        let apk = paths.lines().find_map(|l| l.strip_prefix("package:"))?.trim().to_string();
        match resolve_icon(state, &serial, &apk).await {
            Some(icon) => Some(icon),
            None => guess_icon(state, &serial, &apk).await,
        }
    }
    .await;
    state.icons.lock().unwrap().insert(package.to_string(), result.clone());
    result
}

// ------------------------------------------------------------------ instalar / desinstalar

async fn third_party(state: &State, serial: &str) -> HashSet<String> {
    state
        .adb
        .shell(serial, "pm list packages -3")
        .await
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.strip_prefix("package:"))
        .map(|p| p.trim().to_string())
        .collect()
}

/// Extrae los .apk de un paquete dividido (.apks / .xapk) a una carpeta temporal.
fn extract_splits(file: &Path) -> Result<Vec<PathBuf>, String> {
    let reader = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(reader).map_err(|e| format!("archivo dañado: {e}"))?;
    let dir = std::env::temp_dir().join(format!("droidpod-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        if !name.to_lowercase().ends_with(".apk") || name.contains("..") {
            continue;
        }
        let target = dir.join(name.replace('/', "_"));
        let mut buffer = Vec::new();
        entry.read_to_end(&mut buffer).map_err(|e| e.to_string())?;
        std::fs::write(&target, buffer).map_err(|e| e.to_string())?;
        out.push(target);
    }
    if out.is_empty() {
        return Err("el paquete no contiene ningún APK".into());
    }
    Ok(out)
}

pub async fn install(state: &State, path: &str) -> Result<AppEntry, String> {
    let serial = runtime::serial(state)?;
    let file = PathBuf::from(path);
    if !file.exists() {
        return Err(format!("no existe el archivo {path}"));
    }
    let before = third_party(state, &serial).await;
    let lower = path.to_lowercase();
    let result = if lower.ends_with(".apks") || lower.ends_with(".xapk") {
        let splits = extract_splits(&file)?;
        let mut args: Vec<String> = vec!["-s".into(), serial.clone(), "install-multiple".into(), "-r".into(), "-g".into()];
        args.extend(splits.iter().map(|p| p.to_string_lossy().to_string()));
        let r = state.adb.run(&args).await;
        if let Some(dir) = splits.first().and_then(|p| p.parent()) {
            let _ = std::fs::remove_dir_all(dir);
        }
        r
    } else {
        state.adb.run(["-s", serial.as_str(), "install", "-r", "-g", path]).await
    };
    let output = result.map_err(|e| explain_install_error(&e))?;
    if !output.contains("Success") {
        return Err(explain_install_error(&output));
    }

    let after = third_party(state, &serial).await;
    // Una reinstalación puede traer otro ícono: olvidar los de apps de terceros recién tocadas.
    {
        let mut icons = state.icons.lock().unwrap();
        for package in after.iter() {
            if !before.contains(package) || icons.get(package).map(|i| i.is_none()).unwrap_or(false) {
                icons.remove(package);
            }
        }
    }
    let package = after.difference(&before).next().cloned();
    let label_from_file = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    match package {
        Some(package) => {
            let names = labels(state, &serial).await;
            let label = names.get(&package).map(|(n, _)| n.clone()).unwrap_or(label_from_file);
            let icon = icon(state, &package).await;
            Ok(AppEntry { label, package, icon, system: false })
        }
        // Reinstalación de una app que ya estaba.
        None => Ok(AppEntry { label: label_from_file, package: String::new(), icon: None, system: false }),
    }
}

fn explain_install_error(raw: &str) -> String {
    let hints = [
        ("INSUFFICIENT_STORAGE", "No hay espacio suficiente en Android."),
        ("NO_MATCHING_ABIS", "La app no es compatible con este Android (arquitectura)."),
        ("UPDATE_INCOMPATIBLE", "Ya hay una versión con otra firma: desinstálala primero."),
        ("OLDER_SDK", "La app necesita una versión de Android más nueva."),
        ("INVALID_APK", "El archivo no es un APK válido."),
        ("VERSION_DOWNGRADE", "Ya está instalada una versión más nueva."),
        ("MISSING_SPLIT", "Faltan partes de la app: usa el .apks o .xapk completo."),
    ];
    for (code, hint) in hints {
        if raw.contains(code) {
            return hint.to_string();
        }
    }
    raw.lines().last().unwrap_or(raw).to_string()
}

pub async fn uninstall(state: &State, package: &str) -> Result<(), String> {
    let serial = runtime::serial(state)?;
    let out = state.adb.run(["-s", serial.as_str(), "uninstall", package]).await?;
    state.icons.lock().unwrap().remove(package);
    state.save_icons();
    if out.contains("Success") {
        Ok(())
    } else {
        Err(out.trim().to_string())
    }
}

