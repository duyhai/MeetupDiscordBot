import { staticRaw } from '../html.js';

/**
 * The marking page of Photo checks. Everything it does has a plain way with
 * scripts off, or is only a convenience:
 * - writes how many are ticked into every [data-kp-n]; with scripts off the
 *   stylesheet counts instead (.kp-n:empty). The button is off at none;
 * - a photo that did not load: that person is unticked and cannot be ticked.
 *   With scripts off the server refuses them (SeenPhotos);
 * - "Untick all" without a new page (it is a link to the same page unticked);
 * - "Find a name", folded as foldName does. The box has no name and is in no
 *   form: what is typed is never sent. Hidden people keep their ticks, so
 *   the numbers never change with it;
 * - the browser's own warning when ticks were changed and not saved, and a
 *   second press of the button while the first is on its way does nothing.
 * No backslash here: staticRaw gets the cooked text.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const PHOTO_CHECKS_SCRIPT = staticRaw`(function(){var f=document.querySelector('form[data-kp]');if(!f){return;}var rows=f.querySelectorAll('li[data-kp-key]'),boxes=f.querySelectorAll('input[name=known]'),ns=f.querySelectorAll('[data-kp-n]'),save=f.querySelector('button[data-kp-save]'),clear=document.querySelector('a[data-kp-clear]'),find=document.querySelector('[data-kp-find]'),shown=document.querySelector('[data-kp-shown]'),changed=false,sending=false;function draw(){var n=0,i;for(i=0;i<boxes.length;i+=1){if(boxes[i].checked){n+=1;}}for(i=0;i<ns.length;i+=1){ns[i].textContent=String(n);}if(save){save.disabled=n===0;}}rows.forEach(function(r){var img=r.querySelector('img'),box=r.querySelector('input[name=known]'),lost=r.querySelector('[data-kp-lost]');if(!img||!box){return;}function gone(){box.checked=false;box.disabled=true;if(lost){lost.hidden=false;}draw();}img.addEventListener('error',gone);if(img.complete&&img.naturalWidth===0){gone();}});f.addEventListener('change',function(){changed=true;draw();});if(clear){clear.addEventListener('click',function(e){e.preventDefault();boxes.forEach(function(b){b.checked=false;});changed=true;draw();});}f.addEventListener('submit',function(e){if(sending){e.preventDefault();return;}sending=true;});window.addEventListener('pageshow',function(){sending=false;draw();});window.addEventListener('beforeunload',function(e){if(changed&&!sending){e.preventDefault();e.returnValue='';}});function space(c){return c<=32||c===160||c===5760||(c>=8192&&c<=8202)||c===8232||c===8233||c===8239||c===8287||c===12288||c===65279;}function fold(s){var n=s.normalize('NFD').toLowerCase(),o='',i,c;for(i=0;i<n.length;i+=1){c=n.charCodeAt(i);if(c===0||(c>=768&&c<=879)){continue;}o+=c===273?'d':space(c)?' ':n.charAt(i);}return o.split(' ').filter(Boolean).join(' ');}var input=find?find.querySelector('input'):null;if(find&&input&&shown&&typeof ''.normalize==='function'){find.hidden=false;input.addEventListener('input',function(){var q=fold(input.value),n=0,i,hit;for(i=0;i<rows.length;i+=1){hit=(rows[i].getAttribute('data-kp-key')||'').indexOf(q)!==-1;rows[i].hidden=!hit;if(hit){n+=1;}}shown.textContent=n===rows.length?'':(n===0?'Nobody on this page has that name.':'Showing '+n+' of '+rows.length+' on this page. People you cannot see keep their ticks.');});}draw();})();`;
