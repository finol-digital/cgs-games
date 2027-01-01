/** @jest-environment node */
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { UnsafeGameUrlError } from '@/lib/fetchGameSpecification';
import { gameAddress } from '@/lib/pack/address';
import { splitLine } from '@/lib/pack/decks';
import { loadGame } from '@/lib/pack/load';
import { GameSource, parseJson, publicUrl } from '@/lib/pack/source';
import type { FetchResource } from '@/lib/pack/source';
import { writePack } from '@/lib/pack/write';

const adminGetGame = jest.fn();
jest.mock('@/lib/firebase/admin', () => ({
  adminGetGame: (...names: string[]) => adminGetGame(...names),
}));

const URL_OF_GAME = 'https://example.com/game/cgs.json';
const NONE = 0xffffffff;

type Files = Record<string, unknown>;

/** Serves files from memory: strings and bytes as they are, anything else as JSON. */
function server(files: Files) {
  const requests: { url: string; options: Parameters<FetchResource>[1] }[] = [];
  const fetchResource: FetchResource = async (url, options) => {
    requests.push({ url, options });
    if (!(url in files)) return new Response('', { status: 404 });
    const file = files[url];
    if (file instanceof Response) return file;
    if (file instanceof Error) throw file;
    const raw = typeof file === 'string' || file instanceof Uint8Array;
    return new Response(raw ? (file as string) : JSON.stringify(file));
  };
  const source = new GameSource(new AbortController().signal, fetchResource);
  return { requests, source, fetchResource };
}

const load = (files: Files) => loadGame(URL_OF_GAME, server(files).source);

/** Reads back a pack as the app does. */
function read(pack: Buffer) {
  const sections = new Map<string, { offset: number; data: Buffer; count: number }>();
  for (let i = 0; i < pack.readUInt16LE(6); i++) {
    const entry = 48 + i * 16;
    const offset = pack.readUInt32LE(entry + 4);
    sections.set(pack.toString('latin1', entry, entry + 4), {
      offset,
      data: pack.subarray(offset, offset + pack.readUInt32LE(entry + 8)),
      count: pack.readUInt32LE(entry + 12),
    });
  }
  const strings = sections.get('STRS')!.data;
  const string = (offset: number) => strings.toString('utf8', offset, strings.indexOf(0, offset));
  const records = (tag: string) => {
    const { data, count } = sections.get(tag)!;
    const width = count ? data.length / 4 / count : 0;
    return Array.from({ length: count }, (_record, record) =>
      Array.from({ length: width }, (_field, field) =>
        data.readUInt32LE((record * width + field) * 4),
      ),
    );
  };
  const meta = JSON.parse(sections.get('META')!.data.toString().replaceAll('\0', ''));
  const sources = sections.get('ISRC')!.data.toString().replace(/\0+$/, '').split('\0');
  return { sections, string, records, meta, sources };
}

const simple = {
  name: 'Test',
  cardProperties: [
    { name: 'cost', type: 'integer' },
    { name: 'color', type: 'stringEnum' },
  ],
  enums: [{ property: 'color', values: { r: 'Red', '0': 'None' } }],
  allCardsUrl: 'https://example.com/cards.json',
  cardImageUrl: 'https://example.com/{cardSet}/{cardId}.png',
  cardBackImageUrl: 'https://example.com/back.png',
  deckUrls: [{ name: 'Start', url: 'https://example.com/deck.txt' }],
};
const simpleCards = [
  { id: 'b', name: 'beta', set: 'S', cost: 2, color: 'r' },
  { id: 'a', name: 'Alpha', set: 'S', cost: 1, color: '0' },
  { id: 'c', name: '1 Alpha', set: 'S', cost: 3, color: 'r' },
];
const files = {
  // Written out because JavaScript puts numeric keys first, which the converter must not.
  [URL_OF_GAME]: JSON.stringify(simple).replace('"0":"None","r":"Red"', '"r":"Red","0":"None"'),
  [simple.allCardsUrl]: simpleCards,
  [simple.deckUrls[0].url]: '# comment\n2 beta\n1 Alpha (S)\n3 1 Alpha\n1 Missing\n',
};

describe('3DS packs', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('writes a game with all images still to be added', async () => {
    const { pack, images } = writePack(await load(files));
    const { sections, string, records, meta, sources } = read(pack);

    expect(pack.toString('latin1', 0, 4)).toBe('CGSP');
    expect(pack.readUInt32LE(8)).toBe(pack.length);
    const hash = createHash('sha256').update(pack.subarray(48)).digest();
    expect(pack.subarray(16, 48)).toEqual(hash);
    expect(meta).toMatchObject({
      id: 'Test@example.com',
      autoUpdateUrl: URL_OF_GAME,
      images: { cardBack: 0 },
    });
    expect(meta.cardProperties[1].values.map(({ key }: { key: string }) => key)).toEqual([
      'r',
      '0',
    ]);

    expect(records('CARD').map(([id, name]) => [string(id), string(name)])).toEqual([
      ['c', '1 Alpha'],
      ['a', 'Alpha'],
      ['b', 'beta'],
    ]);
    expect(records('CARD').map((card) => card[3])).toEqual([NONE, NONE, NONE]);
    expect(records('PROP').map((row) => row.map(string))).toEqual([
      ['3', 'Red'],
      ['1', 'None'],
      ['2', 'Red'],
    ]);
    expect(records('PRAW').map((row) => row.map(string))).toEqual([
      ['3', 'r'],
      ['1', '0'],
      ['2', 'r'],
    ]);
    // A number before a name is a count, even if a card has that name.
    expect(records('DCRD')).toEqual([
      [2, 2],
      [1, 1],
      [0, 3],
    ]);

    expect(sources).toEqual(images);
    expect(images).toEqual([
      'https://example.com/back.png',
      'https://example.com/S/c.png',
      'https://example.com/S/a.png',
      'https://example.com/S/b.png',
    ]);
    expect(records('IMGS')).toEqual(images.map(() => [0, 0, 0, 0]));
    for (const tag of ['THMB', 'ZOOM'])
      expect(sections.get(tag)).toMatchObject({ offset: pack.length, data: Buffer.alloc(0) });
    for (const { offset } of sections.values()) expect(offset % 16).toBe(0);
  });

  it('gives the same pack for the same files', async () => {
    const [first, second] = [writePack(await load(files)), writePack(await load(files))];
    expect(first.pack.equals(second.pack)).toBe(true);
  });

  it('loads all pages, sets and zipped files', async () => {
    const zip = new JSZip();
    zip.file('sets.json', JSON.stringify({ data: [{ code: 'S', name: 'Set one' }] }));
    const game = await load({
      [URL_OF_GAME]: {
        ...simple,
        allCardsUrl: 'https://example.com/cards',
        allCardsUrlPageCountIdentifier: 'pages',
        cardDataIdentifier: 'data',
        allSetsUrl: 'https://example.com/sets.zip',
        allSetsUrlZipped: true,
        setDataIdentifier: 'data',
      },
      'https://example.com/cards': { pages: 3, data: [simpleCards[0]] },
      'https://example.com/cards?page=2': { data: [simpleCards[1]] },
      'https://example.com/cards?page=3': { data: [simpleCards[2]] },
      'https://example.com/sets.zip': await zip.generateAsync({ type: 'uint8array' }),
    });
    expect(game.cards.map((card) => card.id)).toEqual(['b', 'a', 'c']);
    expect(game.sets.get('S')).toBe('Set one');
    expect(game.decks).toEqual([]); // not there, which does not keep the game from being played
  });

  it('makes both faces of a card each other’s back', async () => {
    const { pack } = writePack(
      await load({
        [URL_OF_GAME]: { ...simple, deckUrls: [], cardNameBackIdentifier: 'other' },
        [simple.allCardsUrl]: [{ ...simpleCards[0], other: 'gamma' }],
      }),
    );
    const { string, records, sources } = read(pack);
    const backs = records('BACK').map(([id, image]) => [string(id), sources[image]]);
    const cards = records('CARD').map((card) => [
      string(card[0]),
      string(card[1]),
      backs[card[3]],
      sources[card[4]],
    ]);
    const [front, back] = ['https://example.com/S/b.png', 'https://example.com/S/b_b.png'];
    expect(cards).toEqual([
      ['b', 'beta', ['b_b', back], front],
      ['b_b', 'gamma', ['b', front], back],
    ]);
  });

  it('stores only what differs in each language', async () => {
    const game = await load({
      ...files,
      [URL_OF_GAME]: {
        ...simple,
        localization: {
          defaultLocale: 'en',
          locales: { en: { inline: {} }, es: { url: 'es.json' } },
        },
      },
      'https://example.com/game/es.json': {
        game: { name: 'Prueba' },
        enums: { color: { r: 'Rojo' } },
        cards: { a: { name: 'Alfa' } },
      },
    });
    const { string, records, sections, meta } = read(writePack(game).pack);
    expect(meta).toMatchObject({
      defaultLocale: 'en',
      languages: [
        { code: 'en', name: 'Test' },
        { code: 'es', name: 'Prueba' },
      ],
    });
    const [english, spanish] = records('LANG');
    expect([string(english[0]), string(spanish[0])]).toEqual(['en', 'es']);
    const list = (language: number[], length: number) =>
      Array.from({ length }, (_item, i) =>
        sections.get('LIDX')!.data.readUInt32LE(language[1] + i * 4),
      );
    const length = (spanish[1] - english[1]) / 4;
    expect(new Set(list(english, length))).toEqual(new Set([NONE]));
    const text = sections.get('LSTR')!.data.subarray(spanish[3], spanish[3] + spanish[4]);
    const shown = list(spanish, length)
      .filter((offset) => offset !== NONE)
      .map((offset) => text.toString('utf8', offset, text.indexOf(0, offset)));
    expect(shown).toEqual(['Prueba', 'Rojo', 'Alfa', 'Rojo', 'Rojo']);
  });

  it('keeps a translation that is the same as the original', async () => {
    const game = await load({
      ...files,
      [URL_OF_GAME]: {
        ...simple,
        localization: {
          defaultLocale: 'en',
          locales: {
            en: { inline: {} },
            pt: { inline: { cards: { a: { name: 'Alfa' }, b: { name: 'Bê' } } } },
            'pt-BR': { inline: { cards: { a: { name: 'Alpha' } } } },
          },
        },
      },
    });
    const brazilian = game.languages.find(({ code }) => code === 'pt-BR')!;
    const names = game.cards.map((card) => [card.id, brazilian.cardName(card)]);
    expect(Object.fromEntries(names)).toEqual({ a: 'Alpha', b: 'Bê', c: '1 Alpha' });
  });

  it('writes large games with languages', async () => {
    const game = await load({
      [URL_OF_GAME]: {
        ...simple,
        deckUrls: [],
        cardProperties: Array.from({ length: 10 }, (_property, i) => ({ name: `p${i}` })),
        localization: { defaultLocale: 'en', locales: { en: { inline: {} } } },
      },
      [simple.allCardsUrl]: Array.from({ length: 15_000 }, (_card, i) => ({
        id: `${i}`,
        name: 'A',
      })),
    });
    expect(read(writePack(game).pack).records('LANG')).toHaveLength(1);
  });

  it('explains what is wrong with a game', async () => {
    await expect(load({})).rejects.toThrow('The server with the game answers with error 404.');
    await expect(load({ [URL_OF_GAME]: '<html>' })).rejects.toThrow('not valid JSON');
    await expect(load({ [URL_OF_GAME]: [] })).rejects.toThrow('not that of a cgs.json');
    await expect(load({ [URL_OF_GAME]: { name: 'Empty' } })).rejects.toThrow('no cards');
    await expect(
      load({ [URL_OF_GAME]: new UnsafeGameUrlError('private address') }),
    ).rejects.toThrow('not a public web address');
  });

  it('tries again after an outage, but only once', async () => {
    const responses = [new Response('', { status: 503 }), new Response('{"name":"x"}')];
    const fetchResource = jest.fn(async () => responses.shift()!);
    const source = new GameSource(new AbortController().signal, fetchResource);
    await expect(source.json('the game', URL_OF_GAME)).resolves.toMatchObject({
      data: { name: 'x' },
    });
    const failing = jest.fn(async () => {
      throw new Error('reset');
    });
    const offline = new GameSource(new AbortController().signal, failing);
    await expect(offline.download('the game', URL_OF_GAME)).rejects.toThrow('does not respond');
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('limits the size of a game in total', async () => {
    const large = new Uint8Array(30 * 1024 * 1024).fill(32);
    const { source } = server({ 'https://example.com/a': large });
    await source.download('a', 'https://example.com/a');
    await expect(source.download('a', 'https://example.com/a')).rejects.toThrow('too large');
    await source.close();
  });

  it('counts parallel downloads together while they arrive', async () => {
    const megabyte = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const fetchResource: FetchResource = async () => {
      let left = 30;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await new Promise((resolve) => setImmediate(resolve));
            if (left-- === 0) return controller.close();
            sent++;
            controller.enqueue(megabyte);
          },
        }),
      );
    };
    const source = new GameSource(new AbortController().signal, fetchResource);
    const downloads = ['a', 'b', 'c', 'd'].map((name) =>
      source.download(name, `https://example.com/${name}`),
    );
    // Each of them fits alone. The first one fails when all have sent what fits together.
    await expect(Promise.all(downloads)).rejects.toThrow('too large');
    expect(sent).toBeLessThan(60);
    await source.close();
  });

  it('counts parallel archives together', async () => {
    const zip = new JSZip();
    zip.file('a.json', ' '.repeat(20 * 1024 * 1024));
    const archive = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    const { source } = server({ 'https://example.com/a': archive });
    const unpack = () => source.download('a', 'https://example.com/a', { zipped: true });
    const results = await Promise.allSettled([unpack(), unpack(), unpack()]);
    await source.close();
    expect(results.map(({ status }) => status)).toContain('rejected');
  });

  it('stops all downloads before it is closed', async () => {
    let active = 0;
    let started = 0;
    const fetchResource: FetchResource = (url, options) => {
      started++;
      if (url.endsWith('=2')) return Promise.resolve(new Response('', { status: 404 }));
      if (url.endsWith('cgs.json'))
        return Promise.resolve(
          Response.json({
            name: 'Pages',
            allCardsUrl: 'https://example.com/cards',
            allCardsUrlPageCount: 50,
          }),
        );
      if (url.endsWith('=1')) return Promise.resolve(Response.json([]));
      active++;
      return new Promise((_resolve, reject) => {
        options!.signal!.addEventListener('abort', () =>
          setTimeout(() => {
            active--;
            reject(new Error('aborted'));
          }, 10),
        );
      });
    };
    const source = new GameSource(new AbortController().signal, fetchResource);
    await expect(loadGame(URL_OF_GAME, source)).rejects.toThrow('error 404');
    expect(active).toBeGreaterThan(0);
    await source.close();
    expect(active).toBe(0);
    expect(started).toBeLessThan(10);
  });

  it('converts one large game at a time', async () => {
    const large = new Uint8Array(30 * 1024 * 1024).fill(32);
    const [first, second] = [0, 1].map(() => server({ 'https://example.com/a': large }).source);
    await first.download('a', 'https://example.com/a');
    await expect(second.download('a', 'https://example.com/a')).rejects.toMatchObject({
      status: 503,
    });
    await second.close();
    await first.close();
    const third = server({ 'https://example.com/a': large }).source;
    await expect(third.download('a', 'https://example.com/a')).resolves.toBeDefined();
    await third.close();
  });

  it('refuses small files that become huge games', async () => {
    const names = Array.from({ length: 1000 }, (_name, i) => `n${i}`);
    const backs = names.map((id) => ({ id, url: `https://example.com/${id}.png` }));
    const bySets = load({
      [URL_OF_GAME]: {
        ...simple,
        deckUrls: [],
        cardBackFaceImageUrls: backs,
        cardSetsInList: true,
      },
      [simple.allCardsUrl]: [{ id: 'a', name: 'A', set: names, backs: names }],
    });
    await expect(bySets).rejects.toThrow('too large');

    const values = load({
      [URL_OF_GAME]: { name: 'Lists', allCardsUrl: simple.allCardsUrl },
      [simple.allCardsUrl]: `[${'[],'.repeat(2_000_000)}[]]`,
    });
    await expect(values).rejects.toThrow('too large');
  });

  it('refuses more image URLs than the app can read', async () => {
    const game = await load({
      [URL_OF_GAME]: {
        ...simple,
        deckUrls: [],
        cardImageUrl: `https://example.com/${'x'.repeat(900)}/{cardId}.png`,
      },
      [simple.allCardsUrl]: Array.from({ length: 10_000 }, (_card, i) => ({
        id: `c${i}`,
        name: 'Card',
      })),
    });
    expect(() => writePack(game)).toThrow('URLs of the images are too long');
  });
});

describe('decks', () => {
  it('splits lines', () => {
    const split = (line: string) => {
      const { count, id, name, set, back } = splitLine(line);
      return [count, id, name, set, back];
    };
    expect(split('2x Big Card (S) <red>')).toEqual(['2', undefined, 'Big Card', 'S', 'red']);
    expect(split('[a1] Card <red> (S)')).toEqual([undefined, 'a1', 'Card', 'S', 'red']);
    expect(split('Card (A) (B) (C)')).toEqual([undefined, undefined, 'Card (A)', 'B', undefined]);
    expect(split('Card () x)')).toEqual([undefined, undefined, 'Card () x)', undefined, undefined]);
  });

  it('reads lines with many spaces quickly', async () => {
    const start = performance.now();
    const spaces = ' '.repeat(60_000);
    const game = await load({ ...files, [simple.deckUrls[0].url]: `a${spaces}!\n2 beta` });
    expect(game.decks[0].entries).toMatchObject([{ card: { id: 'b' }, count: 2 }]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('addresses', () => {
  it('accepts only public web addresses', () => {
    expect(publicUrl('http://example.com/a b.png#x')).toBe('https://example.com/a%20b.png');
    expect(publicUrl('https://cgs.games/api/proxy/example.com/a.png')).toBe(
      'https://example.com/a.png',
    );
    expect(publicUrl('es.json', 'https://example.com/g/cgs.json')).toBe(
      'https://example.com/g/es.json',
    );
    for (const url of ['', 'card.png', 'ftp://example.com/a', 'file:///etc/passwd'])
      expect(publicUrl(url)).toBeNull();
  });

  it('finds games by URL or by their page on this site', async () => {
    adminGetGame.mockResolvedValueOnce({ autoUpdateUrl: URL_OF_GAME });
    await expect(gameAddress(' example.com/cgs.json ')).resolves.toBe(
      'https://example.com/cgs.json',
    );
    await expect(gameAddress('cgs.games/Some%20One/my_game')).resolves.toBe(URL_OF_GAME);
    expect(adminGetGame).toHaveBeenCalledWith('Some One', 'my_game');
    adminGetGame.mockResolvedValueOnce(undefined);
    await expect(gameAddress('https://cgs.games/a/b')).rejects.toMatchObject({ status: 404 });
    await expect(gameAddress('javascript:alert(1)')).rejects.toMatchObject({ status: 400 });
  });

  it('reads JSON with a comma after the last item', () => {
    expect(parseJson('x', '{"a": [1, 2, ], "b": ",]",\n}')).toEqual({ a: [1, 2], b: ',]' });
  });
});
