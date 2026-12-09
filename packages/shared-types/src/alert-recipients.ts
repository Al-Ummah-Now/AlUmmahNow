/**
 * Alert and contact recipients (#1433): the system addresses each kind of operational mail goes to,
 * edited by super admins on videos admin → Platform settings → Alert recipients. One source: the
 * ERRORS_ALERT_TO / CONTACT_INBOX / ALERT_EMAIL_TO deploy-time vars are gone.
 *
 * Stored in REPORTS_DB site_settings (key ALERT_RECIPIENTS_SETTINGS_KEY), audited in site_settings_log
 * under the same key, and read by admin-api through a short per-isolate cache. admin-api mirrors the
 * `status` list into STATUS_DB status_settings for the status Worker (it has no REPORTS_DB).
 *
 * These are addresses on top of the per-admin choices (Admin notifications, cost alert sign-ups):
 * an admin who opted in still gets their own mail. Nothing here is per person in code.
 */

export const ALERT_RECIPIENT_KINDS = ['errors', 'status', 'cost', 'contact'] as const;
export type AlertRecipientKind = (typeof ALERT_RECIPIENT_KINDS)[number];

export type AlertRecipients = Record<AlertRecipientKind, string[]>;

export const ALERT_RECIPIENTS_SETTINGS_KEY = 'alert-recipients';
/** STATUS_DB status_settings key of the status Worker's copy of the `status` list. */
export const STATUS_ALERT_RECIPIENTS_KEY = 'alert-recipients';
export const ALERT_RECIPIENTS_CACHE_MS = 60_000;

/** The support inbox: what every kind went to before (#1433 default). */
export const SUPPORT_INBOX = 'support@alummahnow.net';

/**
 * Addresses per kind. Errors, status and contact need at least one (somebody must get them); cost
 * alerts may have none, because the admins who signed up for them on Costs already get them.
 */
export const ALERT_RECIPIENT_LIMITS: Record<AlertRecipientKind, { min: number; max: number }> = {
  errors: { min: 1, max: 10 },
  status: { min: 1, max: 10 },
  cost: { min: 0, max: 10 },
  contact: { min: 1, max: 10 },
};

export const DEFAULT_ALERT_RECIPIENTS: Readonly<AlertRecipients> = Object.freeze({
  errors: [SUPPORT_INBOX],
  status: [SUPPORT_INBOX],
  cost: [],
  contact: [SUPPORT_INBOX],
});

const EMAIL = /^([^\s@<>()[\]\\,;:"]+)@([^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,})$/;

/** Direction marks, joiners and other unseen characters (often pasted from an Arabic page): an address has none. */
// eslint-disable-next-line no-control-regex
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

/** No dot at either end of a part, and never two in a row. */
const dotsOk = (part: string) => !part.startsWith('.') && !part.endsWith('.') && !part.includes('..');

/** A plain address: at most 254 characters, a local part of at most 64, no backslash, no unseen characters. */
export function isRecipientAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254 || UNSEEN.test(value)) return false;
  const m = EMAIL.exec(value);
  if (!m) return false;
  const [, local, domain] = m as unknown as [string, string, string];
  return local.length <= 64 && dotsOk(local) && dotsOk(domain);
}

export type AlertRecipientsProblem =
  | { kind: AlertRecipientKind; problem: 'invalid_address'; address: string }
  | { kind: AlertRecipientKind; problem: 'count'; min: number; max: number }
  | { kind: null; problem: 'shape' };

/** Validates a full recipients object (every kind); trims, lower-cases and de-duplicates the addresses. */
export function validateAlertRecipients(input: unknown): { ok: true; value: AlertRecipients } | { ok: false; error: AlertRecipientsProblem } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: { kind: null, problem: 'shape' } };
  const raw = input as Record<string, unknown>;
  for (const k of Object.keys(raw)) if (!(ALERT_RECIPIENT_KINDS as readonly string[]).includes(k)) return { ok: false, error: { kind: null, problem: 'shape' } };
  const out = {} as AlertRecipients;
  for (const kind of ALERT_RECIPIENT_KINDS) {
    const list = raw[kind];
    if (!Array.isArray(list)) return { ok: false, error: { kind: null, problem: 'shape' } };
    const seen: string[] = [];
    for (const item of list) {
      const address = typeof item === 'string' ? item.trim().toLowerCase() : '';
      if (!isRecipientAddress(address)) return { ok: false, error: { kind, problem: 'invalid_address', address: typeof item === 'string' ? item.slice(0, 80) : '' } };
      if (!seen.includes(address)) seen.push(address);
    }
    const { min, max } = ALERT_RECIPIENT_LIMITS[kind];
    if (seen.length < min || seen.length > max) return { ok: false, error: { kind, problem: 'count', min, max } };
    out[kind] = seen;
  }
  return { ok: true, value: out };
}

export function alertRecipientsProblemMessage(error: AlertRecipientsProblem): string {
  if (error.problem === 'shape') return `Send every kind (${ALERT_RECIPIENT_KINDS.join(', ')}) as a list of addresses`;
  if (error.problem === 'invalid_address') return `${error.kind}: "${error.address}" is not an email address`;
  return `${error.kind}: list ${error.min} to ${error.max} addresses`;
}

/** A stored document over the defaults: a kind that is missing or invalid keeps its default. */
export function normaliseAlertRecipients(raw: unknown): AlertRecipients {
  const out: AlertRecipients = { errors: [...DEFAULT_ALERT_RECIPIENTS.errors], status: [...DEFAULT_ALERT_RECIPIENTS.status], cost: [...DEFAULT_ALERT_RECIPIENTS.cost], contact: [...DEFAULT_ALERT_RECIPIENTS.contact] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const kind of ALERT_RECIPIENT_KINDS) {
    const one = validateAlertRecipients({ ...out, [kind]: (raw as Record<string, unknown>)[kind] });
    if (one.ok) out[kind] = one.value[kind];
  }
  return out;
}

export function parseAlertRecipients(json: string | null | undefined): AlertRecipients {
  if (!json) return normaliseAlertRecipients(null);
  try {
    return normaliseAlertRecipients(JSON.parse(json));
  } catch {
    return normaliseAlertRecipients(null);
  }
}
