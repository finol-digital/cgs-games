// Reads cgs.json (https://github.com/finol-digital/FinolDigital.Cgs.Json) the way CGS does: names of
// members and enum values ignore case, and whatever is missing or malformed gets its default.
import { ConversionError } from '@/lib/pack/error';

export type Json = Record<string, unknown>;

export type PropertyType =
  | 'string'
  | 'escapedString'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'stringEnum'
  | 'stringList'
  | 'stringEnumList'
  | 'objectEnum'
  | 'objectList'
  | 'objectEnumList';

export interface PropertyDefinition {
  name: string;
  type: PropertyType;
  display: string;
  displayEmpty: string;
  displayEmptyFirst: boolean;
  delimiter: string;
  frontName: string;
  backName: string;
  properties: PropertyDefinition[];
}

export interface EnumDefinition {
  property: string;
  values: Map<string, string>;
  /** The bit CGS uses for each value when several are combined. */
  flags: Map<string, number>;
}

export interface DeckLink {
  name: string;
  txt: string;
  url: string;
  isAvailable: boolean;
}

export interface IdLink {
  id: string;
  url: string;
}

const PROPERTY_TYPES: PropertyType[] = [
  'string',
  'escapedString',
  'integer',
  'boolean',
  'object',
  'stringEnum',
  'stringList',
  'stringEnumList',
  'objectEnum',
  'objectList',
  'objectEnumList',
];

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objects(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** Returns a member by its exact name, or else by one that differs only in case. */
function member(owner: Json, name: string): unknown {
  if (Object.hasOwn(owner, name)) return owner[name];
  const lower = name.toLowerCase();
  const key = Object.keys(owner).find((candidate) => candidate.toLowerCase() === lower);
  return key === undefined ? undefined : owner[key];
}

function string(owner: Json, name: string, fallback = ''): string {
  const value = member(owner, name);
  if (typeof value === 'string') return value;
  return typeof value === 'number' ? String(value) : fallback;
}

function number(owner: Json, name: string, fallback: number): number {
  const raw = member(owner, name);
  const value = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function boolean(owner: Json, name: string, fallback = false): boolean {
  const value = member(owner, name);
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' ? value.toLowerCase() === 'true' : fallback;
}

function point(owner: Json, name: string, fallback: { x: number; y: number }) {
  const value = member(owner, name);
  return isObject(value) ? { x: number(value, 'x', 0), y: number(value, 'y', 0) } : fallback;
}

const ORIGIN = { x: 0, y: 0 };

/** A name such as stats.power or faces[].text stands for a property inside an object or list. */
function property(source: Json, name = string(source, 'name')): PropertyDefinition {
  const typeName = string(source, 'type', 'string').toLowerCase();
  const result: PropertyDefinition = {
    name,
    type: PROPERTY_TYPES.find((type) => type.toLowerCase() === typeName) ?? 'string',
    display: string(source, 'display'),
    displayEmpty: string(source, 'displayEmpty'),
    displayEmptyFirst: boolean(source, 'displayEmptyFirst'),
    delimiter: string(source, 'delimiter'),
    frontName: string(source, 'frontName'),
    backName: string(source, 'backName'),
    properties: objects(member(source, 'properties')).map((child) => property(child)),
  };
  const dot = name.indexOf('.');
  if (dot < 0) return result;
  const parent = name.slice(0, dot);
  return {
    ...result,
    name: parent,
    type: parent.endsWith('[]') ? 'objectList' : 'object',
    properties: [property(source, name.slice(dot + 1))],
  };
}

/** Reads a whole number as CGS does: hexadecimal with 0x, otherwise decimal. */
export function parseInteger(text: string): number | undefined {
  if (/^0x[0-9a-f]{1,8}$/i.test(text) && text.startsWith('0x')) return parseInt(text, 16) | 0;
  if (!/^\s*[+-]?\d+\s*$/.test(text)) return undefined;
  const value = Number(text);
  return value >= -(2 ** 31) && value < 2 ** 31 ? value : undefined;
}

const ORDER_MARK = '\u0001';

/**
 * JavaScript puts keys that are numbers before all others, but the values of an enum are shown in the
 * order of the file. This marks such keys in JSON, so that they stay where they are.
 */
export function markNumericKeys(json: string): string {
  return json.replace(/"((?:[^"\\]|\\.)*)"(\s*:)?/g, (match, key: string, colon?: string) =>
    colon && /^\d+$/.test(key) ? `"\\u0001${key}"${colon}` : match,
  );
}

function enumeration(source: Json): EnumDefinition {
  const values = new Map<string, string>();
  const list = member(source, 'values');
  if (isObject(list))
    for (const [key, value] of Object.entries(list))
      values.set(key.replace(ORDER_MARK, ''), String(value ?? ''));
  const flags = new Map<string, number>();
  for (const key of values.keys()) {
    if (!key) continue;
    const own = key.startsWith('0x') ? parseInteger(key) : undefined;
    flags.set(key, own ?? 1 << flags.size);
  }
  return { property: string(source, 'property'), values, flags };
}

function deckLinks(source: unknown): DeckLink[] {
  return objects(source).map((deck) => ({
    name: string(deck, 'name'),
    txt: string(deck, 'txt'),
    url: string(deck, 'url'),
    isAvailable: boolean(deck, 'isAvailable', true),
  }));
}

function idLinks(source: unknown): IdLink[] {
  return objects(source).map((link) => ({ id: string(link, 'id'), url: string(link, 'url') }));
}

/** Parses cgs.json with the defaults of CGS. */
export function readDefinition(source: unknown) {
  if (!isObject(source)) throw new ConversionError('The URL is not that of a cgs.json file.');
  const name = string(source, 'name');
  if (!name.trim()) throw new ConversionError('The URL is not that of a cgs.json file: no name.');
  const text = (key: string, fallback = '') => string(source, key, fallback);
  const whole = (key: string, fallback: number) => Math.trunc(number(source, key, fallback));
  const flag = (key: string, fallback = false) => boolean(source, key, fallback);
  const list = (key: string) => objects(member(source, key));
  const identifier = (key: string, fallback: string) => text(key) || fallback;
  const overrides = member(source, 'cardImageUrlOverrides');
  const rotations = member(source, 'gamePlayPlayerRotations');
  const positions = list('gamePlayDeckPositions');
  return {
    name,
    autoUpdateUrl: text('autoUpdateUrl'),
    copyright: text('copyright'),
    rulesUrl: text('rulesUrl'),
    localization: member(source, 'localization'),

    allCardsUrl: text('allCardsUrl'),
    allCardsUrlPageCount: whole('allCardsUrlPageCount', 1),
    allCardsUrlPageCountIdentifier: text('allCardsUrlPageCountIdentifier'),
    allCardsUrlPageCountDivisor: whole('allCardsUrlPageCountDivisor', 1),
    allCardsUrlPageCountStartIndex: whole('allCardsUrlPageCountStartIndex', 1),
    allCardsUrlPageIdentifier: text('allCardsUrlPageIdentifier', '?page='),
    allCardsUrlPostBodyContent: text('allCardsUrlPostBodyContent'),
    allCardsUrlRequestHeader: text('allCardsUrlRequestHeader', 'X-Api-Key'),
    allCardsUrlRequestHeaderValue: text('allCardsUrlRequestHeaderValue'),
    allCardsUrlWrapped: flag('allCardsUrlWrapped'),
    allCardsUrlZipped: flag('allCardsUrlZipped'),
    allDecksUrl: text('allDecksUrl'),
    allDecksUrlDataIdentifier: text('allDecksUrlDataIdentifier'),
    allDecksUrlPostBodyContent: text('allDecksUrlPostBodyContent'),
    allDecksUrlTxtRoot: text('allDecksUrlTxtRoot'),
    allSetsUrl: text('allSetsUrl'),
    allSetsUrlWrapped: flag('allSetsUrlWrapped'),
    allSetsUrlZipped: flag('allSetsUrlZipped'),

    bannerImageUrl: text('bannerImageUrl'),
    cardBackImageUrl: text('cardBackImageUrl'),
    playMatImageUrl: text('playMatImageUrl'),
    cardBackFaceImageUrls: idLinks(member(source, 'cardBackFaceImageUrls')),
    gameBoardUrls: idLinks(member(source, 'gameBoardUrls')),

    cardDataIdentifier: text('cardDataIdentifier'),
    cardIdIdentifier: identifier('cardIdIdentifier', 'id'),
    cardIdStop: text('cardIdStop'),
    cardImageFileType: identifier('cardImageFileType', 'png'),
    cardImageProperty: text('cardImageProperty'),
    cardImageUrl: text('cardImageUrl'),
    cardImageUrlOverrides: new Map(
      isObject(overrides)
        ? Object.entries(overrides).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          )
        : [],
    ),
    cardNameIdentifier: identifier('cardNameIdentifier', 'name'),
    cardNameBackIdentifier: text('cardNameBackIdentifier'),
    cardNameIsUnique: flag('cardNameIsUnique', true),
    cardPrimaryProperty: text('cardPrimaryProperty'),
    cardProperties: list('cardProperties').map((child) => property(child)),
    cardPropertyIdentifier: identifier('cardPropertyIdentifier', 'id'),
    cardRotationDefault: whole('cardRotationDefault', 0),
    cardRotationIdentifier: text('cardRotationIdentifier'),
    cardSetIdentifier: identifier('cardSetIdentifier', 'set'),
    cardSetIsObject: flag('cardSetIsObject'),
    cardSetNameIdentifier: identifier('cardSetNameIdentifier', 'setname'),
    cardSetsInList: flag('cardSetsInList'),
    cardSetsInListIsCsv: flag('cardSetsInListIsCsv'),
    cardSize: point(source, 'cardSize', { x: 2.5, y: 3.5 }),

    setCardsIdentifier: identifier('setCardsIdentifier', 'cards'),
    setCardsUrlIdentifier: identifier('setCardsUrlIdentifier', 'cardsUrl'),
    setCodeDefault: identifier('setCodeDefault', '_CGSDEFAULT_'),
    setCodeIdentifier: identifier('setCodeIdentifier', 'code'),
    setDataIdentifier: text('setDataIdentifier'),
    setNameDefault: identifier('setNameDefault', '_CGSDEFAULT_'),
    setNameIdentifier: identifier('setNameIdentifier', 'name'),

    deckFileAltId: identifier('deckFileAltId', 'dbfId'),
    deckFileTxtId: identifier('deckFileTxtId', 'set').toLowerCase(),
    deckFileType: identifier('deckFileType', 'txt').toLowerCase(),
    deckPlayCards: list('deckPlayCards').map((card) => ({
      cardQuery: string(card, 'cardQuery'),
      deckQuery: string(card, 'deckQuery'),
      position: point(card, 'position', ORIGIN),
      rotation: Math.trunc(number(card, 'rotation', 0)),
    })),
    deckSharePreference: identifier('deckSharePreference', 'share').toLowerCase(),
    deckUrls: deckLinks(member(source, 'deckUrls')),
    enums: list('enums').map(enumeration),
    extras: list('extras').map((extra) => ({
      group: string(extra, 'group', 'Extras'),
      property: string(extra, 'property'),
      value: string(extra, 'value'),
    })),
    gameBoardCards: list('gameBoardCards').map((card) => ({
      card: string(card, 'card'),
      boards: objects(member(card, 'boards')).map((board) => ({
        id: string(board, 'id'),
        offsetMin: point(board, 'offsetMin', ORIGIN),
        size: point(board, 'size', ORIGIN),
      })),
    })),
    gameCardRotationDegrees: whole('gameCardRotationDegrees', 90),
    gameDefaultCardAction: identifier('gameDefaultCardAction', 'flip').toLowerCase(),
    gamePlayDeckName: text('gamePlayDeckName'),
    gamePlayDeckPositions: positions.map((position) => ({
      x: number(position, 'x', 0),
      y: number(position, 'y', 0),
    })),
    gamePlayPlayerRotations: Array.isArray(rotations)
      ? rotations.filter((value): value is number => typeof value === 'number')
      : [0, 180, 90, 270],
    gamePlayZones: list('gamePlayZones').map((zone) => ({
      face: string(zone, 'face', 'any').toLowerCase(),
      defaultCardAction: string(zone, 'defaultCardAction').toLowerCase() || undefined,
      defaultCardRotation: number(zone, 'defaultCardRotation', 0),
      name: string(zone, 'name'),
      position: point(zone, 'position', ORIGIN),
      rotation: number(zone, 'rotation', 0),
      size: point(zone, 'size', ORIGIN),
      type: string(zone, 'type', 'area').toLowerCase(),
    })),
    gameStartDecks: deckLinks(member(source, 'gameStartDecks')),
    gameStartHandCount: whole('gameStartHandCount', 0),
    gameStartPointsCount: whole('gameStartPointsCount', 0),
    playMatSize: point(source, 'playMatSize', { x: 36, y: 36 }),
    playMatGridCellSize: point(source, 'playMatGridCellSize', { x: 0.5, y: 0.5 }),
  };
}

export type Definition = ReturnType<typeof readDefinition>;
