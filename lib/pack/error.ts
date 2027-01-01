/** Why a game cannot be converted, in words for the player. Anything else is a bug or an outage. */
export class ConversionError extends Error {
  /** The HTTP status to answer with. */
  readonly status: number;

  constructor(message: string, status = 422) {
    super(message);
    this.status = status;
  }
}

export const tooLarge = () => new ConversionError('The game is too large for a Nintendo 3DS.');

/** The server has no memory left for this now. */
export class BusyError extends ConversionError {
  constructor() {
    super('CGS Games is busy. Try again in a minute.', 503);
  }
}
