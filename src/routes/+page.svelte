<script lang="ts">
  import { onMount } from 'svelte';
  import { Button, Card, Spinner, Alert, Accordion, AccordionItem } from 'flowbite-svelte';

  type Device = {
    name: string;
    ip: string;
    mac?: string;
    type?: string;
    deviceID?: string;
  };

  type ZoneInfo = {
    master: string; // master MAC
    members: { ip: string; mac: string }[];
  } | null;

  let devices: Device[] = [];
  let loading = false;
  let error: string | null = null;
  let powering: Record<string, boolean> = {};

  // Zone UI state per device ip
  let zoneLoading: Record<string, boolean> = {};
  let zoneError: Record<string, string | null> = {};
  let zoneByIp: Record<string, ZoneInfo> = {};
  let addSelection: Record<string, string> = {}; // per master ip -> selected device ip
  let zoneActing: Record<string, boolean> = {}; // actions busy per master ip
  let addActing: Record<string, boolean> = {}; // busy state per master->slave key
  // Track first-time expansion to auto-load zone once per device
  let firstOpened: Record<string, boolean> = {};

  // Global zones per device IP to determine availability across zones
  let allZonesByIp: Record<string, ZoneInfo> = {};
  let allZonesLoading = false;

  // Eagerly import all device assets as URLs (handled by Vite)
  const assetUrls = import.meta.glob('../assets/*.{png,jpg,jpeg,svg}', { eager: true, as: 'url' }) as Record<string, string>;

  // Build a lookup of best (svg>png>jpg>jpeg) by base name without extension
  const extPriority: Record<string, number> = { svg: 4, png: 3, jpg: 2, jpeg: 1 };
  const assetsByBase = new Map<string, string>();
  for (const [path, url] of Object.entries(assetUrls)) {
    const fname = path.split('/').pop()!; // e.g., "SoundTouch 20.svg"
    const lastDot = fname.lastIndexOf('.');
    const base = lastDot >= 0 ? fname.slice(0, lastDot) : fname;
    const ext = lastDot >= 0 ? fname.slice(lastDot + 1).toLowerCase() : '';
    const current = assetsByBase.get(base);
    const currentExt = current ? current.split('.').pop()?.toLowerCase() ?? '' : '';
    const curPriority = currentExt ? extPriority[currentExt] ?? 0 : 0;
    const newPriority = extPriority[ext] ?? 0;
    if (!current || newPriority > curPriority) {
      assetsByBase.set(base, url);
    }
  }

  function getDeviceImage(d: Device): string | undefined {
    const display = (d.type || d.name || '').toLowerCase();

    // Try to detect specific models first
    const candidates: string[] = [];
    if (display.includes('wave')) candidates.push('Bose Wave SoundTouch');
    if (display.includes('30')) candidates.push('SoundTouch 30');
    if (display.includes('20')) candidates.push('SoundTouch 20');
    if (display.includes('10')) candidates.push('SoundTouch 10');

    // If no explicit model detected, try generic SoundTouch
    if (candidates.length === 0) {
      // Prefer 20 as a neutral default if available
      candidates.push('SoundTouch 20', 'SoundTouch 30', 'SoundTouch 10', 'Bose Wave SoundTouch');
    }

    for (const base of candidates) {
      const url = assetsByBase.get(base);
      if (url) return url;
    }

    // Fallback: any asset that starts with SoundTouch
    for (const [base, url] of assetsByBase) {
      if (base.toLowerCase().startsWith('soundtouch')) return url;
    }

    // Final fallback: return undefined; UI will handle absence
    return undefined;
  }

  async function discover() {
    loading = true;
    error = null;
    devices = [];
    try {
      const res = await fetch('/api/devices');
      if (!res.ok) throw new Error(`Discovery failed: ${res.status}`);
      const data = await res.json();
      devices = data.devices ?? [];
      // After discovery, refresh zones knowledge to compute availability
      await refreshAllZones();
    } catch (e: any) {
      error = e?.message ?? 'Unknown error';
    } finally {
      loading = false;
    }
  }

  async function power(d: Device) {
    try {
      powering[d.ip] = true;
      const res = await fetch(`/api/power/${encodeURIComponent(d.ip)}`, { method: 'POST' });
      if (!res.ok && res.status !== 204) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Power API failed: ${res.status} ${msg}`);
      }
    } catch (e) {
      console.error('Power command failed', e);
    } finally {
      powering[d.ip] = false;
    }
  }

  function nameForDevice(dev?: Device | null) {
    if (!dev) return 'Unknown';
    return `${dev.name || 'Device'} — ${dev.ip}`;
  }

  function findDeviceByIp(ip: string): Device | undefined {
    return devices.find((d) => d.ip === ip);
  }
  function findDeviceByMac(mac: string): Device | undefined {
    return devices.find((d) => d.mac && d.mac.toLowerCase() === mac.toLowerCase());
  }

  async function refreshAllZones() {
    allZonesLoading = true;
    const results: Record<string, ZoneInfo> = {};
    try {
      await Promise.all(
        devices.map(async (dev) => {
          try {
            const res = await fetch(`/api/zone/${encodeURIComponent(dev.ip)}`);
            if (res.ok) {
              const z = (await res.json()) as ZoneInfo;
              if (z) results[dev.ip] = z;
            }
          } catch (e) {
            // ignore per device errors
          }
        })
      );
      allZonesByIp = results;
    } finally {
      allZonesLoading = false;
    }
  }

  function macOf(dev?: Device | null): string | undefined {
    return dev?.mac?.toLowerCase();
  }

  function isInCurrentZone(master: Device, dev: Device): boolean {
    const zone = zoneByIp[master.ip];
    if (!zone) return false;
    const m = macOf(dev);
    if (!m) return false;
    return !!zone.members.find((mem) => mem.mac.toLowerCase() === m);
  }

  function engagedElsewhere(master: Device, dev: Device): boolean {
    const devMac = macOf(dev);
    if (!devMac) return false;
    // Allowed if already in current master's zone
    if (isInCurrentZone(master, dev)) return false;
    // Look at all known zones and see if dev is in any with different master
    for (const [, zone] of Object.entries(allZonesByIp)) {
      if (!zone) continue;
      // Ignore singleton or invalid zones (only itself or unknown master) — those are effectively "not grouped"
      if (!zone.master || zone.members.length <= 1) continue;
      const inThatZone = zone.members.some((m) => m.mac.toLowerCase() === devMac);
      if (!inThatZone) continue;
      // Find current master's mac
      const masterMac = macOf(master);
      // If we don't know current master's mac, and the device is confirmed in some multi-member zone, treat it as engaged
      if (!masterMac) return true;
      if (zone.master.toLowerCase() !== masterMac) return true;
    }
    return false;
  }

  async function loadZone(master: Device) {
    zoneError[master.ip] = null;
    zoneLoading[master.ip] = true;
    try {
      const res = await fetch(`/api/zone/${encodeURIComponent(master.ip)}`);
      if (!res.ok) throw new Error(`Zone fetch failed: ${res.status}`);
      zoneByIp[master.ip] = await res.json();
      // Also refresh global zones to update availability markers
      await refreshAllZones();
    } catch (e: any) {
      zoneError[master.ip] = e?.message ?? 'Failed to load zone';
    } finally {
      zoneLoading[master.ip] = false;
    }
  }

  function handleAccordionOpen(master: Device) {
    // Auto-load zone on first expand if not already loaded or loading
    if (!firstOpened[master.ip]) {
      firstOpened[master.ip] = true;
      if (!zoneByIp[master.ip] && !zoneLoading[master.ip]) {
        // Fire-and-forget; UI will show loading spinner on the Load button if visible
        loadZone(master);
      }
    }
  }

  function memberDevices(master: Device): Device[] {
    const zone = zoneByIp[master.ip];
    if (!zone) return [];
    return zone.members
      .map((m) => findDeviceByMac(m.mac) || findDeviceByIp(m.ip) || ({ ip: m.ip, mac: m.mac, name: '' } as Device))
      .filter(Boolean) as Device[];
  }

  function notInZoneOptions(master: Device): Device[] {
    const zone = zoneByIp[master.ip];
    const takenIps = new Set<string>(zone?.members.map((m) => m.ip));
    return devices.filter((d) => d.ip !== master.ip && !takenIps.has(d.ip));
  }

  async function addMember(master: Device) {
    const zone = zoneByIp[master.ip];
    const selectedIp = addSelection[master.ip];
    if (!zone) return;
    if (!master.mac) {
      zoneError[master.ip] = 'Master MAC unknown; cannot add member.';
      return;
    }
    const slave = devices.find((d) => d.ip === selectedIp);
    if (!slave || !slave.mac) {
      zoneError[master.ip] = 'Selected device MAC unknown; cannot add member.';
      return;
    }
    zoneActing[master.ip] = true;
    try {
      const res = await fetch(`/api/zone/${encodeURIComponent(master.ip)}?action=add`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ masterMac: master.mac, slave: { ip: slave.ip, mac: slave.mac } })
      });
      if (!res.ok && res.status !== 204) throw new Error(`Add failed: ${res.status}`);
      await loadZone(master);
    } catch (e: any) {
      zoneError[master.ip] = e?.message ?? 'Add failed';
    } finally {
      zoneActing[master.ip] = false;
    }
  }

  async function addMemberFor(master: Device, slave: Device) {
    const zone = zoneByIp[master.ip];
    if (!zone) return;
    if (!master.mac) {
      zoneError[master.ip] = 'Master MAC unknown; cannot add member.';
      return;
    }
    if (!slave || !slave.mac) {
      zoneError[master.ip] = 'Selected device MAC unknown; cannot add member.';
      return;
    }
    const key = `${master.ip}|${slave.ip}`;
    addActing[key] = true;
    zoneActing[master.ip] = true;
    try {
      const res = await fetch(`/api/zone/${encodeURIComponent(master.ip)}?action=add`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ masterMac: master.mac, slave: { ip: slave.ip, mac: slave.mac } })
      });
      if (!res.ok && res.status !== 204) throw new Error(`Add failed: ${res.status}`);
      await loadZone(master);
    } catch (e: any) {
      zoneError[master.ip] = e?.message ?? 'Add failed';
    } finally {
      delete addActing[key];
      zoneActing[master.ip] = false;
    }
  }

  async function removeMember(master: Device, member: { ip: string; mac: string }) {
    if (!master.mac) {
      zoneError[master.ip] = 'Master MAC unknown; cannot remove member.';
      return;
    }
    zoneActing[master.ip] = true;
    try {
      const res = await fetch(`/api/zone/${encodeURIComponent(master.ip)}?action=remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ masterMac: master.mac, slave: member })
      });
      if (!res.ok && res.status !== 204) throw new Error(`Remove failed: ${res.status}`);
      await loadZone(master);
    } catch (e: any) {
      zoneError[master.ip] = e?.message ?? 'Remove failed';
    } finally {
      zoneActing[master.ip] = false;
    }
  }

  async function addAll(master: Device) {
    const zone = zoneByIp[master.ip];
    if (!master.mac) {
      zoneError[master.ip] = 'Master MAC unknown; cannot set zone.';
      return;
    }
    // Build members: include master + every device that has a mac
    const members = devices
      .filter((d) => d.mac)
      .map((d) => ({ ip: d.ip, mac: d.mac! }));
    // Ensure master included
    if (!members.find((m) => m.mac.toLowerCase() === master.mac!.toLowerCase())) {
      members.unshift({ ip: master.ip, mac: master.mac! });
    }
    zoneActing[master.ip] = true;
    try {
      const res = await fetch(`/api/zone/${encodeURIComponent(master.ip)}?action=set`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ masterMac: master.mac, members })
      });
      if (!res.ok && res.status !== 204) throw new Error(`Set failed: ${res.status}`);
      await loadZone(master);
    } catch (e: any) {
      zoneError[master.ip] = e?.message ?? 'Set zone failed';
    } finally {
      zoneActing[master.ip] = false;
    }
  }

  onMount(() => {
    discover();
  });
</script>

<div class="min-h-screen bg-gray-50 text-gray-900">
  <div class="mx-auto max-w-5xl p-6">
    <div class="flex items-center justify-between">
      <h1 class="text-2xl font-bold">BosMan — Bose SoundTouch Devices</h1>
      <Button color="blue" onclick={discover} outline disabled={loading}>
        {#if loading}
          <Spinner size="6" class="mr-2" /> Scanning...
        {:else}
          Discover Devices
        {/if}
      </Button>
    </div>

    {#if error}
      <div class="mt-4">
        <Alert color="red">{error}</Alert>
      </div>
    {/if}

    <div class="mt-6">
      {#if loading && devices.length === 0}
        <Card>
          <div class="flex items-center">
            <Spinner size="8" class="mr-3" />
            <div>Searching your local network for Bose SoundTouch devices...</div>
          </div>
        </Card>
      {/if}

      {#if devices.length > 0}
        <Accordion>
          {#each devices as d}
            <AccordionItem>
              {#snippet header()}
                <div class="flex w-full items-center justify-between gap-3" on:click={() => handleAccordionOpen(d)}>
                  <div class="flex items-center gap-3">
                    {#if getDeviceImage(d)}
                      <img src={getDeviceImage(d)} alt={`Image of ${d.type || d.name || 'SoundTouch'}`} class="h-8 w-8 shrink-0 object-contain" />
                    {/if}
                    <span>{`${d.name || 'Unknown Device'} — ${d.ip}`}</span>
                  </div>
                  <Button color="red" size="xs" outline onclick={() => power(d)} disabled={powering[d.ip]} aria-label="Power">
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                      <path d="M12 3v9" />
                      <path d="M18.364 5.636a9 9 0 11-12.728 0" />
                    </svg>
                  </Button>
                </div>
              {/snippet}
              <p class="mb-2 text-gray-500 dark:text-gray-400">Type: {d.type || 'SoundTouch'}</p>
              <p class="mb-2 text-gray-500 dark:text-gray-400">IP: {d.ip}</p>
              {#if d.deviceID}
                <p class="mb-2 text-gray-500 dark:text-gray-400">Device ID: {d.deviceID}</p>
              {/if}
              {#if d.mac}
                <p class="mb-2 text-gray-500 dark:text-gray-400">MAC: {d.mac}</p>
              {/if}

              <div class="mt-4 rounded border border-gray-200 bg-white p-3">
                <div class="mb-2 flex items-center justify-between">
                  <h3 class="font-semibold">Zone</h3>
                  <div class="flex gap-2">
                    <Button size="xs" color="light" onclick={() => loadZone(d)} disabled={zoneLoading[d.ip]}>
                      {#if zoneLoading[d.ip]}
                        <Spinner size="4" class="mr-1" />
                      {/if}
                      {zoneByIp[d.ip] ? 'Refresh' : 'Load'} Zone
                    </Button>
                    <Button size="xs" color="blue" outline onclick={() => addAll(d)} disabled={zoneActing[d.ip] || !d.mac || devices.length <= 1}>
                      Add all to this device
                    </Button>
                  </div>
                </div>

                {#if zoneError[d.ip]}
                  <Alert color="red" class="mb-2">{zoneError[d.ip]}</Alert>
                {/if}

                {#if zoneByIp[d.ip]}
                  <!-- Current members -->
                  <div class="mb-3">
                    <div class="mb-1 text-sm text-gray-600">Current members:</div>
                    {#if memberDevices(d).length > 0}
                      <ul class="space-y-1">
                        {#each zoneByIp[d.ip]?.members as m}
                          <li class="flex items-center justify-between rounded border border-gray-100 px-2 py-1">
                            <div class="flex min-w-0 items-center gap-2">
                              <div class="truncate">
                                {#if findDeviceByMac(m.mac)}
                                  {nameForDevice(findDeviceByMac(m.mac))}
                                {:else}
                                  {m.ip} — {m.mac}
                                {/if}
                              </div>
                              {#if zoneByIp[d.ip]?.master && zoneByIp[d.ip]?.master.toLowerCase() === m.mac.toLowerCase()}
                                <span class="ml-2 rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-600">master</span>
                              {/if}
                            </div>
                            <Button size="xs" color="red" outline disabled={zoneActing[d.ip] || (zoneByIp[d.ip]?.master && zoneByIp[d.ip]?.master.toLowerCase() === m.mac.toLowerCase())} onclick={() => removeMember(d, m)}>
                              Remove
                            </Button>
                          </li>
                        {/each}
                      </ul>
                    {:else}
                      <div class="text-sm text-gray-500">No members listed.</div>
                    {/if}
                  </div>
                {:else}
                  <div class="text-sm text-gray-500">Zone data not loaded.</div>
                {/if}

                <!-- Devices list with availability and plus to add (always shown) -->
                <div class="mt-3">
                  <div class="mb-1 flex items-center justify-between text-sm text-gray-600">
                    <span>Devices</span>
                    {#if zoneByIp[d.ip]}
                      <Button size="xs" color="light" outline onclick={refreshAllZones} disabled={allZonesLoading}>
                        {#if allZonesLoading}
                          <Spinner size="4" class="mr-1" />
                        {/if}
                        Refresh availability
                      </Button>
                    {/if}
                  </div>
                  {#if devices.filter((opt) => opt.ip !== d.ip).length > 0}
                    <ul class="space-y-1">
                      {#each devices.filter((opt) => opt.ip !== d.ip) as opt (opt.ip)}
                        {#key opt.ip}
                        <li class="flex items-center justify-between rounded border border-gray-100 px-2 py-1" class:opacity-50={zoneByIp[d.ip] && engagedElsewhere(d, opt)}>
                          <div class="flex min-w-0 items-center gap-2">
                            <div class="truncate">{nameForDevice(opt)}</div>
                            {#if zoneByIp[d.ip] && isInCurrentZone(d, opt)}
                              <span class="ml-2 rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-600">member</span>
                            {/if}
                            {#if zoneByIp[d.ip] && engagedElsewhere(d, opt) && !isInCurrentZone(d, opt)}
                              <span class="ml-2 rounded bg-yellow-100 px-2 py-0.5 text-xs text-yellow-700">in another zone</span>
                            {/if}
                          </div>
                          {#if zoneByIp[d.ip] && !isInCurrentZone(d, opt) && !engagedElsewhere(d, opt)}
                            <Button
                              size="xs"
                              color="green"
                              outline
                              title={!opt.mac ? 'MAC unknown; cannot add' : 'Add this device to zone'}
                              onclick={() => addMemberFor(d, opt)}
                              disabled={zoneActing[d.ip] || !d.mac || !opt.mac || addActing[`${d.ip}|${opt.ip}`]}
                            >
                              {#if addActing[`${d.ip}|${opt.ip}`]}
                                <Spinner size="4" class="mr-1" />
                              {/if}
                              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                                <path d="M12 5v14" />
                                <path d="M5 12h14" />
                              </svg>
                            </Button>
                          {/if}
                        </li>
                        {/key}
                      {/each}
                    </ul>
                  {:else}
                    <div class="text-sm text-gray-500">No other devices.</div>
                  {/if}

                  {#if !zoneByIp[d.ip]}
                    <div class="mt-2 text-xs text-gray-500">Availability updates after loading zone info.</div>
                  {/if}
                </div>
              </div>
            </AccordionItem>
          {/each}
        </Accordion>
      {/if}
    </div>

    {#if !loading && devices.length === 0}
      <div class="mt-10 text-center text-gray-600">No devices found yet. Make sure your Bose SoundTouch is on the same network and try again.</div>
    {/if}
  </div>
</div>
