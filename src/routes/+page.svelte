<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { Button, Card, Spinner, Alert, Accordion, AccordionItem, Range, Badge, Carousel, Thumbnails, ButtonGroup } from 'flowbite-svelte';
  import ZoneManager from '$lib/components/ZoneManager.svelte';
  import DeviceMediaServerTab from '$lib/components/DeviceMediaServerTab.svelte';
  import BottomNav from '$lib/components/BottomNav.svelte';
  import { BoseWebSocketClient } from '$lib/utils/boseWebSocket';
  import type { NowPlayingInfo, VolumeInfo, Preset } from '$lib/utils/boseShared';

  type Device = {
    name: string;
    ip: string;
    mac?: string;
    type?: string;
    deviceID?: string;
    softwareVersion?: string;
    serialNumber?: string;
    macAddresses?: string[];
    nowPlaying?: NowPlayingInfo | null;
    volume?: VolumeInfo | null;
    presets?: Preset[] | null;
  };

  let devices = $state<Device[]>([]);
  let selectedDeviceIndex = $state(0);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let powering = $state<Record<string, boolean>>({});
  let wsClients = new Map<string, BoseWebSocketClient>();
  let pollingIntervals = new Map<string, any>();
  let activeTab = $state('devices');
  let selectedDevice = $derived(devices[selectedDeviceIndex]);
  let zoneManagerInstances = $state<Record<string, any>>({});
  let mediaServerTabs = $state<Record<string, any>>({});

  let carouselImages = $derived(
    devices.map((d) => ({
      alt: d.name,
      src: d.nowPlaying?.art || getDeviceImage(d) || '/favicon.png', // Fallback image
      title: d.name,
      name: d.name // Extra property for potential custom rendering if needed
    }))
  );

  function handleTabChange(tab: string) {
    activeTab = tab;
    if (!selectedDevice) return;
    
    const d = selectedDevice;
    if (tab === 'zones') {
       zoneManagerInstances[d.ip]?.loadZone?.();
    }
    if (tab === 'media' || tab === 'devices') {
       if (tab === 'media') mediaServerTabs[d.ip]?.loadMediaServers?.();
       if (!d.presets || d.presets.length === 0) updatePresets(d);
    }
  }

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
    selectedDeviceIndex = 0; // Reset index on new discovery
    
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
      devices = (data.devices ?? [])
        .map((d: any) => ({ ...d, nowPlaying: null, volume: null, presets: [] }))
        .sort((a: Device, b: Device) => a.name.localeCompare(b.name));
      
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
        await updatePresets(d);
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
      alert(`Preset ${presetId} erfolgreich gespeichert.`);
    } catch (e: any) {
      console.error(`Failed to store preset ${presetId} for ${d.ip}`, e);
      alert(`Fehler beim Speichern von Preset ${presetId}: ${e.message}`);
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

  function handleScroll(e: Event) {
    // This is no longer needed with the Carousel component
  }

  function isPresetActive(d: Device, preset: Preset): boolean {
    if (!d.nowPlaying || !preset) return false;
    
    // Check if source and location match
    // Location can be the URL/Station identifier
    const np = d.nowPlaying;
    
    // Bose API often returns the same content for current playing and preset
    // if both source and location/itemName match.
    if (np.source === preset.source && (np.location === preset.location || np.itemName === preset.itemName)) {
        return true;
    }
    
    return false;
  }

  // Media-Server-UI ist in eine eigene Geräte-Tab-Komponente ausgelagert
</script>

<div class="min-h-screen bg-gray-50 text-gray-900 pb-20 dark:bg-gray-900 dark:text-gray-100">
  <div class="mx-auto max-w-5xl p-4">
    <header class="mb-4 flex items-center justify-between">
      <h1 class="text-2xl font-bold">BosMan</h1>
      {#if activeTab === 'info'}
        <Button size="xs" color="blue" onclick={discover} outline disabled={loading}>
          {#if loading}
            <Spinner size="3" class="mr-1" />
          {:else}
            Scan
          {/if}
        </Button>
      {/if}
    </header>

    {#if error}
      <div class="mb-4">
        <Alert color="red" dismissable>{error}</Alert>
      </div>
    {/if}

    <main>
      {#if activeTab === 'devices'}
        <section id="devices">
          {#if loading && devices.length === 0}
            <div class="flex flex-col items-center justify-center p-10 text-center">
              <Spinner size="10" />
              <p class="mt-4 text-gray-500">Suche nach Geräten...</p>
            </div>
          {:else if devices.length === 0}
            <div class="mt-10 text-center text-gray-600 dark:text-gray-400">
              Keine Geräte gefunden.
              <Button size="sm" class="mt-4" onclick={discover}>Erneut suchen</Button>
            </div>
          {:else}
            <div class="space-y-4">
              <!-- Preset Selection -->
              {#if selectedDevice}
                <div class="flex flex-col gap-1">
                  <span class="text-[10px] font-bold text-gray-400 uppercase tracking-widest px-1">Presets</span>
                  <div class="px-1 space-y-2">
                    <ButtonGroup class="w-full">
                      {#each Array(3) as _, i}
                        {@const presetId = i + 1}
                        {@const preset = selectedDevice.presets?.find(p => p.id === presetId)}
                        {@const active = preset ? isPresetActive(selectedDevice, preset) : false}
                        <Button 
                          color={active ? "blue" : "alternative"}
                          class="flex-1 px-2 py-3 min-w-0 h-14 flex items-center justify-center transition-all active:scale-95"
                          onclick={() => {
                            if (!selectedDevice.presets || selectedDevice.presets.length === 0) updatePresets(selectedDevice).then(() => selectPreset(selectedDevice, presetId));
                            else selectPreset(selectedDevice, presetId);
                          }}
                        >
                          <span class="text-xs truncate w-full text-center font-bold">
                            <span class="mr-1 opacity-60">{presetId}:</span>
                            {preset?.itemName || 'Leer'}
                          </span>
                        </Button>
                      {/each}
                    </ButtonGroup>
                    <ButtonGroup class="w-full">
                      {#each Array(3) as _, i}
                        {@const presetId = i + 4}
                        {@const preset = selectedDevice.presets?.find(p => p.id === presetId)}
                        {@const active = preset ? isPresetActive(selectedDevice, preset) : false}
                        <Button 
                          color={active ? "blue" : "alternative"}
                          class="flex-1 px-2 py-3 min-w-0 h-14 flex items-center justify-center transition-all active:scale-95"
                          onclick={() => {
                            if (!selectedDevice.presets || selectedDevice.presets.length === 0) updatePresets(selectedDevice).then(() => selectPreset(selectedDevice, presetId));
                            else selectPreset(selectedDevice, presetId);
                          }}
                        >
                          <span class="text-xs truncate w-full text-center font-bold">
                            <span class="mr-1 opacity-60">{presetId}:</span>
                            {preset?.itemName || 'Leer'}
                          </span>
                        </Button>
                      {/each}
                    </ButtonGroup>
                  </div>
                </div>
              {/if}

              <div class="rounded-xl shadow-lg bg-white dark:bg-gray-800 border dark:border-gray-700">
                <Carousel 
                  images={carouselImages} 
                  bind:index={selectedDeviceIndex} 
                  showIndicators={false}
                  showControls={devices.length > 1}
                  class="h-[450px] sm:h-96"
                >
                  {#snippet slide({ index })}
                    {@const d = devices[index]}
                    <div class="flex flex-col h-full w-full p-4 items-center justify-center relative">
                      {#if d.nowPlaying && d.nowPlaying.source !== 'STANDBY'}
                        <div class="w-full flex flex-row items-stretch justify-between h-full space-x-2 sm:space-x-4">
                          <!-- Power & Volume (left column) -->
                          <div class="flex flex-col items-center justify-between h-full py-2 w-10 shrink-0">
                              <Button 
                                  color="green" 
                                  size="xs" 
                                  pill 
                                  onclick={() => power(d)} 
                                  disabled={powering[d.ip]}
                                  class="shrink-0"
                              >
                                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                                      <path d="M12 3v9" />
                                      <path d="M18.364 5.636a9 9 0 11-12.728 0" />
                                  </svg>
                              </Button>

                              {#if d.volume}
                                  <div class="flex flex-col items-center flex-1 min-h-0 w-8">
                                      <div class="flex-1 flex items-center justify-center relative w-full">
                                          <div class="absolute w-80 sm:w-60 -rotate-90 origin-center flex items-center justify-center">
                                              <Range
                                                  size="sm"
                                                  min="0"
                                                  max="100"
                                                  value={d.volume.target}
                                                  class="w-full accent-blue-600 cursor-pointer z-10"
                                                  onmousedown={(e) => e.stopPropagation()}
                                                  ontouchstart={(e) => e.stopPropagation()}
                                                  oninput={(e) => {
                                                      // @ts-ignore
                                                      const val = parseInt(e.target.value, 10);
                                                      if (d.volume) d.volume.target = val;
                                                  }}
                                                  onchange={(e) => {
                                                      // @ts-ignore
                                                      const val = parseInt(e.target.value, 10);
                                                      setDeviceVolume(d, val);
                                                  }}
                                              />
                                          </div>
                                      </div>
                                      <span class="text-[10px] font-bold text-blue-600 mb-1">{d.volume.actual}%</span>
                                  </div>
                              {/if}
                          </div>

                          <div class="flex-1 min-w-0 flex flex-col items-center justify-between h-full space-y-2">
                            <div class="flex w-full items-start justify-between">
                              <div class="flex flex-col min-w-0 flex-1">
                                  <div class="flex items-center gap-2">
                                      <span class="text-[10px] font-bold text-gray-400 uppercase tracking-widest">{d.name}</span>
                                      <span class="text-[10px] font-bold text-blue-600 dark:text-blue-400 uppercase tracking-wider">• {d.nowPlaying.source}</span>
                                  </div>
                                  <h3 class="text-xl font-bold dark:text-white">{d.nowPlaying.track || d.nowPlaying.itemName || 'Kein Titel'}</h3>
                                  <p class="text-sm text-gray-500">{d.nowPlaying.artist || d.nowPlaying.stationName || ''}</p>
                              </div>
                            </div>

                            <div class="flex-1 flex items-center justify-center w-full min-h-0 relative group gap-4">
                              <img 
                                  src={d.nowPlaying?.art || getDeviceImage(d) || '/favicon.png'} 
                                  alt={d.name} 
                                  class="max-h-32 sm:max-h-48 object-contain rounded-lg shadow-md transition-transform duration-300 group-hover:scale-105" 
                              />
                              
                              <div class="absolute inset-0 flex items-center justify-center bg-black/10 opacity-0 group-hover:opacity-100 transition-opacity rounded-lg pointer-events-none">
                                   <div class="flex gap-4 pointer-events-auto">
                                      <button class="bg-white/80 dark:bg-gray-800/80 p-2 rounded-full shadow-lg" onclick={() => play(d)}>
                                          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-6 w-6">
                                              <path fill-rule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.573 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clip-rule="evenodd" />
                                          </svg>
                                      </button>
                                      <button class="bg-white/80 dark:bg-gray-800/80 p-2 rounded-full shadow-lg" onclick={() => pause(d)}>
                                          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-6 w-6">
                                              <path fill-rule="evenodd" d="M6.75 5.25a.75.75 0 01.75.75v12a.75.75 0 01-1.5 0V6a.75.75 0 01.75-.75zM17.25 5.25a.75.75 0 01.75.75v12a.75.75 0 01-1.5 0V6a.75.75 0 01.75-.75z" clip-rule="evenodd" />
                                          </svg>
                                      </button>
                                   </div>
                              </div>
                            </div>

                            <div class="w-full space-y-3">
                              <div class="flex justify-center gap-6">
                                  <button class="text-gray-400 hover:text-blue-600 transition-colors" onclick={() => play(d)}>
                                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-8 w-8">
                                          <path fill-rule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.573 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clip-rule="evenodd" />
                                      </svg>
                                  </button>
                                  <button class="text-gray-400 hover:text-blue-600 transition-colors" onclick={() => pause(d)}>
                                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-8 w-8">
                                          <path fill-rule="evenodd" d="M6.75 5.25a.75.75 0 01.75.75v12a.75.75 0 01-1.5 0V6a.75.75 0 01.75-.75zM17.25 5.25a.75.75 0 01.75.75v12a.75.75 0 01-1.5 0V6a.75.75 0 01.75-.75z" clip-rule="evenodd" />
                                      </svg>
                                  </button>
                                  <button class="text-gray-400 hover:text-blue-600 transition-colors" onclick={() => stop(d)}>
                                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="h-8 w-8">
                                          <rect width="12" height="12" x="6" y="6" rx="1" />
                                      </svg>
                                  </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      {:else}
                      <div class="w-full flex flex-row items-stretch justify-between h-full space-x-2 sm:space-x-4">
                        <!-- Power & Volume (left column) -->
                        <div class="flex flex-col items-center justify-between h-full py-2 w-10 shrink-0">
                            <Button 
                                color="red" 
                                size="xs" 
                                pill 
                                onclick={() => power(d)} 
                                disabled={powering[d.ip]}
                                class="shrink-0"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                                    <path d="M12 3v9" />
                                    <path d="M18.364 5.636a9 9 0 11-12.728 0" />
                                </svg>
                            </Button>

                            {#if d.volume}
                                <div class="flex flex-col items-center flex-1 min-h-0 w-8">
                                    <div class="flex-1 flex items-center justify-center relative w-full">
                                        <div class="absolute w-80 sm:w-60 -rotate-90 origin-center flex items-center justify-center">
                                            <Range
                                                size="sm"
                                                min="0"
                                                max="100"
                                                value={d.volume.target}
                                                class="w-full accent-blue-600 cursor-pointer z-10"
                                                onmousedown={(e) => e.stopPropagation()}
                                                ontouchstart={(e) => e.stopPropagation()}
                                                oninput={(e) => {
                                                    // @ts-ignore
                                                    const val = parseInt(e.target.value, 10);
                                                    if (d.volume) d.volume.target = val;
                                                }}
                                                onchange={(e) => {
                                                    // @ts-ignore
                                                    const val = parseInt(e.target.value, 10);
                                                    setDeviceVolume(d, val);
                                                }}
                                            />
                                        </div>
                                    </div>
                                    <span class="text-[10px] font-bold text-blue-600 mb-1">{d.volume.actual}%</span>
                                </div>
                            {/if}
                        </div>

                        <div class="flex-1 min-w-0 flex flex-col items-center justify-center h-full relative">
                            <div class="flex w-full items-start justify-between mb-4">
                                <div class="flex flex-col">
                                    <h3 class="text-xl font-bold dark:text-white">{d.name}</h3>
                                    <span class="text-xs text-gray-400 uppercase tracking-widest">Standby</span>
                                </div>
                            </div>
                            
                            <div class="flex items-center justify-center w-full min-h-0">
                               <img 
                                   src={getDeviceImage(d) || '/favicon.png'} 
                                   alt={d.name} 
                                   class="h-40 sm:h-56 object-contain p-4 grayscale opacity-50 transition-all duration-700" 
                               />
                           </div>
                        </div>
                      </div>
                      {/if}
                    </div>
                  {/snippet}
                </Carousel>
              </div>

              {#if devices.length > 1}
                <div class="flex justify-center">
                  <Thumbnails 
                    images={carouselImages} 
                    bind:index={selectedDeviceIndex} 
                    activeThumbnailClass="border-blue-600 ring-2 ring-blue-600/20"
                    class="gap-3 px-2 overflow-x-auto hide-scrollbar bg-transparent"
                    imgClass="h-14 w-14 object-contain p-1 bg-white dark:bg-gray-800 rounded-lg border-2 border-gray-200 dark:border-gray-700 cursor-pointer transition-all shadow-sm"
                  />
                </div>
              {/if}
            </div>
          {/if}
        </section>

      {:else if activeTab === 'media'}
        <section id="media" class="space-y-6">
          {#if selectedDevice}
            {@const d = selectedDevice}
            <div class="space-y-4">
              <h3 class="font-bold text-lg border-b pb-2">{d.name} Presets</h3>
              
              <div class="grid grid-cols-3 gap-3">
                {#each [1, 2, 3, 4, 5, 6] as id}
                  {@const preset = d.presets?.find(p => p.id === id)}
                  <Button
                    size="sm"
                    color={preset ? 'blue' : 'light'}
                    outline={!preset}
                    class="h-16 flex flex-col items-center justify-center text-center"
                    onclick={() => {
                        if (!d.presets || d.presets.length === 0) updatePresets(d).then(() => selectPreset(d, id));
                        else selectPreset(d, id);
                    }}
                  >
                    <span class="text-xs font-bold">Preset {id}</span>
                    {#if preset}
                      <span class="text-[10px] truncate w-full px-1">{preset.itemName}</span>
                    {/if}
                  </Button>
                {/each}
              </div>

              {#if d.nowPlaying && d.nowPlaying.isPresetable}
                <div class="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-lg border border-blue-100 dark:border-blue-800">
                   <p class="text-xs font-semibold text-blue-800 dark:text-blue-300 mb-3">Aktuellen Stream als Preset speichern:</p>
                   <div class="flex gap-2">
                      {#each [1, 2, 3, 4, 5, 6] as id}
                        <Button size="xs" color="blue" onclick={() => storeCurrentAsPreset(d, id)}>
                          {id}
                        </Button>
                      {/each}
                   </div>
                </div>
              {/if}

              <div class="mt-4">
                <Accordion flush>
                  <AccordionItem open>
                    {#snippet header()}
                       <span class="text-sm font-semibold">Media Server ({d.name})</span>
                    {/snippet}
                    <DeviceMediaServerTab bind:this={mediaServerTabs[d.ip]} targetDeviceIp={d.ip} />
                  </AccordionItem>
                </Accordion>
              </div>
            </div>
          {:else}
            <p class="text-center text-gray-500 py-10">Kein Gerät ausgewählt.</p>
          {/if}
        </section>

      {:else if activeTab === 'zones'}
        <section id="zones" class="space-y-6">
          {#if selectedDevice}
            {@const d = selectedDevice}
            <div class="bg-white dark:bg-gray-800 rounded-lg shadow-sm border p-4">
              <h3 class="font-bold text-lg mb-4">Zone Management</h3>
              <p class="text-sm text-gray-500 mb-6">Wähle einen Master-Speaker aus, um eine Zone zu erstellen.</p>
              <div class="space-y-8">
                <div class="">
                  <h4 class="font-semibold mb-2 flex items-center gap-2">
                     <Badge color="indigo">Master</Badge> {d.name}
                  </h4>
                  <ZoneManager bind:this={zoneManagerInstances[d.ip]} {devices} master={d} />
                </div>
              </div>
            </div>
          {:else}
            <p class="text-center text-gray-500 py-10">Keine Geräte für Zonen-Management verfügbar.</p>
          {/if}
        </section>

      {:else if activeTab === 'info'}
        <section id="info" class="space-y-4">
          <div class="bg-white dark:bg-gray-800 rounded-lg shadow-sm border overflow-hidden">
            <div class="p-4 bg-gray-50 dark:bg-gray-700 border-b flex justify-between items-center">
              <h3 class="font-bold">Technische Details</h3>
              <Button size="xs" onclick={discover}>Refresh</Button>
            </div>
            <div class="divide-y dark:divide-gray-700">
              {#if selectedDevice}
                {@const d = selectedDevice}
                <div class="p-4 space-y-1">
                  <p class="font-bold">{d.name}</p>
                  <div class="grid grid-cols-2 text-xs gap-y-1">
                    <span class="text-gray-500">IP Adresse:</span>
                    <span class="font-mono">{d.ip}</span>
                    {#if d.macAddresses && d.macAddresses.length > 0}
                      {#each d.macAddresses as mac, i}
                        <span class="text-gray-500">MAC Adresse {d.macAddresses.length > 1 ? i + 1 : ''}:</span>
                        <span class="font-mono">{mac}</span>
                      {/each}
                    {:else}
                      <span class="text-gray-500">MAC Adresse:</span>
                      <span class="font-mono">{d.mac || 'N/A'}</span>
                    {/if}
                    <span class="text-gray-500">Device ID:</span>
                    <span class="font-mono">{d.deviceID || 'N/A'}</span>
                    <span class="text-gray-500">Typ:</span>
                    <span>{d.type || 'SoundTouch'}</span>
                    <span class="text-gray-500">Software:</span>
                    <span class="font-mono">{d.softwareVersion || 'N/A'}</span>
                    <span class="text-gray-500">Seriennummer:</span>
                    <span class="font-mono">{d.serialNumber || 'N/A'}</span>
                  </div>
                </div>
              {:else}
                <p class="p-4 text-center text-gray-500">Kein Gerät ausgewählt.</p>
              {/if}
            </div>
          </div>

          <Card class="w-full max-w-none">
            <h3 class="font-bold mb-2">Über BosMan</h3>
            <p class="text-sm text-gray-600 dark:text-gray-400">
              SvelteKit-basierte App zur lokalen Verwaltung von Bose SoundTouch Geräten.
            </p>
          </Card>
        </section>
      {/if}
    </main>
  </div>
  <BottomNav {activeTab} onTabChange={handleTabChange} />
</div>
