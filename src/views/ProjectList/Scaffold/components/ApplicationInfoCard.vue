<script setup lang="ts">
import { computed } from 'vue';
import type { CreateMicroAppPayload, ScaffoldTemplateOption } from '@/api/scaffold';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createTwoLineSelectOption,
} from '@/utils/selectOptions';
import { SCAFFOLD_TIPS } from '../constant';

/** 应用信息卡片属性。 */
interface ApplicationInfoCardProps {
  form: CreateMicroAppPayload & { gitlabToken: string };
  templateOptions: ScaffoldTemplateOption[];
  selectedTemplate: ScaffoldTemplateOption;
}

const props = defineProps<ApplicationInfoCardProps>();

const emit = defineEmits<{
  (e: 'template-change', templateId: string): void;
  (e: 'active-rule-input'): void;
}>();

const formattedTemplateOptions = computed(() => [
  ...props.templateOptions.map((item) =>
    createTwoLineSelectOption({
      value: item.id,
      title: item.badge ? `${item.label} · ${item.badge}` : item.label,
      description: item.description,
      disabled: item.disabled,
    })
  ),
  createTwoLineSelectOption({
    value: 'other',
    title: '其他框架微应用',
    description: '暂未开放，敬请期待更多技术栈模板',
    disabled: true,
  }),
]);

const isKeelV4 = computed(() => props.selectedTemplate?.id === 'keel-vue3-v4');

const handleTemplateSelectChange = (val: unknown) => {
  const id = String(val || '').trim();
  if (id) emit('template-change', id);
};
</script>

<template>
  <a-card
    class="section-card"
    title="应用信息"
    :head-style="{ background: 'transparent' }"
    :body-style="{ background: 'transparent' }"
  >
    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item name="templateId" label="技术栈模板" :tooltip="SCAFFOLD_TIPS.framework">
          <a-select
            :value="form.templateId"
            :options="formattedTemplateOptions"
            option-label-prop="title"
            :class="YUYAN_SELECT_CLASS"
            :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
            :list-item-height="56"
            @change="handleTemplateSelectChange"
          />
        </a-form-item>
      </a-col>
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item name="appName" label="微应用英文名称" required :tooltip="SCAFFOLD_TIPS.appName">
          <a-input
            v-model:value="form.appName"
            :placeholder="isKeelV4 ? '如: order-center' : '如: yss-datamiddle-data-service'"
          />
        </a-form-item>
      </a-col>
    </a-row>

    <div v-if="isKeelV4" class="template-capability-banner">
      <div class="template-capability-banner__meta">
        <a-tag color="processing" class="template-capability-tag">Keel UI v4</a-tag>
        <span>
          本地开发要求 <strong>Node {{ selectedTemplate.recommendedNode }}</strong> 与
          <strong>pnpm {{ selectedTemplate.recommendedPnpm }}</strong>（已内置 <code>.nvmrc</code>，创建后自动去模板化并写入最新 AI Skills）
        </span>
      </div>
      <div class="template-capability-banner__switch">
        <a-tooltip :title="SCAFFOLD_TIPS.clean">
          <span class="template-switch-label">纯净骨架</span>
        </a-tooltip>
        <a-switch v-model:checked="form.clean" size="small" />
      </div>
    </div>

    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item name="appNameZh" label="微应用中文名称" required :tooltip="SCAFFOLD_TIPS.appNameZh">
          <a-input v-model:value="form.appNameZh" placeholder="如: 新一代数据服务管理系统" />
        </a-form-item>
      </a-col>
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item label="项目描述" :tooltip="SCAFFOLD_TIPS.description">
          <a-textarea v-model:value="form.description" placeholder="项目描述信息（可选）" :rows="2" />
        </a-form-item>
      </a-col>
    </a-row>
    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item label="端口" :tooltip="SCAFFOLD_TIPS.port">
          <a-input-number v-model:value="form.port" :min="1" :max="65535" style="width: 100%" />
        </a-form-item>
      </a-col>
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item name="activeRule" label="激活路由前缀" :tooltip="SCAFFOLD_TIPS.activeRule">
          <a-input
            v-model:value="form.activeRule"
            placeholder="如: /dataService（以 / 开头，且仅一段路径；允许驼峰或短横线）"
            @input="emit('active-rule-input')"
          />
        </a-form-item>
      </a-col>
    </a-row>
    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item label="接口 Base" :tooltip="SCAFFOLD_TIPS.apiBase">
          <a-input v-model:value="form.apiBase" placeholder="如: /api" />
        </a-form-item>
      </a-col>
      <a-col :xs="24" :sm="24" :md="12" :lg="12" :xl="12" :xxl="12">
        <a-form-item label="代理目标" :tooltip="SCAFFOLD_TIPS.proxyTarget">
          <a-input v-model:value="form.proxyTarget" placeholder="如: http://127.0.0.1:3000" />
        </a-form-item>
      </a-col>
    </a-row>
    <a-row :gutter="[16, 16]">
      <a-col :span="24">
        <a-form-item name="openapiUrl" label="OpenAPI 契约地址（可选）" :tooltip="SCAFFOLD_TIPS.openapiUrl">
          <a-input
            v-model:value="form.openapiUrl"
            placeholder="如: http://127.0.0.1:8080/v3/api-docs（填写后自动下载并初始化 Orval 接口模块）"
          />
        </a-form-item>
      </a-col>
    </a-row>
  </a-card>
</template>

<style scoped lang="less">
@import '../style.less';
</style>
