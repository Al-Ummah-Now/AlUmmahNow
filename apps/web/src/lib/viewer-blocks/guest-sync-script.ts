/**
 * Signed out, before the page paints (wiki AUN-VIEWER-BLOCKS). The server renders a signed-out page from the
 * `aun_vb` cookie; the list itself is in localStorage. When they are out of step the server rendered without
 * (part of) the list, so this inline script, first in <head>, writes the cookie from localStorage, hides the
 * page and reloads it once, and the server renders it without what was blocked: nothing blocked paints.
 *
 * It reloads only when localStorage has blocks AND the cookie is missing or stale. Stale: it differs from
 * the value the site last wrote (GUEST_COOKIE_MIRROR_KEY; expired, cleared or changed outside the site). A
 * visitor with no blocks never reloads, nor does one whose cookie is in step. A cookie from before the mirror
 * existed is taken as in step (the provider rewrites both on mount). One reload at most: the script records
 * what it wrote before reloading, so the next load is in step; when cookies or storage are blocked it stops
 * before reloading. The cookie it writes uses plain ids (`c<id>` / `u<id>`), which the codec reads; the
 * provider rewrites it packed on mount.
 */
import { GUEST_STORAGE_KEY } from './store';
import { BLOCKS_COOKIE_MAX_AGE, GUEST_BLOCKS_COOKIE, GUEST_COOKIE_MIRROR_KEY, MAX_GUEST_BLOCKS } from './cookie';

const C = JSON.stringify(GUEST_BLOCKS_COOKIE + '=');
const M = JSON.stringify(GUEST_COOKIE_MIRROR_KEY);

export const GUEST_BLOCKS_SYNC_SCRIPT = `(function(){try{
var raw=localStorage.getItem(${JSON.stringify(GUEST_STORAGE_KEY)});if(!raw)return;
var list=JSON.parse(raw);if(!Array.isArray(list))return;
var out=[],seen={};
for(var i=0;i<list.length&&out.length<${MAX_GUEST_BLOCKS};i++){var e=list[i];
if(!e||(e.kind!=='channel'&&e.kind!=='user')||typeof e.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(e.id))continue;
var t=(e.kind==='channel'?'c':'u')+e.id;if(seen[t])continue;seen[t]=1;out.push(t)}
if(!out.length)return;
var cur=null,cs=document.cookie.split('; ');for(var j=0;j<cs.length;j++)if(cs[j].indexOf(${C})===0)cur=cs[j].slice(${C}.length);
var mirror=localStorage.getItem(${M});
if(cur&&mirror===null){localStorage.setItem(${M},cur);return}
if(cur&&cur===mirror)return;
var v=out.join('.');
document.cookie=${C}+v+'; Path=/; Max-Age=${BLOCKS_COOKIE_MAX_AGE}; SameSite=Lax'+(location.protocol==='https:'?'; Secure':'');
if(document.cookie.indexOf(${C}+v)<0)return;
localStorage.setItem(${M},v);
document.documentElement.style.visibility='hidden';location.reload()}catch(_){}})();`;
