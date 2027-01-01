/** Why a game cannot be converted, in words for the player. Anything else is a bug or an outage. */
export class ConversionError extends Error {
  /** The HTTP status to answer with. */
  readonly status: number;

  constructor(message: string, status = 422) {
    super(message);
    this.status = status;
  }
}
