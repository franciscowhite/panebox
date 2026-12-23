// 不可变递归二叉树分屏布局引擎（纯函数，支持上下左右任意方向与深度分裂）
// 叶子节点: { type: 'pane', id: string, pageId: string | null }
// 分裂节点: { type: 'split', id: string, direction: 'horizontal' | 'vertical', ratio: number, first: Node, second: Node }

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createEmptyPane(pageId = null) {
  return { type: 'pane', id: uid('pane'), pageId };
}

export function findPane(node, paneId) {
  if (!node) return null;
  if (node.type === 'pane') {
    return !paneId || node.id === paneId ? node : null;
  }
  return findPane(node.first, paneId) || findPane(node.second, paneId);
}

export function findEmptyPane(node) {
  if (!node) return null;
  if (node.type === 'pane') return node.pageId ? null : node;
  return findEmptyPane(node.first) || findEmptyPane(node.second);
}

export function collectPanes(node, out = []) {
  if (!node) return out;
  if (node.type === 'pane') {
    out.push(node);
    return out;
  }
  collectPanes(node.first, out);
  collectPanes(node.second, out);
  return out;
}

/**
 * 朝指定位置分裂窗格：
 * position: 'right' | 'left' | 'bottom' | 'top'
 * 原窗格 ID 严格不变，确保零刷新投影层不重载已有页面。
 */
export function splitPane(root, targetPaneId, position = 'right', newPageId = null) {
  const newPane = createEmptyPane(newPageId);
  const direction = position === 'left' || position === 'right' ? 'horizontal' : 'vertical';
  const insertBefore = position === 'left' || position === 'top';
  let didSplit = false;

  function walk(node) {
    if (!node) return node;
    if (node.type === 'pane') {
      if (node.id === targetPaneId) {
        didSplit = true;
        return {
          type: 'split',
          id: uid('split'),
          direction,
          ratio: 0.5,
          first: insertBefore ? newPane : node,
          second: insertBefore ? node : newPane
        };
      }
      return node;
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  }

  const nextLayout = walk(root);
  return {
    layout: nextLayout,
    newPaneId: didSplit ? newPane.id : null
  };
}

/**
 * 关闭指定窗格，自动提升兄弟子树；若是最后一个窗格则仅清空页面。
 */
export function closePane(root, targetPaneId) {
  if (!root) return { layout: createEmptyPane(null), fallbackPaneId: null };

  if (root.type === 'pane') {
    if (root.id === targetPaneId) {
      return { layout: { ...root, pageId: null }, fallbackPaneId: root.id };
    }
    return { layout: root, fallbackPaneId: root.id };
  }

  function walk(node) {
    if (!node || node.type === 'pane') return node;
    if (node.first.type === 'pane' && node.first.id === targetPaneId) {
      return node.second;
    }
    if (node.second.type === 'pane' && node.second.id === targetPaneId) {
      return node.first;
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  }

  const nextLayout = walk(root);
  const panes = collectPanes(nextLayout);
  return {
    layout: nextLayout,
    fallbackPaneId: panes[0]?.id || null
  };
}

export function updateSplitRatio(root, splitId, ratio) {
  const clamped = Math.min(0.88, Math.max(0.12, Number(ratio) || 0.5));
  function walk(node) {
    if (!node || node.type === 'pane') return node;
    if (node.id === splitId) {
      return node.ratio === clamped ? node : { ...node, ratio: clamped };
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  }
  return walk(root);
}

export function assignPageToPane(root, paneId, pageId) {
  function walk(node) {
    if (!node) return node;
    if (node.type === 'pane') {
      if (node.id !== paneId || node.pageId === pageId) return node;
      return { ...node, pageId };
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  }
  return walk(root);
}

export function clearPageFromLayout(root, pageId) {
  function walk(node) {
    if (!node) return node;
    if (node.type === 'pane') {
      return node.pageId === pageId ? { ...node, pageId: null } : node;
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return { ...node, first: nextFirst, second: nextSecond };
  }
  return walk(root);
}

/**
 * 校验并修复外部导入或损坏的布局树，保证永不崩溃
 */
export function sanitizeLayout(node, validPageIds) {
  if (!node || typeof node !== 'object') return createEmptyPane(null);

  if (node.type === 'pane') {
    const id = typeof node.id === 'string' && node.id ? node.id : uid('pane');
    const pageId = typeof node.pageId === 'string' && validPageIds.has(node.pageId)
      ? node.pageId
      : null;
    return { type: 'pane', id, pageId };
  }

  if (node.type === 'split' && node.first && node.second) {
    const id = typeof node.id === 'string' && node.id ? node.id : uid('split');
    const direction = node.direction === 'vertical' ? 'vertical' : 'horizontal';
    const ratio = Math.min(0.88, Math.max(0.12, Number(node.ratio) || 0.5));
    return {
      type: 'split',
      id,
      direction,
      ratio,
      first: sanitizeLayout(node.first, validPageIds),
      second: sanitizeLayout(node.second, validPageIds)
    };
  }

  return createEmptyPane(null);
}
