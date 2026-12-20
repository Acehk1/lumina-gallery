import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SHELF_SORTS,
  basename,
  canReorderShelf,
  filterAndSortShelf,
  isAnimatedGif,
  moveShelfItemByOffset,
  reorderShelfItems,
  shelfItemLabel,
  shelfItemMatchesQuery,
  toThumbProtocolUrl,
} from '../renderer/shelf-model.js';

const ITEMS = [
  { path: 'C:\\Art\\Beta Set', label: 'Beta Set', count: 5, addedAt: 100 },
  { path: 'C:\\Art\\alpha', label: 'alpha', count: 20, addedAt: 200 },
  { path: 'C:\\Art\\Gamma 10', label: 'Gamma 10', count: 5, addedAt: 300 },
  { path: 'C:\\Art\\Gamma 2', label: 'Gamma 2', count: 0, addedAt: 400 },
  { path: 'D:\\Other\\delta', count: '7', addedAt: 50 },
];

const labelsOf = (items) => items.map((item) => item.label || basename(item.path));
const pathsOf = (items) => items.map((item) => item.path);

describe('SHELF_SORTS', () => {
  it('只允许 custom/recent/name/count 四种排序', () => {
    assert.deepEqual([...SHELF_SORTS], ['custom', 'recent', 'name', 'count']);
    assert.equal(Object.isFrozen(SHELF_SORTS), true);
  });
});

describe('shelfItemLabel / basename / shelfItemMatchesQuery', () => {
  it('标签优先，缺失时回退到 Windows/POSIX 路径末段', () => {
    assert.equal(shelfItemLabel({ path: 'C:\\Art\\Set', label: '自定义' }), '自定义');
    assert.equal(shelfItemLabel({ path: 'C:\\Art\\Set' }), 'Set');
    assert.equal(shelfItemLabel({ path: '/home/me/Set' }), 'Set');
    assert.equal(shelfItemLabel({ path: 'C:\\Art\\Set\\' }), 'Set');
    assert.equal(shelfItemLabel({}), '');
    assert.equal(basename('C:\\a\\b\\c.jpg'), 'c.jpg');
    assert.equal(basename('/a/b/c.jpg'), 'c.jpg');
    assert.equal(basename('c.jpg'), 'c.jpg');
    assert.equal(basename(''), '');
  });

  it('关键词大小写不敏感并同时匹配标签、目录名、完整路径', () => {
    assert.equal(shelfItemMatchesQuery(ITEMS[1], 'ALPHA'), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[1], '  alpha  '), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[0], 'beta set'), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[2], 'gamma'), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[0], 'art'), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[4], 'd:\\other'), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[4], 'delta'), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[4], 'gamma'), false);
    assert.equal(shelfItemMatchesQuery(ITEMS[0], ''), true);
    assert.equal(shelfItemMatchesQuery(ITEMS[0], '   '), true);
    assert.equal(shelfItemMatchesQuery(null, ''), true);
    assert.equal(shelfItemMatchesQuery(null, 'x'), false);
  });
});

describe('filterAndSortShelf', () => {
  it('custom 保持持久化的手动顺序', () => {
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { sort: 'custom' })), [
      'Beta Set', 'alpha', 'Gamma 10', 'Gamma 2', 'delta',
    ]);
  });

  it('name 使用自然排序（2 在 10 之前）', () => {
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { sort: 'name' })), [
      'alpha', 'Beta Set', 'delta', 'Gamma 2', 'Gamma 10',
    ]);
  });

  it('count 按数量降序，同数量按名称自然排序', () => {
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { sort: 'count' })), [
      'alpha', 'delta', 'Beta Set', 'Gamma 10', 'Gamma 2',
    ]);
  });

  it('recent 优先使用 progress.at，其次 recent.at，最后 addedAt', () => {
    const progress = {
      'C:\\Art\\alpha': { at: 900 },
      'C:\\Art\\Gamma 2': { at: 800 },
    };
    const recent = [
      { path: 'C:\\Art\\Beta Set', at: 1000 },
      { path: 'C:\\Art\\alpha', at: 100 },
    ];
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, {
      sort: 'recent',
      progress,
      recent,
    })), [
      'Beta Set', 'alpha', 'Gamma 2', 'Gamma 10', 'delta',
    ]);
  });

  it('recent 对相同时间保持 custom 顺序', () => {
    const tied = [
      { path: 'C:\\X\\b', label: 'b', addedAt: 10 },
      { path: 'C:\\X\\a', label: 'a', addedAt: 10 },
    ];
    assert.deepEqual(labelsOf(filterAndSortShelf(tied, { sort: 'recent' })), ['b', 'a']);
  });

  it('关键词筛选可与每一种排序组合，且不修改原数组', () => {
    const original = pathsOf(ITEMS);
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { query: 'gamma', sort: 'custom' })), [
      'Gamma 10', 'Gamma 2',
    ]);
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { query: 'gamma', sort: 'name' })), [
      'Gamma 2', 'Gamma 10',
    ]);
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { query: 'gamma', sort: 'count' })), [
      'Gamma 10', 'Gamma 2',
    ]);
    assert.deepEqual(labelsOf(filterAndSortShelf(ITEMS, { query: 'art', sort: 'custom' })), [
      'Beta Set', 'alpha', 'Gamma 10', 'Gamma 2',
    ]);
    assert.deepEqual(filterAndSortShelf(ITEMS, { query: 'missing' }), []);
    assert.deepEqual(pathsOf(ITEMS), original);
  });

  it('过滤掉 null / 非对象，非数组输入返回空数组', () => {
    const mixed = [null, 1, 'x', ITEMS[0], undefined, ITEMS[1]];
    assert.deepEqual(labelsOf(filterAndSortShelf(mixed)), ['Beta Set', 'alpha']);
    assert.deepEqual(filterAndSortShelf(null), []);
    assert.deepEqual(filterAndSortShelf('not-an-array'), []);
  });
});

describe('canReorderShelf', () => {
  it('仅手动排序且检索词为空时允许拖拽/键盘重排', () => {
    assert.equal(canReorderShelf('custom', ''), true);
    assert.equal(canReorderShelf('custom', '   '), true);
    assert.equal(canReorderShelf('custom', null), true);
    assert.equal(canReorderShelf('custom', 'gamma'), false);
    assert.equal(canReorderShelf('name', ''), false);
    assert.equal(canReorderShelf('count', ''), false);
    assert.equal(canReorderShelf('recent', ''), false);
    assert.equal(canReorderShelf(undefined, ''), false);
  });
});

describe('reorderShelfItems（拖拽重排）', () => {
  const LIST = ['a', 'b', 'c', 'd'].map((name) => ({ path: `C:\\Set\\${name}`, label: name }));

  it('向前移动：before 与 after 语义正确', () => {
    assert.deepEqual(labelsOf(reorderShelfItems(LIST, 'C:\\Set\\a', 'C:\\Set\\c', 'before')), [
      'b', 'a', 'c', 'd',
    ]);
    assert.deepEqual(labelsOf(reorderShelfItems(LIST, 'C:\\Set\\a', 'C:\\Set\\c', 'after')), [
      'b', 'c', 'a', 'd',
    ]);
  });

  it('向后移动：源在目标之前时仍以目标为锚点', () => {
    assert.deepEqual(labelsOf(reorderShelfItems(LIST, 'C:\\Set\\d', 'C:\\Set\\b', 'before')), [
      'a', 'd', 'b', 'c',
    ]);
    assert.deepEqual(labelsOf(reorderShelfItems(LIST, 'C:\\Set\\b', 'C:\\Set\\d', 'after')), [
      'a', 'c', 'd', 'b',
    ]);
  });

  it('无效 position 默认按 before 处理', () => {
    assert.deepEqual(labelsOf(reorderShelfItems(LIST, 'C:\\Set\\d', 'C:\\Set\\a', 'sideways')), [
      'd', 'a', 'b', 'c',
    ]);
  });

  it('返回新数组且不修改输入', () => {
    const next = reorderShelfItems(LIST, 'C:\\Set\\a', 'C:\\Set\\d', 'after');
    assert.notEqual(next, LIST);
    assert.deepEqual(labelsOf(next), ['b', 'c', 'd', 'a']);
    assert.deepEqual(labelsOf(LIST), ['a', 'b', 'c', 'd']);
  });

  it('相同项、缺失项、空参数与空数组返回 null', () => {
    assert.equal(reorderShelfItems(LIST, 'C:\\Set\\a', 'C:\\Set\\a'), null);
    assert.equal(reorderShelfItems(LIST, 'C:\\Set\\missing', 'C:\\Set\\a'), null);
    assert.equal(reorderShelfItems(LIST, 'C:\\Set\\a', 'C:\\Set\\missing'), null);
    assert.equal(reorderShelfItems(LIST, '', 'C:\\Set\\a'), null);
    assert.equal(reorderShelfItems(LIST, 'C:\\Set\\a', ''), null);
    assert.equal(reorderShelfItems([], 'a', 'b'), null);
    assert.equal(reorderShelfItems(null, 'a', 'b'), null);
  });
});

describe('moveShelfItemByOffset（Alt+方向键重排）', () => {
  const LIST = ['a', 'b', 'c', 'd'].map((name) => ({ path: `C:\\Set\\${name}`, label: name }));

  it('向上/向下移动一个位置', () => {
    assert.deepEqual(labelsOf(moveShelfItemByOffset(LIST, 'C:\\Set\\b', -1)), ['b', 'a', 'c', 'd']);
    assert.deepEqual(labelsOf(moveShelfItemByOffset(LIST, 'C:\\Set\\b', 1)), ['a', 'c', 'b', 'd']);
  });

  it('在边界、零步长和非法步长时返回 null', () => {
    assert.equal(moveShelfItemByOffset(LIST, 'C:\\Set\\a', -1), null);
    assert.equal(moveShelfItemByOffset(LIST, 'C:\\Set\\d', 1), null);
    assert.equal(moveShelfItemByOffset(LIST, 'C:\\Set\\b', 0), null);
    assert.equal(moveShelfItemByOffset(LIST, 'C:\\Set\\b', null), null);
    assert.equal(moveShelfItemByOffset(LIST, 'C:\\Set\\b', 1.5), null);
    assert.equal(moveShelfItemByOffset(LIST, 'C:\\Set\\b', '1'), null);
    assert.equal(moveShelfItemByOffset(LIST, 'missing', 1), null);
    assert.equal(moveShelfItemByOffset(null, 'C:\\Set\\b', 1), null);
  });

  it('大步长夹取到首尾，且不修改输入', () => {
    assert.deepEqual(labelsOf(moveShelfItemByOffset(LIST, 'C:\\Set\\a', 99)), ['b', 'c', 'd', 'a']);
    assert.deepEqual(labelsOf(moveShelfItemByOffset(LIST, 'C:\\Set\\d', -99)), ['d', 'a', 'b', 'c']);
    assert.deepEqual(labelsOf(LIST), ['a', 'b', 'c', 'd']);
  });

  it('连续重排保持长度与元素集合不变量', () => {
    let current = LIST;
    const originalPaths = [...pathsOf(LIST)].sort();
    for (const [pathValue, offset] of [
      ['C:\\Set\\a', 2],
      ['C:\\Set\\d', -1],
      ['C:\\Set\\b', 1],
      ['C:\\Set\\a', -3],
    ]) {
      const next = moveShelfItemByOffset(current, pathValue, offset);
      if (next) current = next;
      assert.equal(current.length, LIST.length);
      assert.deepEqual([...pathsOf(current)].sort(), originalPaths);
    }
  });
});

describe('toThumbProtocolUrl / isAnimatedGif', () => {
  const SIGNED = 'lumina://local/a.jpg?path=C%3A%5CArt%5Ca.jpg&token=abc123';

  it('为带查询串的签名 URL 追加 thumb=1', () => {
    assert.equal(toThumbProtocolUrl(SIGNED), `${SIGNED}&thumb=1`);
  });

  it('为无查询串的 lumina URL 使用 ? 追加', () => {
    assert.equal(toThumbProtocolUrl('lumina://local/a.webp'), 'lumina://local/a.webp?thumb=1');
  });

  it('已经带 thumb=1 时不重复追加', () => {
    assert.equal(toThumbProtocolUrl(`${SIGNED}&thumb=1`), `${SIGNED}&thumb=1`);
    assert.equal(
      toThumbProtocolUrl('lumina://local/a.jpg?thumb=1&x=2'),
      'lumina://local/a.jpg?thumb=1&x=2',
    );
  });

  it('GIF（含查询串/哈希/大写扩展名）保持原样', () => {
    for (const url of [
      'lumina://local/a.gif?path=x&token=y',
      'lumina://local/a.GIF?path=x&token=y',
      'lumina://local/a.gif#fragment',
    ]) {
      assert.equal(toThumbProtocolUrl(url), url);
    }
  });

  it('扩展名不是 .gif 结尾时仍可缩略（.gif.webp 不是 GIF）', () => {
    assert.equal(
      toThumbProtocolUrl('lumina://local/photo.gif.webp?x=1'),
      'lumina://local/photo.gif.webp?x=1&thumb=1',
    );
  });

  it('非 lumina / 非字符串输入原样返回', () => {
    assert.equal(toThumbProtocolUrl('https://example.com/a.jpg'), 'https://example.com/a.jpg');
    assert.equal(toThumbProtocolUrl('file:///C:/a.jpg'), 'file:///C:/a.jpg');
    assert.equal(toThumbProtocolUrl(null), null);
    assert.equal(toThumbProtocolUrl(undefined), undefined);
    assert.equal(toThumbProtocolUrl(42), 42);
    assert.equal(toThumbProtocolUrl('LUMINA://local/a.jpg'), 'LUMINA://local/a.jpg?thumb=1');
  });

  it('isAnimatedGif 只认 .gif 扩展名边界', () => {
    assert.equal(isAnimatedGif('a.gif'), true);
    assert.equal(isAnimatedGif('a.GIF'), true);
    assert.equal(isAnimatedGif('a.gif?x=1'), true);
    assert.equal(isAnimatedGif('a.gif#frag'), true);
    assert.equal(isAnimatedGif('a.gifx'), false);
    assert.equal(isAnimatedGif('a.png'), false);
    assert.equal(isAnimatedGif(''), false);
    assert.equal(isAnimatedGif(null), false);
  });
});
