import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { Course } from '../../src/domain/types';
import { api, ApiError, type Me } from './api';
import { FilesView } from './moodle';
import { CoursesView, RecurringView, SettingsView } from './settings';
import { TaskPanel } from './task-panel';
import { TopicsView } from './topics';
import { OverviewView, TasksView, WeekView } from './views';
import './styles.css';

export interface AppCtx {
  courses: Course[];
  courseById: Map<string, Course>;
  me: Me | null;
  setMe: (m: Me) => void;
  openTask: (id: string | 'new') => void;
  version: number;      // bump to make views reload
  refresh: () => void;
  reportError: (e: unknown) => void;
}

const VIEWS = { overview: 'Today', tasks: 'Tasks', week: 'Week', topics: 'Topics', files: 'Files', courses: 'Courses', recurring: 'Recurring', settings: 'Settings' } as const;
type View = keyof typeof VIEWS;
const viewFromHash = (): View => {
  const h = location.hash.replace('#/', '').split('?')[0] as View;
  return h in VIEWS ? h : 'overview';
};
const deviceTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function App() {
  const [view, setView] = useState<View>(viewFromHash());
  const [courses, setCourses] = useState<Course[]>([]);
  const [me, setMe] = useState<Me | null>(null);
  const [version, setVersion] = useState(0);
  const [panel, setPanel] = useState<string | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A conflict means the screen shows older data: reload lists so the next action uses the latest version.
  const reportError = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 409) setVersion((v) => v + 1);
    setError(e instanceof Error ? e.message : String(e));
  }, []);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    const on = () => setView(viewFromHash());
    addEventListener('hashchange', on);
    // Data may have changed on another device: reload when the tab becomes visible again.
    const vis = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', vis);
    return () => { removeEventListener('hashchange', on); document.removeEventListener('visibilitychange', vis); };
  }, []);
  useEffect(() => {
    api.me().then(async (m) => {
      // First run: the server only knows a fallback timezone. Adopt this device's once;
      // afterwards the user changes it explicitly in Settings.
      let done = false;
      try { done = localStorage.getItem('tz-adopted') === '1'; } catch { /* storage unavailable */ }
      const tz = deviceTz();
      if (!done && m.timezone === 'UTC' && tz && tz !== 'UTC') {
        m = await api.updateMe(m.version, { timezone: tz });
        refresh();
      }
      try { localStorage.setItem('tz-adopted', '1'); } catch { /* ignore */ }
      setMe(m);
    }).catch(reportError);
  }, []);
  useEffect(() => { api.courses().then(setCourses).catch(reportError); }, [version]);

  const ctx: AppCtx = {
    courses, courseById: new Map(courses.map((c) => [c.id, c])), me, setMe, openTask: setPanel, version, refresh, reportError,
  };

  return (
    <div class="shell">
      <header class="top">
        <strong class="brand">Academic OS</strong>
        <nav aria-label="Main">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <a key={v} href={`#/${v}`} class={v === view ? 'active' : ''} aria-current={v === view ? 'page' : undefined}>{VIEWS[v]}</a>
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
        {view === 'files' && <FilesView ctx={ctx} />}
        {view === 'courses' && <CoursesView ctx={ctx} />}
        {view === 'recurring' && <RecurringView ctx={ctx} />}
        {view === 'settings' && <SettingsView ctx={ctx} />}
      </main>
      {panel && <TaskPanel ctx={ctx} id={panel} onClose={() => { setPanel(null); refresh(); }} onCreated={(id) => setPanel(id)} />}
    </div>
  );
}

render(<App />, document.getElementById('app')!);
