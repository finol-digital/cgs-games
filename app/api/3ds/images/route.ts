import { NextResponse } from 'next/server';
import { readBoundedText, RequestBodyLimitError } from '@/lib/boundedRequest';
import { apiError } from '@/lib/httpResponses';
import { BusyError } from '@/lib/pack/error';
import { encodeImage } from '@/lib/pack/texture';
import type { EncodedImage } from '@/lib/pack/texture';
import { mapLimited, publicUrl, withImage } from '@/lib/pack/source';
import { checkRateLimit, getClientIp, rateLimitResponseHeaders } from '@/lib/rateLimit';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const RATE_LIMIT = { maxRequests: 300, windowMs: 60 * 1000 };
const MAX_IMAGES = 8;
const MAX_BODY_BYTES = 32 * 1024;
const PARALLEL = 4;

async function convert(address: string, signal: AbortSignal): Promise<EncodedImage | null> {
  const url = publicUrl(address);
  if (!url) return null;
  try {
    return await withImage(url, signal, encodeImage);
  } catch (error) {
    if (error instanceof BusyError) throw error;
    console.warn(`No image for the 3DS from ${url}:`, error);
    return null;
  }
}

/**
 * Converts images to textures for the 3DS app. The body has one URL per line. The answer starts with
 * the sizes of each image's thumbnail and zoom texture as 32-bit little-endian numbers, or zeros if
 * it failed. Then follow the textures themselves, each padded to 4 bytes.
 */
export async function POST(request: Request) {
  const limit = checkRateLimit(`3ds-images:${getClientIp(request)}`, RATE_LIMIT);
  const headers = {
    'Access-Control-Allow-Origin': '*',
    ...rateLimitResponseHeaders(limit, RATE_LIMIT, '3ds-images'),
  };
  if (!limit.allowed) return apiError('Too many requests. Try again in a minute.', 429, headers);

  let body: string;
  try {
    body = await readBoundedText(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyLimitError)
      return apiError('The list of images is too long.', 413, headers, {
        code: 'PAYLOAD_TOO_LARGE',
        hint: `Send at most ${MAX_IMAGES} URLs.`,
      });
    return apiError('The list of images cannot be read.', 400, headers);
  }
  const urls = body.replace(/\n$/, '').split('\n');
  if (!body.trim() || urls.length > MAX_IMAGES)
    return apiError(`Send 1 to ${MAX_IMAGES} image URLs, one per line.`, 400, headers);

  const failed = new AbortController();
  const signal = AbortSignal.any([request.signal, failed.signal]);
  let images: (EncodedImage | null)[];
  try {
    images = await mapLimited(urls, PARALLEL, (url) => convert(url, signal));
  } catch (error) {
    failed.abort();
    if (!(error instanceof BusyError)) throw error;
    return apiError(error.message, error.status, { ...headers, 'Retry-After': '10' });
  }
  const sizes = Buffer.alloc(images.length * 8);
  images.forEach((image, index) => {
    sizes.writeUInt32LE(image?.thumbnail.length ?? 0, index * 8);
    sizes.writeUInt32LE(image?.zoom.length ?? 0, index * 8 + 4);
  });
  const textures = images.flatMap((image) => (image ? [image.thumbnail, image.zoom] : []));
  const padded = textures.flatMap((texture) => [texture, Buffer.alloc(-texture.length & 3)]);
  return new NextResponse(new Uint8Array(Buffer.concat([sizes, ...padded])), {
    headers: {
      ...headers,
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
    },
  });
}
