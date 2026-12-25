import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  sanitizeUrl, normalizeTree, countTree, toChromiumJson, fromChromiumJson,
  toFirefoxJson, fromFirefoxJson, toNetscapeHtml, fromNetscapeHtml,
  parseImportedBookmarks,
} from '../src/formats.js';

const sample = () => normalizeTree({
  bar: [
    { id: 'a', title: 'Example', url: 'https://example.com/', dateAdded: 1700000000000, guid: '11111111-2222-4333-8444-555555555555' },
    { id: 'f', title: 'Folder', children: [{ id: 'b', title: '', url: 'https://icon.example/' }] },
  ],
  other: [{ id: 'c', title: 'Other', url: 'http://other.example/path?q=1' }],
  mobile: [{ id: 'd', title: 'Mobile', url: 'https://mobile.example/' }],
  menu: [{ id: 'e', title: 'Menu', url: 'https://menu.example/' }],
});

test('sanitizeUrl allowlist', () => {
  assert.equal(sanitizeUrl('https://example.com'), 'https://example.com/');
  assert.equal(sanitizeUrl('example.com/x'), 'https://example.com/x');
  assert.equal(sanitizeUrl('HTTP://EXAMPLE.COM/A'), 'http://example.com/A');
  assert.equal(sanitizeUrl('ftp://files.example/a'), 'ftp://files.example/a');
  for (const bad of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', '  javascript:alert(1)',
    '\x01javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<b>x</b>',
    'vbscript:x', 'file:///etc/passwd', 'chrome://settings', 'about:config',
    'place:folder=1', '', '   ', null, undefined, 42, {},
  ]) assert.equal(sanitizeUrl(bad), '', JSON.stringify(bad));
});

test('normalize drops unsafe nodes, preserves empty titles and menu root', () => {
  const t = sample();
  assert.equal(countTree(t).bookmarks, 5);
  assert.equal(t.bar[1].children[0].title, '');
  assert.equal(t.menu[0].title, 'Menu');
  const evil = normalizeTree({ bar: [{ title: 'x', url: 'javascript:alert(1)' }] });
  assert.equal(countTree(evil).bookmarks, 0);
});

test('chromium round-trip: roots 1/2/3, guid/date preserved, menu merges to other', () => {
  const c = toChromiumJson(sample());
  assert.equal(c.roots.bookmark_bar.id, '1');
  assert.equal(c.roots.other.id, '2');
  assert.equal(c.roots.synced.id, '3');
  assert.equal(c.roots.bookmark_bar.children[0].guid, '11111111-2222-4333-8444-555555555555');
  assert.ok(c.roots.other.children.some(n => n.url === 'https://menu.example/'));
  assert.ok(c.roots.synced.children.some(n => n.url === 'https://mobile.example/'));
  const back = fromChromiumJson(c);
  assert.equal(countTree(back).bookmarks, 5);
  assert.equal(back.bar[0].dateAdded, 1700000000000);
  assert.equal(back.bar[0].guid, '11111111-2222-4333-8444-555555555555');
});

test('chromium checksum matches independent bookmark_codec MD5 and pinned vector', () => {
  const t = normalizeTree({
    bar: [{ id: 'a', title: 'Example', url: 'https://example.com/', dateAdded: 1700000000000, guid: '11111111-2222-4333-8444-555555555555' }],
    other: [], mobile: [], menu: [],
  });
  const c = toChromiumJson(t);
  const feed = (h, node) => {
    h.update(node.id, 'utf8');
    h.update(Buffer.from(node.name, 'utf16le'));
    h.update(node.type, 'utf8');
    if (node.type === 'url') h.update(node.url, 'utf8');
    else for (const ch of node.children || []) feed(h, ch);
  };
  const h = createHash('md5');
  for (const r of [c.roots.bookmark_bar, c.roots.other, c.roots.synced]) feed(h, r);
  assert.equal(c.checksum, h.digest('hex'));
  assert.equal(c.checksum, '5f0790067509a830e0af562da72b1f19');
});

test('firefox round-trip keeps menu root separate', () => {
  const f = toFirefoxJson(sample());
  const back = fromFirefoxJson(f);
  assert.equal(countTree(back).bookmarks, 5);
  assert.equal(back.menu[0].url, 'https://menu.example/');
  assert.equal(back.mobile[0].url, 'https://mobile.example/');
});

test('netscape round-trip keeps roots; import drops javascript:', () => {
  const html = toNetscapeHtml(sample(), 'Test');
  const back = fromNetscapeHtml(html);
  assert.equal(countTree(back).bookmarks, 5);
  assert.equal(back.menu[0].url, 'https://menu.example/');
  const evil = fromNetscapeHtml('<DL><DT><A HREF="JaVaScRiPt:alert(1)">x</A><DT><A HREF=https://ok.example/>ok</A></DL>');
  assert.equal(countTree(evil).bookmarks, 1);
});

test('parseImportedBookmarks rejects garbage and shape mismatches', () => {
  assert.throws(() => parseImportedBookmarks('{"nope":true}', 'auto'));
  assert.throws(() => parseImportedBookmarks('not json at all {{{', 'chromium'));
  assert.throws(() => parseImportedBookmarks(JSON.stringify({ roots: {} }), 'firefox'));
});

test('depth cap enforced', () => {
  let node = { title: 'leaf', url: 'https://example.com/' };
  for (let i = 0; i < 80; i++) node = { title: `f${i}`, children: [node] };
  assert.throws(() => normalizeTree({ bar: [node] }));
});
