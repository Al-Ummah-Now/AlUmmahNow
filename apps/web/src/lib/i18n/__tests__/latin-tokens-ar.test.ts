/**
 * A token that starts or ends in a mark («%s», «https://», «/old-page») is drawn the wrong way
 * round in right-to-left text: «%s» reads «s%», and people type what they see. In the Arabic texts each one
 * sits in a left-to-right isolate (U+2066 … U+2069), which also works in a placeholder.
 */
import { AR_TRANSLATIONS, HELP_AR } from '@al-ummah/shared-types';

const TOKEN = /(?:^|[\s(«"،])([%.@#/~$=&?]+[A-Za-z][\w./-]*|[A-Za-z][\w.:/-]*[%/#=&])(?=[\s)»"،.؛؟]|$)/g;

function strings(node: unknown, at: string, out: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof node === 'string') out.push([at, node]);
  else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) strings(value, `${at}.${key}`, out);
  return out;
}

/** What is left to check: no isolates, link addresses, bold marks, or `@{handle}`, which its component isolates. */
const bareTokens = (text: string): string[] =>
  /[\u0621-\u064a]/.test(text)
    ? [...text.replace(/\u2066[^\u2069]*\u2069/g, '').replace(/\]\([^)]*\)/g, ']').replace(/\*\*/g, '').replace(/@?\{\w+\}/g, 'X').matchAll(TOKEN)].map((match) => match[1])
    : [];

describe('Latin tokens in Arabic texts', () => {
  it('are found when they stand bare, and not when they are isolated', () => {
    expect(bareTokens('استخدم %s أو /path أو https:// أو .zip')).toEqual(['%s', '/path', 'https://', '.zip']);
    expect(bareTokens('استخدم \u2066%s\u2069 مع [رابط](/path) و{{date}} وhttps://example.org/a')).toEqual([]);
  });

  it('all keep their order', () => {
    const bare = [...strings(AR_TRANSLATIONS, 'ar'), ...strings(HELP_AR, 'help')].flatMap(([key, text]) => bareTokens(text).map((token) => `${key}: ${token}`));
    expect(bare).toEqual([]);
  });
});
