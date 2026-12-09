-- 0008 (Core 5): one row per paid Claude request, for the per-user daily cap.
-- Quizzes and semester imports share the cap. Rows older than a few days are not needed.
CREATE TABLE ai_calls (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('quiz', 'syllabus')),
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_ai_calls_user ON ai_calls(user_id, created_at);
