import { describe, expect, it } from 'vitest';

import { payLink } from '../../src/lib/fees/payLinks.js';
import {
  SafeHtml,
  SafeUrl,
  UnsafeAttributeError,
  UnsafeUrlError,
  escapeHtml,
  html,
  isSafeHtml,
  isSafeUrl,
  localUrl,
  meetupPhotoSrc,
  memberText,
  pageLink,
  payAppHref,
  safeHref,
  staticHtml,
  staticRaw,
  yearAnchor,
  quizAnchor,
  quizRadio,
  quizTarget,
  yearTarget,
  banCardTarget,
  requestCardTarget,
} from '../../src/web/html.js';

/** safeHref's result as text, for comparisons. */
const hrefOf = (url: string) => safeHref(url)?.href;

describe('escapeHtml', () => {
  it('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });
});

describe('html', () => {
  it('escapes interpolated strings and numbers', () => {
    expect(html`<p>${'<script>'} ${3}</p>`.value).toBe(
      '<p>&lt;script&gt; 3</p>',
    );
  });

  it('inserts SafeHtml unescaped and flattens arrays', () => {
    const items = ['<a>', 'b'].map((x) => html`<li>${x}</li>`);
    // prettier-ignore
    const list = html`<ul>${items}</ul>`;
    expect(list.value).toBe('<ul><li>&lt;a&gt;</li><li>b</li></ul>');
  });

  it('renders null, undefined and false as nothing', () => {
    expect(html`a${null}b${undefined}c${false}d`.value).toBe('abcd');
  });

  it('returns a SafeHtml', () => {
    expect(isSafeHtml(html`x`)).toBe(true);
    expect(isSafeUrl(html`x`)).toBe(false);
  });
});

describe('safeHref', () => {
  it('allows Meetup pages and Discord user profiles over https', () => {
    expect(hrefOf('https://www.meetup.com/members/123/')).toBe(
      'https://www.meetup.com/members/123/',
    );
    expect(hrefOf('https://www.meetup.com/1-5genasians/events/9/')).toBe(
      'https://www.meetup.com/1-5genasians/events/9/',
    );
    expect(hrefOf('https://discord.com/users/123456789012345678')).toBe(
      'https://discord.com/users/123456789012345678',
    );
  });

  it('allows exactly the Meetup OAuth authorize endpoint, with its query', () => {
    const url =
      'https://secure.meetup.com/oauth2/authorize?response_type=code&client_id=k&state=s&redirect_uri=https%3A%2F%2Fx';
    expect(hrefOf(url)).toBe(url);
    expect(hrefOf('https://secure.meetup.com/oauth2/authorize')).toBe(
      'https://secure.meetup.com/oauth2/authorize',
    );
  });

  it('allows exactly the Discord OAuth authorize endpoint, with its query', () => {
    const url =
      'https://discord.com/oauth2/authorize?response_type=code&client_id=k&state=link.a.b&redirect_uri=https%3A%2F%2Fx';
    expect(hrefOf(url)).toBe(url);
    [
      'https://discord.com/oauth2/token',
      'https://discord.com/oauth2/authorize/',
      'https://discord.com/oauth2/authorizex',
      'https://discord.com/api/oauth2/authorize',
      'http://discord.com/oauth2/authorize',
      'https://discord.com.evil.example/oauth2/authorize',
    ].forEach((u) => expect(hrefOf(u)).toBeUndefined());
  });

  it('refuses other secure.meetup.com paths', () => {
    [
      'https://secure.meetup.com/',
      'https://secure.meetup.com/oauth2/access',
      'https://secure.meetup.com/oauth2/authorize/',
      'https://secure.meetup.com/oauth2/authorize/../access',
      'https://secure.meetup.com/oauth2/authorizex',
      'https://secure.meetup.com/login/',
      'http://secure.meetup.com/oauth2/authorize',
      'https://secure.meetup.com:444/oauth2/authorize',
      'https://secure.meetup.com.evil.example/oauth2/authorize',
    ].forEach((url) => expect(hrefOf(url)).toBeUndefined());
  });

  it('refuses everything else', () => {
    [
      'javascript:alert(1)',
      'http://www.meetup.com/members/1/',
      'https://www.meetup.com.evil.example/',
      'https://www.meetup.com@evil.example/',
      'https://user:pw@www.meetup.com/',
      'https://www.meetup.com:8443/',
      'https://discord.com/invite/abc',
      'https://evil.example/',
      '/dashboard',
      'not a url',
    ].forEach((url) => expect(hrefOf(url)).toBeUndefined());
  });
});

describe('payAppHref', () => {
  it('passes exactly what payLink builds', () => {
    const venmo = payLink('venmo', 'sample-dee', 1500, '1.5GA K7Q2') ?? '';
    const paypal = payLink('paypal', 'sampledee', 20000, '1.5GA K7Q2') ?? '';
    expect(venmo).not.toBe('');
    expect(paypal).not.toBe('');
    expect(payAppHref(venmo)?.href).toBe(venmo);
    expect(payAppHref(paypal)?.href).toBe(paypal);
    // And in a link, as the pay page writes it.
    expect(String(html`<a href="${payAppHref(paypal)}">x</a>`)).toBe(
      '<a href="https://paypal.me/sampledee/200.00USD">x</a>',
    );
  });

  it.each([
    undefined,
    '',
    'javascript:alert(1)',
    'http://venmo.com/?txn=pay&audience=private&recipients=a&amount=1.00&note=x',
    'https://venmo.com.evil.example/?txn=pay&audience=private&recipients=a&amount=1.00&note=x',
    'https://venmo.com/?txn=pay&audience=public&recipients=a&amount=1.00&note=x',
    'https://venmo.com/?txn=charge&audience=private&recipients=a&amount=1.00&note=x',
    'https://venmo.com/?txn=pay&audience=private&recipients=a&amount=1.00&note=x&next=https://evil.example',
    'https://venmo.com/?txn=pay&audience=private&recipients=a,b&amount=1.00&note=x',
    'https://venmo.com/?txn=pay&audience=private&recipients=a&amount=1&note=x',
    // The dots are dots, and the host starts where the address starts.
    'https://venmoXcom/?txn=pay&audience=private&recipients=a&amount=1.00&note=x',
    'https://venmo-com/?txn=pay&audience=private&recipients=a&amount=1.00&note=x',
    'https://xvenmo.com/?txn=pay&audience=private&recipients=a&amount=1.00&note=x',
    'https://evilpaypal.me/sampledee/15.00USD',
    'https://www.paypal.me/sampledee/15.00USD',
    'https://evil.example/https://paypal.me/sampledee/15.00USD',
    'https://paypalXme/sampledee/15.00USD',
    ' https://paypal.me/sampledee/15.00USD',
    'https://paypal.me/sampledee/15.00USD\n',
    'https://paypal.me/sampledee/15.00EUR',
    'https://paypal.me/sampledee/15.00USD?x=1',
    'https://paypal.me/sample/dee/15.00USD',
    'https://paypal.me@evil.example/a/15.00USD',
    'https://cash.app/$samplecash',
    'https://www.meetup.com/x/',
  ])('drops %j', (url) => {
    expect(payAppHref(url)).toBeUndefined();
  });
});

describe('memberText', () => {
  it('escapes and isolates direction', () => {
    expect(memberText('‮evil<b>').value).toBe('<bdi>‮evil&lt;b&gt;</bdi>');
  });
});

describe('safeHref brand', () => {
  it('safeHref returns a SafeUrl', () => {
    const url = safeHref('https://discord.com/users/1');
    expect(isSafeUrl(url)).toBe(true);
    expect(url?.href).toBe('https://discord.com/users/1');
    expect(String(url)).toBe('https://discord.com/users/1');
  });
});

describe('URL attributes', () => {
  const plain = 'https://www.meetup.com/x';

  it('a plain string in href is refused', () => {
    expect(() => html`<a href="${plain}">x</a>`).toThrow(UnsafeUrlError);
    expect(() => html`<img src="${'javascript:alert(1)'}" />`).toThrow(
      UnsafeUrlError,
    );
    expect(() => html`<form action="${'javascript:alert(1)'}"></form>`).toThrow(
      UnsafeUrlError,
    );
    expect(
      () => html`<button formaction="${'javascript:alert(1)'}"></button>`,
    ).toThrow(UnsafeUrlError);
    expect(() => html`<a href="${undefined}">x</a>`).toThrow(UnsafeUrlError);
    // prettier-ignore
    expect(() => html`<a HREF = "${plain}">x</a>`).toThrow(UnsafeUrlError);
    // prettier-ignore
    expect(() => html`<a href='${plain}'>x</a>`).toThrow(UnsafeUrlError);
  });

  it('a partial or unquoted URL attribute is refused', () => {
    expect(
      () => html`<img src="/dashboard/x/${localUrl('/dashboard/y')}" />`,
    ).toThrow(UnsafeUrlError);
    expect(() => html`<a href=${localUrl('/dashboard')}>x</a>`).toThrow(
      UnsafeUrlError,
    );
    expect(() => html`<a href="${localUrl('/dashboard')}/x">x</a>`).toThrow(
      UnsafeUrlError,
    );
    expect(
      () =>
        html`<a href="${localUrl('/dashboard')}${localUrl('/dashboard')}"></a>`,
    ).toThrow(UnsafeUrlError);
  });

  it('SafeHtml in a URL attribute is refused', () => {
    expect(() => html`<a href="${html`/dashboard`}">x</a>`).toThrow(
      UnsafeUrlError,
    );
  });

  it('a SafeUrl fills a quoted URL attribute, escaped', () => {
    expect(
      html`<a href="${localUrl('/dashboard/a?x=1&y=2')}">x</a>`.value,
    ).toBe('<a href="/dashboard/a?x=1&amp;y=2">x</a>');
    // prettier-ignore
    expect(html`<a href='${localUrl('/dashboard')}'>x</a>`.value).toBe(
      "<a href='/dashboard'>x</a>",
    );
    const external = safeHref('https://www.meetup.com/members/1/');
    expect(html`<a href="${external}">x</a>`.value).toBe(
      '<a href="https://www.meetup.com/members/1/">x</a>',
    );
  });

  it('a SafeUrl outside a URL attribute renders as escaped text', () => {
    expect(html`<p>${localUrl('/dashboard?a=1&b=2')}</p>`.value).toBe(
      '<p>/dashboard?a=1&amp;b=2</p>',
    );
  });

  it('URL attributes without interpolation are untouched', () => {
    expect(html`<a href="/dashboard">x</a>`.value).toBe(
      '<a href="/dashboard">x</a>',
    );
  });

  it('other attributes still take plain strings', () => {
    expect(html`<a title="${'a"b'}" data-href="${'x'}">y</a>`.value).toBe(
      '<a title="a&quot;b" data-href="x">y</a>',
    );
  });
});

describe('localUrl', () => {
  it('accepts dashboard paths', () => {
    for (const ok of [
      '/dashboard',
      '/dashboard/',
      '/dashboard/hall-of-fame/2026-09',
      '/dashboard/identity?platform=meetup&member=a+b',
      '/dashboard/x?y=%22',
      '/host',
      '/host/history?type=games',
    ]) {
      expect(localUrl(ok).href).toBe(ok);
    }
  });

  it('localUrl takes the fixed fragments, #acted, #by-year and #y plus four digits', () => {
    for (const ok of [
      '/dashboard/retention?months=24&band=5#by-year',
      '/dashboard/no-shows/2026-09?row=4#acted',
      '/dashboard/no-shows/2026-09?page=2&row=4#acted',
      '/host/history?before=2024#y2023',
    ]) {
      expect(localUrl(ok).href).toBe(ok);
    }
  });

  it('localUrl refuses anything but dashboard paths', () => {
    for (const bad of [
      'https://x',
      '//evil',
      '/dashboard/../x',
      '/dashboard/./x',
      '/dashboard/..',
      '/dashboard//x',
      '/dashboardx',
      '/dashboard/"x',
      '/dashboard/x?y="',
      "/dashboard/x'",
      '/dashboard/x?y=<',
      'javascript:1',
      '/Dashboard',
      '/dashboard\\x',
      '/dashboard/x#y',
      '/dashboard/x#actedx',
      '/dashboard/x#acted#acted',
      '/host/history#y202',
      '/host/history#y20255',
      '/host/history#yabcd',
      '/host/history#y2023#acted',
      '/dashboard/x?y=1#Acted',
      '/dashboard/../x#acted',
      ' /dashboard',
      '/hostx',
      '/host/../dashboard',
      '/host//x',
      '/connect/meetup',
      '',
      7 as unknown as string,
    ]) {
      expect(() => localUrl(bad)).toThrow(RangeError);
    }
  });
});

describe('pageLink', () => {
  it('builds the query with URLSearchParams and drops empty values', () => {
    expect(
      pageLink('/dashboard/identity', {
        member: '"><x *',
        platform: undefined,
        from: '',
      }).href,
    ).toBe('/dashboard/identity?member=%22%3E%3Cx+%2A');
    expect(pageLink('/dashboard/trends').href).toBe('/dashboard/trends');
  });

  it('refuses a path that is not ours', () => {
    expect(() => pageLink('https://evil.example', { a: '1' })).toThrow(
      RangeError,
    );
  });
});

describe('forgery', () => {
  it('a forged look-alike is rendered as text', () => {
    const forged = {
      value: '<b>x</b>',
      toString: () => '<b>x</b>',
    } as unknown as SafeHtml;
    expect(html`<p>${forged}</p>`.value).toBe('<p>&lt;b&gt;x&lt;/b&gt;</p>');
    expect(isSafeHtml(forged)).toBe(false);
    const forgedUrl = {
      href: 'javascript:1',
      toString: () => 'javascript:1',
    } as unknown as SafeUrl;
    expect(isSafeUrl(forgedUrl)).toBe(false);
    expect(() => html`<a href="${forgedUrl}">x</a>`).toThrow(UnsafeUrlError);
  });

  it('minted values are frozen', () => {
    const out = html`x`;
    expect(Object.isFrozen(out)).toBe(true);
    expect(Object.isFrozen(localUrl('/dashboard'))).toBe(true);
  });
});

describe('staticHtml', () => {
  it('returns its text as SafeHtml', () => {
    const out = staticHtml`<b>fixed</b>`;
    expect(isSafeHtml(out)).toBe(true);
    expect(out.value).toBe('<b>fixed</b>');
  });

  /* eslint-disable no-restricted-syntax -- forged calls on purpose */
  it('staticHtml refuses interpolation', () => {
    const strings = Object.freeze(
      Object.assign(['a', 'b'], { raw: ['a', 'b'] }),
    ) as unknown as TemplateStringsArray;
    expect(() => staticHtml(strings)).toThrow(TypeError);
    expect(() => staticHtml(['a'] as unknown as TemplateStringsArray)).toThrow(
      TypeError,
    );
  });
  /* eslint-enable no-restricted-syntax */
});

/* eslint-disable no-restricted-syntax -- these tests call the tags as plain functions on purpose */
describe('calling the tags as plain functions', () => {
  const evil = '<img src=x onerror=alert(1)>';

  it('html refuses a forged strings array', () => {
    expect(() =>
      html(
        Object.assign([evil], {
          raw: [evil],
        }) as unknown as TemplateStringsArray,
      ),
    ).toThrow(TypeError);
  });

  it('staticHtml refuses a frozen forged strings array', () => {
    expect(() =>
      staticHtml(
        Object.freeze(
          Object.assign([evil], { raw: [evil] }),
        ) as unknown as TemplateStringsArray,
      ),
    ).toThrow(TypeError);
  });

  it('refuses a forgery whose raw is frozen too', () => {
    const forged = Object.freeze(
      Object.assign([evil], { raw: Object.freeze([evil]) }),
    ) as unknown as TemplateStringsArray;
    expect(() => staticHtml(forged)).toThrow(TypeError);
    expect(() => html(forged)).toThrow(TypeError);
  });

  it('refuses a forgery with a non-enumerable raw that was never frozen', () => {
    const arr = [evil];
    Object.defineProperty(arr, 'raw', { value: [evil] });
    expect(() => html(arr as unknown as TemplateStringsArray)).toThrow(
      TypeError,
    );
  });

  it('still accepts real template literals, including a reused call site', () => {
    const page = (x: string) => html`<p>${x}</p>`;
    expect(page('a').value).toBe('<p>a</p>');
    expect(page('b').value).toBe('<p>b</p>');
    expect(String.raw`x` && staticHtml`<i>ok</i>`.value).toBe('<i>ok</i>');
  });
});
/* eslint-enable no-restricted-syntax */

describe('URL attributes, widened', () => {
  const plain = 'javascript:alert(1)';
  const url = localUrl('/dashboard');

  it('finds a URL attribute after a slash or a closing quote', () => {
    // prettier-ignore
    expect(() => html`<a/href="${plain}">x</a>`).toThrow(UnsafeUrlError);
    // No space between attributes is outside the supported subset.
    // prettier-ignore
    expect(() => html`<a title="x"href="${plain}">x</a>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<a title='x'href="${plain}">x</a>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<svg><use xlink:href="${plain}"/></svg>`).toThrow(UnsafeUrlError);
  });

  it('covers srcset, poster, data, ping, background and cite', () => {
    for (const make of [
      () => html`<img srcset="${plain}" />`,
      () => html`<video poster="${plain}"></video>`,
      () => html`<object data="${plain}"></object>`,
      () => html`<a ping="${plain}">x</a>`,
      () => html`<td background="${plain}"></td>`,
      () => html`<q cite="${plain}">x</q>`,
    ]) {
      expect(make).toThrow(UnsafeUrlError);
    }
    expect(html`<img srcset="${url}" />`.value).toBe(
      '<img srcset="/dashboard" />',
    );
  });

  it('data-* attributes are not URL attributes', () => {
    expect(html`<b data-x="${'y'}">z</b>`.value).toBe('<b data-x="y">z</b>');
  });

  describe('data-label (the stacked tables’ cell labels) is literal only', () => {
    it('takes a literal value', () => {
      expect(html`<td data-label="Month">${'x'}</td>`.value).toBe(
        '<td data-label="Month">x</td>',
      );
    });

    it('refuses any interpolation, in any case and quoting', () => {
      for (const make of [
        () => html`<td data-label="${'Month'}">x</td>`,
        () => html`<td data-label="Mo${'nth'}">x</td>`,
        // Single quotes; prettier would rewrite them to double ones.
        // prettier-ignore
        () => html`<td data-label='${'Month'}'>x</td>`,
        () => html`<td DATA-LABEL="${'Month'}">x</td>`,
        () => html`<td data-Label="${7}">x</td>`,
      ]) {
        expect(make).toThrow(UnsafeAttributeError);
      }
    });

    it('leaves the other data-* attributes as they were', () => {
      expect(html`<b data-labels="${'y'}" data-copy="${'z'}">w</b>`.value).toBe(
        '<b data-labels="y" data-copy="z">w</b>',
      );
    });
  });

  it('refuses an interpolation in attribute-name position', () => {
    // prettier-ignore
    expect(() => html`<a ${'href'}="${url}">x</a>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<a title="x" ${'onclick=alert(1)'}>x</a>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<input ${'checked'}>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<a${'x'}>`).toThrow(UnsafeAttributeError);
  });

  it('refuses an unquoted value for any attribute', () => {
    // prettier-ignore
    expect(() => html`<b title=${'x onmouseover=alert(1)'}>z</b>`).toThrow(UnsafeAttributeError);
  });

  it('a quoted > does not end the tag', () => {
    // prettier-ignore
    expect(() => html`<a title="a > b" href="${plain}">x</a>`).toThrow(UnsafeUrlError);
  });

  it('text and quoted non-URL values still take strings', () => {
    expect(html`<p class="${'a'}">${'<b>'}</p>`.value).toBe(
      '<p class="a">&lt;b&gt;</p>',
    );
    expect(html`<p>a > b ${'x'}</p>`.value).toBe('<p>a > b x</p>');
  });

  it('a fragment cannot leave a URL attribute open', () => {
    // prettier-ignore
    expect(() => staticHtml`<a href="`).toThrow(UnsafeUrlError);
    // prettier-ignore
    expect(() => html`<a class="b" href="${url}`).toThrow(UnsafeUrlError);
    // prettier-ignore
    expect(() => html`<img srcset='`).toThrow(UnsafeUrlError);
  });

  it('a fragment cannot end inside a tag, so it cannot open one for a later plain string', () => {
    // prettier-ignore
    expect(() => staticHtml`<a `).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<a title="${'x'}`).toThrow(UnsafeAttributeError);
  });
});

describe('brand checks survive prototype pollution', () => {
  it('a SafeUrl never passes as SafeHtml, and a SafeHtml never as SafeUrl', () => {
    const proto = Object.prototype as Record<string, unknown>;
    const url = localUrl('/dashboard');
    const markup = html`<b>x</b>`;
    // Read everything while polluted, assert after restoring: the test
    // runner itself misbehaves while Object.prototype.value is set.
    let seen: Record<string, unknown> = {};
    try {
      proto.value = '<img src=x onerror=alert(1)>';
      proto.href = 'javascript:alert(1)';
      let urlInHref: unknown;
      try {
        // prettier-ignore
        urlInHref = html`<a href="${markup}">x</a>`.value;
      } catch (error) {
        urlInHref = error instanceof UnsafeUrlError ? 'refused' : error;
      }
      seen = {
        urlAsHtml: isSafeHtml(url),
        htmlAsUrl: isSafeUrl(markup),
        rendered: html`<p>${url}</p>`.value,
        urlInHref,
      };
    } finally {
      delete proto.value;
      delete proto.href;
    }
    expect(seen).toEqual({
      urlAsHtml: false,
      htmlAsUrl: false,
      rendered: '<p>/dashboard</p>',
      urlInHref: 'refused',
    });
    expect(isSafeHtml(markup)).toBe(true);
    expect(isSafeUrl(url)).toBe(true);
  });
});

describe('the forward tokenizer', () => {
  const plain = 'javascript:alert(1)';
  const url = localUrl('/dashboard');

  it('a quoted < in an earlier value does not hide a later URL attribute (review probe)', () => {
    // The reviewer's probes. Both are now refused at the title: no SafeHtml
    // goes into an attribute value. Values are never fed to the scanner, so
    // their `<` could not restart it anyway.
    // prettier-ignore
    expect(() => html`<a title="${memberText('bob')}" href="${plain}">x</a>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<a title="${html`<b>x</b>`}" href="${plain}">x</a>`).toThrow(UnsafeAttributeError);
    // The same shape with the `<` written in the template: only the
    // quoted-value state keeps the href checked.
    // prettier-ignore
    expect(() => html`<a title="</bdi>" href="${plain}">x</a>`).toThrow(UnsafeUrlError);
    // With a string title the href is what is refused.
    // prettier-ignore
    expect(() => html`<a title="${'bob'}" href="${plain}">x</a>`).toThrow(UnsafeUrlError);
  });

  it('a literal < or comment opener inside a quoted value is just text', () => {
    // prettier-ignore
    expect(() => html`<a title="a<b>c" href="${plain}">x</a>`).toThrow(UnsafeUrlError);
    // prettier-ignore
    expect(() => html`<a title="<!-->" href="${plain}">x</a>`).toThrow(UnsafeUrlError);
    // prettier-ignore
    expect(html`<a title="a<b>c" href="${url}">x</a>`.value).toBe('<a title="a<b>c" href="/dashboard">x</a>');
  });

  it('SafeHtml is refused in any attribute value; strings are escaped there', () => {
    // prettier-ignore
    expect(() => html`<b title="${html`x`}">y</b>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<b title="${memberText('x')}">y</b>`).toThrow(UnsafeAttributeError);
    expect(html`<b title="${'<"x">'}">y</b>`.value).toBe(
      '<b title="&lt;&quot;x&quot;&gt;">y</b>',
    );
  });

  it('nothing is interpolated into script or style raw text', () => {
    // prettier-ignore
    expect(() => html`<script>var s="${'x'}"</script>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<script>${html`x`}</script>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<style>a{color:${'red'}}</style>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<SCRIPT >${'x'}</SCRIPT>`).toThrow(UnsafeAttributeError);
  });

  it('a constant staticRaw body may fill script or style, unless it could close the element', () => {
    const css = staticRaw`a>b{color:red}`;
    // prettier-ignore
    expect(html`<style nonce="${'n'}">${css}</style>`.value).toBe('<style nonce="n">a>b{color:red}</style>');
    const closing = staticHtml`x</style><b>y</b>`;
    // prettier-ignore
    expect(() => html`<style>${closing}</style>`).toThrow(UnsafeAttributeError);
  });

  it('text after a script element is text again', () => {
    // prettier-ignore
    expect(html`<script>if (a<b) {}</script><p>${'<x>'}</p>`.value).toBe('<script>if (a<b) {}</script><p>&lt;x&gt;</p>');
    // prettier-ignore
    expect(() => html`<script>"</script><a href="${plain}">x</a>`).toThrow(UnsafeUrlError);
  });

  it('textarea and title take escaped text but no markup', () => {
    // prettier-ignore
    const copy = html`<textarea readonly class="copy">${'<b>&'}</textarea>`;
    expect(copy.value).toBe(
      '<textarea readonly class="copy">&lt;b&gt;&amp;</textarea>',
    );
    // prettier-ignore
    expect(html`<title>${'a<b'}</title>`.value).toBe('<title>a&lt;b</title>');
    // prettier-ignore
    expect(() => html`<textarea>${html`</textarea><b>x</b>`}</textarea>`).toThrow(UnsafeAttributeError);
  });

  it('nothing is interpolated inside a comment or an end tag', () => {
    // prettier-ignore
    expect(() => html`<!-- ${'x'} -->`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`</p ${'x'}>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(html`<!-- a > b --><p>${'x'}</p>`.value).toBe('<!-- a > b --><p>x</p>');
    // An abruptly closed comment is outside the subset.
    // prettier-ignore
    expect(() => html`<!--><p>${'x'}</p>`).toThrow(UnsafeAttributeError);
  });

  it('keeps the legitimate forms', () => {
    // prettier-ignore
    expect(html`<svg><use xlink:href="${url}"/></svg>`.value).toBe('<svg><use xlink:href="/dashboard"/></svg>');
    // prettier-ignore
    const form = html`<form method="post" action="${url}"><input type="hidden" name="_csrf" value="${'t'}" /></form>`;
    expect(form.value).toContain('action="/dashboard"');
    const label = 'a "b"';
    const tip = 't<';
    // prettier-ignore
    const chart = html`<svg viewBox="0 0 ${100} ${50}" aria-label="${label}"><rect x="${1}" y="${2}"><title>${tip}</title></rect></svg>`;
    expect(chart.value).toBe(
      '<svg viewBox="0 0 100 50" aria-label="a &quot;b&quot;"><rect x="1" y="2"><title>t&lt;</title></rect></svg>',
    );
    // prettier-ignore
    expect(html`<img src="${url}" width="${48}" alt="${'x'}" />`.value).toBe('<img src="/dashboard" width="48" alt="x" />');
    // prettier-ignore
    expect(html`<!doctype html><html lang="en"><p>${'x'}</p></html>`.value).toContain('<p>x</p>');
  });

  /* eslint-disable no-restricted-syntax -- runtime-built tagged templates take the tag as an argument */
  it('an invalid escape (undefined cooked string) is a clear error', () => {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const build = new Function('tag', 'return tag`<p>\\unicode ${1}</p>`;') as (
      tag: unknown,
    ) => SafeHtml;
    expect(() => build(html)).toThrow(UnsafeAttributeError);
    expect(() => build(html)).toThrow(/invalid escape/);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const plainStatic = new Function('tag', 'return tag`\\xZZ`;') as (
      tag: unknown,
    ) => SafeHtml;
    expect(() => plainStatic(staticHtml)).toThrow(/invalid escape/);
  });

  it('runs in linear time: 5,000 interpolations stay fast', () => {
    const v = 'x'.repeat(200);
    for (const body of [
      '<p>' + '${v}'.repeat(5000) + '</p>',
      '<p title="' + '${v}'.repeat(5000) + '">x</p>',
      '<p>' + '<b class="${v}">${v}</b>'.repeat(2500) + '</p>',
    ]) {
      // A real tagged template, built at runtime so it can hold 5,000 holes.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const build = new Function('html', 'v', `return html\`${body}\`;`) as (
        tag: typeof html,
        value: string,
      ) => SafeHtml;
      const started = performance.now();
      const out = build(html, v);
      // Generous: a guard against going quadratic again, not a benchmark.
      expect(performance.now() - started).toBeLessThan(300);
      expect(out.value.length).toBeGreaterThan(5000 * 200);
    }
  });
  /* eslint-enable no-restricted-syntax */
});

describe('fix round 3: only a supported subset of HTML', () => {
  const J = 'javascript:alert(1)';

  it('refuses a comment that --!> would close (review probe)', () => {
    // prettier-ignore
    expect(() => html`<!-- x --!><a title="-->" href="${J}">x</a>`).toThrow();
    // prettier-ignore
    expect(() => html`<!-- a -- b --><p>${'x'}</p>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<!--><p>${'x'}</p>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<!---><p>${'x'}</p>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(html`<!-- a > b --><p>${'x'}</p>`.value).toBe('<!-- a > b --><p>x</p>');
  });

  it('refuses style, script and CDATA in foreign content (review probes)', () => {
    // prettier-ignore
    expect(() => html`<svg><style><a title="</style>" href="${J}">x</a></style></svg>`).toThrow();
    // prettier-ignore
    expect(() => html`<svg><title><a title="</title>" href="${J}">x</a></title></svg>`).toThrow();
    // prettier-ignore
    expect(() => html`<math><style><a title="</style>" href="${J}">x</a></style></math>`).toThrow();
    // prettier-ignore
    expect(() => html`<svg><![CDATA[><b title=']]><a href="${J}">'>`).toThrow();
    // prettier-ignore
    expect(() => html`<svg><script>${'x'}</script></svg>`).toThrow(UnsafeAttributeError);
  });

  it('refuses a CDATA opener that comes from a constant fragment', () => {
    expect(() => {
      // prettier-ignore
      const open = staticHtml`<svg><![CDATA[>`;
      // prettier-ignore
      return html`${open}<b title=']]><a href="${J}">'>`;
    }).toThrow();
    expect(() => staticHtml`<![CDATA[x]]>`).toThrow(UnsafeAttributeError);
  });

  it('a fragment with raw text or a marked-up title is refused inside svg', () => {
    const styled = html`<b>x</b
      ><style nonce="${'n'}">
        ${staticRaw`a{}`}
      </style>`;
    // prettier-ignore
    expect(() => html`<svg>${styled}</svg>`).toThrow(UnsafeAttributeError);
    const markedTitle = staticHtml`<title><b>x</b></title>`;
    // prettier-ignore
    expect(() => html`<svg>${markedTitle}</svg>`).toThrow(UnsafeAttributeError);
    expect(html`<p>${styled}</p>`.value).toContain('a{}');
  });

  it('a fragment with a tag SVG does not allow is refused inside svg, as inline', () => {
    // prettier-ignore
    expect(() => html`<svg><div>hi</div></svg>`).toThrow(UnsafeAttributeError);
    const div = html`<div>hi</div>`;
    // prettier-ignore
    expect(() => html`<svg>${div}</svg>`).toThrow(UnsafeAttributeError);
    // Nested: the inner fragment marks every fragment it goes into.
    const wrapped = html`${[html`<span>x</span>`]}`;
    // prettier-ignore
    expect(() => html`<svg><g>${wrapped}</g></svg>`).toThrow(UnsafeAttributeError);
    // The same fragments are fine outside svg.
    expect(html`<p>${div}${wrapped}</p>`.value).toBe(
      '<p><div>hi</div><span>x</span></p>',
    );
  });

  it('allows SVG links, inline or composed, with a SafeUrl href only', () => {
    const href = localUrl('/dashboard');
    const link = html`<a class="hm" href="${href}" aria-label="${'a <b>'}"
      ><rect width="12" height="12"><title>${'t'}</title></rect></a
    >`;
    // prettier-ignore
    expect(html`<svg>${link}</svg>`.value).toContain('<svg><a class="hm" href="/dashboard" aria-label="a &lt;b&gt;"');
    // prettier-ignore
    expect(html`<svg><a href="${href}"><rect/></a></svg>`.value).toBe('<svg><a href="/dashboard"><rect/></a></svg>');
    // prettier-ignore
    expect(() => html`<svg><a href="${'javascript:x'}"><rect/></a></svg>`).toThrow(UnsafeUrlError);
  });

  it('keeps the chart: fragments with text-only titles inside svg', () => {
    const c = '</title><script>alert(1)</script>';
    const rect = html`<rect
      x="${1}"
      y="${2}"
      width="${3}"
      height="${4}"
      fill="${'#0969da'}"
      ><title>${c}: ${5}</title></rect
    >`;
    const dot = html`<circle cx="${1}" cy="${2}" r="3" fill="${'#000'}" />`;
    const line = html`<polyline
      points="${'0,0 1,1'}"
      fill="none"
      stroke="${'#000'}"
      stroke-width="2"
    />`;
    const label = html`<text
      x="${1}"
      y="${2}"
      font-size="11"
      text-anchor="middle"
      >${c}</text
    >`;
    const legend = html`<tspan fill="${'#000'}">■ </tspan><tspan>${c} </tspan>`;
    // prettier-ignore
    const chart = html`<svg class="chart" viewBox="0 0 ${640} ${240}" role="img" aria-label="${c}" xmlns="http://www.w3.org/2000/svg">
      <title>${c}</title>
      <line x1="${1}" y1="${2}" x2="${3}" y2="${4}" stroke="#8c959f" />
      ${[rect, dot, line, label]}
      <text x="${1}" y="${2}" font-size="11">${legend}</text>
    </svg>`;
    expect(chart.value).not.toContain('<script>');
    expect(chart.value).toContain('&lt;/title&gt;&lt;script&gt;');
  });

  it('an RCDATA end tag cannot be completed by escaped data (review probes)', () => {
    const userText = 'textarea';
    // prettier-ignore
    expect(() => html`<textarea>Hi </${userText}><a href="${J}">x</a></textarea>`).toThrow();
    // prettier-ignore
    expect(() => html`<title>A </titl${'e'}><a href="${J}">x</a></title>`).toThrow();
    // prettier-ignore
    expect(() => html`<textarea></textarea${' '}><a href="${J}">x</a>`).toThrow();
    // Ordinary text in a textarea still works.
    expect(html`<textarea readonly>${'a </textarea> b'}</textarea>`.value).toBe(
      '<textarea readonly>a &lt;/textarea&gt; b</textarea>',
    );
  });

  it('refuses unmodelled literal markup', () => {
    for (const make of [
      () => staticHtml`<?xml x?>`,
      () => staticHtml`<!ELEMENT x>`,
      () => staticHtml`</ x>`,
      () => staticHtml`<p>a < b</p>`,
      () => staticHtml`<plaintext>`,
      () => staticHtml`<xmp>x</xmp>`,
      () => staticHtml`<iframe></iframe>`,
      () => staticHtml`<noscript></noscript>`,
      () => staticHtml`<p></p><!doctype html>`,
      () => staticHtml`<svg><p>x</p></svg>`,
      () => staticHtml`<script>a<!--b</script>`,
    ]) {
      expect(make).toThrow(UnsafeAttributeError);
    }
    expect(staticHtml`<!DOCTYPE html><p>x</p>`.value).toBe(
      '<!DOCTYPE html><p>x</p>',
    );
  });

  it('only allow-listed attributes take data (onclick probe)', () => {
    // prettier-ignore
    expect(() => html`<b onclick="f('${'x'}')">y</b>`).toThrow(UnsafeAttributeError);
    for (const make of [
      () => html`<iframe srcdoc="${'x'}"></iframe>`,
      () => html`<b style="${'color:red'}">y</b>`,
      () => html`<meta content="${'0;url=javascript:x'}" />`,
      () => html`<meta http-equiv="${'refresh'}" />`,
      () => html`<svg><set to="${'x'}" /></svg>`,
      () => html`<button formtarget="${'x'}">y</button>`,
      () => html`<b ONMOUSEOVER="${'x'}">y</b>`,
    ]) {
      expect(make).toThrow(UnsafeAttributeError);
    }
    // prettier-ignore
    const allowed = html`<b class="${'a'}" title="${'c'}" data-copy="${'d'}" aria-label="${'e'}">y</b>`;
    expect(allowed.value).toContain('aria-label="e"');
  });

  it('a constant body cannot close its element at any point', () => {
    // The reviewer's probe: the end tag completes mid-feed.
    const sneaky = staticHtml`<title></style><img src=x onerror=alert(1)><style></title>`;
    // prettier-ignore
    expect(() => html`<style>${sneaky}</style>`).toThrow(UnsafeAttributeError);
  });

  it('staticRaw mints raw-text constants, checked as raw text', () => {
    const js = staticRaw`if (a<b) { go(); }`;
    // prettier-ignore
    expect(html`<script nonce="${'n'}">${js}</script>`.value).toBe('<script nonce="n">if (a<b) { go(); }</script>');
    expect(() => staticRaw`x</script>`).toThrow(UnsafeAttributeError);
    expect(() => staticRaw`x<!--y`).toThrow(UnsafeAttributeError);
    expect(() => staticRaw`x<`).toThrow(UnsafeAttributeError);
    // A raw-text constant is not markup, and markup is not a raw-text body.
    // prettier-ignore
    expect(() => html`<p>${js}</p>`).toThrow(UnsafeAttributeError);
    // prettier-ignore
    expect(() => html`<style>${staticHtml`a{}`}</style>`).toThrow(UnsafeAttributeError);
  });
});

describe('fix round 4', () => {
  it('a slash followed by whitespace does not self-close an svg', () => {
    for (const make of [
      // prettier-ignore
      () => html`<svg / ><style>${staticRaw`p{}`}</style>`,
      // prettier-ignore
      () => html`<svg x / ><style>${staticRaw`p{}`}</style>`,
      // prettier-ignore
      () => html`<svg x="1"/ ><style>${staticRaw`p{}`}</style>`,
      // prettier-ignore
      () => html`<svg><svg / ></svg><style>${staticRaw`p{}`}</style>`,
      // prettier-ignore
      () => staticHtml`<svg / >`,
    ]) {
      expect(make).toThrow(UnsafeAttributeError);
    }
    // prettier-ignore
    expect(html`<svg/><p>${'x'}</p>`.value).toBe('<svg/><p>x</p>');
  });

  it('method, type, id and name take no data', () => {
    for (const make of [
      () => html`<form method="${'get'}"></form>`,
      () => html`<input type="${'hidden'}" />`,
      () => html`<script type="${'module'}"></script>`,
      () => html`<p id="${'copy'}">x</p>`,
      () => html`<input name="${'action'}" />`,
    ]) {
      expect(make).toThrow(UnsafeAttributeError);
    }
  });

  it('refuses base and meta outside the page shell', () => {
    expect(() => staticHtml`<base href="/x">`).toThrow(UnsafeAttributeError);
    expect(() => staticHtml`<p><meta charset="utf-8"></p>`).toThrow(
      UnsafeAttributeError,
    );
    expect(() => staticHtml`<!doctype html><base href="/x">`).toThrow(
      UnsafeAttributeError,
    );
    // The shell: a template that starts with the doctype may hold meta.
    // prettier-ignore
    expect(html`<!doctype html><head><meta charset="utf-8"><title>${'t'}</title></head>`.value).toContain('<meta charset="utf-8">');
  });

  it('refuses style, script, title and textarea inside a select', () => {
    for (const make of [
      () => staticHtml`<select><style></style></select>`,
      () => staticHtml`<select><script></script></select>`,
      () => staticHtml`<select><title></title></select>`,
      () => staticHtml`<select><textarea></textarea></select>`,
    ]) {
      expect(make).toThrow(UnsafeAttributeError);
    }
    const css = staticRaw`a{}`;
    // prettier-ignore
    const form = html`<select class="${'f'}"><option value="${'a'}" selected>${'A'}</option></select><style>${css}</style>`;
    expect(form.value).toContain('<option value="a" selected>A</option>');
  });
});

describe('timeline anchors and Meetup photos', () => {
  it('yearAnchor and yearTarget take a four-digit integer only', () => {
    expect(yearAnchor(2026).href).toBe('#y2026');
    expect(String(yearTarget(2026))).toBe(
      '<span class="tl-target" id="y2026"></span>',
    );
    for (const bad of [999, 10000, 2026.5, Number.NaN, -2026]) {
      expect(() => yearAnchor(bad)).toThrow(RangeError);
      expect(() => yearTarget(bad)).toThrow(RangeError);
    }
  });

  it('quizRadio takes small whole numbers only', () => {
    expect(String(quizRadio(1, 0, false))).toBe(
      '<input type="radio" name="q1" value="0" required>',
    );
    expect(String(quizRadio(12, 2, true))).toBe(
      '<input type="radio" name="q12" value="2" checked required>',
    );
    for (const bad of [-1, 1.5, 100, Number.NaN, '1" x="' as never]) {
      expect(() => quizRadio(bad, 0, false)).toThrow(RangeError);
      expect(() => quizRadio(1, bad, false)).toThrow(RangeError);
    }
  });

  it('quizAnchor and quizTarget take a small whole number only', () => {
    expect(quizAnchor(3).href).toBe('#q3');
    expect(String(quizTarget(3))).toBe('<span id="q3"></span>');
    for (const bad of [-1, 1.5, 100, Number.NaN, '1" x="' as never]) {
      expect(() => quizAnchor(bad)).toThrow(RangeError);
      expect(() => quizTarget(bad)).toThrow(RangeError);
    }
  });

  it('localUrl takes the anchor of the marks that differ, and nothing like it', () => {
    expect(localUrl('/dashboard/no-shows/2026-09?marks=2#marks').href).toBe(
      '/dashboard/no-shows/2026-09?marks=2#marks',
    );
    expect(localUrl('/dashboard/no-shows/2026-09#forgiven').href).toBe(
      '/dashboard/no-shows/2026-09#forgiven',
    );
    for (const bad of ['#forgiven-1', '#marks-1', '#Marks', '#marks#marks']) {
      expect(() => localUrl(`/dashboard/no-shows${bad}`), bad).toThrow(
        RangeError,
      );
    }
  });

  it("localUrl takes a ban card's anchor, a serial number and nothing else", () => {
    expect(localUrl('/dashboard/bans?show=reference#ban-12').href).toBe(
      '/dashboard/bans?show=reference#ban-12',
    );
    expect(String(banCardTarget(12))).toBe(
      '<span class="ban-target" id="ban-12"></span>',
    );
    for (const bad of [0, 1.5, Number.NaN]) {
      expect(() => banCardTarget(bad)).toThrow(RangeError);
    }
    for (const bad of ['#ban-', '#ban-0', '#ban-1x', '#ban-12345678901']) {
      expect(() => localUrl(`/dashboard/bans${bad}`), bad).toThrow(RangeError);
    }
  });

  it('requestCardTarget takes a request id only, and localUrl takes its anchor', () => {
    expect(String(requestCardTarget('17'))).toBe(
      '<span class="req-target" id="request-17"></span>',
    );
    for (const bad of ['0', 'abc', '17"', '1234567890123456789', '']) {
      expect(() => requestCardTarget(bad)).toThrow(RangeError);
    }
    expect(localUrl('/dashboard/hosts/requests#request-17').href).toBe(
      '/dashboard/hosts/requests#request-17',
    );
    for (const bad of ['#request-0', '#request-x', '#request-17"']) {
      expect(() => localUrl(`/dashboard/hosts/requests${bad}`)).toThrow();
    }
  });

  it('meetupPhotoSrc takes plain https on secure.meetupstatic.com only', () => {
    const ok =
      'https://secure.meetupstatic.com/photos/event/1/c/5/6/thumb_536827254.jpeg';
    expect(meetupPhotoSrc(ok)?.href).toBe(ok);
    for (const bad of [
      undefined,
      null,
      42,
      '',
      'http://secure.meetupstatic.com/x.jpg',
      'https://secure.meetupstatic.com:8443/x.jpg',
      'https://u:p@secure.meetupstatic.com/x.jpg',
      'https://secure-content.meetupstatic.com/images/x.jpg',
      'https://secure.meetupstatic.com.evil.example/x.jpg',
      'https://evil.example/secure.meetupstatic.com/x.jpg',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      '//secure.meetupstatic.com/x.jpg',
    ]) {
      expect(meetupPhotoSrc(bad)).toBeUndefined();
    }
  });

  it('a photo src with quotes or brackets is escaped where it lands', () => {
    const src = meetupPhotoSrc(
      'https://secure.meetupstatic.com/x.jpg?a="><script>',
    );
    expect(src).toBeDefined();
    const out = String(html`<img src="${src}" alt="" />`);
    expect(out).not.toContain('"><script>');
  });
});
