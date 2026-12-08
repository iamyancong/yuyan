/**
 * 远程目录选择状态机 Hook
 * @description 封装 Finder/资源管理器风格的目录钻取、快捷根切换与路径选定逻辑
 */

import { computed, onScopeDispose, ref, watch } from 'vue';
import message from 'ant-design-vue/es/message';
import {
  getServerFsRoots,
  listServerFsEntries,
  type RemoteFsEntry,
  type RemoteFsRoot,
} from '@/api/deploy';
import {
  normalizePosix,
  isPathWithinAnyRoot,
  isSubPathOrEqual,
  getEntryOccupant,
  type RemoteFsSelectModalProps,
  type SelectBreadcrumbSegment,
  type SelectFsEntry,
} from '../constant';

/**
 * 远程目录选择状态管理
 * @param props 组件属性
 * @param emit 事件发射器
 * @returns 目录浏览与选择状态及操作方法
 */
export function useRemoteFsSelect(
  props: RemoteFsSelectModalProps,
  emit: { (e: 'update:open', val: boolean): void; (e: 'select', path: string): void }
) {
  const loading = ref(false);
  const offset = ref(0);
  const pageSize = ref(500);
  const nextOffset = ref<number | null>(null);
  const totalEntries = ref(0);
  let request: AbortController | null = null;
  let requestedDirectory: string | undefined;

  const beginRequest = () => {
    request?.abort();
    request = new AbortController();
    return request;
  };
  onScopeDispose(() => request?.abort());
  const showHidden = ref(false);
  const roots = ref<RemoteFsRoot[]>([]);
  const activeRoot = ref<RemoteFsRoot | null>(null);
  const currentPath = ref<string>('');
  const rootPath = ref<string>('');
  const selectedPath = ref<string>('');
  const rawEntries = ref<RemoteFsEntry[]>([]);

  /** 实际生效的受限根边界 */
  const effectiveRootPath = computed(() => {
    if (props.lockedRoot) return normalizePosix(props.lockedRoot);
    return rootPath.value ? normalizePosix(rootPath.value) : '';
  });

  /** 当前是否位于受限根顶部 */
  const isAtRoot = computed(() => {
    if (!effectiveRootPath.value || !currentPath.value) return true;
    return normalizePosix(currentPath.value) === effectiveRootPath.value;
  });

  /** 面包屑分段列表（受限根之上的祖先分段自动禁用点击，防止越界 403） */
  const breadcrumbs = computed<SelectBreadcrumbSegment[]>(() => {
    if (!currentPath.value) return [];
    const normalized = normalizePosix(currentPath.value);
    const parts = normalized.split('/').filter(Boolean);
    const list: SelectBreadcrumbSegment[] = [];
    let accumulated = '';
    const normLocked = props.lockedRoot ? normalizePosix(props.lockedRoot) : '';

    for (let i = 0; i < parts.length; i += 1) {
      accumulated += `/${parts[i]}`;
      const isLast = i === parts.length - 1;
      let isAccessible = isPathWithinAnyRoot(accumulated, roots.value);
      if (normLocked && !isSubPathOrEqual(accumulated, normLocked)) {
        isAccessible = false;
      }
      list.push({
        name: parts[i],
        path: accumulated,
        isLast,
        disabled: !isAccessible,
        disabledReason: !isAccessible ? '当前受限作用域无法向上访问' : undefined,
      });
    }
    return list;
  });

  /** 表格展示条目，只筛选展示目录及首行虚拟上一级（注入目录占用元数据） */
  const tableEntries = computed<SelectFsEntry[]>(() => {
    const dirEntries: SelectFsEntry[] = rawEntries.value
      .filter((item) => {
        if (item.type !== 'directory') return false;
        if (!showHidden.value && item.name.startsWith('.')) return false;
        return true;
      })
      .map((item) => {
        const fullPath = item.path || normalizePosix(`${currentPath.value}/${item.name}`);
        const occupiedBy = getEntryOccupant(fullPath, props.occupiedMap);
        return {
          ...item,
          path: fullPath,
          occupiedBy,
        };
      });
    if (isAtRoot.value) return dirEntries;
    const parentRow: SelectFsEntry = {
      name: '..',
      path: '..',
      type: 'parent_dir',
      extension: '',
      size: null,
      mtime: null,
      permissions: 'drwxr-xr-x',
      readable: true,
    };
    return [parentRow, ...dirEntries];
  });

  /** 当前选定路径对应的占用者说明 */
  const selectedOccupant = computed(() => {
    const pathToCheck = selectedPath.value || currentPath.value;
    if (!pathToCheck) return undefined;
    return getEntryOccupant(pathToCheck, props.occupiedMap);
  });

  /**
   * 拉取远程指定目录内容。
   * @param targetPath 目标绝对路径
   */
  const fetchDirectory = async (targetPath?: string, requestedOffset = 0) => {
    const serverId = props.server?.id;
    if (!serverId || !props.open) return;
    if (props.lockedRoot && targetPath && !isSubPathOrEqual(targetPath, props.lockedRoot)) {
      message.warning('所选路径超出当前锁定作用域');
      return;
    }
    if (targetPath && roots.value.length > 0 && !isPathWithinAnyRoot(targetPath, roots.value)) {
      message.warning('所选路径超出当前服务器受限作用域');
      return;
    }
    requestedDirectory = targetPath;
    const { signal } = beginRequest();
    loading.value = true;
    try {
      const res = await listServerFsEntries(serverId, targetPath, { offset: requestedOffset, includeHidden: showHidden.value, directoryOnly: true }, signal);
      if (signal.aborted || !props.open || props.server?.id !== serverId) return;
      offset.value = res.offset ?? 0;
      nextOffset.value = res.nextOffset ?? null;
      pageSize.value = res.pageSize ?? 500;
      totalEntries.value = res.totalEntries ?? res.entries.length;
      currentPath.value = res.currentPath;
      rootPath.value = props.lockedRoot ? normalizePosix(props.lockedRoot) : res.rootPath;
      rawEntries.value = res.entries;
      selectedPath.value = res.currentPath;

      const matchedRoot = roots.value.find((r) => r.path === res.rootPath);
      if (matchedRoot) activeRoot.value = matchedRoot;
    } catch (error: any) {
      if (signal.aborted) return;
      requestedDirectory = currentPath.value || undefined;
      message.error(error?.response?.data?.message || error?.message || '读取远程目录失败');
    } finally {
      if (!signal.aborted) loading.value = false;
    }
  };

  /**
   * 初始化服务器允许根并进入首个安全目录。
   */
  const initRootsAndBrowse = async () => {
    const serverId = props.server?.id;
    if (!serverId || !props.open) return;
    const { signal } = beginRequest();
    loading.value = true;
    try {
      const { roots: serverRoots } = await getServerFsRoots(serverId, signal);
      if (signal.aborted || !props.open || props.server?.id !== serverId) return;
      if (!serverRoots || serverRoots.length === 0) {
        message.warning('该服务器未配置受限作用域根目录');
        return;
      }

      // 清洗伪根（过滤掉已有部署目标的业务叶子目录）
      const cleanRoots = serverRoots.filter(
        (r) => !r.id.startsWith('target-') && !r.label.startsWith('部署目标')
      );

      // 若指定了 lockedRoot（如当前 Nginx 实例站点根），则强行限定作用域
      if (props.lockedRoot) {
        const normLocked = normalizePosix(props.lockedRoot);
        const matched = (cleanRoots.length > 0 ? cleanRoots : serverRoots).find(
          (r) => normalizePosix(r.path) === normLocked
        );
        const lockedItem: RemoteFsRoot = {
          id: matched?.id || 'locked-scope',
          label: props.scopeLabel || matched?.label || '锁定站点根',
          path: normLocked,
          isDefault: true,
        };
        roots.value = [lockedItem];
        activeRoot.value = lockedItem;
        rootPath.value = normLocked;

        let preferredPath = normLocked;
        if (props.initialPath) {
          const normInitial = normalizePosix(props.initialPath);
          if (isSubPathOrEqual(normInitial, normLocked)) {
            preferredPath = normInitial;
          }
        }
        await fetchDirectory(preferredPath);
        return;
      }

      // 否则使用清洗后的系统根列表
      roots.value = cleanRoots.length > 0 ? cleanRoots : serverRoots;
      const defaultRoot = roots.value.find((r) => r.isDefault) || roots.value[0];
      activeRoot.value = defaultRoot;

      let preferredPath = defaultRoot.path;
      if (props.initialPath) {
        const normalizedInitial = normalizePosix(props.initialPath);
        const matched = roots.value.find((r) => isSubPathOrEqual(normalizedInitial, r.path));
        if (matched) {
          activeRoot.value = matched;
          preferredPath = normalizedInitial;
        }
      }

      await fetchDirectory(preferredPath);
    } catch (error: any) {
      if (!signal.aborted) message.error(error?.response?.data?.message || error?.message || '获取服务器允许根失败');
    } finally {
      if (!signal.aborted) loading.value = false;
    }
  };

  /**
   * 返回上一级目录。
   */
  const navigateUp = () => {
    if (isAtRoot.value) {
      message.info('已到达当前受限根目录顶部');
      return;
    }
    const parts = currentPath.value.split('/').filter(Boolean);
    if (parts.length <= 1) return;
    const parentPath = `/${parts.slice(0, -1).join('/')}`;
    if (props.lockedRoot && !isSubPathOrEqual(parentPath, props.lockedRoot)) {
      message.info('已到达当前受限根目录顶部');
      return;
    }
    if (!isPathWithinAnyRoot(parentPath, roots.value)) {
      message.info('已到达当前受限根目录顶部');
      return;
    }
    void fetchDirectory(parentPath);
  };

  /**
   * 钻入子目录。
   * @param dirName 子目录名称
   */
  const drillDown = (dirName: string) => {
    const nextPath = `${currentPath.value.replace(/\/$/, '')}/${dirName}`;
    void fetchDirectory(nextPath);
  };

  /**
   * 切换快捷允许根。
   * @param root 选中的允许根
   */
  const switchRoot = (root: RemoteFsRoot) => {
    if (currentPath.value === root.path) return;
    void fetchDirectory(root.path);
  };

  /**
   * 判断某行是否处于当前选定状态。
   * @param entry 目录条目
   * @returns 是否已被选定
   */
  const isRowSelected = (entry: RemoteFsEntry): boolean => {
    if (!selectedPath.value) return false;
    const normSelected = normalizePosix(selectedPath.value);
    if (entry.type === 'parent_dir') {
      return normSelected === normalizePosix(currentPath.value);
    }
    const itemFullPath = normalizePosix(entry.path || `${currentPath.value}/${entry.name}`);
    return normSelected === itemFullPath;
  };

  /**
   * 单击行：高亮并标记选定路径。
   * @param entry 行条目
   */
  const handleRowClick = (entry: RemoteFsEntry) => {
    if (entry.type === 'directory') {
      const fullPath = entry.path || normalizePosix(`${currentPath.value}/${entry.name}`);
      selectedPath.value = fullPath;
    } else if (entry.type === 'parent_dir') {
      selectedPath.value = currentPath.value;
    }
  };

  /**
   * 双击行：进入子目录或返回上一级。
   * @param entry 行条目
   */
  const handleRowDblClick = (entry: RemoteFsEntry) => {
    if (entry.type === 'parent_dir') {
      navigateUp();
    } else if (entry.type === 'directory') {
      drillDown(entry.name);
    }
  };

  /**
   * 确认选择当前选中的路径并关闭弹窗。
   */
  const confirmSelection = () => {
    if (loading.value || !props.open || !props.server) return;
    const finalPath = selectedPath.value || currentPath.value;
    if (!finalPath) {
      message.warning('请先选择有效的目录');
      return;
    }
    if (selectedOccupant.value) {
      message.warning(`该目录已被 ${selectedOccupant.value} 占用，请选择其他目录`);
      return;
    }
    emit('select', finalPath);
    emit('update:open', false);
    message.success(`已选定部署根目录: ${finalPath}`);
  };

  watch(
    [() => props.open, () => props.server?.id, () => props.initialPath, () => props.lockedRoot],
    ([open]) => {
      request?.abort();
      loading.value = false;
      roots.value = [];
      rawEntries.value = [];
      currentPath.value = '';
      requestedDirectory = undefined;
      offset.value = 0;
      nextOffset.value = null;
      totalEntries.value = 0;
      rootPath.value = '';
      activeRoot.value = null;
      selectedPath.value = '';
      if (open) void initRootsAndBrowse();
    },
    { immediate: true, flush: 'sync' }
  );

  watch([showHidden], (_value, _old, onCleanup) => {
    if (!props.open || !currentPath.value) return;
    const timer = setTimeout(() => { void fetchDirectory(requestedDirectory || currentPath.value); }, 160);
    onCleanup(() => clearTimeout(timer));
  });

  const changePage = (direction: -1 | 1) => {
    if (!currentPath.value || loading.value) return;
    const next = direction === 1 ? nextOffset.value : Math.max(0, offset.value - pageSize.value);
    if (next !== null && next !== offset.value) void fetchDirectory(currentPath.value, next);
  };

  return {
    loading,
    offset,
    nextOffset,
    totalEntries,
    changePage,
    showHidden,
    roots,
    activeRoot,
    currentPath,
    selectedPath,
    selectedOccupant,
    isAtRoot,
    breadcrumbs,
    tableEntries,
    fetchDirectory,
    navigateUp,
    drillDown,
    switchRoot,
    handleRowClick,
    handleRowDblClick,
    confirmSelection,
    isRowSelected,
  };
}
