import SSDP from 'node-ssdp';
const { Client: SSDPClient } = SSDP;

export type DiscoveredDevice = {
  ip: string;
  name?: string;
  deviceID?: string;
  type?: string;
  mac?: string;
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
  const pick = (tag: string) => xml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'i'))?.[1];
  return {
    name: (pick('name') ?? pick('friendlyName'))?.trim(),
    deviceID: (pick('deviceID') ?? pick('udn')?.replace('uuid:', ''))?.trim(),
    type: (pick('type') ?? pick('modelName') ?? 'SoundTouch')?.trim(),
    mac: (pick('mac') ?? pick('macAddress'))?.trim()
  } as Partial<DiscoveredDevice>;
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
