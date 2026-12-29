/**
 * Where the site's link-preview cards are (apps/web app/og): the id a picture has in the address
 * `/og/i/<id>.jpg`, and the folder a card is stored in. Shared, because api-videos removes a picture's cards by it.
 */
import { sha256Hex } from './review-answers.ts';

/** Above every card version (`share-cards/v3/…`), in the videos bucket. */
export const SHARE_CARDS_ROOT = 'share-cards/';

/** The id of a picture's card: base64url of its URL. */
export function shareCardId(imageUrl: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(imageUrl)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The short hash in a card's key: 12 bytes, hex. */
export const shareCardHash = async (text: string): Promise<string> => (await sha256Hex(text)).slice(0, 24);

/** The folder of one item's cards, below the card version: `<kind>/<hash of the item>/`. */
export const shareCardFolder = async (kind: 'v' | 'c' | 'i', id: string): Promise<string> => `${kind}/${await shareCardHash(`${kind}:${id}`)}/`;
