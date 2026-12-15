/**
 * Signed out, before the page paints (wiki AUN-VIEWER-BLOCKS): a device whose blocks are in localStorage but
 * not in the `aun_vb` cookie (blocked before the cookie existed, or the cookie was cleared) was rendered by the
 * server without its list. This inline script, first in <head>, writes the cookie from localStorage, hides
 * the page and reloads it once, so the server renders it without what was blocked and nothing blocked paints.
 * The cookie it writes uses plain ids (`c<id>` / `u<id>`), which the codec reads; the provider rewrites it
 * packed on mount. One reload at most: the next load has the cookie.
 */
import { GUEST_STORAGE_KEY } from './store';
import { BLOCKS_COOKIE_MAX_AGE, GUEST_BLOCKS_COOKIE, MAX_GUEST_BLOCKS } from './cookie';

export const GUEST_BLOCKS_SYNC_SCRIPT = `(function(){try{
if(document.cookie.split('; ').some(function(c){return c.indexOf(${JSON.stringify(GUEST_BLOCKS_COOKIE + '=')})===0}))return;
var raw=localStorage.getItem(${JSON.stringify(GUEST_STORAGE_KEY)});if(!raw)return;
var list=JSON.parse(raw);if(!Array.isArray(list))return;
var out=[],seen={};
for(var i=0;i<list.length&&out.length<${MAX_GUEST_BLOCKS};i++){var e=list[i];
if(!e||(e.kind!=='channel'&&e.kind!=='user')||typeof e.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(e.id))continue;
var t=(e.kind==='channel'?'c':'u')+e.id;if(seen[t])continue;seen[t]=1;out.push(t)}
if(!out.length)return;
document.cookie=${JSON.stringify(GUEST_BLOCKS_COOKIE + '=')}+out.join('.')+'; Path=/; Max-Age=${BLOCKS_COOKIE_MAX_AGE}; SameSite=Lax'+(location.protocol==='https:'?'; Secure':'');
if(document.cookie.indexOf(${JSON.stringify(GUEST_BLOCKS_COOKIE + '=')})<0)return;
document.documentElement.style.visibility='hidden';location.reload()}catch(_){}})();`;
