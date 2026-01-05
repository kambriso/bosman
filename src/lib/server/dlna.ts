import SSDP from 'node-ssdp';

const { Client: SSDPClient } = SSDP;

export type MediaServer = {
  id: string; // use UDN without 'uuid:'
  friendlyName: string;
  location: string; // LOCATION header of device description
};

function extractHostPortFromLocation(location: string) {
  try {
    const url = new URL(location);
    return { base: `${url.protocol}//${url.host}`, path: url.pathname };
  } catch {
    return null;
  }
}

export async function getMediaServerDescription(location: string) {
  const res = await fetch(location);
  if (!res.ok) throw new Error(`Failed to fetch device description: ${res.status}`);
  const xml = await res.text();
  
  const pick = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)?.[1]?.trim();
  const serviceListMatch = /<serviceList>([\s\S]*?)<\/serviceList>/i.exec(xml)?.[1] || '';
  
  // Find ContentDirectory service
  const services = serviceListMatch.split(/<service>/i).slice(1);
  let controlUrl = '';
  for (const s of services) {
    if (s.includes('urn:schemas-upnp-org:service:ContentDirectory:')) {
      controlUrl = /<controlURL>([\s\S]*?)<\/controlURL>/i.exec(s)?.[1]?.trim() || '';
      break;
    }
  }

  const url = new URL(location);
  return {
    udn: pick('UDN')?.replace(/^uuid:/i, ''),
    friendlyName: pick('friendlyName'),
    controlUrl: controlUrl,
    baseUrl: `${url.protocol}//${url.host}`
  };
}

export async function browseMediaServer(baseUrl: string, controlUrl: string, objectId = '0') {
  const url = `${baseUrl}${controlUrl}`;
  const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"
            s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">
      <ObjectID>${objectId}</ObjectID>
      <BrowseFlag>BrowseDirectChildren</BrowseFlag>
      <Filter>*</Filter>
      <StartingIndex>0</StartingIndex>
      <RequestedCount>200</RequestedCount>
      <SortCriteria></SortCriteria>
    </u:Browse>
  </s:Body>
</s:Envelope>`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      'SOAPAction': '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"'
    },
    body
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Browse failed: ${res.status} ${errorText}`);
  }

  const xml = await res.text();
  return parseSoapBrowseResponse(xml);
}

function parseSoapBrowseResponse(xml: string) {
  // The result is usually XML-encoded inside a <Result> tag
  const resultEncoded = /<Result>([\s\S]*?)<\/Result>/i.exec(xml)?.[1];
  if (!resultEncoded) return [];

  // Decode XML entities (simple version)
  const resultXml = resultEncoded
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

  const items: any[] = [];
  
  // Parse containers
  const containerRegex = /<container\s+([^>]*)>([\s\S]*?)<\/container>/gi;
  let match;
  while ((match = containerRegex.exec(resultXml))) {
    const attrs = match[1];
    const content = match[2];
    const id = /id="([^"]+)"/.exec(attrs)?.[1] || '';
    const childCountStr = /childCount="([^"]+)"/.exec(attrs)?.[1];
    const childCount = childCountStr ? parseInt(childCountStr, 10) : undefined;
    const title = /<dc:title>([\s\S]*?)<\/dc:title>/i.exec(content)?.[1] || 'Unknown';
    items.push({
      type: 'container',
      title,
      id,
      objectId: id, // For DLNA we use objectId
      childCount
    });
  }

  // Parse items
  const itemRegex = /<item\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/item>/gi;
  while ((match = itemRegex.exec(resultXml))) {
    const id = match[1];
    const content = match[2];
    const title = /<dc:title>([\s\S]*?)<\/dc:title>/i.exec(content)?.[1] || 'Unknown';
    const resUrl = /<res[^>]*>([\s\S]*?)<\/res>/i.exec(content)?.[1];
    items.push({
      type: 'item',
      title,
      id,
      location: resUrl,
      objectId: id
    });
  }

  return items;
}

function parseDeviceDescription(xml: string): { udn?: string; friendlyName?: string; isMediaServer: boolean } {
  const pick = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)?.[1]?.trim();
  const udn = pick('UDN') || pick('udn') || undefined;
  const friendlyName = pick('friendlyName') || pick('modelName') || 'Media Server';
  // Detect MediaServer anywhere in the device/embedded device list
  const isMediaServer = /<deviceType>\s*urn:schemas-upnp-org:device:MediaServer:\d+\s*<\/deviceType>/i.test(xml);
  return { udn: udn?.replace(/^uuid:/i, ''), friendlyName, isMediaServer };
}

export async function discoverMediaServers(timeoutMs = 5500): Promise<MediaServer[]> {
  const client = new SSDPClient({ explicitSocketBind: true });
  const locations = new Set<string>();

  const onResponse = (headers: any) => {
    const loc = headers?.LOCATION || headers?.Location || headers?.location;
    if (!loc || typeof loc !== 'string') return;
    // Accept all responses with LOCATION; we'll filter by device description later
    locations.add(loc);
  };

  client.on('response', onResponse);
  try {
    // Probe a few common ST targets to increase hit-rate across implementations
    client.search('urn:schemas-upnp-org:device:MediaServer:1');
    client.search('urn:schemas-upnp-org:service:ContentDirectory:1');
    client.search('upnp:rootdevice');
    client.search('ssdp:all');
    await new Promise((r) => setTimeout(r, timeoutMs));
  } finally {
    client.removeListener('response', onResponse);
    try { client.stop(); } catch {}
  }

  const results: MediaServer[] = [];
  await Promise.all(
    Array.from(locations).map(async (loc) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(loc, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`Failed to fetch ${loc}: ${res.status}`);
        const xml = await res.text();
        const meta = parseDeviceDescription(xml);
        // Only keep devices that actually describe a MediaServer
        if (meta.isMediaServer && meta.udn) {
          results.push({ id: meta.udn, friendlyName: meta.friendlyName || 'Media Server', location: loc });
        }
      } catch (e: any) {
        console.warn(`discoverMediaServers: failed to probe ${loc}:`, e?.message || e);
      }
    })
  );

  // De-duplicate by id
  const byId = new Map<string, MediaServer>();
  for (const s of results) if (!byId.has(s.id)) byId.set(s.id, s);
  return Array.from(byId.values());
}
