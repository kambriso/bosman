/*
 * Copyright (c) 2026 Kambrium Software GmbH
 * Licensed under the MIT License.
 */

import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import adapter from '@sveltejs/adapter-static';

export default {
  // Consult https://kit.svelte.dev/docs/integrations#preprocessors
  // for more information about preprocessors
  preprocess: vitePreprocess({
    typescript: true,
  }),

  kit: {
    // adapter-auto only supports some environments, see https://kit.svelte.dev/docs/adapter-auto for a list.
    // If your environment is not supported, or you settled on a specific environment, switch out the adapter.
    // See https://kit.svelte.dev/docs/adapters for more information about adapters.
    adapter: adapter({
      // default options are shown. On some platforms
      // these options are set automatically — see below
      pages: 'dist',
      assets: 'dist',
      fallback: 'app.html',
      precompress: false,
      strict: true,
    }),
    paths: {
      relative: false,
    },
    prerender: {
      handleHttpError: ({ status, path, referrer, message }) => {
        if (status === 404) {
          // ignore not found pages during prerender (SPA fallback will handle at runtime)
          return;
        }
        throw new Error(`Prerender error ${status} at ${path}${referrer ? ` (linked from ${referrer})` : ''}: ${message}`);
      },
    },
  },
};
