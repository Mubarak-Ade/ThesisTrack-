import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  ALLOWED_UPLOAD_MIME,
  attachmentDisposition,
  extensionForMime,
  resolveStorageKey,
  UPLOADS_ROOT,
} from '../../src/lib/storage.js';

describe('storage helpers (§14.4 / §14.5)', () => {
  it('maps every allowed MIME type to a canonical extension', () => {
    for (const mime of ALLOWED_UPLOAD_MIME) {
      expect(extensionForMime(mime)).toMatch(/^\.[a-z]+$/);
      expect(extensionForMime(mime)).not.toBe('.bin');
    }
    expect(extensionForMime('application/pdf')).toBe('.pdf');
    expect(extensionForMime('application/x-unknown')).toBe('.bin');
  });

  it('resolves valid relative keys inside UPLOADS_ROOT', () => {
    const key = path.join('proposals', 'abc', 'v1-file.pdf');
    expect(resolveStorageKey(key)).toBe(path.resolve(UPLOADS_ROOT, key));
  });

  it('rejects storage keys that escape UPLOADS_ROOT', () => {
    expect(() => resolveStorageKey('../etc/passwd')).toThrow('storage key escapes the uploads root');
    expect(() => resolveStorageKey('proposals/../../secret')).toThrow(
      'storage key escapes the uploads root',
    );
    expect(() => resolveStorageKey('/etc/passwd')).toThrow('storage key escapes the uploads root');
  });

  it('builds safe ASCII + RFC 5987 Content-Disposition headers', () => {
    const plain = attachmentDisposition('chapter 1.pdf');
    expect(plain).toBe('attachment; filename="chapter 1.pdf"; filename*=UTF-8\'\'chapter%201.pdf');

    const unicode = attachmentDisposition('résumé "final" (v1)*.pdf');
    expect(unicode).toContain('filename="r_sum_ _final_ (v1)*.pdf"');
    expect(unicode).toContain("filename*=UTF-8''");
    expect(unicode).toContain('%28v1%29%2A');
    expect(unicode).not.toContain('filename="r\u00e9');
  });
});
