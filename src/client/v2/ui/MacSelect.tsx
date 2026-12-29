// macOS Tahoe 原生圆角磨砂毛玻璃下拉展开选择器（彻底替代 Windows 原生直角大白框 <select>）
// - 通过 Portal 挂载到 .v2-root 顶层，绝不被侧栏 overflow 或 sticky 状态栏裁剪遮挡；
// - 支持视口底部空间不足时自动向上翻转展开、键盘上下方向键导航与 Esc 关闭。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styles from './MacSelect.module.css';

export interface MacSelectOption {
  value: string;
  label: string;
}

export interface MacSelectProps {
  value: string;
  options: readonly MacSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  fullWidth?: boolean;
  compact?: boolean;
  className?: string;
  testId?: string;
}

export default function MacSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = '请选择…',
  fullWidth = false,
  compact = false,
  className,
  testId,
}: MacSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState<number>(() =>
    Math.max(0, options.findIndex((o) => o.value === value))
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    minWidth: number;
    flipUp: boolean;
  } | null>(null);

  const selected = options.find((o) => o.value === value);

  const updateCoords = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estimatedHeight = Math.min(268, options.length * 33 + 12);
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const flipUp = spaceBelow < estimatedHeight && rect.top > spaceBelow;
    const minWidth = Math.max(rect.width, 168);
    const left = Math.min(rect.left, Math.max(8, window.innerWidth - minWidth - 12));
    setCoords({
      top: flipUp ? rect.top - 6 : rect.bottom + 6,
      left,
      minWidth,
      flipUp,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
    const idx = options.findIndex((o) => o.value === value);
    setActiveIdx(idx >= 0 ? idx : 0);
  }, [open, value, options.length]);

  useEffect(() => {
    if (!open) return;
    const onResizeOrScroll = () => updateCoords();
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((i) => (options.length ? (i + 1) % options.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((i) => (options.length ? (i - 1 + options.length) % options.length : 0));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const picked = options[activeIdx];
        if (picked) {
          onChange(picked.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, activeIdx, options, onChange]);

  const portalHost =
    typeof document !== 'undefined'
      ? (document.querySelector('.v2-root') as HTMLElement | null) ?? document.body
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={[
          styles.trigger,
          fullWidth ? styles.fullWidth : '',
          compact ? styles.compact : '',
          open ? styles.triggerOpen : '',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
        data-testid={testId}
      >
        <span className={styles.triggerText}>{selected ? selected.label : placeholder}</span>
        <svg
          className={`${styles.chevron} ${open ? styles.chevronOpen : ''}`}
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open &&
        portalHost &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            className={`${styles.menu} ${coords.flipUp ? styles.menuFlipUp : ''}`}
            style={{
              top: coords.top,
              left: coords.left,
              minWidth: coords.minWidth,
            }}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isFocused = idx === activeIdx;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={[
                    styles.item,
                    isSelected ? styles.itemSelected : '',
                    isFocused ? styles.itemFocused : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className={styles.checkWrap} aria-hidden="true">
                    {isSelected && (
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    )}
                  </span>
                  <span className={styles.itemLabel}>{opt.label}</span>
                </button>
              );
            })}
          </div>,
          portalHost
        )}
    </>
  );
}
