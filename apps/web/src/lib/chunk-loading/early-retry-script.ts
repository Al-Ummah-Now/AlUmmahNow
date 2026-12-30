/**
 * Runs first in <head>: a script tag of the page's HTML that failed is taken away and asked for again, twice at most.
 *
 * The tag is there before webpack is. When webpack needs that file later it finds the tag, waits for it, and a tag
 * that has already failed never answers: the page kept its loading look for webpack's whole two minutes. Without
 * the tag webpack asks for the file itself (with the retries of retry.ts), and a file webpack does not ask for,
 * such as the app's first script, comes back too. A file webpack got meanwhile is not asked for a third time: webpack
 * takes its own tag away when it is done. Tags webpack made (data-webpack) are its own to handle.
 */
export const EARLY_SCRIPT_RETRY = `(function(){var tries={},got={},waits=[400,1200];document.addEventListener('load',function(e){var s=e.target;if(s&&s.nodeName==='SCRIPT')got[s.getAttribute('src')]=1},true);addEventListener('error',function(e){var s=e.target;if(!s||s.nodeName!=='SCRIPT'||s.hasAttribute('data-webpack'))return;var src=s.getAttribute('src');if(!src||src.indexOf('/_next/static/')<0)return;s.remove();var n=tries[src]||0;if(n>=waits.length)return;tries[src]=n+1;setTimeout(function(){if(got[src])return;for(var i=0,all=document.scripts;i<all.length;i++)if(all[i].getAttribute('src')===src)return;var again=document.createElement('script');again.async=true;if(s.nonce)again.nonce=s.nonce;if(s.crossOrigin)again.crossOrigin=s.crossOrigin;again.setAttribute('src',src);document.head.appendChild(again)},waits[n])},true)})();`;
