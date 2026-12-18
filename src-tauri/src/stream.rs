//! Transmisión de cada app: servidor de scrcpy en una pantalla virtual propia,
//! túnel adb y un WebSocket local hacia la ventana que la muestra.
//!
//! Mensajes hacia la ventana (binarios, el primer byte es el tipo):
//!   0 sesión:   ancho u32, alto u32
//!   1 config:   SPS/PPS en Annex B
//!   2 cuadro:   keyframe u8, pts u64, datos H.264
//! Mensajes desde la ventana: bytes de control de scrcpy, se reenvían tal cual.

use crate::adb::{command, SERVER_VERSION};
use crate::runtime;
use crate::state::State;
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Child;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message;

const CODEC_H264: u32 = 0x6832_3634;

pub struct Session {
    pub package: String,
    pub label: String,
    pub window: String,
    pub server: Option<Child>,
    pub port: Option<u16>,
    pub scid: Option<u32>,
    pub display_id: Arc<std::sync::Mutex<Option<u32>>>,
}

pub struct Pending {
    video: TcpStream,
    control: TcpStream,
}

pub fn random_u32() -> u32 {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let mut x = (nanos as u64) ^ ((std::process::id() as u64) << 32);
    // xorshift para mezclar los bits del reloj.
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    x as u32
}

/// Detiene el servidor y el túnel de una sesión, si los tiene.
pub async fn stop(state: &State, package: &str) {
    let (server, port, scid) = {
        let mut sessions = state.sessions.lock().unwrap();
        match sessions.get_mut(package) {
            Some(s) => (s.server.take(), s.port.take(), s.scid.take()),
            None => return,
        }
    };
    if let Some(mut child) = server {
        let _ = child.kill().await;
    }
    // Matar el `adb shell` local no detiene el servidor en Android: si sigue vivo,
    // retiene la app en su pantalla vieja y la nueva queda vacía.
    if let (Some(scid), Ok(serial)) = (scid, runtime::serial(state)) {
        let _ = state.adb.shell(&serial, &format!("pkill -f 'scid={scid:08x}'")).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    if let (Some(port), Ok(serial)) = (port, runtime::serial(state)) {
        let _ = state.adb.run(["-s", serial.as_str(), "forward", "--remove", &format!("tcp:{port}")]).await;
    }
}

/// Lanza el servidor para `package` en una pantalla virtual de `width`x`height`
/// y devuelve la URL del WebSocket que la ventana debe abrir.
pub async fn start(state: &State, package: &str, width: u32, height: u32, dpi: u32) -> Result<String, String> {
    let serial = runtime::serial(state)?;
    stop(state, package).await;

    let scid = random_u32() & 0x7fff_ffff;
    let socket = format!("scrcpy_{scid:08x}");
    // El servidor borra su propio archivo al arrancar: cada sesión copia el suyo.
    let jar = crate::apps::push_server(state, &serial, scid).await?;
    let port: u16 = state
        .adb
        .run(["-s", serial.as_str(), "forward", "tcp:0", &format!("localabstract:{socket}")])
        .await?
        .trim()
        .parse()
        .map_err(|_| "adb no devolvió un puerto".to_string())?;

    let args = format!(
        "CLASSPATH={jar} app_process / com.genymobile.scrcpy.Server {SERVER_VERSION} \
         scid={scid:08x} log_level=info tunnel_forward=true audio=false control=true \
         video_codec=h264 max_fps=60 video_bit_rate=8000000 \
         new_display={width}x{height}/{dpi} flex_display=true vd_system_decorations=false \
         display_ime_policy=local cleanup=true power_off_on_close=false clipboard_autosync=false"
    );
    let mut child = command(&state.paths.adb)
        .args(["-s", serial.as_str(), "shell", &args])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("no se pudo iniciar el servidor de video: {e}"))?;

    // El servidor informa el id de la pantalla virtual en su salida.
    let display_id = Arc::new(std::sync::Mutex::new(None));
    if let Some(stdout) = child.stdout.take() {
        let display_id = display_id.clone();
        let tag = package.to_string();
        tokio::spawn(async move {
            let re = regex::Regex::new(r"id=(\d+)").unwrap();
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("[{tag}] {line}");
                if line.contains("display") {
                    if let Some(c) = re.captures(&line) {
                        *display_id.lock().unwrap() = c[1].parse().ok();
                    }
                }
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let tag = package.to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("[{tag}] {line}");
            }
        });
    }

    {
        let mut sessions = state.sessions.lock().unwrap();
        if let Some(s) = sessions.get_mut(package) {
            s.server = Some(child);
            s.port = Some(port);
            s.scid = Some(scid);
            s.display_id = display_id;
        }
    }

    // Con túnel "forward", el primer socket recibe un byte de prueba cuando
    // el servidor ya escucha. Hasta entonces adb acepta y cierra.
    let mut video = None;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)).await else { continue };
        let mut dummy = [0u8; 1];
        if let Ok(Ok(1)) = tokio::time::timeout(Duration::from_millis(500), stream.read(&mut dummy)).await {
            video = Some(stream);
            break;
        }
    }
    let mut video = video.ok_or("el servidor de video no respondió")?;
    // El servidor espera el socket de control antes de mandar el nombre del dispositivo.
    let mut control = TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| e.to_string())?;
    let mut device_name = [0u8; 64];
    video.read_exact(&mut device_name).await.map_err(|e| e.to_string())?;
    video.set_nodelay(true).ok();
    control.set_nodelay(true).ok();

    let mut codec = [0u8; 4];
    video.read_exact(&mut codec).await.map_err(|e| e.to_string())?;
    if u32::from_be_bytes(codec) != CODEC_H264 {
        return Err("el servidor no envió H.264".into());
    }

    // Abrir la app en su pantalla virtual (mensaje START_APP).
    let mut start_app = vec![16u8, package.len() as u8];
    start_app.extend_from_slice(package.as_bytes());
    control.write_all(&start_app).await.map_err(|e| e.to_string())?;

    let token = format!("{:08x}{:08x}", random_u32(), random_u32());
    state.pending.lock().unwrap().insert(token.clone(), Pending { video, control });
    let ws_port = state.ws_port.get().copied().ok_or("el servidor local no está listo")?;
    Ok(format!("ws://127.0.0.1:{ws_port}/{token}"))
}

// ------------------------------------------------------------------ WebSocket local

pub async fn serve(app: AppHandle) {
    let listener = match TcpListener::bind(("127.0.0.1", 0)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("no se pudo abrir el WebSocket local: {e}");
            return;
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let _ = app.state::<State>().ws_port.set(port);
    while let Ok((stream, _)) = listener.accept().await {
        let app = app.clone();
        tokio::spawn(async move {
            if let Err(e) = relay(app, stream).await {
                eprintln!("transmisión terminada: {e}");
            }
        });
    }
}

async fn relay(app: AppHandle, stream: TcpStream) -> Result<(), String> {
    stream.set_nodelay(true).ok();
    let mut path = String::new();
    let ws = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, res: Response| {
        path = req.uri().path().trim_start_matches('/').to_string();
        Ok(res)
    })
    .await
    .map_err(|e| e.to_string())?;

    let pending = app.state::<State>().pending.lock().unwrap().remove(&path);
    let Some(Pending { video, control }) = pending else {
        return Err("token desconocido".into());
    };
    let (mut ws_tx, mut ws_rx) = ws.split();
    let (mut control_rx, mut control_tx) = control.into_split();

    // Video: del servidor a la ventana, un mensaje por paquete.
    let video_task = tokio::spawn(async move {
        let mut video = BufReader::with_capacity(1 << 20, video);
        let mut header = [0u8; 12];
        loop {
            video.read_exact(&mut header).await?;
            let message = if header[0] & 0x80 != 0 {
                let width = u32::from_be_bytes(header[4..8].try_into().unwrap());
                let height = u32::from_be_bytes(header[8..12].try_into().unwrap());
                let mut m = Vec::with_capacity(9);
                m.push(0u8);
                m.extend_from_slice(&width.to_be_bytes());
                m.extend_from_slice(&height.to_be_bytes());
                m
            } else {
                let pts_flags = u64::from_be_bytes(header[0..8].try_into().unwrap());
                let size = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
                let config = pts_flags & (1 << 62) != 0;
                let key = pts_flags & (1 << 61) != 0;
                let pts = pts_flags & ((1 << 61) - 1);
                let mut m = Vec::with_capacity(size + 10);
                if config {
                    m.push(1u8);
                } else {
                    m.push(2u8);
                    m.push(key as u8);
                    m.extend_from_slice(&pts.to_be_bytes());
                }
                let start = m.len();
                m.resize(start + size, 0);
                video.read_exact(&mut m[start..]).await?;
                m
            };
            if ws_tx.send(Message::Binary(message.into())).await.is_err() {
                break;
            }
        }
        Ok::<(), std::io::Error>(())
    });

    // Mensajes del dispositivo (portapapeles, etc.): se leen para no bloquear el socket.
    let device_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        while let Ok(n) = control_rx.read(&mut buffer).await {
            if n == 0 {
                break;
            }
        }
    });

    // Control: de la ventana al servidor, tal cual.
    let mut control_task = tokio::spawn(async move {
        while let Some(Ok(message)) = ws_rx.next().await {
            match message {
                Message::Binary(data) => {
                    if control_tx.write_all(&data).await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    });

    // Si cualquiera de los dos lados termina, se cierra todo (la ventana lo detecta).
    let mut video_task = video_task;
    tokio::select! {
        _ = &mut video_task => {}
        _ = &mut control_task => {}
    }
    video_task.abort();
    control_task.abort();
    device_task.abort();
    Ok(())
}
