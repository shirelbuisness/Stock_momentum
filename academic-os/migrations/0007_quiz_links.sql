-- 0007 (Core 5): a link to where a topic's quiz lives (for example the course quiz on Moodle).
-- The app does not run quizzes itself; a review shows this link next to the 1–5 rating.
ALTER TABLE topics ADD COLUMN quiz_url TEXT;
