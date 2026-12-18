//! Ajustes rápidos del centro de control (wifi, modo oscuro, brillo, volumen…).

use crate::runtime;
use crate::state::State;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize, Default)]
pub struct DeviceState {
    wifi: bool,
    data: bool,
    airplane: bool,
    location: bool,
    dark: bool,
    rotation: bool,
    brightness: f64,
    volume: f64,
}

/// Lee todo en una sola llamada a adb, separado por líneas.
pub async fn read(state: &State) -> Result<DeviceState, String> {
    let serial = runtime::serial(state)?;
    let script = "settings get global wifi_on; settings get global mobile_data; settings get global airplane_mode_on; \
                  settings get secure location_mode; cmd uimode night; settings get system accelerometer_rotation; \
                  settings get system screen_brightness; cmd media_session volume --stream 3 --get";
    let out = state.adb.shell(&serial, script).await?;
    let lines: Vec<&str> = out.lines().map(str::trim).collect();
    let at = |i: usize| lines.get(i).copied().unwrap_or("");
    let volume_line = lines.iter().find(|l| l.contains("volume is")).copied().unwrap_or("");
    let volume = regex::Regex::new(r"volume is (\d+) in range \[(\d+)\.\.(\d+)\]")
        .unwrap()
        .captures(volume_line)
        .map(|c| {
            let v: f64 = c[1].parse().unwrap_or(0.0);
            let max: f64 = c[3].parse().unwrap_or(15.0);
            v / max.max(1.0)
        })
        .unwrap_or(0.5);
    Ok(DeviceState {
        wifi: at(0) == "1",
        data: at(1) == "1",
        airplane: at(2) == "1",
        location: at(3) != "0" && !at(3).is_empty(),
        dark: at(4).contains("yes"),
        rotation: at(5) == "0",
        brightness: at(6).parse::<f64>().map(|b| b / 255.0).unwrap_or(0.5),
        volume,
    })
}

pub async fn act(state: &State, action: &str, value: &Value) -> Result<Option<String>, String> {
    let serial = runtime::serial(state)?;
    let on = value.as_bool().unwrap_or(false);
    let switch = |yes: &str, no: &str| if on { yes.to_string() } else { no.to_string() };
    let level = value.as_f64().unwrap_or(0.5).clamp(0.0, 1.0);
    let cmd = match action {
        "wifi" => switch("svc wifi enable", "svc wifi disable"),
        "data" => switch("svc data enable", "svc data disable"),
        "airplane" => switch("cmd connectivity airplane-mode enable", "cmd connectivity airplane-mode disable"),
        "location" => switch("cmd location set-location-enabled true", "cmd location set-location-enabled false"),
        "dark" => switch("cmd uimode night yes", "cmd uimode night no"),
        // "rotation" encendido = rotación bloqueada.
        "rotation" => switch("settings put system accelerometer_rotation 0", "settings put system accelerometer_rotation 1"),
        "brightness" => format!(
            "settings put system screen_brightness_mode 0; settings put system screen_brightness {}",
            (level * 255.0).round() as u32
        ),
        "volume" => {
            let current = state.adb.shell(&serial, "cmd media_session volume --stream 3 --get").await.unwrap_or_default();
            let max: f64 = regex::Regex::new(r"\[\d+\.\.(\d+)\]")
                .unwrap()
                .captures(&current)
                .and_then(|c| c[1].parse().ok())
                .unwrap_or(15.0);
            format!("cmd media_session volume --stream 3 --set {}", (level * max).round() as u32)
        }
        "key" => {
            let key = value.as_str().unwrap_or("");
            if !key.chars().all(|c| c.is_ascii_uppercase() || c == '_' || c.is_ascii_digit()) {
                return Err("tecla no válida".into());
            }
            format!("input keyevent KEYCODE_{key}")
        }
        other => return Err(format!("acción desconocida: {other}")),
    };
    state.adb.shell(&serial, &cmd).await?;
    Ok(None)
}
