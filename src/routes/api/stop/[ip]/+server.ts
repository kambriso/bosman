/*
 * Copyright (c) 2026 Kambrium Software GmbH
 * Licensed under the MIT License.
 */

import type { RequestHandler } from '@sveltejs/kit';
import { stop as stopCommand } from '$lib/server/soundtouch';

export const POST: RequestHandler = async ({ params }) => {
  const ip = params.ip;
  if (!ip) {
    return new Response(JSON.stringify({ error: 'ip is required' }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    });
  }
  try {
    await stopCommand(ip);
    return new Response(null, { status: 204 });
  } catch (e: any) {
    const message = e?.message ?? 'stop command failed';
    return new Response(JSON.stringify({ error: message }), {
      status: 502,
      headers: { 'content-type': 'application/json' }
    });
  }
};
