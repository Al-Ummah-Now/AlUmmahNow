/**
 * The X spending cap field (#1427): valid while it is a number from 0 to the ceiling; shown invalid when it is
 * not, or when the server refused it as over the budget (the ceiling it named, until the field changes). Pure,
 * so tests load it without the page's API client.
 */
export interface XCapFieldState {
  /** The value may be saved */
  valid: boolean;
  /** The field shows its error (danger border, message, aria-invalid) */
  invalid: boolean;
  /** The ceiling the message names: the server's after a refusal, else the page's */
  shownMax: number;
}

export function xCapFieldState(text: string, capMax: number, refusedMax: number | null): XCapFieldState {
  const value = Number(text);
  const valid = text.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= capMax;
  return { valid, invalid: !valid || refusedMax !== null, shownMax: refusedMax ?? capMax };
}
