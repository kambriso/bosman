/*
 * Copyright (c) 2026 Kambrium Software GmbH
 * Licensed under the MIT License.
 */

import type { RequestHandler } from '@sveltejs/kit';
import { pressKey } from '$lib/server/soundtouch';

export const POST: RequestHandler = async ({ params, request }) => {
  const { ip } = params;
  if (!ip) {
    return new Response(JSON.stringify({ error: 'IP is required' }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    });
  }

  try {
    const { key } = await request.json();
    if (!key) {
      return new Response(JSON.stringify({ error: 'Key is required' }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      });
    }

    await pressKey(ip, key);
    return new Response(null, { status: 204 });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: e?.message ?? 'key press failed' }), {
      status: 500,
      headers: { 'content-type': 'application/json' }
    });
  }
};
