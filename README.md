# BosMan — Bose SoundTouch Manager

BosMan is a SvelteKit app (Tailwind + Flowbite-Svelte) intended to be promoted later to a Capacitor app for App Store and Play Store. It discovers Bose SoundTouch devices on your local network and lists them.

API specification reference: doc/3885_soundtouchapi_webservices_v1.1.0.pdf

## Features (initial)
- Server-side discovery of Bose SoundTouch devices via SSDP and verification via the SoundTouch REST API (`/info` on port 8090)
- Simple UI to trigger discovery and display devices (name, IP, device ID, MAC when available)

## Prerequisites
- Node.js 18+ (for native `fetch` on the server route) and npm or pnpm

## Setup
```bash
npm install
npm run dev
```
Open http://localhost:5173 (or the URL shown) and you should see the app. It will automatically attempt discovery; you can click "Discover Devices" to re-scan.

Note: Discovery runs on the SvelteKit server (Node) because browsers cannot perform SSDP. Ensure the server is running on the same local network as your Bose device and that UDP multicast is allowed.

## Building
```bash
npm run build
npm run preview
```

## Capacitor (future)
This repo is prepared to be wrapped with Capacitor for mobile distribution. In a Capacitor runtime, SSDP discovery will need to run using a native plugin or a small local Node/bridge; the current implementation works in a Node context (dev/preview). Future work will add a Capacitor plugin or use a local network scanning approach compatible with mobile.

## Project Structure
- `src/routes/+page.svelte` — UI listing discovered devices
- `src/routes/api/devices/+server.ts` — server API endpoint performing discovery
- `src/lib/server/soundtouch.ts` — SSDP discovery and `/info` parsing
- `tailwind.config.cjs` / `postcss.config.cjs` — Tailwind + Flowbite setup

module.exports = {
  plugins: {
    '@tailwindcss/postcss': {},
    autoprefixer: {}
  }
};

## Troubleshooting
- No devices found: verify the Bose device is on and on the same subnet, and that your OS/network allows UDP multicast (SSDP) and TCP port 8090.
- If running in environments without Node networking (some serverless), discovery will not work; run locally or with an adapter that provides a Node server.
