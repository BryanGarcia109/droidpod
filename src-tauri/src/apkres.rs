//! Lector mínimo de recursos de un APK, solo lo necesario para el ícono:
//!  - AndroidManifest.xml binario (AXML): atributo android:icon de <application>
//!  - resources.arsc: de un id de recurso a sus archivos/colores por densidad
//!  - XML de ícono adaptativo: capas <background> y <foreground>

use std::collections::HashMap;

const ATTR_ICON: u32 = 0x0101_0002;
const ATTR_ROUND_ICON: u32 = 0x0101_052c;
const ATTR_DRAWABLE: u32 = 0x0101_0199;

const TYPE_REFERENCE: u8 = 0x01;
const TYPE_STRING: u8 = 0x03;
const TYPE_COLOR_FIRST: u8 = 0x1c;
const TYPE_COLOR_LAST: u8 = 0x1f;

fn u16_at(b: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(o..o + 2)?.try_into().ok()?))
}

fn u32_at(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}

/// Pool de cadenas (UTF-8 o UTF-16) que empieza en `start`.
fn string_pool(b: &[u8], start: usize) -> Option<Vec<String>> {
    let header_size = u16_at(b, start + 2)? as usize;
    let count = u32_at(b, start + 8)? as usize;
    let flags = u32_at(b, start + 16)?;
    let strings_start = start + u32_at(b, start + 20)? as usize;
    let utf8 = flags & 0x100 != 0;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let offset = strings_start + u32_at(b, start + header_size + i * 4)? as usize;
        let s = if utf8 {
            // Largo en caracteres y luego en bytes, cada uno de 1 o 2 bytes.
            let mut p = offset;
            if b.get(p)? & 0x80 != 0 {
                p += 2
            } else {
                p += 1
            }
            let mut len = *b.get(p)? as usize;
            if len & 0x80 != 0 {
                len = ((len & 0x7f) << 8) | *b.get(p + 1)? as usize;
                p += 2;
            } else {
                p += 1;
            }
            String::from_utf8_lossy(b.get(p..p + len)?).to_string()
        } else {
            let mut p = offset;
            let mut len = u16_at(b, p)? as usize;
            if len & 0x8000 != 0 {
                len = ((len & 0x7fff) << 16) | u16_at(b, p + 2)? as usize;
                p += 4;
            } else {
                p += 2;
            }
            let units: Vec<u16> = (0..len).filter_map(|i| u16_at(b, p + i * 2)).collect();
            String::from_utf16_lossy(&units)
        };
        out.push(s);
    }
    Some(out)
}

#[derive(Debug, Clone, Copy)]
pub struct Value {
    pub kind: u8,
    pub data: u32,
}

/// Elementos de un XML binario: (nombre, atributos por id de recurso).
fn xml_elements(b: &[u8]) -> Option<Vec<(String, HashMap<u32, Value>)>> {
    if u16_at(b, 0)? != 0x0003 {
        return None;
    }
    let mut strings = Vec::new();
    let mut ids: Vec<u32> = Vec::new();
    let mut out = Vec::new();
    let mut p = u16_at(b, 2)? as usize;
    while p + 8 <= b.len() {
        let kind = u16_at(b, p)?;
        let header = u16_at(b, p + 2)? as usize;
        let size = u32_at(b, p + 4)? as usize;
        if size == 0 {
            break;
        }
        match kind {
            0x0001 => strings = string_pool(b, p)?,
            0x0180 => ids = (0..(size - header) / 4).filter_map(|i| u32_at(b, p + header + i * 4)).collect(),
            0x0102 => {
                let name = u32_at(b, p + 20)? as usize;
                let attr_start = u16_at(b, p + 24)? as usize;
                let attr_size = u16_at(b, p + 26)? as usize;
                let count = u16_at(b, p + 28)? as usize;
                let mut attrs = HashMap::new();
                for i in 0..count {
                    let a = p + 16 + attr_start + i * attr_size;
                    let name_index = u32_at(b, a + 4)? as usize;
                    if let Some(&id) = ids.get(name_index) {
                        attrs.insert(id, Value { kind: *b.get(a + 15)?, data: u32_at(b, a + 16)? });
                    }
                }
                out.push((strings.get(name).cloned().unwrap_or_default(), attrs));
            }
            _ => {}
        }
        p += size;
    }
    Some(out)
}

/// Id de recurso del ícono declarado en el manifiesto (normal y redondo).
pub fn manifest_icon(manifest: &[u8]) -> Vec<u32> {
    let Some(elements) = xml_elements(manifest) else { return vec![] };
    let Some((_, attrs)) = elements.iter().find(|(name, _)| name == "application") else { return vec![] };
    [ATTR_ICON, ATTR_ROUND_ICON]
        .iter()
        .filter_map(|id| attrs.get(id))
        .filter(|v| v.kind == TYPE_REFERENCE && v.data != 0)
        .map(|v| v.data)
        .collect()
}

/// Capas de un ícono adaptativo (fondo, primer plano) como valores a resolver.
pub fn adaptive_layers(xml: &[u8]) -> Option<(Option<Value>, Option<Value>)> {
    let elements = xml_elements(xml)?;
    if !elements.iter().any(|(n, _)| n == "adaptive-icon") {
        return None;
    }
    let layer = |tag: &str| elements.iter().find(|(n, _)| n == tag).and_then(|(_, a)| a.get(&ATTR_DRAWABLE).copied());
    Some((layer("background"), layer("foreground")))
}

/// Un valor posible de un recurso en una configuración.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub density: u16,
    pub value: Value,
}

pub struct Table {
    strings: Vec<String>,
    /// (paquete, tipo, entrada) -> valores en cada configuración
    entries: HashMap<u32, Vec<Candidate>>,
}

impl Table {
    pub fn parse(b: &[u8]) -> Option<Table> {
        if u16_at(b, 0)? != 0x0002 {
            return None;
        }
        let mut table = Table { strings: Vec::new(), entries: HashMap::new() };
        let mut p = u16_at(b, 2)? as usize;
        while p + 8 <= b.len() {
            let kind = u16_at(b, p)?;
            let size = u32_at(b, p + 4)? as usize;
            if size == 0 {
                break;
            }
            match kind {
                0x0001 => table.strings = string_pool(b, p)?,
                0x0200 => table.parse_package(b, p, size)?,
                _ => {}
            }
            p += size;
        }
        Some(table)
    }

    fn parse_package(&mut self, b: &[u8], start: usize, size: usize) -> Option<()> {
        let package_id = u32_at(b, start + 8)?;
        let header = u16_at(b, start + 2)? as usize;
        let end = start + size;
        let mut p = start + header;
        while p + 8 <= end {
            let kind = u16_at(b, p)?;
            let chunk_header = u16_at(b, p + 2)? as usize;
            let chunk_size = u32_at(b, p + 4)? as usize;
            if chunk_size == 0 {
                break;
            }
            if kind == 0x0201 {
                let type_id = *b.get(p + 8)? as u32;
                let flags = *b.get(p + 9)?;
                let count = u32_at(b, p + 12)? as usize;
                let entries_start = p + u32_at(b, p + 16)? as usize;
                // ResTable_config: la densidad está en el byte 14 de la configuración.
                let density = u16_at(b, p + 20 + 14)?;
                let sparse = flags & 0x01 != 0;
                let offset16 = flags & 0x02 != 0;
                let offsets = p + chunk_header;
                for i in 0..count {
                    let (index, offset) = if sparse {
                        let idx = u16_at(b, offsets + i * 4)? as u32;
                        (idx, u16_at(b, offsets + i * 4 + 2)? as usize * 4)
                    } else if offset16 {
                        let off = u16_at(b, offsets + i * 2)?;
                        if off == 0xffff {
                            continue;
                        }
                        (i as u32, off as usize * 4)
                    } else {
                        let off = u32_at(b, offsets + i * 4)?;
                        if off == 0xffff_ffff {
                            continue;
                        }
                        (i as u32, off as usize)
                    };
                    let e = entries_start + offset;
                    let entry_flags = u16_at(b, e + 2)?;
                    let value = if entry_flags & 0x0008 != 0 {
                        // Entrada compacta (Android 14+): tipo en el byte alto de flags, dato en `key`.
                        Value { kind: (entry_flags >> 8) as u8, data: u32_at(b, e + 4)? }
                    } else if entry_flags & 0x0001 != 0 {
                        continue; // entrada compleja (estilos, arrays): no es un ícono
                    } else {
                        let entry_size = u16_at(b, e)? as usize;
                        Value { kind: *b.get(e + entry_size + 3)?, data: u32_at(b, e + entry_size + 4)? }
                    };
                    let id = (package_id << 24) | (type_id << 16) | index;
                    self.entries.entry(id).or_default().push(Candidate { density, value });
                }
            }
            p += chunk_size;
        }
        Some(())
    }

    pub fn string(&self, index: u32) -> Option<&str> {
        self.strings.get(index as usize).map(String::as_str)
    }

    /// Valores de un recurso siguiendo referencias, ordenados de mejor a peor:
    /// primero imágenes de mayor densidad, luego XML (adaptativos) y colores.
    pub fn resolve(&self, id: u32) -> Vec<Value> {
        let mut out = Vec::new();
        let mut stack = vec![id];
        let mut seen = std::collections::HashSet::new();
        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            let Some(candidates) = self.entries.get(&id) else { continue };
            let mut sorted = candidates.clone();
            // 0xfffe = anydpi, 0xffff = nodpi; 0 = por defecto.
            sorted.sort_by_key(|c| std::cmp::Reverse(if c.density >= 0xfffe { 0 } else { c.density as i32 }));
            for c in sorted {
                if c.value.kind == TYPE_REFERENCE {
                    stack.push(c.value.data);
                } else {
                    out.push(c.value);
                }
            }
        }
        out
    }

    /// Color ARGB si el valor es un color (o una referencia a uno).
    pub fn color(&self, value: Value) -> Option<u32> {
        if (TYPE_COLOR_FIRST..=TYPE_COLOR_LAST).contains(&value.kind) {
            return Some(value.data);
        }
        if value.kind == TYPE_REFERENCE {
            return self.resolve(value.data).into_iter().find_map(|v| {
                (TYPE_COLOR_FIRST..=TYPE_COLOR_LAST).contains(&v.kind).then_some(v.data)
            });
        }
        None
    }

    /// Rutas de archivo dentro del APK para un valor (o una referencia).
    pub fn files(&self, value: Value) -> Vec<String> {
        let values = if value.kind == TYPE_REFERENCE { self.resolve(value.data) } else { vec![value] };
        values
            .into_iter()
            .filter(|v| v.kind == TYPE_STRING)
            .filter_map(|v| self.string(v.data).map(String::from))
            .collect()
    }

    pub fn icon_files(&self, id: u32) -> Vec<String> {
        self.files(Value { kind: TYPE_REFERENCE, data: id })
    }
}

pub fn is_image(path: &str) -> bool {
    let l = path.to_lowercase();
    l.ends_with(".png") || l.ends_with(".webp") || l.ends_with(".jpg")
}

pub fn css_color(argb: u32) -> String {
    let a = ((argb >> 24) & 0xff) as f32 / 255.0;
    format!("rgba({},{},{},{:.3})", (argb >> 16) & 0xff, (argb >> 8) & 0xff, argb & 0xff, a)
}
