// src/web/pages.ts
import dayjs from 'dayjs';

import type { StaffRole } from '../lib/hosts/eligibility.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
  dashboardPath,
} from '../lib/reports/dashboardPaths.js';
import { tz } from '../util/timezone.js';
import { withDashboardReturn } from './dashboardReturn.js';
import { HOST_BASE } from './host/hostSession.js';
import {
  SafeHtml,
  html,
  localUrl,
  memberText,
  pagePreviewsUrl,
  staticRaw,
} from './html.js';
import { staffBadges } from './roleBadges.js';
import {
  ACCOUNT_MENU_SCRIPT,
  APPEARANCE_READY_SCRIPT,
  accountMenu,
  appearanceMenu,
} from './accountMenu.js';
import { siteStyleHref } from './siteStyle.js';
import { THEME_SCRIPT } from './theme.js';
import { dumpling } from './ui/dumpling.js';
import {
  BarEntry,
  KIT_SCRIPT,
  accordionNav,
  linkButton,
  sectionBar,
} from './ui/index.js';
import { HERE_ROW_SCRIPT } from './ui/sectionBar.js';
import { sideNav } from './ui/sideNav.js';
import { MenuCounts, sideCounts } from './menuCounts.js';
import { SIGNIN_FOOTER } from './ui/signinFooter.js';
import type { IconName } from './ui/icons.js';

export interface PageUser {
  username: string;
  csrfToken: string;
  /** The header badges; absent when unknown. */
  staffRoles?: readonly StaffRole[];
  /**
   * hosting-path is on, as the session gate found it for this request. With
   * the leadership badge it shows the New hosts nav item. A label only: the
   * page checks the role live for itself.
   */
  newHostsNav?: boolean;
  /** The same for photo-checks and the Photo checks nav item. */
  photoChecksNav?: boolean;
  /** The same for ban-watch and the New members nav item. */
  newMembersNav?: boolean;
  /** What waits on each page, for the side list. Absent: no counts. */
  menuCounts?: MenuCounts;
}

/**
 * The one stylesheet (served as its own file by siteStyle.ts and linked
 * under the nonce; no other CSS, no web fonts). Night market: a
 * sand page and teal buttons by day, plum-black with tangerine and magenta by
 * night; the accent marks what you can act on, coral what needs a person,
 * green what is done.
 * Light tokens on :root, dark ones under prefers-color-scheme: dark unless
 * the page chose light (data-theme="light"), and again for data-theme="dark"
 * (the header's theme toggle sets either; see theme.ts). Both are for the
 * screen only: a printed page is always light. Three more palettes
 * follow under data-palette, which the header's Style picker sets. Every text/background pair is
 * checked against WCAG AA in contrast.test.ts, which also checks the two
 * dark blocks are the same.
 */
// prettier-ignore
export const STYLE = staticRaw`
:root{--bg:#f7efe6;--surface:#ffffff;--raised:#f1e5d6;--fg:#1d1527;--muted:#5e5468;--line:#e2d5c3;--field:#7d7186;
--sel:#ffe5d1;--accent:#a83a0c;--btn:#0c6b74;--btn-hover:#09525a;--btn-fg:#ffffff;--focus:#c2410c;--attn:#b4232c;
--attn-soft:#ffe0dc;--attn-ink:#8a1c24;--accent-soft:#ffe6d6;--accent-ink:#7a2a08;--ok-soft:#d8f3ea;--ok-ink:#135a4b;
--rule-a:#ff7a1a;--rule-b:#e5007d;--heat1:#ffe0c2;--heat2:#ffb27a;--heat3:#e0640c;--heat4:#a83a0c;--heat-host:#1f8a4c;--heat-mark:#ffffff;
--font:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--t-sm:.875rem;--t-base:1rem;--t-lg:1.125rem;--t-xl:1.375rem;
--t-2xl:1.75rem;
--radius:14px;--radius-ctl:8px;--radius-pill:999px;--tap:44px;--width:1040px;
--chart-1:#0c6b74;--chart-2:#cd581c;--chart-3:#0f5232;--chart-4:#845900;--chart-5:#9064d8;
--glow-a:rgb(255 122 26 / .22);--glow-b:rgb(229 0 125 / .16);--glow-c:rgb(12 107 116 / .18);color-scheme:light}
@media screen and (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0b0912;--surface:#15111f;--raised:#1f1a2c;
--fg:#f6efff;--muted:#bfb3d4;
--line:#2d2640;--field:#8c80a6;--sel:#2a1f3a;--accent:#ffa05c;--btn:#ff8a3d;--btn-hover:#ffa05c;--btn-fg:#1a0f05;
--focus:#4fe3d2;--attn:#ff6b9d;--attn-soft:#4a1a33;--attn-ink:#ffbcd6;--accent-soft:#4a2a1a;--accent-ink:#ffd0b0;
--ok-soft:#103a36;--ok-ink:#7fe6d6;--rule-a:#ff8a3d;--rule-b:#ff3f9e;--heat1:#3a2a1a;--heat2:#7a4520;--heat3:#d86a2a;
--heat4:#ffa05c;--heat-host:#3ddc84;--heat-mark:#0b0912;
--chart-1:#4fe3d2;--chart-2:#ff964a;--chart-3:#ff3f9e;--chart-4:#ffd166;--chart-5:#c2adff;
--glow-a:rgb(255 138 61 / .35);--glow-b:rgb(255 63 158 / .3);--glow-c:rgb(79 227 210 / .25);color-scheme:dark}}
@media screen{:root[data-theme="dark"]{--bg:#0b0912;--surface:#15111f;--raised:#1f1a2c;
--fg:#f6efff;--muted:#bfb3d4;
--line:#2d2640;--field:#8c80a6;--sel:#2a1f3a;--accent:#ffa05c;--btn:#ff8a3d;--btn-hover:#ffa05c;--btn-fg:#1a0f05;
--focus:#4fe3d2;--attn:#ff6b9d;--attn-soft:#4a1a33;--attn-ink:#ffbcd6;--accent-soft:#4a2a1a;--accent-ink:#ffd0b0;
--ok-soft:#103a36;--ok-ink:#7fe6d6;--rule-a:#ff8a3d;--rule-b:#ff3f9e;--heat1:#3a2a1a;--heat2:#7a4520;--heat3:#d86a2a;
--heat4:#ffa05c;--heat-host:#3ddc84;--heat-mark:#0b0912;
--chart-1:#4fe3d2;--chart-2:#ff964a;--chart-3:#ff3f9e;--chart-4:#ffd166;--chart-5:#c2adff;
--glow-a:rgb(255 138 61 / .35);--glow-b:rgb(255 63 158 / .3);--glow-c:rgb(79 227 210 / .25);color-scheme:dark}}
/* Palettes the header picker offers besides the default (Night market, above): one light block, then the same dark
   tokens twice, as for the default. Non-colour tokens sit in the light block and hold in both modes. */
:root[data-palette="paper"]{
--chart-1:#962d22;--chart-2:#9c6a14;--chart-3:#114135;--chart-4:#3f4f8a;--chart-5:#865d9a;
--bg:#f6efe4;--surface:#fffaf2;--raised:#f0e6d6;--fg:#2a221c;--muted:#665a4e;--line:#e3d6c2;--field:#8a7a68;
--sel:#f5e9d2;--accent:#962d22;--btn:#962d22;--btn-hover:#742118;--btn-fg:#ffffff;--focus:#9c6a14;--attn:#962d22;
--attn-soft:#f8dcd4;--attn-ink:#6a1c14;--accent-soft:#f3e2c8;--accent-ink:#6a1c14;--ok-soft:#e1ead6;--ok-ink:#3a5528;
--rule-a:#962d22;--rule-b:#b8893a;--heat1:#eedcb8;--heat2:#d9b36b;--heat3:#a67624;--heat4:#7a5418;
--heat-host:#3a6b35;--heat-mark:#fffaf2;--radius:6px;
--s4:20px;--s5:28px;--s6:40px}
@media screen and (prefers-color-scheme:dark){:root:not([data-theme="light"])[data-palette="paper"]{
--chart-1:#e8b86d;--chart-2:#ff7a6c;--chart-3:#cde8b0;--chart-4:#9fc4e8;--chart-5:#ecd8f3;
--bg:#1d1a17;--surface:#272320;--raised:#332e29;--fg:#f3eadc;--muted:#c6b9a7;--line:#443d36;--field:#8f8274;
--sel:#3d342c;--accent:#e8b86d;--btn:#c0453a;--btn-hover:#a8382e;--btn-fg:#ffffff;--focus:#e8b86d;--attn:#ff9a90;
--attn-soft:#4a2520;--attn-ink:#ffc9c2;--accent-soft:#4a3a22;--accent-ink:#f5d9a8;--ok-soft:#2c3a24;--ok-ink:#b5d9a0;
--rule-a:#c0453a;--rule-b:#e8b86d;--heat1:#4a3a22;--heat2:#7a5c2a;--heat3:#b8893a;--heat4:#e8b86d;--heat-host:#8fcf7f;--heat-mark:#1d1a17}}
@media screen{:root[data-theme="dark"][data-palette="paper"]{
--chart-1:#e8b86d;--chart-2:#ff7a6c;--chart-3:#cde8b0;--chart-4:#9fc4e8;--chart-5:#ecd8f3;
--bg:#1d1a17;--surface:#272320;--raised:#332e29;--fg:#f3eadc;--muted:#c6b9a7;--line:#443d36;--field:#8f8274;
--sel:#3d342c;--accent:#e8b86d;--btn:#c0453a;--btn-hover:#a8382e;--btn-fg:#ffffff;--focus:#e8b86d;--attn:#ff9a90;
--attn-soft:#4a2520;--attn-ink:#ffc9c2;--accent-soft:#4a3a22;--accent-ink:#f5d9a8;--ok-soft:#2c3a24;--ok-ink:#b5d9a0;
--rule-a:#c0453a;--rule-b:#e8b86d;--heat1:#4a3a22;--heat2:#7a5c2a;--heat3:#b8893a;--heat4:#e8b86d;--heat-host:#8fcf7f;--heat-mark:#1d1a17}}
:root[data-palette="potluck"]{
--radius-ctl:14px;--chart-1:#b83a0a;--chart-2:#26571d;--chart-3:#547be8;--chart-4:#9b5300;--chart-5:#9662f1;
--bg:#fff6e5;--surface:#ffffff;--raised:#fff0cc;--fg:#2b1d14;--muted:#6b5343;--line:#f0d9a8;--field:#8a6a52;
--sel:#ffe7b3;--accent:#b83a0a;--btn:#b83a0a;--btn-hover:#8f2c06;--btn-fg:#ffffff;--focus:#a85a00;--attn:#b4232c;
--attn-soft:#ffe1e0;--attn-ink:#8a1620;--accent-soft:#ffe3c2;--accent-ink:#7a2a08;--ok-soft:#dff3d0;--ok-ink:#2a6120;
--rule-a:#f59e0b;--rule-b:#ef4444;--heat1:#fde68a;--heat2:#fbbf24;--heat3:#e0640c;--heat4:#b83a0a;
--heat-host:#2a8a3e;--heat-mark:#ffffff;--radius:22px;
--font:ui-rounded,"SF Pro Rounded","Hiragino Maru Gothic ProN","Arial Rounded MT Bold",
system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
@media screen and (prefers-color-scheme:dark){:root:not([data-theme="light"])[data-palette="potluck"]{
--chart-1:#ffa26b;--chart-2:#b7e8a3;--chart-3:#619aff;--chart-4:#ffd166;--chart-5:#dba3ff;
--bg:#221a1f;--surface:#2d2329;--raised:#3a2d33;--fg:#fff3e6;--muted:#d2c0b0;--line:#4e3e45;--field:#a08c7e;
--sel:#4a3338;--accent:#ffa26b;--btn:#ff8a4c;--btn-hover:#ffa26b;--btn-fg:#2b1d14;--focus:#ffd166;--attn:#ff8f8f;
--attn-soft:#5a2a2e;--attn-ink:#ffc6c6;--accent-soft:#5a3a2a;--accent-ink:#ffd3b8;--ok-soft:#2d4a2a;--ok-ink:#b7e8a3;
--rule-a:#ffb347;--rule-b:#ff6b6b;--heat1:#5a4120;--heat2:#8a5a1a;--heat3:#e08a3a;--heat4:#ffa26b;--heat-host:#6ee38a;--heat-mark:#221a1f}}
@media screen{:root[data-theme="dark"][data-palette="potluck"]{
--chart-1:#ffa26b;--chart-2:#b7e8a3;--chart-3:#619aff;--chart-4:#ffd166;--chart-5:#dba3ff;
--bg:#221a1f;--surface:#2d2329;--raised:#3a2d33;--fg:#fff3e6;--muted:#d2c0b0;--line:#4e3e45;--field:#a08c7e;
--sel:#4a3338;--accent:#ffa26b;--btn:#ff8a4c;--btn-hover:#ffa26b;--btn-fg:#2b1d14;--focus:#ffd166;--attn:#ff8f8f;
--attn-soft:#5a2a2e;--attn-ink:#ffc6c6;--accent-soft:#5a3a2a;--accent-ink:#ffd3b8;--ok-soft:#2d4a2a;--ok-ink:#b7e8a3;
--rule-a:#ffb347;--rule-b:#ff6b6b;--heat1:#5a4120;--heat2:#8a5a1a;--heat3:#e08a3a;--heat4:#ffa26b;--heat-host:#6ee38a;--heat-mark:#221a1f}}
:root[data-palette="quiet"]{
--radius-ctl:0px;--radius-pill:0px;--chart-1:#4f5e42;--chart-2:#b8604a;--chart-3:#2f425a;--chart-4:#8a7a3a;--chart-5:#6b4a7a;
--bg:#f4f1ec;--surface:#fbfaf7;--raised:#ebe7df;--fg:#2b2924;--muted:#66625a;--line:#dcd7cd;--field:#878278;
--sel:#e9e4da;--accent:#4f5e42;--btn:#2b2924;--btn-hover:#44413a;--btn-fg:#f8f6f2;--focus:#4f5e42;--attn:#954535;
--attn-soft:#f1dfd8;--attn-ink:#6b2f22;--accent-soft:#e6e9df;--accent-ink:#3a4530;--ok-soft:#e3e8dc;--ok-ink:#3a4530;
--rule-a:#dcd7cd;--rule-b:#dcd7cd;--heat1:#e3e0d6;--heat2:#c5c0b2;--heat3:#878278;--heat4:#4f5e42;
--heat-host:#2e6e5e;--heat-mark:#fbfaf7;--radius:0px;
--s5:32px;--s6:48px}
@media screen and (prefers-color-scheme:dark){:root:not([data-theme="light"])[data-palette="quiet"]{
--chart-1:#aab89a;--chart-2:#db7e68;--chart-3:#c3d3e7;--chart-4:#c9b35e;--chart-5:#dccbe5;
--bg:#1b1a18;--surface:#201f1c;--raised:#2a2825;--fg:#ebe7df;--muted:#aaa59b;--line:#35332f;--field:#807b72;
--sel:#2f2d29;--accent:#aab89a;--btn:#ebe7df;--btn-hover:#ffffff;--btn-fg:#1b1a18;--focus:#aab89a;--attn:#e0917f;
--attn-soft:#432a24;--attn-ink:#f2c3b8;--accent-soft:#2d3228;--accent-ink:#cdd7c2;--ok-soft:#2a3326;--ok-ink:#bfd0b0;
--rule-a:#35332f;--rule-b:#35332f;--heat1:#3d3b36;--heat2:#5e5b52;--heat3:#8f8a80;--heat4:#aab89a;--heat-host:#7fcbb0;--heat-mark:#1b1a18}}
@media screen{:root[data-theme="dark"][data-palette="quiet"]{
--chart-1:#aab89a;--chart-2:#db7e68;--chart-3:#c3d3e7;--chart-4:#c9b35e;--chart-5:#dccbe5;
--bg:#1b1a18;--surface:#201f1c;--raised:#2a2825;--fg:#ebe7df;--muted:#aaa59b;--line:#35332f;--field:#807b72;
--sel:#2f2d29;--accent:#aab89a;--btn:#ebe7df;--btn-hover:#ffffff;--btn-fg:#1b1a18;--focus:#aab89a;--attn:#e0917f;
--attn-soft:#432a24;--attn-ink:#f2c3b8;--accent-soft:#2d3228;--accent-ink:#cdd7c2;--ok-soft:#2a3326;--ok-ink:#bfd0b0;
--rule-a:#35332f;--rule-b:#35332f;--heat1:#3d3b36;--heat2:#5e5b52;--heat3:#8f8a80;--heat4:#aab89a;--heat-host:#7fcbb0;--heat-mark:#1b1a18}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;font-family:var(--font);font-size:var(--t-base);line-height:1.5;color:var(--fg);background:var(--bg)}
h1,h2,h3,bdi{overflow-wrap:anywhere}
h1{font-size:var(--t-2xl);line-height:1.2;margin:0 0 var(--s3)}
h2{font-size:var(--t-xl);line-height:1.25;margin:0 0 var(--s3)}
h3{font-size:var(--t-lg);line-height:1.3;margin:0 0 var(--s2)}
p,ul,ol{margin:0 0 var(--s3)}
.card>form{margin:0 0 var(--s3)}
img{max-width:100%;height:auto}
a{color:var(--accent);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:2px}
a:hover{color:var(--accent-ink);text-decoration-thickness:2px}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.skip{position:absolute;left:var(--s2);top:-200px;z-index:10;padding:var(--s3) var(--s4);background:var(--surface);
color:var(--fg);border:1px solid var(--line);border-radius:var(--radius)}
.skip:focus{top:var(--s2)}
header.site{background:var(--surface)}
header.site::after{content:"";display:block;height:4px;
background:linear-gradient(90deg,var(--rule-a) 0 60%,var(--rule-b) 60% 100%)}
header.site .bar{max-width:var(--width);margin:0 auto;padding:var(--s3) var(--s4);display:flex;flex-wrap:wrap;
gap:var(--s2) var(--s4);justify-content:space-between;align-items:center}
header.site .brand{font-size:var(--t-lg);font-weight:700}
header.site .account{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s3);align-items:center;color:var(--muted);
font-size:var(--t-sm)}
header.site .roles{display:flex;flex-wrap:wrap;gap:var(--s1)}
header.site form{margin:0}
header.site .brand small{font-size:var(--t-sm);font-weight:500;color:var(--muted);margin-left:var(--s1)}
/* The account button and its menu (accountMenu.ts): a <details>, so it opens with no script. */
header.site{position:relative;z-index:5}
.acct{position:relative;margin:0 0 0 auto}
.acct>summary{display:inline-flex;align-items:center;gap:var(--s2);min-height:40px;padding:3px var(--s3) 3px 3px;
border:1px solid var(--line);border-radius:var(--radius-pill);background:var(--surface);color:var(--fg);font-weight:600;
cursor:pointer;list-style:none;white-space:nowrap}
.acct>summary::-webkit-details-marker{display:none}
.acct>summary::after{content:"";width:.4em;height:.4em;border:solid currentColor;border-width:0 2px 2px 0;
transform:translateY(-2px) rotate(45deg)}
.acct[open]>summary::after{transform:translateY(1px) rotate(-135deg)}
.acct>summary:hover,.acct[open]>summary{background:var(--raised);border-color:var(--field)}
.acct .avatar{display:inline-grid;place-items:center;width:32px;height:32px;border-radius:50%;background:var(--btn);
color:var(--btn-fg);font-size:var(--t-sm);font-weight:700}
.acct .name{max-width:10rem;overflow:hidden;text-overflow:ellipsis}
.acct.here>summary{border-color:var(--fg);box-shadow:0 0 0 1px var(--fg)}
.acct-menu .item[aria-current="page"]{color:var(--fg);font-weight:700;background:var(--raised)}
.acct-menu{position:absolute;right:0;top:calc(100% + var(--s2));z-index:20;width:min(290px,calc(100vw - 2 * var(--s3)));
padding:var(--s3);background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);
box-shadow:0 12px 32px rgb(29 21 39 / .18);color:var(--fg);font-size:var(--t-base)}
.acct-menu .who{display:grid;gap:var(--s1);justify-items:start;overflow-wrap:anywhere}
.acct-menu .who strong{font-size:var(--t-base)}
.acct-menu .roles{display:flex;flex-wrap:wrap;gap:var(--s1)}
.acct-menu .sec{border-top:1px solid var(--line);margin-top:var(--s3);padding-top:var(--s2)}
.acct-menu .prefs{display:grid;grid-template-columns:auto auto;justify-content:space-between;align-items:center;
gap:var(--s2);font-size:var(--t-sm);color:var(--muted)}
.acct-menu .prefs:has(>.theme-toggle[hidden]){display:none}
.acct-menu .palette-pick{grid-column:1/-1;display:flex;justify-content:space-between}
.acct-menu .palette-pick[hidden]{display:none}
.acct-menu .item{display:flex;align-items:center;width:100%;min-height:var(--tap);padding:0 var(--s2);border:0;
border-radius:var(--radius-ctl);background:transparent;color:var(--fg);font:inherit;font-weight:500;
justify-content:flex-start;
text-decoration:none;box-shadow:none;cursor:pointer}
.acct-menu .item:hover{background:var(--raised);color:var(--fg)}
@media (prefers-reduced-motion:no-preference){.acct[open]>.acct-menu{animation:acct-in .12s ease-out}
@keyframes acct-in{from{opacity:0;transform:translateY(-4px)}}}
:root[data-palette] .acct-menu button.item{border:0;box-shadow:none;transform:none}
.ico{width:24px;height:24px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;
stroke-linejoin:round}
/* The host site's pages sit in the header on a computer and in a bar along the bottom on a phone. */
header.site.with-nav .bar{flex-wrap:nowrap;padding-top:0;padding-bottom:0;min-height:56px;justify-content:flex-start}
header.site.with-nav .brand{white-space:nowrap}
header.site.with-nav nav.site{flex:1;min-width:0;align-self:stretch;display:flex;padding:0;border:0;background:transparent}
header.site.with-nav nav.site::after{content:none}
header.site.with-nav nav.site .tabs{flex:1;min-width:0;flex-wrap:nowrap;max-width:none;margin:0;padding:0;overflow-x:auto;
scrollbar-width:none}
header.site.with-nav nav.site .ico{display:none}
/* Up to 1000px, beside the links, the account button is the initial and its caret, so five links always fit.
   A header with no links (staff) has the room and keeps the name down to 480px. */
@media (max-width:999.98px){header.site.with-nav .acct>summary{gap:var(--s1);padding:3px var(--s2) 3px 3px}
header.site.with-nav .acct .name{display:none}}
/* On a phone no header has the room: the name would wrap the button under the group's name. */
@media (max-width:479.98px){header.site .acct>summary{gap:var(--s1);padding:3px var(--s2) 3px 3px}
header.site .acct .name{display:none}}
@media (max-width:899.98px) and (min-width:800px){header.site.with-nav .bar{gap:var(--s2)}
header.site.with-nav nav.site a{padding:0 var(--s2)}}
@media (max-width:799.98px){header.site.with-nav .bar{min-height:52px}
body.has-bar>nav.site.sections,header.site.with-nav nav.site{position:fixed;left:0;right:0;bottom:0;z-index:6;background:var(--surface);
border-top:1px solid var(--line);padding:var(--s1) var(--s1) calc(var(--s1) + env(safe-area-inset-bottom,0px))}
body.has-bar>nav.site.sections .tabs,header.site.with-nav nav.site .tabs{flex:1;gap:0}
body.has-bar>nav.site.sections .tabs>a,body.has-bar>nav.site.sections summary,header.site.with-nav nav.site a{flex:1 1 0;
min-width:0;flex-direction:column;justify-content:center;gap:2px;min-height:52px;
padding:var(--s1) 2px;border:0;border-radius:10px;font-size:.6875rem;font-weight:600;line-height:1.2}
body.has-bar>nav.site.sections [aria-current],header.site.with-nav nav.site a[aria-current="page"]{color:var(--accent)}
body.has-bar>nav.site.sections .ico,header.site.with-nav nav.site .ico{display:block}
body.has-bar main{padding-bottom:calc(88px + env(safe-area-inset-bottom,0px))}
/* Keyboard focus and in-page links stop above the fixed bar, not under it. */
html:has(body.has-bar){scroll-padding-bottom:calc(72px + env(safe-area-inset-bottom,0px))}}
@media (max-width:359.98px){body.has-bar>nav.site.sections .tabs>a,body.has-bar>nav.site.sections summary,
header.site.with-nav nav.site a{font-size:.5625rem;letter-spacing:-.02em;padding-left:0;padding-right:0}}
.acct.appear>summary{gap:6px;padding:0 var(--s3);border-color:transparent;background:transparent;color:var(--muted);
font-size:var(--t-sm);font-weight:600;line-height:1}
.acct.appear>summary::after{content:none}
.acct.appear>summary:hover,.acct.appear[open]>summary{color:var(--fg);background:var(--raised);border-color:var(--field)}
.acct.appear .icon{display:block;flex:none;width:18px;height:18px}
.acct.appear .name{display:block;line-height:18px}
@media (max-width:479.98px){header.site .acct.appear>summary{width:40px;padding:0;justify-content:center}}
/* Shown only once APPEARANCE_READY_SCRIPT has run: with scripts off, in any browser, it would open nothing. */
.acct.appear{display:none}
.can-appear .acct.appear{display:block}
body.signin-page{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}
body.signin-page main{flex:1;box-sizing:border-box;width:100%;display:grid;place-items:start center;padding-top:var(--s6)}
.signin-card{box-sizing:border-box;width:100%;max-width:420px;margin:0;padding:32px 28px;display:grid;justify-items:center;
text-align:center;border-radius:20px;box-shadow:0 8px 30px rgba(0,0,0,.06)}
.signin-card h1{margin:12px 0 6px;font-size:1.625rem}
.signin-card .lede{margin:0 0 20px;color:var(--muted);max-width:32ch}
/* The line after the greeting on the signed-in page; a notice keeps its own spacing. */
.signin-card .lede+p:not(.note){margin:-12px 0 20px;max-width:32ch}
.signin-card .button.go{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:100%;
min-height:48px;font-size:1rem}
.signin-card .small{margin:16px 0 0;font-size:var(--t-sm);color:var(--muted);max-width:36ch}
.signin-card .note{box-sizing:border-box;width:100%;margin:0 0 16px;text-align:left}
.signin-card form{margin:0}
.signin-card .go+.go{margin-top:var(--s2)}
.signin-foot{padding:var(--s4);text-align:center;font-size:var(--t-sm);color:var(--muted)}
/* Quiet has no boxes: the sign-in card is only its contents, centered. */
:root[data-palette="quiet"] body.signin-page .signin-card{border:0;box-shadow:none;padding:var(--s4) 0}
@media (max-width:520px){body.signin-page main{padding-top:var(--s5)}.signin-card{padding:28px 20px}}
/* On paper: no account or Appearance button (the second needs the weight of the rule that shows it), and the
   sign-in card is only its words at the top of the sheet. */
@media print{header.site.with-nav nav.site,header.site .acct,.can-appear header.site .acct.appear{display:none}
body.has-bar main{padding-bottom:0}body.signin-page{min-height:0;display:block}.signin-card{box-shadow:none}}
.theme-toggle{display:inline-flex;border:1px solid var(--line);border-radius:var(--radius-pill);padding:2px;gap:2px}
.theme-toggle[hidden]{display:none}
.theme-toggle button{min-height:32px;padding:0 var(--s3);border:0;border-radius:var(--radius-pill);
background:transparent;color:var(--muted);
  font:inherit;font-size:var(--t-sm);cursor:pointer}
.theme-toggle button:hover{color:var(--fg);background:var(--sel)}
.theme-toggle button[aria-pressed="true"]{color:var(--accent-ink);background:var(--accent-soft);font-weight:600}
.palette-pick{display:inline-flex;align-items:center;gap:var(--s2);font-size:var(--t-sm);color:var(--muted)}
.palette-pick[hidden]{display:none}
.palette-pick select{min-height:32px;padding:0 var(--s2);border-radius:var(--radius-pill);font-size:var(--t-sm);color:var(--fg)}
/* Site nav (ui/nav.ts accordionNav): top-level links and details groups. Without scripting an open group takes its
   own row with its links under the summary; with scripting (KIT_SCRIPT keeps one group open) the open group's links
   are a second row under the bar, and the bar always reserves that row (an empty band when no group is open), so
   opening or closing a group never moves the page. */
nav.site{position:relative;background:var(--surface);border-bottom:1px solid var(--line)}
nav.site .tabs{display:flex;flex-wrap:wrap;gap:0 var(--s1);max-width:var(--width);margin:0 auto;padding:0 var(--s2)}
nav.site details{margin:0}
nav.site a,nav.site summary{flex:0 0 auto;display:inline-flex;align-items:center;gap:var(--s2);min-height:var(--tap);
padding:0 var(--s3);color:var(--muted);text-decoration:none;white-space:nowrap;font-weight:500;
border-bottom:3px solid transparent}
nav.site summary{list-style:none;cursor:pointer}
nav.site summary::-webkit-details-marker{display:none}
nav.site summary::after{content:"";width:.4em;height:.4em;border:solid currentColor;border-width:0 2px 2px 0;
transform:translateY(-2px) rotate(45deg)}
nav.site details[open]>summary::after{transform:translateY(2px) rotate(-135deg)}
nav.site a:hover,nav.site summary:hover{color:var(--fg);background:var(--raised)}
nav.site a[aria-current="page"],nav.site summary.here{color:var(--fg);font-weight:700;border-bottom-color:var(--accent)}
nav.site details[open]>summary{color:var(--fg)}
nav.site a:focus-visible,nav.site summary:focus-visible{outline-offset:-3px}
nav.site details[open]{flex-basis:100%}
nav.site .nav-sub{display:flex;flex-wrap:wrap;gap:0 var(--s1);padding-left:var(--s4)}
@media (scripting:enabled){nav.site{padding-bottom:calc(var(--tap) + 1px)}
nav.site::after{content:"";position:absolute;left:0;right:0;bottom:0;height:var(--tap);background:var(--raised);
border-top:1px solid var(--line)}
nav.site details[open]{flex-basis:auto}
nav.site .nav-sub{position:absolute;z-index:1;left:0;right:0;bottom:0;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin;
padding:0 max(var(--s2),calc((100% - var(--width)) / 2 + var(--s2)));background:var(--raised);
border-top:1px solid var(--line)}
nav.site .nav-sub a{font-size:var(--t-sm)}}
@media (max-width:479.98px){nav.site a,nav.site summary{padding:0 var(--s2)}}
/* The staff site on a phone (ui/sectionBar.ts). The bar itself is the host site's, above: the rules it shares are
   written there. Here: the menu rows give way to one row, the pages of the section you are in, and each bar button
   opens its section's pages as a sheet over the bar. A <details>, so it opens with no script; the dimmed page behind
   the sheet is part of the button, so a tap on it closes the sheet. Nothing below applies from 800px up. */
nav.site.sections{display:none}
@media screen and (max-width:799.98px){body.has-bar>nav.site.sections{display:flex;border-bottom:0}
/* Forms here have tall boxes, and a browser scrolls only to the line you type on: leave room for the rest. */
html:has(body.has-bar>nav.site.sections){scroll-padding-bottom:calc(124px + env(safe-area-inset-bottom,0px))}
/* With larger text the labels grow until they would touch. At the usual size the first value is the smaller one. */
body.has-bar>nav.site.sections .tabs>a,body.has-bar>nav.site.sections summary{font-size:min(.6875rem,4.2vw)}
body.has-bar>nav.site:not(.sections){padding-bottom:0}
body.has-bar>nav.site:not(.sections)::after,body.has-bar>nav.site.sections::after,
body.has-bar>nav.site.sections summary::after{content:none}
body.has-bar>nav.site:not(.sections):not(:has(summary.here)){display:none}
body.has-bar>nav.site:not(.sections) .tabs{display:block;padding:0}
body.has-bar>nav.site:not(.sections) .tabs>a,body.has-bar>nav.site:not(.sections) summary,
body.has-bar>nav.site:not(.sections) details:not(:has(>summary.here)){display:none}
body.has-bar>nav.site:not(.sections) details:has(>summary.here)::details-content{display:block;content-visibility:visible}
body.has-bar>nav.site:not(.sections) .nav-sub{position:static;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;
padding:0 var(--s2);background:var(--raised);border-top:0}
body.has-bar>nav.site:not(.sections) .nav-sub a{font-size:var(--t-sm)}
body.has-bar>nav.site.sections .tabs{min-width:0;flex-wrap:nowrap;max-width:none;margin:0;padding:0}
body.has-bar>nav.site.sections details,body.has-bar>nav.site.sections details[open]{flex:1 1 0;min-width:0}
body.has-bar>nav.site.sections summary{display:flex;box-sizing:border-box;width:100%}
body.has-bar>nav.site.sections details[open]>summary{color:var(--accent-ink);background:var(--accent-soft)}
body.has-bar>nav.site.sections details[open]>summary::before{content:"";position:absolute;left:0;right:0;bottom:100%;height:100vh;
background:rgb(11 9 18 / .4);cursor:default}
body.has-bar>nav.site.sections .sheet{position:absolute;left:0;right:0;bottom:100%;box-sizing:border-box;
max-height:calc(100vh - 120px);max-height:calc(100dvh - 120px);overflow-y:auto;padding:var(--s3) var(--s4) var(--s4);
background:var(--surface);border-top:1px solid var(--line);border-radius:16px 16px 0 0;
box-shadow:0 -12px 24px rgb(11 9 18 / .18)}
body.has-bar>nav.site.sections .sheet h2{margin:0 0 var(--s1);font-size:var(--t-sm);font-weight:600;color:var(--muted)}
body.has-bar>nav.site.sections .sheet a{display:flex;min-height:48px;margin:0;padding:0 var(--s3);border:0;border-radius:0;color:var(--fg);
font-size:var(--t-base);white-space:normal}
body.has-bar>nav.site.sections .sheet a+a{border-top:1px solid var(--line)}
body.has-bar>nav.site.sections .sheet a[aria-current="page"]{color:var(--accent);font-weight:700}
body.has-bar>nav.site.sections .sheet a:hover{background:var(--raised)}}
@media (max-width:359.98px){body.has-bar>nav.site.sections .tabs>a,body.has-bar>nav.site.sections summary{
font-size:min(.5625rem,4.2vw)}}
main{display:block;max-width:var(--width);margin:0 auto;padding:var(--s5) var(--s4) var(--s6)}
main:focus{outline:none}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:var(--s4);
margin-bottom:var(--s4)}
.card>:last-child{margin-bottom:0}
@media (min-width:640px){.card{padding:var(--s5)}}
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:var(--s2);min-height:var(--tap);
padding:var(--s2) var(--s4);font:inherit;font-weight:600;line-height:1.25;text-align:center;text-decoration:none;
color:var(--btn-fg);background:var(--btn);border:1px solid var(--btn);border-radius:var(--radius-ctl);cursor:pointer;
transition:transform 150ms ease,background-color 150ms ease}
button:hover,.button:hover{color:var(--btn-fg);background:var(--btn-hover);border-color:var(--btn-hover)}
/* On paper: browsers leave the fill out, so the text must not count on it. Before .ghost and the rest, which keep theirs. */
@media print{button,.button,button:hover,.button:hover{color:#000;background:#fff;border-color:#000}}
button:active,.button:active{transform:scale(.97)}
button:disabled{opacity:.6;cursor:not-allowed;transform:none}
.ghost,.secondary,.danger{color:var(--accent);background:transparent;border-color:var(--line)}
.ghost:hover,.secondary:hover{color:var(--accent);background:var(--sel);border-color:var(--field)}
.danger{color:var(--attn)}
.danger:hover{color:var(--attn-ink);background:var(--attn-soft);border-color:var(--attn)}
input,select,textarea{font:inherit;color:var(--fg);background:var(--surface);border:1px solid var(--field);
border-radius:var(--radius-ctl);padding:var(--s2) var(--s3);max-width:100%}
input,select{min-height:var(--tap)}
textarea{display:block;width:100%;min-height:var(--tap);margin-top:var(--s1)}
label.field{display:block}
input[type="checkbox"],input[type="radio"]{min-height:0;width:20px;height:20px;accent-color:var(--btn)}
input:focus-visible,select:focus-visible,textarea:focus-visible{outline-offset:1px}
::placeholder{color:var(--muted);opacity:1}
summary{cursor:pointer;padding:10px 0;font-weight:600}
details{margin-top:var(--s2)}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:var(--s2) var(--s3);border-bottom:1px solid var(--line);vertical-align:top;
overflow-wrap:anywhere}
th{font-size:var(--t-sm);font-weight:600;color:var(--muted)}
td ul{margin:var(--s1) 0 0;padding-left:var(--s4)}
.rank-inline{display:none}
.table-scroll{overflow-x:auto;max-width:100%;margin:0 0 var(--s3);border:1px solid var(--line);border-radius:var(--radius-ctl)}
.table-scroll th,.table-scroll td{white-space:nowrap;overflow-wrap:normal}
.table-scroll tr:last-child td{border-bottom:0}
canvas.ban-preview{display:block;max-width:96px;height:auto;border-radius:8px}
form[data-ban-photo] input[type="file"]{width:100%;min-width:0}
/* The Banned page: one slim row per ban (a grid: columns on a computer, a compact list on a phone). Every form is in a
   pop-up (ui/modal): Add a ban beside the heading, Manage or Details at the end of each row. */
.ban-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2) var(--s3);
margin:0 0 var(--s2)}
.ban-top h1{margin:0}
.ban-face{flex:none;box-sizing:border-box;display:block;width:44px;height:44px;border-radius:8px;object-fit:cover}
.ban-face.none{display:flex;align-items:center;justify-content:center;color:var(--muted);background:var(--surface);
border:2px dashed var(--field);font-weight:700;font-size:var(--t-sm);line-height:1}
.ban-face.lg{width:96px;height:96px}
.ban-face.none.lg{font-size:1.4rem}
.ban-who{display:flex;gap:var(--s3);align-items:flex-start;min-width:0}
.ban-who>div{min-width:0}
.ban-who .nm{font-weight:600;overflow-wrap:anywhere}
.ban-who .id{color:var(--muted);font-size:var(--t-sm);white-space:nowrap}
.ban-notes{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.ban-list{margin:0 0 var(--s3);padding:0;list-style:none;border-top:1px solid var(--line)}
.ban-list>li{position:relative;display:grid;grid-template-columns:minmax(0,2.3fr) 7rem minmax(0,2fr) 6.5rem;
gap:var(--s2) var(--s4);align-items:center;padding:var(--s2) 0;border-bottom:1px solid var(--line)}
.ban-list.lifted>li{grid-template-columns:minmax(0,2fr) 7rem 9.5rem minmax(0,2fr) 6.5rem}
.ban-list>li.hd{color:var(--muted);font-size:var(--t-sm);font-weight:600}
.ban-list .lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.ban-list .c-date{white-space:nowrap}
.ban-list .c-lift .by{display:block;color:var(--muted);font-size:var(--t-sm)}
.ban-list .c-act{justify-self:end}
@media (max-width:719.98px){.ban-list>li.hd{display:none}
.ban-list.lifted>li,.ban-list>li{grid-template-columns:minmax(0,1fr) auto;gap:var(--s1) var(--s3);align-items:start;
padding:var(--s3) 0}
.ban-list .c-who{grid-column:1}
.ban-list .c-act{grid-column:2;grid-row:1}
.ban-list .c-date,.ban-list .c-notes,.ban-list .c-lift{grid-column:1 / -1;font-size:var(--t-sm);color:var(--muted);
padding-left:calc(44px + var(--s3))}
.ban-list .c-notes:empty{display:none}
.ban-list .c-lift .by{display:inline}
.ban-list .no-date{display:none}
.ban-list .lbl{position:static;width:auto;height:auto;overflow:visible;clip-path:none}}
/* Without JavaScript a pop-up opens in place: give it the whole row, not the button's column. */
.ban-list>li:has(details.ui-modal[open])>.c-act{grid-column:1 / -1;grid-row:auto;justify-self:stretch}
.ban-sec{margin:var(--s4) 0 0;padding:var(--s3) 0 0;border-top:1px solid var(--line)}
.ban-sec:first-child{margin-top:0;padding-top:0;border-top:0}
.ban-sec h3{margin:0 0 var(--s2);font-size:1rem}
.ban-sec details.ui-collapsible{margin:0}
.ban-photo-row{display:flex;gap:var(--s3);align-items:flex-start}
.ban-photo-row>div{flex:1;min-width:0}
.ban-photo-row p{margin:0 0 var(--s2)}
.ban-record{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--s1) var(--s3);margin:0 0 var(--s2)}
.ban-record dt{color:var(--muted);font-size:var(--t-sm);padding-top:2px}
.ban-record dd{margin:0;overflow-wrap:anywhere}
/* A ban's other accounts and names: tags that wrap, each its own box so a long name breaks inside it. A tag's
   Remove is a details: the question opens inside the tag, on its own line. */
.ban-tags{display:flex;flex-direction:column;align-items:flex-start;gap:var(--s1);margin:0 0 var(--s2);padding:0;list-style:none;
font-size:var(--t-sm)}
.ban-who .ban-tags{margin:var(--s1) 0 0}
.ban-tag{display:flex;flex-wrap:wrap;align-items:center;gap:0 var(--s2);box-sizing:border-box;max-width:100%;min-width:0;
padding:2px var(--s2);border-radius:var(--radius-ctl);color:var(--muted);background:var(--raised);font-weight:600;
line-height:1.4;overflow-wrap:anywhere}
.ban-tag>span{min-width:0}
.ban-tag-remove{margin:0}
.ban-tag-remove>summary{padding:4px;color:var(--attn);cursor:pointer;list-style:none}
.ban-tag-remove>summary::-webkit-details-marker{display:none}
.ban-tag-remove>summary:hover{text-decoration:underline}
.ban-tag-remove[open]{flex:1 0 100%}
.ban-tag-remove p{margin:0 0 var(--s2);font-weight:400}
.ban-tag-remove form{margin:0 0 var(--s2)}
@media (max-width:767px),(pointer:coarse){.ban-tag-remove>summary{display:flex;align-items:center;min-height:44px;padding:0}}
/* The step before a ban of someone with an event to come: two choices, each in its own box. */
.ban-pick{margin:var(--s3) 0 0;padding:var(--s3);border:1px solid var(--line);border-radius:var(--radius-ctl)}
.ban-pick>p{margin:0 0 var(--s2)}
.ban-pick>ul{margin:0 0 var(--s3);padding-left:var(--s4)}
.ban-next>ul{margin:0;padding-left:var(--s4)}
.ui-dialog-body>.note>p:last-child{margin-bottom:0}
.ui-dialog-body>.note{margin-top:0}
.ui-dialog form.ban-add{margin:0 0 var(--s4)}
.ui-dialog form.ban-add label.field input,.ui-dialog form.ban-add label.field select{max-width:none}
form.ban-add label.check{display:flex;gap:var(--s2);align-items:center;min-height:44px;margin:0 0 var(--s2)}
form.ban-add label.check input{flex:none}
@media (min-width:720px){.ban-manage{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr);gap:0 var(--s5)}
.ban-manage>.ban-sec:nth-child(2){margin-top:0;padding-top:0;border-top:0}}
/* The Banned page's Reference view (Leadership): big photo cards, two across in a narrow window, four on a computer. */
.banref-head{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);margin:0 0 var(--s2)}
.banref-head h2{margin:0}
.banref-tools{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);margin:0 0 var(--s3)}
.banref-tools label{display:flex;align-items:center;gap:var(--s2);flex:1 1 14rem;min-width:0;font-weight:600}
.banref-tools input[type="search"]{flex:1 1 8rem;min-width:0}
.banref-count{color:var(--muted);font-size:var(--t-sm)}
.banref-none,.banref-empty{margin:var(--s3) 0 0}
.banref-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--s2);margin:0;padding:0;list-style:none}
.banref-grid>li{display:flex;flex-direction:column;min-width:0;background:var(--raised);border:1px solid var(--line);
border-radius:var(--radius-ctl);overflow:hidden}
.banref-photo,.banref-nophoto{display:block;width:100%;height:auto;aspect-ratio:1}
.banref-photo{object-fit:cover}
.banref-nophoto{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;color:var(--muted);
background:var(--surface);border-bottom:2px dashed var(--field);line-height:1.1}
.banref-nophoto b{font-size:2.2rem;letter-spacing:.04em}
.banref-nophoto small{font-size:.8rem;font-weight:600}
.banref-body{display:grid;gap:var(--s1);min-width:0;padding:var(--s2)}
.banref-name{font-weight:700;line-height:1.25;overflow-wrap:anywhere}
.banref-aka,.banref-accounts{color:var(--muted);font-size:var(--t-sm);overflow-wrap:anywhere}
.banref-aka ul{margin:0;padding:0;list-style:none;color:var(--fg)}
.banref-meta{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2);color:var(--muted);font-size:var(--t-sm)}
@media (max-width:520px){.banref-count{flex:1 0 100%}}
@media (min-width:640px){.banref-grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s3)}
.banref-body{padding:var(--s2) var(--s3) var(--s3)}}
@media (min-width:1024px){.banref-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
/* Photo checks (routes/photoChecks.ts). The number ticked is counted here until the page script writes it, so it is
   right with scripts off too. The line with the number stays in view, above a phone's bar; the button comes after the
   last person. */
.kp-tools{display:flex;flex-wrap:wrap;align-items:end;justify-content:space-between;gap:var(--s2) var(--s4);margin:0 0 var(--s2)}
.kp-tools label{flex:1 1 14rem;max-width:26rem;min-width:0}
.kp-tools label input{display:block;box-sizing:border-box;width:100%;margin-top:var(--s1)}
.kp-shown{margin:0;font-size:var(--t-sm)}.kp-shown:empty{display:none}
form[data-kp]{counter-reset:kp;margin:0}
.kp-tick input:checked{counter-increment:kp}
.kp-n:empty::before{content:counter(kp)}
ul.kp-list,ul.kp-saves{list-style:none;margin:0;padding:0}
ul.kp-list>li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);padding:var(--s3) 0;
border-bottom:1px solid var(--line)}
form[data-kp] ul.kp-list>li:last-child{border-bottom:0}
ul.kp-list>li[hidden]{display:none}
ul.kp-list+p{margin:var(--s3) 0 0}
.kp .note>:last-child{margin-bottom:0}
.kp button.sr-only{min-height:0;padding:0;border:0}
ul.kp-list form{margin:0}
.kp-photo{flex:none;width:64px;height:64px;border-radius:12px;object-fit:cover;background:var(--raised)}
img.kp-photo{position:relative}
/* Only a picture that did not load draws this, over the browser's broken-picture sign. */
img.kp-photo::after{content:"No photo";position:absolute;inset:0;display:grid;place-items:center;background:var(--raised);
color:var(--muted);font-size:.75rem;text-align:center}
span.kp-photo{display:grid;place-items:center;box-sizing:border-box;border:1px solid var(--line);color:var(--muted);
font-size:.75rem;text-align:center}
.kp-who{flex:1 1 6rem;min-width:0;display:grid;gap:2px;overflow-wrap:anywhere}
.kp-who strong a{color:inherit}
.kp-lost{color:var(--attn-ink)}.kp-lost[hidden]{display:none}
.kp-tick{display:inline-flex;align-items:center;gap:var(--s2);min-height:var(--tap);margin-left:auto;font-weight:600;cursor:pointer}
.kp-tick input{flex:none;width:24px;height:24px;margin:0}
.kp-tick input:disabled+span{color:var(--muted)}
.kp-foot{position:sticky;bottom:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;
gap:var(--s2) var(--s4);padding:var(--s3) 0;background:var(--surface);border-top:1px solid var(--line)}
.kp-foot p{flex:1 1 9rem;margin:0}
.kp-save{margin:var(--s4) 0 0}.kp-save button{width:100%}
@media (min-width:640px){.kp-save button{width:auto;min-width:16rem}}
html:has(.kp-foot){scroll-padding-bottom:7rem}
@media screen and (max-width:799.98px){body.has-bar .kp-foot{bottom:calc(60px + env(safe-area-inset-bottom,0px))}
html:has(body.has-bar>nav.site.sections):has(.kp-foot){scroll-padding-bottom:calc(64px + 9rem + env(safe-area-inset-bottom,0px))}}
@media (max-height:420px){.kp-foot{position:static}}
.kp-saves>*{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2) var(--s4);
padding:var(--s3) 0;border-bottom:1px solid var(--line)}
ul.kp-saves>li:last-child{border-bottom:0;padding-bottom:0}
.kp-saves form{margin:0}.kp-acts{display:flex;flex-wrap:wrap;gap:var(--s2)}
@media (min-width:800px){ul.kp-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:var(--s5)}}
/* New members (Leadership): people to check beside the ban, then everyone else as a list. */
.nm-list{list-style:none;margin:0;padding:0}
.nm-list li{display:flex;align-items:center;gap:var(--s3);padding:var(--s2) 0;border-top:1px solid var(--line)}
.nm-list li>div{flex:1;min-width:0}.nm-list b,.nm-list small{display:block;overflow-wrap:anywhere}
.nm-list small,.nm-pair small{color:var(--muted);font-size:var(--t-sm)}
.banref-head h1{margin:0}
.nm-list a,.nm-pair a{display:inline-flex;align-items:center;min-height:var(--tap)}
.nm-face{display:flex;align-items:center;justify-content:center;flex:none;width:56px;height:56px;object-fit:cover;
border-radius:var(--radius-ctl);background:var(--raised);color:var(--muted);font-size:.75rem;line-height:1.3;text-align:center}
img.nm-face{position:relative}
/* Only a picture that did not load draws this, over the browser's broken-picture sign. */
img.nm-face::after{content:"No photo";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
background:var(--raised);color:var(--muted)}
.nm-checks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s3);margin:0 0 var(--s4);padding:0;list-style:none}
.nm-checks>li{border:1px solid var(--line);border-radius:var(--radius);padding:var(--s3)}
.nm-checks p{margin:var(--s2) 0 0}
.nm-pair{display:grid;grid-template-columns:1fr 1fr;gap:var(--s3);margin-top:var(--s2)}
.nm-pair>div{min-width:0}.nm-pair small,.nm-pair b{display:block;overflow-wrap:anywhere}
.nm-pair .nm-face{width:100%;max-width:140px;height:auto;aspect-ratio:1;margin-bottom:var(--s2);font-size:var(--t-sm)}
@media (max-width:899.98px){.nm-checks{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:640px){.nm-checks{grid-template-columns:minmax(0,1fr)}.nm-list a{font-size:var(--t-sm)}}
table.bans td.ban-date{white-space:nowrap;overflow-wrap:normal}
table.bans td.ban-fixed{overflow-wrap:normal}
/* Suspension records: short columns never break mid-word; text columns get room to wrap by words. */
table.records th,table.records td.rec-short,table.records td.rec-when,table.records td.rec-who{overflow-wrap:normal}
table.records td.rec-text,table.records td.rec-member,table.records td.rec-dates{overflow-wrap:break-word}
@media (min-width:640px){table.records .rec-short{white-space:nowrap;width:1%}
table.records th.rec-text{min-width:7rem}table.records th.rec-member{min-width:6rem}}
table.records .rec-actions{margin-top:var(--s2)}
.nowrap{white-space:nowrap}
/* "Signed in to Discord as NAME. Not you?" on staff pages: a form, for its sign-out button drawn as a link. */
form.signed-in-as{margin:0 0 var(--s3);color:var(--muted)}form.signed-in-as strong{overflow-wrap:anywhere}
:root:root button.as-link,:root:root button.as-link:hover,:root:root button.as-link:active{display:inline;min-height:0;padding:0;
border:0;border-radius:0;box-shadow:none;transform:none;background:transparent;color:var(--accent);font-weight:inherit;
white-space:nowrap;text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:2px}
:root:root .note button.as-link{color:inherit}
ul.rec-edits{margin:var(--s1) 0;font-size:var(--t-sm)}
/* No-shows with a button under each: room around the button. */
ul.mark-list>li{margin:0 0 var(--s3)}ul.mark-list form{margin:var(--s2) 0 0}
.mark-ask>:last-child{margin-bottom:0}
.mark-ask button.ghost{border-color:var(--field)}
.mark-why{margin:var(--s1) 0 0;overflow-wrap:anywhere}
/* Staff comments under a record's notes: one per block, its line breaks kept, long words broken. */
ul.rec-comments{list-style:none;margin:var(--s2) 0 0;padding:0;font-size:var(--t-sm)}
ul.rec-comments>li{margin:0 0 var(--s2);padding-left:var(--s2);border-left:2px solid var(--line);overflow-wrap:anywhere}
.rec-comment-text bdi{white-space:pre-wrap}
/* Host event tables (Date / Event / Type / ...). With columns (640px up), Date and Type break only
between words, never mid-word. On desktop (1024px up, the page at its full width) the Type label keeps
to one line and the date and time stack on two. In the upcoming-events table Status is a fixed 9rem
(its badges stack and wrap, so no announcement badge widens it) and Actions a fixed 24rem: room for
View on Meetup (mark and words) and Announce or Announced side by side, while a wider row (Try
announcing again, Cancel the announcement) wraps within it rather than widening the column for every
row (28rem would fit those too, but leaves Event under 90px); buttons never break mid-word. Event,
the one auto column, takes what is left and wraps. (A percentage width on Event instead would let the
browser shrink Actions below its 24rem.) Below 640px the rows are stacked and none of this applies. */
@media (min-width:640px){td.type,td .when{overflow-wrap:normal}}
@media (min-width:1024px){td.type,td .when{white-space:nowrap}
table.stack td .when{display:block}}
form.ban-add label.field{margin:0 0 var(--s3)}
form.ban-add label.field input,form.ban-add label.field select{display:block;width:100%;max-width:24rem;margin-top:var(--s1)}
code{overflow-wrap:anywhere}
[hidden]{display:none!important}
img.thumb{display:block;width:64px;max-width:100%;height:auto;aspect-ratio:1;object-fit:cover;border-radius:8px;
border:1px solid var(--line);background:var(--raised)}
figure{margin:0 0 var(--s5)}
h2.chart-title{font-size:var(--t-lg);margin:var(--s5) 0 var(--s2)}
figure:has(+ .chart-note){margin-bottom:var(--s2)}
.chart-note{margin:0 0 var(--s5);font-size:var(--t-sm)}
.muted{color:var(--muted)}
.badge{display:inline-block;font-size:var(--t-sm);font-weight:600;line-height:1.4;padding:2px var(--s2);
border-radius:var(--radius-pill);color:var(--muted);background:var(--raised);vertical-align:middle;white-space:nowrap}
.badge.neutral{color:var(--muted);background:var(--raised)}
.badge.attn{color:var(--attn-ink);background:var(--attn-soft)}
.badge.info{color:var(--accent-ink);background:var(--accent-soft)}
.badge.ok{color:var(--ok-ink);background:var(--ok-soft)}
.streak{white-space:nowrap;margin-right:var(--s2)}
.streak-best{display:block;font-size:var(--t-sm);font-weight:400}
@media (max-width:480px){dl.stats.profile{grid-template-columns:repeat(2,minmax(0,1fr))}}
.host-map{margin:0}
.host-map .map{height:22rem;margin:0 0 var(--s2);border:1px solid var(--line);border-radius:var(--radius-ctl);z-index:0}
.host-map figcaption{font-size:var(--t-sm);margin:0 0 var(--s3)}
.award-boards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(22rem,100%),1fr));gap:var(--s3);align-items:start}
.award-boards>.ui-collapsible{margin:0}
.award-detail{display:block;font-size:var(--t-sm)}
@media (min-width:640px){table.award-board th:first-child,table.award-board td:first-child{width:3.5rem;white-space:nowrap}
table.award-board th:last-child,table.award-board td:last-child{white-space:nowrap;text-align:right}}
.archive-months{list-style:none;padding:0;margin:0}
.archive-months li{padding:var(--s1) 0;border-bottom:1px solid var(--line)}
/* One medalist stays on one line; a name wider than the card is cut, not pushed off the page. Only the name's own
   <bdi> is cut (in the name's direction): the medal, the "You" badge and the count beside it stay whole. */
.archive-medalist{display:inline-flex;align-items:baseline;gap:.3em;max-width:100%;margin-right:var(--s3);white-space:nowrap;
  vertical-align:bottom}
.archive-medalist>*{flex:none}
.archive-medalist>.who{flex:0 1 auto;min-width:0}
.archive-medalist>.who a,.archive-medalist>.who bdi{display:block;min-width:0}
.archive-medalist>.who bdi{overflow:hidden;text-overflow:ellipsis}
table.leaderboard tr.phone-only,p.table-toggle.phone-only{display:none}
table.leaderboard tr.you-row,table.leaderboard tr.you-row td{background:var(--accent-soft)}
table.leaderboard .c-more,details.all-hosts.phone-only{display:none}
/* Leaderboard marks: a small drawing (ui/marks.ts, one sprite per page) and a number. The drawings carry their own
   colours, the same in light and dark, and a medal its place, so colour is never the only clue. */
.marks{display:inline-flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2);font-size:var(--t-sm);
  font-variant-numeric:tabular-nums;vertical-align:middle}
/* The gap keeps the place drawn on a medal clear of the count beside it. */
.marks>b,.marks>i{display:inline-flex;align-items:center;gap:3px;font-weight:600;white-space:nowrap}
.marks>i{color:var(--muted);font-style:normal}
/* 18px here and 20px below at the normal text size: in rem, so the marks grow with the words. */
.marks svg{flex:none;width:1.125rem;height:1.125rem}
/* One on its own in a line of text: it never makes the line taller. */
svg.mark{width:1.25rem;height:1.25rem;margin:-.1875rem 0;vertical-align:middle;position:relative;top:-.0625rem}
.marks-sprite{position:absolute;width:0;height:0}
/* Leaderboard rows, two lines each. A computer: the name with the medals under it, the streaks running now with the
   best ever under them in words, and the count at the end. These cells are only a phone's: what its opened row says,
   and the link. */
table.leaderboard td.c-detail,table.leaderboard td.c-link{display:none}
@media print{table.leaderboard td.c-link{display:none!important}}
@media (min-width:640px){table.leaderboard:not(.award-board) th{white-space:nowrap}
table.leaderboard:not(.award-board) td.c-place,table.leaderboard:not(.award-board) td.c-events{padding-top:calc(var(--s2) + 1px)}
table.leaderboard:not(.award-board) th.c-events,table.leaderboard:not(.award-board) td.c-events{text-align:right;padding-right:var(--s4)}
table.leaderboard:not(.award-board) td.c-events{font-weight:700;font-variant-numeric:tabular-nums}
table.leaderboard td.c-host .l2{display:flex;margin-top:3px}
/* The streaks under a name are a phone's: here they have their own column. */
table.leaderboard td.c-host .l2>i{display:none}
/* The flame and the gem stay side by side: a long name takes the wrap, never the pair. */
table.leaderboard td.c-st .marks{flex-wrap:nowrap}
table.leaderboard td.c-st .marks>i{color:var(--fg)}
table.leaderboard td.c-st .best{display:block;margin-top:3px;font-size:var(--t-sm);color:var(--muted)}
table.leaderboard td.c-st .none{font-size:var(--t-sm);color:var(--muted)}}
/* A tablet: the columns keep set widths, so a long name wraps inside its own cell and never squeezes the streaks
   into more lines (rows arriving a batch at a time then stay near the height of the bars that stood in for them).
   The widths grow with the text only up to a share of the screen: with text twice as large they would leave the
   name no room at all. What no longer fits then wraps in its own column.
   The streaks heading's smaller right padding keeps it on one line in Potluck. */
@media (min-width:640px) and (max-width:1023.98px){table.leaderboard:not(.award-board){table-layout:fixed;width:100%}
table.leaderboard:not(.award-board) th:nth-child(1){width:min(4rem,15vw)}
table.leaderboard:not(.award-board) th:nth-child(3){width:min(12rem,45vw - 96px);white-space:normal;padding-right:var(--s1)}
table.leaderboard:not(.award-board) th:nth-child(4){width:min(5rem,18vw)}
/* The flame and the gem may use the cell's own padding before the gem takes a second line. */
table.leaderboard:not(.award-board) td.c-st .marks{flex-wrap:wrap;margin-right:calc(-1*var(--s3))}
table.leaderboard:not(.award-board) td.c-host{overflow-wrap:anywhere}}
/* With room, the best ever stays on its one line; a tablet lets it wrap, so the name keeps some width. */
@media (min-width:1024px){table.leaderboard td.c-st .best{white-space:nowrap}}
/* "All N hosts", a batch at a time (LEADERBOARD_SCRIPT). While a batch is on its way its rows are grey bars in a
   row's shape and height, so nothing jumps when the hosts arrive. The bars do not move: nothing to turn off for
   reduced motion. */
.ph-bar{display:inline-block;width:8em;max-width:100%;height:.7em;border-radius:4px;vertical-align:middle;
  background:color-mix(in srgb,var(--muted) 28%,transparent)}
.ph-bar.sm{height:.55em}
.ph-bar.n{width:1.4em}
.ph-bar.a{width:9em}.ph-bar.b{width:6.5em}.ph-bar.c{width:11em}.ph-bar.d{width:7.5em}
.ph-bar.sm.a{width:5em}.ph-bar.sm.b{width:3.5em}.ph-bar.sm.c{width:12em}.ph-bar.sm.d{width:4.5em}
/* A tablet's rows are a line taller: the best ever takes two there. */
@media (min-width:640px){table.leaderboard tr.ph{height:86px}}
@media (min-width:1024px){table.leaderboard tr.ph{height:65px}}
.more-hosts{display:flex;flex-direction:column;align-items:center;gap:var(--s2);margin-top:var(--s3)}
.more-hosts>p{margin:0;text-align:center}
.more-hosts>[hidden]{display:none}
.more-count{font-size:var(--t-sm);color:var(--muted)}
.more-err{font-weight:600;color:var(--attn-ink)}
.more-hosts>button{width:100%;max-width:22rem}
/* Still a button while it waits, so focus stays on it: only quieter. */
.more-hosts>button[aria-disabled="true"]{opacity:.6;cursor:progress}
.marks-legend{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s4);margin:var(--s3) 0 var(--s2);font-size:var(--t-sm)}
.marks-legend>span{display:inline-flex;align-items:center;gap:var(--s1)}
/* "You are 23rd of 64 hosts", above the table. */
.standing{display:grid;gap:var(--s2);margin:0 0 var(--s3);padding:var(--s3);border-radius:var(--radius-ctl);
  background:var(--accent-soft)}
.standing p{margin:0}
.standing-top{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--s2)}
.standing-top strong{font-size:1.375rem;line-height:1.2}
.standing-stats{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s3);font-size:var(--t-sm)}
.standing-next{font-size:var(--t-sm)}
progress.standing-bar{appearance:none;display:block;width:100%;height:6px;border:0;border-radius:999px;overflow:hidden;
  background:color-mix(in srgb,var(--fg) 14%,transparent)}
progress.standing-bar::-webkit-progress-bar{background:transparent}
progress.standing-bar::-webkit-progress-value{background:var(--accent);border-radius:999px}
progress.standing-bar::-moz-progress-bar{background:var(--accent);border-radius:999px}
details.all-hosts{margin-top:var(--s3)}
table.stack td.gap-cell{padding:var(--s2) var(--s3);text-align:center;color:var(--muted);font-size:var(--t-sm)}
table.stack td.gap-cell::before{content:none}
.note{color:var(--fg);background:var(--raised);border:1px solid var(--line);border-left:4px solid var(--field);
border-radius:var(--radius-ctl);padding:var(--s3) var(--s4);margin:0 0 var(--s3);animation:note-in 200ms ease-out both}
.note.attn{color:var(--attn-ink);background:var(--attn-soft);border-color:var(--attn-soft);
border-left-color:var(--attn)}
.note.info{color:var(--accent-ink);background:var(--accent-soft);border-color:var(--accent-soft);
border-left-color:var(--accent)}
/* A plain link takes the note's ink; one drawn as a button keeps its own. :where() adds no weight to the rule. */
.note a:where(:not(.button)){color:inherit}
/* Words, then a button: side by side, the button under them when there is no room. */
.link-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2) var(--s4)}
.link-row>p{flex:1 1 15rem;margin:0}
.link-row strong,.link-row .muted{display:block}
.link-row>form{margin:0}
@keyframes note-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
textarea.copy{min-height:240px;font-family:var(--mono);font-size:var(--t-sm);line-height:1.5;background:var(--raised)}
svg.chart{max-width:100%;height:auto}
svg.chart text{fill:var(--muted)}
svg.chart line{stroke:var(--field)}
svg.chart line.grid{stroke:var(--line)}
svg.chart g.s1 rect,svg.chart g.s1 circle,svg.chart tspan.s1{fill:var(--chart-1)}
svg.chart g.s1 polyline{stroke:var(--chart-1)}
svg.chart g.s2 rect,svg.chart g.s2 circle,svg.chart tspan.s2{fill:var(--chart-2)}
svg.chart g.s2 polyline{stroke:var(--chart-2)}
svg.chart g.s3 rect,svg.chart g.s3 circle,svg.chart tspan.s3{fill:var(--chart-3)}
svg.chart g.s3 polyline{stroke:var(--chart-3)}
svg.chart g.s4 rect,svg.chart g.s4 circle,svg.chart tspan.s4{fill:var(--chart-4)}
svg.chart g.s4 polyline{stroke:var(--chart-4)}
svg.chart g.s5 rect,svg.chart g.s5 circle,svg.chart tspan.s5{fill:var(--chart-5)}
svg.chart g.s5 polyline{stroke:var(--chart-5)}
nav.pager{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:center;margin:var(--s4) 0}
nav.pager a,nav.pager strong,nav.pager span{display:inline-flex;align-items:center;min-height:var(--tap);
padding:0 var(--s3);border:1px solid transparent;border-radius:var(--radius-ctl)}
nav.pager a{font-weight:600;text-decoration:none;border-color:var(--line)}
nav.pager a:hover{color:var(--accent);background:var(--sel);border-color:var(--field)}
nav.pager span{color:var(--muted)}
nav.pager.choices{gap:var(--s1)}
nav.pager.choices strong{color:var(--accent-ink);background:var(--accent-soft);border-color:var(--accent)}
form.filters{display:flex;flex-wrap:wrap;gap:var(--s3);align-items:flex-end;margin:0 0 var(--s4);padding:var(--s3);
background:var(--raised);border-radius:var(--radius-ctl)}
form.filters label{display:flex;flex-direction:column;gap:var(--s1);font-size:var(--t-sm);font-weight:600;
color:var(--muted)}
form.filters input,form.filters select{font-size:var(--t-base);font-weight:400}
.ws-month{margin-top:var(--s4)}
dl.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s2);margin:0}
.stat{background:var(--raised);border-radius:var(--radius-ctl);padding:var(--s3)}
.stat dt{font-size:var(--t-sm);font-weight:600;color:var(--muted)}
.stat dd{margin:0;font-size:var(--t-2xl);font-weight:700;line-height:1.2;color:var(--fg)}
.stat.todo dd{color:var(--attn)}
.stat.done dd{color:var(--ok-ink)}
/* Retention's headline tiles: a line under each number saying what was counted; one column on a phone. */
.stat dd.stat-note{margin-top:var(--s1);font-size:var(--t-sm);font-weight:400;line-height:1.4;color:var(--muted)}
dl.stats.retention{margin-bottom:var(--s2)}
@media (max-width:640px){dl.stats.retention{grid-template-columns:minmax(0,1fr)}}
.actions{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:flex-start;margin:var(--s3) 0}
.actions form{margin:0}
/* A table row's actions on one line: icon-only links (leaves-this-site, copy) beside the one worded button. */
.actions.row{align-items:center;margin:0}
@media (min-width:640px){.actions.one-line{flex-wrap:nowrap}
.actions.one-line>*{white-space:nowrap}}
.button.icon-only{padding:var(--s2);min-width:var(--tap)}
.actions.row>.button:not(.icon-only){padding-left:var(--s3);padding-right:var(--s3)}
.button svg.icon{flex:none;display:block}
.ws-card h2{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2)}
.ws-card h2{scroll-margin-top:var(--s4)}
.ws-links{margin:calc(-1 * var(--s2)) 0 var(--s3);font-size:var(--t-sm)}
.ws-card:has(h2.ws-acted){outline:2px solid var(--focus);outline-offset:2px}
/* The acted heading takes focus on landing (tabindex=-1): the card's outline above is its focus ring. */
.ws-card h2.ws-acted:focus{outline:none}
dl.ws-summary{margin:var(--s3) 0}
.ws-card>details:not(.ui-modal){border-top:1px solid var(--line);margin-top:var(--s4);padding-top:var(--s2)}
.ws-notes{overflow-wrap:anywhere}
.ws-notes bdi{white-space:pre-wrap}
/* UI kit (src/web/ui): modal and confirmModal. With JavaScript, KIT_SCRIPT turns each summary into a button and the
   dialog opens in the top layer, so nothing on the page moves; without it the details opens its panel in place. The
   dialog's own padding is 0 (the box inside pads), so a click on the dialog element itself is a backdrop click. */
details.ui-modal{margin:0}
details.ui-modal[open]{flex-basis:100%}
.ui-modal>summary{list-style:none}
.ui-modal>summary::-webkit-details-marker{display:none}
details.ui-modal>dialog{display:block;position:static;width:auto;max-width:none;max-height:none;margin:var(--s2) 0 0;
box-shadow:none}
details.ui-modal>dialog.wide{width:auto}
details.ui-modal [data-modal-close]{display:none}
.ui-dialog{width:min(36rem,calc(100vw - 2 * var(--s4)));max-height:calc(100dvh - 2 * var(--s4));padding:0;font-size:var(--t-base);
color:var(--fg);background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);
box-shadow:0 12px 40px rgb(0 0 0 / .35);overflow:auto;overscroll-behavior:contain}
.ui-dialog.wide{width:min(50rem,calc(100vw - 2 * var(--s4)))}
.ui-dialog::backdrop{background:rgb(11 9 18 / .6)}
.ui-dialog-box{padding:var(--s4)}
@media (min-width:640px){.ui-dialog-box{padding:var(--s5)}}
.ui-dialog-title{margin:0 0 var(--s3)}
.ui-dialog-title:focus{outline:none}
.ui-dialog-body>:last-child{margin-bottom:0}
.ui-dialog-body label.field{margin:0 0 var(--s3)}
.ui-tip{color:var(--muted);margin:0 0 var(--s3)}
.ui-dialog-body [data-copy-box] textarea{margin-bottom:var(--s3)}
.ui-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:var(--s2);margin-top:var(--s4)}
.ui-dialog button.danger.strong,.ui-dialog button.danger.strong:hover{color:var(--attn-ink);background:var(--attn-soft);
border-color:var(--attn)}
/* Staff lists. Host requests: one drop-down and its button on one line at every width (form.filters stacks them on a
   phone), then the counts it hides. */
main form.filters.pick{flex-wrap:nowrap;margin:0 0 var(--s3)}
form.filters.pick label{flex:0 1 260px;min-width:0}
form.filters.pick select,form.filters.pick input{width:100%;min-width:0}
form.filters.pick button{flex:none;width:auto}
.also-open{display:flex;flex-wrap:wrap;align-items:center;gap:0 var(--s4)}
.also-open a{display:inline-flex;align-items:center;gap:var(--s1);min-height:var(--tap)}
.how-it-works>.ui-collapsible{margin-bottom:0}
/* Top hosts: rows of box tabs, each with its name in front (above it on a phone, where a row of short ones must fit). */
.tab-rows{display:grid;gap:var(--s2);margin:var(--s3) 0 var(--s4)}
.tab-row{display:grid;gap:2px}
.tab-row>span{font-size:var(--t-sm);font-weight:600;color:var(--muted)}
.tab-row>nav.pager{margin:0}
.tab-row>nav.pager.choices a,.tab-row>nav.pager.choices strong{padding:0 9px}
table+.how-it-works{margin-top:var(--s4)}
@media (min-width:640px){.tab-row{grid-template-columns:5rem minmax(0,1fr);gap:0;align-items:center}
.tab-row>nav.pager.choices a,.tab-row>nav.pager.choices strong{padding:0 var(--s3)}}
/* Hall of Fame, one month: the copy buttons (no use without scripts), what was copied, and both texts in one fold. */
@media (scripting:none){.copy-post{display:none}}
.copy-said{margin:0;font-weight:600}
.copy-said:not(:empty){margin:0 0 var(--s3)}
.post-texts label{display:block;font-weight:600}
.post-texts textarea+label{margin-top:var(--s4)}
/* UI kit: collapsible. A details section: the summary is the heading line, with a chevron and a muted note. */
details.ui-collapsible{border:1px solid var(--line);border-radius:var(--radius-ctl);margin:0 0 var(--s3)}
details.ui-collapsible>summary{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s3);min-height:var(--tap);
padding:var(--s2) var(--s3);list-style:none}
details.ui-collapsible>summary::-webkit-details-marker{display:none}
details.ui-collapsible>summary::before{content:"";flex:none;width:.45em;height:.45em;border:solid currentColor;
border-width:0 2px 2px 0;transform:rotate(-45deg);transition:transform 150ms ease}
details.ui-collapsible[open]>summary::before{transform:rotate(45deg)}
details.ui-collapsible>summary:hover{background:var(--raised)}
.ui-collapsible-title{font-weight:700}
.ui-collapsible-meta{color:var(--muted);font-weight:500;font-size:var(--t-sm)}
.ui-collapsible-body{padding:0 var(--s3) var(--s3)}
.ui-collapsible-body>:first-child{margin-top:var(--s2)}
.ui-collapsible-body>:last-child{margin-bottom:0}
.ui-dialog-body .ui-record{border-top:1px solid var(--line);margin-top:var(--s4);padding-top:var(--s3)}
.ui-dialog-body .ui-record h3{margin-top:0}
.ui-dialog-body .ui-record form+p{margin-top:var(--s3)}
/* The history timeline's rows stack the same way below 1024px (beside the year strip, not a rail). */
@media (max-width:1023.98px){table.stack.tl-table,table.stack.tl-table tbody{display:block;width:100%}
table.stack.tl-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
table.stack.tl-table tr{display:block;background:var(--raised);border:1px solid var(--line);border-radius:var(--radius-ctl);
padding:var(--s2) var(--s3);margin:0 0 var(--s3)}
table.stack.tl-table td{display:flow-root;border:0;padding:var(--s1) 0 var(--s1) 40%}
table.stack.tl-table td::before{content:attr(data-label);float:left;width:calc(66.667% - var(--s3));margin-left:-66.667%;
padding-right:var(--s3);box-sizing:content-box;font-size:var(--t-sm);font-weight:600;color:var(--muted)}}
@media (min-width:640px) and (max-width:1023.98px){table.stack.tl-table td{padding-left:12rem}
table.stack.tl-table td::before{width:calc(12rem - var(--s3));margin-left:-12rem}}
@media (max-width:639.98px){table.leaderboard tr.phone-only{display:block}
/* A phone has no streak column: its rows say the medals and streaks in labelled lines (cards where the script did
   not run, the opened row where it did), and link the host's page. The medals in words are in those lines. */
table.leaderboard td.c-st,table.leaderboard td.c-host .hw,table.leaderboard td.c-host .l2{display:none}
table.leaderboard td.c-detail{display:flow-root}
table.leaderboard td.c-link{display:block}
p.table-toggle.phone-only{display:block}
table.leaderboard tr.desktop-only,p.table-toggle.desktop-only,details.all-hosts.desktop-only{display:none}
details.all-hosts.phone-only{display:block}
h1{font-size:var(--t-xl)}
h2{font-size:var(--t-lg)}
h3{font-size:var(--t-base)}
table.stack,table.stack tbody{display:block;width:100%}
table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
table.stack tr{display:block;background:var(--raised);border:1px solid var(--line);border-radius:var(--radius-ctl);
padding:var(--s2) var(--s3);margin:0 0 var(--s3)}
table.stack td{display:flow-root;border:0;padding:var(--s1) 0 var(--s1) 40%}
/* The label floats in the cell's 40% left padding (2/3 of the 60% content box). It stays announced: no
alt text (attr(data-label) / ""), since the thead is hidden here and the label is the only column name readers get. */
table.stack td::before{content:attr(data-label);float:left;width:calc(66.667% - var(--s3));margin-left:-66.667%;
padding-right:var(--s3);box-sizing:content-box;font-size:var(--t-sm);font-weight:600;color:var(--muted)}
table.stack td.rank{display:none}
table.stack td.buttons{padding-left:0}
table.stack td.no-label::before{content:none}
.actions.row{gap:var(--s1)}
.actions.row>.button:not(.icon-only){gap:var(--s1);padding-left:var(--s2);padding-right:var(--s2)}
table.stack td.buttons::before{float:none;display:block;width:auto;margin:0 0 var(--s1);padding:0}
.rank-inline{display:inline}
.actions>form:has(textarea){flex:1 1 100%}
form.filters label{flex:1 1 100%}
form.filters input,form.filters select,form.filters button{width:100%}}
/* Host dashboard: the hosting heat map (literal level classes) and the busy/quiet calendar. */
/* row-reverse starts the scroller at its right end, so a phone shows the recent months first. */
.heat-wrap{margin:var(--s3) 0;display:flex;flex-direction:row-reverse}
/* margin-right:auto keeps it left-aligned when it fits; when it overflows there is no free space, so the
scroller still opens at the recent end and scrolls left. (justify-content:flex-end here makes it unscrollable.) */
.heat-wrap svg{flex:none;margin-right:auto}
svg.heat rect.hm0{fill:var(--raised);stroke:var(--line)}
svg.heat rect.hm1{fill:var(--heat1)}
svg.heat rect.hm2{fill:var(--heat2)}
svg.heat rect.hm3{fill:var(--heat3)}
svg.heat rect.hm4{fill:var(--heat4)}
svg.heat .hh{fill:var(--heat-host)}
svg.heat circle.hm-dot,.heat-legend circle.hm-dot{fill:var(--heat-mark)}
svg.heat path.hm-split,.heat-legend path.hm-split{fill:none;stroke:var(--heat-mark);stroke-width:1.5px}
.heat-legend{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s4);list-style:none;margin:0 0 var(--s2);padding:0;
font-size:var(--t-sm);color:var(--muted)}
.heat-legend li{display:flex;align-items:center;gap:var(--s1)}
.heat-legend svg{flex:none}
.actions.rebuild-member{align-items:center}
.rebuild-member label.field input{display:block;width:100%;max-width:16rem;margin-top:var(--s1)}
.heat-legend rect.hm0{fill:var(--raised);stroke:var(--line)}
.heat-legend rect.hm3{fill:var(--heat3)}
.heat-legend .hh{fill:var(--heat-host)}
svg.heat text{fill:var(--muted)}
svg.heat a.hm-link:focus{outline:none}
svg.heat a.hm-link:focus-visible rect{stroke:var(--fg);stroke-width:2px}
svg.heat a.hm-link rect{cursor:pointer}
.hm-tip{position:fixed;z-index:30;max-width:min(20rem,calc(100vw - 16px));padding:var(--s2) var(--s3);
  background:var(--fg);color:var(--bg);border-radius:8px;font-size:var(--t-sm);box-shadow:0 6px 18px rgb(0 0 0 / .25);
  overflow-wrap:anywhere;pointer-events:none}
.hm-tip strong,.hm-tip span{display:block}
@media print{.hm-tip{display:none}}
nav.year-nav{display:flex;align-items:center;gap:var(--s3);flex-wrap:wrap;margin:var(--s3) 0 0}
nav.year-nav .disabled{opacity:.45;cursor:default}
@media (max-width:480px){nav.year-nav{justify-content:space-between}nav.year-nav strong{order:-1;flex-basis:100%}}
p.day-filter{font-weight:600}
/* Host history timeline: one list, newest first, sticky year and month headings, and a year rail: a sticky
column at the right from 1024px, where rows are a table; below that a horizontal strip above the list, where
rows are cards, so it never covers a row. */
.timeline-wrap{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s3)}
nav.year-rail ol{position:relative;list-style:none;margin:0;padding:0 0 var(--s1);display:flex;gap:var(--s1);
  overflow-x:auto;scrollbar-width:thin}
nav.year-rail li{flex:none}
nav.year-rail a{display:inline-flex;align-items:center;min-height:36px;padding:0 var(--s3);border-radius:999px;
  color:var(--muted);font-size:var(--t-sm);font-weight:600;text-decoration:none;font-variant-numeric:tabular-nums}
nav.year-rail a:hover{color:var(--fg);background:var(--raised)}
nav.year-rail a[aria-current]{color:var(--accent-ink);background:var(--accent-soft)}
@media (min-width:1024px){.timeline-wrap{grid-template-columns:minmax(0,1fr) 5rem;gap:var(--s4)}
  .timeline{grid-column:1;grid-row:1}
  nav.year-rail{grid-column:2;grid-row:1;position:sticky;top:var(--s4);align-self:start;
    max-height:calc(100vh - 2 * var(--s4));overflow-y:auto}
  nav.year-rail ol{flex-direction:column;overflow-x:visible;padding:0 0 0 var(--s2);border-left:1px solid var(--line)}}
:root{--tl-year-h:3rem;--tl-month-h:2.25rem}
/* Focus moving up (Shift+Tab) or a #y2026 landing never ends under the two sticky headings (WCAG 2.4.11). */
html:has(div.timeline){scroll-padding-top:calc(var(--tl-year-h) + var(--tl-month-h) + var(--s2))}
.tl-year{margin:0 0 var(--s4)}
.tl-target{display:block;scroll-margin-top:0}
h3.tl-year-head{position:sticky;top:0;z-index:3;display:flex;align-items:center;height:var(--tl-year-h);margin:0;
  background:var(--surface);font-size:var(--t-xl);font-variant-numeric:tabular-nums}
h4.tl-month-head{position:sticky;top:var(--tl-year-h);min-height:var(--tl-month-h);box-sizing:border-box;
  z-index:2;display:flex;align-items:baseline;gap:var(--s2);
  margin:0;padding:var(--s1) 0;background:var(--surface);border-bottom:1px solid var(--line);font-size:var(--t-base)}
.tl-count{font-size:var(--t-sm);font-weight:400;color:var(--muted)}
.tl-month{margin:0 0 var(--s3)}
table.tl-table{margin:0}
table.tl-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (min-width:1024px){table.tl-table{table-layout:fixed}
  table.tl-table col.tl-c-date{width:8rem}
  table.tl-table col.tl-c-type{width:9.5rem}
  table.tl-table col.tl-c-actions{width:19.5rem}}
/* My history's three actions with "View on Meetup" in words need ~27rem on one line; at 19.5rem they wrap whole
   (the first button, then View on Meetup and copy) so Event keeps its width for long titles. No button breaks inside. */
@media (min-width:640px){table.tl-table .actions.one-line{flex-wrap:wrap}}
@media (max-width:1023.98px){table.tl-table{margin-top:var(--s2)}}
p.tl-more,p.tl-newer{margin:var(--s3) 0}
:root[data-palette="quiet"] h3.tl-year-head,:root[data-palette="quiet"] h4.tl-month-head{background:var(--bg)}
dl.verify-summary,dl.facts{display:grid;grid-template-columns:max-content 1fr;gap:var(--s1) var(--s4);margin:var(--s3) 0}
dl.verify-summary dt,dl.facts dt{font-weight:600;color:var(--muted)}
dl.verify-summary dd,dl.facts dd{margin:0;overflow-wrap:anywhere}
table.cal-grid{table-layout:fixed;width:100%;min-width:560px}
table.cal-grid th{text-align:center}
td.cal{vertical-align:top;height:76px;padding:var(--s1) var(--s2);font-size:var(--t-sm);white-space:normal;
overflow-wrap:anywhere}
td.cal .cal-head span,details.cal-pop>summary>span{display:block}
.cal-day{font-weight:700}
.cal-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s1)}
td.cal .cal-day{white-space:nowrap;overflow-wrap:normal}
a.cal-add{display:inline-flex;align-items:center;justify-content:center;min-width:28px;min-height:28px;flex:none;
  padding:0 var(--s1);border-radius:6px;color:var(--accent);font-size:1.25rem;font-weight:700;line-height:1;text-decoration:none}
a.cal-add:hover{background:var(--sel)}
details.cal-pop{margin:0}
details.cal-pop>summary{position:relative;display:block;list-style:none;min-height:40px;padding:var(--s1) 0;font-weight:400}
details.cal-pop>summary::-webkit-details-marker{display:none}
details.cal-pop>summary .cal-count{text-decoration:underline dotted;text-underline-offset:3px}
.cal-panel{margin-top:var(--s1);padding:var(--s2);border:1px solid var(--line);border-radius:var(--radius-ctl);background:var(--surface)}
.cal-panel ul{margin:0 0 var(--s2);padding-left:1.1rem}
.cal-panel li{margin:0 0 var(--s1)}
.cal-panel p{margin:0 0 var(--s1)}
.cal-panel-title{font-weight:700}
table.cal-js details.cal-pop[open]>.cal-panel{position:fixed;z-index:20;margin:0;width:min(22rem,calc(100vw - 32px));
  max-height:min(60vh,28rem);overflow:auto;box-shadow:0 8px 24px rgb(0 0 0 / .25)}
.cal-date{font-weight:600;font-style:italic}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
form.request-form label.field{margin:0 0 var(--s3)}
table+form.request-form{margin-top:var(--s5)}
form.request-form label.field input,form.request-form label.field select{display:block;width:100%;max-width:24rem;margin-top:var(--s1)}
form.request-form details.more-options{margin:0 0 var(--s3);padding-bottom:var(--s1);
  border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
form.request-form details.more-options textarea{max-width:40rem}
.desc-text{white-space:pre-line;overflow-wrap:anywhere;max-height:24rem;overflow-y:auto;padding:var(--s2) var(--s3);
  background:var(--raised);border-radius:var(--radius-ctl);font-size:var(--t-sm)}
ul.copy-details{margin:0 0 var(--s2);padding-left:1.2rem;overflow-wrap:anywhere}
.new-host{background:var(--raised);border-radius:var(--radius);padding:var(--s3) var(--s4);margin:0 0 var(--s3);overflow-wrap:anywhere}
.eyebrow{font-size:var(--t-sm);font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);
margin:0 0 var(--s2);overflow-wrap:anywhere}
.needs-you{border-color:var(--accent)}
ul.needs-list{list-style:none;margin:0;padding:0}
.needs-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s3);padding:var(--s2) 0}
.needs-row+.needs-row{border-top:1px solid var(--line)}
.needs-what{flex:1 1 14rem;min-width:0;overflow-wrap:anywhere}
.needs-what strong,.needs-what span{display:block}
.needs-what .badge{display:inline-block;margin-right:var(--s1)}
.needs-answered-line{margin:var(--s2) 0 0;font-size:var(--t-sm)}.needs-answered .needs-answered-line:first-child{margin-top:0}
.needs-list+.needs-answered-line{border-top:1px solid var(--line);padding-top:var(--s2)}
.fb-card{max-width:44rem;margin-left:auto;margin-right:auto}
.fb-sec{border:2px solid var(--field);border-radius:var(--radius);padding:var(--s3) var(--s4);margin:var(--s3) 0;overflow-wrap:anywhere}
.fb-sec.fb-open{border:1px solid var(--line);background:var(--raised)}
.fb-sec h2{display:flex;align-items:center;gap:var(--s2);margin:0 0 var(--s1);font-size:var(--t-lg)}
.fb-sec p{margin:0 0 var(--s2)}
.fb-small{font-size:var(--t-sm)}
.fb-said{white-space:pre-line}
fieldset.fb-picks{border:0;margin:var(--s3) 0;padding:0;min-width:0}
fieldset.fb-picks legend{font-weight:700;padding:0;margin:0 0 var(--s2)}
label.fb-pick{display:flex;align-items:center;gap:var(--s3);border:1px solid var(--line);border-radius:var(--radius);
padding:var(--s2) var(--s3);margin:0 0 var(--s2);cursor:pointer}
label.fb-pick:has(input:checked){border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
label.fb-pick input{flex:none}label.fb-pick>span{flex:1;min-width:0}
label.fb-pick strong,label.fb-pick small{display:block}
label.fb-pick small{color:var(--muted);font-size:var(--t-sm)}
.fb-sec label.field textarea{display:block;width:100%;margin-top:var(--s1)}
.fb-box{background:var(--raised);border-radius:var(--radius);padding:var(--s3) var(--s4);margin:0 0 var(--s3);overflow-wrap:anywhere}
.fb-box h4{margin:0 0 var(--s2);font-size:inherit}
.fb-box h4 .muted{font-weight:400;margin-left:var(--s2)}
.fb-event{padding:var(--s2) 0}
.fb-event+.fb-event{border-top:1px solid var(--line)}
.fb-event p{margin:var(--s1) 0}
.fb-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s2)}
.fb-answer{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2);margin-top:var(--s2)}
.fb-answer form{margin:0 0 0 auto}
.nh-top{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--s3);margin:0 0 var(--s2)}.nh-top h1,.nh-top p{margin:0}
.nh-person{padding:var(--s3) 0}.nh-person+.nh-person{border-top:1px solid var(--line)}
.nh-person .fb-box{margin:var(--s2) 0 0}
.nh-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s1) var(--s3)}
.nh-head strong,.nh-head .muted{display:block}
.rq{padding:var(--s1) 0 var(--s3);border-top:1px solid var(--line)}.rq h2{margin:0;font-size:inherit;overflow-wrap:anywhere}
.rq h2 a,.rq p>a{display:inline-flex;align-items:center;min-height:var(--tap)}
.rq p{margin:var(--s1) 0;overflow-wrap:anywhere}
.rq-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:var(--s1) var(--s3)}
.rq .ui-collapsible{margin:var(--s2) 0 0}
.step-counts{list-style:none;margin:var(--s3) 0;padding:0;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--s2)}
.step-counts li{background:var(--raised);border-radius:var(--radius-ctl);padding:var(--s2) var(--s3)}
.step-counts b{display:block;font-size:var(--t-xl);line-height:1.2}.step-counts strong{display:block;font-size:var(--t-sm)}
.step-counts span{font-size:var(--t-sm);color:var(--muted)}
@media (max-width:640px){.step-counts{grid-template-columns:1fr;gap:var(--s1)}
.step-counts li{display:grid;grid-template-columns:minmax(2.4rem,auto) 1fr;
align-items:center;column-gap:var(--s2);padding:var(--s1) var(--s3)}
.step-counts b{grid-row:1/3;font-size:1.25rem}}
.needs-row .needs-dot{flex:none;width:.6rem;height:.6rem;border-radius:50%;background:var(--accent)}
.new-host p,.new-host ul{margin:0}.new-host ul{padding-left:1.2rem}.new-host-with{display:block}
ol.path-steps{padding-left:1.5rem}
ol.path-steps>li{padding:var(--s1) 0}
ol.path-steps>li[aria-current]{font-weight:600}
ol.path-steps .step-note{font-weight:400}
/* Become a host: the five steps. A phone: every title with its mark down the page, a step's words under it when open. */
ol.stepper{list-style:none;margin:var(--s3) 0 0;padding:0}
ol.stepper>li{position:relative;margin:0;padding:0}
ol.stepper>li:not(:last-child)::before{content:"";position:absolute;left:13px;top:36px;bottom:-8px;width:2px;background:var(--line)}
ol.stepper>li.st-done:not(:last-child)::before{background:var(--ok-ink)}
ol.stepper>li>details>summary{list-style:none;display:flex;align-items:center;gap:var(--s2);min-height:var(--tap);cursor:pointer;
  border-radius:var(--radius-ctl)}
ol.stepper>li>details>summary::-webkit-details-marker{display:none}
ol.stepper .mk{flex:none;display:grid;place-items:center;position:relative;width:28px;height:28px;border-radius:50%;
  font-weight:700;font-size:.8125rem;border:2px solid var(--line);color:var(--muted);background:var(--surface)}
ol.stepper .mk.st-done{background:var(--ok-soft);color:var(--ok-ink);border-color:var(--ok-ink)}
/* The button's own pair: the accent under the button's text colour is unreadable in two looks. */
ol.stepper .mk.st-now,ol.stepper .mk.st-open{background:var(--btn);color:var(--btn-fg);border-color:var(--btn)}
@media print{ol.stepper .mk.st-now,ol.stepper .mk.st-open{color:#000;background:#fff;border-color:#000}}
ol.stepper .mk.st-skip{border-style:dashed}
ol.stepper .mk.st-unknown{border-color:var(--attn)}
ol.stepper .t{flex:1;min-width:0;font-weight:600}
ol.stepper li.st-later .t,ol.stepper li.st-skip .t{color:var(--muted);font-weight:500}
ol.stepper .chev{flex:none;width:.5em;height:.5em;border:solid var(--muted);border-width:0 2px 2px 0;transform:rotate(45deg);
  margin:0 4px 4px}
ol.stepper>li>details[open]>summary .chev{transform:rotate(-135deg);margin-bottom:-2px}
ol.stepper .d{margin:0 0 var(--s3) 40px;padding:var(--s3);background:var(--raised);border-radius:12px}
ol.stepper li.cur .d{background:var(--accent-soft);color:var(--accent-ink)}
ol.stepper .d p{margin:0 0 var(--s2)}ol.stepper .d>:last-child{margin-bottom:0}
ol.stepper .d .k,ol.stepper .d .h{display:none}
ol.stepper .d details.path-who{margin-top:var(--s2)}
/* A computer, once the script has run: the same list as ticks across, and the open step's words under all five. */
@media screen and (min-width:768px){
.steps-js ol.stepper{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));align-items:start}
.steps-js ol.stepper>li:not(:last-child)::before{content:none}
.steps-js ol.stepper>li:not(:first-child)::after{content:"";position:absolute;left:-50%;right:50%;top:21px;height:2px;
  background:var(--line)}
.steps-js ol.stepper>li.st-done:not(:first-child)::after,.steps-js ol.stepper>li.cur:not(:first-child)::after{background:var(--ok-ink)}
.steps-js ol.stepper>li>details>summary{position:relative;z-index:1;flex-direction:column;justify-content:flex-start;gap:6px;
  min-height:5.75rem;padding:8px 4px;text-align:center}
/* Each tick still says its state to a screen reader: hidden from the eye only. */
.steps-js ol.stepper>li>details>summary .badge{position:absolute;width:1px;height:1px;padding:0;border:0;overflow:hidden;
clip-path:inset(50%);white-space:nowrap}
.steps-js ol.stepper .chev{display:none}
/* Two steps open before the end script tidies, or without it: only the first one's words show. */
.steps-js ol.stepper>li:has(>details[open])~li>details[open]>.d{display:none}
.steps-js ol.stepper .t{flex:none;max-width:15ch;font-size:var(--t-sm);line-height:1.3}
/* The ring is the accent: against the card it is the one colour with room to spare in every look. */
.steps-js ol.stepper>li>details[open] .mk{box-shadow:0 0 0 3px var(--surface),0 0 0 5px var(--accent)}
.steps-js ol.stepper .d{box-sizing:border-box;width:500%;margin:var(--s2) 0 0}
.steps-js ol.stepper>li:nth-child(2) .d{margin-left:-100%}
.steps-js ol.stepper>li:nth-child(3) .d{margin-left:-200%}
.steps-js ol.stepper>li:nth-child(4) .d{margin-left:-300%}
.steps-js ol.stepper>li:nth-child(5) .d{margin-left:-400%}
.steps-js ol.stepper li.cur .d{background:var(--raised);color:inherit}
.steps-js ol.stepper .d .k{display:flex;align-items:center;gap:var(--s2);margin:0 0 4px;font-size:var(--t-sm);color:var(--muted)}
.steps-js ol.stepper .d .h{display:block;margin:0 0 var(--s2);font-size:var(--t-lg);font-weight:700}}
/* On paper every step's words show, closed or not. */
@media print{ol.stepper>li>details::details-content{display:block;content-visibility:visible}}
/* A phone: the buttons in an open step run its whole width. */
@media (max-width:767.98px){ol.stepper .d .button{display:flex;justify-content:center;box-sizing:border-box;width:100%}
ol.stepper .d .actions{flex-direction:column;align-items:stretch}}
details.path-who{margin-top:var(--s3);border:1px solid var(--line);border-radius:var(--radius);padding:var(--s2) var(--s3)}
details.path-who summary{font-weight:600;cursor:pointer}details.path-who p{margin:var(--s2) 0 0}
.path-note h2{margin:var(--s1) 0 var(--s2)}.path-note p{margin:0}
fieldset.quiz{border:0;border-top:1px solid var(--line);padding:var(--s3) 0 0;margin:0 0 var(--s4);min-width:0}
fieldset.quiz legend{font-weight:600;padding:0;float:left;width:100%;margin:0 0 var(--s1)}
fieldset.quiz label.check{display:flex;gap:var(--s2);align-items:center;min-height:44px;padding:var(--s1) 0;clear:both}
fieldset.quiz label.check input{flex:none}
.quiz-result{border-top:1px solid var(--line);padding:var(--s3) 0 0;margin:0 0 var(--s4)}
.quiz-result h2{font-size:inherit;font-weight:600;margin:0 0 var(--s1)}
.quiz-result p{margin:var(--s1) 0 0}
fieldset.review-checklist{border:1px solid var(--line);border-radius:var(--radius-ctl);padding:var(--s2) var(--s3);margin:0 0 var(--s3)}
fieldset.review-checklist legend{font-size:var(--t-sm);color:var(--muted);padding:0 var(--s1)}
fieldset.review-checklist label.check{display:flex;gap:var(--s2);align-items:center;min-height:44px}
fieldset.review-checklist label.check input{flex:none}
details.announce-guidelines{margin:0 0 var(--s3);font-size:var(--t-sm)}
details.announce-guidelines ul{margin:var(--s1) 0 0;padding-left:1.2rem}
.announce-early{margin:0 0 var(--s2);font-size:var(--t-sm)}
.recreate-offer{margin:0}
.badge.wrap{white-space:normal;text-align:left;border-radius:var(--radius-ctl)}
.recreate-offer form{margin:var(--s2) 0 0}
form.cohost-spots{display:flex;flex-wrap:wrap;gap:0 var(--s3);align-items:center}
form.cohost-spots>span{flex:1 1 auto}
form.cohost-spots button{gap:0}
details.spots-edit>summary{cursor:pointer;color:var(--accent-ink);text-decoration:underline;list-style:none;
min-height:2rem;padding:0;display:inline-flex;align-items:center}
details.spots-edit>summary::-webkit-details-marker{display:none}
details.spots-edit[open]{flex:1 0 100%}
.spots-fields{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:center;padding-bottom:var(--s1)}
p.cohost-full{margin:0}
/* Under an event on Home: the spots, then the people. */
.cohost-box{background:var(--raised);border-radius:var(--radius-ctl);padding:var(--s2) var(--s3);margin-top:var(--s3)}
.cohost-people p{margin:0 0 var(--s2)}
.cohost-people p:last-child{margin:0}
.cohost-box form.cohost-spots+.cohost-people,.cohost-full+.cohost-people{margin-top:var(--s2)}
/* Host Home: the greeting, what needs an answer, the events as cards, the next one. */
nav.site a .count{display:inline-grid;place-items:center;min-width:1.35rem;height:1.35rem;margin-left:.4rem;padding:0 .3rem;
border-radius:var(--radius-pill);background:var(--attn);color:var(--attn-soft);font-size:.75rem;font-weight:700;line-height:1}
@media (max-width:799.98px){header.site.with-nav nav.site a{position:relative}
header.site.with-nav nav.site a .count{position:absolute;top:4px;left:calc(50% + 6px);margin:0}}
.home-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3);margin:0 0 var(--s3)}
.home-head h1,.home-head p{margin:0}
/* The dumpling: a small drawn character beside a friendly line. Decorative, drawn in the page's own ink. It sits
   beside the words (above them only where a rule below says so) and keeps its size, so nothing moves. */
.dumpling{display:block;flex:none;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;color:var(--fg)}
.dumpling .tint{fill:color-mix(in srgb,currentColor 9%,transparent)}
.dumpling .blush{fill:var(--accent);stroke:none;opacity:.55}
.dumpling.small{stroke-width:3.2}
.with-dumpling{display:flex;align-items:center;gap:var(--s3);margin:0 0 var(--s3)}
.with-dumpling>.dumpling+*{flex:1;min-width:0}
.with-dumpling>div>:first-child{margin-top:0}
.with-dumpling>div>:last-child{margin-bottom:0}
.with-dumpling.tight{gap:var(--s2)}
.home-head.with-dumpling{align-items:center;flex-wrap:nowrap}
.home-head.with-dumpling>div{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3)}
.caught-up{margin:0 0 var(--s4)}
.caught-up h2{margin:0 0 var(--s1);font-size:var(--t-lg)}
.caught-up p{margin:0}
.dumpling-top{display:grid;justify-items:center;text-align:center}
.dumpling-top>.dumpling{margin-bottom:var(--s2)}
.note .with-dumpling{margin-bottom:var(--s2)}
.note .dumpling{color:inherit}
.with-dumpling>p,.with-dumpling>h1{margin:0}
/* Screen only: on paper the rule below must win, and this selector outranks it. */
@media screen{ol.path-steps>li[aria-current]>.dumpling{display:inline-block;vertical-align:middle;margin-right:var(--s1)}}
/* On a phone the big one sits above the Wrapped title, centred, so the title has the whole line. */
@media (max-width:479.98px){.with-dumpling.stack-narrow{flex-direction:column;text-align:center}}
@media print{.dumpling{display:none}}
.card.needs{border-color:var(--accent)}
/* One list, grouped by kind: a small quiet heading over each group, always. */
.card.needs h3.needs-group{margin:0 0 var(--s2);font-size:var(--t-sm);font-weight:700;letter-spacing:.04em;text-transform:uppercase;
  color:var(--muted)}
.card.needs ul+h3.needs-group{margin-top:var(--s3);padding-top:var(--s3);border-top:1px solid var(--line)}
/* The rows past the first five fold away; a row line carries on into the fold. */
.card.needs details.needs-more{margin-top:var(--s3);padding-top:var(--s2);border-top:1px solid var(--line)}
.card.needs details.needs-more>summary{display:flex;align-items:center;gap:var(--s2);min-height:var(--tap);cursor:pointer;
  list-style:none;font-weight:600;color:var(--accent)}
.card.needs details.needs-more>summary::-webkit-details-marker{display:none}
.card.needs details.needs-more>summary::before{content:"";flex:none;width:.45em;height:.45em;border:solid currentColor;
  border-width:0 2px 2px 0;transform:rotate(-45deg)}
.card.needs details.needs-more[open]>summary::before{transform:rotate(45deg)}
.card.needs details.needs-more[open]>summary{margin-bottom:var(--s2)}
details.needs-more:not([open]) .when-open,details.needs-more[open] .when-closed{display:none}
/* On paper the folded rows show too, and "Show N more" (nothing to press) is left off. */
@media print{details.needs-more::details-content{display:block;content-visibility:visible}
.card.needs details.needs-more>summary{display:none}}
/* A feedback question is a row like the others: the dot, the words, the button. */
.card.needs li.needs-row{justify-content:flex-start}
.card.needs .needs-answered-line{margin:var(--s3) 0 0;padding-top:var(--s3);border-top:1px solid var(--line)}
.card.needs ul{list-style:none;margin:0;padding:0}
.card.needs li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);padding:var(--s3) 0;
border-top:1px solid var(--line)}
.card.needs li:first-child{border-top:0;padding-top:0}
.card.needs li:last-child{padding-bottom:0}
.card.needs li>div{flex:1 1 16rem;min-width:0;display:grid;gap:2px;position:relative;padding-left:1.25rem}
.card.needs li>div::before{content:"";position:absolute;left:0;top:.5em;width:.6rem;height:.6rem;border-radius:50%;
background:var(--attn)}
.evlist{list-style:none;margin:0 0 var(--s3);padding:0}
.ev{display:flex;gap:var(--s3);padding:var(--s4) 0;border-top:1px solid var(--line)}
.ev:first-child{border-top:0;padding-top:0}
/* The event's picture, a .tile-photo (pattern, crop and broken picture are its rules): beside the text, and across the
   card on a phone. The box has its shape whatever loads, so nothing moves. */
.ev .ev-cover{flex:none;width:176px;height:99px;border:1px solid var(--line);border-radius:var(--radius-ctl);
overflow:hidden;padding:0 var(--s2);color:var(--muted);font-size:.75rem;text-align:center}
.ev img.ev-cover{padding:0}
/* With large text the words can need more lines than the box beside the text has: it grows, and a photo's never does.
   No aspect ratio, which would hold the height, and no stretching to the height of the row. */
@media (min-width:640px){.ev .tile-photo-none.ev-cover{aspect-ratio:auto;height:auto;min-height:99px;align-self:flex-start}}
.ev-when{margin:0 0 2px;color:var(--muted);font-size:var(--t-sm);font-weight:600}
.ev-main{flex:1;min-width:0}
.ev-main h3{margin:0 0 var(--s1);font-size:var(--t-lg)}
.ev-tags{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2);margin:0 0 var(--s2)}
.ev-main .actions{margin:0}
.ev-main .recreate-offer{margin-top:var(--s3)}
p.small{font-size:var(--t-sm);margin-bottom:0}
.daychips{list-style:none;display:flex;flex-wrap:wrap;gap:var(--s2);margin:0 0 var(--s3);padding:0}
.daychips a{display:inline-flex;align-items:center;min-height:var(--tap);padding:0 var(--s3);border:1px solid var(--line);
border-radius:var(--radius-pill);background:var(--surface);color:var(--fg);text-decoration:none}
.daychips a:hover{border-color:var(--accent);background:var(--accent-soft)}
.wrapped-strip{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:var(--s1) var(--s3);
margin:0 0 var(--s4);padding:var(--s3) var(--s4);border-radius:var(--radius);
background:linear-gradient(90deg,var(--accent-soft),var(--raised))}
@media (max-width:639.98px){.ev{flex-direction:column}
.ev .ev-cover{width:100%;height:auto;aspect-ratio:16/9}
.card.needs li>.button{flex:1 0 100%;justify-content:center}}
.request-comments{margin:var(--s5) 0 var(--s4)}
.request-actions{margin:var(--s5) 0 var(--s4);padding-top:var(--s4);border-top:1px solid var(--line)}
.request-actions>form{margin:0 0 var(--s3)}
details.earlier{margin:0 0 var(--s3)}
fieldset.review-checklist label.field{margin:var(--s1) 0 var(--s2)}
.wrap-anywhere{overflow-wrap:anywhere}
.field-error,.field-ok{display:block;margin-top:var(--s1);color:var(--attn-ink);font-size:var(--t-sm);font-weight:600}
.field-ok{color:var(--ok-ink)}
td.cal.past,.swatch.past{color:var(--muted);background:var(--bg)}
/* Past days (and their swatch) are faintly hatched: a flat --bg is too close to 1 event's --surface in dark mode. */
td.cal.past,.swatch.past{background:repeating-linear-gradient(135deg,var(--bg) 0 6px,var(--raised) 6px 8px)}
.swatch.past{border-style:dashed}
td.cal.past .cal-day,td.cal.past .cal-count{color:var(--muted)}
td.cal.past .cal-panel{color:var(--fg)}
td.cal.out{background:var(--bg)}
td.busy0,.swatch.busy0{background:var(--ok-soft)}
td.busy1,.swatch.busy1{background:var(--surface)}
td.busy2,.swatch.busy2{background:var(--attn-soft)}
td.busy3,.swatch.busy3{background:var(--attn-soft);box-shadow:inset 4px 0 0 var(--attn)}
.swatch{display:inline-block;width:14px;height:14px;border:1px solid var(--field);border-radius:3px;
vertical-align:middle;margin:0 var(--s1) 0 var(--s3)}
.cal-legend .swatch:first-child{margin-left:0}
ol.cal-list{list-style:none;padding:0;margin:0}
ol.cal-list>li{border-top:1px solid var(--line);padding:var(--s3) 0}
ol.cal-list>li:first-child{border-top:0;padding-top:0}
/* Day by day: each event's thumbnail (or a same-size placeholder) beside it, so the list can be skimmed. */
ul.cal-items{list-style:none;padding:0;margin:0}
ul.cal-items>li{display:flex;align-items:flex-start;gap:var(--s3);margin:0 0 var(--s2)}
.ev-thumb{flex:none;display:block;width:48px;height:48px;border-radius:8px;object-fit:cover;background:var(--raised);
  border:1px solid var(--line)}
.cal-item-text{min-width:0;flex:1 1 auto;align-self:center}
/* Day by day's bar: the Upcoming/Past tabs, then the Tiles/List switch, wrapping on a phone. */
.cal-bar{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 var(--s4);margin:0 0 var(--s3)}
.cal-bar nav.pager{margin:0 0 var(--s2)}
/* The Layout switch: icon-only buttons (.button.icon-only gives the 44px target). Each is positioned, so the current
   one's .sr-only name has a positioned ancestor. The current one is not a control: no pointer, press or hover change,
   in every Style (:root lifts these above the Styles' .ghost and .button rules); it is filled and carries a bar along
   its foot, so it never differs by colour alone. */
nav.pager.view-switch .button{position:relative}
:root nav.pager.view-switch strong.button,:root nav.pager.view-switch strong.button:hover,
:root nav.pager.view-switch strong.button:active{cursor:default;transform:none;color:var(--accent-ink);
  background:var(--accent-soft);border-color:var(--accent);box-shadow:inset 0 -3px 0 var(--accent)}
/* Tiles: a 2:1 photo box (sized by aspect-ratio and the img's width/height, so nothing shifts), then the text.
   One column at phone width. The title link covers the tile, so the whole tile opens the event. */
ul.cal-tiles{list-style:none;padding:0;margin:var(--s2) 0 var(--s3);display:grid;
  grid-template-columns:repeat(auto-fill,minmax(min(100%,232px),1fr));gap:var(--s3)}
li.cal-tile{position:relative;display:flex;flex-direction:column;min-width:0;margin:0;background:var(--surface);
  border:1px solid var(--line);border-radius:var(--radius-ctl);overflow:hidden}
li.cal-tile:hover{border-color:var(--field)}
/* The placeholder pattern is every photo box's background: a photo that fails to load leaves the pattern, not a blank box. */
.tile-photo{display:block;width:100%;height:auto;aspect-ratio:2/1;object-fit:cover;object-position:50% 35%;
  background:repeating-linear-gradient(135deg,var(--raised) 0 10px,var(--bg) 10px 12px);border-bottom:1px solid var(--line)}
/* A broken image renders ::after (a loaded one never does): it covers the browser's broken-image icon with the pattern. */
img.tile-photo{position:relative}
img.tile-photo::after{content:"";position:absolute;inset:0;background:inherit}
/* No large photo: the thumbnail at its own 80px (contained, never stretched) in the middle of the pattern. */
.tile-photo-none{display:flex;align-items:center;justify-content:center}
.tile-thumb{display:block;width:80px;height:80px;object-fit:contain;border-radius:var(--radius-ctl)}
li.cal-tile:focus-within{border-color:var(--accent);outline:2px solid var(--accent);outline-offset:2px}
.tile-body{padding:var(--s2) var(--s3) var(--s3);overflow-wrap:anywhere}
.tile-body p{margin:0 0 var(--s1)}
.tile-time{color:var(--muted);font-size:var(--t-sm);font-weight:600}
.tile-title{font-weight:600}
.tile-title a{text-decoration:none}
.tile-title a:hover{text-decoration:underline}
.tile-title a::after{content:"";position:absolute;inset:0}
.tile-body .muted{font-size:var(--t-sm)}
nav.type-filter,nav.status-filter{display:flex;flex-wrap:wrap;gap:0 var(--s4);margin:0 0 var(--s3)}
nav.type-filter a,nav.status-filter a{display:inline-flex;align-items:center;min-height:var(--tap)}
/* ---- Per-palette rules. The default (Night market) ones are scoped to :root:not([data-palette]) so no other
   palette inherits them; each other palette's sit under its data-palette. Tokens above do the colours. ---- */
/* Night market: lantern glows behind the header, a gradient hairline under it. Static, so nothing to reduce. */
:root:not([data-palette]) header.site::before{content:"";position:absolute;inset:0;
  pointer-events:none;background:radial-gradient(240px 130px at 6% 30%,var(--glow-a),transparent 70%),
  radial-gradient(280px 130px at 50% 0,var(--glow-b),transparent 70%),
  radial-gradient(220px 130px at 94% 30%,var(--glow-c),transparent 70%);
  background-size:100% 180px;background-position:0 -60px;background-repeat:no-repeat}
:root:not([data-palette]) header.site .bar{position:relative}
:root:not([data-palette]) header.site::after{height:2px;background:linear-gradient(90deg,var(--rule-a),var(--rule-b) 55%,var(--ok-ink))}
/* Potluck: hand-drawn feel. Thick outlines, paper-offset shadows, uneven corners, pill buttons and tabs. */
:root[data-palette="potluck"] .card{border:3px solid var(--fg);box-shadow:6px 6px 0 var(--line);
  border-radius:24px 20px 26px 18px/18px 26px 20px 24px}
:root[data-palette="potluck"] header.site{background:var(--raised)}
:root[data-palette="potluck"] header.site::after{height:6px;
  background:repeating-linear-gradient(90deg,var(--rule-a) 0 24px,var(--rule-b) 24px 48px,var(--ok-ink) 48px 72px,var(--accent) 72px 96px)}
:root[data-palette="potluck"] nav.site{border-bottom:0;padding:var(--s2) 0}
/* The band for a group's second row sits in the nav's bottom padding; the line above must not take it away. */
@media (scripting:enabled){:root[data-palette="potluck"] nav.site{padding-bottom:calc(var(--tap) + 1px + var(--s2))}}
:root[data-palette="potluck"] nav.site a,:root[data-palette="potluck"] nav.site summary{border:2px solid transparent;
  border-radius:var(--radius-pill);min-height:var(--tap);margin:2px 0}
:root[data-palette="potluck"] nav.site a[aria-current="page"],:root[data-palette="potluck"] nav.site summary.here{
  border-color:var(--fg);background:var(--sel);color:var(--fg)}
:root[data-palette="potluck"] nav.site a:hover,:root[data-palette="potluck"] nav.site summary:hover{background:var(--sel)}
:root[data-palette="potluck"] details.ui-collapsible{border:2px solid var(--fg);border-radius:18px 14px 20px 12px}
:root[data-palette="potluck"] button,:root[data-palette="potluck"] .button{border-radius:var(--radius-pill);border-width:2px;
  box-shadow:0 4px 0 var(--btn-hover)}
:root[data-palette="potluck"] button:active,:root[data-palette="potluck"] .button:active{transform:translateY(3px);
  box-shadow:0 1px 0 var(--btn-hover)}
:root[data-palette="potluck"] .ghost,:root[data-palette="potluck"] .secondary,:root[data-palette="potluck"] .danger{
  border:2px solid var(--fg);color:var(--fg);box-shadow:0 4px 0 var(--line)}
:root[data-palette="potluck"] .ghost:hover,:root[data-palette="potluck"] .secondary:hover{background:var(--sel);
  border-color:var(--fg);color:var(--fg)}
:root[data-palette="potluck"] .danger{color:var(--attn)}
:root[data-palette="potluck"] .danger:hover{color:var(--attn-ink);background:var(--attn-soft);border-color:var(--attn)}
:root[data-palette="potluck"] .theme-toggle button,:root[data-palette="potluck"] .palette-pick select{box-shadow:none}
:root[data-palette="potluck"] .theme-toggle button:active{transform:none}
:root[data-palette="potluck"] input,:root[data-palette="potluck"] select,:root[data-palette="potluck"] textarea{
  border:2px solid var(--fg);background:var(--surface)}
:root[data-palette="potluck"] .badge{border:2px solid currentColor;padding:2px 10px}
:root[data-palette="potluck"] .note{border:2px dashed var(--accent);border-radius:16px;background:var(--accent-soft);color:var(--fg)}
:root[data-palette="potluck"] .theme-toggle{border:2px solid var(--fg)}
:root[data-palette="potluck"] th{text-transform:uppercase;font-size:.75rem;letter-spacing:.06em}
:root[data-palette="potluck"] table.cal-grid{border-collapse:separate;border-spacing:4px}
:root[data-palette="potluck"] td.cal{border:2px solid var(--line);border-radius:14px;height:84px}
:root[data-palette="potluck"] td.cal.past,:root[data-palette="potluck"] td.cal.out{border-color:transparent}
:root[data-palette="potluck"] td.busy0{border-color:var(--ok-ink)}
:root[data-palette="potluck"] td.busy3{box-shadow:none;border-color:var(--attn)}
:root[data-palette="potluck"] .swatch{border-radius:50%;border:2px solid var(--fg)}
:root[data-palette="potluck"] a.cal-add{border:2px solid var(--fg);border-radius:50%;color:var(--fg);font-size:1rem;
  min-width:26px;min-height:26px}
:root[data-palette="potluck"] nav.type-filter a,
:root[data-palette="potluck"] nav.status-filter a{border:2px solid var(--line);border-radius:var(--radius-pill);padding:0 12px;
  min-height:var(--tap);text-decoration:none;color:var(--fg)}
:root[data-palette="potluck"] nav.type-filter a[aria-current="page"],
:root[data-palette="potluck"] nav.status-filter a[aria-current="page"]{border-color:var(--fg);background:var(--sel)}
@media (max-width:639.98px){:root[data-palette="potluck"] .card{box-shadow:4px 4px 0 var(--line)}
:root[data-palette="potluck"] table.stack tr{border:2px solid var(--line);border-radius:16px}}
/* Quiet: no cards. Hairlines and space do the grouping; badges are a dot and a word. */
:root[data-palette="quiet"] header.site{background:var(--bg)}
:root[data-palette="quiet"] header.site::after{height:1px;background:var(--line)}
:root[data-palette="quiet"] header.site .brand{font-weight:500;font-size:var(--t-base);letter-spacing:.02em}
:root[data-palette="quiet"] nav.site{background:var(--bg)}
:root[data-palette="quiet"] nav.site a,:root[data-palette="quiet"] nav.site summary{font-weight:400;border-bottom-width:1px}
:root[data-palette="quiet"] nav.site a:hover,:root[data-palette="quiet"] nav.site summary:hover{background:transparent;color:var(--fg)}
:root[data-palette="quiet"] nav.site a[aria-current="page"],:root[data-palette="quiet"] nav.site summary.here{font-weight:500;
  border-bottom-color:var(--fg)}
:root[data-palette="quiet"] nav.site .nav-sub,:root[data-palette="quiet"] nav.site::after{background:var(--bg)}
:root[data-palette="quiet"] details.ui-collapsible{border-width:0 0 1px;border-radius:0}
:root[data-palette="quiet"] details.ui-collapsible>summary,:root[data-palette="quiet"] .ui-collapsible-body{padding-left:0;
  padding-right:0}
:root[data-palette="quiet"] .card{background:transparent;border:0;border-top:1px solid var(--line);padding:var(--s5) 0;margin:0}
:root[data-palette="quiet"] main>.card:first-child{border-top:0;padding-top:0}
:root[data-palette="quiet"] h1{font-size:1.6rem;font-weight:500;letter-spacing:.01em}
:root[data-palette="quiet"] h2{font-size:1.1rem;font-weight:500;letter-spacing:.01em}
:root[data-palette="quiet"] button,:root[data-palette="quiet"] .button{font-weight:500}
:root[data-palette="quiet"] .ghost,:root[data-palette="quiet"] .secondary{color:var(--fg);border-color:var(--line)}
:root[data-palette="quiet"] .ghost:hover,:root[data-palette="quiet"] .secondary:hover{color:var(--fg);background:var(--raised);
  border-color:var(--field)}
:root[data-palette="quiet"] .badge{background:transparent;color:var(--muted);padding:0;font-weight:500;font-size:.8rem}
:root[data-palette="quiet"] .badge::before{content:"·" / "";margin-right:6px}
:root[data-palette="quiet"] .badge.ok{color:var(--ok-ink)}
:root[data-palette="quiet"] .badge.attn{color:var(--attn-ink)}
:root[data-palette="quiet"] .badge.info{color:var(--accent-ink)}
:root[data-palette="quiet"] .note{background:transparent;border:0;border-left:1px solid var(--field);color:var(--muted);
  padding:var(--s1) var(--s4)}
:root[data-palette="quiet"] .note.attn{color:var(--attn-ink);border-left-color:var(--attn)}
:root[data-palette="quiet"] .note.info{color:var(--fg);border-left-color:var(--accent)}
:root[data-palette="quiet"] th{font-weight:500}
:root[data-palette="quiet"] .theme-toggle button[aria-pressed="true"]{background:transparent;color:var(--fg);
  text-decoration:underline;text-underline-offset:4px}
:root[data-palette="quiet"] .desc-text{background:transparent;border-left:1px solid var(--line)}
@media (max-width:639.98px){:root[data-palette="quiet"] table.stack tr{background:transparent;border:0;
  border-top:1px solid var(--line);padding:var(--s3) 0}}
/* Leaderboard on a phone, once LEADERBOARD_SCRIPT has run (it sets .lb-js on the page): one line per host (place,
   name, events) under a small heading line; the row's button, or a tap on the row, opens its medals and streaks.
   Where the script did not run the rows stay the labelled cards above, since nothing could open them. The award
   boards share the class and keep their cards. :root lifts these over the palettes' card rules. */
@media (max-width:639.98px){
:root.lb-js table.leaderboard:not(.award-board) thead{position:static;display:block;width:auto;height:auto;overflow:visible;clip-path:none}
:root.lb-js table.leaderboard:not(.award-board) thead tr{display:flex;gap:var(--s2);margin:0;
  padding:var(--s1) var(--tap) var(--s1) var(--s2);
  background:transparent;border:0;border-bottom:1px solid var(--line);border-radius:0}
.lb-js table.leaderboard:not(.award-board) th{display:none;padding:0;border:0;font-size:var(--t-sm);color:var(--muted)}
.lb-js table.leaderboard:not(.award-board) th.c-host{display:block;flex:1;padding-left:calc(1.75rem + var(--s2))}
.lb-js table.leaderboard:not(.award-board) th.c-events{display:block}
:root.lb-js table.leaderboard:not(.award-board) tbody tr{display:flex;flex-wrap:wrap;align-items:center;gap:0 var(--s2);
  min-height:var(--tap);
  margin:0;padding:0 0 0 var(--s2);background:transparent;border:0;border-bottom:1px solid var(--line);border-radius:0}
:root.lb-js table.leaderboard:not(.award-board) tbody tr.you-row{background:var(--accent-soft)}
:root.lb-js table.leaderboard:not(.award-board) tbody tr.desktop-only{display:none}
.lb-js table.leaderboard:not(.award-board) td{display:block;padding:0}
.lb-js table.leaderboard:not(.award-board) td::before{content:none}
.lb-js table.leaderboard:not(.award-board) td.c-place{flex:0 0 1.75rem;text-align:right;font-weight:700;color:var(--muted);
  font-variant-numeric:tabular-nums}
.lb-js table.leaderboard:not(.award-board) td.c-host{flex:1 1 0;min-width:0;display:flex;align-items:center;gap:var(--s2)}
/* The name is cut with an ellipsis; the "You" badge beside it never is. */
.lb-js table.leaderboard:not(.award-board) td.c-host .who{min-width:0}
/* What is cut is the name's own <bdi>, which takes the name's direction: a right-to-left name keeps its start. The
   link around it is not clipped, so its focus ring is whole. */
.lb-js table.leaderboard:not(.award-board) td.c-host .who a,.lb-js table.leaderboard:not(.award-board) td.c-host .who bdi{display:block;
  min-width:0}
.lb-js table.leaderboard:not(.award-board) td.c-host .who bdi{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lb-js table.leaderboard:not(.award-board) td.c-host .badge{flex:none}
/* On the narrowest phones the badge goes under the name, which then has the whole column. */
@media (max-width:359.98px){.lb-js table.leaderboard:not(.award-board) tr.you-row td.c-host .l1{flex-wrap:wrap}
.lb-js table.leaderboard:not(.award-board) tr.you-row td.c-host .who{flex:0 0 100%}}
.lb-js table.leaderboard:not(.award-board) td.c-events{min-width:1.5rem;text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
.lb-js table.leaderboard:not(.award-board) td.c-more{display:block}
/* A placeholder row has no arrow: its cell keeps the arrow's width, so the count sits where it will. */
.lb-js table.leaderboard:not(.award-board) tr.ph td.c-more{flex:0 0 var(--tap)}
.lb-js table.leaderboard:not(.award-board) tr.ph td.c-events{text-align:right}
/* A phone has no streak column: the marks are under the name, the words in the opened row. */
.lb-js table.leaderboard:not(.award-board) td.c-st{display:none}
.lb-js table.leaderboard:not(.award-board) td.c-detail{display:none;order:1;flex:0 0 100%;
  padding:0 var(--s2) var(--s1) calc(1.75rem + var(--s2));
  font-size:var(--t-sm)}
.lb-js table.leaderboard:not(.award-board) td.c-detail::before{content:attr(data-label);flex:0 0 5.5rem;float:none;width:auto;
  margin:0;padding:0;font-weight:600;color:var(--muted)}
.lb-js table.leaderboard:not(.award-board) tr.open td.c-detail{display:flex;gap:var(--s2)}
.lb-js table.leaderboard:not(.award-board) tr.open td.c-detail[data-label="Best ever"],
.lb-js table.leaderboard:not(.award-board) tr.open td.c-link{padding-bottom:var(--s2)}
:root.lb-js table.leaderboard:not(.award-board) tbody tr.open:not(.you-row){background:var(--raised);
  border-radius:var(--radius-ctl)}
/* Two lines per host: the name with the whole width to itself, and under it the small marks (medals, and the streaks
   running now). The opened row says the same in words. */
:root.lb-js table.leaderboard:not(.award-board) tbody tr{min-height:52px}
.lb-js table.leaderboard:not(.award-board) td.c-host{display:grid;gap:1px;padding:var(--s1) 0}
.lb-js table.leaderboard:not(.award-board) td.c-host .l1{display:flex;align-items:center;gap:var(--s2);min-width:0}
/* With the line to itself a name is never cut: a very long one wraps. */
.lb-js table.leaderboard:not(.award-board) td.c-host .l1 .who bdi{overflow:visible;white-space:normal;overflow-wrap:break-word}
.lb-js table.leaderboard:not(.award-board) td.c-host .l2{display:flex;justify-self:start;gap:var(--s1) 6px;font-size:.75rem}
/* Closer together, so five marks fit on one line: the drawings have some room of their own at the sides. */
.lb-js table.leaderboard:not(.award-board) td.c-host .l2>*{gap:2px}
@media (max-width:414.98px){.lb-js table.leaderboard:not(.award-board) td.c-host .l2{column-gap:var(--s1)}}
/* The opened row says the marks in words: the line of them goes. On paper every row is opened, so it goes there too. */
.lb-js table.leaderboard:not(.award-board) tr.open td.c-host .l2{display:none}
/* A host with no medal in an awarded month: no bare "Medal:" line. */
.lb-js table.leaderboard:not(.award-board) tr.open td.c-detail:empty{display:none}
.lb-js table.leaderboard:not(.award-board) td.gap-cell{flex:1;padding:var(--s2)}
.row-more{display:grid;place-items:center;width:var(--tap);height:var(--tap);padding:0;border:0;border-radius:var(--radius-ctl);
  background:transparent;color:var(--muted);cursor:pointer}
/* Not a pill with a pressed edge in Potluck: only a chevron. */
:root:root button.row-more{border:0;box-shadow:none;border-radius:var(--radius-ctl);transform:none}
/* The site's filled hover is for real buttons; a phone keeps :hover after a tap. */
:root:root button.row-more:hover,:root:root button.row-more:active{background:transparent;color:var(--muted);border:0}
@media (hover:hover){:root:root button.row-more:hover{color:var(--fg)}}
.row-more::before{content:"";width:.45em;height:.45em;border:solid currentColor;border-width:0 2px 2px 0;
  transform:translateY(-2px) rotate(45deg);transition:transform 150ms ease}
.row-more[aria-expanded="true"]::before{transform:translateY(2px) rotate(-135deg)}
.all-hosts>.ui-collapsible-body{padding:0 0 var(--s2)}
/* On paper nothing can be opened: every row shows its details, and no arrows. */
@media print{.lb-js table.leaderboard:not(.award-board) td.c-detail{display:block}
.lb-js table.leaderboard:not(.award-board) td.c-detail::before{margin-right:.5em}
.lb-js table.leaderboard:not(.award-board) td.c-host .l2{display:none}
.lb-js table.leaderboard:not(.award-board) td.c-detail:empty,.lb-js table.leaderboard:not(.award-board) td.c-more{display:none}}}
/* Staff clean-ups. Features: one short row each, Edit at the end (its form is in a pop-up, formModal in ui/modal). */
.ft-list{margin:var(--s4) 0;padding:0;list-style:none;overflow-wrap:anywhere;border-top:1px solid var(--line)}
.ft-list>li{display:grid;grid-template-columns:minmax(0,1fr) 17rem auto;gap:var(--s1) var(--s4);align-items:center;
padding:10px 0;border-bottom:1px solid var(--line)}
.ft-what h2{margin:0;font-size:1rem;line-height:1.5}
.ft-what p{margin:0}
.ft-what>.muted,.ft-now>.muted{font-size:var(--t-sm);line-height:1.4}
.ft-what>.note{margin-top:var(--s1)}
.ft-now{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2);min-width:0}
@media (max-width:639.98px){.ft-list>li{grid-template-columns:minmax(0,1fr) auto}
.ft-what{grid-column:1 / -1}}
/* Without JavaScript the form opens in place: the whole row's width, not the button's column. */
.ft-list>li:has(>details.ui-modal[open])>details.ui-modal{grid-column:1 / -1}
/* Identity changes: the member first, the change as one sentence. On a phone each row is four short lines, no labels. */
.idc-name{font-weight:700}
/* A long name wraps in its own column; the date and the link keep their line. */
@media (min-width:640px){table.changes :is(th,td):nth-child(n+3){white-space:nowrap}}
.idc-sub{display:block;color:var(--muted);font-size:var(--t-sm)}
.idc-pics{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin-top:var(--s1)}
@media (max-width:639.98px){table.stack.changes tr{display:grid;grid-template-columns:minmax(0,1fr) auto;
gap:2px var(--s3);margin:0;padding:var(--s3) 0;background:none;border:0;border-bottom:1px solid var(--line);
border-radius:0}
table.stack.changes td{display:block;padding:0}
table.stack.changes td::before{content:none}
table.stack.changes td:nth-child(-n+2){grid-column:1 / -1}
table.stack.changes td:nth-child(n+3){color:var(--muted);font-size:var(--t-sm)}
.idc-sub{display:inline;margin-left:var(--s1)}}
/* On paper nothing can be opened: these pages' folds show what is in them. */
@media print{.paper-open>details.ui-collapsible::details-content,
.paper-open>.ret-part>details.ui-collapsible::details-content{display:block;content-visibility:visible}}
/* Retention: the explanations are folded under each part. */
.ret-part{margin-bottom:var(--s5)}
.ret-part>figure{margin-bottom:var(--s2)}
.ret-part>.ui-collapsible{margin:var(--s3) 0 0}
.ret-period{margin-bottom:0}
/* Event fees: the set-fee page, the text to paste, and Home's fee line. */
.crumb{font-size:var(--t-sm);color:var(--muted);margin:0 0 var(--s2)}
.crumb a{color:var(--muted)}
.hello{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s2) var(--s3);margin:0 0 var(--s4)}
.hello h1{margin:0}
.card.focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.fee-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:var(--s4);align-items:start}
.fee-grid .card{margin:0 0 var(--s4)}
.f{display:block;margin:0 0 var(--s3)}
.f>span{display:block;font-weight:600;margin-bottom:4px}
.f>small{display:block;color:var(--muted);font-size:var(--t-sm);margin-top:4px}
.f input[type=text],.f select{width:100%;box-sizing:border-box}
.row2f{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--s3)}
.f>span.money{position:relative;font-weight:400;margin:0}
.money input[type=text]{padding-left:26px}
.money::before{content:"$";position:absolute;left:11px;top:50%;transform:translateY(-50%);color:var(--muted);font-weight:600}
.handle{display:grid;grid-template-columns:22px 92px minmax(0,1fr);gap:var(--s2) var(--s3);align-items:center;
  padding:var(--s2) 0;border-top:1px solid var(--line)}
.handle:first-of-type{border-top:0}
.handle b{font-weight:600}
.handle input[type=text]{width:100%;box-sizing:border-box}
.handle.off b,.handle.off input[type=text]{color:var(--muted)}
.handle small{grid-column:3;color:var(--muted);font-size:var(--t-sm);margin-top:-4px}
/* My payment details: the same rows without a box to tick. */
.handle.plain{grid-template-columns:92px minmax(0,1fr)}
.handle.plain small{grid-column:2}
.card.narrow{max-width:640px;box-sizing:border-box}
.lock{background:var(--raised);border-radius:10px;padding:var(--s3);font-size:var(--t-sm);color:var(--muted);
  margin:var(--s3) 0}
.lock b{color:var(--fg)}
.peek{border:1px solid var(--line);border-radius:18px;padding:var(--s3);background:var(--bg)}
.peek .card{margin:0;padding:var(--s3)}
.amount{display:flex;align-items:baseline;gap:var(--s3);flex-wrap:wrap;margin:0 0 var(--s3)}
.amount .n{font-size:2.6rem;font-weight:700;line-height:1}
.amount .to{color:var(--muted)}
.methods{display:flex;flex-wrap:wrap;gap:var(--s2);margin:0 0 var(--s3)}
.method{display:inline-flex;align-items:center;min-height:40px;padding:0 16px;border:1px solid var(--line);
  border-radius:999px;font-weight:600;background:var(--surface);color:var(--fg)}
.method[hidden]{display:none}
.kv{display:flex;align-items:center;gap:var(--s3);padding:10px var(--s3);border:1px solid var(--line);
  border-radius:10px;margin:0 0 var(--s2);background:var(--surface)}
.kv[hidden]{display:none}
.kv .txt{flex:1;min-width:0}
.kv .k{display:block;font-size:var(--t-sm);color:var(--muted)}
.kv .v{display:block;font-weight:700;font-size:var(--t-lg);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  overflow-wrap:anywhere}
.fine{font-size:var(--t-sm);color:var(--muted);margin:var(--s3) 0 0}
.tpl{white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:var(--t-sm);
  background:var(--raised);border-radius:10px;padding:var(--s3);margin:var(--s2) 0 var(--s3);line-height:1.5;
  overflow-wrap:anywhere}
.two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--s4);align-items:start;
  margin:0 0 var(--s4)}
.two .card{margin:0}
.fee-line{display:flex;flex-wrap:wrap;gap:4px var(--s3);justify-content:space-between;align-items:center;
  background:var(--raised);border-radius:10px;padding:var(--s2) var(--s3);margin:0 0 var(--s2)}
.fee-line .links{display:inline-flex;gap:var(--s3)}
.ev-main .fee-line{margin:var(--s3) 0 0}
progress.pl-bar.fee-bar{display:inline-block;width:70px;height:6px;margin:0 var(--s1) 0 var(--s2);vertical-align:middle;
  background:var(--line)}
.row-fee{display:block;margin-top:4px;font-size:var(--t-sm)}
.row-fee a{display:inline-block;min-height:24px}
@media (max-width:639.98px){.fee-grid,.two,.row2f{grid-template-columns:minmax(0,1fr)}
  .handle{grid-template-columns:22px minmax(0,1fr)}
  .handle.plain{grid-template-columns:minmax(0,1fr)}
  .handle input[type=text],.handle small,.handle.plain small{grid-column:1/-1}
  .amount .n{font-size:2.2rem}
  .fee-line{background:transparent;border-top:1px solid var(--line);border-radius:0;padding:var(--s2) 0}}
/* Event fees: the paid list (src/web/host/paidListPage.ts). */
.pl-sum{display:flex;flex-wrap:wrap;gap:var(--s3) var(--s5);align-items:center;margin:0 0 var(--s3)}
.pl-sum .n{font-size:1.9rem;font-weight:700;line-height:1.1}
.pl-sum .l{font-size:var(--t-sm);color:var(--muted)}
progress.pl-bar{appearance:none;flex:1 1 220px;height:12px;border:0;border-radius:999px;overflow:hidden;
background:var(--raised);color:var(--btn)}
progress.pl-bar::-webkit-progress-bar{background:transparent}
progress.pl-bar::-webkit-progress-value{background:var(--btn);border-radius:999px;transition:inline-size .3s}
progress.pl-bar::-moz-progress-bar{background:var(--btn);border-radius:999px}
.pl-grp{display:flex;align-items:center;gap:var(--s1);margin:var(--s4) 0 var(--s1);font-size:var(--t-sm);font-weight:700;
letter-spacing:.05em;text-transform:uppercase;color:var(--muted)}
.pl-sum+div>.pl-grp{margin-top:var(--s2)}
.pl-grp .count{display:inline-grid;place-items:center;min-width:1.35rem;height:1.35rem;margin-left:var(--s1);
padding:0 .3rem;border-radius:var(--radius-pill);background:var(--attn);color:var(--attn-soft);font-size:.75rem;
letter-spacing:0;line-height:1}
.pl{list-style:none;margin:0;padding:0}
.pl li{position:relative;border-top:1px solid var(--line)}
.pl li:first-child{border-top:0}
.pl .who{display:flex;flex-wrap:wrap;align-items:center;gap:2px var(--s2);min-width:0}
.pl li>.who,.pl summary{box-sizing:border-box;min-height:49px;padding:6px 6.6rem 6px 0}
.pl li.wide>.who,.pl li.wide summary{padding-right:8.2rem}
.pl li.slim summary{padding-right:3.4rem}
.pl li.waiting>.who{padding-right:0}
.pl .who strong{overflow-wrap:anywhere}
.pl .sub{font-size:var(--t-sm);color:var(--muted)}
.pl .code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--fg)}
.pl .nowrap{white-space:nowrap}
.pl-ask u{color:var(--accent);text-underline-offset:2px}
.pl details[open] .pl-ask{display:none}
/* After the event: on Home until when, and the button to take it off. */
.pl-over{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s3);align-items:center;justify-content:space-between}
.pl-over p{margin:0;flex:1 1 16rem}
.pl-over form{margin:0}
/* Tap the person: the arrow, and what opens under the row. */
.pl details{margin:0}
.pl summary{display:flex;align-items:center;font-weight:400;list-style:none}
.pl summary::-webkit-details-marker{display:none}
.pl .chev{order:3;width:.5em;height:.5em;margin:-4px 0 0 2px;border:solid var(--muted);border-width:0 2px 2px 0;
transform:rotate(45deg)}
.pl details[open] .chev{margin-top:4px;transform:rotate(-135deg)}
.pl-panel{display:grid;gap:var(--s3);margin:0 0 var(--s3);padding:var(--s3);border-radius:var(--radius-ctl);
background:var(--raised)}
.pl-panel form{margin:0}
.pl-panel button{min-height:44px;background:var(--surface)}
.pl-how{display:flex;flex-wrap:wrap;align-items:center;gap:6px;scroll-margin:8rem 0 11rem}
.pl-target{position:absolute;scroll-margin-top:8rem}
.pl-how b{font-size:var(--t-sm)}
.pl-how button{gap:0;padding:4px 9px;font-size:var(--t-sm)}
.pl-how button.on{color:var(--ok-ink);background:var(--ok-soft);border-color:var(--ok-ink)}
.pl-do{display:flex;align-items:center;gap:var(--s3)}
.pl-do .why{font-size:var(--t-sm);color:var(--muted)}
.pl-hint{margin:0 0 var(--s1);font-size:var(--t-sm);color:var(--muted)}
[data-pl]:focus{outline:none}
.pl .act{position:absolute;top:3px;right:0;display:flex;align-items:center;min-height:44px}
.pl .act form{margin:0}
.pl .act button{min-height:36px;padding:4px 12px;white-space:nowrap}
.pl .act button.undo,.pl .act button.undo:hover{padding:4px 0;border-color:transparent;background:transparent;
color:var(--muted);font-size:var(--t-sm);font-weight:400;text-decoration:underline;text-underline-offset:2px}
.pl .act button.undo:hover{color:var(--fg)}
.pl li.waiting strong{color:var(--muted)}
.pl-tick{width:.8em;height:.8em;margin-right:4px;vertical-align:-.05em;fill:none;stroke:currentColor;stroke-width:2;
stroke-linecap:round;stroke-linejoin:round}
.pl button.pl-saving{opacity:.75;cursor:progress}
.pl button.pl-saving::before{content:"";width:.7em;height:.7em;border:2px solid currentColor;
border-right-color:transparent;border-radius:50%;animation:pl-spin .8s linear infinite}
.pl li.pl-flash{animation:pl-glow .33s ease-out both}
.pl li.pl-flash .pl-tick path{stroke-dasharray:14;animation:pl-draw .3s ease-out both}
@keyframes pl-spin{to{transform:rotate(1turn)}}
@keyframes pl-glow{from,to{background:transparent}40%{background:var(--ok-soft)}}
@keyframes pl-draw{from{stroke-dashoffset:14}to{stroke-dashoffset:0}}
.pl-toast{position:fixed;z-index:6;left:var(--s3);right:var(--s3);bottom:calc(var(--s5) + env(safe-area-inset-bottom,0px));
display:flex;justify-content:center;pointer-events:none}
.pl-toast>span{display:inline-flex;align-items:center;gap:var(--s3);padding:10px 16px;border-radius:22px;
background:var(--fg);color:var(--bg);font-weight:600;box-shadow:0 8px 24px rgb(0 0 0 / .25);pointer-events:auto}
.pl-toast>span:has(button)::before{content:"✓"}
.pl-toast button,.pl-toast button:hover{min-height:28px;padding:0 var(--s1);border:0;background:transparent;color:inherit;
text-decoration:underline;text-underline-offset:2px}
@media (max-width:799.98px){.pl-toast{bottom:calc(76px + env(safe-area-inset-bottom,0px))}}
@media (max-width:639.98px){.pl li>.who,.pl summary{min-height:58px}
.pl .act{top:7px}
.pl .act button{min-height:44px}
.pl .act button:not(.undo){padding:4px 10px}
.pl .chev{order:0}
.pl-how b{flex:1 0 100%}
.pl-do{flex-direction:column;align-items:flex-start;gap:2px}
.pl .sub{flex:1 0 100%}
.pl li.wide strong{flex:1 0 100%}
.pl li.wide .sub{flex-basis:calc(100% + 8.2rem);margin-right:-8.2rem}}
@media (max-width:359.98px){.pl li.wide strong{order:-2;flex:0 1 auto;max-width:calc(100% - 1.2rem)}
.pl li.wide .chev{order:-1}}
@media (max-width:359.98px){.pl .act button:not(.undo){padding:4px 8px}}
/* Event fees: the pay page. */
.pay{max-width:600px;margin:0 auto}
.payhead{display:flex;gap:var(--s3);align-items:center;margin:0 0 var(--s4)}
.payhead h1{margin:0;font-size:var(--t-xl);line-height:1.2}
.payhead .muted{font-size:var(--t-sm)}
.pay-date{flex:0 0 64px;text-align:center;border:1px solid var(--line);border-radius:12px;overflow:hidden;
  background:var(--surface)}
.pay-date b{display:block;background:var(--raised);font-size:12px;letter-spacing:.08em;text-transform:uppercase;
  padding:2px 0;color:var(--muted)}
.pay-date i{display:block;font-style:normal;font-size:1.5rem;font-weight:700;line-height:1.3}
.pay-date u{display:block;text-decoration:none;font-size:12px;color:var(--muted);padding-bottom:4px}
a.method{text-decoration:none}
.method.on{background:var(--accent-soft);color:var(--accent-ink);border-color:var(--accent)}
.kv button{flex:0 0 auto}
.kv.code{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.button.big{display:flex;width:100%;justify-content:center;box-sizing:border-box;margin-top:var(--s3)}
.stepn{display:flex;gap:var(--s3);align-items:flex-start;margin:var(--s4) 0 var(--s2)}
.stepn i{flex:0 0 26px;height:26px;border-radius:50%;background:var(--btn);color:var(--btn-fg);font-style:normal;
  font-weight:700;font-size:14px;display:flex;align-items:center;justify-content:center}
@media print{.stepn i{color:#000;background:#fff;border:1px solid #000}}
.pay-status{display:flex;align-items:center;gap:var(--s3);padding:var(--s3);border-radius:10px;
  background:var(--raised);margin:var(--s3) 0 0}
.pay-status.ok{background:var(--ok-soft);color:var(--ok-ink)}
.pay-status .txt{flex:1;min-width:0}
/* On a phone a long button (I've paid with Cash App) goes under the words. */
form.pay-status{flex-wrap:wrap}
form.pay-status .txt{flex:1 1 9rem}
.pay-status .txt span{display:block;font-size:var(--t-sm);color:var(--muted)}
.pay-status.ok .txt span{color:inherit}
.pay-status+.kv.code{margin-top:var(--s3)}.pay-status+form.pay-status{margin-top:var(--s3)}
.after-ask{margin:var(--s4) 0 0}
.after-ask h2{margin:0 0 var(--s1)}
.after-ask p{margin:0 0 var(--s2)}
.after-ask>:last-child{margin-bottom:0}
.signin{text-align:center;padding:var(--s4) 0 var(--s2)}
.signin .button{min-width:240px;justify-content:center}
.lockrow{display:flex;gap:var(--s3);align-items:center;padding:10px var(--s3);border:1px dashed var(--field);
  border-radius:10px;margin:0 0 var(--s2);color:var(--muted)}
.lockrow .bar{flex:1;height:12px;border-radius:6px;background:var(--raised)}
.pay .acc{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);margin:var(--s3) 0 0}
.pay .acc>summary{display:flex;align-items:center;justify-content:space-between;gap:var(--s3);padding:var(--s3) var(--s4);
font-weight:600;cursor:pointer;list-style:none}
.pay .acc>summary::-webkit-details-marker{display:none}
.pay .acc>summary::after{content:"";flex:none;width:.4em;height:.4em;border:solid currentColor;border-width:0 2px 2px 0;
transform:translateY(-2px) rotate(45deg)}
.pay .acc[open]>summary::after{transform:translateY(1px) rotate(-135deg)}
.pay .acc>:not(summary){margin-left:var(--s4);margin-right:var(--s4)}
.pay .acc>:last-child:not(summary){margin-bottom:var(--s4)}
.pay-foot{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s3);align-items:center;margin:var(--s4) 0 0}
.pay-foot .fine{margin:0;flex:1 1 auto}
@media (max-width:639.98px){.pay-date{flex-basis:54px}.signin .button{min-width:0;width:100%}}
/* The staff side menu (ui/sideNav.ts): from 800px up on a screen, in place of the accordion nav. Under that the
   phone's bar and row above are the menu. The body is the grid, so the list runs the page's full height. Only a
   page that has the menu is has-side: host pages share has-bar and this stylesheet, and keep their own layout. */
nav.side{display:none}
@media screen and (min-width:800px){
body.has-side{display:grid;grid-template-columns:minmax(0,1fr) 12.5rem minmax(0,1056px) minmax(0,1fr);
grid-template-rows:auto 1fr;min-height:100vh}
body.has-side>header.site{grid-column:1/-1;min-width:0}
body.has-side>nav.site:not(.sections){display:none}
body.has-side>nav.side{display:block;grid-column:2;padding:var(--s4) var(--s2);background:var(--surface);
border-right:1px solid var(--line)}
body.has-side>main{grid-column:3;width:100%;min-width:0;max-width:none;margin:0;padding:var(--s5) var(--s4) var(--s6)}
nav.side a{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2);min-height:38px;
padding:var(--s1) var(--s3);border-radius:var(--radius-ctl);color:var(--fg);font-weight:500;line-height:1.3;text-decoration:none}
nav.side a:hover{background:var(--raised);color:var(--fg)}
nav.side a[aria-current="page"]{background:var(--accent-soft);color:var(--accent-ink);font-weight:700}
nav.side a:focus-visible{outline-offset:-3px}
nav.side ul{list-style:none;margin:0;padding:0}
nav.side .side-group{margin:var(--s3) 0 0;padding:var(--s1) var(--s3);font-size:.75rem;font-weight:700;letter-spacing:.08em;
text-transform:uppercase;color:var(--muted)}
/* The name wraps by words first; with larger text its count then goes under it, never past the menu's edge. */
nav.side a>span:first-child{flex:1 1 min-content;min-width:0;overflow-wrap:break-word}
nav.side .count{flex:none;display:grid;place-items:center;min-width:1.25rem;min-height:1.25rem;margin-left:auto;padding:0 .3rem;
border-radius:.65rem;background:var(--raised);color:var(--fg);font-size:.75rem;font-weight:700;line-height:1}
nav.side a:hover .count:not(.due){background:var(--surface)}
nav.side .count.due{background:var(--attn);color:var(--bg)}}
/* Beside the menu, and on a small tablet that has no menu beside it (640 to 799px), a table has little room: smaller
text and closer columns until the page is wide enough to give it back. The room is measured on main itself, in its
own text size, so larger text counts as less room. With room, headings, months, statuses and other one-word values
stay whole; without (much larger text), they may break as before. The voided records have eight columns, a month's
no-shows seven and the bans fixed ones: until those fit, each is laid out as on a phone, and so are the other
suspension records, which have five; with very little room (text at 150% and more) so is every table. */
@media screen and (min-width:640px){body.has-side>main{container:staff-main/inline-size}
@container staff-main (max-width:59.98em){nav.side~main table.stack{font-size:var(--t-sm)}
nav.side~main table.stack :is(th,td){padding-left:var(--s1);padding-right:var(--s1)}}
@container staff-main (min-width:35em){nav.side~main table.stack th,
nav.side~main td:is([data-label="Outcome"],[data-label="#"],[data-label="Month"],[data-label="Status"],
[data-label="RSVPs"]){overflow-wrap:normal}
nav.side~main td[data-label="By"]{overflow-wrap:break-word}
nav.side~main td:is([data-label="Member"],[data-label="Event"],[data-label="Title"]){
min-width:4.5rem}
:root[data-palette="potluck"] nav.side~main td[data-label="Details"]{min-width:6rem}}
/* The history's eight columns fit when closer still; Potluck's headings, the widest, without their spacing too. */
@container staff-main (max-width:40.98em){nav.side~main table.stack :is(th,td){padding-left:2px;padding-right:2px}
:root[data-palette="potluck"] nav.side~main table.stack th{letter-spacing:0}}
@container staff-main (max-width:46em){nav.side~main table.voided,nav.side~main table.voided tbody{display:block}
nav.side~main table.voided thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
nav.side~main table.voided tr{display:block;margin:0 0 var(--s3);padding:var(--s2) var(--s3);background:var(--raised);
border:1px solid var(--line);border-radius:var(--radius-ctl)}
nav.side~main table.voided td{display:flow-root;width:auto;padding:var(--s1) 0 var(--s1) 9rem;border:0}
nav.side~main table.voided td::before{content:attr(data-label);float:left;width:8rem;margin-left:-9rem;font-weight:600;
color:var(--muted)}}
@container staff-main (max-width:34.98em){nav.side~main table.records,nav.side~main table.records tbody{display:block}
nav.side~main table.records thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
nav.side~main table.records tr{display:block;margin:0 0 var(--s3);padding:var(--s2) var(--s3);background:var(--raised);
border:1px solid var(--line);border-radius:var(--radius-ctl)}
nav.side~main table.records td{display:flow-root;width:auto;padding:var(--s1) 0 var(--s1) 9rem;border:0}
nav.side~main table.records td::before{content:attr(data-label);float:left;width:8rem;margin-left:-9rem;font-weight:600;
color:var(--muted)}}
@container staff-main (max-width:46em){nav.side~main table.cases,nav.side~main table.cases tbody{display:block}
nav.side~main table.cases thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
nav.side~main table.cases tr{display:block;margin:0 0 var(--s3);padding:var(--s2) var(--s3);background:var(--raised);
border:1px solid var(--line);border-radius:var(--radius-ctl)}
nav.side~main table.cases td{display:flow-root;width:auto;min-width:0;padding:var(--s1) 0 var(--s1) 40%;border:0}
nav.side~main table.cases td::before{content:attr(data-label);float:left;width:calc(66.667% - var(--s3));margin-left:-66.667%;
padding-right:var(--s3);box-sizing:content-box;font-weight:600;color:var(--muted)}}
@container staff-main (max-width:50em){nav.side~main .ban-list>li.hd{display:none}
nav.side~main .ban-list>li{grid-template-columns:minmax(0,1fr) auto;gap:var(--s1) var(--s3);align-items:start;padding:var(--s3) 0}
nav.side~main .ban-list .c-who{grid-column:1}
nav.side~main .ban-list .c-act{grid-column:2;grid-row:1}
nav.side~main .ban-list :is(.c-date,.c-notes,.c-lift){grid-column:1 / -1;font-size:var(--t-sm);color:var(--muted);
padding-left:calc(44px + var(--s3))}
nav.side~main .ban-list .c-notes:empty,nav.side~main .ban-list .no-date{display:none}
nav.side~main .ban-list .c-lift .by{display:inline}
nav.side~main .ban-list .lbl{position:static;width:auto;height:auto;overflow:visible;clip-path:none}}
@container staff-main (max-width:54em){nav.side~main .nm-checks{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container staff-main (max-width:38em){nav.side~main .nm-checks{grid-template-columns:minmax(0,1fr)}
nav.side~main .ft-list>li{grid-template-columns:minmax(0,1fr) auto}
nav.side~main .ft-what{grid-column:1 / -1}}
@container staff-main (max-width:24em){nav.side~main table.stack,nav.side~main table.stack tbody{display:block}
nav.side~main table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
nav.side~main table.stack tr{display:block;margin:0 0 var(--s3);padding:var(--s2) var(--s3);background:var(--raised);
border:1px solid var(--line);border-radius:var(--radius-ctl)}
nav.side~main table.stack td{display:flow-root;width:auto;min-width:0;padding:var(--s1) 0 var(--s1) 40%;border:0}
nav.side~main table.stack td::before{content:attr(data-label);float:left;width:calc(66.667% - var(--s3));margin-left:-66.667%;
padding-right:var(--s3);box-sizing:content-box;font-weight:600;color:var(--muted)}
nav.side~main table.stack td.no-label::before{content:none}
nav.side~main table.changes tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px var(--s3);margin:0;
padding:var(--s3) 0;background:none;border:0;border-bottom:1px solid var(--line);border-radius:0}
nav.side~main table.changes td{display:block;padding:0}
nav.side~main table.changes td::before{content:none}
nav.side~main table.changes td:nth-child(-n+2){grid-column:1 / -1}
nav.side~main table.changes td:nth-child(n+3){color:var(--muted);white-space:normal}
nav.side~main table.changes .idc-sub{display:inline;margin-left:var(--s1)}
nav.side~main h1{font-size:var(--t-xl)}
nav.side~main h2{font-size:var(--t-lg)}
nav.side~main :is(p,.stat-note){overflow-wrap:anywhere}
nav.side~main form.filters:not(.pick) label{flex:1 1 100%}
nav.side~main form.filters:not(.pick) :is(input,select,button){width:100%}}}
@media screen and (min-width:1200px){body.has-side{
grid-template-columns:minmax(20px,1fr) 14.5rem minmax(0,1056px) minmax(20px,1fr)}
body.has-side>header.site .bar{max-width:min(14.5rem + 1056px,100% - 40px);padding-left:var(--s6);padding-right:var(--s6)}
body.has-side>nav.side{padding-left:var(--s3);padding-right:var(--s3)}
body.has-side>main{padding-left:var(--s5);padding-right:var(--s2)}}
/* Staff Home: the greeting, what needs you, the group's numbers, the folded months and lists. */
.home{max-width:872px}
.needs-row .needs-dot.now{background:var(--attn)}
.needs-row .needs-dot.soon{background:var(--heat3)}
.needs-row .needs-dot.calm{background:var(--field)}
.home .needs-you li.needs-row{justify-content:flex-start}
.home .needs-row{padding:var(--s3) 0}
.home .needs-row .button{margin-left:auto}
.home .needs-what .muted{font-size:var(--t-sm)}
.home .needs-under{flex:1 0 100%;min-width:0;padding-left:calc(.6rem + var(--s3))}
.home .needs-under>:last-child{margin-bottom:0}
.home-info>summary{min-height:28px;padding:0;display:flex;align-items:center;gap:var(--s2);list-style:none;cursor:pointer}
.home-info>summary::-webkit-details-marker{display:none}
.home-info{margin:0 0 var(--s3)}
.home-info h2{margin:0}
.home-info p{margin:var(--s2) 0 0;font-size:var(--t-sm)}
.home-info .i{flex:none;display:grid;place-items:center;width:22px;height:22px;border:1px solid var(--field);border-radius:50%;
color:var(--muted);font-size:var(--t-sm);font-weight:700}
/* Three across like every other tile row, fewer where large text leaves no room for three. */
.home-group dl.stats{grid-template-columns:repeat(auto-fill,minmax(min(100%,max(4.5rem,30%)),1fr))}
.home-group .stat{display:flex;flex-direction:column-reverse;justify-content:flex-end}
.home-group .stat dt{font-weight:400;overflow-wrap:anywhere}
.home-folds table.stack{font-size:var(--t-sm)}
.home-folds dl.stats{margin-bottom:var(--s4)}
.home-folds>.ui-collapsible:last-child{margin-bottom:0}
.home-folds>.ui-collapsible>summary{position:relative;padding-right:var(--s6)}
.home-folds>.ui-collapsible>summary::before{position:absolute;right:var(--s3);top:calc(50% - .35em);transform:rotate(45deg)}
.home-folds>.ui-collapsible[open]>summary::before{transform:rotate(-135deg)}
@media (max-width:639.98px){.home-group .stat{padding:var(--s3) var(--s2)}
.home .needs-row .button{margin:0 0 0 calc(.6rem + var(--s3))}
.home .needs-what{flex:1 1 calc(100% - .6rem - var(--s3))}}
/* A short fade between pages, in browsers that have it and only for people who have not asked for less motion. */
@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}
::view-transition-old(root),::view-transition-new(root){animation-duration:.16s}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;
transition:none!important}button:active,.button:active{transform:none}}
/* Host check-in (src/web/host/checkinPage.ts). Existing tokens only. */
/* The ways in to it (checkinHome.ts): the strip on the day, and the line under an event's buttons. */
.ci-strip{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2) var(--s4);
margin:0 0 var(--s4)}
.ci-strip strong{display:block;font-size:var(--t-lg)}
.ci-strip>div{flex:1 1 14rem;min-width:0;overflow-wrap:anywhere}
@media (max-width:639.98px){.ci-strip>.button{flex:1 0 100%;justify-content:center;box-sizing:border-box}}
.ci-when{margin:var(--s2) 0 0;font-size:var(--t-sm);color:var(--muted)}
.ci-event{margin:0 0 var(--s3)}
.ci-event strong{display:block;font-size:var(--t-lg)}
.ci-status{display:flex;justify-content:space-between;align-items:center;gap:var(--s3);margin:0 0 var(--s2);
font-size:var(--t-sm);color:var(--muted)}
.ci-status b{color:var(--fg)}
.ci-saved{display:inline-flex;align-items:center;gap:var(--s1);color:var(--ok-ink);font-weight:600}
.ci-saved svg{width:14px;height:14px}
.ci-unsaved,.ci-wait{color:var(--attn-ink);font-weight:600}
.ci-wait{grid-column:1/-1;font-size:var(--t-sm)}
progress.ci-bar{display:block;width:100%;height:8px;margin:0 0 var(--s3);border:0;border-radius:var(--radius-pill);
overflow:hidden;appearance:none;-webkit-appearance:none;background:var(--raised);color:var(--btn);accent-color:var(--btn)}
progress.ci-bar::-webkit-progress-bar{background:var(--raised)}
progress.ci-bar::-webkit-progress-value{background:var(--btn);border-radius:var(--radius-pill)}
progress.ci-bar::-moz-progress-bar{background:var(--btn);border-radius:var(--radius-pill)}
.ci-note-box>p{margin:0 0 var(--s2)}
.ci-note-box>:last-child{margin-bottom:0}
.ci-note-box form{margin:0}
.ci-note-box label.field{font-size:var(--t-sm);margin:0 0 var(--s2)}
.ci-note-box label.field input{display:block;width:100%;box-sizing:border-box;margin-top:var(--s1)}
h2.ci-h{font-size:var(--t-lg);margin:0 0 var(--s1)}
p.ci-help{margin:0 0 var(--s2);color:var(--muted);font-size:var(--t-sm)}
.ci-small{font-size:var(--t-sm)}
.ci-target{display:block;height:0;scroll-margin-top:var(--s6)}
ul.ci-list{list-style:none;margin:0;padding:0}
ul.ci-list>li{position:relative;display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:var(--s2) var(--s3);
align-items:center;padding:var(--s3) 0;border-top:1px solid var(--line)}
ul.ci-list>li:first-child{border-top:0}
ul.ci-list>li:last-child{padding-bottom:0}
ul.ci-list>li.todo{box-shadow:inset 4px 0 0 var(--accent);padding-left:var(--s3)}
ul.ci-list>li>.ci-target,.ci-card>.ci-target{position:absolute;top:0}
.ci-av{width:48px;height:48px;border-radius:50%;display:block;flex:none;object-fit:cover;background:var(--raised)}
span.ci-av{display:grid;place-items:center;font-weight:700;color:var(--muted);border:1px solid var(--line);
box-sizing:border-box}
.ci-who{min-width:0;display:grid;gap:2px}
.ci-name{font-weight:600;overflow-wrap:anywhere}
.ci-name.big{font-size:var(--t-lg)}
.ci-tags{display:flex;flex-wrap:wrap;gap:var(--s1)}
.ci-tags:empty{display:none}
.ci-full{grid-column:1/-1}
p.ci-after{margin:0;font-size:var(--t-sm);color:var(--muted)}
div.ci-after{display:grid;gap:var(--s2);font-size:var(--t-sm);color:var(--muted)}
div.ci-after p,div.ci-after form{margin:0}
div.ci-after button{min-height:var(--tap)}
a.ci-link,button.ci-link{display:inline-flex;align-items:center;min-height:var(--tap);padding:0 var(--s2);
color:var(--accent);background:transparent;border:0;font-weight:600;text-decoration:underline}
button.ci-link:hover{color:var(--accent-ink);background:transparent}
:root[data-palette] button.ci-link,:root[data-palette] button.ci-link:active{border:0;box-shadow:none;transform:none;
border-radius:var(--radius-ctl)}
form.ci-acts{grid-column:1/-1;display:grid;grid-template-columns:minmax(0,1fr) 104px;gap:var(--s2) var(--s4);margin:0}
form.ci-acts.solo{grid-template-columns:minmax(0,1fr)}
form.ci-acts button{min-height:52px}
button.ci-ns{font-size:var(--t-sm);color:var(--attn-ink);background:transparent;border:1px solid var(--line)}
button.ci-ns:hover{color:var(--attn-ink);background:var(--attn-soft);border-color:var(--attn)}
form.ci-acts button[aria-pressed="true"]{box-shadow:inset 0 0 0 3px var(--focus)}
.ci-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:var(--s3);
margin:var(--s2) 0 0;align-items:start}
.ci-card{position:relative;display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--s2) var(--s3);
align-items:center;background:var(--raised);border:1px solid var(--line);border-radius:var(--radius);padding:var(--s3)}
.ci-card.done{background:transparent}
.ci-card.done>a.ci-link{grid-column:2;justify-self:start;padding-left:0}
@media (min-width:480px){.ci-card.done{grid-template-columns:auto minmax(0,1fr) auto}
.ci-card.done>a.ci-link{grid-column:auto;justify-self:auto;padding-left:var(--s2)}}
.ci-photo{width:96px;height:96px;border-radius:var(--radius-ctl);display:block;object-fit:cover;background:var(--surface)}
span.ci-photo{box-sizing:border-box;display:grid;place-items:center;text-align:center;padding:var(--s1);
font-size:var(--t-sm);font-weight:600;color:var(--muted);border:2px dashed var(--field)}
form.ci-photo-acts{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;gap:var(--s2);margin:0}
form.ci-photo-acts button{min-height:56px}
form.ci-photo-acts .ci-last{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;gap:var(--s3)}
form.ci-photo-acts .ci-last button{min-height:var(--tap);min-width:104px;margin-left:auto}
.ci-card>form.ci-pass{grid-column:1/-1;margin:0;text-align:center}
.ci-extra{margin:var(--s4) 0 0}
.ci-extra form{margin:0}
.ci-extra p{margin:var(--s2) 0 0}
button.ci-quiet{display:flex;width:100%;box-sizing:border-box;min-height:56px;color:var(--fg);background:transparent;
border:1px dashed var(--field);font-weight:600}
button.ci-quiet:hover{color:var(--fg);background:var(--sel);border-color:var(--field)}
.ci-finish{display:grid;gap:var(--s2)}
.ci-finish p{margin:0}
.ci-finish form{margin:0}
.ci-finish button,.ci-finish .button{display:flex;width:100%;box-sizing:border-box;min-height:56px}
ul.ci-names{margin:0;padding-left:1.2rem}
ul.ci-names a{font-weight:600;overflow-wrap:anywhere}
.ci-sum{display:flex;flex-wrap:wrap;gap:var(--s2);margin:0 0 var(--s2)}
.ci-sum .badge{font-size:var(--t-base);padding:var(--s1) var(--s3)}
.note .ci-sum .badge.neutral{background:var(--surface)}
.ci-confirm{display:flex;align-items:center;justify-content:space-between;gap:var(--s3);
padding:var(--s2) var(--s2) var(--s2) var(--s3);background:var(--ok-soft);color:var(--ok-ink);
border-radius:var(--radius-ctl);font-weight:600}
.ci-confirm>span{min-width:0;overflow-wrap:anywhere}
.ci-confirm form{margin:0;flex:none}
.ci-confirm button{min-height:var(--tap)}
.ci-confirm button[aria-disabled="true"],.ci-told button[aria-disabled="true"],
.ci-note-box button[aria-disabled="true"],.ci-unsent button[aria-disabled="true"]{opacity:.45;cursor:default}
.ci-note-box button[data-ci-gone]{visibility:hidden}
.ci-unsent{overflow-wrap:anywhere}
.ci-unsent button{display:block;margin-top:var(--s2)}
.ci-fg{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s2) var(--s3);
font-size:var(--t-sm);color:var(--muted)}
.ci-fg>span{flex:1 1 0;min-width:0;overflow-wrap:anywhere}
.ci-reason{display:block}
.ci-fg>form{margin:0;flex:none}
.ci-why{flex:none;max-width:100%}
.ci-why:has(>details[open]){flex-basis:100%}
.ci-fg button,.ci-fg summary{min-height:var(--tap)}
.ci-fg>.note{flex-basis:100%;margin:0}
.ci-fix>span{flex-basis:100%}
.ci-else{display:flex;flex-wrap:wrap;align-items:center;gap:0 var(--s1)}
.ci-else .ui-modal>summary,.ci-else .ui-modal>button,.ci-else .ci-why>button{display:inline-flex;align-items:center;
padding:0 var(--s1);color:var(--accent);background:none;border:0;box-shadow:none;font-size:inherit;text-decoration:underline}
.ci-why .ui-dialog{color:var(--fg);font-weight:400}
.ci-why form>.note{margin-top:var(--s3)}
ul.ci-list>li{align-content:start}
ul.ci-list>li>.note,.ci-card>.note{margin:0;font-size:var(--t-sm);overflow-wrap:anywhere}
.ci-told{position:sticky;bottom:var(--s3);z-index:5;display:flex;align-items:center;justify-content:space-between;gap:var(--s3);
padding:var(--s2) var(--s2) var(--s2) var(--s3);background:var(--surface);border:1px solid var(--attn);
border-left-width:4px;border-radius:var(--radius-ctl);box-shadow:0 2px 12px rgb(0 0 0/.18);font-weight:600}
.ci-told[hidden]{display:none}
.ci-told>span{min-width:0;overflow-wrap:anywhere}
.ci-told a{display:inline-flex;align-items:center;min-height:var(--tap);color:var(--attn-ink)}
.ci-told button{flex:none;min-height:var(--tap)}
@media (max-width:799.98px){body.has-bar .ci-told{bottom:calc(76px + env(safe-area-inset-bottom,0px))}
html:has(.ci-told:not([hidden])){scroll-padding-bottom:calc(150px + env(safe-area-inset-bottom,0px))}}
@media (min-width:700px){ul.ci-list>li>form.ci-acts{grid-column:auto;grid-template-columns:132px 96px;gap:var(--s3)}
ul.ci-list>li>form.ci-acts.solo{grid-template-columns:132px}
ul.ci-list>li>form.ci-acts .ci-wait{text-align:right}}
@media (min-width:900px){ul.ci-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:var(--s6)}
ul.ci-cols>li:nth-child(2){border-top:0}}
@media (max-width:359.98px){form.ci-acts{grid-template-columns:minmax(0,1fr) minmax(88px,auto);gap:var(--s2)}
.ci-card.done{grid-template-columns:auto minmax(0,1fr) auto}
.ci-card.done>a.ci-link{grid-column:auto;justify-self:auto;padding-left:var(--s2)}
.ci-photo{width:72px;height:72px}form.ci-photo-acts{grid-template-columns:1fr}}
`;

/** Every page the nav names. */
export type NavKey =
  | 'home'
  | 'workspace'
  | 'noShowHistory'
  | 'suspensions'
  | 'bans'
  | 'newMembers'
  | 'hostRequests'
  | 'newHosts'
  | 'cohosting'
  | 'hostPromotion'
  | 'hallOfFame'
  | 'eventChanges'
  | 'identity'
  | 'photoChecks'
  | 'trends'
  | 'retention'
  | 'topHosts'
  | 'settings'
  | 'sessions'
  | 'features'
  | 'storybook';

interface NavPage {
  key: NavKey;
  path: string;
  label: string;
}

const page = (key: NavKey, path: string, label: string): NavPage => ({
  key,
  path,
  label,
});

/**
 * The site nav, in order: Home, then four groups by what staff are doing
 * (member moderation; hosts and their events; analytics; the dashboard's
 * own settings). Links and labels are fixed.
 */
const NAV: readonly (
  | (NavPage & { icon: IconName })
  | {
      group: string;
      /** The phone bar's drawing, and its label when the name is too long. */
      icon: IconName;
      short?: string;
      pages: readonly NavPage[];
    }
)[] = [
  { key: 'home', path: DASHBOARD_BASE, label: 'Home', icon: 'home' },
  {
    group: 'Member moderation',
    icon: 'people',
    short: 'Members',
    pages: [
      page('workspace', dashboardPath(DASHBOARD_PATHS.workspace), 'Workspace'),
      page(
        'noShowHistory',
        dashboardPath(DASHBOARD_PATHS.noShowHistory),
        'History',
      ),
      page(
        'suspensions',
        dashboardPath(DASHBOARD_PATHS.suspensions),
        'Suspensions',
      ),
      page('bans', dashboardPath(DASHBOARD_PATHS.bans), 'Banned'),
      page(
        'newMembers',
        dashboardPath(DASHBOARD_PATHS.newMembers),
        'New members',
      ),
      page(
        'identity',
        dashboardPath(DASHBOARD_PATHS.identity),
        'Identity changes',
      ),
      page(
        'photoChecks',
        dashboardPath(DASHBOARD_PATHS.photoChecks),
        'Photo checks',
      ),
    ],
  },
  {
    group: 'Hosts & events',
    icon: 'calendar',
    short: 'Hosts',
    pages: [
      page(
        'hostRequests',
        dashboardPath(DASHBOARD_PATHS.hostRequests),
        'Requests',
      ),
      page('newHosts', dashboardPath(DASHBOARD_PATHS.newHosts), 'New hosts'),
      page('cohosting', dashboardPath(DASHBOARD_PATHS.cohosting), 'Co-hosting'),
      page(
        'hostPromotion',
        dashboardPath(DASHBOARD_PATHS.hostPromotion),
        'Promotion',
      ),
      page(
        'hallOfFame',
        dashboardPath(DASHBOARD_PATHS.hallOfFame),
        'Hall of Fame',
      ),
      page(
        'eventChanges',
        dashboardPath(DASHBOARD_PATHS.eventChanges),
        'Event changes',
      ),
    ],
  },
  {
    group: 'Analytics',
    icon: 'chart',
    pages: [
      page('trends', dashboardPath(DASHBOARD_PATHS.trends), 'Trends'),
      page('retention', dashboardPath(DASHBOARD_PATHS.retention), 'Retention'),
      page('topHosts', dashboardPath(DASHBOARD_PATHS.topHosts), 'Top hosts'),
    ],
  },
  {
    group: 'Settings',
    icon: 'gear',
    pages: [
      page('settings', dashboardPath(DASHBOARD_PATHS.settings), 'General'),
      page('sessions', dashboardPath(DASHBOARD_PATHS.sessions), 'Sessions'),
      page('features', dashboardPath(DASHBOARD_PATHS.features), 'Features'),
    ],
  },
];

/** Every nav page, flat. */
const NAV_PAGES: readonly NavPage[] = NAV.flatMap((e) => {
  return 'group' in e ? e.pages : [e];
});

/**
 * The nav item a request path belongs to, by comparing it with the fixed nav
 * paths: Home only for /dashboard itself, any other item for its path or a
 * path under it. undefined for pages outside the nav.
 */
export function navKeyFor(requestPath: string | undefined): NavKey | undefined {
  if (typeof requestPath !== 'string') {
    return undefined;
  }
  // Express matches routes case-insensitively, so the comparison does too.
  let path = requestPath.split('?')[0].toLowerCase();
  // Trailing slashes, stripped in one linear pass (a /\/+$/ replace can go
  // quadratic on a long run of slashes followed by another character).
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') {
    end -= 1;
  }
  path = path.slice(0, end);
  if (path === DASHBOARD_BASE) {
    return 'home';
  }
  return NAV_PAGES.find(
    (item) =>
      item.key !== 'home' &&
      (path === item.path || path.startsWith(`${item.path}/`)),
  )?.key;
}

export const PAGE_PREVIEWS_LABEL = 'Page previews (Storybook)';

/**
 * The pages this person's menu lists, in order. The one place that decides
 * it: the menu a computer shows and the bar a phone shows are both drawn
 * from this list, so they can never disagree. A label only: every page
 * checks the role for itself.
 */
function navEntries(user: PageUser): BarEntry<NavKey>[] {
  const leader = user.staffRoles?.includes('leadership') === true;
  // New hosts, Co-hosting, New members and Photo checks are for leadership,
  // and only while their feature is on.
  const featureOn: Partial<Record<NavKey, boolean>> = {
    newHosts: user.newHostsNav === true,
    cohosting: user.newHostsNav === true,
    newMembers: user.newMembersNav === true,
    photoChecks: user.photoChecksNav === true,
  };
  const shown = (p: NavPage) => {
    const on = featureOn[p.key];
    return on === undefined || (on && leader);
  };
  const link = (p: NavPage) => ({
    key: p.key,
    href: localUrl(p.path),
    label: p.label,
  });
  // Last under Settings, for the 1.5 Leadership Team: the people who review
  // designs. The site it opens is public; the link only saves them the search.
  const previewsLink = leader
    ? [
        {
          key: 'storybook' as const,
          href: pagePreviewsUrl(),
          label: PAGE_PREVIEWS_LABEL,
          external: true,
        },
      ]
    : [];
  return NAV.map((e) => {
    return 'group' in e
      ? {
          group: e.group,
          icon: e.icon,
          short: e.short,
          links: [
            ...e.pages.filter(shown).map(link),
            ...(e.group === 'Settings' ? previewsLink : []),
          ],
        }
      : { ...link(e), icon: e.icon };
  });
}

export function layout({
  title,
  nonce,
  user,
  current,
  centered = false,
  body,
}: {
  title: string;
  nonce: string;
  /** Signed in: the account and the site nav are shown. */
  user?: PageUser;
  /** The nav item to mark as the current page. */
  current?: NavKey;
  /** One card in the middle and a footer line, as on the host sign-in. Signed out only. */
  centered?: boolean;
  body: SafeHtml;
}): string {
  const account = user
    ? accountMenu({
        username: user.username,
        badges: staffBadges(user.staffRoles),
        links: [{ href: localUrl(HOST_BASE), label: 'Host dashboard' }],
        logoutAction: localUrl(`${DASHBOARD_BASE}/logout`),
        csrfToken: user.csrfToken,
      })
    : appearanceMenu();
  const entries = user ? navEntries(user) : [];
  // The accordion nav (ui/nav.ts); the current page's group renders open.
  const nav = user
    ? accordionNav<NavKey>({ label: 'Dashboard pages', current, entries })
    : '';
  // A computer's menu (ui/sideNav.ts): the same pages, with their counts.
  const side = user
    ? sideNav<NavKey>({
        label: 'Dashboard pages',
        current,
        entries,
        counts: sideCounts(user.menuCounts),
        names: { workspace: 'No-show workspace' },
      })
    : '';
  // A phone's way around (ui/sectionBar.ts): after the content, where it sits.
  const bar = user
    ? sectionBar<NavKey>({ label: 'Sections', current, entries })
    : '';
  // The UI kit's one script (nav accordion, copy buttons, modals), once on
  // every signed-in page, after the content it wires. Last, the phone's
  // "you are here" row (ui/sectionBar.ts). Signed out, only the script that
  // closes the Appearance menu.
  // prettier-ignore
  const kit = user ? html`<script nonce="${nonce}">${KIT_SCRIPT}</script><script nonce="${nonce}">${ACCOUNT_MENU_SCRIPT}</script>${
    html`<script nonce="${nonce}">${HERE_ROW_SCRIPT}</script>`
  }` : html`<script nonce="${nonce}">${ACCOUNT_MENU_SCRIPT}</script>`;
  // The Appearance button is hidden until this runs (accountMenu.ts).
  // prettier-ignore
  const ready = user ? '' : html`<script nonce="${nonce}">${APPEARANCE_READY_SCRIPT}</script>`;
  // Signed out only, so the footer and the phone's bar are never on one page.
  const isCentered = centered && !user;
  // prettier-ignore
  const signedOutBody = isCentered
    ? html`<body class="signin-page">`
    : html`<body>`;
  // prettier-ignore
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title} · 1.5 Gen Asians staff</title>
<link rel="stylesheet" href="${siteStyleHref()}" nonce="${nonce}">
<script nonce="${nonce}">${THEME_SCRIPT}</script>${ready}
</head>
${user ? html`<body class="has-bar has-side">` : signedOutBody}
<a class="skip" href="#main">Skip to main content</a>
<header class="site"><div class="bar"><strong class="brand">1.5 Gen Asians <small>staff</small></strong>${account}</div></header>
${side}${nav}
<main id="main" tabindex="-1">${body}</main>${isCentered ? SIGNIN_FOOTER : ''}
${bar}
${kit}
</body>
</html>`.value;
}

/** What the Settings page says about the shared organizer login. No tokens or ids. */
export type HomeOrganizerStatus =
  | { kind: 'ok' }
  | { kind: 'failing'; since: Date }
  | { kind: 'not-set-up' }
  | { kind: 'unavailable' };

function organizerStatusText(status: HomeOrganizerStatus): string {
  switch (status.kind) {
    case 'ok':
      return 'OK (no failure on record)';
    case 'failing':
      return `Failing since ${tz(dayjs(status.since)).format('MMM D, YYYY h:mm A')} Pacific time`;
    case 'not-set-up':
      return 'Not set up';
    case 'unavailable':
      return 'Status unavailable';
  }
}

/** What Home shows once it has been read (routes/home.ts). */
export interface HomeReports {
  /** Beside the greeting: '3 things need you'. '' with nothing to say. */
  note: string;
  cards: SafeHtml;
  /** The side list's counts, from what the cards read. */
  counts: MenuCounts;
}

export function homePage(
  user: PageUser,
  nonce: string,
  reports?: HomeReports,
): string {
  // prettier-ignore
  const settings = html`<a href="${localUrl(dashboardPath(DASHBOARD_PATHS.settings))}">Settings</a>`;
  return layout({
    title: 'Home',
    nonce,
    user: { ...user, menuCounts: reports?.counts ?? user.menuCounts },
    current: 'home',
    body: reports
      ? html`<div class="home">
          <div class="home-head">
            <h1>Hi, ${memberText(user.username)}</h1>
            ${reports.note === '' ? '' : html`<p class="muted">${reports.note}</p>`}
          </div>
          ${reports.cards}
          <p class="fine">
            Organizer login and the Wrapped jobs are under ${settings}.
          </p>
        </div>`
      : html`<div class="card">
          <h1>Welcome</h1>
          <p>Reports will appear here once the monthly build job is running.</p>
        </div>`,
  });
}

/**
 * Settings: the shared organizer login (status and the login page) and the
 * cards for the Wrapped jobs. The cards carry their own forms, which post to
 * the same endpoints as before.
 */
export function settingsPage(
  user: PageUser,
  nonce: string,
  organizer?: HomeOrganizerStatus,
  cards?: SafeHtml,
): string {
  return layout({
    title: 'Settings',
    nonce,
    user,
    current: 'settings',
    body: html`<div class="card">
        <h1>Settings</h1>
        <p class="muted">
          The shared organizer login and the Wrapped jobs. Changes here are 1.5
          Leadership Team only.
        </p>
      </div>
      <div class="card">
        <h2>Organizer login</h2>
        ${organizer ? html`<p>${organizerStatusText(organizer)}</p>` : ''}
        <p>
          ${linkButton({
            href: localUrl('/dashboard/organizer-login'),
            label: 'Organizer login',
          })}
        </p>
      </div>
      ${cards ?? ''}`,
  });
}

/** `next`: the page to go back to, already checked by dashboardReturnPath. */
export function loginPage(
  nonce: string,
  notice?: string,
  next?: string,
): string {
  return layout({
    title: 'Sign in',
    nonce,
    centered: true,
    body: html`<div class="card signin-card">
      ${dumpling('hello')}
      <h1>Staff sign-in</h1>
      <p class="lede">For Moderators and the 1.5 Leadership Team.</p>
      ${notice ? html`<p class="note">${notice}</p>` : ''}
      <a
        class="button go"
        href="${localUrl(withDashboardReturn('/dashboard/auth/start', next))}"
        >Sign in with Discord</a
      >
      <p class="small">
        We check your role in our Discord server each time. Not staff?
        <a href="${localUrl(HOST_BASE)}">Go to the member and host site</a>.
      </p>
    </div>`,
  });
}

/**
 * For someone Discord signed in who holds no staff role: why, and a way out.
 * No link to the dashboard, which would only lead round to sign-in and back
 * here. No dumpling: it is a refusal.
 */
export function notStaffPage(nonce: string, next?: string): string {
  return layout({
    title: 'For staff only',
    nonce,
    centered: true,
    body: html`<div class="card signin-card">
      <h1>This part is for staff</h1>
      <p class="lede">
        The Discord account you signed in with is not a Moderator or on the 1.5
        Leadership Team.
      </p>
      <a class="button go" href="${localUrl(HOST_BASE)}"
        >Go to the member and host site</a
      >
      <a
        class="button ghost go"
        href="${localUrl(withDashboardReturn('/dashboard/auth/start', next))}"
        >Try another Discord account</a
      >
      <p class="small">
        Think this is a mistake? Ask the Leadership Team in Discord.
      </p>
    </div>`,
  });
}

const ERROR_MESSAGES = {
  400: 'This sign-in link expired or was already used. Please sign in again.',
  403: 'This dashboard is only for Moderators and the 1.5 Leadership Team.',
  404: 'There is nothing at this address.',
  429: 'Too many requests. Please wait a minute and try again.',
  500: 'Something went wrong on our end. Please try again.',
  502: 'Discord did not complete the sign-in. Please try again.',
  503: 'The dashboard cannot check your access right now. Please try again in a minute.',
} as const;

/**
 * A logout whose server-side delete timed out: the cookie is cleared, but the
 * session may live on in Redis until it expires. Fixed text only.
 */
export function logoutUnconfirmedPage(nonce: string): string {
  return layout({
    title: 'Sign-out not confirmed',
    nonce,
    body: html`<div class="card">
      <h1>Sign-out not confirmed</h1>
      <p>
        This browser is signed out. The sign-out may not have completed on the
        server.
      </p>
      <p>
        To be sure, sign in again and use "Sign me out everywhere" on the
        Sessions page.
      </p>
      <p><a href="/dashboard/login">Sign in</a></p>
    </div>`,
  });
}

/**
 * Discord did not finish a sign-in that started here: try again, for the same
 * page. `next` is already checked by dashboardReturnPath.
 */
export function signInFailedPage(nonce: string, next?: string): string {
  return layout({
    title: 'Error',
    nonce,
    body: html`<div class="card">
      <h1>Unable to continue</h1>
      <p>${ERROR_MESSAGES[502]}</p>
      <p>
        <a
          class="button"
          href="${localUrl(withDashboardReturn('/dashboard/auth/start', next))}"
          >Sign in again</a
        >
      </p>
      <p><a href="${localUrl(DASHBOARD_BASE)}">Back to the dashboard</a></p>
    </div>`,
  });
}

export function errorPage(
  status: keyof typeof ERROR_MESSAGES,
  nonce: string,
): string {
  return layout({
    title: 'Error',
    nonce,
    body: html`<div class="card">
      <h1>${status === 500 ? 'Something went wrong' : 'Unable to continue'}</h1>
      <p>${ERROR_MESSAGES[status]}</p>
      <p><a href="${localUrl(DASHBOARD_BASE)}">Back to the dashboard</a></p>
    </div>`,
  });
}
