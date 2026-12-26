/**
 * Where a link inside a previewed page goes. A preview is one page with
 * made-up data; the site behind its links does not exist here. So every
 * link is pointed at the story of the page it names, or at a small note
 * page that says the page is not in the previews; a form goes to the same
 * note. Nothing in here needs Storybook, the app or Node: plain text in and
 * out, so a story may import it. The checks on a built copy are in
 * checks.ts.
 */

/** Never part of a page's own address: the page reads them when it loads. */
const LOOK = ['theme', 'palette'];

/**
 * Where the built copy keeps one page: `page/<name>/<its choices>.html`.
 * Letters, digits, `-` and `_` only, so it is a plain file name anywhere.
 */
export function pageFile(name: string, query: Record<string, string>): string {
  const key = Object.keys(query)
    .filter((k) => !LOOK.includes(k))
    .sort()
    .map((k) => `${k}-${query[k]}`.replace(/[^A-Za-z0-9-]/g, '_'))
    .join('.');
  const file = `${key || 'default'}.html`;
  // Short enough for any file system and web server.
  if (file.length > 150) {
    throw new Error(`the page file name for ${name} is too long: ${file}`);
  }
  return `page/${name}/${file}`;
}

/** Who the page was rendered for: their links differ. */
export type Who = 'host' | 'member' | 'leadership' | 'moderator';

/**
 * The real address (with its query where the query picks the page) and the
 * story that shows it. The build fails if an id here is not a story.
 */
const FOR_HOST: Record<string, string> = {
  '/dashboard': 'staff-home--leadership',
  '/host': 'host-home--busy',
  '/host/login': 'host-sign-in--sign-in',
  '/host/calendar': 'host-calendar--tiles',
  '/host/calendar?month=2026-12&view=tiles': 'host-calendar--tiles',
  '/host/calendar?month=2026-12&view=list': 'host-calendar--list',
  '/host/checkin-reminders': 'host-check-in-reminders--on',
  '/host/events/900/checkin': 'host-check-in--at-the-door',
  '/host/events/900/checkin?change=1007': 'host-check-in--changing-a-mark',
  '/host/history': 'host-my-hosting--this-year',
  '/host/history?year=2026': 'host-my-hosting--this-year',
  '/host/history?type=food&year=2026': 'host-my-hosting--one-type',
  '/host/leaderboard': 'host-leaderboard--this-month',
  '/host/leaderboard?month=2026-11': 'host-leaderboard--this-month',
  '/host/leaderboard?view=all': 'host-leaderboard--short-list',
  '/host/leaderboard?view=all&hosts=all': 'host-leaderboard--all-hosts',
  '/host/hosts/1023': 'host-host-profile--your-own',
  '/host/path': 'host-become-a-host--as-a-host',
  '/host/path/guide': 'host-how-to-host--guide',
  '/host/path/quiz': 'host-hosting-path-quiz--questions',
  '/host/path/quiz/results': 'host-hosting-path-quiz--results',
  '/host/path/cohost': 'host-co-host-events--as-a-host',
  '/host/path/cohost/request?id=1': 'host-co-host-request--host-answers',
  '/host/path/cohost/request?id=2': 'host-co-host-request--accepted',
  '/host/create': 'host-host-an-event--form',
  '/host/requests/31': 'host-event-request--waiting',
  '/host/requests/30': 'host-event-request--published',
  '/host/wrapped': 'host-wrapped--this-year',
};

const FOR_MEMBER: Record<string, string> = {
  '/host': 'host-home-as-a-member--member',
  '/host/checkin-reminders': 'host-check-in-reminders--first-time-host',
  '/host/path': 'host-become-a-host--quiz-next',
  '/host/path/cohost': 'host-co-host-events--as-a-member',
  '/host/path/cohost/request?id=1': 'host-co-host-request--volunteer-waits',
  '/host/path/cohost/request?id=3': 'host-co-host-request--declined',
};

/** The staff dashboard, as the 1.5 Leadership Team opens it. */
const FOR_LEADERSHIP: Record<string, string> = {
  '/host': 'host-home--busy',
  '/dashboard': 'staff-home--leadership',
  '/dashboard/login': 'staff-sign-in--sign-in',
  '/dashboard/no-shows': 'staff-no-show-workspace--leadership',
  '/dashboard/no-shows/2026-09':
    'staff-suspension-that-waits-for-an-answer--leadership',
  '/dashboard/no-shows/2026-11': 'staff-no-show-workspace-month--leadership',
  '/dashboard/no-shows/2026-11/rows/1/suspend':
    'staff-no-show-suspension--leadership',
  '/dashboard/no-show-history': 'staff-no-show-history--leadership',
  '/dashboard/no-show-history/2026-11':
    'staff-no-show-history-month--leadership',
  '/dashboard/no-show-history/members/2002':
    'staff-no-show-history-member--leadership',
  '/dashboard/suspensions': 'staff-suspensions--leadership',
  '/dashboard/suspensions?state=active': 'staff-suspensions--leadership',
  '/dashboard/suspensions?state=past': 'staff-suspensions--past',
  '/dashboard/suspensions?state=voided': 'staff-suspensions--voided',
  '/dashboard/bans': 'staff-banned--leadership',
  '/dashboard/bans?show=active': 'staff-banned--leadership',
  '/dashboard/bans?ban=3': 'staff-banned--one-ban',
  '/dashboard/bans?show=lifted': 'staff-banned--lifted',
  '/dashboard/bans?show=reference': 'staff-ban-reference--leadership',
  '/dashboard/members/new': 'staff-new-members--leadership',
  '/dashboard/identity': 'staff-identity-changes--leadership',
  '/dashboard/photo-checks': 'staff-photo-checks--leadership',
  '/dashboard/photo-checks/people': 'staff-photo-checks-list--leadership',
  '/dashboard/photo-checks/saves/1': 'staff-photo-checks-save--leadership',
  '/dashboard/hosts/requests': 'staff-host-requests--leadership',
  '/dashboard/hosts/requests?status=failed': 'staff-host-requests--failed',
  '/dashboard/hosts/new': 'staff-new-hosts--leadership',
  '/dashboard/hosts/cohosting': 'staff-co-hosting--leadership',
  '/dashboard/hosts/cohosting?show=open': 'staff-co-hosting--leadership',
  '/dashboard/hosts/cohosting?show=accepted': 'staff-co-hosting--accepted',
  '/dashboard/hosts/cohosting?show=closed': 'staff-co-hosting--closed',
  '/dashboard/hosts/promotion': 'staff-host-promotion--leadership',
  '/dashboard/hosts/promotion/3002': 'staff-host-promotion-profile--leadership',
  '/dashboard/hall-of-fame': 'staff-hall-of-fame--leadership',
  '/dashboard/hall-of-fame/2026-11': 'staff-hall-of-fame-month--leadership',
  '/dashboard/events': 'staff-event-changes--leadership',
  '/dashboard/events/601': 'staff-event-history--leadership',
  '/dashboard/trends': 'staff-trends--leadership',
  '/dashboard/retention': 'staff-retention--leadership',
  '/dashboard/top-hosts': 'staff-top-hosts--leadership',
  '/dashboard/top-hosts?year=2026': 'staff-top-hosts--leadership',
  '/dashboard/top-hosts?year=2026&new=1': 'staff-top-hosts--new-hosts',
  '/dashboard/settings': 'staff-settings--leadership',
  '/dashboard/sessions': 'staff-sessions--leadership',
  '/dashboard/features': 'staff-features--leadership',
  '/dashboard/organizer-login': 'staff-meetup-organizer-login--leadership',
};

/** Where a moderator sees something else than leadership does. */
const FOR_MODERATOR: Record<string, string> = {
  '/dashboard': 'staff-home--moderator',
  '/dashboard/no-shows/2026-09':
    'staff-suspension-that-waits-for-an-answer--moderator',
  '/dashboard/no-shows/2026-11': 'staff-no-show-workspace-month--moderator',
  '/dashboard/no-shows/2026-11/rows/1/suspend':
    'staff-no-show-suspension--moderator',
  '/dashboard/suspensions': 'staff-suspensions--moderator',
  '/dashboard/suspensions?state=active': 'staff-suspensions--moderator',
  '/dashboard/bans': 'staff-banned--moderator',
  '/dashboard/bans?show=active': 'staff-banned--moderator',
  '/dashboard/bans?ban=3': 'staff-banned--one-ban-as-a-moderator',
  '/dashboard/members/new': 'staff-new-members--moderator',
  '/dashboard/photo-checks': 'staff-photo-checks--moderator',
  '/dashboard/hosts/requests': 'staff-host-requests--moderator',
  '/dashboard/hosts/new': 'staff-new-hosts--moderator',
  '/dashboard/hosts/cohosting': 'staff-co-hosting--moderator',
  '/dashboard/hosts/cohosting?show=open': 'staff-co-hosting--moderator',
  '/dashboard/hosts/promotion/3002': 'staff-host-promotion-profile--moderator',
  '/dashboard/features': 'staff-features--moderator',
};

export const STORY_LINKS: Record<Who, Record<string, string>> = {
  host: FOR_HOST,
  member: { ...FOR_HOST, ...FOR_MEMBER },
  leadership: FOR_LEADERSHIP,
  moderator: { ...FOR_LEADERSHIP, ...FOR_MODERATOR },
};

/** Pages whose query only fills in a field or picks a year: one story for any. */
export const ANY_QUERY: readonly string[] = ['/host/create', '/host/wrapped'];

/**
 * What a page's own script asks the site for, and the preview page that
 * answers it: a made-up copy of the same route's reply.
 */
export const FETCHES: Record<
  string,
  { page: string; query: Record<string, string> }
> = {
  '/host/leaderboard/hosts': { page: 'allhosts', query: {} },
  '/host/leaderboard/hosts?from=20': {
    page: 'allhosts',
    query: { from: '20' },
  },
  '/host/leaderboard/hosts?from=40': {
    page: 'allhosts',
    query: { from: '40' },
  },
  '/host/leaderboard/hosts?from=60': {
    page: 'allhosts',
    query: { from: '60' },
  },
};

/** The story for a real address, or undefined: the note page then. */
export function storyFor(who: Who, address: string): string | undefined {
  const table = STORY_LINKS[who];
  const [path] = address.split('?');
  return table[address] ?? (ANY_QUERY.includes(path) ? table[path] : undefined);
}

const unescape = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const escape = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

export interface LinkTargets {
  who: Who;
  /** The preview file of a story, as this page would link to it; undefined when unknown (the dev server). */
  storyHref: (id: string) => string | undefined;
  /** The note page, as this page would link to it. */
  noteHref: string;
}

/** The note page's address for one link or form: what it was, in the fragment. */
export function noteLink(
  noteHref: string,
  kind: 'link' | 'out' | 'form',
  what: string,
): string {
  return `${noteHref}#kind=${kind}&path=${encodeURIComponent(what)}`;
}

/** `/host/x?y`, or the whole address for a link to another site. */
function target(href: string): { kind: 'link' | 'out'; address: string } {
  if (/^\/(?!\/)/.test(href)) {
    return { kind: 'link', address: href.split('#')[0] };
  }
  return { kind: 'out', address: href };
}

/**
 * Every `<a href>`, `<form action>` and button `formaction` in a page,
 * pointed at a story's file or at the note page (a `formaction` is taken
 * off). A link within the page (`#main`) is left alone. A
 * story link keeps the real link's query at its end, so a page script that
 * looks for it (`a[href$="hosts=all"]`) still finds its link.
 */
export function rewriteLinks(page: string, to: LinkTargets): string {
  const links = page.replace(
    /<a\b([^>]*?)\shref="([^"]*)"/g,
    (whole, before: string, raw: string) => {
      const href = unescape(raw);
      if (href.startsWith('#')) {
        return whole;
      }
      const { kind, address } = target(href);
      const story = kind === 'link' ? storyFor(to.who, address) : undefined;
      if (story !== undefined) {
        const query = address.includes('?')
          ? address.slice(address.indexOf('?'))
          : '';
        const file = to.storyHref(story);
        const fallback =
          file === undefined
            ? noteLink(to.noteHref, 'link', address)
            : `${file.split('?')[0]}${query}`;
        return `<a${before} data-preview-story="${story}" href="${escape(fallback)}"`;
      }
      return `<a${before} data-preview-note="${kind}" href="${escape(noteLink(to.noteHref, kind, address))}"`;
    },
  );
  const forms = links.replace(/<form\b[^>]*>/g, (tag) => {
    const method = (/\smethod="([^"]*)"/.exec(tag)?.[1] ?? 'get').toLowerCase();
    if (method === 'dialog') {
      return tag;
    }
    const action = unescape(/\saction="([^"]*)"/.exec(tag)?.[1] ?? '');
    const what = `${method.toUpperCase()} ${action.split('#')[0] || 'this page'}`;
    const plain = tag
      .replace(/\smethod="[^"]*"/, '')
      .replace(/\saction="[^"]*"/, '');
    return `${plain.slice(0, -1)} method="get" data-preview-form="${escape(what)}" action="${escape(noteLink(to.noteHref, 'form', what))}">`;
  });
  // A button may name its own address and method for the form it sends
  // (`formaction`): kept as a note of what it was, never as an address.
  return forms.replace(/<(?:button|input)\b[^>]*>/g, (tag) =>
    tag
      .replace(/\sformaction="([^"]*)"/, ' data-preview-formaction="$1"')
      .replace(/\sform(?:method|target|enctype)="[^"]*"/g, ''),
  );
}

/**
 * The script every previewed page runs, with this page's own table in it.
 * A click on a story link asks Storybook (the frame's parent) to show that
 * story, so the sidebar and toolbar follow; alone in a tab it opens the
 * story's file. Any other link, and any form, goes to the note page. The
 * site style and light or dark ride along in the address. A page script's
 * request to the site gets its made-up answer, or fails as it would offline.
 */
export function previewScript(data: {
  /** Real address → [story id, file or '']. */
  links: Record<string, [string, string]>;
  any: readonly string[];
  note: string;
  /** Real address → the preview file that answers a script's request. */
  fetches: Record<string, string>;
  /** From this page to the folder all preview pages are under. */
  root: string;
}): string {
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `(function(){var P=${json};
function look(u){var q=new URLSearchParams(location.search);['theme','palette'].forEach(function(k){var v=q.get(k);if(v){u.searchParams.set(k,v);}});return u;}
function go(href){location.assign(look(new URL(href,location.href)).href);}
function note(kind,what){go(P.note+'#kind='+kind+'&path='+encodeURIComponent(what));}
function story(id,href){if(window.parent!==window){window.parent.postMessage({type:'preview-story',id:id},location.origin);}else if(href){go(href);}else{note('link',id);}}
var root=new URL(P.root,location.href);
function ours(u){return u.origin===root.origin&&u.pathname.indexOf(root.pathname)===0;}
function find(u){var k=u.pathname+u.search;return P.links[k]||(P.any.indexOf(u.pathname)>=0?P.links[u.pathname]:undefined);}
document.addEventListener('click',function(e){
if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey){return;}
var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a){return;}
var raw=a.getAttribute('href');if(raw.charAt(0)==='#'){return;}
e.preventDefault();
var id=a.getAttribute('data-preview-story');
if(id){story(id,raw);return;}
if(a.hasAttribute('data-preview-note')){go(raw);return;}
var u;try{u=new URL(raw,location.href);}catch(x){note('out',raw);return;}
if(ours(u)){go(u.href);return;}
if(u.origin!==location.origin){note('out',u.href);return;}
var hit=find(u);if(hit){story(hit[0],hit[1]);}else{note('link',u.pathname+u.search);}
});
document.addEventListener('submit',function(e){
if(e.defaultPrevented){return;}var f=e.target;
if(!f||!f.getAttribute||(f.getAttribute('method')||'').toLowerCase()==='dialog'){return;}
e.preventDefault();var what=f.getAttribute('data-preview-form')||'this form',own=e.submitter&&e.submitter.getAttribute?e.submitter.getAttribute('data-preview-formaction'):null;
note('form',own?what.split(' ')[0]+' '+own:what);
});
var real=window.fetch;
if(typeof real==='function'){window.fetch=function(input,init){
var u;try{u=new URL(String(typeof Request!=='undefined'&&input instanceof Request?input.url:input),location.href);}catch(x){return Promise.reject(new TypeError('Not in the previews'));}
var file=P.fetches[u.pathname+u.search];
if(file){return real.call(window,new URL(file,location.href).href);}
if(ours(u)){return real.call(window,input,init);}
return Promise.reject(new TypeError('Not in the previews'));
};}
})();`;
}
