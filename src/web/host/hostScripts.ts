import { staticRaw } from '../html.js';
import { KIT_SCRIPT } from '../ui/script.js';

/**
 * The calendar's day popovers. Each day is a <details> that already opens
 * with a click, a tap, Enter or Space; this adds, when it runs:
 *   - mouse hover opens a day, and leaving it closes it again; a click
 *     toggles it as usual (so one click closes a day opened by hover);
 *   - one day open at a time;
 *   - Escape closes it (focus goes back to its summary if it was inside);
 *   - a press outside it, or focus moving out of it, closes it;
 *   - the panel is placed next to its day, fixed and inside the viewport,
 *     so the calendar's scroll box never clips it; it closes once its day
 *     scrolls out of view, rather than floating over other content.
 * Without it, a panel opens inline inside its cell.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const CALENDAR_SCRIPT = staticRaw`(function(){var grid=document.querySelector('table.cal-grid');if(!grid){return;}grid.classList.add('cal-js');var box=grid.closest('.table-scroll')||grid;var pops=Array.prototype.slice.call(grid.querySelectorAll('details.cal-pop'));function place(d){var s=d.querySelector('summary'),p=d.querySelector('.cal-panel');if(!s||!p){return;}var r=s.getBoundingClientRect(),b=box.getBoundingClientRect(),vw=document.documentElement.clientWidth,vh=window.innerHeight;if(r.bottom<Math.max(0,b.top)||r.top>Math.min(vh,b.bottom)||r.right<Math.max(0,b.left)||r.left>Math.min(vw,b.right)){d.open=false;return;}var w=p.offsetWidth,h=p.offsetHeight;var left=Math.max(16,Math.min(r.left,vw-w-16));var top=r.bottom+4;if(top+h>vh-8&&r.top-h-4>8){top=r.top-h-4;}p.style.left=left+'px';p.style.top=Math.max(8,top)+'px';}function closeAll(except){pops.forEach(function(d){if(d!==except&&d.open){d.open=false;}});}pops.forEach(function(d){var s=d.querySelector('summary');var hovered=false,timer=null;d.addEventListener('toggle',function(){if(d.open){closeAll(d);place(d);}else{hovered=false;}});d.addEventListener('pointerenter',function(e){if(e.pointerType!=='mouse'){return;}clearTimeout(timer);if(!d.open){hovered=true;closeAll(d);d.open=true;place(d);}});d.addEventListener('pointerleave',function(e){if(e.pointerType!=='mouse'||!hovered){return;}clearTimeout(timer);timer=setTimeout(function(){if(hovered){d.open=false;}},250);});d.addEventListener('focusout',function(e){if(d.open&&e.relatedTarget&&!d.contains(e.relatedTarget)){d.open=false;}});});document.addEventListener('keydown',function(e){if(e.key!=='Escape'){return;}pops.forEach(function(d){if(d.open){var inside=d.contains(document.activeElement);d.open=false;var s=d.querySelector('summary');if(inside&&s){s.focus();}}});});document.addEventListener('pointerdown',function(e){var inside=pops.some(function(d){return d.open&&d.contains(e.target);});if(!inside){closeAll(null);}});var frame=0;function replace(){if(frame){return;}frame=requestAnimationFrame(function(){frame=0;pops.forEach(function(d){if(d.open){place(d);}});});}window.addEventListener('resize',replace);window.addEventListener('scroll',replace,true);})();`;

/**
 * The calendar's Tiles/List choice, remembered on this device. The view is
 * a query parameter (?view=), so every calendar link works without script
 * and keeps it; this only carries it across visits, on every signed-in
 * host page (hostLayout):
 *   - a click on a Layout link ([data-cal-views] a, any mouse button)
 *     stores its view (localStorage, key host-calendar-view); not the
 *     right button (a context menu, e.g. to copy the link). Only a click:
 *     an old ?view=tiles link or Back never overwrites the choice;
 *   - links to the bare calendar (/host/calendar with no query: the nav
 *     tab, Home's "Open the calendar") get ?view=<stored>, so they open
 *     the stored view directly: no reload, no flash. Their hash is kept;
 *     links with any other query, and in-page links (an href that is
 *     only a #fragment, like the skip link, even on the bare calendar
 *     page itself), are left alone. A bare /host/calendar
 *     typed by hand shows the default (Tiles);
 *   - a page restored from the back/forward cache rewrites them again
 *     (pageshow), since the choice may have changed meanwhile;
 *   - storage that is missing or throws (private windows, blocked site
 *     data) changes nothing; re-entry guard (window.__hostCalendarView).
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const CALENDAR_VIEW_SCRIPT = staticRaw`(function(){if(window.__hostCalendarView){return;}window.__hostCalendarView=1;var KEY='host-calendar-view',PATH='/host/calendar';function ok(v){return v==='list'||v==='tiles';}function read(){try{var v=localStorage.getItem(KEY);return ok(v)?v:null;}catch(e){return null;}}function rewrite(){var v=read();if(!v){return;}Array.prototype.slice.call(document.querySelectorAll('a[href]')).forEach(function(a){var raw=a.getAttribute('href');if(!raw||raw.charAt(0)==='#'){return;}var u;try{u=new URL(raw,location.href);}catch(e){return;}if(u.origin!==location.origin||u.pathname!==PATH){return;}if(u.search!==''&&!a.hasAttribute('data-cal-bare')){return;}a.setAttribute('data-cal-bare','');u.search='';u.searchParams.set('view',v);a.setAttribute('href',u.pathname+u.search+u.hash);});}function remember(e){if(e.button===2){return;}var a=e.target&&e.target.closest?e.target.closest('[data-cal-views] a'):null;if(!a){return;}var v;try{v=new URL(a.href,location.href).searchParams.get('view');}catch(err){return;}if(ok(v)){try{localStorage.setItem(KEY,v);}catch(err){}}}document.addEventListener('click',remember);document.addEventListener('auxclick',remember);rewrite();window.addEventListener('pageshow',function(e){if(e.persisted){rewrite();}});})();`;

/**
 * The history heat map's tooltips. Each day with events is already a link
 * to the day filter, labelled with its events; this shows the same lines
 * in a tooltip, and removes the native SVG titles so only one shows:
 *   - mouse: on hover;
 *   - keyboard: on focus (Enter follows the link);
 *   - touch: the first tap shows it, the next tap on that day follows it.
 * Escape, leaving or a tap elsewhere hides it; scrolling moves it along.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const HISTORY_SCRIPT = staticRaw`(function(){var svg=document.querySelector('svg.heat');if(!svg){return;}var links=Array.prototype.slice.call(svg.querySelectorAll('a.hm-link'));if(!links.length){return;}var tip=document.createElement('div');tip.className='hm-tip';tip.setAttribute('role','tooltip');tip.hidden=true;document.body.appendChild(tip);var shownFor=null,shownTouch=false,lastPointer='mouse';function show(a,touch){shownTouch=touch;var lines=(a.getAttribute('data-tip')||'').split('\\n');if(touch){lines.push('Tap again to list them below');}tip.textContent='';lines.forEach(function(text,i){var line=document.createElement(i===0?'strong':'span');line.textContent=text;tip.appendChild(line);});tip.hidden=false;var r=a.getBoundingClientRect(),vw=document.documentElement.clientWidth,w=tip.offsetWidth,h=tip.offsetHeight;var left=Math.max(8,Math.min(r.left+r.width/2-w/2,vw-w-8));var top=r.top-h-6;if(top<8){top=r.bottom+6;}tip.style.left=left+'px';tip.style.top=top+'px';shownFor=a;}function hide(){tip.hidden=true;shownFor=null;}links.forEach(function(a){Array.prototype.slice.call(a.querySelectorAll('title')).forEach(function(t){t.parentNode.removeChild(t);});a.addEventListener('pointerenter',function(e){if(e.pointerType==='mouse'){show(a,false);}});a.addEventListener('pointerleave',function(e){if(e.pointerType==='mouse'&&shownFor===a){hide();}});a.addEventListener('focus',function(){if(lastPointer!=='touch'){show(a,false);}});a.addEventListener('blur',function(){if(shownFor===a){hide();}});a.addEventListener('click',function(e){if(e.detail!==0&&lastPointer==='touch'&&shownFor!==a){e.preventDefault();show(a,true);}});});document.addEventListener('keydown',function(e){if(e.key==='Escape'){hide();}});document.addEventListener('pointerdown',function(e){lastPointer=e.pointerType;if(shownFor&&!shownFor.contains(e.target)){hide();}},true);document.addEventListener('keydown',function(e){if(e.key==='Tab'){lastPointer='keyboard';}},true);window.addEventListener('scroll',function(){if(shownFor){show(shownFor,shownTouch);}},true);})();`;

/**
 * The history timeline (Past events). Without it, the list is whole years
 * from the server, an "Older events" link opens the next chunk
 * (?before=YYYY), and the year rail's links jump to a loaded year (#y2026)
 * or open the list from an older one. When it runs (fetch and DOMParser):
 *   - the Older link loads its chunk in place: the same page is fetched
 *     (same origin; the host CSP's connect-src 'self'), its year sections
 *     and next Older link are moved in, and the rail's links to them become
 *     in-page links; an IntersectionObserver does that as the reader nears
 *     the end, 600px early (infinite scroll). One load at a time: a second
 *     click, or the observer and a click together, share the one fetch;
 *   - a response that is not this page (a sign-in redirect after the
 *     session expired, or any page without the timeline) follows the link
 *     natively instead; a network or HTTP failure puts the link back and
 *     says so in a status line;
 *   - focus on the Older link moves to the first loaded year's heading, so
 *     keyboard users never lose their place when the link is replaced;
 *   - a rail year scrolls to its section, loading the chunks before it
 *     first (waiting for a load already under way), and focuses its
 *     heading; when it cannot be loaded here it follows the rail link;
 *   - while scrolling, the rail marks the year being read
 *     (aria-current="location") and keeps it in view (the strip on phones,
 *     the column on desktop); once the reader scrolls, the address
 *     becomes ?before= for that year (history.replaceState), so Back from
 *     an event or a reload reopens the list where the reader was. Not
 *     before: a page opened at ?before=2020#y2019 keeps its fragment, so
 *     the browser can still scroll to it;
 *   - re-entry guard (window.__hostTimeline), and a page restored from the
 *     back/forward cache puts a half-finished load back (pageshow).
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const TIMELINE_SCRIPT = staticRaw`(function(){if(window.__hostTimeline)return;window.__hostTimeline=1;var tl=document.querySelector("[data-timeline]");if(!tl||typeof window.fetch!="function"||typeof window.DOMParser!="function")return;var rail=document.querySelector("[data-year-rail]"),status=tl.querySelector("[data-timeline-status]"),pending=null,token=0,label=null,observer=null;function moreBox(){return tl.querySelector("[data-timeline-more]")}function moreLink(){var p=moreBox();return p?p.querySelector("a"):null}function section(year){return tl.querySelector('section.tl-year[data-year="'+year+'"]')}function say(text){status&&(status.textContent=text)}function plain(e){return e.button===0&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey}function reset(){token+=1,pending=null;var a=moreLink();a&&(a.removeAttribute("aria-disabled"),label!==null&&(a.textContent=label)),label=null}function watch(){if(observer){observer.disconnect();var p=moreBox();p&&observer.observe(p)}}function focusHeading(s){var h=s.querySelector(".tl-year-head");h&&(h.setAttribute("tabindex","-1"),h.focus({preventScroll:!0}))}function load(){if(pending)return pending;var a=moreLink();if(!a)return Promise.resolve(!1);var mine=token,href=a.href;return label=a.textContent,a.setAttribute("aria-disabled","true"),a.textContent="Loading older events",pending=fetch(href,{credentials:"same-origin",headers:{Accept:"text/html"}}).then(function(r){if(!r.ok)throw new Error("status");var to=new URL(r.url||href,location.href);if(to.origin!==location.origin||to.pathname!==location.pathname)throw{navigate:!0};return r.text()}).then(function(text){if(mine!==token)return!1;var doc=new DOMParser().parseFromString(text,"text/html"),from=doc.querySelector("[data-timeline]");if(!from)throw{navigate:!0};var p=moreBox(),hadFocus=!!p&&p.contains(document.activeElement),added=[];Array.prototype.slice.call(from.querySelectorAll("section.tl-year")).forEach(function(s){var y=s.getAttribute("data-year");if(!(!y||section(y))&&(tl.insertBefore(document.importNode(s,!0),p),added.push(y),rail)){var link=rail.querySelector('a[data-year="'+y+'"]');link&&link.setAttribute("href","#y"+y)}});var next=from.querySelector("[data-timeline-more]");if(next?p.parentNode.replaceChild(document.importNode(next,!0),p):p.parentNode.removeChild(p),pending=null,label=null,say(added.length?"Loaded "+added.join(", ")+".":""),hadFocus){var first=added.length?section(added[0]):null;first?focusHeading(first):moreLink()&&moreLink().focus({preventScroll:!0})}return watch(),mark(),!0}).catch(function(err){return mine!==token?!1:err&&err.navigate?(location.assign(href),!1):(reset(),say("Older events could not be loaded. Try the button again."),!1)}),pending}function jump(year,fallback){var s=section(year);if(s){s.scrollIntoView({block:"start"}),focusHeading(s),mark();return}if(!pending&&!moreLink()){location.assign(fallback);return}load().then(function(ok){ok||section(year)?jump(year,fallback):pending||location.assign(fallback)})}tl.addEventListener("click",function(e){var a=e.target.closest?e.target.closest("[data-timeline-more] a"):null;!a||!plain(e)||(e.preventDefault(),load())});var links=rail?Array.prototype.slice.call(rail.querySelectorAll("a[data-year]")):[];links.forEach(function(a){a.addEventListener("click",function(e){plain(e)&&(e.preventDefault(),jump(a.getAttribute("data-year"),a.href))})});var current=null,newest=links.length?links[0].getAttribute("data-year"):null;function remember(year){if(!(!window.history||typeof history.replaceState!="function")){var u=new URL(location.href);if(year===newest?u.searchParams.delete("before"):u.searchParams.set("before",String(Number(year)+1)),u.hash="",u.href!==location.href)try{history.replaceState(history.state,"",u.href)}catch{}}}function centre(box,a,across){var b=box.getBoundingClientRect(),r=a.getBoundingClientRect();across&&box.scrollWidth>box.clientWidth&&(box.scrollLeft+=r.left-b.left-(b.width-r.width)/2),!across&&box.scrollHeight>box.clientHeight&&(box.scrollTop+=r.top-b.top-(b.height-r.height)/2)}function mark(save){if(links.length){for(var secs=tl.querySelectorAll("section.tl-year"),at=null,i=0;i<secs.length&&(secs[i].getBoundingClientRect().top<=96||at===null);i+=1)at=secs[i].getAttribute("data-year");at!==null&&(save&&remember(at),at!==current&&(current=at,links.forEach(function(a){if(a.getAttribute("data-year")===at){a.setAttribute("aria-current","location");var ol=a.parentNode&&a.parentNode.parentNode;ol&&centre(ol,a,!0),centre(rail,a,!1)}else a.removeAttribute("aria-current")})))}}var frame=0;window.addEventListener("scroll",function(){frame||(frame=requestAnimationFrame(function(){frame=0,mark(!0)}))},{passive:!0}),typeof IntersectionObserver=="function"&&(observer=new IntersectionObserver(function(entries){entries.forEach(function(en){en.isIntersecting&&load()})},{rootMargin:"0px 0px 600px 0px"}),watch()),window.addEventListener("pageshow",function(e){e.persisted&&(reset(),say(""),current=null,mark())}),mark()})();`;

/**
 * The set-fee page's "What attendees see": the amount, what it covers and
 * the ticked ways to pay follow the form as it is typed. Text only
 * (textContent), and an amount that is not a number of dollars leaves the
 * last good one. Without it the preview shows the saved values. No
 * backslash in it: the template would cook it away.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const FEE_PREVIEW_SCRIPT = staticRaw`(function(){var f=document.querySelector('form[data-fee-form]'),p=document.querySelector('[data-fee-preview]');if(!f||!p){return;}var M=['venmo','paypal','zelle','cashapp'];function q(s){return p.querySelector(s);}function draw(){var a=f.elements.amount.value.trim().replace(/^[$]/,''),n=q('[data-preview-amount]');if(n&&/^[0-9]{1,3}([.][0-9]{1,2})?$/.test(a)){var parts=a.split('.');n.textContent='$'+String(Number(parts[0]))+(parts[1]&&Number(parts[1])>0?'.'+(parts[1]+'0').slice(0,2):'');}var c=q('[data-preview-covers]');if(c){c.textContent=f.elements.covers.value.trim();}var first=null;M.forEach(function(m){var box=f.elements[m+'_on'],on=!!box&&box.checked,pill=q('[data-preview-method="'+m+'"]');if(pill){pill.hidden=!on;}if(on&&!first){first=m;}});var row=q('[data-preview-handle]');if(row){row.hidden=!first;if(first){var b=f.querySelector('[data-method-name="'+first+'"]');q('[data-preview-handle-name]').textContent=b?b.textContent:'';q('[data-preview-handle-value]').textContent=f.elements[first].value.trim();}}}f.addEventListener('input',draw);f.addEventListener('change',draw);})();`;

/**
 * The paid list (paidListPage.ts): its presses, on the row and behind the
 * name, without a page load. Each is an ordinary form that works alone;
 * this, when it runs:
 *   - sends the press in the background (Accept: application/json). Only the
 *     pressed button waits, saying Saving; a second press on it does nothing.
 *     Presses are sent one at a time, in order, so an answer is never older
 *     than the list on the screen;
 *   - puts the list in the answer ({ ok, message, undo, list }) in place of
 *     the old one. A press that worked first turns its row green where it
 *     is, for a third of a second, then the rows slide to where they belong.
 *     With reduced motion the list just changes. While the row glows, and
 *     for 0.7 seconds more, presses on it do nothing: its button has turned
 *     into Undo under the finger. The focus stays, and is free to move on.
 *     Holding Enter is one press;
 *   - after Mark paid the row stays where it is, opened, because it now asks
 *     "Paid how?". That is saved as paid already: the next answer, to that
 *     question or to a press on somebody else, moves the row to Paid;
 *   - people whose name was opened stay open through a new list, except the
 *     one just pressed. The focus stays on the same button, or goes to the
 *     name when that button is folded away, or to the list when the person
 *     is no longer on it;
 *   - for 0.7 seconds after the list changed, takes no tap or click on any
 *     row: another person may now be where the last tap was. The keyboard
 *     is free, because its press goes to the row with the focus (the click
 *     a key makes has a detail of 0);
 *   - says what happened in the live region, with an Undo where there is one:
 *     the answer says what that press sends, whatever the row's button is.
 *     That Undo does nothing for its first 0.7 seconds, for it can appear
 *     under a finger that is tapping twice. Pressing it takes the message
 *     away, so the rows then take no tap for as long;
 *     A press that was refused gives the button back and never says Saved.
 *     When the answer is anything else, or none in 10 seconds, the button
 *     comes back and the message says so: with no answer it cannot tell
 *     whether the press was saved, and says to reload;
 *   - copies the reminder text; without a clipboard its link opens the page
 *     that shows the text.
 * No backslash in it: the template would cook it away. Tested in
 * tst/web/host/paidListScript.test.ts.
 */
export const PAID_LIST_SCRIPT = staticRaw`(function(){
if(window.__hostPaidList){return;}window.__hostPaidList=1;
var root=document.querySelector('[data-pl]'),toast=document.querySelector('[data-pl-toast]');
var note=document.querySelector('[data-pl-note]'),said=null;
if(!root||!toast||typeof window.fetch!=='function'||typeof window.DOMParser!=='function'){return;}
var calm=!!window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
var chain=Promise.resolve(),waiting={},quiet={},still=0,hide=0;
function rowOf(id){return root.querySelector('[data-pl-row="'+id+'"]');}
function formOf(id,key){var r=rowOf(id);
  return r&&r.querySelector(key?'form[data-pl-tick="'+key+'"]':'.act form[data-pl-tick]');}
function buttonOf(id,key){var f=formOf(id,key);return f&&f.querySelector('button');}
function idOf(r){return r.getAttribute('data-pl-row');}
function wait(ms){return new Promise(function(done){setTimeout(done,ms);});}
function say(text,undoId,undo){
  clearTimeout(hide);toast.textContent='';
  var box=document.createElement('span');box.textContent=text;toast.appendChild(box);
  if(undoId){
    var b=document.createElement('button'),shown=Date.now();b.type='button';b.textContent='Undo';
    b.addEventListener('click',function(){
      if(Date.now()-shown<700){return;}
      var f=formOf(undoId);toast.textContent='';still=Date.now()+700;
      if(f){press(f,undoId,undo);}
    });
    box.appendChild(b);
  }
  hide=setTimeout(function(){toast.textContent='';},undoId?8000:12000);
}
function saving(id){
  var w=waiting[id],b=buttonOf(id,w.key);if(!b){return;}
  w.kept=Array.prototype.slice.call(b.childNodes);w.label=b.getAttribute('aria-label');
  b.textContent='Saving';b.setAttribute('aria-label','Saving');
  b.setAttribute('aria-disabled','true');b.classList.add('pl-saving');
}
function restore(id){
  var was=waiting[id],b=was&&buttonOf(id,was.key);delete waiting[id];
  if(!b||!was.kept){return;}
  b.replaceChildren.apply(b,was.kept);
  if(was.label===null){b.removeAttribute('aria-label');}else{b.setAttribute('aria-label',was.label);}
  b.removeAttribute('aria-disabled');b.classList.remove('pl-saving');
}
function focused(){
  var a=document.activeElement,r=a&&root.contains(a)&&a.closest('[data-pl-row]');
  if(!r){return null;}
  var f=a.closest('form[data-pl-tick]');
  return {id:idOf(r),key:!f?'name':f.closest('.act')?'':f.getAttribute('data-pl-tick')};
}
function refocus(at){
  if(!at){return;}
  var r=rowOf(at.id),b=null;
  if(r&&at.key!=='name'){b=buttonOf(at.id,at.key);if(b&&b.closest('details:not([open])')){b=null;}}
  b=b||(r&&(r.querySelector('summary')||r.querySelector('button')));
  if(!b){root.setAttribute('tabindex','-1');b=root;}
  b.focus({preventScroll:true});
}
/* The new row of someone just marked paid, back where the old one is. */
function hold(fresh,id){
  var old=rowOf(id),row=fresh.querySelector('[data-pl-row="'+id+'"]');
  var from=old&&old.closest('[data-pl-group]'),d=row&&row.querySelector('details');
  if(!from||!d){return false;}
  var was=row.closest('[data-pl-group]'),name=from.getAttribute('data-pl-group');
  if(was.getAttribute('data-pl-group')===name){d.setAttribute('open','');return true;}
  var to=fresh.querySelector('[data-pl-group="'+name+'"]');
  if(!to){
    to=from.cloneNode(true);to.querySelector('ul').replaceChildren();
    var next=from.nextElementSibling,before=null;
    while(next&&!before){
      before=next.hasAttribute('data-pl-group')&&fresh.querySelector('[data-pl-group="'+next.getAttribute('data-pl-group')+'"]');
      next=next.nextElementSibling;}
    if(!before){before=was;}
    before.before(to);
  }
  var list=to.querySelector('ul'),prev=old.previousElementSibling,after=null;
  while(prev&&!after){after=list.querySelector('[data-pl-row="'+idOf(prev)+'"]');prev=prev.previousElementSibling;}
  if(after){after.after(row);}else{list.prepend(row);}
  if(!was.querySelector('[data-pl-row]')){was.remove();}
  d.setAttribute('open','');return true;
}
/* The same words stay as they are, so they are not read out again. Only the
   time "Take it off Home" sends moves on: the host has seen the new list. */
function renote(){
  if(!note||!said){return;}
  if(note.textContent!==said.textContent){
    note.replaceChildren.apply(note,Array.prototype.slice.call(said.childNodes));return;}
  var was=note.querySelector('input[name="seen"]'),now=said.querySelector('input[name="seen"]');
  if(was&&now){was.value=now.value;}
}
function swap(fresh,closed){
  var tops={},at=focused();
  root.querySelectorAll('[data-pl-row] details[open]').forEach(function(d){
    var id=idOf(d.closest('[data-pl-row]')),same=fresh.querySelector('[data-pl-row="'+id+'"] details');
    if(same&&id!==closed){same.setAttribute('open','');}});
  root.querySelectorAll('[data-pl-row]').forEach(function(r){
    tops[r.getAttribute('data-pl-row')]=r.getBoundingClientRect().top;});
  root.replaceChildren.apply(root,Array.prototype.slice.call(fresh.childNodes));
  renote();
  said=null;
  still=Date.now()+700;
  Object.keys(waiting).forEach(saving);
  refocus(at);
  if(calm){return;}
  root.querySelectorAll('[data-pl-row]').forEach(function(r){
    var from=tops[r.getAttribute('data-pl-row')],by=from===undefined?0:from-r.getBoundingClientRect().top;
    if(by&&r.animate){r.animate([{transform:'translateY('+by+'px)'},{transform:'none'}],{duration:320,easing:'ease-out'});}
  });
}
function draw(markup,id,worked,asks){
  var doc=new DOMParser().parseFromString(markup,'text/html'),fresh=doc.querySelector('[data-pl]');
  if(!fresh){return Promise.resolve();}
  said=doc.querySelector('[data-pl-note]');
  var old=rowOf(id),next=fresh.querySelector('[data-pl-row="'+id+'"]');
  if(worked&&asks&&hold(fresh,id)){
    if(!calm){next.classList.add('pl-flash');}
    swap(fresh,'');
    var how=next.querySelector('[data-pl-how]');
    if(how&&how.scrollIntoView){how.scrollIntoView({block:'nearest'});}
    return Promise.resolve();}
  if(!worked||calm||!old||!next){swap(fresh,worked?id:'');return Promise.resolve();}
  var at=focused(),green=next.cloneNode(true);green.classList.add('pl-flash');
  old.replaceWith(green);refocus(at&&at.id===id?at:null);
  return wait(330).then(function(){swap(fresh,id);});
}
function answered(id,a){
  if(!a.list){
    if(a.ok){restoreLost(id);delete waiting[id];}else{restore(id);}
    say(a.message,'');return undefined;
  }
  var asks=waiting[id]&&waiting[id].asks;delete waiting[id];quiet[id]=Date.now()+(calm?700:1030);
  say(a.message,a.ok&&a.undo?id:'',a.undo);
  return draw(a.list,id,a.ok,asks);
}
function restoreLost(id){
  var b=buttonOf(id,waiting[id].key);
  if(b){b.textContent='Saved';b.setAttribute('aria-label','Saved');b.classList.remove('pl-saving');}
}
function refused(id,status){
  restore(id);
  say(status===429?'That is a lot at once, so this one was not saved. Wait a minute, then press it again.'
    :status===401||status===403?'That was not saved. You may be signed out: reload the page, then try again.'
    :status?'That was not saved. Reload the page, then try again.'
    :'The site did not answer, so this may not be saved. Reload the page to check.','');
}
function send(id,url,body){
  var stop=window.AbortController?new AbortController():null;
  var timer=setTimeout(function(){if(stop){stop.abort();}},10000);
  return fetch(url,{method:'POST',body:body,credentials:'same-origin',signal:stop?stop.signal:undefined,
    headers:{'Accept':'application/json','Content-Type':'application/x-www-form-urlencoded'}})
    .then(function(r){
      if((r.headers.get('content-type')||'').indexOf('application/json')!==0){
        refused(id,r.redirected?401:r.status);return undefined;}
      return r.json().then(function(a){return answered(id,a);});
    })
    .catch(function(){if(waiting[id]){refused(id,0);}})
    .then(function(){clearTimeout(timer);});
}
function press(f,id,undo){
  if(waiting[id]||(!undo&&Date.now()<quiet[id])){return;}
  var url=f.getAttribute('action'),body=new URLSearchParams(new FormData(f));
  if(undo){body.set('action','undo');Object.keys(undo).forEach(function(k){body.set(k,undo[k]);});}
  waiting[id]={key:undo||f.closest('.act')?'':f.getAttribute('data-pl-tick'),asks:body.get('action')==='mark-paid'};
  body=body.toString();saving(id);
  chain=chain.then(function(){return send(id,url,body);});
}
root.addEventListener('click',function(e){
  if(e.detail&&Date.now()<still&&e.target.closest('[data-pl-row]')){e.preventDefault();}
});
root.addEventListener('submit',function(e){
  var f=e.target,r=f.closest('[data-pl-row]');
  if(!r||!f.hasAttribute('data-pl-tick')){return;}
  e.preventDefault();press(f,r.getAttribute('data-pl-row'));
});
root.addEventListener('keydown',function(e){
  if(e.repeat&&e.key==='Enter'&&e.target.closest('[data-pl-tick],summary')){e.preventDefault();}
});
root.addEventListener('click',function(e){
  var link=e.target.closest('[data-pl-copy]'),t=root.querySelector('[data-pl-reminder]');
  if(!link||!t||!navigator.clipboard){return;}
  e.preventDefault();
  navigator.clipboard.writeText(t.textContent).then(function(){say('Reminder copied. It names nobody.','');},
    function(){window.location.assign(link.href);});
});
})();`;

/**
 * Copy buttons on the fee pages: button[data-copy-from="<id>"] copies the
 * text of the element with that id (ids are written in this codebase,
 * never from data). The buttons are rendered hidden and shown only when a
 * clipboard exists, so without it the text is simply there to select.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const FEE_COPY_SCRIPT = staticRaw`(function(){document.querySelectorAll('button[data-copy-from]').forEach(function(b){var t=document.getElementById(b.getAttribute('data-copy-from'));if(!t||!navigator.clipboard){return;}b.hidden=false;var label=b.textContent;b.addEventListener('click',function(){navigator.clipboard.writeText(t.textContent).then(function(){b.textContent='Copied';setTimeout(function(){b.textContent=label;},2000);},function(){b.textContent='Select the text and copy it';});});});})();`;

/**
 * The check-in page (checkinPage.ts). Without it every button is a form
 * post that reloads the page. When it runs (fetch and DOMParser), a mark
 * (form[data-ci-mark]: the answer buttons and Undo) is saved in place:
 *   - the mark goes into a queue, one entry per person, the newest answer
 *     winning (but a "not sure" that waits is still sent before a later
 *     Here or No-show, which do not answer it), kept in localStorage per event and sign-in (key
 *     host-checkin-<event id>-<marker>: member id, answer, the answer the
 *     page was showing, time and number, and which answers were refused;
 *     never a name or the CSRF token)
 *     and in memory when storage is missing or throws;
 *   - the queue is posted one mark at a time (Accept: application/json;
 *     the server answers 204), with the CSRF token read from the page at
 *     that moment. 204 removes the entry; 400, 404 and 409 remove it too
 *     and say so at once: in the box at the top (by name), in the person's
 *     row, and in one line that stays in sight while the page scrolls
 *     ([data-ci-told], with a link to the row). For a "not sure" the row
 *     also says whether leadership was told, which the site answers in the
 *     header X-Checkin-Told. That stays, on the next page
 *     too, until the host says OK, marks that person again, or the list
 *     shows that very answer. No tap on somebody else clears it. Anything
 *     else, or no answer in 10 seconds, keeps the entry;
 *   - once the queue is empty the page is fetched again and the list is
 *     made to match what the server holds, changing only what differs:
 *     loaded photos stay, and so do words typed in the note. The marked
 *     row stays at its place on the screen, and focus goes to that
 *     person's Change link without scrolling;
 *   - refreshes are numbered. Only the newest is drawn, and a mark that was
 *     saved makes any list asked for before it too old. "Saved" is said
 *     only beside a list fetched since the last save. When the newest one
 *     fails the page says the list could not be refreshed, and tries again
 *     on the timer, on the online event and on "Try again";
 *   - the list is also fetched when the page is shown again or gets focus,
 *     always when the browser's Back brings back a kept page, and once when
 *     a page opens that was asked for before this tab's last mark reached
 *     the site (sessionStorage, host-checkin-<event id>-changed);
 *   - a button that has just come under the finger ignores taps, and is
 *     dimmed (aria-disabled) meanwhile: Undo for a second after it appears
 *     and for two after the mark, as it appears where No-show was, and the
 *     OK buttons for a second, each time they appear and each time one more
 *     refusal is added. OK never takes the place of "Try again": that keeps
 *     its room, unseen ([data-ci-gone]), until the box closes. When it goes
 *     away with the focus, the focus goes to the title of the box, or once
 *     that has closed to the row marked last, without scrolling;
 *   - an OK that goes away while it has the focus hands it, without
 *     scrolling, to the row it was about, or to the title;
 *   - the texts read out by a screen reader are written only when they
 *     change, and a refresh never touches the parts only this script writes
 *     ([data-ci-own]);
 *   - words typed in the note are kept for this tab (sessionStorage,
 *     host-checkin-<event id>-note-<marker>) until the site says they were
 *     sent (?noted=added), and shown when the field is gone (finished, or no
 *     more notes). Telling leadership about another person moves them out of
 *     the field, so they never end up in a note about somebody else; they
 *     are shown as not sent (or, when they were on their way, as maybe not
 *     sent) until OK, and "Add to the note" on the old page stops working at
 *     once. The site checks too: words carry the id of the note they are
 *     for, and are refused when it is not the newest (?noted=not-added).
 *     Each note form takes one press while the next page is on its way (a
 *     minute at most, or until the browser shows this page again); the site
 *     drops a second copy too, for a page without this script.
 *     Another sign-in's words are deleted;
 *   - with no signal, or when the site does not take a mark, the entry
 *     stays: the row says "Not saved yet" (and which answer, when its
 *     buttons are gone), the count says "N not saved"
 *     and the notice the page ships hidden ([data-ci-offline]) is shown.
 *     With no signal it retries every 5 seconds; when the site answers
 *     but does not take the mark (429, 503, any other error) it waits 5,
 *     then 15, then 60 seconds between tries, and tries next the mark
 *     refused least often, so one cannot hold up the rest. It also tries on
 *     the browser's online event, on "Try again", and when the page is
 *     opened again (the queue survives a reload). The notice says marks are
 *     kept on this phone only when storage took them; otherwise it asks to
 *     keep the page open.
 *   - every POST carries the answer the page was showing (seen), so the
 *     site can refuse (409) one that would replace an answer the host has
 *     not seen; when the mark was made (t) and the phone's clock as it is
 *     sent (now), so it can refuse one that waited while the same row was
 *     changed again; and a number (s), always higher than the last one from
 *     this browser (host-checkin-seq), so the site puts one host's own
 *     marks in the order they were made even when they arrive in another,
 *     or twice;
 *   - signed out (401, or a redirect to sign-in): it stops trying and says
 *     "Sign in again", with a link. A mark answered 403 may be that, or
 *     somebody signed in who may not open this check-in any more: the page
 *     itself is asked. The second (403 or 404) says so, keeps no mark and
 *     asks again only when the page is in front;
 *   - [data-ci-who] is the page's marker for this sign-in, a hash that names
 *     nobody. Marks another sign-in left for this event are dropped when
 *     the page opens and the host is told how many, until OK. A
 *     refresh that turns out to be another sign-in's page loads that page
 *     instead. Signing out from this page empties every check-in queue on
 *     the phone.
 * On the page of a check-in that has closed it only sends what this phone
 * still holds, and says what came of it, and who can change a mark now
 * ([data-ci-closed]).
 * What the site answered about a refused "not sure" is kept with it. When
 * the note went later, the page names the person ([data-ci-knows]), and the
 * row says so from the next time the page is read.
 * Finish and the Change links are never intercepted, and the first press
 * on a quiet note never is.
 * Re-entry guard (window.__hostCheckin). Tested in
 * tst/web/host/checkinScript.test.ts.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const CHECKIN_SCRIPT = staticRaw`(function(){if(window.__hostCheckin)return;window.__hostCheckin=1;var v=document.querySelector("[data-ci-root]");if(!v||typeof window.fetch!="function"||typeof window.DOMParser!="function")return;var he=v.getAttribute("data-ci-page"),_e=v.getAttribute("data-ci-mark-url"),O=v.getAttribute("data-ci-who")||"",x="host-checkin-"+v.getAttribute("data-ci-event"),W=x+"-"+O,me=/^[1-9][0-9]{0,19}$/,Be=["","matched","not-sure","here","no-show"],q=[5e3,15e3,6e4],ze=1e4,j=1e3,ve=2e3,Re={"":"Undo",matched:"Here, matches","not-sure":"Here, not sure",here:"Here","no-show":"No-show"},z=null,K=!0,$=!1,X=0,m="",G=null,C=0,M=0,Q={},L=null,ge=0,k={},V={},R="",Z={d:0},J=0,U=!1,pe=0,A=!1,N=!1,p={marked:_("marked","[1-9][0-9]{0,19}"),change:_("change","[1-9][0-9]{0,19}"),edit:_("edit","1"),noted:_("noted","1|added|not-added|limit|failed|add-failed"),note:_("note","[1-9][0-9]{0,19}"),about:_("about","[1-9][0-9]{0,19}"),forgave:_("forgave","[1-9][0-9]{0,19}"),tookback:_("tookback","[1-9][0-9]{0,19}")},ye="host-checkin-seq",we=x+"-changed",ue=x+"-note-"+O,i=be();function be(){return{t:"",s:0,o:"",u:""}}function _(e,t){var n=new RegExp("[?&]"+e+"=("+t+")(&|$)").exec(location.search);return n?n[1]:""}function ke(e){return!!e&&typeof e.m=="string"&&me.test(e.m)&&Be.indexOf(e.a)!==-1&&typeof e.t=="number"&&isFinite(e.t)&&e.t>=0&&(e.b===void 0||typeof e.b=="string")}function I(){if(z)return z;var e=null,t={};try{e=JSON.parse(localStorage.getItem(W)||"null")}catch(n){e=null}return!e||e.w!==O?{q:[],r:t,l:{},d:0,z:0}:(Object.keys(e.r||{}).forEach(function(n){me.test(n)&&(t[n]=e.r[n])}),{q:Array.isArray(e.q)?e.q.filter(ke):[],r:t,l:e.l||{},d:e.d>0?Math.floor(e.d):0,z:e.d>0&&e.z?1:0})}function B(){return I().q}function H(e){var t=Object.keys(e.r).length>0;Object.keys(e.l).forEach(function(n){e.r[n]||delete e.l[n]});try{e.q.length||t||e.d?localStorage.setItem(W,JSON.stringify({w:O,q:e.q,r:t?e.r:void 0,l:t?e.l:void 0,d:e.d||void 0,z:e.d&&e.z||void 0})):localStorage.removeItem(W),K=!0,z=null}catch(n){K=!1,z=e}}function ee(e,t){try{if(t===void 0)return sessionStorage.getItem(e)||"";t?sessionStorage.setItem(e,t):sessionStorage.removeItem(e)}catch(n){return""}return t}function se(e,t){for(var n=[],a=0;a<t.length;a+=1){var r=t.key(a);r&&r.indexOf(e)===0&&n.push(r)}return n}function Je(){var e=null;try{e=JSON.parse(ee(ue)||"null")}catch(t){e=null}return e=e||{},{t:e.t||"",s:e.s||0,o:e.o||"",u:e.u||""}}function Y(){ee(ue,i.t||i.o||i.u?JSON.stringify(i):"")}function Ue(){var e=0,t=0;try{se(x,localStorage).forEach(function(a){if(!(a!==x&&a.indexOf(x+"-")!==0)){var r=null;try{r=JSON.parse(localStorage.getItem(a))}catch(o){r=null}a===W&&O!==""&&r&&r.w===O&&Array.isArray(r.q)||((JSON.stringify(r&&r.q||r).indexOf('"not-sure"')!==-1||r&&r.z)&&(t=1),e+=(Array.isArray(r)?r:r&&Array.isArray(r.q)?r.q:[]).length+Object.keys(r&&r.r||{}).length+(r&&r.d>0?Math.floor(r.d):0),localStorage.removeItem(a))}}),se(x+"-note-",sessionStorage).forEach(function(a){(a!==ue||O==="")&&sessionStorage.removeItem(a)})}catch(a){K=!1}if(e){var n=I();n.d+=e,n.z=n.z||t,H(n)}}function He(){z=null,i=be();try{[localStorage,sessionStorage].forEach(function(e){se("host-checkin-",e).forEach(function(t){e.removeItem(t)})})}catch(e){return}}function Ye(){var e=M;try{e=Math.max(e,Number(localStorage.getItem(ye))||0)}catch(t){e=M}M=Math.max(e+1,Date.now());try{localStorage.setItem(ye,String(M))}catch(t){return M}return M}function F(e){return typeof e.s=="number"&&isFinite(e.s)&&e.s>=0?Math.floor(e.s):Math.floor(e.t)}function Fe(e){return e.reduce(function(t,n){return(Q[n.m+" "+F(n)]||0)<(Q[t.m+" "+F(t)]||0)?n:t})}function l(e){return v.querySelector(e)}function te(e){return Array.prototype.slice.call(v.querySelectorAll(e))}function w(e){var t=e?document.getElementById("p-"+e):null;return t&&v.contains(t)?t.parentNode:null}function Se(e,t){var n=e.r[t]==="not-sure"?e.l[t]:"";return n==="later"&&(" "+v.getAttribute("data-ci-knows")+" ").indexOf(" "+t+" ")!==-1&&(n="yes"),n==="yes"?" Leadership knows you were not sure.":n==="later"?" The note to leadership has not gone yet. This site keeps trying.":""}function Pe(){return te(".ci-extra form").filter(function(e){return!e.querySelector("input[name=add]")}).map(function(e){return e.querySelector("button")})[0]}function Ae(e){return e===1?"1 mark is":e+" marks are"}function ce(e,t){var n=document.createElement("span");n.className="ci-wait",n.textContent=t,e.appendChild(n)}function ne(e,t){var n=JSON.stringify(t);e.__said!==n&&(e.__said=n,e.textContent="",t.forEach(function(a){if(typeof a=="string"){e.appendChild(document.createTextNode(a));return}var r=document.createElement("a");r.setAttribute("href",a[0]),r.textContent=a[1],e.appendChild(r)}))}function We(){var e=l("input[name=text]"),t=l("[data-ci-words]");if(e&&i.t&&!e.value&&(e.value=i.t),!!t){var n=[],a=t.querySelector("span"),r=a.__said;i.u&&n.push("These words about the person before may not have been sent: "+i.u+" "),i.o&&n.push("These words about the person before were not sent: "+i.o+" "),i.t&&!e&&n.push((l("[data-ci-saved]")?l(".ci-extra form,.ci-extra .ci-note-box,.ci-extra [role=alert]")?"":"Leadership already has your notes. ":"Check-in is finished. ")+"These words "+(i.s?"may not have been":"were not")+" sent: "+i.t);var o=t.hidden;t.hidden=n.length===0,ne(a,n),n.length&&(o||a.__said!==r)&&T("words",j)}}function T(e,t){clearTimeout(k[e]),k[e]=setTimeout(function(){k[e]=0,de()},t),de()}function Ke(){var e=l("input[name=add]");return e&&e.form.querySelector("button")}function de(){[["undo",l(".ci-confirm button")],["bar",l("[data-ci-ok=one]")],["box",l("[data-ci-ok=all]")],["words",l("[data-ci-ok=words]")],["add",Ke()],["who",Pe()]].forEach(function(e){e[1]&&(k[e[0]]?e[1].setAttribute("aria-disabled","true"):e[1].removeAttribute("aria-disabled"))})}function Ee(){var e=I(),t=e.q,n={};t.forEach(function(u){n[u.m]=u});var a=Object.keys(n).length,r=l("[data-ci-saved]"),o=l("[data-ci-unsaved]"),c=l("[data-ci-offline]"),s=A||N,E=s?[]:Object.keys(e.r).filter(function(u){var y=w(u);return y&&y.getAttribute("data-ci-answer")===e.r[u]});E.length&&(E.forEach(function(u){delete e.r[u]}),H(e));var h=Object.keys(e.r),f=e.d+h.length;r&&(r.hidden=a>0||s),o&&(o.hidden=a===0&&!s,o.textContent=a?a+" not saved":N?"List not up to date":s?"Updating the list":""),te(".ci-wait").forEach(function(u){u.parentNode.removeChild(u)}),Object.keys(n).concat(h).forEach(function(u){var y=w(u)&&w(u).querySelector(".ci-name");y&&(V[u]=y.textContent)}),te("form[data-ci-member]").forEach(function(u){var y=u.getAttribute("data-ci-member"),oe=n[y],je=u.querySelector("input[name=seen]");if(!(!oe&&h.indexOf(y)===-1)){var Ve=oe?oe.a:je?je.value:"";Array.prototype.slice.call(u.querySelectorAll("button[name=answer]")).forEach(function(Me){Me.setAttribute("aria-pressed",Me.value===Ve?"true":"false")}),oe&&ce(u,"Not saved yet")}}),Object.keys(n).forEach(function(u){var y=n[u];w(y.m)&&!l('form[data-ci-member="'+y.m+'"]')&&ce(w(y.m),"Not saved yet: "+Re[y.a])});var d=[],b="";h.forEach(function(u){w(u)?(ce(w(u),"Your answer was not saved."+(s?"":" This is what is saved now.")+Se(e,u)),d.push(d.length?", ":"Not saved: ",["#p-"+u,V[u]])):b+=(V[u]||"Someone you marked")+" is no longer on the list."+Se(e,u)+" "}),d.length&&d.push(". "),b&&d.push(b),e.d&&(d.push((e.d===f?e.d===1?"It was":"They were":e.d===1?"One was":e.d+" were")+" made before the last sign-in on this phone. "),e.z&&d.push("If you were not sure about someone, leadership may not know: mark them again. "));var S=e.d>Z.d||h.some(function(u){return!Z[u]});Z={d:e.d},h.forEach(function(u){Z[u]=1}),We(),$e(h,e.d),c&&Xe(c,a,f,d),S&&(T("bar",j),T("box",j)),de()}function $e(e,t){var n=l("[data-ci-told]"),a=e[0]||(t?"d":"");if(n&&(n.hidden=!a,a&&a!==R&&T("bar",j),R=a,!!a)){var r=e.length+(t&&e.length?t:0)-1;ne(n.querySelector("span"),[[w(a)?"#p-"+a:"#ci-not-saved",a==="d"?(t===1?"1 mark was":t+" marks were")+" not saved":"Not saved: "+(V[a]||"someone you marked")+(r>0?" and "+r+" more":"")]])}}function Xe(e,t,n,a){var r=e.querySelector("[data-ci-retry]"),o=document.activeElement===r&&!r.hasAttribute("data-ci-gone");Ge(e,t,n,a),o&&(e.hidden||r.hidden||r.hasAttribute("data-ci-gone"))&&De(e.hidden?w(L):e.querySelector("[data-ci-offline-title]"))}function Ge(e,t,n,a){var r=t>0&&m!==""||n>0||N,o=e.querySelector("[data-ci-retry]"),c=e.querySelector("[data-ci-ok]"),s=e.hidden;if(e.hidden=!r,!!r){var E=e.querySelector("[data-ci-offline-title]"),h=e.querySelector("[data-ci-offline-text]"),f=!1,d="",b=[],S="";if(m==="signin"&&(t>0||N)?(d="Sign in again.",b=[t>0?"You are signed out, so "+Ae(t).replace(/ (is|are)$/,t===1?" was":" were")+" not saved. After you sign in, check the list and mark again what is missing. ":"You are signed out, so the list below may be old. ",[he,"Sign in again"]],n&&b.push(". "+(n===1?"An earlier mark was":n+" earlier marks were")+" not saved. ")):m==="closed"?(d="You can no longer open this check-in.",n+=t,b=[n?(n===1?"One mark was":n+" marks were")+" not saved. ":""],S="Ask a co-host or leadership if that is wrong."):t>0&&m!==""?(d=Ae(t)+" not saved yet.",b=[n?(n===1?"An earlier mark was":n+" earlier marks were")+" not saved. ":""],S=(m==="offline"?"There is no signal. ":m==="slow"?"The site did not answer. ":"The site did not take them. ")+(K?"Keep going: they are kept on this phone and sent when the signal is back.":"Keep this page open: they are sent when the signal is back."),f=!0):N?(d="The list could not be refreshed.",b=[n?(n===1?"One mark was":n+" marks were")+" not saved. ":""],S="The list below may be old. This page keeps trying.",f=!0):(d=n===1?"One mark was not saved.":n+" marks were not saved.",S=v.getAttribute("data-ci-closed")||"Check the list, and mark again if something is missing."),ne(E,[d]),ne(h,b.concat(a,S?[S]:[]).filter(function(u){return u!==""})),n&&(s||c.hidden)&&T("box",j),c.hidden=!n,!f&&n&&!s&&!o.hidden){o.setAttribute("data-ci-gone","");return}o.removeAttribute("data-ci-gone"),o.hidden=!f}}function re(e){clearTimeout(X),X=setTimeout(D,e)}function qe(e,t,n){return new Promise(function(a,r){var o=typeof AbortController=="function"?new AbortController:null;o&&(t.signal=o.signal);var c=setTimeout(function(){r("slow"),o&&o.abort()},ze);fetch(e,t).then(function(s){if(!n)return s;if(s.redirected||s.status===401)throw"signin";if(s.status===403||s.status===404)throw"closed";if(!s.ok)throw"server";return s.text()}).then(function(s){clearTimeout(c),a(s)},function(s){clearTimeout(c),r(s)})})}function ae(e){if(e.nodeType!==1)return"";if(e.hasAttribute("data-ci-own"))return"own "+e.getAttribute("data-ci-own");var t=e.firstElementChild;return t&&(t.id||"").indexOf("p-")===0?t.id:e.className==="ci-extra"||e.querySelector(".ci-extra")?"note":""}function Te(e,t){return!!e&&e.nodeType===t.nodeType&&e.nodeName===t.nodeName&&ae(e)===ae(t)}function Oe(e,t){if(e.nodeType!==1){e.data!==t.data&&(e.data=t.data);return}if(!e.hasAttribute("data-ci-own")){Array.prototype.slice.call(e.attributes).forEach(function(r){!t.hasAttribute(r.name)&&r.name!=="tabindex"&&e.removeAttribute(r.name)}),Array.prototype.slice.call(t.attributes).forEach(function(r){e.getAttribute(r.name)!==r.value&&e.setAttribute(r.name,r.value)});var n=e.firstChild;for(Array.prototype.slice.call(t.childNodes).forEach(function(r){var o=n;if(ae(r))for(;o&&!Te(o,r);)o=o.nextSibling;if(!Te(o,r)){e.insertBefore(document.importNode(r,!0),n);return}o===n?n=n.nextSibling:e.insertBefore(o,n),Oe(o,r)});n;){var a=n;n=n.nextSibling,e.removeChild(a)}}}function Ce(e){var t=e.getBoundingClientRect();return t.bottom>0&&t.top<window.innerHeight}function Ne(e){var t=w(L);(!t||!Ce(t))&&(t=window.pageYOffset>0?te(".ci-target").map(function(o){return o.parentNode}).filter(Ce)[0]:null);var n=t?ae(t).slice(2):"",a=t?t.getBoundingClientRect().top:0;e(),t=w(n);var r=t?t.getBoundingClientRect().top-a:0;r&&window.scrollBy(0,r)}function g(){Ne(Ee)}function lr(){var g=Array.prototype.slice.call(document.querySelectorAll("dialog[open],details[data-modal][open]")).filter(function(d){var t=d.querySelector("[data-keep-typed]");return t&&t.value.trim()})[0];if(!g){location.reload();return}g.__ciReload||(g.__ciReload=1,g.addEventListener(g.nodeName==="DIALOG"?"close":"toggle",function(){location.reload()},{once:!0}))}function Ie(e){var t=new DOMParser().parseFromString(e,"text/html").querySelector("[data-ci-root]");return t&&(t.getAttribute("data-ci-who")||"")===O?t:null}function Qe(e){var t=Ie(e);if(!t){lr();return}var n=v.contains(document.activeElement);if(Oe(v,t),n&&L&&!v.contains(document.activeElement)){var a=l('[data-ci-change="'+L+'"]')||l('form[data-ci-member="'+L+'"] button');a&&a.focus({preventScroll:!0})}}function xe(e){return qe(he+e,{credentials:"same-origin",headers:{Accept:"text/html"}},!0)}function fe(e){p.noted===e&&(p.noted="1",history.replaceState(history.state,"",location.href.replace("noted="+e,"noted=1")))}function ie(){var e=l(".ci-confirm input[name=memberId]");return e?e.value:""}function P(){J+=1;var e=J,t=Object.keys(p).filter(function(n){return p[n]}).map(function(n){return n+"="+p[n]}).join("&");return U=!0,pe=Date.now(),xe(t?"?"+t:"").then(function(n){e===J&&Ne(function(){var a=ie();Qe(n),ie()&&ie()!==a&&T("undo",Math.max(j,ie()===L?Math.min(ve,ve-Date.now()+ge):0)),U=!1,A=!1,N=!1;var r=B().length>0;r||(C=0),(m==="signin"||m==="closed")&&(m="",r&&re(0)),Ee()})}).catch(function(n){if(e===J){if(U=!1,N=!0,n==="signin"||n==="closed"){clearTimeout(X),m=n,g();return}var a=n==="server";re(a?q[Math.min(C,q.length-1)]:q[0]),a&&(C+=1),g()}})}function D(e){if($)return;if((m==="signin"||m==="closed")&&e!==!0){g();return}clearTimeout(X);var t=B();if(!t.length){A||N?P():g();return}var n=Fe(t),a=l("input[name=_csrf]");function r(){Q[n.m+" "+F(n)]=(Q[n.m+" "+F(n)]||0)+1}function o(c,s){$=!1;var E=c===400||c===404||c===409;if(c===401){m="signin",g();return}if(c!==204&&!E){m="server",g(),re(q[Math.min(C,q.length-1)]),C+=1,r(),A&&P();return}C=0;var h=I(),f=h.q.filter(function(d){return!(d.m===n.m&&d.a===n.a&&d.t===n.t&&d.s===n.s)});E&&(f.some(function(d){return d.m===n.m})||(h.r[n.m]=n.a,h.l[n.m]=s),p.marked===n.m&&(p.marked="")),h.q=f,H(h),ee(we,String(Date.now())),J+=1,U=!1,A=!0,m="",(f.length||E)&&g(),f.length?D():P()}$=!0,qe(_e,{method:"POST",keepalive:!0,credentials:"same-origin",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json","X-CSRF-Token":a?a.value:""},body:"memberId="+encodeURIComponent(n.m)+"&answer="+encodeURIComponent(n.a)+(n.b===void 0?"":"&seen="+encodeURIComponent(n.b))+"&t="+Math.floor(n.t)+"&now="+Date.now()+"&s="+F(n)}).then(function(c){if(c.status!==403||c.redirected){o(c.redirected?401:c.status,c.headers&&c.headers.get("X-Checkin-Told")||void 0);return}xe("").then(function(s){Ie(s)?o(401):lr()},function(s){o(s==="signin"?401:s==="closed"?404:503)})},function(c){$=!1,m=c==="slow"?"slow":"offline",c==="slow"&&r(),g(),re(q[0]),A&&P()})}function le(e){e!==!0&&(document.visibilityState==="hidden"||U&&Date.now()-pe<1e3)||(e===!0&&(A=!0,g()),P(),B().length&&D())}function Le(e,t){document.activeElement===e&&e.closest("[hidden]")&&De(t)}function De(e){e=e||l("h1"),e&&(e.setAttribute("tabindex","-1"),e.addEventListener("blur",function(){e.removeAttribute("tabindex")},{once:!0}),e.focus({preventScroll:!0}))}v.addEventListener("click",function(e){var t=e.target&&e.target.closest?e.target.closest("button"):null;if(t&&t.hasAttribute("data-ci-retry")){C=0,D(!0);return}if(k.bar&&e.target.closest&&e.target.closest("[data-ci-told]")){e.preventDefault();return}if(t&&t.hasAttribute("data-ci-ok")){var n=t.getAttribute("data-ci-ok"),a=I();if(k[n==="all"?"box":n])return;if(n==="words"){i.o="",i.u="",l("input[name=text]")||(i.t=""),Y(),g(),Le(t,l(".ci-extra"));return}var r=w(n==="all"?Object.keys(a.r)[0]:R);(n==="all"||R==="d")&&(a.d=0),n==="all"?a.r={}:delete a.r[R],H(a),g(),Le(t,r);return}G=t}),v.addEventListener("submit",function(e){var t=e.target;if(!(!t||!t.hasAttribute)){if(!t.hasAttribute("data-ci-mark")){var n=t.querySelector("input[name=kind]"),a=l("input[name=text]");if(a&&t.contains(a)){if(k.add){e.preventDefault();return}i.s=i.s?2:1,T("add",q[2]),fe("add-failed"),fe("not-added")}else if(n&&n.value==="not-on-list"){if(k.who){e.preventDefault();return}if(T("who",q[2]),i.t){var r=i.s?"u":"o";i[r]=(i[r]?i[r]+" / ":"")+i.t,i.t="",i.s=0}a&&(a.value="",T("add",q[2])),g()}Y();return}var o=t.querySelector("input[name=memberId]"),c=e.submitter||(G&&t.contains(G)?G:null),s=t.querySelector("input[name=answer]"),E=c&&c.name==="answer"?c.value:s?s.value:null,h=t.querySelector("input[name=seen]"),f={m:o?o.value:"",a:E,b:h?h.value:void 0,t:Date.now(),s:0};if(ke(f)&&(e.preventDefault(),!(f.a===""&&k.undo))){f.s=Ye();var d=I();delete d.r[f.m],L=f.m,ge=f.t,p.marked=f.a===""?"":f.m,p.forgave=p.tookback="",p.change===f.m&&(p.change="");var b=f.a==="here"||f.a==="no-show";d.q=d.q.filter(function(S){return S.m!==f.m||b&&S.a==="not-sure"}),d.q.push(f),H(d),g(),D(!0)}}}),v.addEventListener("input",function(e){!e.target||e.target.name!=="text"||(i.t=e.target.value.trim()?e.target.value:"",i.s=0,Y())}),document.addEventListener("submit",function(e){var t=e.target,n=t&&t.getAttribute&&t.getAttribute("action")||"";n.slice(-7)==="/logout"&&He()},!0),window.addEventListener("online",function(){C=0,D()}),window.addEventListener("pageshow",function(e){e.persisted&&(["add","who"].forEach(function(t){clearTimeout(k[t]),k[t]=0}),le(!0))}),window.addEventListener("focus",le),document.addEventListener("visibilitychange",le),Ue(),i=Je(),p.noted==="added"&&(i.s&&(i.t="",i.s=0,Y()),fe("added")),(p.noted==="add-failed"||p.noted==="not-added")&&i.s!==2&&(i.s=0,Y()),Number(ee(we))>=performance.timeOrigin&&(A=!0),B().length&&(m=navigator.onLine===!1?"offline":""),(B().length||A||I().d||i.t||i.o||i.u||Object.keys(I().r).length)&&g(),(B().length||A)&&D()})();`;

/**
 * Forgiving a no-show on the check-in page (checkinForgive.ts). Without it
 * the window opens in place and both buttons are form posts; the page that
 * answers one that was not saved has the typed reason in the open window.
 * When it runs:
 *   - windows that come with a refreshed list (CHECKIN_SCRIPT) are made into
 *     dialogs, as KIT_SCRIPT does for those the page came with;
 *   - Forgive and Take back are sent in place and never kept for later: with
 *     no signal, or an answer that is not a yes, the window stays open with
 *     what was typed, and says so. After one that is refused it asks for
 *     the page, to say whether they are signed out. Saved, the page is
 *     opened where the site says;
 *   - a refresh leaves an open window alone while the no-show is as it was.
 *     When it is not, the window stays and says so, without its Forgive
 *     button, until it is closed; while its own answer is on the way it
 *     waits for that. One that only moved is opened again;
 *   - CHECKIN_SCRIPT, which loads the page again when someone else is signed
 *     in, waits with that until a window with words in it is closed.
 */
export const CHECKIN_FORGIVE_SCRIPT = staticRaw`(function(){
if(window.__ciForgive){return;}window.__ciForgive=1;
var root=document.querySelector('[data-ci-root]');
if(!root||typeof window.fetch!=='function'){return;}
function typed(g){var i=g.querySelector('input[name=reason]');return i?i.value.trim():'';}
function say(f,text){
  var box=f.querySelector('[data-ci-said]')||(f.parentNode&&f.parentNode.querySelector(':scope>[data-ci-said]'));
  if(!box){
    box=document.createElement('p');box.className='note attn';
    box.setAttribute('role','alert');box.setAttribute('data-ci-said','');
    var acts=f.querySelector('.ui-dialog-actions');
    if(acts){f.insertBefore(box,acts);}else{f.parentNode.appendChild(box);}
  }
  box.textContent='';box.textContent=text;
}
function hush(f){var box=f.querySelector('[data-ci-said]');if(box){box.parentNode.removeChild(box);}}
function go(to){
  var next=new URL(to,location.href);
  if(next.pathname+next.search===location.pathname+location.search){
    location.hash=next.hash;location.reload();
  }else{location.assign(next.href);}
}
document.addEventListener('submit',function(e){
  var f=e.target,action=f&&f.getAttribute?f.getAttribute('action')||'':'';
  if(!/[/]checkin[/]forgive$/.test(action)){return;}
  e.preventDefault();
  if(f.__busy){return;}
  f.__busy=true;
  var yes=(f.querySelector('input[name=forgive]')||{}).value==='yes';
  var unsaved=yes?'That did not save. This no-show still counts. Please try again.'
    :'That did not save. This no-show is still forgiven. Please try again.';
  var b=f.querySelector('button[type=submit]');b.setAttribute('aria-disabled','true');
  var body=[];
  f.querySelectorAll('input[name]').forEach(function(i){
    body.push(encodeURIComponent(i.name)+'='+encodeURIComponent(i.value));});
  var stop=typeof AbortController==='function'?new AbortController():null,late=false;
  function fail(text){f.__busy=false;b.removeAttribute('aria-disabled');say(f,text);}
  var timer=setTimeout(function(){late=true;
    fail('The site did not answer, so this may not have been saved. Please try again.');
    if(stop){stop.abort();}},10000);
  var init={method:'POST',credentials:'same-origin',body:body.join('&'),
    headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'}};
  if(stop){init.signal=stop.signal;}
  fetch(action,init).then(function(r){
    if(r.redirected||r.status===401){return {out:1};}
    return r.json().catch(function(){return {};}).then(function(d){
      d=d||{};d.ok=r.ok;d.status=r.status;
      if(r.status!==403||d.message){return d;}
      return fetch(location.pathname,{credentials:'same-origin',headers:{Accept:'text/html'}}).then(function(p){
        d.out=p.redirected||p.status===401;return d;},function(){return d;});});
  }).then(function(d){
    clearTimeout(timer);
    if(late){return;}
    if(d.ok&&d.to){go(d.to);return;}
    fail(d.out?'You are signed out, so that did not save. '
        +(yes?(typed(f)?'Copy your reason, sign in again, then close this window and forgive them again.'
          :'Sign in again, then forgive them again.')
          :'Sign in again, then take it back again.')
      :d.message?d.message
      :d.status===429?'That did not save. Please wait a minute and try again.'
      :d.status===403||d.status===404?'That did not save. You may be signed out, or this check-in is not open to you any more.'
      :unsaved);
  },function(){clearTimeout(timer);if(!late){fail(unsaved);}});
});
document.addEventListener('reset',function(e){if(e.target&&e.target.querySelector){hush(e.target);}});
if(typeof MutationObserver!=='function'){return;}
function again(g){
  var had=g.querySelector('input[name=reason]');
  g.removeAttribute('open');g.showModal();if(had){had.focus();}
}
function check(g){
  if(!g.hasAttribute('open')||typeof g.showModal!=='function'){return;}
  if(g.isConnected){if(!g.matches(':modal')){again(g);}return;}
  document.body.appendChild(g);
  var f=g.querySelector('form'),b=f.querySelector('button[type=submit]');
  if(!f.__busy){
    b.hidden=true;b.disabled=true;
    say(f,'Someone changed this'+(typed(g)?' while you were writing':'')
      +'. Nothing was saved. Close this window to see the list as it is now.');
  }
  again(g);
  g.addEventListener('close',function(){
    g.parentNode.removeChild(g);
    var id=(f.querySelector('input[name=memberId]')||{}).value,t=document.getElementById('p-'+id);
    var a=t&&t.parentNode.querySelector('a,button');if(a){a.focus();}
  });
}
new MutationObserver(function(list){
  var fresh=false,open=[];
  list.forEach(function(m){
    m.removedNodes.forEach(function(x){
      if(x.nodeType!==1){return;}
      if(x.nodeName==='DIALOG'){open.push(x);}
      x.querySelectorAll('dialog').forEach(function(g){open.push(g);});
    });
    m.addedNodes.forEach(function(x){
      if(x.nodeType===1&&(x.matches('details[data-modal]')||x.querySelector('details[data-modal]'))){fresh=true;}
    });
  });
  open.filter(function(g,i){return open.indexOf(g)===i;}).forEach(check);
  if(fresh&&window.__uiKitModals){window.__uiKitModals(root);}
}).observe(root,{childList:true,subtree:true});
})();`;

/** What the check-in page runs, in this order. */
export const CHECKIN_SCRIPTS = [
  KIT_SCRIPT,
  CHECKIN_SCRIPT,
  CHECKIN_FORGIVE_SCRIPT,
] as const;
