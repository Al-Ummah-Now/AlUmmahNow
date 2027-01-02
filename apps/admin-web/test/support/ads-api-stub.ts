/** The server actions of the Ads pages reach the sign-in and KV: a render needs neither. Import before the components. */
import { stubModule } from './next-navigation-stub';

const none = async () => ({ ok: false as const });
stubModule('../../src/lib/api/ads', new Proxy({ __esModule: true } as Record<string, unknown>, { get: (target, key) => (key in target ? target[key as string] : none) }));
