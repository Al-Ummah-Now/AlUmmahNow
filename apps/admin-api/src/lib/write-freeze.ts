import { brandText, type Brand } from '@al-ummah/tenancy';
import { apiErrorBody } from '@al-ummah/shared-types';

// The migration runner sets this key in the existing APP_CONFIG namespace.
export const WRITE_FREEZE_KEY = 'maintenance:write-freeze';
const WRITE_FREEZE_MESSAGE = {
  en: '{brand} is undergoing maintenance. You can still browse. Please try again shortly.',
  ar: 'تجري أعمال صيانة {lBrand}. يمكنك متابعة التصفح، ويرجى إعادة المحاولة بعد قليل.',
};

const writeFreezeMessage = (brand: Brand) => ({ en: brandText(WRITE_FREEZE_MESSAGE.en, brand, 'en'), ar: brandText(WRITE_FREEZE_MESSAGE.ar, brand, 'ar') });

export interface FreezeConfig {
  get(key: string): Promise<string | null>;
}

/**
 * The freeze keeps POST /internal/errors open so it can report dead-letter backlogs. Once those are in, it writes
 * 'sealed' (still "on" for every write check). Error ingest then closes too, so nothing new reaches the errors queue
 * after its last drain: a report accepted then would stay in the source account's paused queue.
 * A failed read keeps ingest open. Error reports are not user writes.
 */
export async function errorIngestSealed(config?: FreezeConfig): Promise<boolean> {
  try {
    return (await config?.get(WRITE_FREEZE_KEY)) === 'sealed';
  } catch {
    return false;
  }
}

export async function writeFreezeResponse(request: Request, brand: Brand, config?: FreezeConfig): Promise<Response | undefined> {
  const path = new URL(request.url).pathname;
  const probe = request.method === 'GET' && path === '/public/maintenance';
  const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  // These case detail and download routes must record access before returning.
  const auditedRead = /^\/api\/csam\/(?:email-check|report-evidence\/[^/]+\/[^/]+|[^/]+\/files\/[^/]+|(?!(?:settings|log)(?:\/|$))[^/]+)\/?$/i.test(path);
  const mutatingRead = auditedRead || /\/(callback|unsubscribe)(?:\/|$)/i.test(path);
  if (!probe && safeMethod && !mutatingRead) return undefined;
  const headers = {'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'};
  let active: boolean;
  try {
    const value = await config?.get(WRITE_FREEZE_KEY);
    // Unknown values are treated as on so a malformed flag cannot admit a write.
    active = value != null && value !== 'off';
  } catch {
    active = true;
  }
  if (probe) return Response.json({active, messages: writeFreezeMessage(brand)}, {headers});
  if (active) {
    const locale = request.headers.get('X-App-Locale') ?? request.headers.get('Accept-Language') ?? '';
    const messages = writeFreezeMessage(brand);
    const message = messages[locale.toLowerCase().startsWith('ar') ? 'ar' : 'en'];
    return Response.json(apiErrorBody('maintenance', {
      error: message, message, messages,
    }), {status: 503, headers: {...headers, 'Retry-After': '120', 'X-Error-Expected': 'maintenance'}});
  }
  return undefined;
}
