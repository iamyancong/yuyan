import assert from 'node:assert/strict';
import test from 'node:test';
import { getSiteReadinessStatus } from '../../DeployTargetSiteSummaryCell/constant.ts';
import {
  buildTargetRowMetaMap,
  TARGET_TABLE_VIRTUAL_X_CONFIG,
  TARGET_TABLE_VIRTUAL_Y_CONFIG,
} from '../targetTablePolicy.ts';

test('部署目标表格滚动策略：关闭 X 轴虚拟滚动，Y 轴使用原生 scroll 模式并保留缓冲区', () => {
  assert.equal(TARGET_TABLE_VIRTUAL_X_CONFIG.enabled, false);
  assert.equal(TARGET_TABLE_VIRTUAL_Y_CONFIG.enabled, true);
  assert.equal(TARGET_TABLE_VIRTUAL_Y_CONFIG.mode, 'scroll', '必须使用 scroll 模式，防止 WKWebView 滚轮劫持吞位移');
  assert.ok(TARGET_TABLE_VIRTUAL_Y_CONFIG.gt >= 50);
  assert.ok(TARGET_TABLE_VIRTUAL_Y_CONFIG.oSize >= 8);
});

test('buildTargetRowMetaMap：每行仅计算一次站点摘要并复用稳定 actionScope 引用', () => {
  const targets = [
    {
      id: 101,
      defaultBranch: 'dev-guoshou',
      nginxInstanceId: 3,
      nginxInstanceName: '已有 Nginx',
      nginxInstanceType: 'external',
      nginxSiteManaged: false,
      nginxServerName: '_',
      deployRoot: '/home/app/frontend/html/rbc-filing',
      listenPort: 8050,
      visitUrl: 'http://192.168.165.13:8050',
    },
    {
      id: 102,
      defaultBranch: '',
      nginxInstanceId: 0,
      deployRoot: '/home/app/frontend/html/app2',
    },
  ] as any[];

  let siteMetaCalls = 0;
  const metaMap = buildTargetRowMetaMap(targets, (target) => {
    siteMetaCalls += 1;
    return getSiteReadinessStatus(target);
  });

  assert.equal(siteMetaCalls, 2, '每行应只计算一次站点摘要');

  const meta1 = metaMap.get(101);
  assert.ok(meta1);
  assert.equal(meta1.branchTip, 'dev-guoshou');
  assert.equal(meta1.routeTip, '/home/app/frontend/html/rbc-filing:8050');
  assert.match(meta1.instancePillTip, /关联实例：已有 Nginx \(已有\) · 端口 :8050/);
  assert.equal(meta1.actionScope.row, targets[0]);
  assert.equal(meta1.actionScope, metaMap.get(101)?.actionScope);

  const meta2 = metaMap.get(102);
  assert.ok(meta2);
  assert.equal(meta2.branchTip, '-');
  assert.equal(meta2.routeTip, '/home/app/frontend/html/app2');
  assert.equal(meta2.instancePillTip, '');
});
