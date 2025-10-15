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
              {#snippet header()}{`${d.name || 'Unknown Device'} — ${d.ip}`}{/snippet}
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
