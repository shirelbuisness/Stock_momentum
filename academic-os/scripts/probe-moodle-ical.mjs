#!/usr/bin/env node
/**
 * Read-only probe of YOUR Moodle calendar export. Run it on your own computer:
 *
 *   MOODLE_ICAL_URL='<the URL Moodle gave you>' node scripts/probe-moodle-ical.mjs
 *
 * (In PowerShell: $env:MOODLE_ICAL_URL='...'; node scripts/probe-moodle-ical.mjs)
 *
 * It prints counts and structure only. It never prints the URL or the token, never
 * stores anything, and makes exactly one GET request. Paste the output back to Claude.
 */
const url = process.env.MOODLE_ICAL_URL;
if (!url) { console.error('Set MOODLE_ICAL_URL first.'); process.exit(2); }
let u;
try { u = new URL(url); } catch { console.error('MOODLE_ICAL_URL is not a URL.'); process.exit(2); }
console.log('host/path       :', u.host + u.pathname);
console.log('query keys      :', [...u.searchParams.keys()].join(', '));
console.log('preset_what     :', u.searchParams.get('preset_what'));
console.log('preset_time     :', u.searchParams.get('preset_time'));

const res = await fetch(url, { redirect: 'manual' });
const text = await res.text();
console.log('HTTP status     :', res.status, res.headers.get('content-type'));
if (!text.includes('BEGIN:VCALENDAR')) {
  console.log('NOT a calendar. First 80 chars:', JSON.stringify(text.slice(0, 80)));
  process.exit(1);
}
const lines = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
const events = [];
let cur = null;
for (const l of lines) {
  if (l === 'BEGIN:VEVENT') cur = {};
  else if (l === 'END:VEVENT') { events.push(cur); cur = null; }
  else if (cur) {
    const i = l.indexOf(':');
    const name = l.slice(0, i).split(';')[0];
    (cur[name] ??= []).push(l.slice(i + 1));
  }
}
const props = new Map();
for (const e of events) for (const k of Object.keys(e)) props.set(k, (props.get(k) ?? 0) + 1);
console.log('events          :', events.length);
console.log('properties      :', [...props].map(([k, n]) => `${k}×${n}`).join(' '));
const uids = events.map((e) => e.UID?.[0] ?? '');
console.log('UID pattern ok  :', uids.filter((x) => /^\d+@/.test(x)).length, '/', uids.length, '(expected "<number>@<host>")');
console.log('unique UIDs     :', new Set(uids).size);
const starts = events.map((e) => e.DTSTART?.[0]).filter(Boolean).sort();
console.log('DTSTART range   :', starts[0], '→', starts.at(-1));
console.log('DTSTART formats :', [...new Set(events.map((e) => (e.DTSTART?.[0] ?? '').replace(/\d/g, '9')))].join(' | '));
const cats = new Map();
for (const e of events) for (const c of e.CATEGORIES ?? ['(none)']) cats.set(c, (cats.get(c) ?? 0) + 1);
console.log('CATEGORIES      :', [...cats].map(([c, n]) => `${c}(${n})`).join(', '));
console.log('URL property    :', events.filter((e) => e.URL).length, 'events have one');
console.log('sample titles   :');
for (const e of events.slice(0, 8)) console.log('   -', (e.SUMMARY?.[0] ?? '').slice(0, 80), '|', e.DTSTART?.[0]);
