import { describe, expect, it } from 'vitest';

import { html, localUrl } from '../../../src/web/html.js';
import { formModal } from '../../../src/web/ui/formModal.js';

const HOSTILE = '<script>alert(1)</script>"';
const make = (open?: boolean, text = 'Sample') =>
  formModal({
    trigger: { label: 'Edit', name: `Edit ${text}` },
    title: text,
    action: localUrl('/dashboard/features/x'),
    fields: html`<input type="hidden" name="a" value="1" />`,
    submitLabel: 'Save',
    open,
  }).value.replace(/\s+/g, ' ');

describe('formModal', () => {
  it('is a details[data-modal] whose dialog holds one POST form', () => {
    const out = make();
    expect(out).toMatch(/^<details class="ui-modal" data-modal><summary/);
    expect(out).toContain(
      '<summary class="button ghost" aria-label="Edit Sample">Edit</summary>',
    );
    expect(out).toContain('method="post" action="/dashboard/features/x"');
    expect(out).toMatch(
      /data-modal-close>Cancel<\/button> <button type="submit">Save<\/button>/,
    );
  });

  it('starts open only when asked', () => {
    expect(make(false)).not.toContain('data-modal open');
    expect(make(true)).toContain('<details class="ui-modal" data-modal open>');
  });

  it('escapes the name and the title', () => {
    expect(make(false, HOSTILE)).not.toContain('<script>');
  });
});
