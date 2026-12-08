// 拾念 V2 · 对话中选取或即时上传外部资料面板
// 允许用户勾选 1～多份已有资料进入对话，或当场上传 PDF / 网页链接 / 文摘后直接提问。
import { useCallback, useEffect, useState } from 'react';
import api from '../../api';
import {
  RESOURCE_TYPE_LABEL,
  resourceExtractionReasonText,
  type ExternalResource,
  type Topic,
} from '../../types';
import Modal from '../ui/Modal';
import Spinner from '../ui/Spinner';
import ResourceQuickImportPanel from './ResourceQuickImportPanel';
import styles from './ChatResourcePickerModal.module.css';

const MAX_CHAT_RESOURCES = 5;

export default function ChatResourcePickerModal({
  open,
  selectedResources,
  topics = [],
  defaultTopicId = null,
  onChangeSelected,
  onClose,
}: {
  open: boolean;
  selectedResources: ExternalResource[];
  topics?: Topic[];
  defaultTopicId?: string | null;
  onChangeSelected: (next: ExternalResource[]) => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<'pick' | 'upload'>('pick');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<ExternalResource[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listResources({
        q: query.trim() || undefined,
        limit: 40,
      });
      setItems(res.items ?? []);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  if (!open) return null;

  const selectedIds = new Set(selectedResources.map((r) => r.id));

  function toggleResource(res: ExternalResource) {
    if (res.extractionStatus !== 'completed') return;
    if (selectedIds.has(res.id)) {
      onChangeSelected(selectedResources.filter((r) => r.id !== res.id));
      return;
    }
    if (selectedResources.length >= MAX_CHAT_RESOURCES) return;
    onChangeSelected([...selectedResources, res]);
  }

  return (
    <Modal open={open} onClose={onClose} title="在对话中使用外部资料">
      <div className={styles.body} data-testid="chat-resource-picker-modal">
        <div className={styles.modeSwitch}>
          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'pick'}
              className={`${styles.tabBtn} ${view === 'pick' ? styles.tabBtnActive : ''}`}
              onClick={() => setView('pick')}
              data-testid="chat-resource-tab-pick"
            >
              选择已有资料
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'upload'}
              className={`${styles.tabBtn} ${view === 'upload' ? styles.tabBtnActive : ''}`}
              onClick={() => setView('upload')}
              data-testid="chat-resource-tab-upload"
            >
              上传 / 收藏新资料
            </button>
          </div>
          <span className={styles.countHint}>
            已选 {selectedResources.length}/{MAX_CHAT_RESOURCES} 份
          </span>
        </div>

        {view === 'upload' ? (
          <ResourceQuickImportPanel
            compact
            topics={topics}
            defaultTopicId={defaultTopicId}
            onImported={({ resource }) => {
              if (
                resource.extractionStatus === 'completed' &&
                !selectedIds.has(resource.id) &&
                selectedResources.length < MAX_CHAT_RESOURCES
              ) {
                onChangeSelected([...selectedResources, resource]);
              }
              setView('pick');
              void load();
            }}
          />
        ) : (
          <>
            <input
              type="search"
              className={styles.searchInput}
              placeholder="搜索已保存的 PDF、网页链接或文摘标题…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              data-testid="chat-resource-search-input"
            />

            {loading ? (
              <p className="v2-state">
                <Spinner />
              </p>
            ) : items.length === 0 ? (
              <p className="v2-groupNote" style={{ padding: '14px 4px' }}>
                {query.trim()
                  ? '没有找到匹配的资料。'
                  : '还没有保存的资料，可切换到上方「上传 / 收藏新资料」直接添加并提问。'}
              </p>
            ) : (
              <div className={styles.list} data-testid="chat-resource-list">
                {items.map((r) => {
                  const usable = r.extractionStatus === 'completed';
                  const checked = selectedIds.has(r.id);
                  return (
                    <label
                      key={r.id}
                      className={`${styles.item} ${!usable ? styles.itemDisabled : ''}`}
                      data-testid={`chat-resource-option-${r.id}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!usable || (!checked && selectedResources.length >= MAX_CHAT_RESOURCES)}
                        onChange={() => toggleResource(r)}
                      />
                      <div className={styles.itemMain}>
                        <div className={styles.itemTitleRow}>
                          <span className={styles.typeBadge}>
                            {RESOURCE_TYPE_LABEL[r.resourceType] ?? r.resourceType}
                          </span>
                          <span className={styles.itemTitle}>{r.title}</span>
                        </div>
                        <span className={styles.itemMeta}>
                          {usable
                            ? `${r.charCount.toLocaleString()} 字原文可用于引用`
                            : resourceExtractionReasonText(r.extractionStatus, r.extractionError)}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </>
        )}

        <div className={styles.footer}>
          {selectedResources.length > 0 ? (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => onChangeSelected([])}
              data-testid="chat-resource-clear-btn"
            >
              清空已选
            </button>
          ) : (
            <span className={styles.countHint}>可同时选择多份资料进行联合对比讨论</span>
          )}
          <button
            type="button"
            className={styles.doneBtn}
            onClick={onClose}
            data-testid="chat-resource-done-btn"
          >
            确定（{selectedResources.length}）
          </button>
        </div>
      </div>
    </Modal>
  );
}
