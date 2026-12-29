import type Database from 'better-sqlite3';
import { canTransition, isAttemptState } from '../core/attemptState';

/**
 * 防止漏检的动态 SQL 直接改变状态。只在应用自己的租户连接上注册，不把 JS 函数
 * 写入持久 schema。历史库可以保留未知文本，任何新写入则必须通过同一份状态机。
 */
export function installAttemptStateGuard(conn: Database.Database): void {
  if (!conn.prepare("SELECT 1 FROM _migrations WHERE name='0034_attempt_plan_reference.sql'").get()) return;
  conn.function('shinian_attempt_allowed', { deterministic: true }, (from, to, archived) => {
    if (!isAttemptState(to)) return 0;
    if (from === null || from === to) return 1; // 首次导入或无状态变化的快照
    return Number(canTransition(from, to, { archived: archived === 1 }));
  });

  // BEFORE INSERT 同时覆盖 REPLACE。冲突行仍然存在，不能借重插复活已取消的实践。
  conn.exec(`CREATE TEMP TRIGGER attempt_state_before_insert BEFORE INSERT ON main.attempts
    WHEN NOT shinian_attempt_allowed(
      (SELECT state FROM attempts WHERE id = NEW.id), NEW.state,
      EXISTS(SELECT 1 FROM captures WHERE archived_at IS NOT NULL AND
        id IN (NEW.capture_id, (SELECT capture_id FROM attempts WHERE id = NEW.id))))
    BEGIN SELECT RAISE(ABORT, 'attempt_state_invalid'); END;
    CREATE TEMP TRIGGER attempt_state_before_update BEFORE UPDATE OF state ON main.attempts
    WHEN NOT shinian_attempt_allowed(OLD.state, NEW.state,
      EXISTS(SELECT 1 FROM captures WHERE archived_at IS NOT NULL AND id IN (NEW.capture_id, OLD.capture_id)))
    BEGIN SELECT RAISE(ABORT, 'attempt_state_invalid'); END;`);
}
