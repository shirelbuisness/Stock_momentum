-- 0005: learning layer. Only facts are stored (topics, links, results). Mastery level,
-- next review date and focus order are always derived from them (src/domain/learning.ts),
-- so the rules can change later without a data migration.

CREATE TABLE topics (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id   TEXT REFERENCES courses(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  archived    INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_topics_user ON topics(user_id, archived);
CREATE INDEX idx_topics_course ON topics(course_id);

-- topic_id needs requires_id first.
CREATE TABLE topic_prerequisites (
  topic_id     TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  requires_id  TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  PRIMARY KEY (topic_id, requires_id),
  CHECK (topic_id <> requires_id)
);
CREATE INDEX idx_prerequisites_requires ON topic_prerequisites(requires_id);

-- Which topics a task (assignment, quiz, exam prep) depends on.
CREATE TABLE task_topics (
  task_id   TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  topic_id  TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, topic_id)
);
CREATE INDEX idx_task_topics_topic ON task_topics(topic_id);

-- One row per result. Rows are added or deleted, never edited.
CREATE TABLE topic_evidence (
  id           TEXT PRIMARY KEY,
  topic_id     TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('quiz', 'assignment', 'practice', 'self_check')),
  score        INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  occurred_at  TEXT NOT NULL,
  note         TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_evidence_topic ON topic_evidence(topic_id, occurred_at);
