/**
 * A form sent before the page has hydrated never puts what was typed into the address.
 *
 * A form without an address of its own is answered by React alone (onSubmit). Sent before React
 * listens, the browser would do its default: reload the page with every field in the address, where it
 * stays in the history and in logs, and the form is lost. This listener, inline in <head> of every page,
 * stops that default for every such form, before and after hydration (React's handler still runs, and
 * stops it as well). The text stays in the form (keep-typed-before-hydration.ts); it is not sent later
 * by itself, the person presses Send again.
 *
 * Left alone: a form that says where or how it goes (action or method: searches, sign-in, sign-out).
 * A form with typed text must therefore not have method="get"; web's
 * src/lib/forms/__tests__/forms-before-hydration.test.ts checks every form of both apps.
 *
 * One file, the same in apps/web and apps/admin-web (admin-web's test/keep-typed-twin.test.ts).
 */
export const SUBMIT_GUARD_SCRIPT = `document.addEventListener('submit',function(e){var f=e.target,s=e.submitter;if(!f||f.hasAttribute('action')||f.hasAttribute('method')||(s&&s.hasAttribute('formaction')))return;e.preventDefault()},true);`;
