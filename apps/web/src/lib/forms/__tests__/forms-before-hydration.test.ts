/**
 * What a person typed never gets into the address, also when a form is sent before the page has hydrated
 * (../submit-before-hydration.ts). Reads every form of both apps, so a new one is checked too.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { SUBMIT_GUARD_SCRIPT } from '../submit-before-hydration';

const APPS = path.resolve(__dirname, '../../../../..');

/**
 * Forms that say where they go, and are not a POST: searches and filters, whose fields are the address
 * on purpose, and sign-in (a server action; it has no typed fields). A form for anything a person writes
 * does not belong here: leave out action and method, and the guard covers it.
 */
const GO_BY_THEMSELVES = [
  'admin-web/src/app/(protected)/analytics/web-vitals/page.tsx',
  'admin-web/src/app/(protected)/auth-requests/page.tsx',
  'admin-web/src/app/(protected)/category-suggestions/page.tsx',
  'admin-web/src/app/(protected)/contact/ContactFilterBar.tsx',
  'admin-web/src/app/(protected)/errors/ErrorFilterBar.tsx',
  'admin-web/src/app/(protected)/moderation/FilterBar.tsx',
  'admin-web/src/app/(protected)/newsletter/subscribers/page.tsx',
  'admin-web/src/app/(protected)/operations/abuse/page.tsx',
  'admin-web/src/app/(protected)/operations/shorts-jobs/page.tsx',
  'admin-web/src/components/content/FilterForm.tsx',
  'admin-web/src/components/content/shorts-jobs.tsx',
  'admin-web/src/components/help/HelpSearch.tsx',
  'admin-web/src/components/list/FiltersBar.tsx',
  'admin-web/src/components/list/ListForm.tsx',
  'admin-web/src/components/sites/SitesView.tsx',
  'web/src/app/[locale]/dev/open-in-app/page.tsx',
  'web/src/components/AuthErrorPage/index.tsx',
  'web/src/components/UnifiedNavigation/index.tsx',
  'web/src/components/common/SignInPrompt.tsx',
  'web/src/components/errors/ErrorScreen.tsx',
  'web/src/components/home/SignInBanner.tsx',
  'web/src/components/login/loginButton/index.tsx',
  'web/src/components/login/loginButton/rtl/index.tsx',
  'web/src/components/search/SearchExperience/SearchBar.tsx',
  'web/src/components/studio/StudioSignIn.tsx',
  'web/src/components/upgrade/PayParts.tsx',
  'web/src/components/upgrade/UpgradePage.tsx',
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
    return entry.name.endsWith('.tsx') && !entry.name.includes('.test.') ? [full] : [];
  });
}

/** Whether a form is outside the guard: it has an action or a method (or a spread that may hide one) and is not a POST or a dialog's */
function goesByItself(form: ts.JsxOpeningLikeElement): boolean {
  let outside = false;
  for (const attribute of form.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attribute)) { outside = true; continue; }
    const name = attribute.name.getText();
    const value = attribute.initializer && ts.isStringLiteral(attribute.initializer) ? attribute.initializer.text.toLowerCase() : '';
    if (name === 'method' && (value === 'post' || value === 'dialog')) return false;
    if (name === 'method' || name === 'action') outside = true;
  }
  return outside;
}

/** Every form, also next/form's Form and the admin lists' ListForm, which puts its fields in the address: each page using it is named above */
function formsIn(file: string, code = fs.readFileSync(file, 'utf8')): ts.JsxOpeningLikeElement[] {
  const found: ts.JsxOpeningLikeElement[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /^(list)?form$/i.test(node.tagName.getText())) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return found;
}

it('every form of both apps is guarded, or is a known search or sign-in', () => {
  const files = ['web/src', 'admin-web/src'].flatMap((dir) => sources(path.join(APPS, dir)));
  const forms = files.flatMap((file) => formsIn(file).map((form) => ({ file: path.relative(APPS, file), form })));
  expect(forms.length).toBeGreaterThan(60);
  expect([...new Set(forms.filter(({ form }) => goesByItself(form)).map(({ file }) => file))].sort()).toEqual([...GO_BY_THEMSELVES].sort());
});

it('finds a form that would put its fields in the address', () => {
  const outside = (code: string) => formsIn('x.tsx', `const x = ${code};`).map(goesByItself);
  expect(outside('<form method="get" onSubmit={send}><textarea name="details" /></form>')).toEqual([true]);
  expect(outside('<form action="/contact" onSubmit={send} />')).toEqual([true]);
  expect(outside('<form {...props} />')).toEqual([true]);
  expect(outside('<ListForm action="/contact"><textarea name="details" /></ListForm>')).toEqual([true]);
  expect(outside('<form onSubmit={send} />')).toEqual([false]);
  expect(outside('<form action="/api/logout" method="POST" />')).toEqual([false]);
});

it.each(['web', 'admin-web'])('%s has the guard in <head> of every page', (app) => {
  const layouts = sources(path.join(APPS, app, 'src/app')).filter((file) => path.basename(file) === 'layout.tsx' && /<html[\s>]/.test(fs.readFileSync(file, 'utf8')));
  expect(layouts.map((file) => path.relative(path.join(APPS, app), file))).toEqual(['src/app/layout.tsx']);
  const head = /<head>[\s\S]*<\/head>/.exec(fs.readFileSync(layouts[0], 'utf8'))?.[0];
  expect(head).toContain('__html: SUBMIT_GUARD_SCRIPT');
});

describe('the guard', () => {
  new Function(SUBMIT_GUARD_SCRIPT)();
  /** Whether the browser may still do its own thing with the form */
  const sent = (html: string) => {
    document.body.innerHTML = html;
    return document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  };

  it('stops a form React alone answers; the text stays in it', () => {
    expect(sent('<form><textarea name="details">text</textarea><button>Send</button></form>')).toBe(false);
    expect(document.querySelector('textarea')!.value).toBe('text');
  });

  it('leaves searches, sign-in and sign-out to the browser', () => {
    expect(sent('<form action="/en/search" method="get"></form>')).toBe(true);
    expect(sent('<form action="" method="POST"></form>')).toBe(true);
    expect(sent('<form method="get"></form>')).toBe(true);
  });
});
