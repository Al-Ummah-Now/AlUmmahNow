/** What somebody has changed about a video and not saved, and how it goes on when the case is read again meanwhile. */
import type { BlurMark, BlurPerson, Box } from './api/blur-women-types';

export interface Mark {
  key: number;
  from: string;
  to: string;
  /** Null: what is typed is no time */
  fromMs: number | null;
  toMs: number | null;
  box: Box;
  /** The saved one that it was; null: it is new */
  saved: string | null;
}
type Clock = (ms: number) => string;

const idOf = ({ fromMs, toMs, box }: Pick<Mark, 'fromMs' | 'toMs' | 'box'>) => JSON.stringify([fromMs, toMs, box]);
export const nextKey = (marks: readonly Mark[]) => marks.reduce((most, m) => Math.max(most, m.key + 1), 0);
const fromSaved = (m: BlurMark, key: number, clock: Clock): Mark => ({ ...m, key, from: clock(m.fromMs), to: clock(m.toMs), saved: idOf(m) });
export const marksOf = (saved: readonly BlurMark[], clock: Clock): Mark[] => saved.map((m, key) => fromSaved(m, key, clock));

export const isTouched = (m: Mark) => m.saved !== idOf(m);
export const marksChanged = (marks: readonly Mark[], saved: readonly BlurMark[]) => JSON.stringify(marks.map(idOf)) !== JSON.stringify(saved.map(idOf));

/** The marks that are saved now, with what was done here to those before: changed and new ones stay, and what was removed stays away. */
export function rebaseMarks(mine: readonly Mark[], before: readonly BlurMark[], after: readonly BlurMark[], clock: Clock): Mark[] {
  const left = [...mine];
  const old = before.map(idOf);
  let key = nextKey(mine);
  const marks = after.flatMap((m) => {
    const was = old.indexOf(idOf(m));
    if (was < 0) return [fromSaved(m, key++, clock)];
    old.splice(was, 1);
    const at = left.findIndex((one) => one.saved === idOf(m));
    return at < 0 ? [] : left.splice(at, 1);
  });
  return [...marks, ...left.filter(isTouched).map((m) => ({ ...m, saved: null }))];
}

const samePerson = (a: BlurPerson, b: BlurPerson) => JSON.stringify([a.n, a.fromMs, a.toMs, a.atMs, a.box]) === JSON.stringify([b.n, b.fromMs, b.toMs, b.atMs, b.box]);
export const samePeople = (a: readonly BlurPerson[], b: readonly BlurPerson[]) => a.length === b.length && a.every((p, i) => samePerson(p, b[i]!));
/** Choices about people who are still the same ones: after another check a number may be somebody else's */
export const keptChoices = (chosen: Record<number, boolean>, before: readonly BlurPerson[], after: readonly BlurPerson[]): Record<number, boolean> =>
  Object.fromEntries(after.flatMap((p) => (chosen[p.n] !== undefined && before.some((one) => samePerson(one, p)) ? [[p.n, chosen[p.n]!]] : [])));
