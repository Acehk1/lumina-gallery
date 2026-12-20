import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeSpreadIndices,
  formatBytes,
  formatDate,
  pickRandomIndex,
  pickRandomSpreadIndex,
} from '../renderer/viewer-panels.js';

const PAGES = (count) => Array.from({ length: count }, (_, index) => ({
  name: `${index + 1}.jpg`,
  url: `lumina://local/${index + 1}.jpg`,
}));

describe('computeSpreadIndices', () => {
  it('空列表返回中性结果', () => {
    assert.deepEqual(computeSpreadIndices([], 0), {
      primaryIndex: 0,
      leftIndex: null,
      rightIndex: null,
      stepPrev: -1,
      stepNext: 0,
    });
    assert.deepEqual(computeSpreadIndices(null, 3), {
      primaryIndex: 0,
      leftIndex: null,
      rightIndex: null,
      stepPrev: -1,
      stepNext: 0,
    });
  });

  it('无封面 LTR：0-1、2-3 成对，并在首对/末对提供跨页导航', () => {
    const images = PAGES(6);
    assert.deepEqual(computeSpreadIndices(images, 0), {
      primaryIndex: 0,
      leftIndex: 0,
      rightIndex: 1,
      stepPrev: -1,
      stepNext: 2,
    });
    assert.deepEqual(computeSpreadIndices(images, 1), {
      primaryIndex: 1,
      leftIndex: 0,
      rightIndex: 1,
      stepPrev: -1,
      stepNext: 2,
    });
    assert.deepEqual(computeSpreadIndices(images, 2), {
      primaryIndex: 2,
      leftIndex: 2,
      rightIndex: 3,
      stepPrev: 1,
      stepNext: 4,
    });
    assert.deepEqual(computeSpreadIndices(images, 5), {
      primaryIndex: 5,
      leftIndex: 4,
      rightIndex: 5,
      stepPrev: 3,
      stepNext: 6,
    });
  });

  it('RTL 将较早的一页放在右侧', () => {
    const images = PAGES(6);
    assert.deepEqual(computeSpreadIndices(images, 0, { direction: 'rtl' }), {
      primaryIndex: 0,
      leftIndex: 1,
      rightIndex: 0,
      stepPrev: -1,
      stepNext: 2,
    });
    assert.deepEqual(computeSpreadIndices(images, 1, { direction: 'rtl' }), {
      primaryIndex: 1,
      leftIndex: 1,
      rightIndex: 0,
      stepPrev: -1,
      stepNext: 2,
    });
    assert.deepEqual(computeSpreadIndices(images, 5, { direction: 'rtl' }), {
      primaryIndex: 5,
      leftIndex: 5,
      rightIndex: 4,
      stepPrev: 3,
      stepNext: 6,
    });
  });

  it('封面单页：封面单独居中，之后 1-2、3-4 成对', () => {
    const images = PAGES(6);
    assert.deepEqual(computeSpreadIndices(images, 0, { coverSingle: true }), {
      primaryIndex: 0,
      leftIndex: null,
      rightIndex: 0,
      stepPrev: -1,
      stepNext: 1,
    });
    assert.deepEqual(computeSpreadIndices(images, 1, { coverSingle: true }), {
      primaryIndex: 1,
      leftIndex: 1,
      rightIndex: 2,
      stepPrev: 0,
      stepNext: 3,
    });
    assert.deepEqual(computeSpreadIndices(images, 2, { coverSingle: true }), {
      primaryIndex: 2,
      leftIndex: 1,
      rightIndex: 2,
      stepPrev: 0,
      stepNext: 3,
    });
    // 偶数页的最后一页没有搭档，保持单页。
    assert.deepEqual(computeSpreadIndices(images, 5, { coverSingle: true }), {
      primaryIndex: 5,
      leftIndex: null,
      rightIndex: 5,
      stepPrev: 4,
      stepNext: 6,
    });
  });

  it('封面单页 + RTL 与奇数页最终跨页', () => {
    const images = PAGES(7);
    assert.deepEqual(computeSpreadIndices(images, 1, { coverSingle: true, direction: 'rtl' }), {
      primaryIndex: 1,
      leftIndex: 2,
      rightIndex: 1,
      stepPrev: 0,
      stepNext: 3,
    });
    assert.deepEqual(computeSpreadIndices(images, 6, { coverSingle: true, direction: 'rtl' }), {
      primaryIndex: 6,
      leftIndex: 6,
      rightIndex: 5,
      stepPrev: 4,
      stepNext: 7,
    });
  });

  it('无封面且总数为奇数时最后一页单页显示', () => {
    const images = PAGES(5);
    assert.deepEqual(computeSpreadIndices(images, 4), {
      primaryIndex: 4,
      leftIndex: null,
      rightIndex: 4,
      stepPrev: 3,
      stepNext: 5,
    });
  });

  it('对越界/非数值索引进行截断和夹取', () => {
    const images = PAGES(6);
    assert.equal(computeSpreadIndices(images, -10).primaryIndex, 0);
    assert.equal(computeSpreadIndices(images, 99).primaryIndex, 5);
    assert.equal(computeSpreadIndices(images, 3.9).primaryIndex, 3);
    assert.equal(computeSpreadIndices(images, '2').primaryIndex, 2);
    assert.equal(computeSpreadIndices(images, Number.NaN).primaryIndex, 0);
    assert.equal(computeSpreadIndices(images, Infinity).primaryIndex, 0);
    assert.equal(computeSpreadIndices(images, -Infinity).primaryIndex, 0);
  });
});

describe('pickRandomIndex', () => {
  it('空列表/单页/非法总数始终返回 0', () => {
    assert.equal(pickRandomIndex(0, 0), 0);
    assert.equal(pickRandomIndex(1, 0), 0);
    assert.equal(pickRandomIndex(-5, 0), 0);
    assert.equal(pickRandomIndex(Number.NaN, 0), 0);
    assert.equal(pickRandomIndex(1, 99, () => 0.9), 0);
  });

  it('在确定性随机源下不返回当前页且覆盖两端', () => {
    assert.equal(pickRandomIndex(5, 0, () => 0), 1);
    assert.equal(pickRandomIndex(5, 0, () => 0.999999), 4);
    assert.equal(pickRandomIndex(5, 2, () => 0.5), 3);
    assert.equal(pickRandomIndex(5, 4, () => 0.999999), 3);
    assert.equal(pickRandomIndex(2, 1, () => 0.999999), 0);
    assert.equal(pickRandomIndex(3, 1, () => 0.5), 2);
  });

  it('夹取越界 currentIndex 并清理非法随机值', () => {
    assert.equal(pickRandomIndex(4, -3, () => 0), 1);
    assert.equal(pickRandomIndex(4, 99, () => 0), 0);
    assert.equal(pickRandomIndex(4, 0, () => Number.NaN), 1);
    assert.equal(pickRandomIndex(4, 0, () => -1), 1);
    assert.equal(pickRandomIndex(4, 0, () => 42), 3);
  });

  it('对多个 current 与随机值都保持在范围内且不原地踏步', () => {
    const total = 9;
    for (let current = 0; current < total; current += 1) {
      for (const draw of [0, 0.1, 0.25, 0.5, 0.75, 0.99, 0.999999]) {
        const picked = pickRandomIndex(total, current, () => draw);
        assert.ok(Number.isInteger(picked));
        assert.ok(picked >= 0 && picked < total);
        assert.notEqual(picked, current);
      }
    }
  });
});

describe('pickRandomSpreadIndex', () => {
  it('空列表/单页返回 0', () => {
    assert.equal(pickRandomSpreadIndex([], 0), 0);
    assert.equal(pickRandomSpreadIndex(PAGES(1), 0), 0);
    assert.equal(pickRandomSpreadIndex(null, 0), 0);
  });

  it('无封面时只选择不同的跨页锚点', () => {
    const images = PAGES(6);
    assert.equal(pickRandomSpreadIndex(images, 0, {}, () => 0), 2);
    assert.equal(pickRandomSpreadIndex(images, 1, {}, () => 0.999999), 4);
    assert.equal(pickRandomSpreadIndex(images, 5, {}, () => 0.999999), 2);
    assert.equal(pickRandomSpreadIndex(images, 2, {}, () => 0.5), 4);
  });

  it('封面单页模式下不会选中封面所在跨页', () => {
    const images = PAGES(6);
    assert.equal(pickRandomSpreadIndex(images, 2, { coverSingle: true }, () => 0), 0);
    assert.equal(pickRandomSpreadIndex(images, 2, { coverSingle: true }, () => 0.5), 3);
    assert.equal(pickRandomSpreadIndex(images, 2, { coverSingle: true }, () => 0.999999), 5);
    assert.equal(pickRandomSpreadIndex(images, 0, { coverSingle: true }, () => 0.999999), 5);
  });

  it('RTL 模式同样排除当前跨页并返回可见锚点', () => {
    const images = PAGES(6);
    const picked = pickRandomSpreadIndex(images, 2, { direction: 'rtl' }, () => 0);
    assert.equal(picked, 1);
    assert.notEqual(picked, 3);
  });

  it('只有唯一跨页时返回该锚点', () => {
    assert.equal(pickRandomSpreadIndex(PAGES(2), 1, {}, () => 0.5), 0);
    assert.equal(pickRandomSpreadIndex(PAGES(2), 0, { coverSingle: true }, () => 0.5), 1);
  });
});

describe('formatBytes', () => {
  it('按二进制单位格式化并处理小数/整数规则', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1), '1 B');
    assert.equal(formatBytes(1023), '1023 B');
    assert.equal(formatBytes(1024), '1.0 KB');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(99 * 1024), '99.0 KB');
    assert.equal(formatBytes(100 * 1024), '100 KB');
    assert.equal(formatBytes(1024 ** 2), '1.0 MB');
    assert.equal(formatBytes(5.5 * 1024 ** 3), '5.5 GB');
    assert.equal(formatBytes('2048'), '2.0 KB');
    assert.equal(formatBytes(null), '0 B');
  });

  it('非法或负数返回占位符', () => {
    assert.equal(formatBytes(-1), '—');
    assert.equal(formatBytes(Number.NaN), '—');
    assert.equal(formatBytes(Infinity), '—');
    assert.equal(formatBytes(-Infinity), '—');
    assert.equal(formatBytes(undefined), '—');
    assert.equal(formatBytes('not-a-number'), '—');
  });
});

describe('formatDate', () => {
  it('使用本地时间输出 YYYY-MM-DD HH:mm:ss 并补零', () => {
    const value = new Date(2024, 0, 2, 3, 4, 5).getTime();
    assert.equal(formatDate(value), '2024-01-02 03:04:05');

    const later = new Date(2025, 10, 12, 23, 59, 1).getTime();
    assert.equal(formatDate(later), '2025-11-12 23:59:01');
  });

  it('epoch 是有效时间，非法输入返回占位符', () => {
    assert.match(formatDate(0), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(formatDate(Number.NaN), '—');
    assert.equal(formatDate(undefined), '—');
    assert.equal(formatDate('not-a-date'), '—');
    assert.equal(formatDate({}), '—');
  });
});
