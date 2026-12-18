//! DroidPod: apps Android en Windows dentro de un teléfono virtual (o cada una
//! en su ventana), con aspecto de iOS o de Android a elección. Este archivo une los comandos que llama la
//! interfaz con los módulos del runtime, las apps y la transmisión de video.

mod adb;
mod apkres;
mod apps;
mod device;
mod runtime;
mod state;
mod stream;

use base64::Engine;
use serde::Serialize;
use serde_json::Value;
use state::State;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Clone)]
struct SessionInfo {
    package: String,
    label: String,
    /// true si la app está en su propia ventana; false si se ve dentro del launcher.
    windowed: bool,
}

fn session_info(s: &stream::Session) -> SessionInfo {
    SessionInfo { package: s.package.clone(), label: s.label.clone(), windowed: !s.window.is_empty() }
}

fn window_label(package: &str) -> String {
    let safe: String = package.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    format!("app-{safe}")
}

fn sessions_changed(app: &AppHandle) {
    let list: Vec<SessionInfo> = app
        .state::<State>()
        .sessions
        .lock()
        .unwrap()
        .values()
        .map(session_info)
        .collect();
    let _ = app.emit("sessions-changed", list);
}

fn show_launcher(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

fn app_window(app: &AppHandle, package: &str) -> Option<WebviewWindow> {
    app.get_webview_window(&window_label(package))
}

// ------------------------------------------------------------------ runtime

#[tauri::command]
async fn runtime_status(state: tauri::State<'_, State>) -> Result<runtime::RuntimeStatus> {
    Ok(runtime::status(&state).await)
}

#[tauri::command]
async fn runtime_start(app: AppHandle, state: tauri::State<'_, State>) -> Result<runtime::RuntimeStatus> {
    runtime::start(&app, &state).await
}

#[tauri::command]
async fn runtime_stop(app: AppHandle, state: tauri::State<'_, State>) -> Result<()> {
    close_all_apps(&app);
    runtime::stop(&state).await;
    Ok(())
}

// ------------------------------------------------------------------ apps

#[tauri::command]
async fn list_apps(app: AppHandle, state: tauri::State<'_, State>) -> Result<Vec<apps::AppEntry>> {
    let list = apps::list(&state).await?;
    // Los íconos se leen en segundo plano y la interfaz se refresca al terminar.
    let missing: Vec<String> = {
        let icons = state.icons.lock().unwrap();
        list.iter().filter(|a| !icons.contains_key(&a.package)).map(|a| a.package.clone()).collect()
    };
    if !missing.is_empty() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let state = app.state::<State>();
            for package in missing {
                if let Some(icon) = apps::icon(&state, &package).await {
                    let _ = app.emit("app-icon", serde_json::json!({ "package": package, "icon": icon }));
                }
            }
            state.save_icons();
        });
    }
    Ok(list)
}

#[derive(Serialize)]
struct AppInfo {
    icon: Option<Value>,
}

#[tauri::command]
async fn app_info(state: tauri::State<'_, State>, package: String) -> Result<AppInfo> {
    Ok(AppInfo { icon: apps::icon(&state, &package).await })
}

#[tauri::command]
async fn install_apk(state: tauri::State<'_, State>, path: String) -> Result<apps::AppEntry> {
    apps::install(&state, &path).await
}

#[tauri::command]
async fn uninstall_app(app: AppHandle, state: tauri::State<'_, State>, package: String) -> Result<()> {
    if let Some(window) = app_window(&app, &package) {
        let _ = window.destroy();
    }
    apps::uninstall(&state, &package).await
}

#[tauri::command]
async fn pick_apk(app: AppHandle) -> Result<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Instalar APK")
        .add_filter("Apps Android", &["apk", "apks", "xapk"])
        .pick_file(move |file| {
            let _ = tx.send(file.and_then(|f| f.into_path().ok()).map(|p| p.display().to_string()));
        });
    Ok(rx.await.unwrap_or(None))
}

// ------------------------------------------------------------------ ventanas de apps

#[tauri::command]
async fn open_app(
    app: AppHandle,
    state: tauri::State<'_, State>,
    package: String,
    label: String,
    icon: Option<Value>,
    windowed: Option<bool>,
) -> Result<()> {
    runtime::serial(&state)?;
    *state.last_focused.lock().unwrap() = Some(package.clone());

    // Dentro del teléfono: el launcher dibuja la app; aquí solo se registra la sesión.
    if !windowed.unwrap_or(false) && app_window(&app, &package).is_none() {
        state.sessions.lock().unwrap().entry(package.clone()).or_insert_with(|| stream::Session {
            package: package.clone(),
            label,
            window: String::new(),
            server: None,
            port: None,
            scid: None,
            display_id: Default::default(),
        });
        sessions_changed(&app);
        return Ok(());
    }

    if let Some(window) = app_window(&app, &package) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit("app-shown", &package);
        return Ok(());
    }

    let config = serde_json::json!({ "package": package, "label": label });
    let window_id = window_label(&package);
    let mut builder = WebviewWindowBuilder::new(&app, &window_id, WebviewUrl::App("app.html".into()))
        .title(&label)
        .inner_size(390.0, 844.0)
        .min_inner_size(260.0, 420.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(true)
        .initialization_script(&format!("window.__DROIDPOD_APP__ = {config};"));

    // Ícono real en la barra de tareas, si se pudo leer del APK.
    let icon = match icon {
        Some(i) => Some(i),
        None => apps::icon(&state, &package).await,
    };
    if let Some(png) = icon.as_ref().and_then(Value::as_str).and_then(|i| i.strip_prefix("data:image/png;base64,")) {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(png) {
            if let Ok(image) = tauri::image::Image::from_bytes(&bytes) {
                builder = builder.icon(image).map_err(|e| e.to_string())?;
            }
        }
    }
    let window = builder.build().map_err(|e| e.to_string())?;

    state.sessions.lock().unwrap().insert(
        package.clone(),
        stream::Session {
            package: package.clone(),
            label,
            window: window_id,
            server: None,
            port: None,
            scid: None,
            display_id: Default::default(),
        },
    );

    let handle = app.clone();
    let pkg = package.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            let app = handle.clone();
            let pkg = pkg.clone();
            tauri::async_runtime::spawn(async move {
                let state = app.state::<State>();
                stream::stop(&state, &pkg).await;
                state.sessions.lock().unwrap().remove(&pkg);
                sessions_changed(&app);
            });
        }
        WindowEvent::Focused(true) => {
            *handle.state::<State>().last_focused.lock().unwrap() = Some(pkg.clone());
        }
        _ => {}
    });
    sessions_changed(&app);
    Ok(())
}

#[derive(Serialize)]
struct StreamInfo {
    url: String,
}

#[tauri::command]
async fn start_stream(state: tauri::State<'_, State>, package: String, width: u32, height: u32, dpi: u32) -> Result<StreamInfo> {
    let url = stream::start(&state, &package, width, height, dpi).await?;
    Ok(StreamInfo { url })
}

#[tauri::command]
fn list_sessions(state: tauri::State<'_, State>) -> Vec<SessionInfo> {
    state
        .sessions
        .lock()
        .unwrap()
        .values()
        .map(session_info)
        .collect()
}

#[tauri::command]
fn hide_app(app: AppHandle, package: String) {
    if let Some(window) = app_window(&app, &package) {
        let _ = window.hide();
    }
    show_launcher(&app);
}

#[tauri::command]
fn show_switcher(app: AppHandle, package: String) {
    hide_app(app.clone(), package);
    let _ = app.emit_to("main", "show-switcher", ());
}

#[tauri::command]
fn focus_app(app: AppHandle, state: tauri::State<'_, State>, package: String) {
    *state.last_focused.lock().unwrap() = Some(package.clone());
    if let Some(window) = app_window(&app, &package) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit("app-shown", &package);
    }
}

#[tauri::command]
async fn close_app(app: AppHandle, state: tauri::State<'_, State>, package: String) -> Result<()> {
    if let Some(window) = app_window(&app, &package) {
        // Al destruirse la ventana se detiene su transmisión (ver open_app).
        let _ = window.destroy();
        return Ok(());
    }
    stream::stop(&state, &package).await;
    state.sessions.lock().unwrap().remove(&package);
    sessions_changed(&app);
    Ok(())
}

fn close_all_apps(app: &AppHandle) {
    let windows: Vec<String> =
        app.state::<State>().sessions.lock().unwrap().values().map(|s| s.window.clone()).filter(|w| !w.is_empty()).collect();
    for label in windows {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.destroy();
        }
    }
}

// ------------------------------------------------------------------ centro de control

#[tauri::command]
async fn device_state(state: tauri::State<'_, State>) -> Result<device::DeviceState> {
    device::read(&state).await
}

#[tauri::command]
async fn device_action(app: AppHandle, state: tauri::State<'_, State>, action: String, value: Value) -> Result<Option<String>> {
    if action == "screenshot" {
        // La captura la hace la vista de la app (launcher o ventana) con su propio video.
        let target = state.last_focused.lock().unwrap().clone().filter(|p| state.sessions.lock().unwrap().contains_key(p));
        let Some(package) = target else {
            return Err("Abre una app para capturar su pantalla".into());
        };
        let _ = app.emit("take-screenshot", &package);
        return Ok(Some("Imágenes\\DroidPod".into()));
    }
    device::act(&state, &action, &value).await
}

#[tauri::command]
fn save_screenshot(app: AppHandle, name: String, data: String) -> Result<String> {
    let png = data.strip_prefix("data:image/png;base64,").ok_or("formato de imagen inesperado")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(png).map_err(|e| e.to_string())?;
    let dir = app.path().picture_dir().map_err(|e| e.to_string())?.join("DroidPod");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let safe: String = name.chars().filter(|c| c.is_alphanumeric() || *c == ' ').collect();
    let file = dir.join(format!("{} {stamp}.png", safe.trim()));
    std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
    Ok(file.display().to_string())
}

// ------------------------------------------------------------------ arranque

fn apk_argument(args: &[String]) -> Option<String> {
    args.iter().skip(1).find(|a| {
        let l = a.to_lowercase();
        l.ends_with(".apk") || l.ends_with(".apks") || l.ends_with(".xapk")
    }).cloned()
}

async fn quit(app: AppHandle) {
    close_all_apps(&app);
    runtime::stop(&app.state::<State>()).await;
    app.exit(0);
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_launcher(app);
            if let Some(path) = apk_argument(&args) {
                let _ = app.emit_to("main", "install-requested", path);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let cache = app.path().app_cache_dir().unwrap_or_else(|_| std::env::temp_dir().join("droidpod"));
            app.manage(State::new(adb::Paths::resolve(&handle), cache));
            tauri::async_runtime::spawn(stream::serve(handle.clone()));

            // Bandeja del sistema: mostrar o salir apagando Android.
            let show = MenuItem::with_id(app, "show", "Mostrar DroidPod", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "quit", "Salir y apagar Android", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &exit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().unwrap())
                .tooltip("DroidPod")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_launcher(app),
                    "quit" => {
                        tauri::async_runtime::spawn(quit(app.clone()));
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_launcher(tray.app_handle());
                    }
                })
                .build(app)?;

            // Cerrar el launcher: si hay apps abiertas se oculta; si no, sale.
            if let Some(main) = app.get_webview_window("main") {
                let handle = handle.clone();
                main.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let state = handle.state::<State>();
                        let open = !state.sessions.lock().unwrap().is_empty();
                        if open {
                            if let Some(main) = handle.get_webview_window("main") {
                                let _ = main.hide();
                            }
                        } else {
                            tauri::async_runtime::spawn(quit(handle.clone()));
                        }
                    }
                });
            }

            let args: Vec<String> = std::env::args().collect();
            if let Some(path) = apk_argument(&args) {
                let handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    let _ = handle.emit_to("main", "install-requested", path);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            runtime_status,
            runtime_start,
            runtime_stop,
            list_apps,
            app_info,
            install_apk,
            uninstall_app,
            pick_apk,
            open_app,
            start_stream,
            list_sessions,
            hide_app,
            show_switcher,
            focus_app,
            close_app,
            device_state,
            device_action,
            save_screenshot,
        ])
        .run(tauri::generate_context!())
        .expect("no se pudo iniciar DroidPod");
}
