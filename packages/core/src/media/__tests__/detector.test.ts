/**
 * Reply text cleanup: local media references (server paths, workspace files,
 * media-store URLs, signed or not) are removed as text only; web links stay.
 */
import { describe, it, expect } from 'vitest';
import { stripLocalMediaRefs } from '../detector.js';

const STORE_IMAGE = '/api/v1/media/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png';

describe('stripLocalMediaRefs', () => {
  it('removes a media-store image reference with a signed query', () => {
    expect(stripLocalMediaRefs(`Here: ![chart](${STORE_IMAGE}?expires=9999999999999&sig=abc-DEF_123)`)).toBe('Here:');
  });

  it('removes a link-form reference to a local document', () => {
    expect(stripLocalMediaRefs('Report: [download](/srv/workspace/scopes/u1/report.pdf) attached')).toBe('Report:  attached');
  });

  it('removes every repeated reference to the same file', () => {
    expect(stripLocalMediaRefs('![a](chart.png) and again ![b](chart.png)')).toBe('and again');
  });

  it('keeps a web image and a web link to a file', () => {
    const text = '![logo](https://example.com/logo.png) [paper](https://example.com/paper.pdf)';

    expect(stripLocalMediaRefs(text)).toBe(text);
  });

  it('removes a local link to an Office document', () => {
    expect(stripLocalMediaRefs('Budget: [open it](exports/budget.xlsx) and [notes](notes.docx)')).toBe('Budget:  and');
  });

  it('removes a local reference whose path contains spaces', () => {
    expect(stripLocalMediaRefs('See [Q1 report](reports/Q1 report.docx).')).toBe('See .');
  });

  it('removes a local link to a folder or page without an extension', () => {
    expect(stripLocalMediaRefs('Saved in [the folder](/srv/workspace/scopes/u1/reports)')).toBe('Saved in');
  });

  it('keeps a mailto link', () => {
    expect(stripLocalMediaRefs('[write to us](mailto:team@example.com)')).toBe('[write to us](mailto:team@example.com)');
  });

  it('keeps an ordinary link to a page', () => {
    expect(stripLocalMediaRefs('[docs](https://example.com/guide)')).toBe('[docs](https://example.com/guide)');
  });

  // Adversarial inputs that previously caused exponential (query-group overlap)
  // or quadratic (alt-class re-scan on repeated openers) backtracking. ~1MB payloads.
  it.each([
    ['query-group overlap', '[link](' + 'x.png?'.repeat(40000)],
    ['bracket run', '['.repeat(200000)],
    ['link-opener run', '[a]('.repeat(100000)],
    ['image-opener run', '!['.repeat(200000)],
    ['image-link-opener run', '![a]('.repeat(100000)],
  ])('does not catastrophically backtrack: %s (ReDoS guard)', (_name, text) => {
    const start = Date.now();
    stripLocalMediaRefs(text);
    expect(Date.now() - start).toBeLessThan(200);
  });
});
