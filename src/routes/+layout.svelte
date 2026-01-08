<script lang="ts">
  import { DarkMode } from 'flowbite-svelte';
  import "../app.css";
</script>

<svelte:head>
  <title>BosMan — Bose Manager</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
</svelte:head>

<div class="hidden">
  <DarkMode mode="dark" />
</div>

<slot />
