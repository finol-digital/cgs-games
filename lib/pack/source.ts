// Downloads the files of a game, within limits for the whole game.
import JSZip from 'jszip';
import { readZipEntry, ZipLimitError } from '@/lib/cgsZipUtils';
import { fetchPublicResource, UnsafeGameUrlError } from '@/lib/fetchGameSpecification';
import { ConversionError } from '@/lib/pack/error';

/** Downloaded (and unpacked) bytes of one game, without images. Parsing takes several times as much. */
const MAX_GAME_BYTES = 48 * 1024 * 1024;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_URL_LENGTH = 2048;
const FILE_TIMEOUT_MS = 30 * 1000;
const IMAGE_TIMEOUT_MS = 12 * 1000;
const RETRY_DELAY_MS = 1000;

export type FetchResource = typeof fetchPublicResource;

export interface DownloadOptions {
  body?: string;
  headers?: Record<string, string>;
  /** The file is in a zip archive. */
  zipped?: boolean;
  /** The file has an extra character at the start and the end. */
  wrapped?: boolean;
}

export interface Download {
  text: string;
  /** Where it was found after redirects. */
  url: string;
  headers: Headers;
}

/**
 * Returns an absolute URL that can be downloaded, or null. Hosts are asked with HTTPS, and what goes
 * through the proxy of this site is fetched from where it comes from.
 */
export function publicUrl(value: string, base?: string): string | null {
  const direct = value
    .trim()
    .replace(/^https?:\/\/(?:www\.)?cgs\.games\/api\/proxy\/(?:https?:\/{1,2})?/i, 'https://');
  let url: URL;
  try {
    url = new URL(direct, base);
  } catch {
    return null;
  }
  if (url.protocol === 'http:' && !url.port) url.protocol = 'https:';
  url.hash = '';
  return url.protocol === 'https:' && url.href.length <= MAX_URL_LENGTH ? url.href : null;
}

/**
 * Fetches a file with a second try, because a game can take hundreds of requests and fails with any
 * of them.
 */
async function fetchTwice(
  fetchResource: FetchResource,
  url: string,
  options: NonNullable<Parameters<FetchResource>[1]> & { signal: AbortSignal },
  timeout: number,
): Promise<Response> {
  const attempt = () =>
    fetchResource(url, {
      ...options,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]),
    });
  const transient = (error: unknown) =>
    !(error instanceof UnsafeGameUrlError) && !isTooLarge(error) && !options.signal.aborted;
  try {
    const response = await attempt();
    if (response.status !== 429 && response.status < 500) return response;
  } catch (error) {
    if (!transient(error)) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return attempt();
}

const isTooLarge = (error: unknown) => error instanceof Error && error.message.includes('exceeds');

export class GameSource {
  private remaining = MAX_GAME_BYTES;

  private readonly signal: AbortSignal;
  private readonly fetchResource: FetchResource;

  constructor(signal: AbortSignal, fetchResource: FetchResource = fetchPublicResource) {
    this.signal = signal;
    this.fetchResource = fetchResource;
  }

  private tooLarge = () => new ConversionError('The game is too large for a Nintendo 3DS.');

  /** Downloads a text file. What names it in the message if that fails. */
  async download(what: string, address: string, options: DownloadOptions = {}): Promise<Download> {
    const url = publicUrl(address);
    if (!url) throw new ConversionError(`The URL of ${what} is not a public web address.`);
    let response: Response;
    let bytes: Uint8Array;
    try {
      const request = {
        method: options.body === undefined ? ('GET' as const) : ('POST' as const),
        body: options.body,
        headers: options.headers,
        maxBytes: MAX_GAME_BYTES,
        accept: '*/*',
        signal: this.signal,
      };
      response = await fetchTwice(this.fetchResource, url, request, FILE_TIMEOUT_MS);
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (error instanceof UnsafeGameUrlError)
        throw new ConversionError(`The URL of ${what} is not a public web address.`);
      if (isTooLarge(error)) throw this.tooLarge();
      console.warn(`Pack conversion: ${url} failed:`, error);
      throw new ConversionError(`The server with ${what} does not respond.`);
    }
    if (!response.ok)
      throw new ConversionError(`The server with ${what} answers with error ${response.status}.`);
    this.remaining -= bytes.length;
    if (this.remaining < 0) throw this.tooLarge();
    if (options.zipped) bytes = await this.unzip(what, bytes);
    let text = new TextDecoder().decode(bytes);
    if (options.wrapped) text = text.trim().slice(1, -1);
    return { text, url: response.url || url, headers: response.headers };
  }

  private async unzip(what: string, bytes: Uint8Array): Promise<Uint8Array> {
    try {
      const zip = await JSZip.loadAsync(bytes);
      const files = Object.values(zip.files).filter((file) => !file.dir);
      const entry = files.find((file) => file.name.toLowerCase().endsWith('.json')) ?? files[0];
      if (!entry) throw new Error('empty archive');
      const budget = { remaining: this.remaining, exceeded: () => limitError };
      const content = await readZipEntry(entry, budget);
      this.remaining = budget.remaining;
      return content;
    } catch (error) {
      if (error instanceof ZipLimitError) throw this.tooLarge();
      throw new ConversionError(`The archive with ${what} cannot be read.`);
    }
  }

  async json(what: string, address: string, options?: DownloadOptions) {
    const file = await this.download(what, address, options);
    return { ...file, data: parseJson(what, file.text) };
  }
}

const limitError = new ZipLimitError('The archive is too large', 'ARCHIVE_TOO_LARGE');

export function parseJson(what: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // CGS also accepts a comma after the last item. Strings are matched only to skip them.
    try {
      return JSON.parse(
        text.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_match, quoted) => quoted ?? ''),
      );
    } catch {
      throw new ConversionError(`The file with ${what} is not valid JSON.`);
    }
  }
}

/** Downloads an image, or returns null if it is not there. */
export async function downloadImage(
  url: string,
  signal: AbortSignal,
  fetchResource: FetchResource = fetchPublicResource,
): Promise<Buffer | null> {
  const options = { maxBytes: MAX_IMAGE_BYTES, accept: 'image/*', signal };
  const response = await fetchTwice(fetchResource, url, options, IMAGE_TIMEOUT_MS);
  return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
}

/** Runs a task for each item, a few at a time, and returns the results in order. */
export async function mapLimited<T, R>(
  items: T[],
  limit: number,
  // eslint-disable-next-line no-unused-vars -- This parameter describes the callback's type.
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index], index);
      }
    }),
  );
  return results;
}
