import { NextResponse } from 'next/server';
import { apiError } from '@/lib/httpResponses';
import { gameAddress } from '@/lib/pack/address';
import { BusyError, ConversionError } from '@/lib/pack/error';
import { loadGame } from '@/lib/pack/load';
import { GameSource } from '@/lib/pack/source';
import { writePack } from '@/lib/pack/write';
import { checkRateLimit, getClientIp, rateLimitResponseHeaders } from '@/lib/rateLimit';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const RATE_LIMIT = { maxRequests: 20, windowMs: 60 * 1000 };
const DEADLINE_MS = 240 * 1000;
/** Large games take hundreds of megabytes while they are converted. */
const MAX_RUNNING = 2;
const RETRY = { 'Retry-After': '30' };
let running = 0;

/** Converts the game at the URL of a cgs.json to a pack for the 3DS app, still without its images. */
export async function GET(request: Request) {
  const limit = checkRateLimit(`3ds-pack:${getClientIp(request)}`, RATE_LIMIT);
  const headers = {
    'Access-Control-Allow-Origin': '*',
    ...rateLimitResponseHeaders(limit, RATE_LIMIT, '3ds-pack'),
  };
  if (!limit.allowed) return apiError('Too many requests. Try again in a minute.', 429, headers);
  const entered = new URL(request.url).searchParams.get('url');
  if (!entered?.trim()) return apiError('Missing url', 400, headers);
  if (running >= MAX_RUNNING)
    return apiError(new BusyError().message, 503, { ...headers, ...RETRY });

  running++;
  const source = new GameSource(
    AbortSignal.any([request.signal, AbortSignal.timeout(DEADLINE_MS)]),
  );
  try {
    const url = await gameAddress(entered);
    const { pack } = writePack(await loadGame(url, source));
    return new NextResponse(pack as Uint8Array<ArrayBuffer>, {
      headers: {
        ...headers,
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="game.cgspack"',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    if (error instanceof ConversionError)
      return apiError(error.message, error.status, {
        ...headers,
        ...(error instanceof BusyError ? RETRY : {}),
      });
    console.error('Failed to convert a game for the 3DS:', error);
    return apiError('The game cannot be converted.', 500, headers);
  } finally {
    await source.close();
    running--;
  }
}
