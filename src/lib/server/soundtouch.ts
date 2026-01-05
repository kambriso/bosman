import SSDP from 'node-ssdp';

const { Client: SSDPClient } = SSDP;

export type DiscoveredDevice = {
  ip: string;
  name?: string;
  deviceID?: string;
  type?: string;
  mac?: string;
};

export type ZoneInfo = {
  master: string; // master MAC
  members: { ip: string; mac: string }[]; // includes master as first element typically
};

export type MediaServerBrief = {
  id: string; // UDN/user id without 'uuid:'
  friendlyName: string;
};

function isIPv6(host: string) {
  return host.includes(':');
}

function bracketHostIfNeeded(host: string) {
  return isIPv6(host) ? `[${host}]` : host;
}

function extractIpFromLocation(location: string): string | null {
  try {
    const url = new URL(location);
    return url.hostname;
  } catch {
    return null;
  }
}

function parseInfoXml(xml: string) {
  const pick = (tag: string) => new RegExp(`<${tag}>([^<]+)</${tag}>`, 'i').exec(xml)?.[1];
  return {
    name: (pick('name') ?? pick('friendlyName'))?.trim(),
    deviceID: (pick('deviceID') ?? pick('udn')?.replace('uuid:', ''))?.trim(),
    type: (pick('type') ?? pick('modelName') ?? 'SoundTouch')?.trim(),
    mac: (pick('mac') ?? pick('macAddress'))?.trim()
  } as Partial<DiscoveredDevice>;
}

export async function fetchInfo(ip: string, fetchTimeoutMs = 2000): Promise<Partial<DiscoveredDevice> | null> {
  const hostPart = bracketHostIfNeeded(ip);
  const url = `http://${hostPart}:8090/info`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    const text = await res.text();
    if (!text) return null;
    return parseInfoXml(text);
  } catch {
    return null;
  }
}

export async function discoverDevices(timeoutMs = 3500, fetchTimeoutMs = 1800): Promise<DiscoveredDevice[]> {
  const client = new SSDPClient({
    explicitSocketBind: true
  });

  const locations = new Set<string>();

  const onResponse = (headers: any) => {
    const loc = headers?.LOCATION || headers?.Location || headers?.location;
    if (loc && typeof loc === 'string') {
      locations.add(loc);
    }
  };

  client.on('response', onResponse);

  try {
    // Send a few queries to increase hit-rate across devices
    client.search('urn:schemas-upnp-org:device:MediaRenderer:1');
    client.search('urn:schemas-upnp-org:service:RenderingControl:1');
    client.search('ssdp:all');

    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
  } finally {
    client.removeListener('response', onResponse);
    try { client.stop(); } catch {}
  }

  // For each location, resolve IP and validate it is a Bose SoundTouch by probing /info
  const uniqueIps = Array.from(locations).map(extractIpFromLocation).filter((x): x is string => !!x);
  const ips = Array.from(new Set(uniqueIps));

  const devices: DiscoveredDevice[] = [];
  await Promise.all(
    ips.map(async (ip) => {
      // SoundTouch API default port is 8090
      const hostPart = bracketHostIfNeeded(ip);
      const url = `http://${hostPart}:8090/info`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
        const res = await fetch(url, { method: 'GET', signal: controller.signal });
        clearTimeout(timer);
        const text = await res.text();
        // Simple heuristic: Bose info XML contains <deviceID> and <name>
        const looksXml = /<\?xml|<info|<deviceID>|<name>/i.test(text);
        if (!looksXml) return;
        const meta = parseInfoXml(text);
        devices.push({ ip, ...meta });
      } catch {
        // ignore unreachable hosts / timeouts
      }
    })
  );

  return devices;
}

// Send POWER key (press and release) to a SoundTouch device
export async function power(ip: string): Promise<void> {
  const host = bracketHostIfNeeded(ip);
  const url = `http://${host}:8090/key`;
  const key = 'POWER';
  const press = `<key state="press" sender="Gabbo">${key}</key>`;
  const release = `<key state="release" sender="Gabbo">${key}</key>`;

  // small helper to send with timeout
  async function postXml(body: string, timeoutMs = 4000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml' },
        body,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  }

  await postXml(press);
  await postXml(release);
}

// ---- Zone helpers ----

function parseZoneXml(xml: string): ZoneInfo | null {
  const masterMatch = /<zone[^>]*\bmaster="([^"]+)"/i.exec(xml);
  if (!masterMatch) return null;
  const master = masterMatch[1];
  const members: { ip: string; mac: string }[] = [];
  // match <member ipaddress="IP">MAC</member>
  const memberRegex = /<member[^>]*ipaddress="([^"]+)"[^>]*>([^<]+)<\/member>/gi;
  let m: RegExpExecArray | null;
  while ((m = memberRegex.exec(xml))) {
    members.push({ ip: m[1], mac: m[2].trim() });
  }
  return { master, members };
}

async function httpGet(ip: string, path: string, timeoutMs = 4000): Promise<string> {
  const host = bracketHostIfNeeded(ip);
  const url = `http://${host}:8090${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      throw new Error(`GET ${path} failed: ${res.status} ${errorText}`);
    }
    return await res.text();
  } catch (e: any) {
    console.error(`httpGet failed for ${url}:`, e);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function httpPost(ip: string, path: string, body: string, timeoutMs = 5000): Promise<void> {
  const host = bracketHostIfNeeded(ip);
  const url = `http://${host}:8090${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    console.log(`POST ${url} ${body}`);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body,
      signal: controller.signal
    });
    if (!res.ok && res.status !== 204) {
      console.error(`ERROR POST ${url} ${body} ${res.status}`);
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} posting to ${path}: ${text}`);
    } else {
      console.log(`OK POST ${url} ${body} ${res.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function getZone(ip: string): Promise<ZoneInfo | null> {
  const xml = await httpGet(ip, '/getZone');
  if (!xml || /<errors|<error/i.test(xml)) {
    // Fall back to synthesizing a minimal zone so the UI can still show the device list
    const meta = await fetchInfo(ip).catch(() => null);
    if (meta?.mac) {
      return { master: meta.mac, members: [{ ip, mac: meta.mac }] };
    }
    return { master: '', members: [] };
  }
  const parsed = parseZoneXml(xml);
  if (parsed) return parsed;
  // Some devices may return an empty <zone/> without master; synthesize a minimal zone
  const meta = await fetchInfo(ip).catch(() => null);
  if (meta?.mac) {
    return { master: meta.mac, members: [{ ip, mac: meta.mac }] };
  }
  return { master: '', members: [] };
}

// ---- Media servers on a specific SoundTouch device ----

function normalizeUuid(id?: string | null): string | undefined {
  const uuidMatch = id?.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
  return uuidMatch ? uuidMatch[0].toLowerCase() : undefined;
}

export async function listMediaServers(ip: string): Promise<MediaServerBrief[]> {
  try {
    // Hinweis aus Issue: verfügbare Quellen via GET /sources
    // Einige Firmware akzeptiert auch POST (teils ohne Body). Wir versuchen zuerst GET, dann Fallback POST.
    const host = bracketHostIfNeeded(ip);
    const url = `http://${host}:8090/sources`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let xml = '';
    try {
      const getRes = await fetch(url, { method: 'GET', signal: controller.signal });
      if (!getRes.ok) throw new Error(`GET /sources failed: ${getRes.status}`);
      xml = await getRes.text();
    } catch (e: any) {
      console.warn(`GET /sources failed for ${ip}, trying POST fallback:`, e?.message || e);
      // Fallback auf POST ohne Body (manche Geräte erwarteten das historisch)
      const postRes = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body: '', signal: controller.signal });
      if (!postRes.ok) throw new Error(`POST /sources fallback failed: ${postRes.status}`);
      xml = await postRes.text();
    } finally {
      clearTimeout(timer);
    }
    if (!xml) return [];

    const servers: MediaServerBrief[] = [];

    // Bose /sources returns <sourceItem ...> entries. For DLNA, the one of interest is source="STORED_MUSIC".
    // Important: Many firmwares do NOT include <account> or <user> elements. Instead, the UUID is in the
    // sourceAccount attribute, e.g. sourceAccount="fa095e.../0". Also, some entries are self-closing.

    // Grab both paired and self-closing tags
    const itemRegex = /<sourceItem\b[^>]*?(?:>[^<]*<\/sourceItem>|\/>)/gi;
    const items = xml.match(itemRegex) || [];

    function getAttr(block: string, attr: string): string | undefined {
      const re = new RegExp(attr + '\\s*=\\s*"([^"]*)"', 'i');
      return re.exec(block)?.[1];
    }

    function extractName(block: string): string | undefined {
      // Prefer inner text if present (e.g., AVM FRITZ!Mediaserver)
      const inner = />\s*([^<][\s\S]*?)\s*<\/sourceItem>/i.exec(block)?.[1]?.trim();
      if (inner) return inner;
      const name = /<sourceFriendlyName>([\s\S]*?)<\/sourceFriendlyName>/i.exec(block)?.[1]
        || /<friendlyName>([\s\S]*?)<\/friendlyName>/i.exec(block)?.[1]
        || /<displayName>([\s\S]*?)<\/displayName>/i.exec(block)?.[1]
        || /<name>([\s\S]*?)<\/name>/i.exec(block)?.[1]
        || undefined;
      return name?.trim();
    }

    function extractId(block: string): string | undefined {
      // 1) Prefer attribute sourceAccount="<uuid>/0"
      const srcAcc = getAttr(block, 'sourceAccount');
      if (srcAcc) {
        const uuidPart = srcAcc.split('/')[0].replace(/^uuid:/i, '');
        const norm = normalizeUuid(uuidPart);
        if (norm) return norm;
      }
      // 2) Fallback to <account> or <user> elements
      const account = /<account>([\s\S]*?)<\/account>/i.exec(block)?.[1]?.trim();
      if (account) {
        const uuidPart = account.split('/')[0].replace(/^uuid:/i, '');
        const norm = normalizeUuid(uuidPart);
        if (norm) return norm;
      }
      const user = /<user>([\s\S]*?)<\/user>/i.exec(block)?.[1]?.trim();
      if (user) {
        const norm = normalizeUuid(user.replace(/^uuid:/i, ''));
        if (norm) return norm;
      }
      return undefined;
    }

    for (const b of items) {
      const sourceAttr = getAttr(b, 'source');
      const isStored = /STORED_MUSIC/i.test(sourceAttr || '') || /<source>STORED_MUSIC<\/source>/i.test(b);
      if (!isStored) continue;
      const id = extractId(b);
      const name = extractName(b) || 'Media Server';
      if (id) servers.push({ id, friendlyName: name });
    }

    if (servers.length > 0) {
      // de-duplicate
      const map = new Map<string, MediaServerBrief>();
      for (const s of servers) if (!map.has(s.id)) map.set(s.id, s);
      return Array.from(map.values());
    }

    // Fallback: try to extract a single server from the whole XML
    const fallbackId = normalizeUuid(xml?.replace(/^uuid:/i, ''));
    const fallbackName = /<friendlyName>([\s\S]*?)<\/friendlyName>/i.exec(xml)?.[1]
      || /<displayName>([\s\S]*?)<\/displayName>/i.exec(xml)?.[1]
      || /<name>([\s\S]*?)<\/name>/i.exec(xml)?.[1]
      || undefined;
    if (fallbackId && fallbackName) {
      return [{ id: fallbackId, friendlyName: fallbackName.trim() }];
    }

    return [];
  } catch (e: any) {
    console.error(`listMediaServers failed for ${ip}:`, e);
    return [];
  }
}

// ---- Media browsing / selection helpers (STORED_MUSIC, SEARCH etc.) ----

export type BrowseParams = {
  source: 'STORED_MUSIC';
  sourceAccount: string; // e.g. "<uuid>/0"
  containerLocation?: string; // when omitted, browse root
  startItem?: number;
  numItems?: number;
};

export type BrowseItem = {
  type: 'container' | 'item';
  title: string;
  location?: string; // for playable items
  containerLocation?: string; // for navigating into containers
};

export async function boseBrowse(ip: string, params: BrowseParams): Promise<BrowseItem[]> {
  const { source, sourceAccount, containerLocation, startItem = 1, numItems = 200 } = params;
  const xml = [`<browse source="${source}" sourceAccount="${escapeXml(sourceAccount)}">`];
  if (containerLocation) xml.push(`<containerLocation>${escapeXml(containerLocation)}</containerLocation>`);
  xml.push(`<startItem>${startItem}</startItem>`);
  xml.push(`<numItems>${numItems}</numItems>`);
  xml.push(`</browse>`);
  const body = xml.join('');
  const host = bracketHostIfNeeded(ip);
  const url = `http://${host}:8090/browse`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body,
      signal: controller.signal
    });
    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      throw new Error(`Browse failed: ${res.status} ${errorText}`);
    }
    const text = await res.text();
    return parseBrowseResponse(text);
  } catch (e: any) {
    console.error(`boseBrowse failed for ${ip}:`, e);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function boseSelectStoredMusic(ip: string, args: { sourceAccount: string; location: string; itemName: string; isPresetable?: boolean }) {
  const host = bracketHostIfNeeded(ip);
  const url = `http://${host}:8090/select`;
  const isPresetable = args.isPresetable ?? true;
  const body =
    `<ContentItem source="STORED_MUSIC" sourceAccount="${escapeXml(args.sourceAccount)}" location="${escapeXml(args.location)}" isPresetable="${isPresetable ? 'true' : 'false'}">` +
    `<itemName>${escapeXml(args.itemName)}</itemName>` +
    `</ContentItem>`;
  await httpPost(ip, '/select', body);
}

export async function setMusicServiceAccount(ip: string, displayName: string, userId: string) {
  const body =
    `<credentials source="STORED_MUSIC" displayName="${escapeXml(displayName)}">` +
    `<user>${escapeXml(userId)}</user>` +
    `<pass/>` +
    `</credentials>`;
  await httpPost(ip, '/setMusicServiceAccount', body);
}

function escapeXml(s: string) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseBrowseResponse(xml: string): BrowseItem[] {
  const items: BrowseItem[] = [];
  // Containers look like: <item type="container" containerLocation="..."> <itemName>Title</itemName>
  const containerRegex = /<item[^>]*\btype="container"[^>]*>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = containerRegex.exec(xml))) {
    const block = m[1];
    const title = /<itemName>([^<]+)<\/itemName>/i.exec(block)?.[1]?.trim() || 'Container';
    const containerLocation = /\bcontainerLocation="([^"]+)"/i.exec(m[0])?.[1];
    items.push({ type: 'container', title, containerLocation });
  }
  // Playable items look like: <item type="track|station" location="..."> <itemName>Title</itemName>
  const itemRegex = /<item[^>]*\btype="(?:track|station|item)"[^>]*>([\s\S]*?)<\/item>/gi;
  while ((m = itemRegex.exec(xml))) {
    const block = m[1];
    const title = /<itemName>([^<]+)<\/itemName>/i.exec(block)?.[1]?.trim() || 'Item';
    const location = /\blocation="([^"]+)"/i.exec(m[0])?.[1];
    items.push({ type: 'item', title, location });
  }
  return items;
}

export async function setZone(masterIp: string, masterMac: string, members: { ip: string; mac: string }[], senderIPAddress?: string): Promise<void> {
  const sender = senderIPAddress || masterIp;
  // Normalize master MAC and ensure master is included as the first member; de-duplicate by MAC
  const normMasterMac = masterMac.trim().toUpperCase();
  const seen = new Set<string>();
  const normMembers = [] as { ip: string; mac: string }[];
  // Ensure master first
  normMembers.push({ ip: masterIp, mac: normMasterMac });
  seen.add(normMasterMac);
  for (const m of members) {
    const macUp = (m.mac || '').trim().toUpperCase();
    if (!macUp || seen.has(macUp)) continue;
    normMembers.push({ ip: m.ip, mac: macUp });
    seen.add(macUp);
  }
  const body = [
    `<zone master="${normMasterMac}" senderIPAddress="${sender}">`,
    ...normMembers.map((m) => `  <member ipaddress="${m.ip}">${m.mac}</member>`),
    `</zone>`
  ].join('\n');
  await httpPost(masterIp, '/setZone', body);
}

export async function addZoneSlave(masterIp: string, masterMac: string, slave: { ip: string; mac: string }): Promise<void> {
  const normMasterMac = (masterMac || '').trim().toUpperCase();
  const normSlaveMac = (slave.mac || '').trim().toUpperCase();
  const body = [
    `<zone master="${normMasterMac}">`,
    `  <member ipaddress="${slave.ip}">${normSlaveMac}</member>`,
    `</zone>`
  ].join('\n');
  await httpPost(masterIp, '/addZoneSlave', body);
}

export async function removeZoneSlave(masterIp: string, masterMac: string, slave: { ip: string; mac: string }): Promise<void> {
  const normMasterMac = (masterMac || '').trim().toUpperCase();
  const normSlaveMac = (slave.mac || '').trim().toUpperCase();
  const body = [
    `<zone master="${normMasterMac}">`,
    `  <member ipaddress="${slave.ip}">${normSlaveMac}</member>`,
    `</zone>`
  ].join('\n');
  await httpPost(masterIp, '/removeZoneSlave', body);
}
