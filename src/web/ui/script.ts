import { staticRaw } from '../html.js';

/**
 * The UI kit's one script: fixed text, no ids, no data. dashboardPage emits
 * it once per page, with the page nonce; a second copy does nothing
 * (window.__uiKit). Five parts:
 *
 * Copy (copyButton): a button[data-copy] copies a textarea. With a value,
 * the textarea of that literal id (the Hall of Fame posts); empty, the
 * textarea inside its [data-copy-box], found by position, so no id is ever
 * interpolated. With data-then-submit it submits its form only after the
 * copy succeeded (Copy warning, then status warning_copied), disabling the
 * button first; such a click never submits natively, and clicks while a
 * write is pending are ignored, so a double click sends once. With no
 * clipboard, or a refused write, it says to copy by hand and submits
 * nothing. Each button keeps its first label: closing its dialog puts it
 * back (and re-enables it) and voids a write still pending, so a dialog
 * closed (Esc) while the clipboard answers never submits afterwards: the
 * reset bumps the button's token and the continuation checks it.
 *
 * Modal (modal, confirmModal): each details[data-modal] is the no-JavaScript
 * form (the summary opens the panel in place). With <dialog> support, the
 * summary becomes a real button (same class, text, hover title and
 * aria-label, with aria-haspopup) and the dialog moves out to sit beside
 * it; the details is removed. A details rendered open (the page a failed
 * submit lands back on) has its dialog opened at once. The button opens the
 * dialog with showModal (top layer: the page never reflows). Esc or a [data-modal-close] button closes it; so does a
 * click on the backdrop, but only when the press began there and was
 * released there too (a text selection dragged out of the dialog, or a press
 * on the backdrop let go inside the box, does not count) and never for a
 * dialog holding a textarea or an input[data-keep-typed] (typed text is never
 * lost to a stray click). A page script that puts new modals on the page has
 * them made into dialogs with window.__uiKitModals(root).
 * Closing puts focus back on the button. A form[data-modal-reset]
 * (formModal) shows what is stored each time the button is pressed: a choice
 * that was cancelled is gone, and after a refused submit the fields in its
 * template[data-modal-stored] replace the refused ones. The dialog is labelled by its
 * [data-modal-title] heading through a numbered id this script assigns
 * (ui-modal-N-title), as ids are never taken from data.
 *
 * Nav accordion (accordionNav): in each [data-accordion], opening one
 * details[data-nav-group] closes the others, and Esc inside an open group
 * closes it and focuses its summary. Without JavaScript each group still
 * opens and closes on its own. In the phone's bottom bar (nav.sections) the
 * open list covers the page, so it also closes when focus moves out of it,
 * and on Esc from any button of the bar or when nothing has focus (a tap on
 * the list's heading leaves it nowhere); focus then stays where it is.
 *
 * Keep place (the no-show workspace): a form sent from a
 * [data-keep-place="<row>"] card (Copy warning's scripted submit too), or a
 * click on an a[data-keep-place-link] in one, saves {path, row, the card's
 * top on screen, time} in sessionStorage. On the next page: when its hash
 * is #acted, the saved place is for this path and for the #acted card's
 * row, and is under ten minutes old, the card is scrolled back to that
 * height at DOMContentLoaded and again at load if the browser's own
 * fragment scroll moved it since, unless the reader has scrolled, pressed,
 * touched or typed in between. The #acted heading takes focus without
 * scrolling, unless something else already has it. A page with
 * [data-keep-place-for="<row>"] (the Record suspension confirm page) keeps
 * that row's place and restarts its ten minutes; any other page drops it.
 * Storage that throws (private mode) only turns the restore off.
 *
 * Back/forward cache: a page restored after a copy-then-submit (pageshow
 * with persisted) closes its open dialogs and re-enables every copy button.
 * It also closes the bottom bar's open list, which the page was left through.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const KIT_SCRIPT = staticRaw`(function(){if(window.__uiKit){return;}window.__uiKit=1;var resets=[];var KP='ui-keep-place',ROW=/^[0-9]{1,10}$/;function keep(el){var c=el&&el.closest?el.closest('[data-keep-place]'):null,r=c?c.getAttribute('data-keep-place'):null;if(!c||!ROW.test(r||'')){return;}try{window.sessionStorage.setItem(KP,JSON.stringify({p:window.location.pathname,r:r,t:Math.round(c.getBoundingClientRect().top),at:Date.now()}));}catch(x){}}document.addEventListener('submit',function(e){keep(e.target);},true);document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('a[data-keep-place-link]'):null;if(a){keep(a);}},true);document.querySelectorAll('button[data-copy]').forEach(function(b){var busy=false,token=0,label=b.textContent;b._kitReset=function(){token+=1;busy=false;b.disabled=false;b.textContent=label;};resets.push(b._kitReset);b.addEventListener('click',function(e){var submit=b.hasAttribute('data-then-submit')?b.form:null;if(submit){e.preventDefault();}var id=b.getAttribute('data-copy');var box=id?null:b.closest('[data-copy-box]');var t=id?document.getElementById(id):box?box.querySelector('textarea'):null;if(busy||!t){return;}t.select();if(!navigator.clipboard){b.textContent='Select the text and copy it';return;}busy=true;var mine=token;navigator.clipboard.writeText(t.value).then(function(){if(mine!==token){return;}if(submit){b.disabled=true;keep(submit);submit.submit();}else{busy=false;b.textContent='Copied';}},function(){if(mine!==token){return;}busy=false;b.textContent='Select the text and copy it';});});});var n=0;var modals=function(root){root.querySelectorAll('details[data-modal]').forEach(function(d){var s=d.querySelector('summary'),g=d.querySelector('dialog'),h=g?g.querySelector('[data-modal-title]'):null,p=d.parentNode;if(!s||!g||!h||!p||typeof g.showModal!=='function'){return;}n+=1;h.id='ui-modal-'+n+'-title';g.setAttribute('aria-labelledby',h.id);var b=document.createElement('button');b.type='button';b.className=s.className;b.textContent=s.textContent.trim();b.setAttribute('aria-haspopup','dialog');if(s.title){b.title=s.title;}var an=s.getAttribute('aria-label');if(an){b.setAttribute('aria-label',an);}var startOpen=d.open===true;p.insertBefore(b,d);p.insertBefore(g,d);p.removeChild(d);var typed=!!(g.querySelector('textarea')||g.querySelector('[data-keep-typed]')),downOnBackdrop=false,upOnBackdrop=false;b.addEventListener('click',function(){if(g.open){return;}var f=g.querySelector('form[data-modal-reset]');if(f){var m=f.querySelector('template[data-modal-stored]');if(m){m.parentNode.replaceChildren(m.content);}f.reset();}g.showModal();});g.addEventListener('close',function(){g.querySelectorAll('button[data-copy]').forEach(function(c){if(c._kitReset){c._kitReset();}});b.focus();});g.querySelectorAll('[data-modal-close]').forEach(function(c){c.addEventListener('click',function(){g.close();});});g.addEventListener('pointerdown',function(e){downOnBackdrop=e.target===g;upOnBackdrop=false;});g.addEventListener('pointerup',function(e){upOnBackdrop=e.target===g;});g.addEventListener('click',function(e){var close=!typed&&downOnBackdrop&&upOnBackdrop&&e.target===g;downOnBackdrop=false;upOnBackdrop=false;if(close){g.close();}});if(startOpen){g.showModal();}});};window.__uiKitModals=modals;modals(document);document.querySelectorAll('[data-accordion]').forEach(function(a){var gs=a.querySelectorAll('details[data-nav-group]');gs.forEach(function(d){d.addEventListener('toggle',function(){if(!d.open){return;}gs.forEach(function(o){if(o!==d&&o.open){o.open=false;}});});d.addEventListener('keydown',function(e){if(e.key!=='Escape'||!d.open){return;}d.open=false;var s=d.querySelector('summary');if(s){s.focus();}});});});document.querySelectorAll('nav.sections').forEach(function(a){var gs=a.querySelectorAll('details[data-nav-group]');gs.forEach(function(d){d.addEventListener('focusout',function(e){if(e.relatedTarget&&!d.contains(e.relatedTarget)){d.open=false;}});});document.addEventListener('keydown',function(e){if(e.key!=='Escape'||(e.target!==document.body&&!a.contains(e.target))){return;}gs.forEach(function(d){d.open=false;});});});var saved=null,now=Date.now();try{saved=JSON.parse(window.sessionStorage.getItem(KP)||'null');}catch(x){saved=null;}var ok=!!saved&&typeof saved.p==='string'&&typeof saved.t==='number'&&typeof saved.at==='number'&&ROW.test(String(saved.r))&&now-saved.at>=0&&now-saved.at<600000;var t=window.location&&window.location.hash==='#acted'?document.getElementById('acted'):null,c=t?t.closest('[data-keep-place]'):null;var use=ok&&!!c&&saved.p===window.location.pathname&&saved.r===c.getAttribute('data-keep-place');try{if(ok&&!use&&document.querySelector('[data-keep-place-for="'+saved.r+'"]')){saved.at=now;window.sessionStorage.setItem(KP,JSON.stringify(saved));}else{window.sessionStorage.removeItem(KP);}}catch(x){}if(t){var moved=false;['wheel','touchstart','keydown','pointerdown'].forEach(function(n){window.addEventListener(n,function(){moved=true;},{passive:true,once:true});});var place=function(){if(!use||moved){return;}var d=c.getBoundingClientRect().top-saved.t;if(d>=1||d<=-1){window.scrollBy(0,d);}};var first=function(){place();var a=document.activeElement;if(!a||a===document.body){t.focus({preventScroll:true});}};if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',first);}else{first();}if(document.readyState!=='complete'){window.addEventListener('load',place);}}window.addEventListener('pageshow',function(e){if(!e.persisted){return;}document.querySelectorAll('dialog[open]').forEach(function(g){g.close();});document.querySelectorAll('nav.sections details[open]').forEach(function(d){d.open=false;});resets.forEach(function(r){r();});});})();`;
