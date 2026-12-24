#!/usr/bin/env node
// Überwacht die Verfügbarkeit eines beliebigen Radio-Streams.
// Benötigt nur Node.js >= 18.3, keine weiteren Pakete. Hilfe: --help
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import tls from 'node:tls';
import { parseArgs } from 'node:util';

const HELP = `Aufruf: node stream-monitor.mjs <stream-url> [Optionen]

Prüft regelmäßig, ob ein Stream wirklich Audiodaten liefert.
Unterstützt MP3/AAC/Ogg (Icecast, SHOUTcast), M3U- und PLS-Playlists sowie HLS.

  -n, --name <text>      Anzeigename (Standard: Hostname)
  -i, --interval <sek>   Pause zwischen zwei Prüfungen (Standard: 60)
  -t, --timeout <sek>    Max. Wartezeit auf Verbindung bzw. neue Daten (Standard: 15)
                         Der reine Verbindungsaufbau endet immer nach spätestens 10 s
  -s, --sample <sek>     So lange wird pro Prüfung mitgehört (Standard: 10)
  -f, --failures <n>     Fehlversuche in Folge bis zum Status AUSFALL (Standard: 2)
  -l, --log <datei>      Jede Prüfung an eine CSV-Datei anhängen
  -e, --exec <befehl>    Shell-Befehl bei Ausfall und Wiederkehr (nicht mit --once).
                         Umgebungsvariablen:
                         STREAM_NAME, STREAM_URL, STREAM_STATUS (up|down), STREAM_DETAIL
  -1, --once             Nur einmal prüfen; Exit-Code 0 = verfügbar, 1 = nicht verfügbar
  -h, --help             Diese Hilfe`;

const HEADERS = { 'User-Agent': 'stream-monitor/1.0', Accept: '*/*' };
const MAX_PLAYLIST_BYTES = 1024 * 1024;
const MAX_DEPTH = 5;
// Deutlich unter jeder üblichen Bitrate (8 kbit/s = 1000 Byte/s).
const MIN_BYTES_PER_SECOND = 500;

function usageError(message) {
  console.error(`Fehler: ${message}\n\n${HELP}`);
  process.exit(2);
}

function readOptions() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        name: { type: 'string', short: 'n' },
        interval: { type: 'string', short: 'i', default: '60' },
        timeout: { type: 'string', short: 't', default: '15' },
        sample: { type: 'string', short: 's', default: '10' },
        failures: { type: 'string', short: 'f', default: '2' },
        log: { type: 'string', short: 'l' },
        exec: { type: 'string', short: 'e' },
        once: { type: 'boolean', short: '1', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    usageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (positionals.length !== 1) usageError('Bitte genau eine Stream-URL angeben.');

  let url;
  try {
    url = new URL(positionals[0]);
  } catch {
    usageError(`Ungültige URL: ${positionals[0]}`);
  }
  if (!/^https?:$/.test(url.protocol)) usageError('Nur http:// und https:// werden unterstützt.');
  if (url.username || url.password) usageError('Zugangsdaten in der URL werden nicht unterstützt.');

  for (const key of ['interval', 'timeout', 'sample', 'failures']) {
    const number = Number(values[key]);
    if (!(number > 0 && number <= 86400)) usageError(`--${key} muss zwischen 0 und 86400 liegen.`);
    values[key] = number;
  }
  if (!Number.isInteger(values.failures)) usageError('--failures muss eine ganze Zahl sein.');
  if (values.once && values.exec) usageError('--exec und --once schließen sich aus.');
  return { ...values, url: url.href, name: values.name ?? url.hostname };
}

/** Bricht ab, wenn das Promise nicht innerhalb von `seconds` fertig wird. */
async function withTimeout(promise, seconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), seconds * 1000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Alte SHOUTcast-Server antworten mit "ICY 200 OK", was fetch() ablehnt. */
async function openIcy(url, signal, redirects = 0) {
  signal.throwIfAborted();
  const { protocol, hostname, port, pathname, search, host } = new URL(url);
  const secure = protocol === 'https:';
  const options = { host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) || (secure ? 443 : 80) };
  const socket = secure
    ? tls.connect({ ...options, servername: net.isIP(options.host) ? undefined : options.host })
    : net.connect(options);
  signal.addEventListener('abort', () => socket.destroy(), { once: true });
  const headers = Object.entries(HEADERS).map(([key, value]) => `${key}: ${value}\r\n`);
  socket.write(`GET ${pathname}${search} HTTP/1.0\r\nHost: ${host}\r\n${headers.join('')}\r\n`);

  const body = socket[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let end;
  while ((end = buffer.indexOf('\r\n\r\n')) < 0) {
    const { value, done } = await body.next();
    if (done || buffer.length > 65536) throw new Error('Ungültige Server-Antwort');
    buffer = Buffer.concat([buffer, value]);
  }
  const [statusLine, ...lines] = buffer.subarray(0, end).toString('latin1').split('\r\n');
  const status = Number(statusLine.split(' ')[1]);
  const header = (name) => {
    const line = lines.find((entry) => entry.toLowerCase().startsWith(`${name}:`));
    return line?.slice(name.length + 1).trim();
  };
  // fetch() verrät nicht, welche Weiterleitung zum ICY-Server führte, also hier erneut folgen.
  const location = header('location');
  if (status >= 300 && status < 400 && location) {
    socket.destroy();
    if (redirects >= MAX_DEPTH) throw new Error('Zu viele Weiterleitungen');
    return openIcy(new URL(location, url).href, signal, redirects + 1);
  }
  const rest = buffer.subarray(end + 4);
  async function* chunks() {
    if (rest.length) yield rest;
    yield* { [Symbol.asyncIterator]: () => body };
  }
  return { url, status, type: header('content-type') ?? 'audio/mpeg', body: chunks() };
}

async function open(url, signal, timeout) {
  const connect = async () => {
    try {
      const response = await fetch(url, { headers: HEADERS, signal });
      const body = response.body?.[Symbol.asyncIterator]();
      const type = response.headers.get('content-type') ?? '';
      return { url: response.url, status: response.status, type, body };
    } catch (error) {
      if (!String(error.cause?.code).startsWith('HPE_')) throw error;
      return openIcy(url, signal);
    }
  };
  const response = await withTimeout(connect(), timeout, `Keine Antwort nach ${timeout} s`);
  if (response.status !== 200) throw new Error(`HTTP-Status ${response.status}`);
  if (!response.body) throw new Error('Leere Antwort');
  return { ...response, type: response.type.split(';')[0].trim().toLowerCase() };
}

function nextChunk(body, timeout) {
  return withTimeout(body.next(), timeout, `Keine Daten seit ${timeout} s`);
}

function readText(body, timeout) {
  const read = async () => {
    const chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await body.next();
      // Ein BOM am Anfang würde sonst als Teil der ersten Zeile gelten.
      if (done)
        return Buffer.concat(chunks)
          .toString('utf8')
          .replace(/^\uFEFF/, '');
      chunks.push(value);
      size += value.length;
      if (size > MAX_PLAYLIST_BYTES) throw new Error('Playlist ist zu groß');
    }
  };
  return withTimeout(read(), timeout, `Playlist nach ${timeout} s nicht vollständig`);
}

const entries = (playlist) =>
  playlist
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

/** Kennung des neuesten Segments; Kommentare und wechselnde Tokens bleiben außen vor. */
function hlsPosition(playlist) {
  const sequence = playlist.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1] ?? 0;
  const segments = entries(playlist);
  return `${sequence}/${segments.length}/${segments.at(-1)?.split('?')[0]}`;
}

async function checkHls(url, playlist, context) {
  const { signal, timeout } = context;
  const segment = entries(playlist).at(-1);
  if (!segment) throw new Error('HLS-Playlist enthält keine Segmente');
  const { type, body } = await open(new URL(segment, url).href, signal, timeout);
  if (/html|json|xml/.test(type)) throw new Error(`HLS-Segment ist kein Audio (${type})`);
  const { value } = await nextChunk(body, timeout);
  if (!value?.length) throw new Error('HLS-Segment ist leer');
  await body.return?.();

  // Ein Live-Stream muss laufend neue Segmente bekommen, sonst ist er eingefroren.
  if (!playlist.includes('#EXT-X-ENDLIST')) {
    const position = hlsPosition(playlist);
    const target = Number(playlist.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1]) || 10;
    const deadline = Date.now() + Math.max(timeout, target * 3) * 1000;
    for (;;) {
      await sleep(Math.min(target * 500, 5000), undefined, { signal });
      const update = await open(url, signal, timeout);
      if (hlsPosition(await readText(update.body, timeout)) !== position) break;
      if (Date.now() > deadline) throw new Error('HLS-Stream liefert keine neuen Segmente');
    }
  }
  return 'HLS';
}

async function probe(url, context, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('Zu viele verschachtelte Playlists');
  const { signal, timeout, sample } = context;
  const response = await open(url, signal, timeout);
  const { type, body } = response;

  const isPlaylist =
    /mpegurl|scpls|pls\+xml/.test(type) ||
    (!/^(audio|video)\//.test(type) && /\.(m3u8?|pls)$/i.test(new URL(response.url).pathname));
  if (isPlaylist) {
    const text = await readText(body, timeout);
    if (text.includes('#EXT-X-TARGETDURATION')) return checkHls(response.url, text, context);
    const targets = /^\s*\[playlist\]/i.test(text)
      ? [...text.matchAll(/^File\d+\s*=\s*(.+)$/gim)].map((match) => match[1].trim())
      : entries(text);
    if (!targets.length) throw new Error('Playlist enthält keine Streams');
    // Wie ein Player: Einträge der Reihe nach probieren, bis einer funktioniert.
    let lastError;
    for (const target of targets.slice(0, MAX_DEPTH)) {
      try {
        return await probe(new URL(target, response.url).href, context, depth + 1);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  if (type && !/^(audio|video)\/|^application\/(ogg|octet-stream)$/.test(type)) {
    throw new Error(`Kein Audio-Stream (Content-Type: ${type})`);
  }

  const start = Date.now();
  let bytes = 0;
  while (Date.now() - start < sample * 1000) {
    const { value, done } = await nextChunk(body, timeout);
    if (done) throw new Error(`Stream endet vorzeitig nach ${Math.round(bytes / 1024)} KB`);
    bytes += value.length;
  }
  if (bytes < sample * MIN_BYTES_PER_SECOND) {
    throw new Error(`Datenrate zu niedrig (${bytes} Byte in ${sample} s)`);
  }
  return `${type || 'unbekannter Typ'}, ${Math.round(bytes / 1024)} KB empfangen`;
}

async function check(options) {
  const controller = new AbortController();
  try {
    return { ok: true, detail: await probe(options.url, { ...options, signal: controller.signal }) };
  } catch (error) {
    const cause = error.cause;
    return { ok: false, detail: cause?.code ?? cause?.message ?? error.message };
  } finally {
    controller.abort();
  }
}

const timestamp = (date = new Date()) => date.toLocaleString('sv-SE');

function duration(ms) {
  const seconds = Math.round(ms / 1000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return parts.map((part) => String(part).padStart(2, '0')).join(':');
}

function writeLog(file, name, { ok, detail }) {
  const quote = (text) => `"${String(text).replaceAll('"', '""')}"`;
  try {
    if (!existsSync(file)) appendFileSync(file, 'timestamp,name,status,detail\n');
    const row = [new Date().toISOString(), quote(name), ok ? 'up' : 'down', quote(detail)];
    appendFileSync(file, `${row.join(',')}\n`);
  } catch (error) {
    console.error(`Logdatei nicht beschreibbar: ${error.message}`);
  }
}

function notify({ exec, name, url }, status, detail) {
  if (!exec) return;
  const env = {
    ...process.env,
    STREAM_NAME: name,
    STREAM_URL: url,
    STREAM_STATUS: status,
    STREAM_DETAIL: detail,
  };
  const child = spawn(exec, { shell: true, stdio: 'inherit', env });
  child.on('error', (error) => console.error(`--exec fehlgeschlagen: ${error.message}`));
  child.on('exit', (code) => code && console.error(`--exec endete mit Exit-Code ${code}`));
}

async function main() {
  const options = readOptions();
  const { name, failures, interval, log } = options;
  let checks = 0;
  let successes = 0;
  let failedInRow = 0;
  let failingSince;
  let down = false;

  const stop = () => {
    const quota = checks ? ((successes / checks) * 100).toFixed(2) : '–';
    console.log(`\n${name}: ${successes} von ${checks} Prüfungen erfolgreich (${quota} %)`);
    process.exit(0);
  };
  if (!options.once) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    console.log(`Überwache ${name} (${options.url}), Pause ${interval} s, Ende mit Strg+C`);
  }

  for (;;) {
    const started = Date.now();
    const result = await check(options);
    checks++;
    console.log(`${timestamp()}  ${result.ok ? 'OK    ' : 'FEHLER'}  ${name}: ${result.detail}`);
    if (log) writeLog(log, name, result);
    if (options.once) process.exit(result.ok ? 0 : 1);

    if (result.ok) {
      successes++;
      if (down) {
        const detail = `wieder verfügbar nach ${duration(Date.now() - failingSince)}`;
        console.log(`${timestamp()}  >>> ${name} ${detail}`);
        notify(options, 'up', detail);
      }
      down = false;
      failedInRow = 0;
    } else {
      if (failedInRow++ === 0) failingSince = started;
      if (!down && failedInRow >= failures) {
        down = true;
        console.log(`${timestamp()}  >>> AUSFALL ${name} seit ${timestamp(new Date(failingSince))}`);
        notify(options, 'down', result.detail);
      }
    }
    await sleep(interval * 1000);
  }
}

await main();
