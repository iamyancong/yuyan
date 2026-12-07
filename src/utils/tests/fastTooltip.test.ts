import assert from 'node:assert/strict';
import test from 'node:test';
import { computeFastTipPosition, normalizeFastTipPayload } from '../fastTooltip.ts';

test('normalizeFastTipPayload：空值与纯空白字符串返回 null，不激活提示', () => {
  assert.equal(normalizeFastTipPayload(undefined), null);
  assert.equal(normalizeFastTipPayload(null), null);
  assert.equal(normalizeFastTipPayload(false), null);
  assert.equal(normalizeFastTipPayload(''), null);
  assert.equal(normalizeFastTipPayload('   '), null);
  assert.equal(normalizeFastTipPayload({ title: '  ', subtitle: '' }), null);
});

test('normalizeFastTipPayload：字符串与完整配置正确归一化', () => {
  assert.deepEqual(normalizeFastTipPayload(' 发布记录 '), {
    title: '发布记录',
    placement: 'top',
    maxWidth: 360,
    preLine: false,
  });

  assert.deepEqual(
    normalizeFastTipPayload({
      title: '失败原因',
      subtitle: 'git@example.com:demo/app.git',
      placement: 'topLeft',
      maxWidth: 520,
      preLine: true,
    }),
    {
      title: '失败原因',
      subtitle: 'git@example.com:demo/app.git',
      placement: 'topLeft',
      maxWidth: 520,
      preLine: true,
    }
  );
});

test('computeFastTipPosition：顶部空间不足时自动翻转至下方并夹紧左右边界', () => {
  const pos = computeFastTipPosition(
    { left: 4, top: 10, right: 84, bottom: 30, width: 80, height: 20 },
    { width: 200, height: 40 },
    { width: 800, height: 600 },
    'top'
  );
  assert.equal(pos.placement, 'bottom');
  assert.equal(pos.x, 8);
  assert.equal(pos.y, 38);
});

test('computeFastTipPosition：正常顶部居中与 topLeft 左对齐定位', () => {
  const topPos = computeFastTipPosition(
    { left: 200, top: 200, right: 300, bottom: 224, width: 100, height: 24 },
    { width: 120, height: 32 },
    { width: 1000, height: 800 },
    'top'
  );
  assert.deepEqual(topPos, { x: 190, y: 160, placement: 'top' });

  const topLeftPos = computeFastTipPosition(
    { left: 200, top: 200, right: 300, bottom: 224, width: 100, height: 24 },
    { width: 120, height: 32 },
    { width: 1000, height: 800 },
    'topLeft'
  );
  assert.deepEqual(topLeftPos, { x: 200, y: 160, placement: 'topLeft' });
});
