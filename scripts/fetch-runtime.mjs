// Descarga el runtime de Android que usa DroidPod, sin Java ni sdkmanager:
// lee los manifiestos oficiales de dl.google.com y deja un SDK mínimo en
// DROIDPOD_SDK (por defecto C:\dev\android-sdk):
//   platform-tools/   adb
//   emulator/         Android Emulator (canal estable)
//   system-images/android-34/google_apis_playstore/x86_64/
//
// Uso: node scripts/fetch-runtime.mjs [--sdk C:\ruta]
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REPO = 'https://dl.google.com/android/repository/';
const SYSIMG = REPO + 'sys-img/google_apis_playstore/';
const IMAGE_PATH = 'system-images;android-34;google_apis_playstore;x86_64';

const sdkArg = process.argv.indexOf('--sdk');
const SDK = sdkArg > 0 ? process.argv[sdkArg + 1] : (process.env.DROIDPOD_SDK || 'C:\\dev\\android-sdk');
const DOWNLOADS = join(SDK, '.downloads');

async function text(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

// Devuelve el bloque <remotePackage> estable (channel-0) de un path dado.
function stablePackage(xml, path) {
  const blocks = xml.split('<remotePackage ').slice(1);
  for (const block of blocks) {
    if (!block.startsWith(`path="${path}"`)) continue;
    if (!block.includes('<channelRef ref="channel-0"/>')) continue;
    return block;
  }
  throw new Error(`No hay versión estable de ${path}`);
}

function windowsArchive(block) {
  const archives = block.split('<archive>').slice(1);
  for (const archive of archives) {
    const os = archive.match(/<host-os>(\w+)<\/host-os>/);
    if (os && os[1] !== 'windows') continue;
    const url = archive.match(/<url>([^<]+)<\/url>/)[1];
    const size = Number(archive.match(/<size>(\d+)<\/size>/)[1]);
    return { url, size };
  }
  throw new Error('El paquete no tiene archivo para Windows');
}

async function download(url, file, size) {
  if (existsSync(file) && statSync(file).size === size) {
    console.log(`  ya descargado: ${file}`);
    return;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  let done = 0;
  let lastLog = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    done += chunk.length;
    const now = Date.now();
    if (now - lastLog > 3000) {
      lastLog = now;
      console.log(`  ${(done / 1e6).toFixed(0)} / ${(size / 1e6).toFixed(0)} MB`);
    }
  });
  await pipeline(body, createWriteStream(file));
  if (statSync(file).size !== size) throw new Error(`Tamaño inesperado en ${file}`);
}

// tar.exe de Windows (bsdtar) descomprime zip mucho más rápido que Expand-Archive.
function unzip(file, destination) {
  mkdirSync(destination, { recursive: true });
  execFileSync('C:\\Windows\\System32\\tar.exe', ['-xf', file, '-C', destination], { stdio: 'inherit' });
}

async function install(name, url, size, parent, folder) {
  const target = join(SDK, parent, folder);
  if (existsSync(target)) {
    console.log(`${name}: ya instalado en ${target}`);
    return;
  }
  console.log(`${name}: descargando ${(size / 1e6).toFixed(0)} MB`);
  const file = join(DOWNLOADS, url.split('/').pop());
  await download(url, file, size);
  console.log(`${name}: descomprimiendo`);
  unzip(file, join(SDK, parent));
  rmSync(file);
}

async function main() {
  mkdirSync(DOWNLOADS, { recursive: true });
  mkdirSync(join(SDK, 'platforms'), { recursive: true });
  console.log(`SDK en ${SDK}`);

  const repo = await text(REPO + 'repository2-3.xml');
  const tools = windowsArchive(stablePackage(repo, 'platform-tools'));
  await install('platform-tools', REPO + tools.url, tools.size, '', 'platform-tools');

  const emulator = windowsArchive(stablePackage(repo, 'emulator'));
  await install('emulator', REPO + emulator.url, emulator.size, '', 'emulator');

  const images = await text(SYSIMG + 'sys-img2-3.xml');
  const image = windowsArchive(stablePackage(images, IMAGE_PATH));
  await install('imagen Android 14', SYSIMG + image.url, image.size,
    join('system-images', 'android-34', 'google_apis_playstore'), 'x86_64');

  rmSync(DOWNLOADS, { recursive: true, force: true });
  console.log('Runtime listo.');
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
