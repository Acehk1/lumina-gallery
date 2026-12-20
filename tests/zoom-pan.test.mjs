import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeRotation, orientedImageSize } from '../renderer/zoom-pan.js';

describe('normalizeRotation', () => {
  it('保留四个合法朝向', () => {
    assert.equal(normalizeRotation(0), 0);
    assert.equal(normalizeRotation(90), 90);
    assert.equal(normalizeRotation(180), 180);
    assert.equal(normalizeRotation(270), 270);
  });

  it('整圈角度归一化到 0', () => {
    assert.equal(normalizeRotation(360), 0);
    assert.equal(normalizeRotation(720), 0);
    assert.equal(normalizeRotation(-360), 0);
    assert.equal(normalizeRotation(1080), 0);
  });

  it('多圈与负角度归一化到最近的 90 度', () => {
    assert.equal(normalizeRotation(450), 90);
    assert.equal(normalizeRotation(540), 180);
    assert.equal(normalizeRotation(630), 270);
    assert.equal(normalizeRotation(-90), 270);
    assert.equal(normalizeRotation(-180), 180);
    assert.equal(normalizeRotation(-270), 90);
    assert.equal(normalizeRotation(-450), 270);
  });

  it('任意角度按四舍五入吸附到 90 度', () => {
    assert.equal(normalizeRotation(44), 0);
    assert.equal(normalizeRotation(45), 90);
    assert.equal(normalizeRotation(46), 90);
    assert.equal(normalizeRotation(134), 90);
    assert.equal(normalizeRotation(135), 180);
    assert.equal(normalizeRotation(224), 180);
    assert.equal(normalizeRotation(225), 270);
    assert.equal(normalizeRotation(314), 270);
    assert.equal(normalizeRotation(315), 0);
    assert.equal(normalizeRotation(359), 0);
    assert.equal(normalizeRotation(271), 270);
  });

  it('数值字符串可用，非法/非有限值回退到 0', () => {
    assert.equal(normalizeRotation('90'), 90);
    assert.equal(normalizeRotation('-90'), 270);
    assert.equal(normalizeRotation(null), 0);
    assert.equal(normalizeRotation(undefined), 0);
    assert.equal(normalizeRotation(Number.NaN), 0);
    assert.equal(normalizeRotation(Infinity), 0);
    assert.equal(normalizeRotation(-Infinity), 0);
    assert.equal(normalizeRotation('not-a-number'), 0);
    assert.equal(normalizeRotation({}), 0);
  });
});

describe('orientedImageSize', () => {
  it('0/180 度保持原始宽高', () => {
    assert.deepEqual(orientedImageSize(800, 600, 0), { width: 800, height: 600 });
    assert.deepEqual(orientedImageSize(800, 600, 180), { width: 800, height: 600 });
    assert.deepEqual(orientedImageSize(800, 600, 360), { width: 800, height: 600 });
    assert.deepEqual(orientedImageSize(800, 600), { width: 800, height: 600 });
  });

  it('90/270 度交换宽高', () => {
    assert.deepEqual(orientedImageSize(800, 600, 90), { width: 600, height: 800 });
    assert.deepEqual(orientedImageSize(800, 600, 270), { width: 600, height: 800 });
    assert.deepEqual(orientedImageSize(800, 600, -90), { width: 600, height: 800 });
    assert.deepEqual(orientedImageSize(800, 600, 450), { width: 600, height: 800 });
  });

  it('零尺寸与缺失尺寸安全归零', () => {
    assert.deepEqual(orientedImageSize(0, 0, 90), { width: 0, height: 0 });
    assert.deepEqual(orientedImageSize(0, 600, 0), { width: 0, height: 600 });
    assert.deepEqual(orientedImageSize(800, 0, 90), { width: 0, height: 800 });
    assert.deepEqual(orientedImageSize(undefined, undefined, 90), { width: 0, height: 0 });
    assert.deepEqual(orientedImageSize(null, null, 90), { width: 0, height: 0 });
    assert.deepEqual(orientedImageSize(Number.NaN, Number.NaN, 90), { width: 0, height: 0 });
  });

  it('数值字符串被转换为数字', () => {
    assert.deepEqual(orientedImageSize('800', '600', '90'), { width: 600, height: 800 });
    assert.deepEqual(orientedImageSize('0', '0', 180), { width: 0, height: 0 });
  });

  it('非法旋转角度按 0 度处理', () => {
    assert.deepEqual(orientedImageSize(800, 600, Number.NaN), { width: 800, height: 600 });
    assert.deepEqual(orientedImageSize(800, 600, 'not-a-number'), { width: 800, height: 600 });
    assert.deepEqual(orientedImageSize(800, 600, null), { width: 800, height: 600 });
    assert.deepEqual(orientedImageSize(800, 600, undefined), { width: 800, height: 600 });
  });
});
