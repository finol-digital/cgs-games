// Encodes images as .t3x textures, which the 3DS loads with Tex3DS_TextureImport. Opaque images become
// RGB565; images with transparency become RGBA8, which keeps rounded corners smooth.
import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import type { Sharp } from 'sharp';
import { readPreview } from '@/lib/pack/jpeg';

/** Pixels are RGBA, 4 bytes each, with straight (not premultiplied) alpha. */
export interface Bitmap {
  width: number;
  height: number;
  pixels: Uint8Array;
}

export interface EncodedImage {
  thumbnail: Buffer;
  zoom: Buffer;
}

const FORMAT_RGBA8 = 0;
const FORMAT_RGB565 = 3;
const MAX_PIXELS = 100_000_000;
/**
 * The same for files that have to be unpacked as a whole. The others are read line by line, and of larger
 * progressive JPEGs only the preview is.
 */
const MAX_WHOLE_PIXELS = 20_000_000;
/** Images with more than this are converted alone. */
const LARGE_PIXELS = 4_000_000;
// Images fit a box given by its short and long side.
const THUMBNAIL = { short: 64, long: 128 };
const ZOOM = { short: 256, long: 512 };

/** Lets only some tasks run at a time, of all requests. The others wait for their turn. */
class Turns {
  private readonly total: number;
  private free: number;
  private readonly waiting: { needed: number; start: () => void }[] = [];

  constructor(total: number) {
    this.total = total;
    this.free = total;
  }

  /** A task that runs alone waits for the others to end. */
  async run<T>(task: () => Promise<T>, alone: boolean): Promise<T> {
    const needed = alone ? this.total : 1;
    await new Promise<void>((start) => {
      this.waiting.push({ needed, start });
      this.next();
    });
    try {
      return await task();
    } finally {
      this.free += needed;
      this.next();
    }
  }

  private next() {
    while (this.waiting.length > 0 && this.waiting[0].needed <= this.free) {
      const { needed, start } = this.waiting.shift()!;
      this.free -= needed;
      start();
    }
  }
}

const turns = new Turns(2);

async function fit(image: Sharp, wide: boolean, box: { short: number; long: number }) {
  const { data, info } = await image
    .clone()
    .resize({
      width: wide ? box.long : box.short,
      height: wide ? box.short : box.long,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, pixels: data };
}

const PNG_HEADER_END = 33;

/** Raw pixels cannot have a color profile, so those with one become a PNG that does. */
async function openPreview(file: Buffer, profile?: Buffer): Promise<Sharp> {
  const { width, height, channels, pixels } = readPreview(file);
  const image = sharp(pixels, { raw: { width, height, channels } });
  if (!profile) return image;
  const png = await image.png({ compressionLevel: 1 }).toBuffer();
  const body = Buffer.concat([Buffer.from('iCCPprofile\0\0', 'latin1'), deflateSync(profile)]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length - 4); // without the type
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  const header = png.subarray(0, PNG_HEADER_END);
  return sharp(Buffer.concat([header, length, body, checksum, png.subarray(PNG_HEADER_END)]));
}

/** Converts an image file to both sizes that a pack has of each image. Throws if it is none. */
export async function encodeImage(file: Buffer): Promise<EncodedImage> {
  const image = sharp(file, { limitInputPixels: MAX_PIXELS });
  const { width, height, format, isProgressive, icc } = await image.metadata();
  const whole = isProgressive || (format !== 'jpeg' && format !== 'png');
  const preview = whole && width * height > MAX_WHOLE_PIXELS;
  if (preview && format !== 'jpeg') throw new Error('The image is too large.');
  const wide = width > height;
  return turns.run(
    async () => {
      const source = preview ? await openPreview(file, icc) : image;
      const zoom = await fit(source, wide, ZOOM);
      const thumbnail = await fit(source, wide, THUMBNAIL);
      return { thumbnail: encodeTexture(thumbnail), zoom: encodeTexture(zoom) };
    },
    width * height > LARGE_PIXELS,
  );
}

function textureSize(size: number): number {
  let result = 8;
  while (result < size) result *= 2;
  return result;
}

export function encodeTexture(image: Bitmap): Buffer {
  const width = textureSize(image.width);
  const height = textureSize(image.height);
  const opaque = isOpaque(image.pixels);
  const header = Buffer.alloc(17);
  header.writeUInt16LE(1, 0); // sub-texture count
  header[2] = (Math.log2(width) - 3) | ((Math.log2(height) - 3) << 3);
  header[3] = opaque ? FORMAT_RGB565 : FORMAT_RGBA8;
  // The sub-texture's edges are in 1/1024ths, with the vertical origin at the bottom.
  const right = Math.floor((image.width * 1024) / width);
  const bottom = 1024 - Math.floor((image.height * 1024) / height);
  [image.width, image.height, 0, 1024, right, bottom].forEach((value, index) =>
    header.writeUInt16LE(value, 5 + index * 2),
  );
  return Buffer.concat([header, compress(tile(image, width, height, opaque))]);
}

function isOpaque(pixels: Uint8Array): boolean {
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return false;
  return true;
}

/**
 * The GPU stores 8x8 tiles, with the pixels inside each in Z-order. Space beyond the image repeats
 * its last row and column, so filtering at the edge does not blend in black.
 */
function tile(image: Bitmap, width: number, height: number, opaque: boolean): Uint8Array {
  const pixels = opaque ? image.pixels : bleedColor(image);
  const output = new Uint8Array(width * height * (opaque ? 2 : 4));
  const scale = (value: number, max: number) => Math.floor((value * max + 127) / 255);
  let o = 0;
  for (let tileY = 0; tileY < height; tileY += 8)
    for (let tileX = 0; tileX < width; tileX += 8)
      for (let i = 0; i < 64; i++) {
        const inX = (i & 1) | ((i >> 1) & 2) | ((i >> 2) & 4);
        const inY = ((i >> 1) & 1) | ((i >> 2) & 2) | ((i >> 3) & 4);
        const x = Math.min(image.width - 1, tileX + inX);
        const y = Math.min(image.height - 1, tileY + inY);
        const p = (y * image.width + x) * 4;
        if (opaque) {
          const color =
            (scale(pixels[p], 31) << 11) |
            (scale(pixels[p + 1], 63) << 5) |
            scale(pixels[p + 2], 31);
          output[o++] = color & 0xff;
          output[o++] = color >> 8;
        } else {
          output[o++] = pixels[p + 3];
          output[o++] = pixels[p + 2];
          output[o++] = pixels[p + 1];
          output[o++] = pixels[p];
        }
      }
  return output;
}

/**
 * Gives each fully transparent pixel the color of its visible neighbors. Its own color is invisible,
 * but filtering would otherwise mix it into the card's edge. Others become black, which compresses best.
 */
function bleedColor({ width, height, pixels }: Bitmap): Uint8Array {
  const output = Uint8Array.from(pixels);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (pixels[o + 3] !== 0) continue;
      const sum = [0, 0, 0];
      let count = 0;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++)
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const n = (ny * width + nx) * 4;
          if (pixels[n + 3] === 0) continue;
          for (let c = 0; c < 3; c++) sum[c] += pixels[n + c];
          count++;
        }
      for (let c = 0; c < 3; c++) output[o + c] = count ? Math.floor(sum[c] / count) : 0;
    }
  return output;
}

const WINDOW = 0x1000;
const MIN_MATCH = 3;
const MAX_MATCH = 0x10110;
const MAX_CHAIN = 64;

/** LZ11 compression as read by libctru's decompress(). The result is padded to 4 bytes. */
export function compress(data: Uint8Array): Buffer {
  const { length } = data;
  // At worst each byte is stored as it is, with a flag for every eight.
  const output = Buffer.alloc(4 + length + Math.ceil(length / 8) + 4);
  output.writeUInt32LE((length << 8) | 0x11, 0);
  let end = 4;
  const head = new Int32Array(1 << 16).fill(-1);
  const previous = new Int32Array(length);
  const hashAt = (i: number) =>
    ((data[i] << 8) ^ (data[i + 1] << 4) ^ (data[i + 2] * 0x9e5)) & 0xffff;

  let position = 0;
  while (position < length) {
    const flags = end++;
    for (let bit = 7; bit >= 0 && position < length; bit--) {
      const limit = Math.min(MAX_MATCH, length - position);
      let best = 0;
      let distance = 0;
      if (limit >= MIN_MATCH) {
        let candidate = head[hashAt(position)];
        for (let i = 0; i < MAX_CHAIN && candidate >= 0; i++) {
          if (position - candidate > WINDOW) break;
          if (data[candidate + best] === data[position + best]) {
            let same = 0;
            while (same < limit && data[candidate + same] === data[position + same]) same++;
            if (same > best) {
              best = same;
              distance = position - candidate - 1;
            }
            if (same === limit) break;
          }
          candidate = previous[candidate];
        }
      }
      if (best < MIN_MATCH) {
        output[end++] = data[position];
        best = 1;
      } else {
        output[flags] |= 1 << bit;
        if (best <= 0x10) {
          output[end++] = ((best - 1) << 4) | (distance >> 8);
        } else if (best <= 0x110) {
          const rest = best - 0x11;
          output[end++] = rest >> 4;
          output[end++] = ((rest & 15) << 4) | (distance >> 8);
        } else {
          const rest = best - 0x111;
          output[end++] = 0x10 | (rest >> 12);
          output[end++] = (rest >> 4) & 0xff;
          output[end++] = ((rest & 15) << 4) | (distance >> 8);
        }
        output[end++] = distance & 0xff;
      }
      for (const stop = position + best; position < stop; position++) {
        if (position + MIN_MATCH > length) continue;
        const hash = hashAt(position);
        previous[position] = head[hash];
        head[hash] = position;
      }
    }
  }
  return output.subarray(0, Math.ceil(end / 4) * 4);
}
