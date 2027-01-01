// Writes a game as a .cgspack for the 3DS app, without the data of its images. The format is documented in
// https://github.com/finol-digital/cgs-3ds/blob/main/docs/PACK_FORMAT.md. The ISRC section has the URL
// of each image, which the app asks /api/3ds/images for and then adds to the pack.
import { createHash } from 'node:crypto';
import type { PropertyDefinition } from '@/lib/pack/definition';
import { ConversionError, tooLarge } from '@/lib/pack/error';
import { shownValue } from '@/lib/pack/languages';
import type { Card, LoadedGame } from '@/lib/pack/load';
import { publicUrl } from '@/lib/pack/source';

const VERSION = 1;
const NONE = 0xffffffff;
const ALIGNMENT = 16;
const HEADER_SIZE = 48;
const ENTRY_SIZE = 16;
/** What the app keeps in memory of a pack: everything but images and other languages. */
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
/** All of a pack but its images. The app accepts twice as much. */
const MAX_PACK_BYTES = 32 * 1024 * 1024;
/** The URLs of all images, which the app reads at once. */
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
/**
 * Images take about 130 KB each. The app can read files of up to 2 GB, and leaves out images after that,
 * so more than this would only waste hours of downloading.
 */
const MAX_IMAGES = 20_000;

const align = (value: number) => Math.ceil(value / ALIGNMENT) * ALIGNMENT;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

class Section {
  private numbers: number[] = [];
  private bytes: Buffer | undefined;
  count = 0;

  readonly tag: string;

  constructor(tag: string) {
    this.tag = tag;
  }

  get position() {
    return this.numbers.length * 4;
  }

  record(fields: number[]) {
    for (const field of fields) this.numbers.push(field);
    this.count++;
    if (this.position > MAX_PACK_BYTES) throw tooLarge();
  }

  set(bytes: Buffer, count = 1) {
    this.bytes = bytes;
    this.count = count;
  }

  /** The data, padded to 4 bytes. */
  build(): Buffer {
    if (!this.bytes) {
      const data = Buffer.alloc(this.numbers.length * 4);
      this.numbers.forEach((value, index) => data.writeUInt32LE(value >>> 0, index * 4));
      return data;
    }
    return Buffer.concat([this.bytes, Buffer.alloc(-this.bytes.length & 3)]);
  }
}

/** NUL-terminated UTF-8 strings, each stored once. Offset 0 is the empty string. */
class StringTable {
  private readonly parts: Buffer[] = [];
  private readonly offsets = new Map<string, number>();
  private length = 0;

  constructor() {
    this.add('');
  }

  add(text: string): number {
    const known = this.offsets.get(text);
    if (known !== undefined) return known;
    const offset = this.length;
    const bytes = Buffer.from(text.replaceAll('\0', '') + '\0');
    this.offsets.set(text, offset);
    this.parts.push(bytes);
    this.length += bytes.length;
    if (this.length > MAX_INDEX_BYTES) throw tooLarge();
    return offset;
  }

  build = () => Buffer.concat(this.parts);
}

/** Collects images by URL, so cards that share one have it once. */
class ImageTable {
  private readonly indexes = new Map<string, number>();
  private length = 0;

  add(url: string | null | undefined): number {
    if (!url) return NONE;
    const known = this.indexes.get(url);
    if (known !== undefined) return known;
    const index = this.indexes.size;
    this.length += url.length + 1; // URLs are ASCII
    if (this.length > MAX_SOURCE_BYTES)
      throw new ConversionError('The URLs of the images are too long for a Nintendo 3DS.');
    this.indexes.set(url, index);
    return index;
  }

  get urls() {
    return [...this.indexes.keys()];
  }
}

const label = (property: PropertyDefinition) => property.display || property.name;
const index = (image: number) => (image === NONE ? undefined : image);

function enumOf(game: LoadedGame, path: string) {
  return game.definition.enums.find((definition) => definition.property === path);
}

function metadata(game: LoadedGame, images: ImageTable, languages: LoadedGame['languages']) {
  const g = game.definition;
  const boardImage = (id: string) => index(images.add(game.boards.get(id)));
  return {
    id: game.id,
    name: g.name,
    // The app gets the game from here again when asked to update it.
    autoUpdateUrl: game.url,
    copyright: g.copyright,
    rulesUrl: g.rulesUrl || undefined,
    cardSize: g.cardSize,
    cardPrimaryProperty: g.cardPrimaryProperty,
    cardProperties: game.properties.map(({ path, definition }) => {
      const choices = enumOf(game, path);
      return {
        name: path,
        display: label(definition),
        type: definition.type,
        displayEmpty: definition.displayEmpty || undefined,
        displayEmptyFirst: definition.displayEmptyFirst || undefined,
        values:
          choices &&
          [...choices.values].map(([key, display]) => ({
            key,
            display,
            flag: choices.flags.get(key) ?? 0,
          })),
      };
    }),
    cardNameIsUnique: g.cardNameIsUnique,
    cardRotationDefault: g.cardRotationDefault,
    cardRotationIdentifier: g.cardRotationIdentifier || undefined,
    deckFileTxtId: g.deckFileTxtId,
    deckSharePreference: g.deckSharePreference,
    deckPlayCards: g.deckPlayCards,
    extras: g.extras.length ? g.extras : undefined,
    gameBoardCards: game.boards.size
      ? g.gameBoardCards.map(({ card, boards }) => ({
          card,
          boards: boards
            .filter((board) => game.boards.has(board.id))
            .map((board) => ({ ...board, image: boardImage(board.id) })),
        }))
      : undefined,
    gameCardRotationDegrees: g.gameCardRotationDegrees,
    gameDefaultCardAction: g.gameDefaultCardAction,
    gamePlayDeckName: g.gamePlayDeckName,
    gamePlayDeckPositions: g.gamePlayDeckPositions,
    gamePlayPlayerRotations: g.gamePlayPlayerRotations,
    gamePlayZones: g.gamePlayZones,
    gameStartDecks: g.gameStartDecks.map((deck) => deck.name),
    gameStartHandCount: g.gameStartHandCount,
    gameStartPointsCount: g.gameStartPointsCount,
    playMatSize: g.playMatSize,
    playMatGridCellSize: g.playMatGridCellSize,
    defaultLocale: languages.length
      ? (g.localization as { defaultLocale: string }).defaultLocale
      : undefined,
    languages: languages.map((language) => ({ code: language.code, name: language.gameName() })),
    images: {
      cardBack: index(images.add(publicUrl(g.cardBackImageUrl))),
      banner: index(images.add(publicUrl(g.bannerImageUrl))),
      playMat: index(images.add(publicUrl(g.playMatImageUrl))),
    },
  };
}

/**
 * For each language, what is not the same as in the rest of the pack. Each has its own strings, so that
 * a console needs to load only one language.
 */
function languageSections(game: LoadedGame, cards: Card[], rows: Card[], strings: StringTable) {
  const g = game.definition;
  const languages = new Section('LANG');
  const indexes = new Section('LIDX');
  const texts: Buffer[] = [];
  let textStart = 0;
  for (const to of game.languages) {
    const own = new StringTable();
    const list: number[] = [];
    const add = (original: string, translated: string) =>
      list.push(original === translated ? NONE : own.add(translated));
    add(g.name, to.gameName());
    for (const { path, definition } of game.properties) {
      add(label(definition), to.propertyLabel(path, label(definition)));
      add(definition.displayEmpty, to.emptyLabel(path, definition.displayEmpty));
      for (const [key, value] of enumOf(game, path)?.values ?? [])
        add(value, to.enumLabel(path, key, value));
    }
    add(g.gamePlayDeckName, to.playDeckName());
    for (const zone of g.gamePlayZones) add(zone.name, to.zoneName(zone.name));
    for (const extra of g.extras) add(extra.group, to.extraGroup(extra.group));
    const labels = list.length;

    for (const card of cards) add(card.name, to.cardName(card));
    for (const [code, name] of game.sets) add(name, to.setName(code, name));
    for (const deck of game.decks) add(deck.name, to.deckName(deck.name));
    for (const card of rows)
      game.properties.forEach((_property, property) =>
        add(shownValue(game, card, property), to.propertyValue(card, property)),
      );

    const text = own.build();
    languages.record([strings.add(to.code), indexes.position, labels, textStart, text.length]);
    indexes.record(list);
    const padded = Buffer.concat([text, Buffer.alloc(-text.length & 3)]);
    texts.push(padded);
    textStart += padded.length;
    if (textStart > MAX_PACK_BYTES) throw tooLarge();
  }
  const text = new Section('LSTR');
  text.set(Buffer.concat(texts), game.languages.length);
  return [languages, indexes, text];
}

/** Returns the pack and the URLs of its images, in the order of its IMGS records. */
export function writePack(game: LoadedGame): { pack: Buffer; images: string[] } {
  const strings = new StringTable();
  const images = new ImageTable();
  // First the images that every screen needs, so they are downloaded first.
  const meta = new Section('META');
  meta.set(Buffer.from(JSON.stringify(metadata(game, images, game.languages))));

  const sets = new Section('SETS');
  const setIndexes = new Map<string, number>();
  for (const [code, name] of game.sets) {
    setIndexes.set(code, sets.count);
    sets.record([strings.add(code), strings.add(name)]);
  }
  const backs = new Section('BACK');
  const backIndexes = new Map<string, number>();
  for (const [id, url] of game.backs) {
    backIndexes.set(id, backs.count);
    backs.record([strings.add(id), images.add(url)]);
  }

  const cards = new Section('CARD');
  const shown = new Section('PROP');
  const raw = new Section('PRAW');
  const rows = new Map<Card['values'], number>();
  const rowCards: Card[] = [];
  const cardIndexes = new Map<Card, number>();
  // Copies of a card with another back or set have its position.
  const positions = new Map<Card['values'], number>();
  for (const { values } of game.cards)
    if (!positions.has(values)) positions.set(values, positions.size);
  const sorted = game.cards
    .map((card) => ({ card, key: card.name.toUpperCase() }))
    .sort(
      (a, b) =>
        compare(a.key, b.key) || compare(a.card.set, b.card.set) || compare(a.card.id, b.card.id),
    );
  for (const { card } of sorted) {
    let row = rows.get(card.values);
    if (row === undefined) {
      row = rows.size;
      rows.set(card.values, row);
      rowCards.push(card);
      shown.record(game.properties.map((_, i) => strings.add(shownValue(game, card, i))));
      raw.record(game.properties.map(({ path }) => strings.add(card.values.get(path) ?? '')));
    }
    cardIndexes.set(card, cards.count);
    const back = card.back ? backIndexes.get(card.back)! : NONE;
    const set = setIndexes.get(card.set)!;
    const image = images.add(card.image);
    cards.record([
      strings.add(card.id),
      strings.add(card.name),
      set,
      back,
      image,
      row,
      positions.get(card.values)!,
    ]);
  }

  const decks = new Section('DECK');
  const deckCards = new Section('DCRD');
  for (const deck of game.decks) {
    decks.record([strings.add(deck.name), deckCards.count, deck.entries.length]);
    for (const { card, count } of deck.entries) deckCards.record([cardIndexes.get(card)!, count]);
  }

  const translated = languageSections(
    game,
    sorted.map(({ card }) => card),
    rowCards,
    strings,
  );
  const { urls } = images;
  if (urls.length > MAX_IMAGES)
    throw new ConversionError(
      `The game has ${urls.length} images. A Nintendo 3DS can have ${MAX_IMAGES} at most.`,
    );
  const sources = new Section('ISRC');
  sources.set(Buffer.from(urls.map((url) => `${url}\0`).join('')), urls.length);
  const imageIndex = new Section('IMGS');
  imageIndex.set(Buffer.alloc(urls.length * 16), urls.length); // all to be filled in
  const text = new Section('STRS');
  text.set(strings.build());

  const [languages, ...languageData] = translated;
  const resident = [
    meta,
    text,
    sets,
    backs,
    cards,
    shown,
    raw,
    decks,
    deckCards,
    languages,
    imageIndex,
  ];
  const pack = assemble([...resident, ...languageData, sources], MAX_INDEX_BYTES, resident.length);
  return { pack, images: urls };
}

/** THMB and ZOOM both start at the end, where the app adds the images. */
function assemble(sections: Section[], budget: number, resident: number): Buffer {
  const built = sections.map((section) => ({
    tag: section.tag,
    count: section.count,
    data: section.build(),
  }));
  const inMemory = built.slice(0, resident).reduce((sum, { data }) => sum + data.length, 0);
  if (inMemory > budget) throw tooLarge();
  const all = [
    ...built,
    { tag: 'THMB', count: 1, data: Buffer.alloc(0) },
    { tag: 'ZOOM', count: 1, data: Buffer.alloc(0) },
  ];
  let size = align(HEADER_SIZE + ENTRY_SIZE * all.length);
  const offsets = all.map(({ data }) => {
    const offset = size;
    size = align(size + data.length);
    return offset;
  });
  if (size > MAX_PACK_BYTES) throw tooLarge();
  const file = Buffer.alloc(size);
  file.write('CGSP', 0, 'latin1');
  file.writeUInt16LE(VERSION, 4);
  file.writeUInt16LE(all.length, 6);
  file.writeUInt32LE(size, 8);
  all.forEach(({ tag, count, data }, i) => {
    const entry = HEADER_SIZE + i * ENTRY_SIZE;
    file.write(tag, entry, 'latin1');
    file.writeUInt32LE(offsets[i], entry + 4);
    file.writeUInt32LE(data.length, entry + 8);
    file.writeUInt32LE(count, entry + 12);
    data.copy(file, offsets[i]);
  });
  createHash('sha256').update(file.subarray(HEADER_SIZE)).digest().copy(file, 16);
  return file;
}
