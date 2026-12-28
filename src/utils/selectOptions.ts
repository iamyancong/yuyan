import { h, type VNodeChild } from 'vue';
import type { DeployServer, DeployTarget } from '@/api/deploy';

/** 雨燕全局统一下拉浮层样式类名（复用既有类名保证历史页面零回归） */
export const YUYAN_SELECT_DROPDOWN_CLASS = 'project-select-dropdown';

/** 雨燕全局统一下拉框控件类名 */
export const YUYAN_SELECT_CLASS = 'project-select';

/** 双行下拉选项渲染元信息 */
export interface TwoLineSelectOptionMeta {
  /** 主标题（加粗展示，亦用于选中后的输入框回填文案） */
  title: string;
  /** 副标题（第二行灰色辅助说明，如 IP、路径、策略说明） */
  description?: string;
  /** 主标题右侧可选轻徽标（如 主应用 / 默认 / 推荐） */
  badge?: string;
}

/** 规范化的双行下拉选项结构 */
export interface TwoLineSelectOption<TValue = string | number> {
  value: TValue;
  label: VNodeChild;
  title: string;
  description?: string;
  searchKey: string;
  disabled?: boolean;
}

/** 创建双行下拉选项的入参 */
export interface CreateTwoLineSelectOptionInput<TValue = string | number> extends TwoLineSelectOptionMeta {
  value: TValue;
  searchKey?: string;
  disabled?: boolean;
}

/**
 * 渲染雨燕统一风格的双行下拉选项（主标题 + 灰色副标题，可选右侧轻徽标）。
 * @param meta 选项展示信息
 * @returns 选项 VNode
 */
export const renderTwoLineSelectOption = (meta: TwoLineSelectOptionMeta): VNodeChild => {
  const title = String(meta.title || '').trim();
  const description = String(meta.description || '').trim();
  const badge = String(meta.badge || '').trim();

  const headerNode = badge
    ? h('div', { class: 'project-select-option__head' }, [
        h('span', { class: 'project-select-option__title', title }, title),
        h('span', { class: 'project-select-option__badge' }, badge),
      ])
    : h('div', { class: 'project-select-option__title', title }, title);

  return h(
    'div',
    {
      class: ['project-select-option', description ? 'is-two-line' : 'is-single-line'],
    },
    [
      headerNode,
      description
        ? h('div', { class: 'project-select-option__description', title: description }, description)
        : null,
    ]
  );
};

/**
 * 构造符合雨燕统一双行规范的 AntDV Select 选项对象。
 * 配合 `option-label-prop="title"` 与 `option-filter-prop="searchKey"` 使用，
 * 实现下拉列表双行清晰展示、选中后仅回填干净主标题、搜索同时匹配主副信息。
 * @param input 选项配置
 * @returns 规范下拉选项
 */
export function createTwoLineSelectOption<TValue = string | number>(
  input: CreateTwoLineSelectOptionInput<TValue>
): TwoLineSelectOption<TValue> {
  const title = String(input.title || '').trim();
  const description = String(input.description || '').trim();
  const badge = String(input.badge || '').trim();
  const searchKey = String(input.searchKey || [title, description, badge].filter(Boolean).join(' ')).trim();

  return {
    value: input.value,
    title,
    description: description || undefined,
    searchKey,
    disabled: input.disabled,
    label: renderTwoLineSelectOption({ title, description, badge }),
  };
}

/**
 * 批量构造部署服务器双行下拉选项（主标题为服务器名，副标题为 IP 或 IP:端口）。
 * @param servers 服务器列表
 * @param options 格式化配置
 * @returns 服务器下拉选项列表
 */
export function createServerSelectOptions(
  servers: DeployServer[],
  options: { includePort?: boolean } = {}
): TwoLineSelectOption<number>[] {
  const { includePort = false } = options;
  return (servers || []).map((server) => {
    const hostText = server.host
      ? includePort
        ? `${server.host}:${server.port || 22}`
        : server.host
      : '';
    return createTwoLineSelectOption({
      value: server.id,
      title: server.name || `服务器 #${server.id}`,
      description: hostText,
      searchKey: [server.name, server.host, server.port, server.id].filter(Boolean).join(' '),
    });
  });
}

/**
 * 批量构造门户主应用锚点双行下拉选项（主标题为项目名，主应用附带轻徽标，副标题为部署目录）。
 * @param targets 部署目标列表
 * @returns 门户锚点下拉选项列表
 */
export function createPortalAnchorSelectOptions(targets: DeployTarget[]): TwoLineSelectOption<number>[] {
  return (targets || []).map((item) => {
    const isMain = item.applicationKind === 'main';
    return createTwoLineSelectOption({
      value: item.id,
      title: item.projectName,
      description: item.deployRoot,
      badge: isMain ? '主应用' : undefined,
      searchKey: [item.projectName, item.deployRoot, item.envName, isMain ? '主应用' : '']
        .filter(Boolean)
        .join(' '),
    });
  });
}

/** Formily Schema 静态 enum 项结构 */
interface SerializableSelectEnumItem {
  value: string | number;
  label: string;
  title?: string;
  description?: string;
  badge?: string;
  searchKey?: string;
  disabled?: boolean;
}

/**
 * 递归增强 Formily JSON Schema 中的所有 Select 字段：
 * 在 `JSON.parse(JSON.stringify(schema))` 之后调用，自动注入统一下拉浮层类名，
 * 并将静态 `enum` 项水合为雨燕双行选项 VNode（保留 `title` 作为回填展示文案）。
 * @param schema 深拷贝后的 Formily Schema 对象
 * @returns 水合后的 Schema 对象（原地修改并返回）
 */
export function hydrateSchemaSelectOptions<TSchema extends Record<string, any>>(schema: TSchema): TSchema {
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node['x-component'] === 'Select') {
      const prevProps = (node['x-component-props'] || {}) as Record<string, any>;
      const hasEnum = Array.isArray(node.enum) && node.enum.length > 0;
      const hasTwoLine =
        hasEnum &&
        node.enum.some(
          (item: any) => item && typeof item === 'object' && (item.description || item.badge)
        );
      node['x-component-props'] = {
        ...prevProps,
        class: prevProps.class
          ? String(prevProps.class).includes(YUYAN_SELECT_CLASS)
            ? prevProps.class
            : `${prevProps.class} ${YUYAN_SELECT_CLASS}`
          : YUYAN_SELECT_CLASS,
        popupClassName: prevProps.popupClassName || YUYAN_SELECT_DROPDOWN_CLASS,
        optionLabelProp: prevProps.optionLabelProp || 'title',
        ...(hasTwoLine ? { listItemHeight: prevProps.listItemHeight || 56, listHeight: prevProps.listHeight || 280 } : {}),
      };
      if (hasEnum) {
        node.enum = (node.enum as SerializableSelectEnumItem[]).map((item) => {
          if (!item || typeof item !== 'object') return item;
          if (typeof item.label !== 'string') return item;
          const title = String(item.title || item.label).trim();
          const description = String(item.description || '').trim();
          const badge = String(item.badge || '').trim();
          const label = renderTwoLineSelectOption({ title, description, badge });
          // Formily 会把普通对象做成 observable。Vue VNode 被代理后，渲染过程改写节点字段会把页面卡死。
          // Formily 遇到带 toJSON 的对象会跳过代理，双行选项本身仍按 VNode 渲染。
          if (label && typeof label === 'object') {
            (label as { toJSON?: () => unknown }).toJSON = () => title;
          }
          return {
            ...item,
            title,
            description: description || undefined,
            searchKey: item.searchKey || [title, description, badge].filter(Boolean).join(' '),
            label,
          };
        });
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      Object.values(node.properties).forEach(walk);
    }
  };
  walk(schema);
  return schema;
}
