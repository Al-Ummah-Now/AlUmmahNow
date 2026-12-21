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

export async function writeFreezeActive(config?: FreezeConfig): Promise<boolean> {
  try {
    const value = await config?.get(WRITE_FREEZE_KEY);
    // Unknown values are treated as on so a malformed flag cannot admit a write.
    return value != null && value !== 'off';
  } catch {
    return true;
  }
}

export async function writeFreezeResponse(request: Request, brand: Brand, config?: FreezeConfig): Promise<Response | undefined> {
  const path = new URL(request.url).pathname;
  const probe = request.method === 'GET' && path === '/public/maintenance';
  const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  const mutatingRead = /\/(callback|oauth-callback|unsubscribe)(?:\/|$)/i.test(path);
  if (!probe && safeMethod && !mutatingRead) return undefined;
  const headers = {'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'};
  const active = await writeFreezeActive(config);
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
