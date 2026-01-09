<!--
Copyright (c) 2026 Kambrium Software GmbH
Licensed under the MIT License.
-->
<script lang="ts">

  import { onMount } from 'svelte';
  import { Button, Card, Spinner, Alert, Listgroup, ListgroupItem } from 'flowbite-svelte';
  import { AngleRightOutline, PlayOutline } from 'flowbite-svelte-icons';

  let { targetDeviceIp }: { targetDeviceIp: string } = $props();

  type MediaServer = { id: string; friendlyName: string; location?: string };
  type BrowseItem = { type: 'container' | 'item'; title: string; location?: string; containerLocation?: string; objectId?: string; childCount?: number };

  let msLoading = $state(false);
  let dlnaDiscoveryLoading = $state(false);
  let msError = $state<string | null>(null);
  let mediaServers = $state<MediaServer[]>([]);
  let dlnaServers = $state<MediaServer[]>([]);
  let selectedServer = $state<MediaServer | null>(null);
  let browsingMode = $state<'bose' | 'dlna'>('bose');
  let items = $state<BrowseItem[]>([]);
  let breadcrumbs = $state<{ title: string; containerLocation?: string; objectId?: string }[]>([]);

  let currentDlnaBaseUrl = $state('');
  let currentDlnaControlUrl = $state('');

  function isPlayableContainer(item: BrowseItem): boolean {
    // In DLNA mode, containers with childCount=0 or childCount=1 are often streams
    if (browsingMode === 'dlna' && item.type === 'container') {
      return item.childCount !== undefined && item.childCount <= 1;
    }
    return false;
  }

  async function loadMediaServers() {
    msLoading = true;
    msError = null;
    try {
      console.log('Discovering media servers...');
      const ip = encodeURIComponent(targetDeviceIp);
      const res = await fetch(`/api/media-servers/${ip}`);
      console.log('Media Servers discovery finished', res.ok);
      if (!res.ok) throw new Error(`DLNA discovery failed: ${res.status}`);
      console.log('Loading media servers...');
      const data = await res.json();
      mediaServers = (data.servers || []) as MediaServer[];
      
      // Parallel: Discover direct DLNA servers to match IPs
      discoverDirectDlna();
    } catch (e: any) {
      msError = e?.message ?? 'Unknown error';
    } finally {
      console.log('Media Servers loaded', mediaServers);
      msLoading = false;
    }
  }

  async function discoverDirectDlna() {
    dlnaDiscoveryLoading = true;
    try {
      console.log('Discovering direct DLNA servers...');
      const res = await fetch('/api/dlna/discover');
      console.log('Direct DLNA discovery finished', res.ok);
      if (res.ok) {
        const data = await res.json();
        dlnaServers = data.servers || [];
      }
    } catch (e) {
      console.error('Direct DLNA discovery failed', e);
    } finally {
      console.log('Direct DLNA servers loaded', dlnaServers);
      dlnaDiscoveryLoading = false;
    }
  }

  function getDlnaLocation(serverId: string) {
    const s = dlnaServers.find(srv => srv.id === serverId);
    return s?.location;
  }

  async function ensureAccountOnDevice() {
    if (!selectedServer || !targetDeviceIp) return;
    try {
      const res = await fetch('/api/music-service-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIp: targetDeviceIp, displayName: selectedServer.friendlyName, userId: selectedServer.id })
      });
      if (!res.ok && res.status !== 204) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Set account failed: ${res.status} ${msg}`);
      }
    } catch (e) {
      console.error(e);
    }
  }

  function sourceAccountFor(server: MediaServer) {
    return `${server.id}/0`;
  }

  async function browseRoot(mode: 'bose' | 'dlna' = 'bose') {
    if (!selectedServer || !targetDeviceIp) return;
    browsingMode = mode;
    items = [];
    breadcrumbs = [{ title: 'Media Server' }, { title: selectedServer.friendlyName }];

    if (mode === 'bose') {
      await ensureAccountOnDevice();
      await browse(undefined);
    } else {
      const loc = getDlnaLocation(selectedServer.id);
      if (!loc) {
        msError = 'Media Server Location nicht gefunden. Wurde er im Netzwerk entdeckt?';
        return;
      }
      await browseDlna(loc, '0');
    }
  }

  async function browse(containerLocation?: string) {
    if (!selectedServer || !targetDeviceIp) return;
    items = [];
    const params = new URLSearchParams({ deviceIp: targetDeviceIp, sourceAccount: sourceAccountFor(selectedServer) });
    if (containerLocation) params.set('containerLocation', containerLocation);
    const res = await fetch(`/api/browse?${params.toString()}`);
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      msError = `Browse failed: ${res.status} ${msg}`;
      return;
    }
    const data = await res.json();
    items = (data.items || []) as BrowseItem[];
  }

  async function browseDlna(location: string | undefined, objectId: string, baseUrl?: string, controlUrl?: string) {
    const params = new URLSearchParams();
    if (location) params.set('location', location);
    if (baseUrl) params.set('baseUrl', baseUrl);
    if (controlUrl) params.set('controlUrl', controlUrl);
    params.set('objectId', objectId);

    const res = await fetch(`/api/dlna/browse?${params.toString()}`);
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      msError = `DLNA Browse failed: ${res.status} ${msg}`;
      return;
    }
    const data = await res.json();
    items = (data.items || []) as BrowseItem[];
    currentDlnaBaseUrl = data.baseUrl;
    currentDlnaControlUrl = data.controlUrl;
  }

  async function enter(item: BrowseItem) {
    if (item.type !== 'container') return;

    if (browsingMode === 'bose') {
      if (!item.containerLocation) return;
      breadcrumbs = [...breadcrumbs, { title: item.title, containerLocation: item.containerLocation }];
      await browse(item.containerLocation);
    } else {
      if (!item.objectId) return;
      breadcrumbs = [...breadcrumbs, { title: item.title, objectId: item.objectId }];
      await browseDlna(undefined, item.objectId, currentDlnaBaseUrl, currentDlnaControlUrl);
    }
  }

  async function playContainer(item: BrowseItem) {
    if (item.type !== 'container' || !selectedServer || !targetDeviceIp || !item.objectId) return;

    const res = await fetch('/api/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceIp: targetDeviceIp,
        sourceAccount: sourceAccountFor(selectedServer),
        location: item.objectId,
        itemName: item.title
      })
    });
    if (!res.ok && res.status !== 204) {
      const msg = await res.text().catch(() => '');
      msError = `Play failed: ${res.status} ${msg}`;
    }
  }

  async function goToBreadcrumb(index: number) {
    if (index === 0) {
      // Return to media server list
      selectedServer = null;
      items = [];
      breadcrumbs = [];
      return;
    }

    const target = breadcrumbs[index];
    breadcrumbs = breadcrumbs.slice(0, index + 1);

    if (browsingMode === 'bose') {
      await browse(target.containerLocation);
    } else {
      await browseDlna(undefined, target.objectId || '0', currentDlnaBaseUrl, currentDlnaControlUrl);
    }
  }

  async function playItem(item: BrowseItem) {
    if (item.type !== 'item' || !selectedServer || !targetDeviceIp) return;

    // For DLNA mode, use objectId; for Bose mode, use location
    const location = browsingMode === 'dlna' ? (item.objectId || item.location) : item.location;
    if (!location) return;

    const res = await fetch('/api/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIp: targetDeviceIp, sourceAccount: sourceAccountFor(selectedServer), location, itemName: item.title })
    });
    if (!res.ok && res.status !== 204) {
      const msg = await res.text().catch(() => '');
      msError = `Play failed: ${res.status} ${msg}`;
    }
  }

  onMount(() => {
    if (dlnaServers.length === 0) {
      loadMediaServers();
    }
  });
</script>

<div class="space-y-4">
  <div class="flex items-center justify-between">
    <h3 class="text-lg font-semibold">DLNA/UPnP Media Server</h3>
    <Button color="blue" outline onclick={loadMediaServers} disabled={msLoading}>
      {#if msLoading}
        <Spinner size="6" class="mr-2" /> Scanning...
      {:else}
        Discover Media Servers
      {/if}
    </Button>
  </div>

{#if !selectedServer}
  <Card>
    <div class="mb-2 flex items-center gap-2">
      <h4 class="text-base font-semibold">Media Server</h4>
      {#if dlnaDiscoveryLoading}
        <Spinner size="4" />
      {/if}
    </div>
    {#if dlnaServers.length === 0 && !dlnaDiscoveryLoading}
      <div class="text-gray-500">Keine Media Server gefunden. Klicke oben auf „Discover Media Servers".</div>
    {:else if dlnaServers.length === 0 && dlnaDiscoveryLoading}
      <div class="text-gray-500">Suche nach Media Servern...</div>
    {:else}
      <Listgroup active class="cursor-pointer">
        {#each dlnaServers as s}
          <button type="button" class="w-full text-left" onclick={() => { selectedServer = s; browseRoot('dlna'); }}>
            <ListgroupItem>
              <div class="flex items-center justify-between w-full">
                <div class="flex flex-col">
                  <span>{s.friendlyName}</span>
                  {#if mediaServers.find(ms => ms.id === s.id)}
                    <span class="text-xs text-blue-500">Auf SoundTouch registriert</span>
                  {:else}
                    <span class="text-xs text-gray-400">Nicht registriert</span>
                  {/if}
                </div>
                <AngleRightOutline class="w-5 h-5 text-gray-600" />
              </div>
            </ListgroupItem>
          </button>
        {/each}
      </Listgroup>
    {/if}
  </Card>
{/if}

  {#if msError}
    <div>
      <Alert color="red">{msError}</Alert>
    </div>
  {/if}

  {#if selectedServer}
    <Card>
      <div class="flex items-center justify-between">
        <div class="flex flex-wrap gap-2 text-sm">
          {#each breadcrumbs as bc, i}
            <button class="text-blue-600 hover:underline" onclick={() => goToBreadcrumb(i)}>{bc.title}</button>
            {#if i < breadcrumbs.length - 1}
              <span class="text-gray-400">/</span>
            {/if}
          {/each}
        </div>
        <div>
          {#if targetDeviceIp}
            <span class="text-xs text-gray-500">Ziel: {targetDeviceIp}</span>
          {/if}
        </div>
      </div>
      <div class="mt-3">
        {#if items.length === 0}
          <div class="text-gray-500">Keine Einträge.</div>
        {:else}
          <Listgroup active class="cursor-pointer">
            {#each items as it}
              <button type="button" class="w-full text-left" onclick={() => {
                    if (it.type === 'container') {
                      if (isPlayableContainer(it)) {
                        playContainer(it);
                      } else {
                        enter(it);
                      }
                    } else {
                      playItem(it);
                    }
                  }}>
                <ListgroupItem>
                  <div class="flex items-center justify-between w-full">
                    <div class="flex items-center gap-2">
                      {#if it.type === 'container'}
                        <span class="inline-block h-2 w-2 rounded-full bg-gray-400"></span>
                      {:else}
                        <span class="inline-block h-2 w-2 rounded-full bg-emerald-500"></span>
                      {/if}
                      <span>{it.title}</span>
                    </div>
                    <div class="flex items-center gap-2">
                      {#if it.type === 'container'}
                        {#if isPlayableContainer(it)}
                          <PlayOutline class="w-5 h-5 text-green-600" />
                        {:else}
                          <AngleRightOutline class="w-5 h-5 text-gray-600" />
                        {/if}
                      {:else}
                        <PlayOutline class="w-5 h-5 text-green-600" />
                      {/if}
                    </div>
                  </div>
                </ListgroupItem>
              </button>
            {/each}
          </Listgroup>
        {/if}
      </div>
    </Card>
  {/if}
</div>

<style>
  /* keine zusätzlichen Styles – Tailwind/Flowbite werden verwendet */
  
</style>
