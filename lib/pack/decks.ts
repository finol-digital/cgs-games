import type { Definition } from '@/lib/pack/definition';
import { DELIMITER } from '@/lib/pack/properties';
import type { Card } from '@/lib/pack/load';

export interface DeckEntry {
  card: Card;
  count: number;
}

const LINE =
  /^(?:(\d+)x?\s+)?(?:\[([^\]]+)\]\s*)?(.*?)(?:\s*\(([^()]+)\))?(?:\s*<([^<>]*)>)?(?:\s*\(([^()]+)\))?$/;

/** Reads the decks of a game: txt and dec, which list names, and ydk, which lists ids. */
export class DeckParser {
  private readonly byName = new Map<string, Card[]>();
  private readonly byId = new Map<string, Card>();
  private readonly byAltId = new Map<string, Card>();

  private readonly game: Definition;

  constructor(game: Definition, cards: Card[]) {
    this.game = game;
    for (const card of cards) {
      const named = this.byName.get(card.name);
      if (named) named.push(card);
      else this.byName.set(card.name, [card]);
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
    const match = LINE.exec(line.replace(/^SB:\s*/, ''));
    if (!match) return undefined;
    const [, count, id, name, first, back, last] = match;
    const set = first ?? last;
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
    const named = (this.byName.get(name) ?? []).filter((card) => !set || card.set === set);
    return back ? named.find((card) => card.back === back) : named[0];
  }
}
