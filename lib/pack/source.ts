// Downloads the files of a game, within limits for the whole game.
import JSZip from 'jszip';
import { readZipEntry, ZipLimitError } from '@/lib/cgsZipUtils';
import { fetchPublicResource, UnsafeGameUrlError } from '@/lib/fetchGameSpecification';
import { BusyError, ConversionError, tooLarge } from '@/lib/pack/error';

/** Downloaded (and unpacked) bytes of one game, without images. Parsing takes several times as much. */
const MAX_GAME_BYTES = 48 * 1024 * 1024;
/** From here on a game is converted only if no other large one is. */
const LARGE_GAME_BYTES = 24 * 1024 * 1024;
/** Objects, lists and their items in all files of a game. The largest known games have 1.3 million. */
const MAX_VALUES = 3_000_000;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_ALL_IMAGE_BYTES = 64 * 1024 * 1024;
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

/** Bytes that several downloads share. They count as they arrive, also if the downloads are parallel. */
export interface Budget {
  remaining: number;
  /** The error when there are none left. */
  exceeded: () => Error;
}

/** Reads what a server sends. Takes its bytes from the budget, and returns them if it fails. */
async function readBody(response: Response, budget: Budget): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader?.read();
      if (!chunk || chunk.done) break;
      size += chunk.value.length;
      budget.remaining -= chunk.value.length;
      if (budget.remaining < 0) throw budget.exceeded();
      chunks.push(chunk.value);
    }
  } catch (error) {
    budget.remaining += size;
    reader?.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks, size);
}

/**
 * Fetches a file with a second try, because a game can take hundreds of requests and fails with any
 * of them. The file is empty if the server answers with an error.
 */
async function fetchTwice(
  fetchResource: FetchResource,
  url: string,
  options: NonNullable<Parameters<FetchResource>[1]> & { signal: AbortSignal },
  timeout: number,
  budget: Budget,
): Promise<{ response: Response; bytes: Uint8Array }> {
  const attempt = async () => {
    const response = await fetchResource(url, {
      ...options,
      stream: true,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]),
    });
    if (response.ok) return { response, bytes: await readBody(response, budget) };
    response.body?.cancel().catch(() => {});
    return { response, bytes: new Uint8Array() };
  };
  const transient = (error: unknown) =>
    !(error instanceof UnsafeGameUrlError) && !isTooLarge(error) && !options.signal.aborted;
  try {
    const result = await attempt();
    if (result.response.status !== 429 && result.response.status < 500) return result;
  } catch (error) {
    if (!transient(error)) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return attempt();
}

const isTooLarge = (error: unknown) =>
  error instanceof ZipLimitError ||
  error instanceof BusyError ||
  (error instanceof Error && error.message.includes('exceeds'));

/** Objects, lists and their items in a JSON text. Each takes far more memory than its text. */
function countValues(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const character = text.charCodeAt(i);
    if (character === 0x7b || character === 0x5b || character === 0x2c) count++;
  }
  return count;
}

/** Call close when the game is converted, or if that fails. */
export class GameSource {
  /** The one that loads a large game. Two at once would not fit in memory. */
  private static large: GameSource | null = null;

  private readonly budget = { remaining: MAX_GAME_BYTES, exceeded: () => limitError };
  private values = MAX_VALUES;
  private readonly running = new Set<Promise<unknown>>();
  private readonly closed = new AbortController();
  private readonly signal: AbortSignal;
  private readonly fetchResource: FetchResource;

  constructor(signal: AbortSignal, fetchResource: FetchResource = fetchPublicResource) {
    this.signal = AbortSignal.any([signal, this.closed.signal]);
    this.fetchResource = fetchResource;
  }

  /** Stops the downloads that still run, and waits until they have. */
  async close() {
    this.closed.abort();
    await Promise.allSettled(this.running);
    if (GameSource.large === this) GameSource.large = null;
  }

  /** Downloads a text file. What names it in the message if that fails. */
  async download(what: string, address: string, options: DownloadOptions = {}): Promise<Download> {
    const download = this.load(what, address, options);
    this.running.add(download);
    try {
      return await download;
    } finally {
      this.running.delete(download);
    }
  }

  private async load(what: string, address: string, options: DownloadOptions): Promise<Download> {
    const url = publicUrl(address);
    if (!url) throw new ConversionError(`The URL of ${what} is not a public web address.`);
    let response: Response;
    let bytes: Uint8Array;
    try {
      const request = {
        method: options.body === undefined ? ('GET' as const) : ('POST' as const),
        body: options.body,
        headers: options.headers,
        maxBytes: this.budget.remaining,
        accept: '*/*',
        signal: this.signal,
      };
      ({ response, bytes } = await fetchTwice(
        this.fetchResource,
        url,
        request,
        FILE_TIMEOUT_MS,
        this.budget,
      ));
    } catch (error) {
      if (error instanceof UnsafeGameUrlError)
        throw new ConversionError(`The URL of ${what} is not a public web address.`);
      if (isTooLarge(error)) throw tooLarge();
      console.warn(`Pack conversion: ${url} failed:`, error);
      throw new ConversionError(`The server with ${what} does not respond.`);
    }
    if (!response.ok)
      throw new ConversionError(`The server with ${what} answers with error ${response.status}.`);
    if (options.zipped) bytes = await this.unzip(what, bytes);
    if (MAX_GAME_BYTES - this.budget.remaining > LARGE_GAME_BYTES) {
      GameSource.large ??= this;
      if (GameSource.large !== this) throw new BusyError();
    }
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
      return await readZipEntry(entry, this.budget);
    } catch (error) {
      if (error instanceof ZipLimitError) throw tooLarge();
      throw new ConversionError(`The archive with ${what} cannot be read.`);
    }
  }

  async json(what: string, address: string, options?: DownloadOptions) {
    const file = await this.download(what, address, options);
    this.values -= countValues(file.text);
    if (this.values < 0) throw tooLarge();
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

/** Image files in memory, of all requests. */
const imageBudget: Budget = {
  remaining: MAX_ALL_IMAGE_BYTES,
  exceeded: () => new BusyError(),
};

/**
 * Downloads an image and returns what becomes of it, or null if it is not there. Throws a BusyError if
 * too many are in memory.
 */
export async function withImage<T>(
  url: string,
  signal: AbortSignal,
  // eslint-disable-next-line no-unused-vars -- This parameter describes the callback's type.
  convert: (file: Buffer) => Promise<T>,
  budget = imageBudget,
  fetchResource: FetchResource = fetchPublicResource,
): Promise<T | null> {
  const options = { maxBytes: MAX_IMAGE_BYTES, accept: 'image/*', signal };
  const { response, bytes } = await fetchTwice(
    fetchResource,
    url,
    options,
    IMAGE_TIMEOUT_MS,
    budget,
  );
  try {
    return response.ok ? await convert(bytes as Buffer) : null;
  } finally {
    budget.remaining += bytes.length;
  }
}

/**
 * Runs a task for each item, a few at a time, and returns the results in order. Once one fails, no more
 * are started.
 */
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
        try {
          results[index] = await task(items[index], index);
        } catch (error) {
          next = items.length;
          throw error;
        }
      }
    }),
  );
  return results;
}
