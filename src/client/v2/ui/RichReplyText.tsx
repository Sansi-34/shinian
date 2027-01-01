// 安全无第三方依赖的 AI 回复富文本排版组件（仅使用 React JSX，不拼接原始 HTML）
// 支持：围栏代码块（带复制）、标题、GFM 表格、引用块、分割线、有序/无序/任务列表、
// 以及递归嵌套的行内代码、安全外链、加粗、斜体与删除线。
import { Fragment, memo, useMemo, useState, type ReactNode } from 'react';
import {
  parseInlineTokens,
  parseMarkdownBlocks,
  type InlineToken,
  type TableAlign,
} from './markdownParser';
import styles from './RichReplyText.module.css';

function renderTokens(tokens: InlineToken[], keyPrefix = 't'): ReactNode[] {
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (tok.type) {
      case 'text':
        return <Fragment key={key}>{tok.text}</Fragment>;
      case 'code':
        return (
          <code key={key} className={styles.inlineCode}>
            {tok.content}
          </code>
        );
      case 'strong':
        return (
          <strong key={key} className={styles.strong}>
            {renderTokens(tok.children, key)}
          </strong>
        );
      case 'em':
        return (
          <em key={key} className={styles.em}>
            {renderTokens(tok.children, key)}
          </em>
        );
      case 'del':
        return (
          <del key={key} className={styles.del}>
            {renderTokens(tok.children, key)}
          </del>
        );
      case 'link':
        return (
          <a
            key={key}
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.link}
          >
            {renderTokens(tok.children, key)}
          </a>
        );
    }
  });
}

function renderInline(text: string): ReactNode[] {
  return renderTokens(parseInlineTokens(text));
}

function renderListItem(rawItem: string): ReactNode {
  const checked = /^\[[xX]\]\s+(.*)$/.exec(rawItem);
  if (checked) {
    return (
      <>
        <span className={styles.taskCheck} aria-label="已完成">☑</span>
        {renderInline(checked[1] ?? '')}
      </>
    );
  }
  const unchecked = /^\[\s?\]\s+(.*)$/.exec(rawItem);
  if (unchecked) {
    return (
      <>
        <span className={styles.taskCheck} aria-label="待完成">☐</span>
        {renderInline(unchecked[1] ?? '')}
      </>
    );
  }
  return renderInline(rawItem);
}

function alignStyle(align: TableAlign): { textAlign?: 'left' | 'center' | 'right' } | undefined {
  return align ? { textAlign: align } : undefined;
}

function CodeBlock({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* 忽略剪贴板权限拒绝 */
    }
  }

  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeHead}>
        <span>{lang || 'code'}</span>
        <button type="button" className={styles.copyCodeBtn} onClick={() => void copyCode()}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className={styles.codePre}>
        <code>{content}</code>
      </pre>
    </div>
  );
}

function RichReplyTextInner({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  if (blocks.length === 0) return null;

  return (
    <div className={styles.root}>
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return <CodeBlock key={idx} lang={block.lang} content={block.content} />;
        }
        if (block.type === 'heading') {
          return (
            <h4 key={idx} className={styles.heading} data-level={block.level}>
              {renderInline(block.text)}
            </h4>
          );
        }
        if (block.type === 'hr') {
          return <hr key={idx} className={styles.hr} />;
        }
        if (block.type === 'blockquote') {
          return (
            <blockquote key={idx} className={styles.blockquote}>
              {block.lines.map((ln, lineIdx) => (
                <Fragment key={lineIdx}>
                  {lineIdx > 0 && <br />}
                  {renderInline(ln)}
                </Fragment>
              ))}
            </blockquote>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={idx} className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    {block.headers.map((header, colIdx) => (
                      <th key={colIdx} style={alignStyle(block.alignments[colIdx] ?? null)}>
                        {renderInline(header)}
                      </th>
                    ))}
                  </tr>
                </thead>
                {block.rows.length > 0 && (
                  <tbody>
                    {block.rows.map((row, rowIdx) => (
                      <tr key={rowIdx}>
                        {row.map((cell, colIdx) => (
                          <td key={colIdx} style={alignStyle(block.alignments[colIdx] ?? null)}>
                            {renderInline(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                )}
              </table>
            </div>
          );
        }
        if (block.type === 'ul') {
          return (
            <ul key={idx} className={styles.list}>
              {block.items.map((item, k) => (
                <li key={k}>{renderListItem(item)}</li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol key={idx} className={styles.list}>
              {block.items.map((item, k) => (
                <li key={k}>{renderListItem(item)}</li>
              ))}
            </ol>
          );
        }
        const lines = block.text.split('\n');
        return (
          <p key={idx} className={styles.paragraph}>
            {lines.map((ln, lineIdx) => (
              <Fragment key={lineIdx}>
                {lineIdx > 0 && <br />}
                {renderInline(ln)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}

const RichReplyText = memo(RichReplyTextInner);
export default RichReplyText;
