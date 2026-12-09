-- 0007 (Core 5): quizzes written by Claude from the user's notes, which rate topics automatically.
-- Quizzes are owned by a user; questions are owned through their quiz.

CREATE TABLE quizzes (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id   TEXT REFERENCES courses(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_quizzes_user ON quizzes(user_id, created_at);

-- Multiple choice. answer_index is never sent to the client before the question is answered.
CREATE TABLE quiz_questions (
  id              TEXT PRIMARY KEY,
  quiz_id         TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  topic_id        TEXT REFERENCES topics(id) ON DELETE SET NULL,
  position        INTEGER NOT NULL,
  question        TEXT NOT NULL,
  choices         TEXT NOT NULL,             -- JSON array of 2–6 strings
  answer_index    INTEGER NOT NULL CHECK (answer_index >= 0),
  explanation     TEXT,
  times_asked     INTEGER NOT NULL DEFAULT 0,
  times_correct   INTEGER NOT NULL DEFAULT 0,
  last_answered_at TEXT
);
CREATE INDEX idx_quiz_questions_quiz ON quiz_questions(quiz_id, position);
CREATE INDEX idx_quiz_questions_topic ON quiz_questions(topic_id);

-- Where a rating came from: the user's own 1–5, or a graded quiz.
ALTER TABLE topic_ratings ADD COLUMN source TEXT NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'quiz'));
