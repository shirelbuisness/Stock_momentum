-- 0005 (Core 3): topics, mastery ratings, spaced reviews, prerequisites.
-- Topics are owned by a user; ratings, links and prerequisites are owned through their topic.

-- A unit of knowledge inside a course ("Krebs cycle", "Recursion"). Review state lives
-- here; mastery is computed from topic_ratings on read.
CREATE TABLE topics (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id             TEXT REFERENCES courses(id) ON DELETE SET NULL,
  name                  TEXT NOT NULL,
  notes                 TEXT,
  active                INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  review_interval_days  INTEGER CHECK (review_interval_days IS NULL OR review_interval_days >= 1),
  next_review_on        TEXT,                -- local date; NULL until the first rating
  version               INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE INDEX idx_topics_user_course ON topics(user_id, course_id);
CREATE INDEX idx_topics_next_review ON topics(user_id, active, next_review_on);

-- Self-assessed recall, 1 = could not recall … 5 = could teach it.
CREATE TABLE topic_ratings (
  id          TEXT PRIMARY KEY,
  topic_id    TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  rated_at    TEXT NOT NULL,
  task_id     TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  session_id  TEXT REFERENCES study_sessions(id) ON DELETE SET NULL
);
CREATE INDEX idx_ratings_topic ON topic_ratings(topic_id, rated_at);

-- Which topics a task covers. An exam/quiz task with no rows here covers its whole course.
CREATE TABLE task_topics (
  task_id   TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  topic_id  TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, topic_id)
);
CREATE INDEX idx_task_topics_topic ON task_topics(topic_id);

-- topic_id requires requires_id first. Cycles are rejected by the application.
CREATE TABLE topic_prerequisites (
  topic_id     TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  requires_id  TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (topic_id, requires_id),
  CHECK (topic_id <> requires_id)
);
CREATE INDEX idx_prereq_requires ON topic_prerequisites(requires_id);

-- Review tasks: a normal task row that points at its topic. occurrence_date is the
-- review date; the unique index makes generation idempotent.
ALTER TABLE tasks ADD COLUMN review_topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX uq_tasks_review ON tasks(review_topic_id, occurrence_date)
  WHERE review_topic_id IS NOT NULL;
