// Reads an eighth of the size of a progressive JPEG from its first scan. Decoders keep all coefficients of
// such a file in memory, which is hundreds of megabytes for a large play mat. But the first scan has the
// average of each block of 8x8 pixels, which is enough for the small textures of a pack.

/** Pixels are RGB, or gray if there is one channel. */
export interface Preview {
  width: number;
  height: number;
  channels: 1 | 3;
  pixels: Uint8Array;
}

interface Component {
  id: number;
  /** Blocks in each unit of the scan. */
  across: number;
  down: number;
  quantization: number;
  /** Blocks in a row, with those that fill the last unit. */
  stride: number;
  samples: Uint8Array;
}

/** Symbols by the length of their code. */
interface HuffmanTable {
  counts: Uint8Array;
  symbols: Uint8Array;
}

const damaged = () => new Error('The JPEG is damaged.');
const unsupported = () =>
  new Error('The image is too large, and this kind of JPEG has no preview.');

/** Reads the bits of a scan, which ends at a marker. */
class BitReader {
  private readonly data: Buffer;
  private position: number;
  private byte = 0;
  private left = 0;

  constructor(data: Buffer, position: number) {
    this.data = data;
    this.position = position;
  }

  private bit(): number {
    if (this.left === 0) {
      if (this.position >= this.data.length) throw damaged();
      this.byte = this.data[this.position++];
      // A zero follows each 0xff that is not a marker.
      if (this.byte === 0xff && this.data[this.position++] !== 0) throw damaged();
      this.left = 8;
    }
    return (this.byte >> --this.left) & 1;
  }

  symbol({ counts, symbols }: HuffmanTable): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let length = 0; length < 16; length++) {
      code |= this.bit();
      const count = counts[length];
      if (code - first < count) return symbols[index + code - first];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw damaged();
  }

  /** A number of so many bits. Those that start with 0 are negative. */
  difference(length: number): number {
    if (length > 11) throw damaged();
    let value = 0;
    for (let i = 0; i < length; i++) value = (value << 1) | this.bit();
    return length > 0 && value < 1 << (length - 1) ? value - (1 << length) + 1 : value;
  }

  restart() {
    this.left = 0;
    while (this.data[this.position] === 0xff && this.data[this.position + 1] === 0xff)
      this.position++;
    if (this.data[this.position] !== 0xff || (this.data[this.position + 1] & 0xf8) !== 0xd0)
      throw damaged();
    this.position += 2;
  }
}

/** Throws if the file is damaged, or not a progressive JPEG whose first scan has all its colors. */
export function readPreview(file: Buffer): Preview {
  const quantization = new Map<number, number>();
  const tables = new Map<number, HuffmanTable>();
  let components: Component[] = [];
  let width = 0;
  let height = 0;
  let restartInterval = 0;
  let jfif = false;
  let adobeTransform: number | undefined;

  let position = 2;
  while (position + 4 <= file.length) {
    if (file[position] !== 0xff) throw damaged();
    const marker = file[position + 1];
    if (marker === 0xff) {
      position++;
      continue;
    }
    const end = position + 2 + file.readUInt16BE(position + 2);
    const segment = file.subarray(position + 4, end);
    if (end > file.length) throw damaged();
    position = end;

    if (marker === 0xdb) {
      // Only the first value of each table is for the averages.
      for (let i = 0; i < segment.length;) {
        const wide = segment[i] >> 4 !== 0;
        quantization.set(segment[i] & 15, wide ? segment.readUInt16BE(i + 1) : segment[i + 1]);
        i += wide ? 129 : 65;
      }
    } else if (marker === 0xc4) {
      for (let i = 0; i < segment.length;) {
        const counts = segment.subarray(i + 1, i + 17);
        const total = counts.reduce((sum, count) => sum + count, 0);
        tables.set(segment[i], { counts, symbols: segment.subarray(i + 17, i + 17 + total) });
        i += 17 + total;
      }
    } else if (marker === 0xdd) {
      restartInterval = segment.readUInt16BE(0);
    } else if (marker === 0xe0 && segment.toString('latin1', 0, 5) === 'JFIF\0') {
      jfif = true;
    } else if (marker === 0xee && segment.toString('latin1', 0, 5) === 'Adobe') {
      adobeTransform = segment[11];
    } else if (marker === 0xc2) {
      height = segment.readUInt16BE(1);
      width = segment.readUInt16BE(3);
      const count = segment[5];
      if (segment[0] !== 8 || !width || !height || (count !== 1 && count !== 3))
        throw unsupported();
      components = Array.from({ length: count }, (_, index) => {
        const [id, factors, table] = segment.subarray(6 + index * 3, 9 + index * 3);
        // A scan of one component has one block after the other.
        const [across, down] = count === 1 ? [1, 1] : [factors >> 4, factors & 15];
        if (!(across >= 1 && across <= 4 && down >= 1 && down <= 4)) throw damaged();
        return { id, across, down, quantization: table, stride: 0, samples: new Uint8Array() };
      });
    } else if (marker === 0xda) {
      const count = segment[0];
      const [start, stop, precision] = segment.subarray(1 + count * 2);
      if (!components.length || count !== components.length || start !== 0 || stop !== 0)
        throw unsupported();
      const scanTables = components.map((component, index) => {
        const table = tables.get(segment[2 + index * 2] >> 4);
        if (segment[1 + index * 2] !== component.id || !table) throw damaged();
        return table;
      });
      const scan = { scanTables, shift: precision & 15, restartInterval, quantization };
      readScan(new BitReader(file, position), components, width, height, scan);
      // As libjpeg decides it. Files that do not tell may name their components.
      const named = components.map(({ id }) => String.fromCharCode(id)).join('') === 'RGB';
      const rgb = !jfif && (adobeTransform === undefined ? named : adobeTransform === 0);
      return toPixels(components, width, height, rgb);
    } else if (marker >= 0xc0 && marker <= 0xcf) {
      throw unsupported();
    }
  }
  throw damaged();
}

function readScan(
  bits: BitReader,
  components: Component[],
  width: number,
  height: number,
  scan: {
    scanTables: HuffmanTable[];
    shift: number;
    restartInterval: number;
    quantization: Map<number, number>;
  },
) {
  const unitsAcross = Math.ceil(width / 8 / Math.max(...components.map(({ across }) => across)));
  const unitsDown = Math.ceil(height / 8 / Math.max(...components.map(({ down }) => down)));
  const scales = components.map((component) => {
    component.stride = unitsAcross * component.across;
    component.samples = new Uint8Array(component.stride * unitsDown * component.down);
    const step = scan.quantization.get(component.quantization);
    if (!step) throw damaged();
    return (step * (1 << scan.shift)) / 8;
  });
  const last = components.map(() => 0);
  for (let unit = 0; unit < unitsAcross * unitsDown; unit++) {
    if (scan.restartInterval && unit > 0 && unit % scan.restartInterval === 0) {
      bits.restart();
      last.fill(0);
    }
    const unitX = unit % unitsAcross;
    const unitY = Math.floor(unit / unitsAcross);
    for (let c = 0; c < components.length; c++) {
      const { across, down, stride, samples } = components[c];
      for (let y = 0; y < down; y++)
        for (let x = 0; x < across; x++) {
          last[c] += bits.difference(bits.symbol(scan.scanTables[c]));
          const value = Math.round(last[c] * scales[c] + 128);
          samples[(unitY * down + y) * stride + unitX * across + x] = clamp(value);
        }
    }
  }
}

const clamp = (value: number) => Math.max(0, Math.min(255, value));

function toPixels(
  components: Component[],
  fullWidth: number,
  fullHeight: number,
  rgb: boolean,
): Preview {
  const width = Math.ceil(fullWidth / 8);
  const height = Math.ceil(fullHeight / 8);
  const channels = components.length === 1 ? 1 : 3;
  const pixels = new Uint8Array(width * height * channels);
  const mostAcross = Math.max(...components.map(({ across }) => across));
  const mostDown = Math.max(...components.map(({ down }) => down));
  components.forEach(({ across, down, stride, samples }, c) => {
    for (let y = 0; y < height; y++) {
      const row = Math.floor((y * down) / mostDown) * stride;
      for (let x = 0; x < width; x++)
        pixels[(y * width + x) * channels + c] =
          samples[row + Math.floor((x * across) / mostAcross)];
    }
  });
  if (channels === 3 && !rgb)
    for (let i = 0; i < pixels.length; i += 3) {
      const y = pixels[i];
      const blue = pixels[i + 1] - 128;
      const red = pixels[i + 2] - 128;
      pixels[i] = clamp(Math.round(y + 1.402 * red));
      pixels[i + 1] = clamp(Math.round(y - 0.344136 * blue - 0.714136 * red));
      pixels[i + 2] = clamp(Math.round(y + 1.772 * blue));
    }
  return { width, height, channels, pixels };
}
