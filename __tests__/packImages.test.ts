/** @jest-environment node */
import sharp from 'sharp';
import { POST } from '@/app/api/3ds/images/route';
import { GET } from '@/app/api/3ds/pack/route';
import { fetchPublicResource } from '@/lib/fetchGameSpecification';
import { compress, encodeImage, encodeTexture } from '@/lib/pack/texture';

jest.mock('@/lib/fetchGameSpecification', () => ({
  ...jest.requireActual('@/lib/fetchGameSpecification'),
  fetchPublicResource: jest.fn(),
}));
const fetchMock = fetchPublicResource as jest.Mock;

/** Written from the description of the format, not from the compressor. */
function decompress(data: Buffer): Buffer {
  expect(data[0]).toBe(0x11);
  const output: number[] = [];
  const length = data.readUIntLE(1, 3);
  let p = 4;
  while (output.length < length) {
    const flags = data[p++];
    for (let bit = 7; bit >= 0 && output.length < length; bit--) {
      if (!((flags >> bit) & 1)) {
        output.push(data[p++]);
        continue;
      }
      const kind = data[p] >> 4;
      let count: number;
      if (kind === 0) {
        count = (((data[p] & 15) << 4) | (data[p + 1] >> 4)) + 0x11;
        p += 1;
      } else if (kind === 1) {
        count = (((data[p] & 15) << 12) | (data[p + 1] << 4) | (data[p + 2] >> 4)) + 0x111;
        p += 2;
      } else {
        count = kind + 1;
      }
      const distance = (((data[p] & 15) << 8) | data[p + 1]) + 1;
      p += 2;
      expect(distance).toBeLessThanOrEqual(output.length);
      for (let i = 0; i < count; i++) output.push(output[output.length - distance]);
    }
  }
  expect(output).toHaveLength(length);
  return Buffer.from(output);
}

const picture = (width: number, height: number, alpha = 1) =>
  sharp({ create: { width, height, channels: 4, background: { r: 255, g: 0, b: 0, alpha } } })
    .png()
    .toBuffer();

const post = (body: string) =>
  POST(new Request('https://cgs.games/api/3ds/images', { method: 'POST', body }));

describe('textures', () => {
  it('compresses without loss', () => {
    let seed = 1;
    const noise = () => (seed = (seed * 48271) % 2147483647) & 0xff;
    const inputs = [
      Buffer.alloc(0),
      Buffer.from([7]),
      Buffer.alloc(200_000, 5),
      Buffer.from(Array.from({ length: 9000 }, noise)),
      Buffer.from(Array.from({ length: 9000 }, () => noise() & 3)),
      Buffer.from('abcabcabcd'.repeat(70)),
    ];
    for (const input of inputs) {
      const output = compress(input);
      expect(output.length % 4).toBe(0);
      expect(decompress(output).equals(input)).toBe(true);
    }
    expect(compress(inputs[2]).length).toBeLessThan(40);
  });

  it('stores tiles in Z-order with the edge repeated', () => {
    const pixels = Buffer.alloc(3 * 2 * 4, 255);
    pixels.set([0, 0, 255], 4); // blue at 1, 0
    pixels.set([0, 255, 0], 12); // green at 0, 1
    const texture = encodeTexture({ width: 3, height: 2, pixels });
    expect([...texture.subarray(0, 5)]).toEqual([1, 0, 0, 3, 0]);
    const edges = [0, 1, 2, 3, 4, 5].map((i) => texture.readUInt16LE(5 + i * 2));
    expect(edges).toEqual([3, 2, 0, 1024, 384, 768]);
    const tile = decompress(texture.subarray(17));
    expect(tile).toHaveLength(128);
    const colors = [0, 1, 2, 3, 8, 10].map((i) => tile.readUInt16LE(i * 2));
    expect(colors).toEqual([0xffff, 0x001f, 0x07e0, 0xffff, 0x07e0, 0x07e0]);
  });

  it('fits images in both sizes and keeps transparency', async () => {
    const size = (texture: Buffer) => [texture.readUInt16LE(5), texture.readUInt16LE(7)];
    const tall = await encodeImage(await picture(500, 700));
    expect([size(tall.thumbnail), size(tall.zoom), tall.zoom[3]]).toEqual([
      [64, 90],
      [256, 358],
      3,
    ]);
    const wide = await encodeImage(await picture(1000, 500, 0.5));
    expect([size(wide.thumbnail), size(wide.zoom), wide.zoom[3]]).toEqual([
      [128, 64],
      [512, 256],
      0,
    ]);
    const small = await encodeImage(await picture(20, 30));
    expect([size(small.thumbnail), size(small.zoom)]).toEqual([
      [20, 30],
      [20, 30],
    ]);
  });
});

describe('large images', () => {
  const large = (progressive: boolean) =>
    sharp({ create: { width: 7000, height: 4000, channels: 3, background: 'red' } })
      .jpeg({ progressive })
      .toBuffer();

  it('converts play mats, but not if they take too much memory', async () => {
    await expect(encodeImage(await large(false))).resolves.toBeDefined();
    await expect(encodeImage(await large(true))).rejects.toThrow('too large');
  });
});

describe('/api/3ds', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockReset();
  });
  afterEach(() => jest.restoreAllMocks());

  it('returns textures in order, with zeros for images that fail', async () => {
    const file = await picture(50, 70);
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('good.png') ? new Response(new Uint8Array(file)) : new Response('<html>'),
    );
    const response = await post(
      'https://example.com/bad.png\nnot a url\nhttps://example.com/good.png\n',
    );
    expect(response.status).toBe(200);
    const data = Buffer.from(await response.arrayBuffer());
    const sizes = [0, 1, 2, 3, 4, 5].map((i) => data.readUInt32LE(i * 4));
    expect(sizes.slice(0, 4)).toEqual([0, 0, 0, 0]);
    const expected = await encodeImage(file);
    const zoomAt = 24 + Math.ceil(sizes[4] / 4) * 4;
    expect(data.subarray(24, 24 + sizes[4]).equals(expected.thumbnail)).toBe(true);
    expect(data.subarray(zoomAt, zoomAt + sizes[5]).equals(expected.zoom)).toBe(true);
    expect(data).toHaveLength(zoomAt + Math.ceil(sizes[5] / 4) * 4);
  });

  it('asks to wait while other images take all the memory', async () => {
    const release: (() => void)[] = [];
    const file = new Uint8Array(20 * 1024 * 1024);
    // These never end, and keep what they have sent.
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(file);
              release.push(() => controller.close());
            },
            cancel() {
              release.pop(); // the last one is that of the second request
            },
          }),
        ),
    );
    const first = post('https://example.com/a.png\n'.repeat(3));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await post('https://example.com/b.png');
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('10');
    release.forEach((close) => close());
    expect((await first).status).toBe(200);

    const picked = await picture(50, 70);
    fetchMock.mockImplementation(async () => new Response(new Uint8Array(picked)));
    const third = Buffer.from(
      await (await post('https://example.com/c.png\n'.repeat(8))).arrayBuffer(),
    );
    expect(third.readUInt32LE(0)).toBeGreaterThan(0);
  });

  it('refuses too many images', async () => {
    expect((await post('')).status).toBe(400);
    expect((await post('https://example.com/a.png\n'.repeat(9))).status).toBe(400);
    expect((await post('x'.repeat(40_000))).status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a pack, or a message for the player', async () => {
    const get = (query: string) => GET(new Request(`https://cgs.games/api/3ds/pack${query}`));
    expect((await get('')).status).toBe(400);
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ name: 'One', allCardsUrl: 'example.com', cardDataIdentifier: 'data' }),
        ),
    );
    const empty = await get('?url=example.com/cgs.json');
    expect(empty.status).toBe(422);
    await expect(empty.json()).resolves.toMatchObject({ message: 'The game has no cards.' });

    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('cards.json')
        ? new Response('[{"id":"1","name":"A"}]')
        : new Response('{"name":"One","allCardsUrl":"https://example.com/cards.json"}'),
    );
    const response = await get('?url=example.com/cgs.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await response.arrayBuffer()).toString('latin1', 0, 4)).toBe('CGSP');
  });
});
