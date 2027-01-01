// The translations of a game, from cgs.json or from the files it links to.
import { isObject } from '@/lib/pack/definition';
import type { Card, LoadedGame } from '@/lib/pack/load';
import { enumText } from '@/lib/pack/properties';
import { mapLimited, publicUrl } from '@/lib/pack/source';
import type { GameSource } from '@/lib/pack/source';

const MAX_LANGUAGES = 24;
const LANGUAGE_TAG = /^[a-z]{2,8}(-[a-z0-9]{1,8})*$/i;
const TEXT_TYPES = ['string', 'escapedString', 'stringList'];

export type Translations = Omit<LoadedGame, 'languages'>;

/** The codes to look for a translation in: pt-BR, pt, then those of the default language. */
function fallbacks(code: string, defaultCode: string): string[] {
  const codes = [code, defaultCode].flatMap((start) => {
    const parts = start.toLowerCase().split('-');
    return parts.map((_part, index) => parts.slice(0, parts.length - index).join('-'));
  });
  return [...new Set(codes)];
}

function lookUp(catalog: unknown, path: string[]): string | undefined {
  let value = catalog;
  for (const step of path)
    value = isObject(value) && Object.hasOwn(value, step) ? value[step] : undefined;
  return typeof value === 'string' ? value : undefined;
}

/** What to show in one language. Where it lacks something, that is in its fallback, or as it was. */
export class Language {
  readonly code: string;
  private readonly game: Translations;
  private readonly catalogs: unknown[];

  constructor(code: string, game: Translations, catalogs: unknown[]) {
    this.code = code;
    this.game = game;
    this.catalogs = catalogs;
  }

  private find(original: string, ...path: string[]): string {
    for (const catalog of this.catalogs) {
      const found = lookUp(catalog, path);
      if (found !== undefined) return found;
    }
    return original;
  }

  gameName = () => this.find(this.game.definition.name, 'game', 'name');

  deckName = (name: string) => this.find(name, 'decks', name, 'name');
  zoneName = (name: string) => this.find(name, 'zones', name);
  extraGroup = (name: string) => this.find(name, 'extraGroups', name);
  propertyLabel = (path: string, label: string) => this.find(label, 'properties', path, 'display');
  emptyLabel = (path: string, label: string) =>
    this.find(label, 'properties', path, 'displayEmpty');
  enumLabel = (path: string, key: string, label: string) => this.find(label, 'enums', path, key);

  playDeckName() {
    const name = this.game.definition.gamePlayDeckName;
    return name ? this.find(name, 'game', 'gamePlayDeckName') : name;
  }

  setName(code: string, name: string) {
    return code === this.game.definition.setCodeDefault
      ? this.find(name, 'game', 'setNameDefault')
      : this.find(name, 'sets', code, 'name');
  }

  cardName(card: Card): string {
    for (const catalog of this.catalogs) {
      const name =
        lookUp(catalog, ['cards', card.id, 'name']) ?? lookUp(catalog, ['cardNames', card.name]);
      if (name !== undefined) return name;
    }
    return card.name;
  }

  propertyValue(card: Card, index: number): string {
    const { path, definition } = this.game.properties[index];
    const original = shownValue(this.game, card, index);
    const value = card.values.get(path) ?? '';
    if (!value) return this.emptyLabel(path, original);
    const choices = this.game.definition.enums.find((candidate) => candidate.property === path);
    if (choices) return enumText(choices, value, (key, name) => this.enumLabel(path, key, name));
    if (definition.type === 'boolean') {
      const truth = ['true', 'yes', 'y', '1'].includes(value.toLowerCase()) ? 'true' : 'false';
      return this.find(original, 'properties', path, 'booleanValues', truth);
    }
    if (!TEXT_TYPES.includes(definition.type)) return original;
    return path === this.game.definition.cardNameIdentifier
      ? this.cardName(card)
      : this.find(original, 'cards', card.id, 'properties', path);
  }
}

/** The text to show for a property, in the original language. */
export function shownValue(game: Translations, card: Card, index: number): string {
  const { path, definition } = game.properties[index];
  const value = card.values.get(path) ?? '';
  const choices = game.definition.enums.find((candidate) => candidate.property === path);
  if (!value) return definition.displayEmpty;
  return choices ? enumText(choices, value) : value;
}

export async function loadLanguages(game: Translations, source: GameSource): Promise<Language[]> {
  const manifest = game.definition.localization;
  if (!isObject(manifest) || !isObject(manifest.locales)) return [];
  const defaultCode = manifest.defaultLocale;
  if (typeof defaultCode !== 'string' || !LANGUAGE_TAG.test(defaultCode)) return [];
  const locales = Object.entries(manifest.locales)
    .filter(([code]) => LANGUAGE_TAG.test(code))
    .slice(0, MAX_LANGUAGES);
  const catalogs = new Map<string, unknown>();
  await mapLimited(locales, 6, async ([code, locale]) => {
    if (!isObject(locale)) return;
    if (typeof locale.url !== 'string') {
      if (isObject(locale.inline)) catalogs.set(code.toLowerCase(), locale.inline);
      return;
    }
    const url = publicUrl(locale.url, game.base);
    try {
      if (url) catalogs.set(code.toLowerCase(), (await source.json(`language ${code}`, url)).data);
    } catch (error) {
      // The game can be shown without it.
      console.warn(`Pack conversion: no language ${code}:`, error);
    }
  });
  return locales
    .filter(([code]) => catalogs.has(code.toLowerCase()))
    .map(([code]) => {
      const chain = fallbacks(code, defaultCode).filter((candidate) => catalogs.has(candidate));
      return new Language(
        code,
        game,
        chain.map((candidate) => catalogs.get(candidate)),
      );
    });
}
