// VS Code 级五区拖拽分屏热区引擎（左/右/上/下 24% 边缘自动预览并分裂，中间替换）

const EDGE_THRESHOLD = 0.24;

export function computeDropZone(clientX, clientY, rect) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return 'center';
  const rx = (clientX - rect.left) / rect.width;
  const ry = (clientY - rect.top) / rect.height;

  const distLeft = rx;
  const distRight = 1 - rx;
  const distTop = ry;
  const distBottom = 1 - ry;
  const minDist = Math.min(distLeft, distRight, distTop, distBottom);

  if (minDist > EDGE_THRESHOLD) return 'center';
  if (minDist === distLeft) return 'left';
  if (minDist === distRight) return 'right';
  if (minDist === distTop) return 'top';
  return 'bottom';
}

const ZONE_LABELS = {
  center: '替换当前窗格显示',
  left: '◧ 向左分裂并打开',
  right: '◨ 向右分裂并打开',
  top: '⬒ 向上分裂并打开',
  bottom: '⬓ 向下分裂并打开'
};

/**
 * 为指定窗格元素绑定五区拖拽分屏热区
 */
export function attachPaneDropZone(paneEl, paneId, onDropAction) {
  const overlay = document.createElement('div');
  overlay.className = 'drop-zone-overlay hidden';
  overlay.innerHTML = '<div class="drop-zone-preview"><span class="drop-zone-label"></span></div>';
  const previewEl = overlay.querySelector('.drop-zone-preview');
  const labelEl = overlay.querySelector('.drop-zone-label');
  paneEl.appendChild(overlay);

  let currentZone = null;

  function hideOverlay() {
    currentZone = null;
    overlay.classList.add('hidden');
  }

  paneEl.addEventListener('dragover', (e) => {
    const types = Array.from(e.dataTransfer?.types || []);
    const accepted = types.includes('application/x-panebox-page')
      || types.includes('text/uri-list')
      || types.includes('text/plain');
    if (!accepted) return;

    e.preventDefault();
    const zone = computeDropZone(e.clientX, e.clientY, paneEl.getBoundingClientRect());
    if (zone !== currentZone) {
      currentZone = zone;
      overlay.classList.remove('hidden');
      previewEl.dataset.zone = zone;
      labelEl.textContent = ZONE_LABELS[zone];
    }
  });

  paneEl.addEventListener('dragleave', (e) => {
    if (!paneEl.contains(e.relatedTarget)) {
      hideOverlay();
    }
  });

  paneEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const zone = currentZone || computeDropZone(e.clientX, e.clientY, paneEl.getBoundingClientRect());
    hideOverlay();

    const pageId = e.dataTransfer.getData('application/x-panebox-page');
    if (pageId) {
      onDropAction({ type: 'page', pageId, paneId, zone });
      return;
    }

    const rawUrl = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
    if (rawUrl) {
      const firstLine = rawUrl.split('\n').map((s) => s.trim()).find((s) => s && !s.startsWith('#'));
      if (firstLine) {
        onDropAction({ type: 'url', url: firstLine, paneId, zone });
      }
    }
  });
}
