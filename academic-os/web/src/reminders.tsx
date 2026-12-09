import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from './api';
import type { AppCtx } from './main';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const t = b64url.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Settings → one push a day with today's sessions, due reviews and the next exam. */
export function RemindersCard({ ctx }: { ctx: AppCtx }) {
  const me = ctx.me!;
  const [here, setHere] = useState<boolean | null>(null);
  const [devices, setDevices] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!me.push_public_key || !supported()) return;
    currentSubscription().then((s) => setHere(!!s)).catch(() => setHere(false));
    api.pushDevices().then((d) => setDevices(d.devices)).catch(ctx.reportError);
  }, [me.push_public_key]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e) {
      if (e instanceof ApiError && e.status !== 500) setMsg(e.message); else if (e instanceof Error && e.name === 'NotAllowedError') setMsg('Notifications are blocked for this site. Allow them in the browser settings, then try again.'); else ctx.reportError(e);
    } finally { setBusy(false); }
  };
  const saveHour = (h: number | null) => api.updateMe(me.version, { reminder_hour: h }).then(ctx.setMe).catch(ctx.reportError);

  const turnOn = () => run(async () => {
    if ((await Notification.requestPermission()) !== 'granted') {
      setMsg('Notifications were not allowed. You can allow them in the browser settings for this site.');
      return;
    }
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription())
      ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(me.push_public_key!) });
    setDevices((await api.pushSubscribe(sub.toJSON())).devices);
    setHere(true);
    if (me.reminder_hour === null) await saveHour(8);
  });
  const turnOff = () => run(async () => {
    const sub = await currentSubscription();
    if (sub) {
      setDevices((await api.pushUnsubscribe(sub.endpoint)).devices);
      await sub.unsubscribe();
    }
    setHere(false);
  });
  const test = () => run(async () => {
    const r = await api.pushTest();
    setMsg(r.sent ? `Sent to ${r.sent} device${r.sent === 1 ? '' : 's'}.` : 'Nothing was delivered. Turn reminders off and on again on this device.');
  });

  let body;
  if (!me.push_public_key) {
    body = <p class="muted small">Reminders need VAPID keys on the server: run <code>node scripts/vapid-keys.mjs</code> and follow the README.</p>;
  } else if (!supported()) {
    body = isIos() && !standalone()
      ? <p class="muted small">On iPhone, reminders work from the home-screen app: tap Share → “Add to Home Screen”, open Academic OS from there, and come back to this page (iOS 16.4 or later).</p>
      : <p class="muted small">This browser can’t receive reminders. Try Chrome, Edge, Firefox or Safari.</p>;
  } else {
    body = (
      <>
        <p class="muted small">One notification a day: today’s study sessions, reviews that are due, the next exam within two weeks, and anything overdue. Nothing is sent on an empty day.</p>
        <div class="inline-form">
          {here ? (
            <button disabled={busy} onClick={turnOff}>Turn off on this device</button>
          ) : (
            <button class="primary" disabled={busy || here === null} onClick={turnOn}>Turn on for this device</button>
          )}
          <label class="stack">Send at
            <select value={me.reminder_hour ?? ''} aria-label="Reminder time" onChange={(e) => {
              const v = (e.target as HTMLSelectElement).value;
              saveHour(v === '' ? null : Number(v));
            }}>
              <option value="">Off</option>
              {Array.from({ length: 18 }, (_, i) => i + 5).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
            </select>
          </label>
          <button disabled={busy || !devices} onClick={test}>Send a test now</button>
        </div>
        <p class="muted small">{devices ? `On for ${devices} device${devices === 1 ? '' : 's'}${here ? ', including this one' : ''}.` : 'Not on for any device yet.'}</p>
      </>
    );
  }
  return (
    <section class="card">
      <h3>Phone reminders</h3>
      {body}
      {msg && <p class="note small" role="status">{msg}</p>}
    </section>
  );
}
