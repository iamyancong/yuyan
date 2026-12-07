<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  AppstoreOutlined,
  CloseOutlined,
  CloudServerOutlined,
  DownOutlined,
  EyeInvisibleOutlined,
  FilterOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons-vue';
import { PIPELINE_ASSET_DRAG_MIME } from '../../constant';
import { buildAssetDockGroups } from '../../hooks/pipelineCanvasPolicy';
import type { AssetDockGroup, AssetDockGroupBy, ServerPortalAsset, ServerScopeAsset } from '../../types';

defineOptions({ name: 'PipelineAssetDock' });

const GROUP_BY_STORAGE_KEY = 'yuyan_pipeline_asset_dock_group_by';

const props = defineProps<{
  assets: ServerPortalAsset[];
  serverScopeAssets?: ServerScopeAsset[];
  loading?: boolean;
  usedAnchorTargetIds: Set<number>;
  usedServerIds?: Set<number>;
  canvasAnchorNames?: string[];
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'refreshAssets'): void;
  (e: 'quickAddBlank'): void;
  (e: 'quickAddServer', asset: ServerScopeAsset): void;
  (e: 'quickAddAsset', asset: ServerPortalAsset): void;
}>();

/** 读取持久化的资产分组偏好，默认整服一键拖入以贴合全服多微应用编排心智 */
const readStoredGroupBy = (): AssetDockGroupBy => {
  try {
    const raw = window.localStorage.getItem(GROUP_BY_STORAGE_KEY);
    if (raw === 'project' || raw === 'server' || raw === 'wholeServer') return raw;
    return 'wholeServer';
  } catch {
    return 'wholeServer';
  }
};

const keyword = ref('');
const groupBy = ref<AssetDockGroupBy>(readStoredGroupBy());
const hideUsed = ref(false);
const showNestedMicroApps = ref(false);
const manualGroupExpand = ref<Map<string, boolean>>(new Map());

const setGroupBy = (mode: AssetDockGroupBy) => {
  if (groupBy.value === mode) return;
  groupBy.value = mode;
  manualGroupExpand.value = new Map();
  try {
    window.localStorage.setItem(GROUP_BY_STORAGE_KEY, mode);
  } catch {
    // 忽略受限环境下的本地存储异常
  }
};

/** 整服环境模式下过滤后的服务器资产列表 */
const filteredServerScopes = computed(() => {
  const list = props.serverScopeAssets || [];
  const kw = keyword.value.trim().toLowerCase();
  const usedServers = props.usedServerIds || new Set<number>();
  return list
    .map((asset) => ({
      asset,
      isUsed: usedServers.has(asset.serverId),
    }))
    .filter(({ asset, isUsed }) => {
      if (hideUsed.value && isUsed) return false;
      if (!kw) return true;
      const hay = [
        asset.serverName,
        asset.serverHost,
        asset.recommendedBaseRoot,
        ...asset.sampleAppNames,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(kw);
    });
});

const dockResult = computed(() =>
  buildAssetDockGroups(props.assets, {
    groupBy: groupBy.value === 'server' ? 'server' : 'project',
    keyword: keyword.value,
    usedAnchorTargetIds: props.usedAnchorTargetIds,
    canvasAnchorNames: props.canvasAnchorNames,
    hideUsed: hideUsed.value,
    showNestedMicroApps: showNestedMicroApps.value,
  })
);

// 当画布新增节点让某组新进入「当前链路」关联态时，清除其手动折叠态确保同门户其他环境立即可见
watch(
  () => dockResult.value.groups.filter((g) => g.isCanvasRelated).map((g) => g.key),
  (relatedKeys, prevKeys = []) => {
    const prevSet = new Set(prevKeys);
    let mutated = false;
    const nextMap = new Map(manualGroupExpand.value);
    for (const key of relatedKeys) {
      if (!prevSet.has(key) && nextMap.get(key) === false) {
        nextMap.delete(key);
        mutated = true;
      }
    }
    if (mutated) {
      manualGroupExpand.value = nextMap;
    }
  }
);

const hasFilterChips = computed(
  () =>
    dockResult.value.usedVisibleCount > 0 ||
    hideUsed.value ||
    dockResult.value.hiddenMicroAppCount > 0 ||
    showNestedMicroApps.value
);

/** 判断分组当前是否展开：搜索时全展开；画布同门户默认展开；分组 ≤ 5 时全展开，超出默认展开前 3 组 */
const isGroupExpanded = (group: AssetDockGroup, index: number): boolean => {
  if (keyword.value.trim()) return true;
  if (manualGroupExpand.value.has(group.key)) {
    return Boolean(manualGroupExpand.value.get(group.key));
  }
  if (group.isCanvasRelated) return true;
  if (dockResult.value.groups.length <= 5) return true;
  return index < 3;
};

const toggleGroup = (group: AssetDockGroup, index: number) => {
  if (keyword.value.trim()) return;
  const next = new Map(manualGroupExpand.value);
  next.set(group.key, !isGroupExpanded(group, index));
  manualGroupExpand.value = next;
};

/** 卡片主标题：按项目分组时突出服务器名避免重复截断；按服务器分组时突出项目/门户名 */
const resolveCardTitle = (asset: ServerPortalAsset) =>
  groupBy.value === 'project' ? asset.serverName : asset.anchorTargetName;

const resolveCardTitleTooltip = (asset: ServerPortalAsset) =>
  groupBy.value === 'project'
    ? asset.serverHost
      ? `${asset.serverName} (${asset.serverHost})`
      : asset.serverName
    : `${asset.anchorTargetName} · ${asset.serverName}`;

const resolveGroupBadge = (group: AssetDockGroup) => {
  if (group.usedCount > 0) {
    return `${group.usedCount}/${group.totalCount}`;
  }
  return groupBy.value === 'project' ? `${group.totalCount} 环境` : `${group.totalCount} 项`;
};

const resolveCardCountText = (asset: ServerPortalAsset) => {
  if (asset.microAppCount > 0) return `${asset.microAppCount} 微`;
  if (asset.isNestedMicroApp) return '微应用';
  return '独立';
};

const resetFilters = () => {
  keyword.value = '';
  hideUsed.value = false;
};

/** 发起资产拖拽，将 JSON 载荷写入 DataTransfer 供画布落点解析 */
const handleDragStart = (
  event: DragEvent,
  payload:
    | { kind: 'blank' }
    | { kind: 'server'; asset: ServerScopeAsset }
    | { kind: 'asset'; asset: ServerPortalAsset }
) => {
  if (!event.dataTransfer) return;
  event.dataTransfer.setData(PIPELINE_ASSET_DRAG_MIME, JSON.stringify(payload));
  event.dataTransfer.effectAllowed = 'copy';
};
</script>

<template>
  <aside class="c4d-asset-dock" @click.stop>
    <div class="c4d-asset-dock__head">
      <div class="c4d-asset-dock__title">
        <strong>门户资产库</strong>
        <span>拖入画布或点击添加</span>
      </div>
      <div class="c4d-dock-head-actions">
        <button
          type="button"
          class="c4d-ctrl-btn is-icon-only"
          :class="{ 'is-spinning': loading }"
          title="刷新服务器与门户目标"
          @click="emit('refreshAssets')"
        >
          <ReloadOutlined :spin="Boolean(loading)" />
        </button>
        <button
          type="button"
          class="c4d-ctrl-btn is-icon-only"
          title="收起资产栏（可在画布左侧边缘重新展开）"
          @click="emit('close')"
        >
          <CloseOutlined />
        </button>
      </div>
    </div>

    <div class="c4d-asset-dock__controls">
      <a-input
        v-model:value="keyword"
        size="small"
        placeholder="搜索项目、服务器或微应用"
        allow-clear
      >
        <template #prefix><SearchOutlined /></template>
      </a-input>

      <!-- 整服环境 / 按项目 / 按目标 分组切换 -->
      <div class="c4d-asset-segment" role="tablist" aria-label="资产分组维度">
        <button
          type="button"
          role="tab"
          class="c4d-asset-segment__btn"
          :class="{ 'is-active': groupBy === 'wholeServer' }"
          :aria-selected="groupBy === 'wholeServer'"
          @click="setGroupBy('wholeServer')"
        >
          <CloudServerOutlined />
          <span>整服环境</span>
        </button>
        <button
          type="button"
          role="tab"
          class="c4d-asset-segment__btn"
          :class="{ 'is-active': groupBy === 'project' }"
          :aria-selected="groupBy === 'project'"
          @click="setGroupBy('project')"
        >
          <AppstoreOutlined />
          <span>按门户</span>
        </button>
        <button
          type="button"
          role="tab"
          class="c4d-asset-segment__btn"
          :class="{ 'is-active': groupBy === 'server' }"
          :aria-selected="groupBy === 'server'"
          @click="setGroupBy('server')"
        >
          <span>按目标</span>
        </button>
      </div>

      <!-- 轻量过滤胶囊：隐藏已入画布 / 含子微应用 -->
      <div v-if="groupBy !== 'wholeServer' && hasFilterChips" class="c4d-asset-filters">
        <button
          v-if="dockResult.usedVisibleCount > 0 || hideUsed"
          type="button"
          class="c4d-asset-filter-chip"
          :class="{ 'is-active': hideUsed }"
          title="隐藏已在当前画布中的环境节点"
          @click="hideUsed = !hideUsed"
        >
          <EyeInvisibleOutlined />
          <span>隐藏已入</span>
          <em>{{ dockResult.usedVisibleCount }}</em>
        </button>
        <button
          v-if="dockResult.hiddenMicroAppCount > 0 || showNestedMicroApps"
          type="button"
          class="c4d-asset-filter-chip"
          :class="{ 'is-active': showNestedMicroApps }"
          title="默认自动折叠已归属主应用的子微应用；开启后可全部平铺查看"
          @click="showNestedMicroApps = !showNestedMicroApps"
        >
          <FilterOutlined />
          <span>含微应用</span>
          <em>{{ dockResult.hiddenMicroAppCount }}</em>
        </button>
      </div>
    </div>

    <div class="c4d-asset-dock__list">
      <!-- 空白自定义环境节点 -->
      <div
        class="c4d-asset-card is-blank"
        draggable="true"
        title="拖拽至画布或点击快速添加空白环境节点"
        @dragstart="handleDragStart($event, { kind: 'blank' })"
        @click="emit('quickAddBlank')"
      >
        <div class="c4d-asset-card__top">
          <span class="c4d-asset-card__name"><PlusOutlined style="margin-right: 4px" />空白环境节点</span>
          <a-tag :bordered="false" color="purple" style="margin-right: 0; font-size: 10px">自定义</a-tag>
        </div>
        <div class="c4d-asset-card__sub">拖入后在右侧指定服务器与锚点</div>
      </div>

      <!-- 整服环境快捷拖入列表（推荐：拖入即自动合并该服务器全部前端与微应用） -->
      <template v-if="groupBy === 'wholeServer'">
        <div
          v-for="item in filteredServerScopes"
          :key="item.asset.key"
          class="c4d-asset-card"
          :class="{ 'is-used': item.isUsed }"
          :draggable="!item.isUsed"
          :title="
            item.isUsed
              ? '该服务器已在当前编排链路中'
              : '拖拽至画布或点击直接添加该整服环境节点（自动合并全服前端应用）'
          "
          @dragstart="!item.isUsed && handleDragStart($event, { kind: 'server', asset: item.asset })"
          @click="!item.isUsed && emit('quickAddServer', item.asset)"
        >
          <div class="c4d-asset-card__top">
            <span class="c4d-asset-card__name" :title="`${item.asset.serverName} (${item.asset.serverHost})`">
              {{ item.asset.serverName }}
            </span>
            <a-tag v-if="item.isUsed" :bordered="false" style="margin-right: 0; font-size: 10px">
              已在画布
            </a-tag>
            <a-tag v-else :bordered="false" color="processing" style="margin-right: 0; font-size: 10px">
              整服前端
            </a-tag>
          </div>
          <div
            v-if="item.asset.sampleAppNames.length > 0"
            class="c4d-asset-card__sub"
            :title="item.asset.sampleAppNames.join('、')"
          >
            含：{{ item.asset.sampleAppNames.slice(0, 2).join('、')
            }}<template v-if="item.asset.frontendTargetCount > 2"> 等 {{ item.asset.frontendTargetCount }} 个</template>
          </div>
          <div v-else class="c4d-asset-card__sub">暂无目标（下游首次同步自动派生）</div>
          <div class="c4d-asset-card__meta">
            <code :title="item.asset.recommendedBaseRoot || '按同仓库自动匹配'">
              {{ item.asset.recommendedBaseRoot || '待设基准目录' }}
            </code>
            <span>{{ item.asset.frontendTargetCount }} 应用</span>
          </div>
        </div>

        <div v-if="filteredServerScopes.length === 0" class="c4d-asset-empty">
          <span>未匹配到相关服务器</span>
          <a-button type="link" size="small" @click="resetFilters">清空筛选</a-button>
        </div>
      </template>

      <!-- 折叠分组列表（按门户 / 按目标） -->
      <template v-else>
      <section
        v-for="(group, gIndex) in dockResult.groups"
        :key="group.key"
        class="c4d-asset-group"
        :class="{ 'is-canvas-related': group.isCanvasRelated }"
      >
        <button
          type="button"
          class="c4d-asset-group__head"
          :class="{ 'is-collapsed': !isGroupExpanded(group, gIndex) }"
          :title="group.subtitle ? `${group.title} (${group.subtitle})` : group.title"
          @click="toggleGroup(group, gIndex)"
        >
          <DownOutlined class="c4d-asset-group__caret" />
          <span class="c4d-asset-group__title">{{ group.title }}</span>
          <span v-if="group.isCanvasRelated" class="c4d-asset-group__pin">同门户</span>
          <span
            class="c4d-asset-group__count"
            :title="group.usedCount > 0 ? `共 ${group.totalCount} 项，其中 ${group.usedCount} 项已在画布` : undefined"
          >
            {{ resolveGroupBadge(group) }}
          </span>
        </button>

        <div v-show="isGroupExpanded(group, gIndex)" class="c4d-asset-group__body">
          <div
            v-for="item in group.items"
            :key="item.asset.key"
            class="c4d-asset-card"
            :class="{
              'is-used': item.isUsed,
              'is-micro': item.asset.isNestedMicroApp && !item.isUsed,
            }"
            :draggable="!item.isUsed"
            :title="
              item.isUsed
                ? '该门户锚点已在当前链路中'
                : '拖拽至画布或点击直接添加该环境节点'
            "
            @dragstart="!item.isUsed && handleDragStart($event, { kind: 'asset', asset: item.asset })"
            @click="!item.isUsed && emit('quickAddAsset', item.asset)"
          >
            <div class="c4d-asset-card__top">
              <span class="c4d-asset-card__name" :title="resolveCardTitleTooltip(item.asset)">
                {{ resolveCardTitle(item.asset) }}
              </span>
              <a-tag v-if="item.isUsed" :bordered="false" style="margin-right: 0; font-size: 10px">
                已在画布
              </a-tag>
              <a-tag
                v-else-if="item.asset.isNestedMicroApp"
                :bordered="false"
                color="warning"
                style="margin-right: 0; font-size: 10px"
              >
                微应用
              </a-tag>
              <a-tag
                v-else-if="item.asset.applicationKind === 'main'"
                :bordered="false"
                color="processing"
                style="margin-right: 0; font-size: 10px"
              >
                主应用
              </a-tag>
            </div>

            <div
              v-if="item.matchedMicroAppNames.length > 0"
              class="c4d-asset-card__match"
              :title="`命中下属微应用：${item.matchedMicroAppNames.join('、')}`"
            >
              含微应用：{{ item.matchedMicroAppNames.slice(0, 2).join('、')
              }}<template v-if="item.matchedMicroAppNames.length > 2"> 等{{ item.matchedMicroAppNames.length }}项</template>
            </div>
            <div
              v-else-if="item.asset.isNestedMicroApp && item.asset.parentAnchorTargetName"
              class="c4d-asset-card__sub"
              :title="`归属于门户主应用：${item.asset.parentAnchorTargetName}`"
            >
              归属：{{ item.asset.parentAnchorTargetName }}
            </div>

            <div class="c4d-asset-card__meta">
              <code :title="item.asset.anchorDeployRoot">{{ item.asset.anchorDeployRoot }}</code>
              <span>{{ resolveCardCountText(item.asset) }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- 空态与一键恢复引导 -->
      <div v-if="dockResult.groups.length === 0" class="c4d-asset-empty">
        <template v-if="assets.length === 0">
          <span>暂无已加载的门户目标</span>
          <a-button type="link" size="small" :loading="loading" @click="emit('refreshAssets')">
            重新拉取服务器与目标
          </a-button>
        </template>
        <template v-else-if="hideUsed && !keyword.trim()">
          <span>当前门户均已加入画布</span>
          <a-button type="link" size="small" @click="hideUsed = false">显示已入画布项</a-button>
        </template>
        <template v-else>
          <span>未匹配到相关门户目标</span>
          <div class="c4d-asset-empty__actions">
            <a-button
              v-if="!showNestedMicroApps && dockResult.hiddenMicroAppCount > 0"
              type="link"
              size="small"
              @click="showNestedMicroApps = true"
            >
              展开 {{ dockResult.hiddenMicroAppCount }} 个子微应用查找
            </a-button>
            <a-button type="link" size="small" @click="resetFilters">清空筛选</a-button>
          </div>
        </template>
      </div>
      </template>
    </div>
  </aside>
</template>
