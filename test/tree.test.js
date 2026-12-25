import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloneTree, countTree, isSafeBookmarkUrl, moveNode, isDescendant } from '../public/js/tree.js';

const tree = () => cloneTree({
  bar: [
    { id: 'f1', type: 'folder', title: 'Folder', children: [{ id: 'a', type: 'bookmark', title: 'A', url: 'https://a.example/' }] },
    { id: 'b', type: 'bookmark', title: 'B', url: 'https://b.example/' },
  ],
  other: [], mobile: [{ id: 'm', type: 'bookmark', title: 'M', url: 'https://m.example/' }], menu: [],
});

test('countTree includes mobile/menu roots', () => {
  assert.equal(countTree(tree()).bookmarks, 3);
});

test('isSafeBookmarkUrl', () => {
  assert.ok(isSafeBookmarkUrl('https://example.com/'));
  assert.ok(!isSafeBookmarkUrl('javascript:alert(1)'));
  assert.ok(!isSafeBookmarkUrl('data:text/html,x'));
  assert.ok(!isSafeBookmarkUrl(''));
});

test('moveNode moves and prevents cycles', () => {
  const t = tree();
  assert.ok(isDescendant(t, 'f1', 'a'));
  const before = JSON.stringify(t);
  moveNode(t, 'f1', 'a', 'inside'); // into own descendant: must not corrupt
  assert.equal(countTree(t).bookmarks, 3);
  const t2 = tree();
  moveNode(t2, 'b', 'f1', 'inside');
  assert.equal(t2.bar[0].children.length, 2);
  assert.notEqual(JSON.stringify(t2), before);
});
