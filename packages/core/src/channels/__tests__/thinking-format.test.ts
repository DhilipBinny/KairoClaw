import { describe, it, expect } from 'vitest';
import { thinkingToTelegramHtml } from '../markdown.js';

describe('thinkingToTelegramHtml', () => {
  it('renders bold step titles instead of showing the asterisks', () => {
    const html = thinkingToTelegramHtml('Thinking:', '**Formulating a concept**\n\nI need a fresh idea.');

    expect(html).toBe('<i>Thinking:</i>\n\n<b>Formulating a concept</b>\n\nI need a fresh idea.');
  });

  it('escapes HTML in the reasoning so Telegram cannot misread it', () => {
    const html = thinkingToTelegramHtml('Thinking:', 'Compare a < b and c > d');

    expect(html).toBe('<i>Thinking:</i>\n\nCompare a &lt; b and c &gt; d');
  });

  it('leaves an unclosed bold marker from a cut-off stream as text', () => {
    const html = thinkingToTelegramHtml('Thinking...', '**Formulating a con');

    expect(html).toBe('<i>Thinking...</i>\n\n**Formulating a con');
  });

  it('escapes the label', () => {
    expect(thinkingToTelegramHtml('<b>', 'x')).toBe('<i>&lt;b&gt;</i>\n\nx');
  });
});
