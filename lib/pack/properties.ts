// Reads the properties of cards. Those inside objects become properties of their own, named by their
// path: stats.attack, or faces[].text for lists, whose values are joined.
import { isObject, parseInteger } from '@/lib/pack/definition';
import type { Definition, EnumDefinition, PropertyDefinition } from '@/lib/pack/definition';
import { tooLarge } from '@/lib/pack/error';

/** Separates several values of one property. */
export const DELIMITER = ' | ';

export interface FlatProperty {
  path: string;
  definition: PropertyDefinition;
}

export type Values = Map<string, string>;

/** How many more properties can be read, for all cards of a game. */
export interface Allowance {
  remaining: number;
}

/** A plain value as text, or empty if there is none. */
export function text(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return typeof value === 'string' ? value.replace(/\[br\]|<br\s*\/?>/gi, '\n') : '';
}

function child(owner: unknown, name: string): unknown {
  return isObject(owner) && Object.hasOwn(owner, name) ? owner[name] : undefined;
}

/**
 * Follows a path such as set.prefix, editions[].name or assets[0].url. Without a number, [] is the
 * first item of a list.
 */
export function resolve(owner: unknown, path: string): unknown {
  const direct = child(owner, path);
  if (direct !== undefined) return direct;
  let value = owner;
  for (const step of path.split('.').filter(Boolean)) {
    const match = /^([^[\]]*)\[(\d*)\]$/.exec(step);
    value = child(value, match ? match[1] : step);
    if (match) value = Array.isArray(value) ? value[Number(match[2] || 0)] : undefined;
  }
  return value;
}

/** As CGS does it, empty values at the start leave no trace. */
function join(values: string[]): string {
  return values.reduce((joined, value) => (joined ? joined + DELIMITER + value : value), '');
}

const holdsProperties = (property: PropertyDefinition) =>
  property.type === 'object' || property.type === 'objectList';

function flatten(properties: PropertyDefinition[], parent = ''): FlatProperty[] {
  return properties.flatMap((definition) =>
    holdsProperties(definition)
      ? flatten(definition.properties, `${parent}${definition.name}.`)
      : [{ path: parent + definition.name, definition }],
  );
}

/** Lists all properties that hold a value, in order and each path once. */
export function flatProperties(game: Definition): FlatProperty[] {
  const found = new Map<string, FlatProperty>();
  for (const property of flatten(game.cardProperties))
    if (!found.has(property.path)) found.set(property.path, property);
  return [...found.values()];
}

function readPlain(
  game: Definition,
  owner: unknown,
  name: string,
  property: PropertyDefinition,
): string {
  const value = resolve(owner, name);
  switch (property.type) {
    case 'objectEnum':
      return text(child(value, game.cardPropertyIdentifier));
    case 'objectEnumList':
      return join(
        (Array.isArray(value) ? value : []).map((item) =>
          text(child(item, game.cardPropertyIdentifier)),
        ),
      );
    case 'stringList':
    case 'stringEnumList':
      if (property.delimiter) return join(text(value).split(property.delimiter).filter(Boolean));
      // Text instead of a list is a list of characters.
      return join(Array.isArray(value) ? value.map(text) : [...text(value)]);
    case 'escapedString':
      return text(value).replaceAll('\\', '');
    default:
      return text(value);
  }
}

function read(
  game: Definition,
  owner: unknown,
  property: PropertyDefinition,
  path: string,
  back: boolean,
  values: Values,
  allowance: Allowance,
) {
  if (--allowance.remaining < 0) throw tooLarge();
  const name = (back && property.backName) || property.frontName || property.name;
  if (!holdsProperties(property)) {
    values.set(path, readPlain(game, owner, name, property));
    return;
  }
  const pathOf = (inner: PropertyDefinition) => `${path}.${inner.name}`;
  if (property.type === 'object') {
    for (const inner of property.properties)
      read(game, child(owner, name), inner, pathOf(inner), back, values, allowance);
    return;
  }
  const list = child(owner, name.replace('[]', ''));
  const items = (Array.isArray(list) ? list : []).map((item) => {
    const found: Values = new Map();
    for (const inner of property.properties)
      read(game, item, inner, pathOf(inner), back, found, allowance);
    return found;
  });
  for (const key of new Set(items.flatMap((item) => [...item.keys()])))
    values.set(key, join(items.map((item) => (item.get(key) ?? '').replaceAll(DELIMITER, ', '))));
}

/** Reads the values of a card, or those of its back face, by the path of each property. */
export function readProperties(
  game: Definition,
  card: unknown,
  allowance: Allowance,
  back = false,
): Values {
  const values: Values = new Map();
  for (const property of game.cardProperties)
    read(game, card, property, property.name, back, values, allowance);
  return values;
}

/** The names of an enum value, which can combine several flags. */
export function enumText(
  definition: EnumDefinition,
  value: string,
  label = (_key: string, name: string) => name,
): string {
  return value
    .split(DELIMITER)
    .filter(Boolean)
    .map((token) => {
      const flags = definition.flags.get(token) ?? parseInteger(token);
      if (flags === undefined) return label(token, definition.values.get(token) ?? token);
      return [...definition.values]
        .filter(([key]) => ((definition.flags.get(key) ?? 0) & flags) !== 0)
        .map(([key, name]) => label(key, name))
        .join(DELIMITER);
    })
    .join(DELIMITER);
}
