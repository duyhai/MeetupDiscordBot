import { staticRaw } from '../html.js';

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
 * The paid list (paidListPage.ts): Confirm, Mark paid, Undo and Mark
 * refunded without a page load. Each is an ordinary form that works alone;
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
if(!root||!toast||typeof window.fetch!=='function'||typeof window.DOMParser!=='function'){return;}
var calm=!!window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
var chain=Promise.resolve(),waiting={},quiet={},still=0,hide=0;
function rowOf(id){return root.querySelector('[data-pl-row="'+id+'"]');}
function formOf(id){var r=rowOf(id);return r&&r.querySelector('form[data-pl-tick]');}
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
  var f=formOf(id),b=f&&f.querySelector('button');if(!b){return;}
  waiting[id]={text:b.textContent,label:b.getAttribute('aria-label')};
  b.textContent='Saving';b.setAttribute('aria-label','Saving');
  b.setAttribute('aria-disabled','true');b.classList.add('pl-saving');
}
function restore(id){
  var was=waiting[id],f=formOf(id),b=f&&f.querySelector('button');delete waiting[id];
  if(!was||!b){return;}
  b.textContent=was.text;b.setAttribute('aria-label',was.label);
  b.removeAttribute('aria-disabled');b.classList.remove('pl-saving');
}
function focused(){
  var a=document.activeElement,r=a&&root.contains(a)&&a.closest('[data-pl-row]');
  return r?r.getAttribute('data-pl-row'):'';
}
function refocus(id){
  var b=id&&formOf(id)&&formOf(id).querySelector('button');
  if(b){b.focus({preventScroll:true});}
}
function swap(fresh){
  var tops={},at=focused();
  root.querySelectorAll('[data-pl-row]').forEach(function(r){
    tops[r.getAttribute('data-pl-row')]=r.getBoundingClientRect().top;});
  root.replaceChildren.apply(root,Array.prototype.slice.call(fresh.childNodes));
  still=Date.now()+700;
  Object.keys(waiting).forEach(saving);
  refocus(at);
  if(calm){return;}
  root.querySelectorAll('[data-pl-row]').forEach(function(r){
    var from=tops[r.getAttribute('data-pl-row')],by=from===undefined?0:from-r.getBoundingClientRect().top;
    if(by&&r.animate){r.animate([{transform:'translateY('+by+'px)'},{transform:'none'}],{duration:320,easing:'ease-out'});}
  });
}
function draw(markup,id,worked){
  var fresh=new DOMParser().parseFromString(markup,'text/html').querySelector('[data-pl]');
  if(!fresh){return Promise.resolve();}
  var old=rowOf(id),next=fresh.querySelector('[data-pl-row="'+id+'"]');
  if(!worked||calm||!old||!next){swap(fresh);return Promise.resolve();}
  var at=focused(),green=next.cloneNode(true);green.classList.add('pl-flash');
  old.replaceWith(green);refocus(at===id?id:'');
  return wait(330).then(function(){swap(fresh);});
}
function answered(id,a){
  if(!a.list){
    if(a.ok){delete waiting[id];restoreLost(id);}else{restore(id);}
    say(a.message,'');return undefined;
  }
  delete waiting[id];quiet[id]=Date.now()+(calm?700:1030);
  say(a.message,a.ok&&a.undo?id:'',a.undo);
  return draw(a.list,id,a.ok);
}
function restoreLost(id){
  var f=formOf(id),b=f&&f.querySelector('button');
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
  if(e.repeat&&e.key==='Enter'&&e.target.closest('[data-pl-tick]')){e.preventDefault();}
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
 *     winning, kept in localStorage per event and sign-in (key
 *     host-checkin-<event id>-<marker>: member id, answer, the answer the
 *     page was showing, time and number, and whose marks were refused;
 *     never a name or the CSRF token)
 *     and in memory when storage is missing or throws;
 *   - the queue is posted one mark at a time (Accept: application/json;
 *     the server answers 204), with the CSRF token read from the page at
 *     that moment. 204 removes the entry; 400, 404 and 409 remove it too
 *     and say at once that a mark was not saved, at the top and in the
 *     person's row (by name at the top when they left the list). That
 *     stays, on the next page too, until the person is marked again or it
 *     was shown beside a fresh list for 10 seconds and somebody else is
 *     marked. Anything else, or no answer in 10 seconds, keeps the entry;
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
 *   - an Undo ignores taps for a second after it appears, and for two after
 *     the mark: it appears where No-show was, under a second quick tap;
 *   - words typed in the note are kept for this tab (sessionStorage,
 *     host-checkin-<event id>-note-<marker>) until they are sent, and shown
 *     when the field is gone (finished, or no more notes);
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
 *     itself is asked, and the second is treated as a 404;
 *   - [data-ci-who] is the page's marker for this sign-in, a hash that names
 *     nobody. Marks another sign-in left for this event are dropped when
 *     the page opens and the host is told how many were not saved. A
 *     refresh that turns out to be another sign-in's page loads that page
 *     instead. Signing out from this page empties every check-in queue on
 *     the phone.
 * Finish, the quiet notes and the Change links are never intercepted.
 * Re-entry guard (window.__hostCheckin). Tested in
 * tst/web/host/checkinScript.test.ts.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const CHECKIN_SCRIPT = staticRaw`(function(){if(window.__hostCheckin)return;window.__hostCheckin=1;var d=document.querySelector("[data-ci-root]");if(!d||typeof window.fetch!="function"||typeof window.DOMParser!="function")return;var re=d.getAttribute("data-ci-page"),Te=d.getAttribute("data-ci-mark-url"),E=d.getAttribute("data-ci-who")||"",C="host-checkin-"+d.getAttribute("data-ci-event"),F=C+"-"+E,ie=/^[1-9][0-9]{0,19}$/,Ne=["","matched","not-sure","here","no-show"],q=[5e3,15e3,6e4],Oe=1e4,ae=1e4,Ie=1e3,Le=2e3,Me={"":"Undo",matched:"Here, matches","not-sure":"Here, not sure",here:"Here","no-show":"No-show"},O=null,V=!0,W=!1,X=0,m="",Y=0,oe=0,_=null,w=0,x=0,P={},T=null,ue=0,se=0,ce={},I=0,L=!1,fe=0,v=!1,y=!1,b={marked:M("marked","[1-9][0-9]{0,19}"),change:M("change","[1-9][0-9]{0,19}"),edit:M("edit","1"),noted:M("noted","1|limit|failed"),about:M("about","[1-9][0-9]{0,19}")},le="host-checkin-seq",de=C+"-changed",z=C+"-note-"+E,p="";function M(e,t){var n=new RegExp("[?&]"+e+"=("+t+")(&|$)").exec(location.search);return n?n[1]:""}function me(e){return!!e&&typeof e.m=="string"&&ie.test(e.m)&&Ne.indexOf(e.a)!==-1&&typeof e.t=="number"&&isFinite(e.t)&&e.t>=0&&(e.b===void 0||typeof e.b=="string")}function D(){if(O)return O;var e=null,t={};try{e=JSON.parse(localStorage.getItem(F)||"null")}catch(n){e=null}return!e||e.w!==E?{q:[],r:t}:(Object.keys(e.r||{}).forEach(function(n){ie.test(n)&&(t[n]=Number(e.r[n])||0)}),{q:Array.isArray(e.q)?e.q.filter(me):[],r:t})}function N(){return D().q}function Z(e,t){var n=Object.keys(t).length>0;try{e.length||n?localStorage.setItem(F,JSON.stringify({w:E,q:e,r:n?t:void 0})):localStorage.removeItem(F),V=!0,O=null}catch(a){V=!1,O={q:e,r:t}}}function j(e,t){try{if(t===void 0)return sessionStorage.getItem(e)||"";t?sessionStorage.setItem(e,t):sessionStorage.removeItem(e)}catch(n){return""}return t}function he(e,t){for(var n=[],a=0;a<t.length;a+=1){var i=t.key(a);i&&i.indexOf(e)===0&&n.push(i)}return n}function De(){try{he(C,localStorage).forEach(function(e){if(!(e!==C&&e.indexOf(C+"-")!==0)){var t=null;try{t=JSON.parse(localStorage.getItem(e))}catch(n){t=null}e===F&&E!==""&&t&&t.w===E&&Array.isArray(t.q)||(Y+=(Array.isArray(t)?t:t&&Array.isArray(t.q)?t.q:[]).length,oe=Date.now(),localStorage.removeItem(e))}})}catch(e){return}}function je(){O=null,p="";try{[localStorage,sessionStorage].forEach(function(e){he("host-checkin-",e).forEach(function(t){e.removeItem(t)})})}catch(e){return}}function Re(){var e=x;try{e=Math.max(e,Number(localStorage.getItem(le))||0)}catch(t){e=x}x=Math.max(e+1,Date.now());try{localStorage.setItem(le,String(x))}catch(t){return x}return x}function R(e){return typeof e.s=="number"&&isFinite(e.s)&&e.s>=0?Math.floor(e.s):Math.floor(e.t)}function Be(e){return e.reduce(function(t,n){return(P[n.m+" "+R(n)]||0)<(P[t.m+" "+R(t)]||0)?n:t})}function h(e){return d.querySelector(e)}function J(e){return Array.prototype.slice.call(d.querySelectorAll(e))}function S(e){var t=e?document.getElementById("p-"+e):null;return t&&d.contains(t)?t.parentNode:null}function ge(e){return e===1?"1 mark is":e+" marks are"}function ee(e,t){var n=document.createElement("span");n.className="ci-wait",n.textContent=t,e.appendChild(n)}function He(){if(J("[data-ci-words]").forEach(function(a){a.parentNode.removeChild(a)}),!!p){var e=h("input[name=text]"),t=h(".ci-list.ci-cols");if(e){e.value||(e.value=p);return}if(t){var n=document.createElement("p");n.className="note",n.setAttribute("data-ci-words",""),n.textContent=(h("[data-ci-saved]")?h(".ci-extra form")?"":"Leadership already has your notes. ":"Check-in is finished. ")+"These words were not sent: "+p,t.parentNode.appendChild(n)}}}function ve(){var e=D(),t=e.q,n=t.length,a=Object.keys(e.r),i={},u=h("[data-ci-saved]"),s=h("[data-ci-unsaved]"),r=h("[data-ci-offline]"),f=v||y,l=Y+a.length;u&&(u.hidden=n>0||f),s&&(s.hidden=n===0&&!f,s.textContent=n?n+" not saved":y?"List not up to date":f?"Updating the list":""),J(".ci-wait").forEach(function(o){o.parentNode.removeChild(o)}),t.forEach(function(o){i[o.m]=o}),Object.keys(i).concat(a).forEach(function(o){var U=S(o)&&S(o).querySelector(".ci-name");U&&(ce[o]=U.textContent)}),J("form[data-ci-member]").forEach(function(o){var U=o.getAttribute("data-ci-member"),Q=i[U],qe=o.querySelector("input[name=seen]");if(!(!Q&&a.indexOf(U)===-1)){var Fe=Q?Q.a:qe?qe.value:"";Array.prototype.slice.call(o.querySelectorAll("button[name=answer]")).forEach(function(xe){xe.setAttribute("aria-pressed",xe.value===Fe?"true":"false")}),Q&&ee(o,"Not saved yet")}}),t.forEach(function(o){S(o.m)&&!h('form[data-ci-member="'+o.m+'"]')&&ee(S(o.m),"Not saved yet: "+Me[o.a])});var c="",ke=!1;if(a.forEach(function(o){S(o)?ee(S(o),"Your answer was not saved."+(f?"":" This is what is saved now.")):c+=(ce[o]||"Someone you marked")+" is no longer on the list. ",!f&&!e.r[o]&&(e.r[o]=Date.now(),ke=!0)}),ke&&Z(t,e.r),He(),!!r){var Ce=n>0&&m!==""||l>0||y;if(r.hidden=!Ce,!!Ce){var G=r.querySelector("[data-ci-offline-title]"),H=r.querySelector("[data-ci-offline-text]"),A=r.querySelector("[data-ci-retry]");if(m==="signin"&&(n>0||y)){G.textContent="Sign in again.",H.textContent=n>0?"You are signed out, so "+ge(n).replace(/ (is|are)$/,n===1?" was":" were")+" not saved. After you sign in, check the list and mark again what is missing. ":"You are signed out, so the list below may be old. ";var ne=document.createElement("a");ne.setAttribute("href",re),ne.textContent="Sign in again",H.appendChild(ne),A&&(A.hidden=!0)}else n>0&&m!==""?(G.textContent=ge(n)+" not saved yet.",H.textContent=(l?(l===1?"An earlier mark was":l+" earlier marks were")+" not saved. "+c:"")+(m==="offline"?"There is no signal. ":m==="slow"?"The site did not answer. ":"The site did not take them. ")+(V?"Keep going: they are kept on this phone and sent when the signal is back.":"Keep this page open: they are sent when the signal is back."),A&&(A.hidden=!1)):y?(G.textContent="The list could not be refreshed.",H.textContent=(l?(l===1?"One mark was":l+" marks were")+" not saved. "+c:"")+"The list below may be old. This page keeps trying.",A&&(A.hidden=!1)):(G.textContent=l===1?"One mark was not saved.":l+" marks were not saved.",H.textContent=c+(f?"The list below is being updated.":"The list below shows what is saved. Mark again if something is missing."),A&&(A.hidden=!0))}}}function K(e){clearTimeout(X),X=setTimeout(k,e)}function pe(e,t,n){return new Promise(function(a,i){var u=typeof AbortController=="function"?new AbortController:null;u&&(t.signal=u.signal);var s=setTimeout(function(){i("slow"),u&&u.abort()},Oe);fetch(e,t).then(function(r){if(!n)return r;if(r.redirected||r.status===401)throw"signin";if(r.status===403)throw"closed";if(!r.ok)throw"server";return r.text()}).then(function(r){clearTimeout(s),a(r)},function(r){clearTimeout(s),i(r)})})}function $(e){if(e.nodeType!==1)return"";var t=e.firstElementChild;return t&&(t.id||"").indexOf("p-")===0?t.id:e.className==="ci-extra"||e.querySelector(".ci-extra")?"note":""}function we(e,t){return!!e&&e.nodeType===t.nodeType&&e.nodeName===t.nodeName&&$(e)===$(t)}function ye(e,t){if(e.nodeType!==1){e.data!==t.data&&(e.data=t.data);return}Array.prototype.slice.call(e.attributes).forEach(function(i){t.hasAttribute(i.name)||e.removeAttribute(i.name)}),Array.prototype.slice.call(t.attributes).forEach(function(i){e.getAttribute(i.name)!==i.value&&e.setAttribute(i.name,i.value)});var n=e.firstChild;for(Array.prototype.slice.call(t.childNodes).forEach(function(i){var u=n;if($(i))for(;u&&!we(u,i);)u=u.nextSibling;if(!we(u,i)){e.insertBefore(document.importNode(i,!0),n);return}u===n?n=n.nextSibling:e.insertBefore(u,n),ye(u,i)});n;){var a=n;n=n.nextSibling,e.removeChild(a)}}function be(e){var t=e.getBoundingClientRect();return t.bottom>0&&t.top<window.innerHeight}function Se(e){var t=S(T);(!t||!be(t))&&(t=window.pageYOffset>0?J(".ci-target").map(function(u){return u.parentNode}).filter(be)[0]:null);var n=t?$(t).slice(2):"",a=t?t.getBoundingClientRect().top:0;e(),t=S(n);var i=t?t.getBoundingClientRect().top-a:0;i&&window.scrollBy(0,i)}function g(){Se(ve)}function Ue(e){var t=new DOMParser().parseFromString(e,"text/html").querySelector("[data-ci-root]");if(!t||(t.getAttribute("data-ci-who")||"")!==E){location.reload();return}var n=d.contains(document.activeElement);if(ye(d,t),n&&T&&!d.contains(document.activeElement)){var a=h('[data-ci-change="'+T+'"]')||h('form[data-ci-member="'+T+'"] button');a&&a.focus({preventScroll:!0})}}function Ae(e){return pe(re+e,{credentials:"same-origin",headers:{Accept:"text/html"}},!0)}function Ee(){var e=h(".ci-confirm input[name=memberId]");return e?e.value:""}function B(){I+=1;var e=I,t=Object.keys(b).filter(function(n){return b[n]}).map(function(n){return n+"="+b[n]}).join("&");return L=!0,fe=Date.now(),Ae(t?"?"+t:"").then(function(n){e===I&&Se(function(){var a=Ee();Ue(n),Ee()!==a&&(se=Date.now()),L=!1,v=!1,y=!1;var i=N().length>0;i||(w=0),m==="signin"&&(m="",i&&K(0)),ve()})}).catch(function(n){if(e===I){if(L=!1,y=!0,n==="signin"){m="signin",g();return}var a=n==="server"||n==="closed";K(a?q[Math.min(w,q.length-1)]:q[0]),a&&(w+=1),g()}})}function k(e){if(W)return;if(m==="signin"&&e!==!0){g();return}clearTimeout(X);var t=N();if(!t.length){v||y?B():g();return}var n=Be(t),a=h("input[name=_csrf]");function i(){P[n.m+" "+R(n)]=(P[n.m+" "+R(n)]||0)+1}function u(s){W=!1;var r=s===400||s===404||s===409;if(s===401){m="signin",g();return}if(s!==204&&!r){m="server",g(),K(q[Math.min(w,q.length-1)]),w+=1,i(),v&&B();return}w=0;var f=D(),l=f.q.filter(function(c){return!(c.m===n.m&&c.a===n.a&&c.t===n.t&&c.s===n.s)});r&&(l.some(function(c){return c.m===n.m})||(f.r[n.m]=0),b.marked===n.m&&(b.marked="")),Z(l,f.r),j(de,String(Date.now())),I+=1,L=!1,v=!0,m="",(l.length||r)&&g(),l.length?k():B()}W=!0,pe(Te,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json","X-CSRF-Token":a?a.value:""},body:"memberId="+encodeURIComponent(n.m)+"&answer="+encodeURIComponent(n.a)+(n.b===void 0?"":"&seen="+encodeURIComponent(n.b))+"&t="+Math.floor(n.t)+"&now="+Date.now()+"&s="+R(n)}).then(function(s){if(s.status!==403||s.redirected){u(s.redirected?401:s.status);return}Ae("").then(function(){u(401)},function(r){u(r==="signin"?401:r==="closed"?404:503)})},function(s){W=!1,m=s==="slow"?"slow":"offline",s==="slow"&&i(),g(),K(q[0]),v&&B()})}function te(e){e!==!0&&(document.visibilityState==="hidden"||L&&Date.now()-fe<1e3)||(e===!0&&(v=!0,g()),B(),N().length&&k())}d.addEventListener("click",function(e){var t=e.target&&e.target.closest?e.target.closest("button"):null;if(t&&t.hasAttribute("data-ci-retry")){w=0,k(!0);return}_=t}),d.addEventListener("submit",function(e){var t=e.target;if(!(!t||!t.hasAttribute)&&(t.querySelector("input[name=text]")&&(p="",j(z,"")),!!t.hasAttribute("data-ci-mark"))){var n=t.querySelector("input[name=memberId]"),a=e.submitter||(_&&t.contains(_)?_:null),i=t.querySelector("input[name=answer]"),u=a&&a.name==="answer"?a.value:i?i.value:null,s=t.querySelector("input[name=seen]"),r={m:n?n.value:"",a:u,b:s?s.value:void 0,t:Date.now(),s:0};if(me(r)&&(e.preventDefault(),!(r.a===""&&(Math.abs(r.t-se)<Ie||T===r.m&&Math.abs(r.t-ue)<Le)))){r.s=Re();var f=D();Object.keys(f.r).forEach(function(c){(c===r.m||f.r[c]&&Math.abs(r.t-f.r[c])>ae)&&delete f.r[c]}),Math.abs(r.t-oe)>ae&&(Y=0),T=r.m,ue=r.t,b.marked=r.a===""?"":r.m,b.change===r.m&&(b.change="");var l=f.q.filter(function(c){return c.m!==r.m});l.push(r),Z(l,f.r),g(),k(!0)}}}),d.addEventListener("input",function(e){!e.target||e.target.name!=="text"||(p=e.target.value.trim()?e.target.value:"",j(z,p))}),document.addEventListener("submit",function(e){var t=e.target,n=t&&t.getAttribute&&t.getAttribute("action")||"";n.slice(-7)==="/logout"&&je()},!0),window.addEventListener("online",function(){w=0,k()}),window.addEventListener("pageshow",function(e){e.persisted&&te(!0)}),window.addEventListener("focus",te),document.addEventListener("visibilitychange",te),De(),p=j(z),Number(j(de))>=performance.timeOrigin&&(v=!0),N().length&&(m=navigator.onLine===!1?"offline":""),(N().length||v||Y||p||Object.keys(D().r).length)&&g(),(N().length||v)&&k()})();`;
