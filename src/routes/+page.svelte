<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { Button, Card, Spinner, Alert, Accordion, AccordionItem, Tabs, TabItem, Range } from 'flowbite-svelte';
  import ZoneManager from '$lib/components/ZoneManager.svelte';
  import DeviceMediaServerTab from '$lib/components/DeviceMediaServerTab.svelte';
  import { BoseWebSocketClient } from '$lib/utils/boseWebSocket';
  import type { NowPlayingInfo, VolumeInfo, Preset, ZoneInfo } from '$lib/utils/boseShared';

  type Device = {
    name: string;
    ip: string;
    mac?: string;
    type?: string;
    deviceID?: string;
    nowPlaying?: NowPlayingInfo | null;
    volume?: VolumeInfo | null;
    presets?: Preset[] | null;
  };

  let devices = $state<Device[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let powering = $state<Record<string, boolean>>({});
  let wsClients = new Map<string, BoseWebSocketClient>();
  let pollingIntervals = new Map<string, any>();

  // Zone functionality moved into ZoneManager component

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
    
    // Cleanup old WS clients and polling
    wsClients.forEach(client => client.disconnect());
    wsClients.clear();
    pollingIntervals.forEach(interval => clearInterval(interval));
    pollingIntervals.clear();

    devices = [];
    try {
      const res = await fetch('/api/devices');
      if (!res.ok) throw new Error(`Discovery failed: ${res.status}`);
      const data = await res.json();
      devices = (data.devices ?? []).map((d: any) => ({ ...d, nowPlaying: null, volume: null, presets: [] }));
      
      // Setup WS clients for each device
      devices.forEach(d => {
        const client = new BoseWebSocketClient(d.ip, (update) => {
          const index = devices.findIndex(dev => dev.ip === d.ip);
          if (index !== -1) {
            if (update.nowPlaying) devices[index].nowPlaying = update.nowPlaying;
            if (update.volume) devices[index].volume = update.volume;
            if (update.presetsChanged) updatePresets(devices[index]);
          }
        }, (connected) => {
          if (connected) {
            stopPolling(d.ip);
          } else {
            console.log(`WebSocket status for ${d.ip}: disconnected. Starting/keeping polling.`);
            startPolling(d);
          }
        });
        client.connect();
        wsClients.set(d.ip, client);
        
        // Initially, if not connected (which it won't be yet), we might want to start polling
        // but client.connect() is async-ish. The callback will handle it.
      });

      // Fetch initial state for all devices sequentially to avoid burst of requests
      for (const d of devices) {
        await updateNowPlaying(d);
        await updateVolume(d);
        // Presets are fetched lazily when needed or via WS notification
      }
    } catch (e: any) {
      error = e?.message ?? 'Unknown error';
    } finally {
      loading = false;
    }
  }

  async function updateNowPlaying(d: Device) {
    try {
      const res = await fetch(`/api/nowplaying/${encodeURIComponent(d.ip)}`);
      if (res.ok) {
        const data = await res.json();
        const index = devices.findIndex(dev => dev.ip === d.ip);
        if (index !== -1) {
          devices[index].nowPlaying = data.nowPlaying;
        }
      }
    } catch (e) {
      console.error(`Failed to update nowPlaying for ${d.ip}`, e);
    }
  }

  async function updateVolume(d: Device) {
    try {
      const res = await fetch(`/api/volume/${encodeURIComponent(d.ip)}`);
      if (res.ok) {
        const data = await res.json();
        const index = devices.findIndex(dev => dev.ip === d.ip);
        if (index !== -1) {
          devices[index].volume = data.volume;
        }
      }
    } catch (e) {
      console.error(`Failed to update volume for ${d.ip}`, e);
    }
  }

  async function updatePresets(d: Device) {
    try {
      const res = await fetch(`/api/presets/${encodeURIComponent(d.ip)}`);
      if (res.ok) {
        const data = await res.json();
        const index = devices.findIndex(dev => dev.ip === d.ip);
        if (index !== -1) {
          devices[index].presets = data.presets;
        }
      }
    } catch (e) {
      console.error(`Failed to update presets for ${d.ip}`, e);
    }
  }

  function startPolling(d: Device) {
    if (pollingIntervals.has(d.ip)) return;
    console.log(`Starting fallback polling for ${d.ip}`);
    // Poll every 60 seconds as a fallback
    const interval = setInterval(() => {
      updateNowPlaying(d);
      updateVolume(d);
    }, 60000);
    pollingIntervals.set(d.ip, interval);
  }

  function stopPolling(ip: string) {
    if (pollingIntervals.has(ip)) {
      console.log(`Stopping fallback polling for ${ip}`);
      clearInterval(pollingIntervals.get(ip));
      pollingIntervals.delete(ip);
    }
  }

  async function setDeviceVolume(d: Device, volume: number) {
    try {
      const res = await fetch(`/api/volume/${encodeURIComponent(d.ip)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ volume })
      });
      if (res.ok) {
        // Optimistically update
        const index = devices.findIndex(dev => dev.ip === d.ip);
        if (index !== -1 && devices[index].volume) {
          devices[index].volume!.target = volume;
          devices[index].volume!.actual = volume;
        }
      }
    } catch (e) {
      console.error(`Failed to set volume for ${d.ip}`, e);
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
      // Update state after a short delay
      setTimeout(() => {
        updateNowPlaying(d);
        updateVolume(d);
        updatePresets(d);
      }, 1000);
    } catch (e) {
      console.error('Power command failed', e);
    } finally {
      powering[d.ip] = false;
    }
  }

  async function selectPreset(d: Device, presetId: number) {
    try {
      await fetch(`/api/key/${encodeURIComponent(d.ip)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: `PRESET_${presetId}` })
      });
      setTimeout(() => updateNowPlaying(d), 1000);
    } catch (e) {
      console.error(`Failed to select preset ${presetId} for ${d.ip}`, e);
    }
  }

  async function storeCurrentAsPreset(d: Device, presetId: number) {
    if (!d.nowPlaying) return;
    try {
      const res = await fetch(`/api/presets/${encodeURIComponent(d.ip)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: presetId, item: d.nowPlaying })
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Store preset failed: ${res.status} ${msg}`);
      }
      await updatePresets(d);
    } catch (e) {
      console.error(`Failed to store preset ${presetId} for ${d.ip}`, e);
    }
  }

  async function play(d: Device) {
    try {
      await fetch(`/api/play/${encodeURIComponent(d.ip)}`, { method: 'POST' });
      await updateNowPlaying(d);
    } catch (e) {
      console.error('Play command failed', e);
    }
  }

  async function pause(d: Device) {
    try {
      await fetch(`/api/pause/${encodeURIComponent(d.ip)}`, { method: 'POST' });
      await updateNowPlaying(d);
    } catch (e) {
      console.error('Pause command failed', e);
    }
  }

  async function stop(d: Device) {
    try {
      await fetch(`/api/stop/${encodeURIComponent(d.ip)}`, { method: 'POST' });
      await updateNowPlaying(d);
    } catch (e) {
      console.error('Stop command failed', e);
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

  onMount(() => {
    discover();
    return () => {
      wsClients.forEach(client => client.disconnect());
      pollingIntervals.forEach(interval => clearInterval(interval));
    };
  });

  onDestroy(() => {
    wsClients.forEach(client => client.disconnect());
    pollingIntervals.forEach(interval => clearInterval(interval));
  });

  // Media-Server-UI ist in eine eigene Geräte-Tab-Komponente ausgelagert
</script>

<div class="min-h-screen bg-gray-50 text-gray-900">
  <div class="mx-auto max-w-5xl p-6">
    <h1 class="text-2xl font-bold">BosMan</h1>

    <Tabs class="mt-4">
      <TabItem open title="Geräte">
        <div class="flex items-center justify-between">
          <h2 class="text-xl font-semibold">Bose SoundTouch Devices</h2>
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
                <AccordionItem onopen={() => { if (!d.presets || d.presets.length === 0) updatePresets(d); }}>
                  {#snippet header()}
                    <div class="flex w-full items-center justify-between gap-3">
                      <div class="flex items-center gap-3">
                        <Button color={d.nowPlaying && d.nowPlaying.source !== 'STANDBY' ? 'green' : 'red'} size="xs" outline onclick={(e) => { e.stopPropagation(); power(d); }} disabled={powering[d.ip]} aria-label="Power">
                          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                            <path d="M12 3v9" />
                            <path d="M18.364 5.636a9 9 0 11-12.728 0" />
                          </svg>
                        </Button>
                        {#if getDeviceImage(d)}
                          <img src={getDeviceImage(d)} alt={`Image of ${d.type || d.name || 'SoundTouch'}`} class="h-8 w-8 shrink-0 object-contain" />
                        {/if}
                        <span>{`${d.name || 'Unknown Device'} — ${d.ip}`}</span>
                        {#if d.nowPlaying && d.nowPlaying.track}
                          <span class="text-xs text-gray-500 italic truncate max-w-xs">
                            — {d.nowPlaying.track} {d.nowPlaying.artist ? `by ${d.nowPlaying.artist}` : ''}
                          </span>
                        {/if}
                      </div>
                    </div>
                  {/snippet}
                  <Tabs>
                    <TabItem open title="Overview">
                      <div class="mt-2 flex flex-col md:flex-row gap-6">
                        <div class="space-y-2 text-gray-600 flex-1">
                          <p>Type: {d.type || 'SoundTouch'}</p>
                          <p>IP: {d.ip}</p>
                          {#if d.deviceID}
                            <p>Device ID: {d.deviceID}</p>
                          {/if}
                          {#if d.mac}
                            <p>MAC: {d.mac}</p>
                          {/if}

                          {#if d.volume}
                            <div class="mt-4 p-3 bg-white rounded-lg border border-gray-200 shadow-sm">
                              <div class="flex items-center justify-between mb-2">
                                <span class="text-sm font-semibold text-gray-500 uppercase">Volume</span>
                                <span class="text-sm font-bold">{d.volume.actual}%</span>
                              </div>
                              <Range
                                id={`volume-${d.ip}`}
                                min="0"
                                max="100"
                                value={d.volume.target}
                                onchange={(e) => {
                                  // @ts-ignore
                                  const val = parseInt(e.target.value, 10);
                                  setDeviceVolume(d, val);
                                }}
                              />
                            </div>
                          {/if}

                          {#if d.presets && d.presets.length > 0}
                            <div class="mt-4 p-3 bg-white rounded-lg border border-gray-200 shadow-sm">
                              <span class="text-sm font-semibold text-gray-500 uppercase block mb-2">Presets</span>
                              <div class="grid grid-cols-3 gap-2">
                                {#each [1, 2, 3, 4, 5, 6] as id}
                                  {@const preset = d.presets.find(p => p.id === id)}
                                  <Button
                                    size="xs"
                                    color={preset ? 'blue' : 'light'}
                                    outline={!preset}
                                    class="truncate"
                                    onclick={() => selectPreset(d, id)}
                                    title={preset?.itemName || `Preset ${id}`}
                                  >
                                    {id}
                                  </Button>
                                {/each}
                              </div>
                            </div>
                          {/if}
                        </div>
                        
                        {#if d.nowPlaying && d.nowPlaying.source !== 'STANDBY'}
                          <div class="flex-1 bg-white p-4 rounded-lg border border-gray-200 shadow-sm">
                            <h4 class="text-sm font-semibold text-gray-500 uppercase tracking-wider mb-2">Now Playing</h4>
                            <div class="flex gap-4">
                              {#if d.nowPlaying.art}
                                <img src={d.nowPlaying.art} alt="Album Art" class="h-20 w-20 rounded shadow-sm object-cover" />
                              {/if}
                              <div class="flex-1 min-w-0">
                                <p class="font-bold text-gray-900 truncate">{d.nowPlaying.track || d.nowPlaying.itemName || 'Unknown Track'}</p>
                                <p class="text-gray-600 truncate">{d.nowPlaying.artist || d.nowPlaying.stationName || ''}</p>
                                {#if d.nowPlaying.album}
                                  <p class="text-xs text-gray-500 truncate">{d.nowPlaying.album}</p>
                                {/if}
                                <div class="mt-2 flex items-center gap-2">
                                  <span class="px-2 py-0.5 bg-blue-100 text-blue-800 text-[10px] font-medium rounded uppercase">{d.nowPlaying.source}</span>
                                  {#if d.nowPlaying.playStatus}
                                    <span class="text-xs text-gray-400 font-medium uppercase">{d.nowPlaying.playStatus.replace('_STATE', '')}</span>
                                  {/if}
                                </div>

                                <div class="mt-4 flex gap-2">
                                  <Button size="xs" color="light" onclick={() => play(d)} aria-label="Play">
                                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-4 w-4">
                                      <path fill-rule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.573 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clip-rule="evenodd" />
                                    </svg>
                                  </Button>
                                  <Button size="xs" color="light" onclick={() => pause(d)} aria-label="Pause">
                                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-4 w-4">
                                      <path fill-rule="evenodd" d="M6.75 5.25a.75.75 0 01.75.75v12a.75.75 0 01-1.5 0V6a.75.75 0 01.75-.75zM17.25 5.25a.75.75 0 01.75.75v12a.75.75 0 01-1.5 0V6a.75.75 0 01.75-.75z" clip-rule="evenodd" />
                                    </svg>
                                  </Button>
                                  <Button size="xs" color="light" onclick={() => stop(d)} aria-label="Stop">
                                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-4 w-4">
                                      <rect width="12" height="12" x="6" y="6" rx="1" />
                                    </svg>
                                  </Button>
                                </div>

                                {#if d.nowPlaying.isPresetable}
                                  <div class="mt-4 pt-4 border-t border-gray-100">
                                    <span class="text-[10px] font-semibold text-gray-400 uppercase block mb-1">Als Preset speichern</span>
                                    <div class="flex gap-1">
                                      {#each [1, 2, 3, 4, 5, 6] as id}
                                        <Button
                                          size="xs"
                                          color="light"
                                          class="px-2"
                                          onclick={() => storeCurrentAsPreset(d, id)}
                                          title={`Auf Preset ${id} speichern`}
                                        >
                                          {id}
                                        </Button>
                                      {/each}
                                    </div>
                                  </div>
                                {/if}
                              </div>
                            </div>
                          </div>
                        {:else if d.nowPlaying && d.nowPlaying.source === 'STANDBY'}
                           <div class="flex-1 bg-gray-100 p-4 rounded-lg border border-gray-200 border-dashed flex items-center justify-center text-gray-400 italic">
                             Standby
                           </div>
                        {/if}
                      </div>
                    </TabItem>
                    <TabItem title="Zone">
                      <ZoneManager {devices} master={d} />
                    </TabItem>
                    <TabItem title="Media Server">
                      <DeviceMediaServerTab targetDeviceIp={d.ip} />
                    </TabItem>
                  </Tabs>
                </AccordionItem>
              {/each}
            </Accordion>
          {/if}
        </div>

        {#if !loading && devices.length === 0}
          <div class="mt-10 text-center text-gray-600">No devices found yet. Make sure your Bose SoundTouch is on the same network and try again.</div>
        {/if}
      </TabItem>

      <!-- Globaler Media-Server-Tab wurde entfernt; Media-Server ist je Gerät verfügbar. -->
    </Tabs>
  </div>
</div>
