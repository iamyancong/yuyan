import test from 'node:test';
import assert from 'node:assert/strict';
import { contrastRatio, ensureReadableOnDark, parseHexColor, toHexColor } from '../themeContrast.ts';

test('contrastRatio：黑白 21:1，同色 1:1，非法值回退 1', () => {
  assert.equal(Math.round(contrastRatio('#ffffff', '#000000')), 21);
  assert.equal(contrastRatio('#722ED1', '#722ED1'), 1);
  assert.equal(contrastRatio('nope', '#000'), 1);
});

test('品牌紫 #722ED1 在暗色容器上不达标（这是暗色主题文字看不清的根因）', () => {
  assert.ok(contrastRatio('#722ED1', '#1f1f1f') < 3, `ratio=${contrastRatio('#722ED1', '#1f1f1f')}`);
});

test('ensureReadableOnDark：提亮后在所有暗色底上满足 AA 4.5:1，且保持色相', () => {
  for (const bg of ['#141414', '#1f1f1f', '#262626']) {
    const text = ensureReadableOnDark('#722ED1', bg, 4.8);
    assert.ok(contrastRatio(text, bg) >= 4.5, `${bg} -> ${text} ${contrastRatio(text, bg)}`);
  }
  const text = parseHexColor(ensureReadableOnDark('#722ED1', '#262626'))!;
  assert.ok(text.b > text.g && text.r > text.g, '仍是紫色系');
});

test('ensureReadableOnDark：已达标原样返回；任意主题色都能被调到可读；非法输入不抛错', () => {
  assert.equal(ensureReadableOnDark('#d3adf7', '#1f1f1f'), '#d3adf7');
  for (const c of ['#1677ff', '#722ED1', '#eb2f96', '#13c2c2', '#000000', '#0a0a8a']) {
    const text = ensureReadableOnDark(c, '#262626', 4.8);
    assert.ok(contrastRatio(text, '#262626') >= 4.5, `${c} -> ${text}`);
  }
  assert.equal(ensureReadableOnDark('bad', '#1f1f1f'), 'bad');
  assert.equal(toHexColor({ r: 300, g: -4, b: 15.6 }), '#ff0010');
});
