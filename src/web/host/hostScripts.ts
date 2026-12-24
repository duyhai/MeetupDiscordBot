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
 *     page was showing, time and number, never a name or the CSRF token)
 *     and in memory when storage is missing or throws;
 *   - the queue is posted one mark at a time (Accept: application/json;
 *     the server answers 204), with the CSRF token read from the page at
 *     that moment. 204 removes the entry; 400, 404 and 409 remove it too
 *     and say a mark was not saved, at the top and in the person's row;
 *     anything else, or no answer in 10 seconds, keeps it;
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
 *     and always when the browser's Back brings back a kept page;
 *   - with no signal, or when the site does not take a mark, the entry
 *     stays: the row says "Not saved yet", the count says "N not saved"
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
 *   - signed out (401, 403, or a redirect to sign-in): it stops trying and
 *     says "Sign in again", with a link;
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
export const CHECKIN_SCRIPT = staticRaw`(function(){if(window.__hostCheckin)return;window.__hostCheckin=1;var s=document.querySelector("[data-ci-root]");if(!s||typeof window.fetch!="function"||typeof window.DOMParser!="function")return;var H=s.getAttribute("data-ci-page"),se=s.getAttribute("data-ci-mark-url"),A=s.getAttribute("data-ci-who")||"",D="host-checkin-"+s.getAttribute("data-ci-event"),R=D+"-"+A,ce=/^[1-9][0-9]{0,19}$/,le=["","matched","not-sure","here","no-show"],k=[5e3,15e3,6e4],fe=1e4,T=null,j=!0,B=!1,P=0,u="",d=0,U=null,h=0,C=0,F={},q=null,J={},I=0,N=!1,Q=0,E=!1,v=!1,g={marked:O("marked","[1-9][0-9]{0,19}"),change:O("change","[1-9][0-9]{0,19}"),edit:O("edit","1"),noted:O("noted","1|limit|failed"),about:O("about","[1-9][0-9]{0,19}")},V="host-checkin-seq";function O(e,t){var n=new RegExp("[?&]"+e+"=("+t+")(&|$)").exec(location.search);return n?n[1]:""}function X(e){return!!e&&typeof e.m=="string"&&ce.test(e.m)&&le.indexOf(e.a)!==-1&&typeof e.t=="number"&&isFinite(e.t)&&e.t>=0&&(e.b===void 0||typeof e.b=="string")}function p(){if(T)return T;try{var e=JSON.parse(localStorage.getItem(R)||"null");return e&&e.w===A&&Array.isArray(e.q)?e.q.filter(X):[]}catch(t){return[]}}function z(e){try{e.length?localStorage.setItem(R,JSON.stringify({w:A,q:e})):localStorage.removeItem(R),j=!0,T=null}catch(t){j=!1,T=e}}function G(e){for(var t=[],n=0;n<localStorage.length;n+=1){var o=localStorage.key(n);o&&o.indexOf(e)===0&&t.push(o)}return t}function de(){try{G(D).forEach(function(e){if(!(e!==D&&e.indexOf(D+"-")!==0)){var t=null;try{t=JSON.parse(localStorage.getItem(e))}catch(n){t=null}e===R&&A!==""&&t&&t.w===A&&Array.isArray(t.q)||(d+=(Array.isArray(t)?t:t&&Array.isArray(t.q)?t.q:[]).length,localStorage.removeItem(e))}})}catch(e){return}}function me(){T=null;try{G("host-checkin-").forEach(function(e){localStorage.removeItem(e)})}catch(e){return}}function he(){var e=C;try{e=Math.max(e,Number(localStorage.getItem(V))||0)}catch(t){e=C}C=Math.max(e+1,Date.now());try{localStorage.setItem(V,String(C))}catch(t){return C}return C}function M(e){return typeof e.s=="number"&&isFinite(e.s)&&e.s>=0?Math.floor(e.s):Math.floor(e.t)}function ve(e){return e.reduce(function(t,n){return(F[n.m+" "+M(n)]||0)<(F[t.m+" "+M(t)]||0)?n:t})}function w(e){return s.querySelector(e)}function Z(e){return Array.prototype.slice.call(s.querySelectorAll(e))}function K(e){var t=e?document.getElementById("p-"+e):null;return t&&s.contains(t)?t.parentNode:null}function ee(e){return e===1?"1 mark is":e+" marks are"}function te(){var e=p(),t=e.length,n=w("[data-ci-saved]"),o=w("[data-ci-unsaved]"),i=w("[data-ci-offline]"),r=E||v;if(n&&(n.hidden=t>0||r),o&&(o.hidden=t===0&&!r,o.textContent=t?t+" not saved":v?"List not up to date":r?"Updating the list":""),Z(".ci-wait").forEach(function(b){b.parentNode.removeChild(b)}),e.forEach(function(b){var x=w('form[data-ci-member="'+b.m+'"]');if(x){Array.prototype.slice.call(x.querySelectorAll("button[name=answer]")).forEach(function(ue){ue.setAttribute("aria-pressed",ue.value===b.a?"true":"false")});var S=document.createElement("span");S.className="ci-wait",S.textContent="Not saved yet",x.appendChild(S)}}),r||Object.keys(J).forEach(function(b){var x=K(b);if(x){var S=document.createElement("span");S.className="ci-wait",S.textContent="Your answer was not saved. This is what is saved now.",x.appendChild(S)}}),!!i){var f=t>0&&u!==""||d>0||v;if(i.hidden=!f,!!f){var a=i.querySelector("[data-ci-offline-title]"),c=i.querySelector("[data-ci-offline-text]"),m=i.querySelector("[data-ci-retry]");if(u==="signin"&&(t>0||v)){a.textContent="Sign in again.",c.textContent=t>0?"You are signed out, so "+ee(t).replace(/ (is|are)$/,t===1?" was":" were")+" not saved. After you sign in, check the list and mark again what is missing. ":"You are signed out, so the list below may be old. ";var $=document.createElement("a");$.setAttribute("href",H),$.textContent="Sign in again",c.appendChild($),m&&(m.hidden=!0)}else t>0&&u!==""?(a.textContent=ee(t)+" not saved yet.",c.textContent=(u==="offline"?"There is no signal. ":u==="slow"?"The site did not answer. ":"The site did not take them. ")+(j?"Keep going: they are kept on this phone and sent when the signal is back.":"Keep this page open: they are sent when the signal is back."),m&&(m.hidden=!1)):v?(a.textContent="The list could not be refreshed.",c.textContent=(d?(d===1?"One mark was":d+" marks were")+" not saved. ":"")+"The list below may be old. This page keeps trying.",m&&(m.hidden=!1)):(a.textContent=d===1?"One mark was not saved.":d+" marks were not saved.",c.textContent="The list below shows what is saved. Mark again if something is missing.",m&&(m.hidden=!0))}}}function Y(e){clearTimeout(P),P=setTimeout(y,e)}function ne(e,t,n){return new Promise(function(o,i){var r=typeof AbortController=="function"?new AbortController:null;r&&(t.signal=r.signal);var f=setTimeout(function(){i("slow"),r&&r.abort()},fe);fetch(e,t).then(function(a){if(!n)return a;if(a.redirected||a.status===401||a.status===403)throw"signin";if(!a.ok)throw"server";return a.text()}).then(function(a){clearTimeout(f),o(a)},function(a){clearTimeout(f),i(a)})})}function _(e){if(e.nodeType!==1)return"";var t=e.firstElementChild;return t&&(t.id||"").indexOf("p-")===0?t.id:e.className==="ci-extra"||e.querySelector(".ci-extra")?"note":""}function re(e,t){return!!e&&e.nodeType===t.nodeType&&e.nodeName===t.nodeName&&_(e)===_(t)}function ie(e,t){if(e.nodeType!==1){e.data!==t.data&&(e.data=t.data);return}Array.prototype.slice.call(e.attributes).forEach(function(i){t.hasAttribute(i.name)||e.removeAttribute(i.name)}),Array.prototype.slice.call(t.attributes).forEach(function(i){e.getAttribute(i.name)!==i.value&&e.setAttribute(i.name,i.value)});var n=e.firstChild;for(Array.prototype.slice.call(t.childNodes).forEach(function(i){var r=n;if(_(i))for(;r&&!re(r,i);)r=r.nextSibling;if(!re(r,i)){e.insertBefore(document.importNode(i,!0),n);return}r===n?n=n.nextSibling:e.insertBefore(r,n),ie(r,i)});n;){var o=n;n=n.nextSibling,e.removeChild(o)}}function ae(e){var t=e.getBoundingClientRect();return t.bottom>0&&t.top<window.innerHeight}function oe(e){var t=K(q);(!t||!ae(t))&&(t=window.pageYOffset>0?Z(".ci-target").map(function(r){return r.parentNode}).filter(ae)[0]:null);var n=t?_(t).slice(2):"",o=t?t.getBoundingClientRect().top:0;e(),t=K(n);var i=t?t.getBoundingClientRect().top-o:0;i&&window.scrollBy(0,i)}function l(){oe(te)}function ge(e){var t=new DOMParser().parseFromString(e,"text/html").querySelector("[data-ci-root]");if(!t||(t.getAttribute("data-ci-who")||"")!==A){location.reload();return}var n=s.contains(document.activeElement);if(ie(s,t),n&&q&&!s.contains(document.activeElement)){var o=w('[data-ci-change="'+q+'"]')||w('form[data-ci-member="'+q+'"] button');o&&o.focus({preventScroll:!0})}}function L(){I+=1;var e=I,t=Object.keys(g).filter(function(n){return g[n]}).map(function(n){return n+"="+g[n]}).join("&");return N=!0,Q=Date.now(),ne(H+(t?"?"+t:""),{credentials:"same-origin",headers:{Accept:"text/html"}},!0).then(function(n){e===I&&oe(function(){ge(n),N=!1,E=!1,v=!1;var o=p().length>0;o||(h=0),u==="signin"&&(u="",o&&Y(0)),te()})}).catch(function(n){if(e===I){if(N=!1,v=!0,n==="signin"){u="signin",l();return}Y(n==="server"?k[Math.min(h,k.length-1)]:k[0]),n==="server"&&(h+=1),l()}})}function y(e){if(B)return;if(u==="signin"&&e!==!0){l();return}clearTimeout(P);var t=p();if(!t.length){E||v?L():l();return}var n=ve(t),o=w("input[name=_csrf]");function i(){F[n.m+" "+M(n)]=(F[n.m+" "+M(n)]||0)+1}B=!0,ne(se,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json","X-CSRF-Token":o?o.value:""},body:"memberId="+encodeURIComponent(n.m)+"&answer="+encodeURIComponent(n.a)+(n.b===void 0?"":"&seen="+encodeURIComponent(n.b))+"&t="+Math.floor(n.t)+"&now="+Date.now()+"&s="+M(n)}).then(function(r){B=!1;var f=r.status===400||r.status===404||r.status===409;if(r.redirected||r.status===401||r.status===403){u="signin",l();return}if(r.status!==204&&!f){u="server",l(),Y(k[Math.min(h,k.length-1)]),h+=1,i(),E&&L();return}h=0,f&&(d+=1,J[n.m]=1,g.marked===n.m&&(g.marked=""));var a=p().filter(function(c){return!(c.m===n.m&&c.a===n.a&&c.t===n.t&&c.s===n.s)});if(z(a),I+=1,N=!1,E=!0,u="",a.length){l(),y();return}L()},function(r){B=!1,u=r==="slow"?"slow":"offline",r==="slow"&&i(),l(),Y(k[0]),E&&L()})}function W(e){e!==!0&&(document.visibilityState==="hidden"||N&&Date.now()-Q<1e3)||(L(),p().length&&y())}s.addEventListener("click",function(e){var t=e.target&&e.target.closest?e.target.closest("button"):null;if(t&&t.hasAttribute("data-ci-retry")){h=0,y(!0);return}U=t}),s.addEventListener("submit",function(e){var t=e.target;if(!(!t||!t.hasAttribute||!t.hasAttribute("data-ci-mark"))){var n=t.querySelector("input[name=memberId]"),o=e.submitter||(U&&t.contains(U)?U:null),i=t.querySelector("input[name=answer]"),r=o&&o.name==="answer"?o.value:i?i.value:null,f=t.querySelector("input[name=seen]"),a={m:n?n.value:"",a:r,b:f?f.value:void 0,t:Date.now(),s:0};if(X(a)){e.preventDefault(),a.s=he(),d=0,J={},q=a.m,g.marked=a.a===""?"":a.m,g.change===a.m&&(g.change="");var c=p().filter(function(m){return m.m!==a.m});c.push(a),z(c),l(),y(!0)}}}),document.addEventListener("submit",function(e){var t=e.target,n=t&&t.getAttribute&&t.getAttribute("action")||"";n.slice(-7)==="/logout"&&me()},!0),window.addEventListener("online",function(){h=0,y()}),window.addEventListener("pageshow",function(e){e.persisted&&W(!0)}),window.addEventListener("focus",W),document.addEventListener("visibilitychange",W),de(),p().length?(u=navigator.onLine===!1?"offline":"",l(),y()):d&&l()})();`;
