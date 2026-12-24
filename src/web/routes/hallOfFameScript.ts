import { staticRaw } from '../html.js';

/**
 * The Hall of Fame month page's two copy buttons: a button[data-copy-post]
 * copies the textarea of that id exactly, and the [data-copy-said] line
 * (role=status, so it is read out) says which text it was. A button keeps
 * its words, unlike the kit's Copy button: there are two, and which one was
 * pressed must stay clear. With no clipboard, or a refused write, it says
 * nothing was copied, opens the fold, selects the text to copy by hand and
 * scrolls that line to the top: on a phone the browser would otherwise jump
 * to the text and leave the line above the screen.
 * With scripts off the buttons are hidden (pages.ts) and the fold opens on
 * its own.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const HOF_COPY_SCRIPT = staticRaw`document.querySelectorAll('button[data-copy-post]').forEach(function(b){b.addEventListener('click',function(){var id=b.getAttribute('data-copy-post'),t=document.getElementById(id),s=document.querySelector('[data-copy-said]');if(!t||!s){return;}s.textContent='';function failed(){var d=t.closest('details');if(d){d.open=true;}t.focus({preventScroll:true});t.select();s.textContent='Nothing was copied. The text is open and selected below: copy it by hand.';s.scrollIntoView({block:'start'});}try{navigator.clipboard.writeText(t.value).then(function(){s.textContent=id==='hof-post'?'Copied the post as plain text.':'Copied the post with mentions.';},failed);}catch(x){failed();}});});`;
