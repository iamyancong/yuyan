import assert from 'node:assert/strict';
import test from 'node:test';
import { VxeUI } from 'vxe-pc-ui';
import { YSS_VXE_TABLE_SCROLL_CONFIG } from '../useYssVxeUI.ts';

test('全局 VxeTable 滚动配置默认启用原生 scroll 模式并隔离滚动穿透', () => {
  assert.equal(YSS_VXE_TABLE_SCROLL_CONFIG.virtualYConfig.mode, 'scroll');
  assert.equal(YSS_VXE_TABLE_SCROLL_CONFIG.scrollbarConfig.overscrollBehavior, 'contain');

  // 验证先写入全局配置、再合并 vxe-table 默认项后 mode: 'scroll' 依然被完整保留
  VxeUI.setConfig({ table: YSS_VXE_TABLE_SCROLL_CONFIG as any });
  VxeUI.setConfig({ table: { virtualYConfig: { gt: 100, preSize: 1, oSize: 0 } } as any });
  const merged = (VxeUI.getConfig() as any).table;
  assert.equal(merged?.virtualYConfig?.mode, 'scroll');
  assert.equal(merged?.scrollbarConfig?.overscrollBehavior, 'contain');
});
