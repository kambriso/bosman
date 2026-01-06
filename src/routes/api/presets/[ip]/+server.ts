import type { RequestHandler } from '@sveltejs/kit';
import { getPresets } from '$lib/server/soundtouch';

export const GET: RequestHandler = async ({ params }) => {
  const { ip } = params;
  if (!ip) {
    return new Response(JSON.stringify({ error: 'IP is required' }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    });
  }

  try {
    const presets = await getPresets(ip);
    return new Response(JSON.stringify({ presets }), {
      headers: { 'content-type': 'application/json' }
    });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: e?.message ?? 'fetch presets failed' }), {
      status: 500,
      headers: { 'content-type': 'application/json' }
    });
  }
};
