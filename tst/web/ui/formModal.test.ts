import { describe, expect, it } from 'vitest';

import { html, localUrl } from '../../../src/web/html.js';
import { formModal } from '../../../src/web/ui/modal.js';

const HOSTILE = '<script>alert(1)</script>"';
const make = (refused?: string, text = 'Sample') =>
  formModal({
    trigger: { label: 'Edit', name: `Edit ${text}` },
    title: text,
    action: localUrl('/dashboard/features/x'),
    fields: html`<input type="hidden" name="a" value="1" />`,
    submitLabel: 'Save',
    csrf: 'token',
    ...(refused && { refused: html`<input name="a" value="${refused}" />` }),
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

  it('Edit always starts from the stored values', () => {
    expect(make()).toContain(' data-modal-reset ');
    expect(make()).not.toMatch(/data-modal open|<template/);
  });

  it('refused: starts open with what was sent, the stored fields in a template', () => {
    const out = make('typed');
    expect(out).toContain('<details class="ui-modal" data-modal open>');
    expect(out).toContain(
      '<input name="a" value="typed" /><template data-modal-stored><input type="hidden" name="a" value="1" /></template>',
    );
    expect(out.match(/name="_csrf"/g)).toHaveLength(1);
  });

  it('escapes the name and the title', () => {
    expect(make(HOSTILE, HOSTILE)).not.toContain('<script>');
  });
});
