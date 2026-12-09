import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { Course } from '../../src/domain/types';
import { api } from './api';
import { CoursesView, RecurringView, SyncView } from './settings';
import { TaskPanel } from './task-panel';
import { TopicsView } from './topics';
import { StudyHoursView } from './planner';
import { OverviewView, TasksView, WeekView } from './views';
import './styles.css';

export interface AppCtx {
  courses: Course[];
  courseById: Map<string, Course>;
  openTask: (id: string | 'new') => void;
  version: number;      // bump to make views reload
  refresh: () => void;
  reportError: (e: unknown) => void;
}

const VIEWS = { overview: 'Overview', tasks: 'Tasks', week: 'Week', topics: 'Topics', hours: 'Study hours', courses: 'Courses', recurring: 'Recurring', sync: 'Moodle sync' } as const;
type View = keyof typeof VIEWS;
const viewFromHash = (): View => {
  const h = location.hash.replace('#/', '') as View;
  return h in VIEWS ? h : 'overview';
};

function App() {
  const [view, setView] = useState<View>(viewFromHash());
  const [courses, setCourses] = useState<Course[]>([]);
  const [version, setVersion] = useState(0);
  const [panel, setPanel] = useState<string | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reportError = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), []);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    const on = () => setView(viewFromHash());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  useEffect(() => { api.courses().then(setCourses).catch(reportError); }, [version]);

  const ctx: AppCtx = {
    courses, courseById: new Map(courses.map((c) => [c.id, c])), openTask: setPanel, version, refresh, reportError,
  };

  return (
    <div class="shell">
      <header class="top">
        <strong class="brand">Academic OS</strong>
        <nav>
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <a key={v} href={`#/${v}`} class={v === view ? 'active' : ''}>{VIEWS[v]}</a>
          ))}
        </nav>
        <button class="primary" onClick={() => setPanel('new')}>+ Task</button>
      </header>
      {error && (
        <div class="error" role="alert">
          {error} <button class="link" onClick={() => setError(null)}>dismiss</button>
        </div>
      )}
      <main>
        {view === 'overview' && <OverviewView ctx={ctx} />}
        {view === 'tasks' && <TasksView ctx={ctx} />}
        {view === 'week' && <WeekView ctx={ctx} />}
        {view === 'topics' && <TopicsView ctx={ctx} />}
        {view === 'hours' && <StudyHoursView ctx={ctx} />}
        {view === 'courses' && <CoursesView ctx={ctx} />}
        {view === 'recurring' && <RecurringView ctx={ctx} />}
        {view === 'sync' && <SyncView ctx={ctx} />}
      </main>
      {panel && <TaskPanel ctx={ctx} id={panel} onClose={() => { setPanel(null); refresh(); }} onCreated={(id) => setPanel(id)} />}
    </div>
  );
}

render(<App />, document.getElementById('app')!);
