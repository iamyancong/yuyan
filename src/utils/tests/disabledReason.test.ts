import test from 'node:test';
import assert from 'node:assert/strict';
import { DISABLED_REASONS, NO_PERMISSION_REASON, firstDisabledReason } from '../disabledReason.ts';

test('按优先级返回第一个成立的原因：无权限 > 中心不可用 > 未勾选', () => {
  const resolve = (flags: { denied?: boolean; central?: boolean; empty?: boolean }) =>
    firstDisabledReason([
      { when: Boolean(flags.denied), reason: NO_PERMISSION_REASON },
      { when: Boolean(flags.central), reason: DISABLED_REASONS.centralUnavailable },
      { when: Boolean(flags.empty), reason: DISABLED_REASONS.noSelection },
    ]);
  assert.equal(resolve({ empty: true }), '请先勾选要同步的应用');
  assert.equal(resolve({ denied: true, empty: true }), '当前角色无权限');
  assert.equal(resolve({ central: true, empty: true }), DISABLED_REASONS.centralUnavailable);
  assert.equal(resolve({ denied: true, central: true, empty: true }), '当前角色无权限');
  assert.equal(resolve({}), '');
});

test('文案固定：没勾选 / 无权限 / 中心不可用', () => {
  assert.equal(NO_PERMISSION_REASON, '当前角色无权限');
  assert.equal(DISABLED_REASONS.noSelection, '请先勾选要同步的应用');
  assert.match(DISABLED_REASONS.centralUnavailable, /中心服务/);
});
