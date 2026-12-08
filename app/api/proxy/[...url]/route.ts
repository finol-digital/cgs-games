import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@/lib/httpResponses';
import { fetchPublicResource, UnsafeGameUrlError } from '@/lib/fetchGameSpecification';
import { readBoundedText, RequestBodyLimitError } from '@/lib/boundedRequest';
import { apiPolicy } from '@/lib/apiPolicy';
import {
  checkRateLimit,
  getClientIp,
  isInternalRequest,
  PROXY_RATE_LIMIT,
  rateLimitResponseHeaders,
} from '@/lib/rateLimit';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Expose-Headers': 'X-CGS-Final-URL',
  // An upstream HTML/SVG document must never execute with CGS's Firebase session.
  'Content-Security-Policy': "sandbox; default-src 'none'",
  'X-Content-Type-Options': 'nosniff',
};

// The proxy exists for game data and images. Refusing documents (HTML, SVG, XML, PDF, ...) keeps
// cgs.games from presenting arbitrary third-party pages under its own URL.
const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);
const TEXT_TYPES = new Set(['application/json', 'text/plain', 'text/csv']);
const DOWNLOAD_TYPES = new Set([
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
]);

// CGS deck files are plain text, but static hosts can label a deck extension with an unrelated
// type: GitHub Pages serves .svd (Starvoxel deck codes) as application/vnd.svd. Such decks are
// served as plain text, which the nosniff and sandbox headers keep inert.
const DECK_FILE_EXTENSIONS = ['.dec', '.hsd', '.lor', '.svd', '.txt', '.ydk'];
const DECK_CONTENT_TYPE = 'text/plain; charset=utf-8';

/** Returns whether the requested path names a CGS deck file. */
function isDeckFile(url: URL): boolean {
  const path = url.pathname.toLowerCase();
  return DECK_FILE_EXTENSIONS.some((extension) => path.endsWith(extension));
}

/** Returns the bare media type when the proxy may serve it, otherwise null. */
function proxiedMediaType(contentType: string): string | null {
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  const allowed =
    IMAGE_TYPES.has(mediaType) ||
    TEXT_TYPES.has(mediaType) ||
    DOWNLOAD_TYPES.has(mediaType) ||
    /^application\/[a-z0-9.+-]+\+json$/.test(mediaType);
  return allowed ? mediaType : null;
}

/** Forwards an HTTPS request, preserving successes and normalizing upstream failures. */
async function forward(request: Request, method: 'GET' | 'POST') {
  let url: URL;
  try {
    const incoming = new URL(request.url);
    const rawPath = incoming.pathname.substring('/api/proxy/'.length).replace(/\/$/, '');
    url = new URL('https://' + rawPath);
    // Preserve the existing GET query forwarding and POST JSON behavior.
    if (method === 'GET') url.search = incoming.search;
  } catch {
    return apiError('Invalid proxy URL', 400, corsHeaders);
  }
  try {
    const body = method === 'POST' ? await readBoundedText(request, 16 * 1024 * 1024) : undefined;
    const response = await fetchPublicResource(url.href, {
      method,
      body,
      maxBytes: 100 * 1024 * 1024,
      accept: '*/*',
      stream: true,
      signal: request.signal,
    });
    // Names the exact resource checked, so image fallbacks can confirm it matches what they load.
    const checkedHeaders = { ...corsHeaders, 'X-Proxy-Upstream-Url': url.href };
    if (!response.ok) {
      await response.body?.cancel();
      const status = response.status >= 400 ? response.status : 502;
      return apiError(
        'The upstream resource returned an error',
        status,
        {
          ...checkedHeaders,
          ...(response.headers.has('retry-after')
            ? { 'Retry-After': response.headers.get('retry-after')! }
            : {}),
        },
        {
          code: 'UPSTREAM_ERROR',
          hint: 'Check access to the upstream resource or try again later; authenticating to this proxy does not authenticate upstream.',
        },
      );
    }
    let contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    let mediaType = proxiedMediaType(contentType);
    if (!mediaType && isDeckFile(url)) {
      contentType = DECK_CONTENT_TYPE;
      mediaType = 'text/plain';
    }
    if (!mediaType) {
      await response.body?.cancel();
      return apiError(
        'The upstream content type is not supported by this proxy',
        502,
        checkedHeaders,
        {
          code: 'UNSUPPORTED_UPSTREAM_TYPE',
          hint: 'The proxy serves only images, JSON, plain text, CSV, CGS deck files, and binary downloads such as zip archives.',
        },
      );
    }
    const headers = new Headers(corsHeaders);
    headers.set('Content-Type', contentType);
    // Keep this alongside the body in browser/CDN caches, including HEAD responses.
    if (response.url) headers.set('X-CGS-Final-URL', response.url);
    // Binary downloads must never be rendered as a page on the cgs.games origin.
    if (DOWNLOAD_TYPES.has(mediaType)) headers.set('Content-Disposition', 'attachment');
    const encoding = response.headers.get('content-encoding');
    if (encoding) headers.set('Content-Encoding', encoding);
    if (method === 'POST') headers.set('Cache-Control', 'no-store');
    if (method === 'GET' && contentType.toLowerCase().startsWith('image/')) {
      // Retain upstream restrictions and validators instead of dropping them.
      for (const name of ['cache-control', 'expires', 'etag', 'last-modified', 'age', 'vary']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      // Only plain public image URLs get a default lifetime. Tokenized images,
      // varying responses and cookie-setting responses must opt in upstream.
      if (
        !headers.has('cache-control') &&
        !headers.has('expires') &&
        !headers.has('vary') &&
        !response.headers.has('set-cookie') &&
        !url.search
      ) {
        headers.set('Cache-Control', 'public, max-age=3600');
      }
    }
    return new NextResponse(response.body, {
      status: response.status,
      headers,
    });
  } catch (error) {
    if (error instanceof RequestBodyLimitError)
      return apiError('Proxy request exceeds 16 MiB', 413, corsHeaders);
    if (error instanceof UnsafeGameUrlError)
      return apiError('Use a public HTTPS resource on port 443', 400, corsHeaders);
    console.error('Proxy request failed:', error);
    // Distinct from UPSTREAM_ERROR: no public endpoint answered (DNS, network, too many redirects),
    // so image fallbacks must not load this URL directly.
    return apiError('Failed to fetch the upstream resource', 502, corsHeaders, {
      code: 'UPSTREAM_UNREACHABLE',
      hint: 'Check that the upstream host is reachable and redirects at most five times.',
    });
  }
}

/** Applies API policy locally because middleware would buffer this endpoint's request body. */
async function handle(request: Request, method: 'GET' | 'POST' | 'HEAD') {
  const policy = apiPolicy(request);
  if (policy.response) return policy.response;
  // The image optimizer's internal fetches carry no client IP; proxy.ts limits those per visitor.
  if (!isInternalRequest(request)) {
    const limit = checkRateLimit('proxy:' + getClientIp(request), PROXY_RATE_LIMIT);
    if (!limit.allowed) {
      // Quota fields go only on 429s, so successful responses stay shared-cacheable.
      return apiError('Too many proxy requests. Please try again later.', 429, {
        ...corsHeaders,
        ...policy.headers,
        ...rateLimitResponseHeaders(limit, PROXY_RATE_LIMIT, 'proxy'),
      });
    }
  }
  const response = await forward(request, method === 'POST' ? 'POST' : 'GET');
  for (const [name, value] of Object.entries(policy.headers)) {
    if (name === 'Vary' && response.headers.has(name)) response.headers.append(name, value);
    else response.headers.set(name, value);
  }
  if (method === 'HEAD') {
    await response.body?.cancel();
    return new NextResponse(null, { status: response.status, headers: response.headers });
  }
  return response;
}

/** Proxies a public resource with its original media type and GET query parameters. */
export async function GET(request: NextRequest) {
  return handle(request, 'GET');
}

/** Forwards a JSON POST body and normalizes unsuccessful upstream responses. */
export async function POST(request: Request) {
  return handle(request, 'POST');
}

/** Returns upstream headers and promptly cancels the streaming body. */
export async function HEAD(request: Request) {
  return handle(request, 'HEAD');
}

/** Keeps method errors and preflight responses consistent without global middleware. */
function policyResponse(request: Request) {
  return apiPolicy(request).response ?? apiError('Method not allowed', 405, corsHeaders);
}
export {
  policyResponse as OPTIONS,
  policyResponse as PUT,
  policyResponse as PATCH,
  policyResponse as DELETE,
};
