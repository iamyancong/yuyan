<script setup lang="ts">
import { computed } from 'vue';
import { vFastTip } from '@/utils/fastTooltip';
import { getServerSubtitle, getServerTitle } from './constant';

defineOptions({ name: 'DeployServerCell' });

/** 服务器单元格属性 */
interface DeployServerCellProps {
  /** 服务器名称 */
  serverName?: string | null;
  /** 服务器 IP / 域名 */
  serverHost?: string | null;
}

const props = defineProps<DeployServerCellProps>();

/** 服务器主标题 */
const serverTitle = computed(() => getServerTitle(props.serverName, props.serverHost));

/** 服务器副文本（IP / 主机地址） */
const serverSubtitle = computed(() => getServerSubtitle(props.serverName, props.serverHost));
</script>

<template>
  <div class="deploy-server-cell">
    <span v-fast-tip="serverTitle" class="deploy-server-cell__name">{{ serverTitle }}</span>
    <span v-if="serverSubtitle" v-fast-tip="serverSubtitle" class="deploy-server-cell__host">{{ serverSubtitle }}</span>
  </div>
</template>

<style scoped lang="less">
@import './style.less';
</style>
