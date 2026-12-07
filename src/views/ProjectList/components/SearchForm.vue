<script setup lang="ts">
import { reactive, watch } from 'vue';
import { YButton } from '@yss-ui/components/lite';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons-vue';
import type { ProjectSearchParams } from '@/api/gitlab';
import {
  YUYAN_SELECT_CLASS,
  YUYAN_SELECT_DROPDOWN_CLASS,
  createTwoLineSelectOption,
} from '@/utils/selectOptions';
import { PROJECT_LIST_SCOPE_OPTIONS } from '../hooks/projectListQueryPolicy';

defineOptions({ name: 'ProjectSearchForm' });

/** showScope：是否展示「范围」（我参与的 / 我拥有的），仅 GitLab 仓库列表使用 */
const props = defineProps<{ modelValue: ProjectSearchParams; loading?: boolean; showScope?: boolean }>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: ProjectSearchParams): void;
  (e: 'submit'): void;
  (e: 'reset'): void;
  (e: 'refresh'): void;
}>();

const localForm = reactive<ProjectSearchParams>({ ...(props.modelValue || {}) });

watch(
  () => props.modelValue,
  (val) => {
    if (!val) return;
    Object.assign(localForm, val);
  },
  { deep: true }
);

const onSubmit = () => {
  emit('update:modelValue', { ...localForm });
  emit('submit');
};

const onReset = () => {
  emit('reset');
};

const onRefresh = () => emit('refresh');
const SCOPE_DESC_MAP: Record<string, string> = {
  membership: '包含当前账号加入的全部项目',
  owned: '仅展示当前账号创建或拥有的项目',
};

const scopeSelectOptions = PROJECT_LIST_SCOPE_OPTIONS.map((option) =>
  createTwoLineSelectOption({
    value: option.value,
    title: option.label,
    description: SCOPE_DESC_MAP[option.value] || '',
  })
);

const visibilitySelectOptions = [
  createTwoLineSelectOption({ value: 'public', title: '公开', description: 'public · 所有人可见' }),
  createTwoLineSelectOption({ value: 'internal', title: '内部', description: 'internal · 登录用户可见' }),
  createTwoLineSelectOption({ value: 'private', title: '私有', description: 'private · 仅项目成员可见' }),
];
</script>

<template>
  <div class="search-form">
    <a-form :model="localForm" layout="inline" @submit.prevent="onSubmit">
      <a-form-item label="项目名称">
        <a-input v-model:value="localForm.search" placeholder="搜索项目名称或描述" class="search-input" allow-clear />
      </a-form-item>

      <!-- <a-form-item label="项目ID">
        <a-input v-model:value="localForm.id" placeholder="项目ID" style="width: 120px"  />
      </a-form-item> -->

      <a-form-item v-if="props.showScope" label="范围">
        <a-select
          v-model:value="localForm.scope"
          :class="['scope-select', YUYAN_SELECT_CLASS]"
          :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
          :dropdown-match-select-width="false"
          :dropdown-style="{ minWidth: '220px' }"
          option-label-prop="title"
          :list-item-height="56"
          :options="scopeSelectOptions"
        />
      </a-form-item>

      <a-form-item label="可见性">
        <a-select
          v-model:value="localForm.visibility"
          placeholder="选择可见性"
          :class="['visibility-select', YUYAN_SELECT_CLASS]"
          :popup-class-name="YUYAN_SELECT_DROPDOWN_CLASS"
          :dropdown-match-select-width="false"
          :dropdown-style="{ minWidth: '210px' }"
          option-label-prop="title"
          :list-item-height="56"
          :options="visibilitySelectOptions"
          allow-clear
        />
      </a-form-item>

      <!-- <a-form-item label="创建者">
        <a-input v-model:value="(localForm as any).creator" placeholder="创建者用户名" style="width: 150px" allow-clear />
      </a-form-item> -->

      <a-form-item>
        <a-space>
          <YButton type="primary" html-type="submit" :loading="props.loading">
            <template #icon><SearchOutlined /></template>
            搜索
          </YButton>
          <YButton @click="onReset">重置</YButton>
          <YButton @click="onRefresh">
            <template #icon><ReloadOutlined /></template>
            刷新
          </YButton>
        </a-space>
      </a-form-item>
    </a-form>
  </div>
</template>

<style scoped lang="less">
@import './search-form.less';
</style>
