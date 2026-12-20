/** The admin site's web app manifest (served at /site.webmanifest, app/site.webmanifest/route.ts) in the request's brand. */
import { brandName, type Brand } from '@al-ummah/tenancy';

export function webManifest(brand: Brand): string {
  const manifest = {
    name: `${brandName(brand, 'en')} Videos Admin`,
    short_name: 'Videos Admin',
    start_url: '/',
    display: 'standalone',
    background_color: '#09273a',
    theme_color: '#09273a',
    icons: [
      { src: brand.icons.icon192, sizes: '192x192', type: 'image/png' },
      { src: brand.icons.icon512, sizes: '512x512', type: 'image/png' },
    ],
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
