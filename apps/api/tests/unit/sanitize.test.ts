import { describe, expect, it } from 'vitest';

import { htmlToText, sanitizeProposalBody } from '../../src/lib/sanitize.js';

describe('sanitizeProposalBody (ADR-14)', () => {
  it('preserves allowed formatting tags and safe links', () => {
    const html =
      '<h1>Title</h1><p>Hello <strong>bold</strong> <em>italic</em> <u>u</u> <s>s</s></p>' +
      '<ul><li>One</li></ul><ol><li>Two</li></ol><blockquote>Quote</blockquote>' +
      '<pre><code>x = 1</code></pre><br /><hr />' +
      '<a href="https://example.com">https</a> ' +
      '<a href="http://example.com">http</a> ' +
      '<a href="mailto:test@example.com">mail</a>';

    const clean = sanitizeProposalBody(html);
    expect(clean).toContain('<h1>Title</h1>');
    expect(clean).toContain('<strong>bold</strong>');
    expect(clean).toContain('<em>italic</em>');
    expect(clean).toContain('<u>u</u>');
    expect(clean).toContain('<s>s</s>');
    expect(clean).toContain('<ul><li>One</li></ul>');
    expect(clean).toContain('<ol><li>Two</li></ol>');
    expect(clean).toContain('<blockquote>Quote</blockquote>');
    expect(clean).toContain('<pre><code>x = 1</code></pre>');
    expect(clean).toContain('href="https://example.com"');
    expect(clean).toContain('href="http://example.com"');
    expect(clean).toContain('href="mailto:test@example.com"');
  });

  it('strips script, style, iframe, img, and inline event handlers', () => {
    const dirty =
      '<p onclick="alert(1)">Text</p>' +
      '<script>alert("xss")</script>' +
      '<style>body{display:none}</style>' +
      '<iframe src="https://evil.example"></iframe>' +
      '<img src="x" onerror="alert(1)" />';

    const clean = sanitizeProposalBody(dirty);
    expect(clean).toBe('<p>Text</p>');
    expect(clean).not.toContain('script');
    expect(clean).not.toContain('style');
    expect(clean).not.toContain('iframe');
    expect(clean).not.toContain('img');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('onerror');
  });

  it('strips disallowed link schemes and non-href attributes', () => {
    const dirty =
      '<a href="javascript:alert(1)" target="_blank" class="x">bad</a>' +
      '<a href="data:text/html,<script>alert(1)</script>">data</a>';

    const clean = sanitizeProposalBody(dirty);
    expect(clean).not.toContain('javascript:');
    expect(clean).not.toContain('data:');
    expect(clean).not.toContain('target=');
    expect(clean).not.toContain('class=');
    expect(clean).toContain('<a>bad</a>');
    expect(clean).toContain('<a>data</a>');
  });
});

describe('htmlToText', () => {
  it('returns plain text without tags or script content', () => {
    expect(htmlToText('<p>Hello <strong>world</strong></p>')).toBe('Hello world');
    expect(htmlToText('<p></p>')).toBe('');
    expect(htmlToText('<script>alert(1)</script>')).toBe('');
    expect(htmlToText('<p>   </p>').trim()).toBe('');
  });
});
