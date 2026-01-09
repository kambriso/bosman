/*
 * Copyright (c) 2026 Kambrium Software GmbH
 * Licensed under the MIT License.
 */

import SSDP from 'node-ssdp';
import { XMLParser } from 'fast-xml-parser';

const { Client: SSDPClient } = SSDP;
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true
});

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
  const obj = parser.parse(xml);
  const device = obj?.root?.device || obj?.device;

  const findService = (services: any, type: string) => {
    if (!services?.service) return null;
    const list = Array.isArray(services.service) ? services.service : [services.service];
    return list.find((s: any) => s.serviceType?.includes(type));
  };

  const contentDirectory = findService(device?.serviceList, 'ContentDirectory');
  const controlUrl = contentDirectory?.controlURL || '';

  const url = new URL(location);
  return {
    udn: (device?.UDN || '').replace(/^uuid:/i, ''),
    friendlyName: device?.friendlyName || '',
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
  const obj = parser.parse(xml);
  const resultEncoded = obj?.Envelope?.Body?.BrowseResponse?.Result || obj?.Body?.BrowseResponse?.Result;
  if (!resultEncoded) return [];

  const resultXml = parser.parse(resultEncoded);
  const root = resultXml?.['DIDL-Lite'] || resultXml;
  const items: any[] = [];

  const containers = root?.container ? (Array.isArray(root.container) ? root.container : [root.container]) : [];
  for (const c of containers) {
    items.push({
      type: 'container',
      title: c.title || 'Unknown',
      id: c.id || '',
      objectId: c.id || '',
      childCount: c.childCount ? Number.parseInt(c.childCount, 10) : undefined
    });
  }

  const rawItems = root?.item ? (Array.isArray(root.item) ? root.item : [root.item]) : [];
  for (const i of rawItems) {
    items.push({
      type: 'item',
      title: i.title || 'Unknown',
      id: i.id || '',
      location: i.res,
      objectId: i.id || ''
    });
  }

  return items;
}

function parseDeviceDescription(xml: string): { udn?: string; friendlyName?: string; isMediaServer: boolean } {
  const obj = parser.parse(xml);
  const device = obj?.root?.device || obj?.device;
  const udn = device?.UDN || device?.udn;
  const friendlyName = device?.friendlyName || device?.modelName || 'Media Server';
  
  // Detect MediaServer anywhere in the XML
  const isMediaServer = /<deviceType>\s*urn:schemas-upnp-org:device:MediaServer:\d+\s*<\/deviceType>/i.test(xml);
  return { udn: (udn || '').replace(/^uuid:/i, ''), friendlyName, isMediaServer };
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
