// Loads a game from the URL of its cgs.json, following what CGS does when it downloads one.
import type { Definition, DeckLink } from '@/lib/pack/definition';
import { isObject, markNumericKeys, readDefinition } from '@/lib/pack/definition';
import { DeckParser } from '@/lib/pack/decks';
import type { DeckEntry } from '@/lib/pack/decks';
import { ConversionError, tooLarge } from '@/lib/pack/error';
import { loadLanguages } from '@/lib/pack/languages';
import type { Language } from '@/lib/pack/languages';
import {
  DELIMITER,
  enumText,
  flatProperties,
  readProperties,
  resolve,
  text,
} from '@/lib/pack/properties';
import type { FlatProperty, Values } from '@/lib/pack/properties';
import { GameSource, mapLimited, parseJson, publicUrl } from '@/lib/pack/source';
import type { DownloadOptions } from '@/lib/pack/source';

const MAX_PAGES = 400;
const MAX_SET_FILES = 400;
const MAX_DECKS = 200;
const PARALLEL = 6;
// Small files can list cards with many sets and backs, each of which is a card of its own. These are well
// above what fits in a pack.
const MAX_CARDS = 100_000;
const MAX_CELLS = 2_000_000;
const MAX_CHARACTERS = 64 * 1024 * 1024;
const MAX_READS = 3_000_000;

export interface Card {
  id: string;
  name: string;
  /** The code of its set. */
  set: string;
  /** The id of its back, or empty for the game's default one. */
  back: string;
  /** The URL of its image, or null if it has none. */
  image: string | null;
  values: Values;
}

export interface Deck {
  name: string;
  entries: DeckEntry[];
}

export interface LoadedGame {
  definition: Definition;
  /** As in CGS: its name and the host it comes from. */
  id: string;
  /** Where its cgs.json is. */
  url: string;
  /** Where that was found after redirects. Relative URLs start there. */
  base: string;
  properties: FlatProperty[];
  /** Names by code. */
  sets: Map<string, string>;
  cards: Card[];
  /** Images by id: backs of the game, and those of cards with two faces. */
  backs: Map<string, string | null>;
  boards: Map<string, string>;
  decks: Deck[];
  languages: Language[];
}

/** The items of a list, or of an object, at a path in a file. */
function items(data: unknown, path: string): unknown[] {
  let found = data;
  for (const step of path.split('.').filter(Boolean))
    if (isObject(found) && Object.hasOwn(found, step)) found = found[step];
  if (Array.isArray(found)) return found;
  return isObject(found) ? Object.values(found) : [];
}

class Loader {
  private readonly properties: FlatProperty[];
  private readonly sets = new Map<string, string>();
  private readonly cards = new Map<string, Card>();
  private readonly names = new Set<string>();
  /** Ids of cards with a name that another card had before. */
  private readonly reprints = new Set<string>();
  private readonly backs = new Map<string, string | null>();

  private rows = 0;
  private characters = 0;
  private readonly reads = { remaining: MAX_READS };

  private readonly source: GameSource;
  private readonly game: Definition;
  private readonly url: string;
  private readonly base: string;

  constructor(source: GameSource, game: Definition, url: string, base: string) {
    this.source = source;
    this.game = game;
    this.url = url;
    this.base = base;
    this.properties = flatProperties(game);
    for (const back of game.cardBackFaceImageUrls)
      if (back.id) this.backs.set(back.id, publicUrl(back.url));
  }

  async load(): Promise<LoadedGame> {
    const { game } = this;
    const [setData, pages] = await Promise.all([this.loadSetFile(), this.loadCardPages()]);
    const setFiles = this.readSets(setData);
    for (const page of pages)
      for (const card of items(page, game.cardDataIdentifier)) this.addCard(card);
    await this.loadSetCards(setFiles);
    if (this.cards.size === 0) throw new ConversionError('The game has no cards.');
    if (this.sets.has(game.setCodeDefault)) this.sets.set(game.setCodeDefault, game.setNameDefault);

    const cards = [...this.cards.values()];
    const decks = await this.loadDecks(cards);
    const result = {
      definition: game,
      id: this.id(),
      url: this.url,
      base: this.base,
      properties: this.properties,
      sets: this.sets,
      cards,
      backs: this.backs,
      boards: this.boards(),
      decks,
    };
    return { ...result, languages: await loadLanguages(result, this.source) };
  }

  private id(): string {
    const address = publicUrl(this.game.autoUpdateUrl) ?? this.url;
    return `${this.game.name}@${new URL(address).hostname}`;
  }

  private boards(): Map<string, string> {
    const used = new Set(
      this.game.gameBoardCards.flatMap((card) => card.boards).map((board) => board.id),
    );
    const boards = new Map<string, string>();
    for (const board of this.game.gameBoardUrls) {
      const url = publicUrl(board.url);
      if (url && used.has(board.id)) boards.set(board.id, url);
    }
    return boards;
  }

  // --- Sets ---

  private async loadSetFile(): Promise<unknown> {
    const { game } = this;
    if (!publicUrl(game.allSetsUrl)) return [];
    const options = { zipped: game.allSetsUrlZipped, wrapped: game.allSetsUrlWrapped };
    return (await this.source.json('the sets', game.allSetsUrl, options)).data;
  }

  /** Returns the files that list the cards of a set, and adds cards that are listed in the set. */
  private readSets(data: unknown): { code: string; url: string }[] {
    const { game } = this;
    const files: { code: string; url: string }[] = [];
    const inside: [unknown[], string][] = [];
    for (const set of items(data, game.setDataIdentifier)) {
      const code = text(resolve(set, game.setCodeIdentifier));
      if (!code) continue;
      this.sets.set(code, text(resolve(set, game.setNameIdentifier)) || code);
      const url = text(resolve(set, game.setCardsUrlIdentifier));
      if (url) files.push({ code, url });
      const cards = resolve(set, game.setCardsIdentifier);
      if (Array.isArray(cards)) inside.push([cards, code]);
    }
    for (const [cards, code] of inside) for (const card of cards) this.addCard(card, code);
    return files;
  }

  private async loadSetCards(files: { code: string; url: string }[]) {
    if (files.length > MAX_SET_FILES)
      throw new ConversionError('The game has too many sets for a Nintendo 3DS.');
    const pages = await mapLimited(files, PARALLEL, async ({ code, url }) => {
      const address = publicUrl(url);
      if (!address) return [];
      const file = await this.source.json(`the cards of set ${code}`, address);
      return items(file.data, this.game.cardDataIdentifier);
    });
    pages.forEach((page, index) => {
      for (const card of page) this.addCard(card, files[index].code);
    });
  }

  /** The codes and names of the sets that a card is in. */
  private setsOf(card: unknown, fallback: string): Map<string, string> {
    const { game } = this;
    const path = game.cardSetIdentifier;
    const dot = path.lastIndexOf('.');
    const owner = dot < 0 ? card : resolve(card, path.slice(0, dot));
    const key = path.slice(dot + 1);
    const value = resolve(owner, key);
    const sets = new Map<string, string>();
    const add = (code: string, name: string) => {
      const known = code || fallback;
      sets.set(known, name || known);
    };
    const addObject = (set: unknown) =>
      add(text(resolve(set, game.setCodeIdentifier)), text(resolve(set, game.setNameIdentifier)));
    if (game.cardSetsInList) {
      for (const set of Array.isArray(value) ? value : []) {
        if (game.cardSetIsObject) addObject(set);
        else if (isObject(set))
          add(text(resolve(set, key)), text(resolve(set, game.cardSetNameIdentifier)));
        else add(text(set), '');
      }
    } else if (game.cardSetsInListIsCsv) {
      const names = text(resolve(owner, game.cardSetNameIdentifier)).split(',').filter(Boolean);
      const codes = text(value).split(',').filter(Boolean);
      codes.forEach((code, index) => add(code, names[index] ?? ''));
    } else if (game.cardSetIsObject) {
      addObject(value);
    } else {
      add(text(value), text(resolve(owner, game.cardSetNameIdentifier)));
    }
    if (sets.size === 0) add(fallback, '');
    return sets;
  }

  // --- Cards ---

  private async loadCardPages(): Promise<unknown[]> {
    const { game } = this;
    const url = game.allCardsUrl.trim();
    if (!publicUrl(url)) return [];
    const counted = game.allCardsUrlPageCountIdentifier !== '';
    const headers: Record<string, string> = {};
    if (game.allCardsUrlRequestHeaderValue && /^[\w-]+$/.test(game.allCardsUrlRequestHeader))
      headers[game.allCardsUrlRequestHeader] = game.allCardsUrlRequestHeaderValue;
    const first = game.allCardsUrlPageCountStartIndex;
    let count = Math.max(1, game.allCardsUrlPageCount);

    const load = (page: number) => {
      const options: DownloadOptions = {
        headers,
        zipped: game.allCardsUrlZipped,
        wrapped: game.allCardsUrlWrapped,
      };
      const part = game.allCardsUrlPageIdentifier + page;
      let address = url;
      if (game.allCardsUrlPostBodyContent)
        options.body = `{${game.allCardsUrlPostBodyContent}${count > 1 || counted ? part : ''}}`;
      else if (count > 1) address += part;
      return this.source.json('the cards', address, options);
    };

    const start = await load(first);
    if (counted && count === 1) {
      const header = start.headers.get(game.allCardsUrlPageCountIdentifier.replace(/[^\w-]/g, '-'));
      const total = Number(header ?? resolve(start.data, game.allCardsUrlPageCountIdentifier));
      const perPage = Math.max(1, game.allCardsUrlPageCountDivisor);
      if (total >= 1) count = Math.ceil(total / perPage);
    }
    if (count > MAX_PAGES) throw tooLarge();
    const rest = Array.from({ length: count - 1 }, (_, index) => first + 1 + index);
    const pages = await mapLimited(rest, PARALLEL, load);
    return [start, ...pages].map((page) => page.data);
  }

  /** A property for URLs: with the names of enum values, but empty if it has no value. */
  private urlValue(card: unknown, values: Values, path: string, back: boolean): string {
    const value = values.get(path);
    if (value === undefined) return back ? '' : text(resolve(card, path));
    const definition = this.game.enums.find((candidate) => candidate.property === path);
    return definition ? enumText(definition, value) : value;
  }

  private fillTemplate(card: unknown, face: Omit<Card, 'image' | 'back'>, back: boolean): string {
    const { game } = this;
    const template = game.cardImageUrlOverrides.get(face.id) ?? game.cardImageUrl;
    const fixed: Record<string, string> = {
      cardId: face.id,
      cardName: face.name,
      cardSet: face.set,
      cardImageFileType: game.cardImageFileType,
    };
    return template.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
      if (Object.hasOwn(fixed, key)) return fixed[key];
      const indexed = /^([\w.]+)\[(\d+)\]([\w.]*)$/.exec(key);
      if (!indexed) return this.urlValue(card, face.values, key, back);
      const [, list, index, rest] = indexed;
      const joined = face.values.get(list + rest) ?? face.values.get(`${list}[]${rest}`);
      if (joined !== undefined) return joined.split(DELIMITER)[Number(index)] ?? '';
      return back ? '' : text(resolve(card, key));
    });
  }

  private imageOf(card: unknown, face: Omit<Card, 'image' | 'back'>, back: boolean): string | null {
    const path = this.game.cardImageProperty;
    let own = '';
    if (path) {
      own = (face.values.get(path) ?? (back ? '' : text(resolve(card, path)))).split(DELIMITER)[0];
      const name = this.properties.find((property) => property.path === path)?.definition.backName;
      if (back && !own) own = text(resolve(card, name || path));
    }
    return publicUrl(own || this.fillTemplate(card, face, back));
  }

  /** Keeps a card, unless that makes the game too large. */
  private keep(card: Card) {
    this.cards.set(card.id, card);
    this.characters += card.id.length + card.name.length + (card.image?.length ?? 0);
    if (this.cards.size > MAX_CARDS || this.characters > MAX_CHARACTERS) throw tooLarge();
  }

  /** Counts the properties of a card, which its copies share. */
  private countRow(values: Values) {
    this.rows++;
    for (const value of values.values()) this.characters += value.length;
    if (this.rows * this.properties.length > MAX_CELLS || this.characters > MAX_CHARACTERS)
      throw tooLarge();
  }

  private addCard(card: unknown, fallbackSet = this.game.setCodeDefault) {
    const { game } = this;
    let id = text(resolve(card, game.cardIdIdentifier));
    if (game.cardIdStop) id = id.split(game.cardIdStop[0])[0];
    if (!id) return;
    const name = text(resolve(card, game.cardNameIdentifier));
    const values = readProperties(game, card, this.reads);
    this.countRow(values);
    const own = resolve(card, `properties.${game.cardPrimaryProperty}.value`);
    if (values.has(game.cardPrimaryProperty) && typeof own === 'string')
      values.set(game.cardPrimaryProperty, text(own)); // set in the app

    const backName = game.cardNameBackIdentifier
      ? text(resolve(card, game.cardNameBackIdentifier))
      : '';
    const backValues = backName ? readProperties(game, card, this.reads, true) : undefined;
    if (backValues) this.countRow(backValues);
    const listed = resolve(card, 'backs');
    const backs = Array.isArray(listed)
      ? listed.map((back) => (typeof back === 'string' ? back : ''))
      : [listed === undefined ? text(resolve(card, 'backFaceId')) : ''];
    const known = (back: string) => (back && this.backs.has(back) ? back : '');

    const sets = this.setsOf(card, fallbackSet);
    for (const [set, setName] of sets) {
      if (!this.sets.has(set)) this.sets.set(set, setName);
      const before = this.cards.get(id);
      const same = before?.name === name && before.set === set;
      const reprint =
        game.cardNameIsUnique && (same ? this.reprints.has(id) : this.names.has(name));
      this.names.add(name);
      const cardId = sets.size > 1 && reprint ? `${id}.${set}` : id;
      if (reprint) this.reprints.add(cardId);

      const image = this.imageOf(card, { id, name, set, values }, false);
      const front: Card = { id: cardId, name, set, back: known(backs[0] ?? ''), image, values };
      this.keep(front);
      for (const back of new Set(backs.slice(1).filter(known)))
        this.keep({ ...front, id: `${cardId}.${back}`, back });
      if (!backValues) continue;

      // The other face of a card is its back, and a card of its own to find.
      const otherId = `${cardId}_b`;
      const face = { id: `${id}_b`, name: backName, set, values: backValues };
      const other = this.imageOf(card, face, true);
      this.backs.set(otherId, other);
      this.backs.set(cardId, image);
      front.back = otherId;
      this.keep({ ...face, id: otherId, back: cardId, image: other });
    }
  }

  // --- Decks ---

  private async loadDecks(cards: Card[]): Promise<Deck[]> {
    const { game, source } = this;
    if (!DeckParser.supports(game.deckFileType)) return [];
    const links: DeckLink[] = [...game.deckUrls];
    if (publicUrl(game.allDecksUrl)) {
      const body = game.allDecksUrlPostBodyContent && `{${game.allDecksUrlPostBodyContent}}`;
      try {
        const file = await source.json('the decks', game.allDecksUrl, { body: body || undefined });
        const listed = items(file.data, game.allDecksUrlDataIdentifier);
        links.push(...readDefinition({ name: game.name, deckUrls: listed }).deckUrls);
      } catch (error) {
        console.warn('Pack conversion: no list of decks:', error);
      }
    }
    links.push(...game.gameStartDecks);

    const unique = new Map<string, string>();
    for (const deck of links) {
      const url = publicUrl(
        game.allDecksUrlTxtRoot && deck.txt ? game.allDecksUrlTxtRoot + deck.txt : deck.url,
      );
      if (deck.name && deck.isAvailable && url && !unique.has(deck.name) && unique.size < MAX_DECKS)
        unique.set(deck.name, url);
    }
    const parser = new DeckParser(game, cards);
    const decks = await mapLimited([...unique], PARALLEL, async ([name, url]) => {
      try {
        const file = await source.download(`deck ${name}`, url);
        return { name, entries: parser.parse(file.text) };
      } catch (error) {
        // The game can be played without it.
        console.warn(`Pack conversion: no deck ${name}:`, error);
        return { name, entries: [] };
      }
    });
    return decks.filter((deck) => deck.entries.length > 0);
  }
}

/** Downloads everything but the images of the game at the URL of a cgs.json. */
export async function loadGame(url: string, source: GameSource): Promise<LoadedGame> {
  const file = await source.json('the game', url);
  const definition = readDefinition(file.data);
  definition.enums = readDefinition(parseJson('the game', markNumericKeys(file.text))).enums;
  return new Loader(source, definition, url, file.url).load();
}
