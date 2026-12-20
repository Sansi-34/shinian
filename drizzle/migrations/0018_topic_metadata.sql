ALTER TABLE topics ADD COLUMN description TEXT;
ALTER TABLE topics ADD COLUMN category TEXT;

CREATE TRIGGER detach_plans_from_deleted_topic BEFORE DELETE ON topics BEGIN
  INSERT INTO plan_versions(plan_id, revision, content_json, status, topic_id, created_at)
    SELECT p.id, p.revision + 1, v.content_json, p.status, NULL,
      max(p.updated_at, cast(unixepoch('subsec') * 1000 AS integer))
    FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.revision = p.revision
    WHERE p.topic_id = OLD.id;
  UPDATE plans SET topic_id = NULL, revision = revision + 1,
    updated_at = max(updated_at, cast(unixepoch('subsec') * 1000 AS integer)) WHERE topic_id = OLD.id;
  UPDATE plan_drafts SET status = 'rejected', revision = revision + 1,
    updated_at = max(updated_at, cast(unixepoch('subsec') * 1000 AS integer))
    WHERE topic_id = OLD.id AND status IN ('pending', 'deferred');
END;
