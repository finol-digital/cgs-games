import type { Definition } from '@/lib/pack/definition';
import { DELIMITER } from '@/lib/pack/properties';
import type { Card } from '@/lib/pack/load';

export interface DeckEntry {
  card: Card;
  count: number;
}

/** Longer files are not decks. */
const MAX_LENGTH = 64 * 1024;
const START = /^(?:(\d+)x?\s+)?(?:\[([^\]]+)\]\s*)?/;

/**
 * Splits what is in brackets off the end of a text. A regular expression would take very long for some
 * texts with many spaces.
 */
function takeEnd(text: string, open: string, close: string): [string, string | undefined] {
  const start = text.lastIndexOf(open);
  if (!text.endsWith(close) || start < 0) return [text, undefined];
  const inside = text.slice(start + 1, -1);
  return inside.includes(close) ? [text, undefined] : [text.slice(0, start).trimEnd(), inside];
}

/** Reads <count> [<id>] <name> (<set>) <<back>> (<set>), of which most can be missing. */
export function splitLine(line: string) {
  const [start, count, id] = START.exec(line)!;
  const rest = line.slice(start.length);
  const takeSet = (text: string): [string, string | undefined] => {
    const taken = takeEnd(text, '(', ')');
    return taken[1] === '' ? [text, undefined] : taken;
  };
  const [withBack, last] = takeSet(rest);
  const [withSet, back] = takeEnd(withBack, '<', '>');
  const [name, first] = takeSet(withSet);
  return { count, id, name, set: first ?? last, back };
}

const keyOf = (name: string, set = '', back = '') => [name, set, back].join('\0');

/** Reads the decks of a game: txt and dec, which list names, and ydk, which lists ids. */
export class DeckParser {
  /** The first card with a name, and with its set, its back, or both. */
  private readonly byName = new Map<string, Card>();
  private readonly byId = new Map<string, Card>();
  private readonly byAltId = new Map<string, Card>();

  private readonly game: Definition;

  constructor(game: Definition, cards: Card[]) {
    this.game = game;
    for (const card of cards) {
      for (const set of new Set(['', card.set]))
        for (const back of new Set(['', card.back])) {
          const key = keyOf(card.name, set, back);
          if (!this.byName.has(key)) this.byName.set(key, card);
        }
      this.byId.set(card.id, card);
      for (const altId of (card.values.get(game.deckFileAltId) ?? '').split(DELIMITER))
        if (altId && !this.byAltId.has(altId)) this.byAltId.set(altId, card);
    }
  }

  static supports(type: string): boolean {
    return ['txt', 'dec', 'ydk'].includes(type);
  }

  /** Cards the game does not have are left out. */
  parse(content: string): DeckEntry[] {
    const entries = new Map<Card, number>();
    if (content.length > MAX_LENGTH) return [];
    for (const raw of content.split('\n')) {
      const line = raw.trim();
      if (!line || /^(#|\/\/|!)/.test(line)) continue;
      const found = this.game.deckFileType === 'ydk' ? this.ydkLine(line) : this.nameLine(line);
      if (found && found.count >= 1 && found.count <= 1000)
        entries.set(found.card, (entries.get(found.card) ?? 0) + found.count);
    }
    return [...entries].map(([card, count]) => ({ card, count }));
  }

  private ydkLine(line: string): DeckEntry | undefined {
    const card = this.byAltId.get(line) ?? this.byId.get(line);
    return card && { card, count: 1 };
  }

  private nameLine(line: string): DeckEntry | undefined {
    const { count, id, name, set, back } = splitLine(line.replace(/^SB:\s*/, ''));
    const card = id
      ? (back && this.byId.get(`${id}.${back}`)) || this.byId.get(id)
      : (this.find(name, set, back) ??
        (set ? this.find(`${name} (${set})`, undefined, back) : undefined) ??
        this.byId.get(name));
    if (card) return { card, count: count ? Number(count) : 1 };
    // What looks like a count can be part of the name.
    const whole = this.find(line);
    return whole && { card: whole, count: 1 };
  }

  private find(name: string, set?: string, back?: string): Card | undefined {
    return this.byName.get(keyOf(name, set, back));
  }
}
