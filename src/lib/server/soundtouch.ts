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
    const meta = parseInfoXml(text);
    return meta;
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
    return await res.text();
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
