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

  let devices: Device[] = [];
  let loading = false;
  let error: string | null = null;
  let powering: Record<string, boolean> = {};

  async function discover() {
    loading = true;
    error = null;
    devices = [];
    try {
      const res = await fetch('/api/devices');
      if (!res.ok) throw new Error(`Discovery failed: ${res.status}`);
      const data = await res.json();
      devices = data.devices ?? [];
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
                <div class="flex w-full items-center justify-between gap-3">
                  <span>{`${d.name || 'Unknown Device'} — ${d.ip}`}</span>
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
