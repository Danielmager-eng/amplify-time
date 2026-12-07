'use strict';
// All text is added with textContent / createTextNode, so typed values are never treated as HTML.
let data, view = 'tracker', manual = false, draft = blank(), editing = null, runForm = null;
const $ = id => document.getElementById(id);
const filters = { from: iso(new Date(new Date().getFullYear(), new Date().getMonth(), 1)),
  to: iso(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0)),
  user: '', group: '', client: '', project: '', tag: '', billable: '', q: '', round: false, group1: 'user', group2: 'project' };
let reportTab = 'summary', savedId = '';
// Report filters being chosen but not applied yet (Clockify-style "Apply filter"). null = nothing waiting.
let pending = null;
const FILTER_KEYS = ['user', 'group', 'client', 'project', 'tag', 'billable', 'q'];
const saveForm = { name: '', shared: false };
const live = (kind, list, keep) => list.filter(x => x.id == keep || !data.archived.some(a => a.kind === kind && a.id === x.id));
const isAdmin = () => data.me.role !== 'member';

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'style') node.style.cssText = v;
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  node.append(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));
  return node;
}
const button = (text, onclick, cls = '') => el('button', { type: 'button', textContent: text, onclick: guard(onclick), className: cls });
const input = (value, set, props = {}) => el('input', { value: value ?? '', oninput: e => set(e.target.value), ...props });
function select(options, value, set, blankLabel) {
  const s = el('select', { onchange: guard(e => set(e.target.value)) },
    blankLabel !== undefined && el('option', { value: '' }, blankLabel),
    options.map(([v, label]) => el('option', { value: v }, label)));
  s.value = value ?? '';
  return s;
}
const check = (text, value, set) => el('label', {}, el('input', { type: 'checkbox', checked: !!value, onchange: guard(e => set(e.target.checked)) }), text);
const card = (...kids) => el('div', { className: 'card' }, ...kids);
const table = (head, rows) => el('div', { className: 'scroll' }, el('table', {},
  el('tr', {}, head.map(h => el('th', {}, h))), rows.map(r => el('tr', {}, r.map(c => el('td', {}, c))))));
const dot = color => el('span', { className: 'dot', style: `background:${color || '#999'}` });

function guard(fn) {
  return async (...args) => { try { await fn(...args); } catch (e) { say(e.message); } };
}
function say(text, good = false) {
  const m = $('message');
  m.textContent = text;
  m.className = good ? 'good' : ''; // green for "saved", red for problems
  m.style.display = 'block';
  clearTimeout(say.timer);
  say.timer = setTimeout(() => m.style.display = 'none', 6000);
}
// window.auth exists only on the hosted site, where sign-in is Google. The local test builds use a picker instead.
const hosted = () => !!window.auth;
async function api(method, path, body) {
  const send = () => fetch('/api/' + path, { method, headers: { 'X-App': '1', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
  let res = await send();
  if (res.status === 401 && hosted() && await window.auth.refresh()) res = await send(); // the hourly sign-in token ran out
  const out = await res.json();
  if (res.status === 401 || out.code === 'not_member') { await signIn(out); }
  if (!res.ok) throw new Error(out.error);
  return out;
}

function pad(n) { return String(n).padStart(2, '0'); }
function iso(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function hhmm(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function duration(s) { return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(Math.floor(s % 60))}`; }
function clock12(d) { return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', ''); }
function dayLabel(day) {
  const today = iso(new Date());
  if (day === today) return 'Today';
  if (day === addDays(today, -1)) return 'Yesterday';
  return new Date(day + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function weekLabel(week) {
  const now = weekOf(iso(new Date()));
  if (week === now) return 'This week';
  if (week === addDays(now, -7)) return 'Last week';
  const short = d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${short(week)} - ${short(addDays(week, 6))}`;
}
// The $ switch: blue when billable, grey when not.
function billableToggle(form) {
  const b = el('button', { type: 'button', textContent: '$' });
  const show = () => { b.className = form.billable ? 'money on' : 'money'; b.title = form.billable ? 'Billable (click to change)' : 'Not billable (click to change)'; };
  b.onclick = () => { form.billable = !form.billable; show(); };
  show();
  return b;
}
function weekOf(day) { const d = new Date(day + 'T12:00'); d.setDate(d.getDate() - d.getDay()); return iso(d); }
function addDays(day, n) { const d = new Date(day + 'T12:00'); d.setDate(d.getDate() + n); return iso(d); }
const sum = list => list.reduce((t, e) => t + e.seconds, 0);
function blank() {
  const now = new Date();
  return { description: '', project_id: '', task_id: '', tag_ids: [], billable: true, requester: '', area: '',
    date: iso(now), from: hhmm(now), to: hhmm(now) };
}
function times(form) {
  const start = new Date(`${form.date}T${form.from}`);
  const end = new Date(`${form.date}T${form.to}`);
  if (end < start) end.setDate(end.getDate() + 1); // crosses midnight
  return { start: Math.floor(start / 1000), end: Math.floor(end / 1000), tz: -start.getTimezoneOffset() };
}
const payload = e => ({ description: e.description, project_id: e.project_id, task_id: e.task_id, tag_ids: e.tag_ids,
  billable: !!e.billable, requester: e.requester, area: e.area, start: e.start, end: e.end, tz: e.tz });

// Fields shared by the new-entry bar and the edit form.
function fields(form) {
  const project = data.projects.find(p => p.id == form.project_id);
  const tasks = data.tasks.filter(t => t.project_id == form.project_id);
  const tags = el('details', {}, el('summary', {}, `Tags (${form.tag_ids.length})`),
    data.tags.filter(t => form.tag_ids.includes(t.id) || live('tags', [t]).length).map(t => el('div', {}, check(t.name, form.tag_ids.includes(t.id), on => {
      form.tag_ids = on ? [...form.tag_ids, t.id] : form.tag_ids.filter(x => x !== t.id);
      tags.firstChild.textContent = `Tags (${form.tag_ids.length})`;
    }))));
  return [
    input(form.description, v => form.description = v, { placeholder: 'What have you worked on? *', className: 'grow' }),
    projectSelect(form),
    tasks.length ? select(tasks.map(t => [t.id, t.name]), form.task_id, v => form.task_id = v, 'No task') : null,
    tags,
    billableToggle(form),
    project?.custom_fields ? customField(form, 'requester', 'Requester') : null,
    project?.custom_fields ? customField(form, 'area', 'Delivery Area') : null,
  ];
}
// Projects grouped under their client, as in Clockify's picker.
function projectSelect(form) {
  const list = data.projects.filter(p => p.active || p.id == form.project_id);
  const s = el('select', { onchange: guard(e => { form.project_id = e.target.value; form.task_id = ''; return render(); }) },
    el('option', { value: '' }, 'Project *'),
    [...Map.groupBy(list, p => p.client)].map(([client, items]) =>
      el('optgroup', { label: client }, items.map(p => el('option', { value: p.id }, p.name)))));
  s.value = form.project_id ?? '';
  return s;
}
// Pressing Enter in a text box does the same as the bar's main button.
function enterKey(bar) {
  bar.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') bar.querySelector('button.primary')?.click();
  });
  return bar;
}
// A dropdown once an admin has added options (or an import brought them in); free text until then.
function customField(form, field, label) {
  const names = data.options.filter(o => o.field === field).map(o => o.name);
  if (!names.length) return input(form[field], v => form[field] = v, { placeholder: label });
  if (form[field] && !names.includes(form[field])) names.push(form[field]);
  return select(names.map(n => [n, n]), form[field], v => form[field] = v, `Select ${label}`);
}
function timeInputs(form) {
  return [input(form.date, v => form.date = v, { type: 'date' }), input(form.from, v => form.from = v, { type: 'time' }),
    input(form.to, v => form.to = v, { type: 'time' })];
}

// ---------- Time off on the Calendar, Timesheet and My week ----------
// A person's days off (and company holidays) on one day.
const offOn = (userId, day) => (data.time_off || []).filter(t => t.day === day && (t.user_id === null || t.user_id == userId));
const offText = t => (t.kind === 'holiday' ? (t.note || 'Holiday') : OFF_KINDS.find(k => k[0] === t.kind)?.[1] || 'Time off') + (t.hours ? ` (${t.hours}h)` : '');
const offChip = list => list.length ? el('span', { className: 'offchip ' + list[0].kind, title: list.map(t => offText(t) + (t.note && t.kind !== 'holiday' ? `: ${t.note}` : '')).join('\n') }, offText(list[0])) : null;

// "My week" at the top of the Time tracker: this week's tracked hours against available hours and the person's plan,
// and any time off coming up. Folds away; the choice is remembered on this computer.
async function myWeek() {
  const today = iso(new Date()), week = weekOf(today);
  const r = await api('GET', `plans?week=${week}&mine=1`);
  const u = data.utilization || { hours: 40, weekly: {} };
  const weekly = u.weekly[data.me.id] ?? u.hours;
  const off = r.off[data.me.id] || 0, available = Math.max(0, weekly - off);
  const trackedOf = id => (r.actual.find(a => a.project_id === id)?.seconds || 0) / 3600;
  const tracked = r.actual.reduce((n, a) => n + a.seconds, 0) / 3600;
  const planned = r.plans.reduce((n, p) => n + p.hours, 0);
  const h = n => `${(Math.round(n * 10) / 10).toFixed(1)}h`;
  const bar = (done, of) => el('div', { className: 'umeter' }, el('div', { className: 'ufill' + (done <= of * 1.05 ? ' good' : ' over'), style: `width:${of ? Math.min(100, done / of * 100) : 0}%` }));
  // upcoming time off: the next 30 days, one line per range added together
  const soon = [...Map.groupBy((data.time_off || []).filter(t => (t.user_id === null || t.user_id === data.me.id) && t.day >= today && t.day <= addDays(today, 30)), t => t.batch ?? t.id).values()];
  const open = localStorage.getItem('myweek') !== 'closed';
  const plans = r.plans.map(p => {
    const pr = data.projects.find(x => x.id === p.project_id);
    return el('div', { className: 'mwrow' }, el('span', { className: 'mwname' }, dot(pr?.color), pr?.name || '(hidden project)', pr ? el('span', { className: 'muted small' }, pr.client) : null),
      bar(trackedOf(p.project_id), p.hours), el('span', { className: 'time small' }, `${h(trackedOf(p.project_id))} of ${h(p.hours)}`));
  });
  const unplanned = tracked - r.plans.reduce((n, p) => n + trackedOf(p.project_id), 0);
  return el('details', { className: 'card myweek', open, ontoggle: e => localStorage.setItem('myweek', e.target.open ? 'open' : 'closed') },
    el('summary', {}, el('strong', {}, 'My week'),
      el('span', { className: 'muted' }, `${h(tracked)} tracked of ${h(available)} available${off ? ` (${h(off)} off)` : ''}${planned ? `  ·  ${h(planned)} planned` : ''}`),
      el('span', { className: 'spacer' }), bar(tracked, available)),
    el('div', { className: 'mwbody' },
      plans.length ? [el('div', { className: 'mwhead muted small' }, 'Your plan this week'), plans,
        unplanned > 0.05 ? el('div', { className: 'mwrow muted small' }, el('span', { className: 'mwname' }, 'Other projects'), el('span'), el('span', { className: 'time' }, h(unplanned))) : null]
        : el('div', { className: 'muted small' }, 'No hours planned for you this week.'),
      soon.length ? [el('div', { className: 'mwhead muted small' }, 'Time off coming up'),
        soon.map(days => el('div', { className: 'mwrow' }, el('span', { className: 'mwname' }, offChip(days),
          el('span', {}, days.length === 1 ? dayLabel(days[0].day) : `${dayLabel(days[0].day)} to ${dayLabel(days.at(-1).day)}`)),
          el('span'), el('span', { className: 'muted small' }, days[0].user_id === null ? 'Company holiday' : `${days.length} workday${days.length === 1 ? '' : 's'}`)))] : null));
}

async function tracker() {
  const from = addDays(iso(new Date()), -35);
  const weekPanel = myWeek().catch(() => null); // fetched alongside the entries; never blocks the tracker
  const entries = await api('GET', `entries?from=${from}&user=${data.me.id}`);
  const running = entries.find(e => e.end === null);
  const out = [];
  if (running) {
    // kept outside the fetched data so typed changes survive a redraw while the timer runs
    if (runForm?.id !== running.id) runForm = { ...running };
    const form = runForm;
    const clock = el('span', { className: 'time', id: 'clock', 'data-start': running.start }, duration(running.seconds));
    if (running.seconds > 8 * 3600) {
      out.push(el('div', { className: 'card bar warn' },
        `This timer has been running for ${Math.floor(running.seconds / 3600)} hours. If you forgot to stop it, stop it and then edit the end time.`));
    }
    out.push(card(el('div', { className: 'bar' }, fields(form), clock,
      button('Stop', async () => {
        // Like Clockify, a timer can start with nothing filled in, but needs these before it stops.
        const missing = [!form.description?.trim() && 'a description', !form.project_id && 'a project', !form.tag_ids?.length && 'a tag'].filter(Boolean);
        if (missing.length) throw new Error(`To stop the timer, add ${missing.join(', ').replace(/, ([^,]*)$/, ' and $1')} above. It is still running.`);
        await api('PUT', `entries/${running.id}`, payload({ ...form, end: Math.max(running.start + 1, Math.floor(Date.now() / 1000)) }));
        draft = blank();
        await refresh();
      }, 'primary'),
      button('Discard', async () => {
        if (confirm('Discard this running timer?')) { await api('DELETE', `entries/${running.id}`); await refresh(); }
      }))));
  } else {
    out.push(card(enterKey(el('div', { className: 'bar' }, fields(draft), manual ? timeInputs(draft) : null,
      button(manual ? 'Add' : 'Start', async () => {
        const now = Math.floor(Date.now() / 1000);
        const when = manual ? times(draft) : { start: now, end: null, tz: -new Date().getTimezoneOffset() };
        await api('POST', 'entries', payload({ ...draft, ...when }));
        if (manual) draft = blank();
        await refresh();
      }, 'primary'),
      button(manual ? 'Use timer' : 'Manual', () => { manual = !manual; return render(); }, 'link')))));
  }
  out.push(await weekPanel);

  const weeks = Map.groupBy(entries.filter(e => e.end !== null), e => weekOf(e.day));
  for (const week of [...weeks.keys()].sort().reverse()) {
    const list = weeks.get(week);
    const status = data.weeks.find(w => w.week === week && w.user_id === data.me.id)?.status || 'open';
    const act = action => async () => { await api('POST', 'weeks', { week, action }); await refresh(); };
    out.push(el('div', { className: 'bar' }, el('strong', {}, weekLabel(week)),
      status !== 'open' && el('span', { className: 'chip' }, status),
      !data.clockify_master && (status === 'open' || status === 'rejected') && button('Submit for approval', act('submit'), 'link'),
      !data.clockify_master && status === 'submitted' && button('Withdraw', act('withdraw'), 'link'),
      el('span', { className: 'spacer' }), 'Week total:', el('span', { className: 'time' }, duration(sum(list)))));
    const days = Map.groupBy(list, e => e.day);
    for (const [day, items] of days) {
      out.push(card(el('div', { className: 'bar head' }, dayLabel(day),
        el('span', { className: 'time' }, duration(sum(items)))), items.map(entryRow)));
    }
  }
  if (!weeks.size) out.push(card(el('div', { className: 'bar muted' }, 'No time logged in the last five weeks. Start the timer above, or switch to Manual to add past time.')));
  return out;
}

function entryRow(e) {
  if (editing?.id === e.id) {
    return enterKey(el('div', { className: 'row' }, fields(editing), timeInputs(editing),
      button('Save', async () => {
        await api('PUT', `entries/${e.id}`, payload({ ...editing, ...times(editing) }));
        editing = null;
        await refresh();
      }, 'primary'),
      button('Cancel', () => { editing = null; return render(); })));
  }
  const start = new Date(e.start * 1000), end = new Date(e.end * 1000);
  const locked = data.clockify_master && e.clockify_id; // Clockify is the master: change it there
  const startEdit = () => {
    if (locked) return say('This entry comes from Clockify. Change it in Clockify; it updates here within the hour.');
    editing = { ...e, date: iso(start), from: hhmm(start), to: hhmm(end) };
    return render();
  };
  const menu = el('details', { className: 'menu' }, el('summary', { title: 'More actions' }, '⋮'), el('div', {},
    locked ? null : button('Edit', startEdit, 'link'),
    button('Duplicate', async () => { await api('POST', 'entries', payload(e)); await refresh(); }, 'link'),
    locked ? null : button('Delete', async () => {
      if (confirm('Delete this entry?')) { await api('DELETE', `entries/${e.id}`); await refresh(); }
    }, 'link')));
  return el('div', { className: 'row' },
    el('span', { className: 'grow entry', title: locked ? 'From Clockify: change it there' : 'Click to edit', onclick: guard(startEdit) },
      e.description || el('span', { className: 'muted' }, '(no description)'), ' ',
      el('span', { style: `color:${e.color || '#777'}` }, dot(e.color), e.project || 'No project'),
      e.client ? el('span', { className: 'muted' }, ` - ${e.client}`) : null, e.task ? ` / ${e.task}` : '',
      e.requester || e.area ? el('div', { className: 'muted small' }, [e.requester, e.area].filter(Boolean).join(' · ')) : null),
    el('span', { className: 'meta' },
      locked ? el('span', { className: 'pill off', title: 'Synced from Clockify, which is the master for now' }, 'Clockify') : null,
      e.tags.map(t => el('span', { className: 'chip' }, t)),
      el('span', { className: e.billable ? 'money on' : 'money', title: e.billable ? 'Billable' : 'Not billable' }, '$'),
      el('span', { className: 'clocks' }, `${clock12(start)} - ${clock12(end)}`, iso(start) !== iso(end) ? el('sup', {}, '+1') : null),
      el('span', { className: 'time' }, duration(e.seconds)),
      button('▷', async () => {
        await api('POST', 'entries', payload({ ...e, start: Math.floor(Date.now() / 1000), end: null, tz: -new Date().getTimezoneOffset() }));
        draft = blank();
        await refresh();
      }, 'link'),
      menu));
}

function query() {
  const q = new URLSearchParams();
  for (const k of ['from', 'to', 'user', 'group', 'client', 'project', 'tag', 'billable', 'q']) if (filters[k]) q.set(k, filters[k]);
  if (filters.round) q.set('round', '1');
  return q.toString();
}
// Move the report range back or forward by its own length (whole months stay whole months).
function shiftRange(n) {
  const f = new Date(filters.from + 'T12:00'), t = new Date(filters.to + 'T12:00');
  const wholeMonth = f.getDate() === 1 && f.getMonth() === t.getMonth() && f.getFullYear() === t.getFullYear()
    && iso(new Date(t.getFullYear(), t.getMonth() + 1, 0)) === filters.to;
  if (wholeMonth) {
    filters.from = iso(new Date(f.getFullYear(), f.getMonth() + n, 1));
    filters.to = iso(new Date(f.getFullYear(), f.getMonth() + n + 1, 0));
  } else {
    const days = Math.round((t - f) / 864e5) + 1;
    filters.from = addDays(filters.from, n * days);
    filters.to = addDays(filters.to, n * days);
  }
}
// Save rows as a CSV file from the browser. Typed text cannot become a spreadsheet formula.
function download(name, rows) {
  const cell = v => {
    const typed = typeof v !== 'number'; // a negative number is not a formula
    v = String(v ?? '');
    if (typed && /^[=+\-@\t\r]/.test(v)) v = "'" + v;
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const url = URL.createObjectURL(new Blob(['﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  saveFile(name, url);
}
function saveFile(name, url) {
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function reports() {
  try { // remember the view, but not the dates (a saved "this month" would go stale)
    const { from, to, ...keep } = filters;
    localStorage.setItem('reportView', JSON.stringify({ ...keep, tab: reportTab, who: data.me.id }));
  } catch { /* private window: carry on without remembering */ }
  const entries = await api('GET', `entries?${query()}`);
  const money = data.me.can_rates;
  const set = key => v => { filters[key] = v; return render(); };
  const pick = (key, list, label) => select(list.map(x => [x.id, x.name]), filters[key], set(key), label);
  const date = key => el('input', { type: 'date', value: filters[key], onchange: guard(e => set(key)(e.target.value)) });
  const usd = n => 'USD ' + n.toFixed(2);
  const today = iso(new Date()), now = new Date(), year = today.slice(0, 4);
  const monthSpan = n => [iso(new Date(now.getFullYear(), now.getMonth() + n, 1)), iso(new Date(now.getFullYear(), now.getMonth() + n + 1, 0))];
  const ranges = { Today: [today, today], Yesterday: [addDays(today, -1), addDays(today, -1)],
    'This week': [weekOf(today), addDays(weekOf(today), 6)], 'Last week': [addDays(weekOf(today), -7), addDays(weekOf(today), -1)],
    'This month': monthSpan(0), 'Last month': monthSpan(-1), 'This year': [`${year}-01-01`, `${year}-12-31`],
    'Last year': [`${year - 1}-01-01`, `${year - 1}-12-31`] };
  const current = Object.keys(ranges).find(k => ranges[k][0] === filters.from && ranges[k][1] === filters.to) || '';
  const step = n => () => { shiftRange(n); return render(); };
  const chosen = [['user', data.users], ['group', data.groups], ['client', data.clients], ['project', data.projects], ['tag', data.tags]]
    .map(([k, list]) => list.find(x => x.id == filters[k])?.name).filter(Boolean);
  // Dates move straight away (as in Clockify); the other filters wait for "Apply filter".
  // One box showing the range ("This month" or "Dec 1, 2026 - Dec 5, 2026"); click it for quick ranges or exact dates.
  const nice = d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const dates = el('div', { className: 'range noprint' },
    el('details', { className: 'datepick' },
      el('summary', {}, el('span', { className: 'cal' }), current || (filters.from === filters.to ? nice(filters.from) : `${nice(filters.from)} - ${nice(filters.to)}`)),
      el('div', { className: 'datebody' },
        el('div', { className: 'presets' }, Object.keys(ranges).map(k =>
          button(k, () => { [filters.from, filters.to] = ranges[k]; return render(); }, k === current ? 'on' : ''))),
        el('div', { className: 'custom' }, el('div', { className: 'muted' }, 'Custom range'), date('from'), date('to')))),
    button('‹', step(-1), 'stepper'), button('›', step(1), 'stepper'));
  const staged = pending ?? Object.fromEntries(FILTER_KEYS.map(k => [k, filters[k]]));
  const waiting = () => FILTER_KEYS.some(k => staged[k] !== filters[k]);
  const applyBtn = button('Apply filter', () => { Object.assign(filters, staged); pending = null; savedId = ''; return render(); }, 'apply');
  const stage = key => v => {
    pending = staged; staged[key] = v;
    applyBtn.classList.toggle('hot', waiting());
    chip.forEach(c => c.classList.toggle('set', !!staged[c.dataset.key]));
  };
  const chipOf = (key, node) => { node.dataset.key = key; node.classList.add('chip'); if (staged[key]) node.classList.add('set'); return node; };
  const chip = [
    data.users.length > 1 ? chipOf('user', select(data.users.map(x => [x.id, x.name]), staged.user, stage('user'), 'Team')) : null,
    data.groups.length ? chipOf('group', select(data.groups.map(x => [x.id, x.name]), staged.group, stage('group'), 'Group')) : null,
    chipOf('client', select(data.clients.map(x => [x.id, x.name]), staged.client, stage('client'), 'Client')),
    chipOf('project', select(data.projects.map(x => [x.id, x.name]), staged.project, stage('project'), 'Project')),
    chipOf('tag', select(data.tags.map(x => [x.id, x.name]), staged.tag, stage('tag'), 'Tag')),
    chipOf('billable', select([['yes', 'Billable'], ['no', 'Non-billable']], staged.billable, stage('billable'), 'Status')),
    chipOf('q', el('input', { type: 'search', placeholder: 'Description', value: staged.q,
      oninput: e => stage('q')(e.target.value), onkeydown: e => { if (e.key === 'Enter') applyBtn.click(); } })),
  ].filter(Boolean);
  applyBtn.classList.toggle('hot', waiting());
  const anySet = FILTER_KEYS.some(k => filters[k]);
  const bar = el('div', { className: 'bar filters noprint' }, el('span', { className: 'muted' }, 'FILTER'), chip,
    el('span', { className: 'spacer' }),
    anySet || pending ? button('Clear', () => { pending = null; savedId = ''; Object.assign(filters, clear); return render(); }, 'link') : null,
    applyBtn);
  const printTitle = el('strong', { className: 'printonly' }, `AmplifyOps time report: ${filters.from} to ${filters.to}`
    + (chosen.length ? ` · ${chosen.join(' · ')}` : '') + (filters.round ? ' · rounded up to 15 min' : ''));
  const menu = (label, ...items) => el('details', { className: 'menu rmenu noprint' }, el('summary', {}, label),
    el('div', { className: 'menu-body' }, ...items));
  const exportsList = [
    el('a', { href: `/api/export.csv?${query()}`, title: 'Every entry, with the same columns as Clockify’s Detailed CSV' }, 'Detailed CSV (Clockify layout)'),
    button('Summary CSV', () => download(`Time_Report_Summary_${filters.from}_${filters.to}.csv`, [summaryHead, ...flat]), 'link'),
    button('Excel (summary + detailed)', async () => {
      const res = await fetch(`/api/export.xlsx?${query()}`, { method: 'POST', headers: { 'X-App': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary: [summaryHead, ...flat.map(r => r.map((v, i) => i > 2 && v !== '' ? +v : v))],
          allocation: allocRows.length ? [allocHead, ...allocRows] : null }) });
      if (!res.ok) throw new Error((await res.json()).error);
      saveFile(`Time_Report_${filters.from}_${filters.to}.xlsx`, URL.createObjectURL(await res.blob()));
    }, 'link'),
    button('Print / save as PDF', () => window.print(), 'link'),
    // Every list with its permanent ID and name (and what it belongs to), to join exports up in other tools.
    button('IDs and names (CSV)', () => {
      const name = (list, id) => list.find(x => x.id == id)?.name ?? '';
      const rows = [['Type', 'ID', 'Name', 'Belongs to', 'Belongs to ID', 'Archived'],
        ...data.clients.map(c => ['Client', String(c.id), c.name, '', '', live('clients', [c]).length ? 'No' : 'Yes']),
        ...data.projects.map(p => ['Project', String(p.id), p.name, name(data.clients, p.client_id), String(p.client_id ?? ''), p.active ? 'No' : 'Yes']),
        ...data.tasks.map(t => ['Task', String(t.id), t.name, name(data.projects, t.project_id), String(t.project_id), '']),
        ...data.tags.map(t => ['Tag', String(t.id), t.name, '', '', live('tags', [t]).length ? 'No' : 'Yes']),
        ...data.users.map(u => ['Person', String(u.id), u.name, '', '', u.active === 0 ? 'Yes' : 'No']),
        ...(data.groups || []).map(g => ['Group', String(g.id), g.name, '', '', ''])];
      download('Amplify_Time_IDs.csv', rows);
    }, 'link')];
  const exports = menu('Export ▾', ...exportsList);
  // Saved reports: a named set of filters. A named range such as "This month" stays relative; other dates are kept as picked.
  const picked = data.reports.find(r => r.id == savedId);
  const clear = { user: '', group: '', client: '', project: '', tag: '', billable: '', q: '', round: false };
  const applySaved = id => {
    savedId = id; pending = null;
    const r = data.reports.find(x => x.id == id);
    if (!r) return render();
    const { tab, range, ...s } = r.settings;
    Object.assign(filters, clear);
    for (const k of Object.keys(s)) if (k in filters && typeof s[k] === typeof filters[k]) filters[k] = s[k];
    if (ranges[range]) [filters.from, filters.to] = ranges[range];
    if (!keys[filters.group1]) filters.group1 = 'user';
    if (!keys[filters.group2]) filters.group2 = 'project';
    if (['summary', 'detailed', 'weekly'].includes(tab)) reportTab = tab;
    Object.assign(saveForm, { name: r.name, shared: !!r.shared });
    return render();
  };
  const saveView = async () => {
    const { from, to, ...keep } = filters;
    const settings = { ...keep, tab: reportTab, ...(current ? { range: current } : { from, to }) };
    savedId = String((await api('POST', 'reports', { name: saveForm.name, shared: saveForm.shared, settings })).id);
    return refresh();
  };
  // Saving is optional: a small menu for filters you use often.
  const saved = menu(picked ? `View: ${picked.name} ▾` : 'Saved views ▾',
    data.reports.length ? select(data.reports.map(r => [r.id, r.name + (r.shared ? ' (shared)' : '')]), savedId, applySaved, 'Open a saved view…') : null,
    el('div', { className: 'muted' }, 'Save the current filters:'),
    input(saveForm.name, v => { saveForm.name = v; }, { placeholder: 'Name this view', maxLength: 60 }),
    isAdmin() ? check('Share with everyone', saveForm.shared, v => { saveForm.shared = v; }) : null,
    button('Save view', saveView),
    picked && (picked.mine || isAdmin()) ? button(`Delete “${picked.name}”`, async () => {
      await api('DELETE', `reports/${picked.id}`);
      savedId = ''; saveForm.name = '';
      return refresh();
    }, 'link') : null);
  const figure = (label, value, cls = '') => el('span', { className: 'fig ' + cls }, el('small', {}, label + ':'), value);
  const totals = el('div', { className: 'totals' },
    figure('Total', duration(sum(entries)), 'lead'), figure('Billable', duration(sum(entries.filter(e => e.billable)))),
    money ? (() => { // what was earned, what it cost in people's time, and what is left
      const earned = entries.reduce((t, e) => t + e.amount, 0), spent = entries.reduce((t, e) => t + e.cost, 0);
      return [figure('Amount', usd(earned)), figure('Cost', usd(spent)),
        figure('Profit', usd(earned - spent) + (earned ? ` (${Math.round((earned - spent) / earned * 100) || 0}%)` : ''), earned - spent < 0 ? 'neg' : '')];
    })() : null,
    el('span', { className: 'spacer' }),
    el('label', { className: 'switch noprint' }, el('input', { type: 'checkbox', checked: filters.round, onchange: guard(e => set('round')(e.target.checked)) }),
      el('span', { className: 'knob' }), 'Rounding'));

  const days = [];
  for (let d = filters.from; d <= filters.to && days.length < 92; d = addDays(d, 1)) days.push(d);
  const byDay = Map.groupBy(entries, e => e.day);
  const max = Math.max(1, ...days.map(d => sum(byDay.get(d) || [])));
  const chart = el('div', { className: 'chart' }, days.map(d => el('div', { className: 'col', title: `${d}: ${duration(sum(byDay.get(d) || []))}` },
    (byDay.get(d) || []).map(e => el('div', { style: `height:${e.seconds / max * 100}%;background:${e.color || '#999'}` })))));

  for (const e of entries) { e.tag = e.tags.join(', '); e.month = e.day.slice(0, 7); }
  const keys = { user: 'User', project: 'Project', client: 'Client', description: 'Description', tag: 'Tag', task: 'Task', day: 'Date', month: 'Month' };
  const groups = [], flat = [], all = sum(entries) || 1;
  const hours = s => (s / 3600).toFixed(2);
  const billed = items => sum(items.filter(e => e.billable));
  const amount = items => items.reduce((t, e) => t + (e.amount || 0), 0);
  const cost = items => items.reduce((t, e) => t + (e.cost || 0), 0);
  // Margin is profit as a share of the amount billed; blank when nothing was billed.
  const margin = items => amount(items) ? String(Math.round((amount(items) - cost(items)) / amount(items) * 100) || 0) : '';
  const summaryHead = [keys[filters.group1], keys[filters.group2], 'Duration (h)', 'Duration (decimal)', 'Billable (decimal)',
    ...(money ? ['Amount (USD)', 'Cost (USD)', 'Profit (USD)', 'Margin (%)'] : [])];
  const line = (label, items) => [label, duration(sum(items)), hours(sum(items)), duration(billed(items)),
    `${(sum(items) / all * 100).toFixed(0)}%`, ...(money ? [usd(amount(items)), usd(cost(items)),
      el('span', { style: amount(items) - cost(items) < 0 ? 'color:#c62828;font-weight:600' : '' }, usd(amount(items) - cost(items))),
      margin(items) === '' ? '' : `${margin(items)}%`] : [])];
  const csvLine = (a, b, items) => [a, b, duration(sum(items)), hours(sum(items)), hours(billed(items)),
    ...(money ? [amount(items).toFixed(2), cost(items).toFixed(2), (amount(items) - cost(items)).toFixed(2), margin(items)] : [])];
  const first = [...Map.groupBy(entries, e => e[filters.group1] || '(none)')].sort((a, b) => a[0].localeCompare(b[0]));
  // Clicking a person or project opens their entries in the Detailed tab.
  const drillKey = { user: 'user_id', project: 'project_id' }[filters.group1];
  const drill = (name, list) => drillKey && list[0][drillKey]
    ? el('button', { type: 'button', className: 'link strong', title: 'Show these entries', textContent: name, onclick: guard(() => {
      filters[filters.group1] = String(list[0][drillKey]);
      reportTab = 'detailed'; pending = null;
      return render();
    }) })
    : el('b', {}, name);
  for (const [name, list] of first) {
    groups.push(line(drill(name, list), list));
    const subs = [...Map.groupBy(list, e => e[filters.group2] || '(none)')].sort((a, b) => sum(b[1]) - sum(a[1]));
    for (const [sub, items] of subs) {
      groups.push(line(el('span', { style: 'padding-left:24px' }, sub), items));
      flat.push(csvLine(name, sub, items));
    }
  }
  if (entries.length) {
    groups.push(line(el('b', {}, 'Total'), entries));
    flat.push(csvLine('Total', '', entries));
  }
  const palette = ['#558b2f', '#1de9b6', '#ef9a9a', '#651fff', '#90a4ae', '#9c27b0', '#03a9f4', '#00838f', '#ffb300', '#e91e63'];
  let at = 0;
  const total = sum(entries) || 1;
  const slices = first.map(([, list], i) => `${palette[i % palette.length]} ${at}% ${at += sum(list) / total * 100}%`);
  const grouping = el('div', { className: 'bar' }, 'Group by:',
    select(Object.entries(keys), filters.group1, set('group1')), select(Object.entries(keys), filters.group2, set('group2')));

  // Hours against allocation: shown when one project with an estimate is picked.
  const proj = data.projects.find(p => p.id == filters.project);
  let allocation = null;
  const allocRows = [], allocHead = [proj?.estimate_monthly ? 'Month' : 'Period', 'Logged (h)', 'Logged (decimal)', 'Allocated (decimal)', 'Remaining (decimal)', 'Used (%)'];
  if (proj?.estimate_hours && (isAdmin() || data.managed.includes(proj.id))) {
    const months = [];
    for (let d = new Date(filters.from.slice(0, 7) + '-01T12:00'); iso(d) <= filters.to && months.length < 24; d.setMonth(d.getMonth() + 1)) months.push(iso(d).slice(0, 7));
    const periods = proj.estimate_monthly ? months : ['All time'];
    const lines = periods.map(mo => {
      const monthly = mo !== 'All time';
      const s = monthly ? sum(entries.filter(e => e.day.startsWith(mo))) : (data.project_seconds?.[proj.id] || 0);
      const left = proj.estimate_hours * 3600 - s, pct = s / (proj.estimate_hours * 3600) * 100;
      const lastDay = monthly ? iso(new Date(+mo.slice(0, 4), +mo.slice(5), 0)) : '';
      const partial = monthly && (mo + '-01' < filters.from || lastDay > filters.to);
      allocRows.push([mo + (partial ? ' (part of month in range)' : ''), duration(s), +hours(s), proj.estimate_hours, +(left / 3600).toFixed(2), +pct.toFixed(0)]);
      return [mo + (partial ? ' (part of month in range)' : ''), duration(s), `${proj.estimate_hours.toFixed(2)}h`,
        el('span', { style: left < 0 ? 'color:#c62828;font-weight:600' : '' }, left < 0 ? `Over by ${duration(-left)}` : `${duration(left)} left`),
        el('div', {}, `${pct.toFixed(0)}% `, el('div', { className: 'progress' }, el('div', { style: `width:${Math.min(100, pct)}%;${pct > 100 ? 'background:#e53935' : ''}` })))];
    });
    const narrowed = filters.user || filters.group || filters.tag || filters.billable || filters.q;
    allocation = card(el('div', { className: 'bar head' }, `Hours against allocation · ${proj.name}`,
      button('Allocation CSV', () => download(`Allocation_${filters.from}_${filters.to}.csv`, [allocHead, ...allocRows]), 'link')),
      table([proj.estimate_monthly ? 'Month' : 'Period', 'Logged', 'Allocated', 'Remaining', 'Used'], lines),
      narrowed && proj.estimate_monthly ? el('div', { className: 'bar muted' }, 'Other filters are on, so this counts only the matching entries.') : null);
  }
  const span = e => e.end ? `${clock12(new Date(e.start * 1000))} - ${clock12(new Date(e.end * 1000))}` : 'running';
  const tabButtons = el('div', { className: 'tabs' }, [['summary', 'Summary'], ['detailed', 'Detailed'], ['weekly', 'Weekly']].map(([key, label]) =>
    button(label, () => {
      reportTab = key;
      if (key === 'weekly') { // this week if it is in the range, otherwise the range's first week
        filters.from = weekOf(today >= filters.from && today <= filters.to ? today : filters.from); filters.to = addDays(filters.from, 6);
      }
      return render();
    }, reportTab === key ? 'on' : '')));
  // Admins are told plainly when Clockify is not connected, because then nothing new arrives from it.
  const unlinked = isAdmin() && data.clockify && !data.clockify_master
    ? el('div', { className: 'note warn noprint' }, 'Clockify is not connected, so new Clockify time is not coming in. ',
      button('Connect it on the Clockify screen', () => { view = 'clockify'; return render(); }, 'link'))
    : null;
  const tabs = [unlinked, el('div', { className: 'bar reporttop' }, tabButtons, saved, el('span', { className: 'spacer' }), dates, exports), printTitle];
  if (reportTab === 'weekly') {
    const start = weekOf(filters.from);
    const week = [0, 1, 2, 3, 4, 5, 6].map(n => addDays(start, n));
    const inWeek = entries.filter(e => week.includes(e.day));
    const cells = list => [...week.map(d => { const s = sum(list.filter(e => e.day === d)); return s ? duration(s) : '-'; }),
      el('b', {}, duration(sum(list)))];
    const lines = [...Map.groupBy(inWeek, e => e[filters.group1] || '(none)')].map(([name, list]) => [name, ...cells(list)]);
    const move = n => () => { filters.from = addDays(start, n); filters.to = addDays(start, n + 6); return render(); };
    return [...tabs, card(bar), card(el('div', { className: 'bar head' }, button('‹ Previous week', move(-7), 'link'),
      `Week of ${start}`, button('Next week ›', move(7), 'link')),
      el('div', { className: 'bar' }, 'Rows:', select(Object.entries(keys), filters.group1, set('group1'))),
      table([keys[filters.group1], ...week.map(d => new Date(d + 'T12:00').toDateString().slice(0, 10)), 'Total'],
        [...lines, [el('b', {}, 'Total'), ...cells(inWeek)]]))];
  }
  // Detailed: one line per entry, laid out like Clockify's (what and where on the left, who/when/how long on the right).
  const usDate = d => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
  const entryRow = e => el('div', { className: 'erow' },
    el('div', { className: 'ewhat' },
      el('span', { className: 'edesc' }, e.description || '(no description)'),
      e.project ? el('span', { className: 'eproj', style: `color:${e.color || '#999'}` }, '● ', e.project + (e.task ? `: ${e.task}` : ''),
        e.client ? el('span', { className: 'muted' }, ` - ${e.client}`) : null) : el('span', { className: 'muted' }, 'No project'),
      e.requester || e.area ? el('div', { className: 'efields' }, [e.requester, e.area].filter(Boolean).join(' · ')) : null),
    el('div', { className: 'etags' }, e.tags.map(t => el('span', { className: 'etag' }, t))),
    money ? el('div', { className: 'eamt' }, (e.amount || 0).toFixed(2)) : null,
    el('div', { className: 'ebill' + (e.billable ? ' on' : ''), title: e.billable ? 'Billable' : 'Non-billable' }, '$'),
    el('div', { className: 'euser' }, e.user),
    el('div', { className: 'ewhen' }, el('div', {}, span(e)), el('div', { className: 'muted' }, usDate(e.day))),
    el('div', { className: 'edur' }, duration(e.seconds)));
  const detailed = el('div', { className: 'card elist' },
    el('div', { className: 'erow ehead' }, el('div', { className: 'ewhat' }, `Time entry · ${entries.length}`), el('div', { className: 'etags' }),
      money ? el('div', { className: 'eamt' }, 'Amount') : null, el('div', { className: 'ebill' }), el('div', { className: 'euser' }, 'User'),
      el('div', { className: 'ewhen' }, 'Time'), el('div', { className: 'edur' }, 'Duration')),
    entries.length ? entries.map(entryRow) : el('div', { className: 'note' }, 'No time matches these filters.'));
  if (reportTab === 'detailed') return [...tabs, card(bar), card(totals), detailed];
  return [...tabs, card(bar), card(totals, chart),
    card(grouping, table(['Title', 'Duration', 'Decimal', 'Billable', 'Share', ...(money ? ['Amount', 'Cost', 'Profit', 'Margin'] : [])], groups),
      entries.length ? el('div', { className: 'pie' }, el('div', { className: 'donut', style: `background:conic-gradient(${slices.join(',')})` }),
        el('div', {}, first.map(([name, list], i) => el('div', {}, dot(palette[i % palette.length]), `${name} · ${hours(sum(list))}h`)))) : null),
    allocation];
}

async function dashboard() {
  const today = iso(new Date()), month = today.slice(0, 8) + '01';
  const entries = await api('GET', `entries?from=${month < weekOf(today) ? month : weekOf(today)}&to=${today}`);
  const thisMonth = entries.filter(e => e.day >= month);
  const breakdown = (title, key) => {
    const groups = [...Map.groupBy(thisMonth, e => e[key] || '(none)')].map(([n, l]) => [n, sum(l)]).sort((a, b) => b[1] - a[1]);
    return card(el('div', { className: 'bar head' }, title), groups.length ? groups.map(([name, s]) => el('div', { className: 'row' },
      el('span', { className: 'grow' }, name),
      el('div', { className: 'progress' }, el('div', { style: `width:${s / groups[0][1] * 100}%` })),
      el('span', { className: 'time' }, duration(s)))) : el('div', { className: 'bar muted' }, 'No time yet this month.'));
  };
  const stat = (label, list) => el('div', { className: 'card stat' }, el('div', { className: 'muted' }, label),
    el('div', { className: 'big' }, duration(sum(list))));
  return [el('div', { className: 'stats' }, stat('Today', entries.filter(e => e.day === today)),
    stat('This week', entries.filter(e => e.day >= weekOf(today))), stat('This month', thisMonth),
    stat('Billable this month', thisMonth.filter(e => e.billable))),
    utilizationCard(entries, today, month),
    retainerPace(thisMonth),
    weekByPerson(entries.filter(e => e.day >= weekOf(today))),
    breakdown('This month by project', 'project'), data.users.length > 1 ? breakdown('This month by person', 'user') : null];
}
// Monthly retainers: hours used against hours sold, and where the month will end at the current pace.
// Clockify only shows the total; this says early whether a client is being over- or under-served.
function retainerPace(thisMonth) {
  const mine = data.projects.filter(p => p.active && p.estimate_hours && p.estimate_monthly && (isAdmin() || data.managed.includes(p.id)));
  if (!mine.length) return null;
  const now = new Date(), days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const gone = now.getDate() / days; // share of the month that has passed
  const rows = mine.map(p => {
    const used = sum(thisMonth.filter(e => e.project_id === p.id)) / 3600;
    const ending = used / gone, sold = p.estimate_hours;
    const [label, cls] = used > sold ? ['Over', 'pill over'] : ending > sold * 1.1 ? ['Running hot', 'pill hot']
      : ending < sold * 0.7 ? ['Behind', 'pill off'] : ['On pace', 'pill'];
    return { p, used, ending, sold, label, cls };
  }).sort((a, b) => b.ending / b.sold - a.ending / a.sold);
  return card(el('div', { className: 'bar head' }, el('span', {}, 'Retainers this month'),
      el('span', {}, `${Math.round(gone * 100)}% of the month gone`)),
    rows.map(r => el('div', { className: 'row' },
      el('span', { className: 'grow' }, dot(r.p.color), r.p.name, el('span', { className: 'muted' }, ` - ${r.p.client}`)),
      el('span', { className: r.cls }, r.label),
      el('div', { className: 'progress', title: `${Math.round(r.used / r.sold * 100)}% used` },
        el('div', { style: `width:${Math.min(100, r.used / r.sold * 100)}%;${r.used > r.sold ? 'background:#c62828' : ''}` })),
      el('span', { className: 'time' }, `${r.used.toFixed(1)}h of ${r.sold}h`),
      el('span', { className: 'muted small', style: 'min-width:150px;text-align:right' }, `heading for ${r.ending.toFixed(1)}h`))));
}
// Utilization: billable hours against each person's available hours, next to the team target.
// Available hours = weekly hours / 5 for each workday (Monday to Friday) so far. The team line adds everyone up.
let utilPeriod = 'month';
// Hours off for one person between two days (company holidays count for everyone). A full day = their week / 5.
const hoursOff = (id, weekHours, from, to) => (data.time_off || [])
  .filter(t => t.day >= from && t.day <= to && (t.user_id === null || t.user_id === id))
  .reduce((n, t) => n + Math.min(t.hours ?? weekHours / 5, weekHours / 5), 0);
function utilizationCard(entries, today, month) {
  const u = data.utilization || { target: 75, hours: 40, weekly: {} };
  const from = utilPeriod === 'week' ? weekOf(today) : month;
  const list = entries.filter(e => e.day >= from && e.end !== null);
  const days = workdays(from, today);
  const people = data.users.filter(p => p.active && (isAdmin() || p.id === data.me.id || data.team.includes(p.id)));
  const weekly = p => u.weekly[p.id] ?? u.hours;
  const rows = people.map(p => {
    const mine = list.filter(e => e.user_id === p.id);
    const tracked = sum(mine) / 3600, billable = sum(mine.filter(e => e.billable)) / 3600;
    const capacity = Math.max(0, weekly(p) / 5 * days - hoursOff(p.id, weekly(p), from, today));
    const util = capacity ? billable / capacity * 100 : null, load = capacity ? tracked / capacity * 100 : null;
    const [label, cls] = util === null ? ['Not counted', 'pill off']
      : load > 110 ? ['Overloaded', 'pill over'] : util < u.target - 10 ? ['Has room', 'pill room'] : util > u.target + 15 ? ['Stretched', 'pill hot'] : ['On target', 'pill'];
    return { p, tracked, billable, capacity, util, load, label, cls };
  }).sort((a, b) => (b.util ?? -1) - (a.util ?? -1));
  const counted = rows.filter(r => r.capacity);
  const cap = counted.reduce((n, r) => n + r.capacity, 0), bill = counted.reduce((n, r) => n + r.billable, 0);
  const tracked = counted.reduce((n, r) => n + r.tracked, 0);
  const team = cap ? bill / cap * 100 : 0;
  // a bar from 0 to 120%, with a line where the target sits
  const meter = (pct, big) => el('div', { className: 'umeter' + (big ? ' big' : '') },
    el('div', { className: 'ufill' + (pct >= u.target ? ' good' : ''), style: `width:${Math.min(100, pct / 1.2)}%` }),
    el('div', { className: 'utarget', style: `left:${u.target / 1.2}%`, title: `Target ${u.target}%` }));
  const save = body => async () => { data.utilization = await api('PUT', 'utilization', body); return render(); };
  const numberBox = (value, set, title, width = 56, placeholder = '') => el('input', { type: 'number', min: 0, step: 'any', value, title, placeholder, style: `width:${width}px`,
    onchange: guard(e => set(e.target.value)) });
  const head = el('div', { className: 'utop' },
    el('div', { className: 'ubig' }, el('small', {}, 'Team utilization'), el('b', {}, cap ? `${team.toFixed(0)}%` : '-'),
      el('span', { className: 'muted small' }, `target ${u.target}%`)),
    el('div', { className: 'umid' }, meter(team, true),
      el('div', { className: 'muted small' }, `${bill.toFixed(1)}h billable of ${cap.toFixed(0)}h available  ·  ${tracked.toFixed(1)}h tracked  ·  ${days} workday${days === 1 ? '' : 's'}`)),
    isAdmin() ? el('div', { className: 'uset' },
      el('label', {}, 'Target', numberBox(u.target, v => save({ target: v })(), 'Team billable target (%)'), '%'),
      el('label', {}, 'Standard week', numberBox(u.hours, v => save({ hours: v })(), 'Hours a week for anyone without their own'), 'h')) : null);
  return card(el('div', { className: 'bar head' }, el('span', {}, 'Utilization'),
      el('span', { className: 'seg' }, ['week', 'month'].map(k => button(k === 'week' ? 'This week' : 'This month', () => { utilPeriod = k; return render(); }, utilPeriod === k ? 'on' : '')))),
    head,
    el('div', { className: 'urows' },
      el('div', { className: 'urow uhead' }, el('span', {}, 'Person'), el('span', {}, 'Week'), el('span', {}, 'Tracked'), el('span', {}, 'Billable'),
        el('span', {}, 'Utilization'), el('span', {}, '')),
      rows.map(r => el('div', { className: 'urow' },
        el('span', {}, r.p.name),
        isAdmin() ? el('span', {}, numberBox(u.weekly[r.p.id] ?? '', v => save({ user_id: r.p.id, weekly: v })(), `${r.p.name}: hours a week (blank = standard ${u.hours}h)`, 52, String(u.hours)),
          el('span', { className: 'muted small' }, 'h')) : el('span', {}, `${weekly(r.p)}h`),
        el('span', { className: 'time' }, `${r.tracked.toFixed(1)}h`),
        el('span', { className: 'time' }, `${r.billable.toFixed(1)}h`),
        el('span', { className: 'ucell' }, r.util === null ? '-' : [meter(r.util), el('span', { className: 'time' }, `${r.util.toFixed(0)}%`)]),
        el('span', {}, el('span', { className: r.cls, title: r.load === null ? '' : `${r.load.toFixed(0)}% of available hours tracked` }, r.label))))),
    el('div', { className: 'note' }, 'Utilization is billable hours divided by available hours so far (time off and company holidays are taken out). Has room: more than 10 points under target. Overloaded: more than 110% of available hours tracked. Set someone’s week to 0 to leave them out of the team total.'));
}
// For anyone who sees other people's time: who has logged what this week, with the people who have logged nothing on top.
function weekByPerson(week) {
  const people = data.users.filter(u => u.active && (isAdmin() || u.id === data.me.id || data.team.includes(u.id)));
  if (people.length < 2) return null;
  const hours = new Map(people.map(u => [u.id, 0]));
  for (const e of week) if (hours.has(e.user_id)) hours.set(e.user_id, hours.get(e.user_id) + e.seconds);
  const most = Math.max(1, ...hours.values());
  const none = people.filter(u => !hours.get(u.id)).length;
  return card(el('div', { className: 'bar head' }, el('span', {}, 'This week by person'),
      el('span', {}, none ? `${none} of ${people.length} have not logged time yet` : 'Everyone has logged time')),
    people.sort((a, b) => hours.get(a.id) - hours.get(b.id) || a.name.localeCompare(b.name)).map(u => el('div', { className: 'row' },
      el('span', { className: 'grow' }, u.name),
      hours.get(u.id) ? el('div', { className: 'progress' }, el('div', { style: `width:${hours.get(u.id) / most * 100}%` }))
        : el('span', { className: 'pill off' }, 'No time yet'),
      el('span', { className: 'time' }, duration(hours.get(u.id))))));
}

// ---------- Approvals, as in Clockify: Pending, Unsubmitted and Archive tabs, weeks grouped, bulk approve, reminders ----------
const apv = { tab: 'pending', sort: 'date', person: '', show: 'all', week: '', bare: false, open: '', sel: new Set() };
const weekSpan = w => {
  const f = d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return `${f(w)} - ${f(addDays(w, 6))}`;
};
// Who approves someone: their team managers (one by one or through a group), otherwise the admins.
function approversOf(id) {
  const ids = new Set([...(data.team_managers || []).filter(m => m.user_id === id).map(m => m.manager_id),
    ...(data.group_managers || []).filter(g => (data.group_members || []).some(m => m.group_id === g.group_id && m.user_id === id)).map(g => g.user_id)]);
  ids.delete(id);
  return [...ids].map(x => data.users.find(u => u.id === x)?.name).filter(Boolean).join(', ') || '-';
}
async function approvals() {
  const today = iso(new Date());
  apv.week ||= addDays(weekOf(today), -7);
  const nameOf = id => data.users.find(u => u.id === id)?.name || '?';
  const inClockify = !!data.clockify_master; // while Clockify is the master, approving happens there and statuses are copied here hourly
  const mineToApprove = id => !inClockify && (isAdmin() || (data.team.includes(id) && id !== data.me.id));
  const people = data.users.filter(u => u.active && (isAdmin() || data.team.includes(u.id)));
  const status = (id, week) => data.weeks.find(w => w.user_id === id && w.week === week)?.status || 'open';
  const keyOf = r => `${r.user_id}|${r.week}`;
  const redraw = () => render();
  const tab = k => () => { apv.tab = k; apv.sel.clear(); apv.open = ''; return redraw(); };

  // the rows for this tab
  let rows;
  if (apv.tab === 'unsubmitted') {
    const totals = await api('GET', `weektotals?from=${apv.week}&to=${addDays(apv.week, 6)}`);
    rows = people.map(u => ({ user_id: u.id, week: apv.week, seconds: totals.find(t => t.user_id === u.id)?.seconds || 0, status: status(u.id, apv.week) }))
      .filter(r => (r.status === 'open' || r.status === 'rejected') && (apv.bare || r.seconds > 0));
  } else {
    const wanted = data.weeks.filter(w => (apv.tab === 'pending' ? w.status === 'submitted' : (w.status === 'approved' || w.status === 'rejected'))
      && (apv.tab === 'pending' || apv.show === 'all' || w.status === apv.show) && (isAdmin() || data.team.includes(w.user_id)));
    const from = wanted.map(w => w.week).sort()[0];
    const totals = from ? await api('GET', `weektotals?from=${from}&to=${today}`) : [];
    rows = wanted.map(w => ({ user_id: w.user_id, week: w.week, status: w.status, seconds: totals.find(t => t.user_id === w.user_id && t.week === w.week)?.seconds || 0 }));
  }
  if (apv.person) rows = rows.filter(r => r.user_id == apv.person);
  for (const k of [...apv.sel]) if (!rows.some(r => keyOf(r) === k)) apv.sel.delete(k);
  const chosen = rows.filter(r => apv.sel.has(keyOf(r)));
  const act = async (list, action) => {
    for (const r of list) await api('POST', 'weeks', { week: r.week, user_id: r.user_id, action });
    apv.sel.clear(); await refresh();
    say(`${action === 'approve' ? 'Approved' : 'Rejected'}: ${list.length} timesheet${list.length === 1 ? '' : 's'}.`, true);
  };
  const remind = async (kind, list) => {
    if (!list.length) throw new Error('Nobody to remind.');
    const out = await api('POST', 'remind', { kind, user_ids: [...new Set(list.map(r => r.user_id))], weeks: [...new Set(list.map(r => r.week))] });
    say(out.problems.length ? out.problems[0] : `Reminder sent${out.emails ? ` (${out.emails} email${out.emails === 1 ? '' : 's'})` : ''}${out.slack ? ' and posted to Slack' : ''}.`, !out.problems.length);
  };

  // toolbar
  const team = select(people.map(u => [u.id, u.name]), apv.person, v => { apv.person = v; return redraw(); }, 'Team');
  const sort = select([['date', 'Sort by: Date'], ['user', 'Sort by: User']], apv.sort, v => { apv.sort = v; return redraw(); });
  const which = chosen.length ? chosen : rows;
  const tools = apv.tab === 'pending'
    ? [sort, team, el('span', { className: 'spacer' }),
      chosen.length && !inClockify ? button(`Reject (${chosen.length})`, () => confirm(`Reject ${chosen.length} timesheet(s)? They open again for changes.`) && act(chosen, 'reject'), 'outline danger') : null,
      button('Remind to approve', () => remind('approve', which), 'outline'),
      rows.some(r => mineToApprove(r.user_id)) ? button(chosen.length ? `Approve (${chosen.length})` : 'Approve all', () => act(which.filter(r => mineToApprove(r.user_id)), 'approve'), 'primary') : null]
    : apv.tab === 'unsubmitted'
      ? [el('span', { className: 'datebox' }, el('span', { className: 'cal' }), weekSpan(apv.week)),
        button('‹', () => { apv.week = addDays(apv.week, -7); return redraw(); }, 'stepper'),
        button('›', () => { apv.week = addDays(apv.week, 7); return redraw(); }, 'stepper'),
        team, el('span', { className: 'spacer' }), button(chosen.length ? `Remind to submit (${chosen.length})` : 'Remind to submit', () => remind('submit', which), 'outline')]
      : [sort, team, select([['all', 'Show all'], ['approved', 'Approved'], ['rejected', 'Rejected']], apv.show, v => { apv.show = v; return redraw(); }),
        el('span', { className: 'spacer' }),
        chosen.some(r => r.status === 'approved') && !inClockify ? button(`Withdraw approval (${chosen.filter(r => r.status === 'approved').length})`,
          () => confirm('Withdraw approval? Those weeks open again for changes.') && act(chosen.filter(r => r.status === 'approved'), 'reject'), 'outline danger') : null];

  // the expanded week: that person's entries, day by day
  let detail = null;
  if (apv.open) {
    const [uid, week] = apv.open.split('|');
    const entries = (await api('GET', `entries?from=${week}&to=${addDays(week, 6)}&user=${uid}`)).sort((a, b) => a.start - b.start);
    detail = el('div', { className: 'apvdetail' }, entries.length ? entries.map(e => el('div', { className: 'apvline' },
      el('span', { className: 'muted' }, dayLabel(e.day)), el('span', { className: 'grow' }, e.description || '(no description)'),
      el('span', { style: `color:${e.color || '#999'}` }, e.project || 'No project'), el('span', { className: 'muted small' }, e.tags.join(', ')),
      el('span', { className: 'time' }, duration(e.seconds)))) : el('div', { className: 'muted' }, 'No entries.'));
  }

  const cols = apv.tab === 'pending' ? ['User', 'Approver', 'Time', ''] : apv.tab === 'unsubmitted' ? ['User', 'Time', 'Status', ''] : ['User', 'Time', 'Status', ''];
  const line = r => {
    const k = keyOf(r), open = apv.open === k;
    const pill = r.status === 'approved' ? el('span', { className: 'apill ok' }, 'Approved') : r.status === 'rejected' ? el('span', { className: 'apill no' }, 'Rejected')
      : r.status === 'submitted' ? el('span', { className: 'apill wait' }, 'Pending') : el('span', { className: 'apill' }, r.seconds ? 'Not submitted' : 'No time');
    const actions = apv.tab === 'pending' && mineToApprove(r.user_id)
      ? [button('Approve', () => act([r], 'approve'), 'link'), button('Reject', () => act([r], 'reject'), 'link danger')]
      : apv.tab === 'archive' && r.status === 'approved' && mineToApprove(r.user_id) ? [button('Withdraw approval', () => confirm('Withdraw this approval? The week opens again for changes.') && act([r], 'reject'), 'link')]
        : apv.tab === 'unsubmitted' ? [button('Remind', () => remind('submit', [r]), 'link')] : [];
    return [el('div', { className: 'trow apvrow' + (open ? ' picked' : '') },
      el('div', { className: 'pcheck' }, el('input', { type: 'checkbox', checked: apv.sel.has(k), onchange: e => { e.target.checked ? apv.sel.add(k) : apv.sel.delete(k); redraw(); } })),
      el('div', { className: 'acol', style: 'flex:1.4' }, el('button', { type: 'button', className: 'link strong', title: 'Show the entries', onclick: () => { apv.open = open ? '' : k; redraw(); } },
        (open ? '▾ ' : '▸ ') + nameOf(r.user_id))),
      apv.tab === 'pending' ? el('div', { className: 'acol muted' }, approversOf(r.user_id)) : null,
      el('div', { className: 'acol time' }, duration(r.seconds)),
      apv.tab === 'pending' ? null : el('div', { className: 'acol' }, pill),
      el('div', { className: 'acol aact' }, ...actions)), open ? detail : null];
  };
  // group by week (newest first) or by person
  const groups = apv.sort === 'user'
    ? groupBy([...rows].sort((a, b) => nameOf(a.user_id).localeCompare(nameOf(b.user_id)) || b.week.localeCompare(a.week)), r => nameOf(r.user_id))
    : groupBy([...rows].sort((a, b) => b.week.localeCompare(a.week) || nameOf(a.user_id).localeCompare(nameOf(b.user_id))), r => weekSpan(r.week));
  const block = ([title, list]) => {
    const all = list.every(r => apv.sel.has(keyOf(r)));
    return el('div', { className: 'card tlist apvgroup' }, el('div', { className: 'tbarhead' }, el('span', {}, title)),
      el('div', { className: 'trow thead' },
        el('div', { className: 'pcheck' }, el('input', { type: 'checkbox', checked: all, onchange: e => { for (const r of list) e.target.checked ? apv.sel.add(keyOf(r)) : apv.sel.delete(keyOf(r)); redraw(); } })),
        el('div', { className: 'acol', style: 'flex:1.4' }, apv.sort === 'user' ? 'Week' : 'User'),
        ...cols.slice(1).map(c => el('div', { className: 'acol' + (c ? '' : ' aact') }, c))),
      list.flatMap(r => {
        const out = line(r);
        if (apv.sort === 'user') out[0].children[1].firstChild.textContent = (apv.open === keyOf(r) ? '▾ ' : '▸ ') + weekSpan(r.week);
        return out;
      }));
  };
  const empty = { pending: 'Nothing is waiting for approval.', unsubmitted: apv.bare ? 'Everyone has submitted this week.' : 'Nobody with time this week is missing a submission.', archive: 'No approved or rejected timesheets yet.' }[apv.tab];
  return [el('div', { className: 'ttabs' }, button('Pending', tab('pending'), apv.tab === 'pending' ? 'on' : ''),
      button('Unsubmitted', tab('unsubmitted'), apv.tab === 'unsubmitted' ? 'on' : ''), button('Archive', tab('archive'), apv.tab === 'archive' ? 'on' : '')),
    el('div', { className: 'tabbody' },
      inClockify ? el('div', { className: 'note apvsync' }, 'Clockify is the master for now: submit, approve and reject there. Statuses are copied here every hour. Reminders still work from here.') : null,
      el('div', { className: 'bar apvtools' }, ...tools),
      groups.length ? groups.map(block) : el('div', { className: 'note' }, empty),
      apv.tab === 'unsubmitted' ? el('div', { className: 'divider' }, button(apv.bare ? 'Hide users without time' : 'Show users without time', () => { apv.bare = !apv.bare; return redraw(); }, 'outline small')) : null),
    el('div', { className: 'note' }, apv.tab === 'pending' ? 'Click a name to see that week’s entries. Approving locks the week; rejecting opens it again for changes. Reminders go by the email and Slack set up on the Notifications screen.'
      : apv.tab === 'unsubmitted' ? 'People who have not sent this week in for approval yet (open or rejected).' : 'Weeks already decided. Withdrawing an approval opens the week again.')];
}

// ---------- Projects, laid out like Clockify's: filters, a table you can edit in place, bulk changes, a create pop-up ----------
let projectForm = null, newProject = null, renaming = null;
const projFilter = { status: 'active', client: '', access: '', budget: '', q: '' };
const picked = new Set();
const favKey = () => `fav-projects-${data.me.id}`;
const favorites = () => { try { return JSON.parse(localStorage.getItem(favKey()) || '[]'); } catch { return []; } };
// Saves one project with a change, keeping everything else as it is (people and managers stay untouched).
const saveProjectChange = (p, change) => api('PUT', `projects/${p.id}`, {
  name: p.name, client_id: p.client_id, color: p.color, private: p.private, estimate_hours: p.estimate_hours,
  estimate_monthly: p.estimate_monthly, custom_fields: p.custom_fields, active: p.active, ...change });
const modal = (title, close, ...body) => el('div', { className: 'overlay', onclick: e => { if (e.target.classList.contains('overlay')) close(); } },
  el('div', { className: 'modal' }, el('div', { className: 'modalhead' }, el('span', {}, title),
    el('button', { type: 'button', className: 'iconbtn', textContent: '✕', title: 'Close', onclick: guard(close) })), ...body));

async function projects() {
  const admin = isAdmin(), money = data.me.can_rates;
  const mine = p => admin || data.managed.includes(p.id);
  const f = projFilter, favs = favorites(), templates = data.project_templates || [];
  const ids = (list, p) => (list || []).filter(m => m.project_id === p.id).map(m => m.user_id);
  const shown = data.projects.filter(p => {
    if (f.status !== 'all' && (f.status === 'active') !== !!p.active) return false;
    if (f.client && p.client_id != f.client) return false;
    if (f.access && (f.access === 'private') !== !!p.private) return false;
    if (f.budget === 'monthly' ? !(p.estimate_hours && p.estimate_monthly) : f.budget === 'fixed' ? !(p.estimate_hours && !p.estimate_monthly) : f.budget === 'none' ? !!p.estimate_hours : false) return false;
    return !f.q || p.name.toLowerCase().includes(f.q.toLowerCase()) || (p.client || '').toLowerCase().includes(f.q.toLowerCase());
  }).sort((a, b) => favs.includes(b.id) - favs.includes(a.id));
  for (const id of [...picked]) if (!shown.some(p => p.id === id && mine(p))) picked.delete(id);
  const redraw = () => render();
  const clients = live('clients', data.clients).map(c => [c.id, c.name]);

  // --- filter bar (applies as you choose)
  const opt = (value, set, options) => select(options, value, v => { set(v); return redraw(); });
  const filterBar = el('div', { className: 'card filterbar' }, el('span', { className: 'flabel' }, 'Filter'),
    opt(f.status, v => f.status = v, [['active', 'Active'], ['archived', 'Archived'], ['all', 'All']]),
    opt(f.client, v => f.client = v, [['', 'Client'], ...clients]),
    opt(f.access, v => f.access = v, [['', 'Access'], ['public', 'Public'], ['private', 'Private']]),
    opt(f.budget, v => f.budget = v, [['', 'Budget'], ['monthly', 'Monthly retainer'], ['fixed', 'Fixed estimate'], ['none', 'No estimate']]),
    el('input', { type: 'search', className: 'search grow', placeholder: 'Find by name or client', value: f.q,
      oninput: e => { f.q = e.target.value; clearTimeout(f.t); f.t = setTimeout(() => redraw().then(() => $('main').querySelector('.filterbar .search')?.focus()), 250); } }),
    Object.entries(f).some(([k, v]) => k !== 't' && v && !(k === 'status' && v === 'active'))
      ? button('Clear filters', () => { Object.assign(projFilter, { status: 'active', client: '', access: '', budget: '', q: '' }); return redraw(); }, 'link') : null);

  // --- bulk bar, shown when rows are ticked
  const chosen = shown.filter(p => picked.has(p.id));
  const bulk = async (label, change) => {
    for (const p of chosen) await saveProjectChange(p, typeof change === 'function' ? change(p) : change);
    picked.clear(); await refresh(); say(`${label}: ${chosen.length} project${chosen.length === 1 ? '' : 's'}.`, true);
  };
  const bulkBar = chosen.length ? el('div', { className: 'bulkbar' }, el('b', {}, `${chosen.length} selected`),
    admin ? select(clients, '', v => v && bulk('Client changed', { client_id: +v }), 'Change client ▾') : null,
    button('Make public', () => bulk('Made public', { private: 0 }), 'link'),
    button('Make private', () => bulk('Made private', { private: 1 }), 'link'),
    el('label', { className: 'small' }, 'Colour', el('input', { type: 'color', value: chosen[0].color, onchange: guard(e => bulk('Colour changed', { color: e.target.value })) })),
    el('label', { className: 'small' }, 'Estimate', el('input', { type: 'number', min: 0, placeholder: 'hours', style: 'width:80px',
      onchange: guard(e => bulk('Estimate changed', { estimate_hours: e.target.value })) })),
    chosen.some(p => p.active) ? button('Archive', async () => { if (confirm(`Archive ${chosen.filter(p => p.active).length} project(s)? Their time stays in reports.`)) await bulk('Archived', { active: 0 }); }, 'link danger') : null,
    chosen.some(p => !p.active) ? button('Restore', () => bulk('Restored', { active: 1 }), 'link') : null,
    el('span', { className: 'spacer' }), button('Clear selection', () => { picked.clear(); return redraw(); }, 'link')) : null;

  // --- the table
  const editable = shown.filter(mine);
  const all = editable.length && editable.every(p => picked.has(p.id));
  const usd = n => `USD ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const row = p => {
    const can = mine(p), hours = (data.project_seconds?.[p.id] || 0) / 3600;
    const pct = p.estimate_hours ? hours / p.estimate_hours * 100 : null;
    const fav = favs.includes(p.id);
    const nameCell = renaming === p.id
      ? el('input', { value: p.name, className: 'inlinename', onkeydown: e => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { renaming = null; redraw(); } },
        onblur: guard(async e => { const v = e.target.value.trim(); renaming = null; if (v && v !== p.name) { await saveProjectChange(p, { name: v }); await refresh(); } else await redraw(); }) })
      : el('span', { className: can ? 'editable' : '', title: can ? 'Click to rename' : '', onclick: can ? () => { renaming = p.id; redraw().then(() => $('main').querySelector('.inlinename')?.focus()); } : null },
        el('span', { className: 'pdot', style: `background:${p.color}` }), p.name);
    const more = can ? el('details', { className: 'menu' }, el('summary', { title: 'More actions' }, '⋮'), el('div', { className: 'menuwide' },
      button('Edit details, people and tasks', () => { projectForm = { ...p, member_ids: ids(data.members, p), ...(admin ? { manager_ids: ids(data.managers, p) } : {}) }; return redraw(); }, 'link'),
      admin ? button(templates.includes(p.id) ? 'Remove as template' : 'Set as template', async () => {
        data.project_templates = await api('PUT', 'templates', { ids: templates.includes(p.id) ? templates.filter(x => x !== p.id) : [...templates, p.id] }); await redraw();
      }, 'link') : null,
      button(p.active ? 'Archive' : 'Restore', async () => { await saveProjectChange(p, { active: p.active ? 0 : 1 }); await refresh(); }, p.active ? 'link danger' : 'link'))) : null;
    return el('div', { className: 'trow' + (p.active ? '' : ' archived') + (picked.has(p.id) ? ' picked' : '') },
      el('div', { className: 'pcheck' }, can ? el('input', { type: 'checkbox', checked: picked.has(p.id), onchange: e => { e.target.checked ? picked.add(p.id) : picked.delete(p.id); redraw(); } }) : null),
      el('div', { className: 'pname' }, nameCell, templates.includes(p.id) ? el('span', { className: 'rbadge soft' }, 'Template') : null,
        p.active ? null : el('span', { className: 'muted small' }, ' archived'), el('span', { className: 'idtag' }, `ID ${p.id}`)),
      el('div', { className: 'pclient' }, admin ? select(clients.some(([id]) => id === p.client_id) ? clients : [[p.client_id, p.client], ...clients], p.client_id,
        async v => { await saveProjectChange(p, { client_id: +v }); await refresh(); }) : p.client),
      el('div', { className: 'ptracked' }, can ? el('div', {}, el('div', {}, `${hours.toFixed(2)}h`, p.estimate_monthly && p.estimate_hours ? el('span', { className: 'muted', title: 'Resets every month' }, ' ↻') : null),
        p.estimate_hours ? el('div', { className: 'muted small' }, `of ${Number(p.estimate_hours).toFixed(2)}h`) : null) : ''),
      money ? el('div', { className: 'pamount' }, usd(data.project_amounts?.[p.id])) : null,
      el('div', { className: 'pprogress' }, pct === null || !can ? '-' : el('div', { className: 'pbar' }, el('span', { className: 'small' }, `${pct.toFixed(2)}%`),
        el('div', { className: 'progress' }, el('div', { style: `width:${Math.min(100, pct)}%;${pct > 100 ? 'background:#e53935' : ''}` })))),
      el('div', { className: 'paccess' }, can ? select([['0', 'Public'], ['1', 'Private']], String(p.private ? 1 : 0),
        async v => { await saveProjectChange(p, { private: +v }); await refresh(); }) : (p.private ? 'Private' : 'Public')),
      el('div', { className: 'pstar' }, el('button', { type: 'button', className: 'iconbtn' + (fav ? ' on' : ''), textContent: fav ? '★' : '☆', title: fav ? 'Unpin from the top' : 'Pin to the top',
        onclick: () => { localStorage.setItem(favKey(), JSON.stringify(fav ? favs.filter(x => x !== p.id) : [...favs, p.id])); redraw(); } })),
      el('div', { className: 'tmore' }, more));
  };
  const exportCsv = () => download('Amplify_Time_Projects.csv', [['ID', 'Name', 'Client', 'Client ID', 'Tracked (h)', 'Estimate (h)', 'Resets monthly', ...(money ? ['Amount (USD)'] : []), 'Access', 'Archived'],
    ...shown.map(p => [String(p.id), p.name, p.client, String(p.client_id), ((data.project_seconds?.[p.id] || 0) / 3600).toFixed(2), p.estimate_hours ?? '',
      p.estimate_monthly ? 'Yes' : 'No', ...(money ? [String(data.project_amounts?.[p.id] || 0)] : []), p.private ? 'Private' : 'Public', p.active ? 'No' : 'Yes'])]);
  const list = el('div', { className: 'card tlist' },
    el('div', { className: 'tbarhead' }, el('span', {}, `Projects (${shown.length})`), button('Export ▾', exportCsv, 'link')),
    el('div', { className: 'trow thead' },
      el('div', { className: 'pcheck' }, editable.length ? el('input', { type: 'checkbox', checked: all, title: 'Select all',
        onchange: e => { for (const p of editable) e.target.checked ? picked.add(p.id) : picked.delete(p.id); redraw(); } }) : null),
      el('div', { className: 'pname' }, 'Name'), el('div', { className: 'pclient' }, 'Client'), el('div', { className: 'ptracked' }, 'Tracked'),
      money ? el('div', { className: 'pamount' }, 'Amount') : null, el('div', { className: 'pprogress' }, 'Progress'),
      el('div', { className: 'paccess' }, 'Access'), el('div', { className: 'pstar' }), el('div', { className: 'tmore' })),
    shown.length ? shown.map(row) : el('div', { className: 'note' }, 'No projects match these filters.'));

  // --- "Create new project" pop-up, like Clockify's
  const n = newProject;
  const create = n && modal('Create new project', () => { newProject = null; return redraw(); },
    enterKey(el('div', { className: 'modalbody' },
      el('div', { className: 'mrow' }, input(n.name, v => n.name = v, { placeholder: 'Enter project name', className: 'grow', autofocus: true }),
        select(clients, n.client_id, v => n.client_id = v, 'Select client')),
      el('div', { className: 'mrow' }, el('input', { type: 'color', value: n.color, title: 'Colour', onchange: e => n.color = e.target.value }),
        check('Public', !n.private, v => { n.private = !v; }),
        select(templates.map(id => data.projects.find(p => p.id === id)).filter(Boolean).map(p => [p.id, p.name]), n.template, v => n.template = v, 'No template')),
      el('div', { className: 'mfoot' }, button('Cancel', () => { newProject = null; return redraw(); }, 'link'),
        button('Create', async () => {
          const from = data.projects.find(p => p.id == n.template);
          const body = { name: n.name, client_id: n.client_id, color: n.color, private: n.private, active: 1,
            ...(from ? { estimate_hours: from.estimate_hours, estimate_monthly: from.estimate_monthly, custom_fields: from.custom_fields,
              member_ids: ids(data.members, from), manager_ids: ids(data.managers, from) } : {}) };
          const { id } = await api('POST', 'projects', body);
          if (from) for (const t of data.tasks.filter(t => t.project_id === from.id)) await api('POST', 'tasks', { project_id: id, name: t.name });
          newProject = null; await refresh(); say('Project created.', true);
        }, 'primary')))));

  // --- full details (estimate, custom fields, who has access, managers, tasks), from the ⋮ menu
  const d = projectForm;
  const details = d && modal(`Edit ${d.name}`, () => { projectForm = null; return redraw(); },
    el('div', { className: 'modalbody' },
      el('div', { className: 'mrow' }, input(d.name, v => d.name = v, { placeholder: 'Project name', className: 'grow' }),
        admin ? select(live('clients', data.clients, d.client_id).map(c => [c.id, c.name]), d.client_id, v => d.client_id = v, 'Client') : null,
        el('input', { type: 'color', value: d.color, onchange: e => d.color = e.target.value })),
      el('div', { className: 'mrow' }, el('label', {}, 'Estimate', input(d.estimate_hours, v => d.estimate_hours = v, { type: 'number', min: 0, placeholder: 'hours', style: 'width:90px' }), 'h'),
        check('Resets every month (retainer)', d.estimate_monthly, v => d.estimate_monthly = v)),
      el('div', { className: 'mrow' }, check('Requester / Delivery Area fields', d.custom_fields, v => d.custom_fields = v),
        check('Private', d.private, v => d.private = v), check('Active', d.active, v => d.active = v)),
      el('div', { className: 'msection' }, el('div', { className: 'muted small' }, 'Access when private'),
        el('div', { className: 'mwrap' }, data.users.filter(u => u.active && u.role === 'member').map(u =>
          check(u.name, d.member_ids.includes(u.id), on => d.member_ids = on ? [...d.member_ids, u.id] : d.member_ids.filter(x => x !== u.id))),
        data.groups.map(g => button(`+ ${g.name} group`, () => {
          d.member_ids = [...new Set([...d.member_ids, ...data.group_members.filter(m => m.group_id === g.id).map(m => m.user_id)])];
          return redraw();
        }, 'link')))),
      admin ? el('div', { className: 'msection' }, el('div', { className: 'muted small' }, 'Project managers'),
        el('div', { className: 'mwrap' }, data.users.filter(u => u.active).map(u =>
          check(u.name, d.manager_ids.includes(u.id), on => d.manager_ids = on ? [...d.manager_ids, u.id] : d.manager_ids.filter(x => x !== u.id))))) : null,
      el('div', { className: 'msection' }, el('div', { className: 'muted small' }, 'Tasks'),
        el('div', { className: 'mwrap' }, data.tasks.filter(t => t.project_id === d.id).map(t => el('span', { className: 'chip' }, t.name)),
          button('+ Add task', async () => { const name = prompt('Task name'); if (name) { await api('POST', 'tasks', { project_id: d.id, name }); await refresh(); } }, 'link'))),
      el('div', { className: 'mfoot' }, button('Cancel', () => { projectForm = null; return redraw(); }, 'link'),
        button('Save', async () => { await api('PUT', `projects/${d.id}`, d); projectForm = null; await refresh(); say('Project saved.', true); }, 'primary'))));

  return [admin ? el('div', { className: 'bar righttop pagetop' }, el('span', { className: 'spacer' }),
      button('Create new project', () => { newProject = { name: '', client_id: '', color: '#03a9f4', private: 0, template: '' }; return redraw().then(() => $('main').querySelector('.modal input')?.focus()); }, 'primary')) : null,
    filterBar, bulkBar, list,
    el('div', { className: 'note' }, 'Click a name to rename it; change client or access right in the table. Tick rows to change several at once. ★ pins a project to the top for you.'),
    create, details];
}

// ---------- Team: Members, Groups and Reminders tabs, laid out like Clockify's ----------
const newUser = { name: '', email: '', role: 'member' };
let teamTab = 'members', addingMember = false;
const teamFilter = { status: 'active', billable: '', cost: '', role: '', group: '', q: '' };
// A dropdown of tick boxes (Clockify's chips with a ▾). Saves the whole selection each time one changes.
function chooser(label, chosen, options, save, empty = '+ Add') {
  return el('details', { className: 'menu chooser' },
    el('summary', { className: chosen.length ? 'chip' : 'addlink', title: label }, chosen.length
      ? options.filter(([id]) => chosen.includes(id)).map(([, n]) => n).join(', ') + ' ▾' : empty),
    el('div', {}, options.length ? options.map(([id, n]) => check(n, chosen.includes(id), async on => {
      await save(on ? [...chosen, id] : chosen.filter(x => x !== id));
      await refresh();
    })) : el('span', { className: 'muted small' }, 'Nothing to choose')));
}
const managesPeople = id => data.team_managers.some(m => m.manager_id === id) || (data.group_managers || []).some(m => m.user_id === id);
const managesProjects = id => data.managers.some(m => m.user_id === id);
const tabsBar = (tabs, current, set) => el('div', { className: 'ttabs' },
  tabs.map(([k, label]) => button(label, () => { set(k); return render(); }, current === k ? 'on' : '')));

async function team() {
  const body = teamTab === 'groups' ? groupsTab() : teamTab === 'reminders' ? remindersTab() : teamTab === 'timeoff' ? timeOffTab() : membersTab();
  return [tabsBar([['members', 'Members'], ['groups', 'Groups'], ['timeoff', 'Time off'], ['reminders', 'Reminders']], teamTab, k => { teamTab = k; }),
    el('div', { className: 'tabbody' }, ...body)];
}

function membersTab() {
  const me = data.me, owner = me.role === 'owner', money = me.can_rates;
  const f = teamFilter;
  const save = (u, change) => async () => { await api('PUT', `users/${u.id}`, change); await refresh(); };
  const rateOf = u => data.rates?.find(x => x.user_id === u.id) || {};
  const groupsOf = u => data.group_members.filter(m => m.user_id === u.id).map(m => m.group_id);
  const shown = data.users.filter(u => {
    const r = rateOf(u);
    if (f.status !== 'all' && (f.status === 'active') !== !!u.active) return false;
    if (f.billable && (f.billable === 'set') !== (r.billable > 0)) return false;
    if (f.cost && (f.cost === 'set') !== (r.cost > 0)) return false;
    if (f.role === 'project' ? !managesProjects(u.id) : f.role === 'team' ? !managesPeople(u.id) : f.role && u.role !== f.role) return false;
    if (f.group && !groupsOf(u).includes(+f.group)) return false;
    const q = f.q.toLowerCase();
    return !q || u.name.toLowerCase().includes(q) || (u.email || '').toLowerCase().includes(q);
  });
  // Rate cell: the current rate and a "Change" box. A new rate starts on a chosen day; earlier time keeps its rate.
  const rateCell = (u, field) => {
    const history = (data.rate_history || []).filter(x => x.user_id === u.id);
    const current = rateOf(u);
    const r = { value: current[field] ?? '', from: iso(new Date()), all: !history.length };
    const usd = n => n === null || n === undefined || n === '' ? '-' : `$${Number(n).toFixed(2)}`;
    return el('div', { className: 'ratebox' }, el('span', { className: 'rateval' }, usd(current[field])),
      el('details', { className: 'menu ratechange' }, el('summary', {}, 'Change'),
        el('div', {},
          el('b', {}, `${field === 'billable' ? 'Billable' : 'Cost'} rate for ${u.name}`),
          el('label', {}, 'USD per hour', input(r.value, v => r.value = v, { type: 'number', min: 0, step: '0.01', style: 'width:100px' })),
          el('label', {}, 'Starting', input(r.from, v => r.from = v, { type: 'date' })),
          check('Apply to all past time too', r.all, v => { r.all = v; }),
          button('Save', async () => {
            if (r.all && history.length && !confirm(`Use this rate for all of ${u.name}'s time, past included? Past amounts will change.`)) return;
            const both = { billable: current.billable ?? '', cost: current.cost ?? '', [field]: r.value };
            await api('PUT', `rates/${u.id}`, { ...both, from: r.all ? 'all' : r.from, tz: -new Date().getTimezoneOffset() });
            await refresh(); say('Rate saved.', true);
          }, 'primary'),
          history.length > 1 || (history[0] && history[0].from_day !== '2000-01-01') ? el('div', { className: 'ratehist' }, el('div', { className: 'muted small' }, 'History'),
            history.map(h => el('div', {}, el('span', {}, h.from_day === '2000-01-01' ? 'Before that' : `From ${h.from_day}`),
              el('span', { className: 'muted' }, usd(h[field])),
              history.length > 1 ? button('Remove', async () => {
                if (!confirm(`Remove the rates that start ${h.from_day}? That time goes back to the rates before it.`)) return;
                await api('DELETE', `rates/${u.id}`, { from: h.from_day }); await refresh();
              }, 'link') : null))) : null)));
  };
  const util = data.utilization || { hours: 40, weekly: {} };
  const rows = shown.map(u => {
    const mayChange = u.role !== 'owner' && u.id !== me.id; // admins manage everyone but the owner and themselves
    const others = data.users.filter(x => x.active && x.id !== u.id).map(x => [x.id, x.name]);
    const more = el('details', { className: 'menu' }, el('summary', { title: 'More actions' }, '⋮'), el('div', { className: 'menuwide' },
      mayChange ? button(u.role === 'admin' ? 'Make member' : 'Make admin', save(u, { role: u.role === 'admin' ? 'member' : 'admin' }), 'link') : null,
      owner && u.id !== me.id ? button(u.can_rates ? 'Hide rates from them' : 'Let them see rates', save(u, { can_rates: !u.can_rates }), 'link') : null,
      el('label', { className: 'small' }, 'Work capacity', el('input', { type: 'number', min: 0, step: 'any', value: util.weekly[u.id] ?? '', placeholder: String(util.hours),
        style: 'width:60px', onchange: guard(async e => { data.utilization = await api('PUT', 'utilization', { user_id: u.id, weekly: e.target.value }); await render(); }) }), 'h a week'),
      el('div', { className: 'muted small' }, 'Team manager of (one by one):'),
      chooser('People they manage', data.team_managers.filter(m => m.manager_id === u.id).map(m => m.user_id), others,
        user_ids => api('PUT', `team/${u.id}`, { user_ids }), 'Nobody'),
      mayChange ? button(u.active ? 'Deactivate' : 'Reactivate', save(u, { active: !u.active }), 'link danger') : null));
    return el('div', { className: 'trow' },
      el('div', { className: 'tname' + (u.active ? '' : ' gone') }, u.name, u.id === me.id ? el('span', { className: 'muted' }, ' (you)') : null,
        el('span', { className: 'idtag', title: 'Permanent ID (also in exports)' }, `ID ${u.id}`)),
      el('div', { className: 'temail' }, u.email || ''),
      money ? el('div', { className: 'trate' }, rateCell(u, 'billable')) : null,
      money ? el('div', { className: 'trate' }, rateCell(u, 'cost')) : null,
      el('div', { className: 'trole' }, el('span', { className: `rbadge ${u.role}` }, u.role[0].toUpperCase() + u.role.slice(1)),
        managesProjects(u.id) ? el('span', { className: 'rbadge soft' }, 'Project manager') : null,
        managesPeople(u.id) ? el('span', { className: 'rbadge soft' }, 'Team manager') : null,
        u.can_rates && u.role !== 'owner' ? el('span', { className: 'rbadge soft', title: 'Can see rates and amounts' }, '$') : null),
      el('div', { className: 'tgroup' }, chooser('Groups', groupsOf(u), data.groups.map(g => [g.id, g.name]), async ids => {
        const before = groupsOf(u);
        for (const g of data.groups) {
          const had = before.includes(g.id), has = ids.includes(g.id);
          if (had === has) continue;
          const members = data.group_members.filter(m => m.group_id === g.id).map(m => m.user_id);
          await api('PUT', `groups/${g.id}`, { user_ids: has ? [...members, u.id] : members.filter(x => x !== u.id) });
        }
      }, '⊕ Group')),
      el('div', { className: 'tmore' }, more));
  });
  const opt = (value, set, options) => select(options, value, v => { set(v); return render(); });
  const filterBar = el('div', { className: 'card filterbar' },
    el('span', { className: 'flabel' }, 'Filter'),
    opt(f.status, v => f.status = v, [['active', 'Active'], ['inactive', 'Inactive'], ['all', 'All']]),
    money ? opt(f.billable, v => f.billable = v, [['', 'Billable rate'], ['set', 'Has billable rate'], ['none', 'No billable rate']]) : null,
    money ? opt(f.cost, v => f.cost = v, [['', 'Cost rate'], ['set', 'Has cost rate'], ['none', 'No cost rate']]) : null,
    opt(f.role, v => f.role = v, [['', 'Role'], ['owner', 'Owner'], ['admin', 'Admin'], ['member', 'Member'], ['project', 'Project manager'], ['team', 'Team manager']]),
    opt(f.group, v => f.group = v, [['', 'Group'], ...data.groups.map(g => [g.id, g.name])]),
    el('span', { className: 'spacer' }),
    el('input', { type: 'search', className: 'search', placeholder: 'Search by name or email', value: f.q,
      oninput: e => { f.q = e.target.value; clearTimeout(f.t); f.t = setTimeout(() => render().then(() => $('main').querySelector('.filterbar .search')?.focus()), 250); } }));
  const exportCsv = () => download('Amplify_Time_Team.csv', [['ID', 'Name', 'Email', 'Role', 'Status', 'Groups', 'Project manager', 'Team manager'],
    ...shown.map(u => [String(u.id), u.name, u.email || '', u.role, u.active ? 'Active' : 'Inactive',
      groupsOf(u).map(id => data.groups.find(g => g.id === id)?.name).join(', '), managesProjects(u.id) ? 'Yes' : 'No', managesPeople(u.id) ? 'Yes' : 'No'])]);
  const addForm = addingMember ? enterKey(el('div', { className: 'card bar addmember' },
    input(newUser.name, v => newUser.name = v, { placeholder: 'Name' }),
    input(newUser.email, v => newUser.email = v, { placeholder: 'Email', type: 'email' }),
    select([['member', 'Member'], ['admin', 'Admin']], newUser.role, v => newUser.role = v),
    button('Add', async () => {
      await api('POST', 'users', newUser);
      Object.assign(newUser, { name: '', email: '', role: 'member' });
      addingMember = false;
      await refresh();
    }, 'primary'),
    button('Cancel', () => { addingMember = false; return render(); }, 'link'))) : null;
  return [el('div', { className: 'bar righttop' }, el('span', { className: 'spacer' }),
      button('Add new member', () => { addingMember = !addingMember; return render(); }, 'primary')),
    addForm, filterBar,
    el('div', { className: 'card tlist' },
      el('div', { className: 'tbarhead' }, el('span', {}, `Members (${shown.length})`), button('Export ▾', exportCsv, 'link')),
      el('div', { className: 'trow thead' }, el('div', { className: 'tname' }, 'Name'), el('div', { className: 'temail' }, 'Email'),
        money ? el('div', { className: 'trate' }, 'Billable rate (USD)') : null, money ? el('div', { className: 'trate' }, 'Cost rate (USD)') : null,
        el('div', { className: 'trole' }, 'Role'), el('div', { className: 'tgroup' }, 'Group'), el('div', { className: 'tmore' })),
      rows.length ? rows : el('div', { className: 'note' }, 'Nobody matches these filters.')),
    el('div', { className: 'note' }, 'Member: tracks their own time. Project and team managers also see and approve the time of their projects or people. ',
      'Admin: sees everything and manages people, projects and clients. Owner: also decides who sees rates. Deactivating someone signs them out and keeps their past hours.')];
}

let groupSearch = '', newGroup = '';
function groupsTab() {
  const people = data.users.filter(u => u.active).map(u => [u.id, u.name]);
  const q = groupSearch.toLowerCase();
  const nameOf = id => data.users.find(u => u.id === id)?.name || '';
  const shown = data.groups.filter(g => !q || g.name.toLowerCase().includes(q)
    || data.group_members.some(m => m.group_id === g.id && nameOf(m.user_id).toLowerCase().includes(q)));
  return [el('div', { className: 'bar righttop' },
      el('input', { type: 'search', className: 'search', placeholder: 'Search by person or group name', value: groupSearch,
        oninput: e => { groupSearch = e.target.value; clearTimeout(groupsTab.t); groupsTab.t = setTimeout(() => render().then(() => $('main').querySelector('.righttop .search')?.focus()), 250); } }),
      el('span', { className: 'spacer' }),
      enterKey(el('span', { className: 'addbox' }, input(newGroup, v => newGroup = v, { placeholder: 'Add new group' }),
        button('Add', async () => { await api('POST', 'groups', { name: newGroup }); newGroup = ''; await refresh(); }, 'primary')))),
    el('div', { className: 'card tlist' },
      el('div', { className: 'tbarhead' }, el('span', {}, `Groups (${shown.length})`), button('Export ▾', () => download('Amplify_Time_Groups.csv',
        [['ID', 'Group', 'Members', 'Team managers'], ...shown.map(g => [String(g.id), g.name,
          data.group_members.filter(m => m.group_id === g.id).map(m => nameOf(m.user_id)).join(', '),
          (data.group_managers || []).filter(m => m.group_id === g.id).map(m => nameOf(m.user_id)).join(', ')])]), 'link')),
      el('div', { className: 'trow thead' }, el('div', { className: 'gname' }, 'Name'), el('div', { className: 'gaccess' }, 'Access'),
        el('div', { className: 'gmanager' }, 'Assigned team manager'), el('div', { className: 'gact' })),
      shown.length ? shown.map(g => el('div', { className: 'trow' },
        el('div', { className: 'gname' }, g.name, el('span', { className: 'idtag' }, `ID ${g.id}`)),
        el('div', { className: 'gaccess' }, chooser('Who is in this group', data.group_members.filter(m => m.group_id === g.id).map(m => m.user_id), people,
          user_ids => api('PUT', `groups/${g.id}`, { user_ids }), '⊕ Add people')),
        el('div', { className: 'gmanager' }, chooser('Sees and approves this group’s time', (data.group_managers || []).filter(m => m.group_id === g.id).map(m => m.user_id), people,
          manager_ids => api('PUT', `groups/${g.id}`, { manager_ids }), '⊕ Assigned team manager')),
        el('div', { className: 'gact' },
          el('button', { type: 'button', className: 'iconbtn', title: 'Rename', textContent: '✎', onclick: guard(async () => {
            const name = prompt('Group name', g.name); if (name && name !== g.name) { await api('PUT', `groups/${g.id}`, { name }); await refresh(); } }) }),
          el('button', { type: 'button', className: 'iconbtn', title: 'Delete group', textContent: '✕', onclick: guard(async () => {
            if (!confirm(`Delete the group ${g.name}? The people and their time stay; only the group goes.`)) return;
            await api('DELETE', `groups/${g.id}`); await refresh(); }) }))))
        : el('div', { className: 'note' }, groupSearch ? 'No groups match.' : 'No groups yet.')),
    el('div', { className: 'note' }, 'A group’s assigned team manager sees and approves the time of everyone in that group.')];
}

// Reminders: "If [people] track [less] than [their work capacity] on a [weekly] basis, send [them] a reminder".
const blankRule = () => ({ everyone: true, users: [], groups: [], compare: 'less', amount: 'capacity', period: 'weekly', to: 'them', email: true, slack: false, on: true });
let ruleDraft = blankRule();
// Team > Time off: vacation, sick days and company holidays. They lower available hours in utilization, reminders and planning.
const toDraft = { who: '', from: '', to: '', kind: 'pto', hours: '', note: '', past: false };
const OFF_KINDS = [['pto', 'Vacation / PTO'], ['sick', 'Sick'], ['holiday', 'Company holiday'], ['other', 'Other']];
function timeOffTab() {
  const today = iso(new Date());
  const nameOf = id => id === null ? 'Everyone' : data.users.find(u => u.id === id)?.name || '?';
  // the days added together are one line: first to last day
  const batches = [...Map.groupBy(data.time_off || [], t => t.batch ?? t.id)].map(([batch, days]) => ({ batch, days, first: days[0], from: days[0].day, to: days[days.length - 1].day }))
    .filter(b => toDraft.past || b.to >= today).sort((a, b) => a.from.localeCompare(b.from));
  const add = async () => {
    const holiday = toDraft.who === '' ;
    await api('POST', 'timeoff', { user_id: holiday ? null : Number(toDraft.who), from: toDraft.from, to: toDraft.to || toDraft.from,
      kind: holiday ? 'holiday' : toDraft.kind, hours: toDraft.hours, note: toDraft.note });
    Object.assign(toDraft, { from: '', to: '', hours: '', note: '' });
    await refresh();
    say('Time off added.', true);
  };
  const form = el('div', { className: 'card offform' },
    el('div', { className: 'offrow' },
      el('label', {}, 'Who', select(data.users.filter(u => u.active).map(u => [u.id, u.name]), toDraft.who, v => { toDraft.who = v; return render(); }, 'Everyone (company holiday)')),
      el('label', {}, 'From', el('input', { type: 'date', value: toDraft.from, onchange: e => { toDraft.from = e.target.value; if (!toDraft.to || toDraft.to < toDraft.from) toDraft.to = toDraft.from; render(); } })),
      el('label', {}, 'To', el('input', { type: 'date', value: toDraft.to, min: toDraft.from, onchange: e => { toDraft.to = e.target.value; } })),
      toDraft.who === '' ? null : el('label', {}, 'Type', select(OFF_KINDS.filter(k => k[0] !== 'holiday'), toDraft.kind, v => { toDraft.kind = v; })),
      el('label', {}, 'Hours a day', el('input', { type: 'number', min: 0.5, max: 24, step: 0.5, placeholder: 'Full day', value: toDraft.hours, style: 'width:90px',
        oninput: e => { toDraft.hours = e.target.value; } })),
      el('label', { className: 'grow' }, 'Note', input(toDraft.note, v => { toDraft.note = v; }, { placeholder: 'Optional' })),
      button('Add time off', add, 'primary')),
    el('div', { className: 'muted small' }, 'Weekends are skipped. A full day is that person’s weekly hours / 5.'));
  const list = el('div', { className: 'card tlist offlist' },
    el('div', { className: 'trow thead' }, el('div', { className: 'acol', style: 'flex:1.4' }, 'Who'), el('div', { className: 'acol', style: 'flex:1.6' }, 'Days'),
      el('div', { className: 'acol' }, 'Type'), el('div', { className: 'acol' }, 'Hours a day'), el('div', { className: 'acol', style: 'flex:1.5' }, 'Note'), el('div', { className: 'acol aact' }, '')),
    batches.length ? batches.map(b => el('div', { className: 'trow' },
      el('div', { className: 'acol strong', style: 'flex:1.4' }, nameOf(b.first.user_id)),
      el('div', { className: 'acol', style: 'flex:1.6' }, el('div', {}, b.from === b.to ? dayLabel(b.from) : `${dayLabel(b.from)} to ${dayLabel(b.to)}`), el('div', { className: 'muted small' }, `${b.days.length} workday${b.days.length === 1 ? '' : 's'}`)),
      el('div', { className: 'acol' }, el('span', { className: 'apill' + (b.first.kind === 'holiday' ? ' ok' : b.first.kind === 'sick' ? ' no' : ' wait') }, OFF_KINDS.find(k => k[0] === b.first.kind)?.[1] || b.first.kind)),
      el('div', { className: 'acol' }, b.first.hours ? `${b.first.hours}h` : 'Full day'),
      el('div', { className: 'acol muted', style: 'flex:1.5' }, b.first.note || ''),
      el('div', { className: 'acol aact' }, button('Remove', async () => {
        if (!confirm(`Remove this time off (${b.days.length} day${b.days.length === 1 ? '' : 's'})?`)) return;
        await api('DELETE', `timeoff/${b.batch}`); await refresh();
      }, 'link danger'))))
      : el('div', { className: 'note' }, toDraft.past ? 'No time off yet.' : 'No time off coming up.'));
  return [form, list, el('div', { className: 'divider' }, button(toDraft.past ? 'Hide past time off' : 'Show past time off', () => { toDraft.past = !toDraft.past; return render(); }, 'outline small'))];
}

function remindersTab() {
  const rules = data.reminders || [];
  const saveAll = async list => { data.reminders = await api('PUT', 'reminders', { reminders: list }); await render(); };
  const whoText = r => r.everyone ? 'Everyone' : [...r.groups.map(id => `${data.groups.find(g => g.id === id)?.name || '?'} group`),
    ...r.users.map(id => data.users.find(u => u.id === id)?.name || '?')].join(', ') || '(choose people)';
  const amountText = r => r.amount === 'capacity' ? 'their work capacity' : `${r.amount}h`;
  const toText = { them: 'them', admins: 'admins', managers: 'their team managers' };
  const byText = r => [r.email && 'email', r.slack && 'Slack'].filter(Boolean).join(' and ') || 'nothing yet';
  const sentence = r => ['If ', el('b', {}, whoText(r)), ' tracks ', el('b', {}, r.compare === 'less' ? 'less' : 'more'), ' than ', el('b', {}, amountText(r)),
    ' on a ', el('b', {}, r.period), ' basis, send ', el('b', {}, toText[r.to]), ' a reminder by ', el('b', {}, byText(r)), '.'];
  const d = ruleDraft;
  const whoPick = el('details', { className: 'menu chooser' }, el('summary', { className: 'addlink' }, whoText(d) + ' ▾'), el('div', {},
    check('Everyone', d.everyone, v => { d.everyone = v; return render(); }),
    data.groups.length ? el('div', { className: 'muted small' }, 'Groups') : null,
    data.groups.map(g => check(g.name, d.groups.includes(g.id), v => { d.groups = v ? [...d.groups, g.id] : d.groups.filter(x => x !== g.id); d.everyone = false; return render(); })),
    el('div', { className: 'muted small' }, 'People'),
    data.users.filter(u => u.active).map(u => check(u.name, d.users.includes(u.id), v => { d.users = v ? [...d.users, u.id] : d.users.filter(x => x !== u.id); d.everyone = false; return render(); }))));
  const pick = (value, set, options) => select(options, value, v => { set(v); return render(); });
  const builder = el('div', { className: 'rulebuilder' },
    'If', whoPick, 'tracks', pick(d.compare, v => d.compare = v, [['less', 'Less'], ['more', 'More']]), 'than',
    pick(d.amount === 'capacity' ? 'capacity' : 'hours', v => d.amount = v === 'capacity' ? 'capacity' : 8, [['capacity', 'Their work capacity'], ['hours', 'A number of hours']]),
    d.amount === 'capacity' ? null : el('span', {}, input(d.amount, v => d.amount = v, { type: 'number', min: 0.5, step: 0.5, style: 'width:70px' }), 'h'),
    'on a', pick(d.period, v => d.period = v, [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']]), 'basis, send',
    pick(d.to, v => d.to = v, [['them', 'Them'], ['managers', 'Their team managers'], ['admins', 'Admins']]), 'a reminder by',
    check('Email', d.email, v => { d.email = v; }), check('Slack', d.slack, v => { d.slack = v; }),
    button('Add', async () => {
      if (!d.everyone && !d.users.length && !d.groups.length) throw new Error('Choose who the reminder is about.');
      if (!d.email && !d.slack) throw new Error('Tick email, Slack or both.');
      await saveAll([...rules, { ...d, amount: d.amount === 'capacity' ? 'capacity' : Number(d.amount) }]);
      ruleDraft = blankRule();
    }, 'primary'));
  return [card(
    rules.length ? el('div', { className: 'rules' }, rules.map((r, i) => el('div', { className: 'rule' + (r.on ? '' : ' off') },
      el('span', { className: 'grow' }, ...sentence(r)),
      check('On', r.on, v => saveAll(rules.map((x, j) => j === i ? { ...x, on: v } : x))),
      button('Remove', () => saveAll(rules.filter((_, j) => j !== i)), 'link'))))
      : el('div', { className: 'empty' }, el('div', { className: 'emptyicon' }, '⏰'), el('b', {}, 'No reminders yet'), el('div', { className: 'muted' }, 'Create reminders to keep work on track.')),
    builder),
  el('div', { className: 'note' }, 'Checked at 9am (the Notifications screen’s timezone) for the day, week or month that just ended. ',
    'Work capacity is each person’s weekly hours (Team ⋮ menu, or the Utilization card), split across weekdays for daily and monthly reminders. ',
    'Email and Slack must be set up on the Notifications screen.')];
}

// Clients and Tags: one screen each, laid out like Clockify's (show / search on the left, add on the right, then the list).
const listView = { show: 'active', q: '' };
function nameList(title, path, items) {
  let name = '';
  const one = title.slice(0, -1).toLowerCase();
  const add = async () => { await api('POST', path, { name }); await refresh(); };
  const shown = items.filter(i => {
    const off = !live(path, [i]).length;
    return (listView.show === 'all' || (listView.show === 'archived') === off) && i.name.toLowerCase().includes(listView.q.toLowerCase());
  });
  const top = el('div', { className: 'bar listtop' },
    select([['active', 'Show active'], ['archived', 'Show archived'], ['all', 'Show all']], listView.show, v => { listView.show = v; return render(); }),
    el('input', { type: 'search', className: 'search', placeholder: 'Search by name', value: listView.q,
      oninput: e => { listView.q = e.target.value; clearTimeout(listView.t); listView.t = setTimeout(() => render().then(() => $('main').querySelector('.search')?.focus()), 250); } }),
    el('span', { className: 'spacer' }),
    enterKey(el('span', { className: 'addbox' }, input('', v => name = v, { placeholder: `Add new ${one}` }), button('Add', add, 'apply hot'))));
  return [top, el('div', { className: 'card elist' },
    el('div', { className: 'erow ehead' }, el('div', { className: 'ewhat' }, 'Name'), el('div', { className: 'lact' })),
    shown.length ? shown.map(i => {
      const off = !live(path, [i]).length;
      const change = body => async () => { await api('PUT', `${path}/${i.id}`, body); await refresh(); };
      const isClient = path === 'clients';
      const pick = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml', style: 'display:none',
        onchange: guard(async e => { const f = e.target.files[0]; if (!f) return; await api('PUT', `logos/${i.id}`, { data: await logoData(f) }); say('Logo saved.', true); await render(); }) });
      return el('div', { className: 'erow' }, el('div', { className: 'ewhat' + (off ? ' muted' : '') }, isClient ? el('span', { className: 'logobox' }, logoImg(i.id, '')) : null, i.name, off ? ' (archived)' : '',
          el('span', { className: 'idtag', title: 'Permanent ID (also in exports)' }, `ID ${i.id}`)),
        el('div', { className: 'lact' },
          isClient ? pick : null,
          isClient ? button(logos?.get(i.id) ? 'Change logo' : 'Add logo', () => pick.click(), 'link') : null,
          isClient && logos?.get(i.id) ? button('Remove logo', async () => { if (!confirm(`Remove the logo of ${i.name}?`)) return; await api('DELETE', `logos/${i.id}`); await render(); }, 'link') : null,
          button('Rename', async () => { const next = prompt('New name', i.name); if (next) await change({ name: next })(); }, 'link'),
          button(off ? 'Restore' : 'Archive', change({ archived: !off }), 'link')));
    }) : el('div', { className: 'note' }, listView.q ? `No ${title.toLowerCase()} match “${listView.q}”.` : `No ${listView.show === 'archived' ? 'archived ' : ''}${title.toLowerCase()}.`))];
}
// Client logos. Pictures other than SVG are shrunk to at most 600x240 before saving.
async function logoData(file) {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'].includes(file.type)) throw new Error("Use a PNG, JPG, WebP, GIF or SVG picture.");
  const url = await new Promise((ok, fail) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = fail; f.readAsDataURL(file); });
  if (file.type === "image/svg+xml") return url;
  const img = await new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new Error("That picture could not be read.")); i.src = url; });
  const scale = Math.min(1, 600 / img.width, 240 / img.height);
  const c = el("canvas", { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/png");
}
let logos = null; // client id -> picture, loaded when a screen needs it
async function loadLogos(again) {
  if (!logos || again) logos = new Map((await api("GET", "logos").catch(() => [])).map(l => [l.client_id, l.data])); // none in the Python build
  return logos;
}
const logoImg = (id, cls) => logos?.get(id) ? el("img", { src: logos.get(id), className: cls, alt: "" }) : null;
async function clientsScreen() {
  await loadLogos(true);
  const options = (title, field) => {
    let name = '';
    return card(el('div', { className: 'bar head' }, `${title} choices (for time entries)`),
      enterKey(el('div', { className: 'bar' }, input('', v => name = v, { placeholder: `New ${title} choice` }),
        button('Add', async () => { await api('POST', 'options', { field, name }); await refresh(); }))),
      data.options.filter(o => o.field === field).map(o => el('div', { className: 'row' }, el('span', { className: 'grow' }, o.name),
        button('Remove', async () => { await api('DELETE', 'options', o); await refresh(); }, 'link'))));
  };
  return [...nameList('Clients', 'clients', data.clients), options('Requester', 'requester'), options('Delivery Area', 'area')];
}
async function tagsScreen() { return nameList('Tags', 'tags', data.tags); }
const upload = { csv: '', day_first: false, result: null };
async function importer() {
  const run = commit => async () => {
    upload.result = await api('POST', 'import', { csv: upload.csv, day_first: upload.day_first, commit,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone }); // clock times in the file are read in this timezone
    if (commit) upload.csv = '';
    await refresh();
  };
  const r = upload.result;
  return [card(el('div', { className: 'bar head' }, 'Import a Clockify Detailed report (CSV)'),
    el('div', { className: 'bar' },
      el('input', { type: 'file', accept: '.csv', onchange: guard(async e => {
        upload.csv = await e.target.files[0].text();
        upload.result = null;
        await run(false)();
      }) }),
      check('Dates are day/month/year', upload.day_first, v => { upload.day_first = v; upload.result = null; return render(); }),
      upload.csv ? button('Check file', run(false)) : null),
    r ? el('div', { className: 'bar' }, el('b', {}, `${r.committed ? 'Imported' : 'Ready to import'}: ${r.added} entries, ${duration(r.seconds)}.`),
      ` Already here: ${r.duplicates}. Approved weeks: ${r.approved_weeks}.`) : null,
    r?.new_projects.length ? el('div', { className: 'row' }, `New projects: ${r.new_projects.join(', ')}`) : null,
    r ? Object.entries(r.skipped).map(([why, n]) => el('div', { className: 'row' }, `Skipped ${n}: ${why}`)) : null,
    r && !r.committed && r.added && upload.csv ? el('div', { className: 'bar' }, button(`Import ${r.added} entries`, run(true), 'primary')) : null)];
}

let auditWho = '';
async function audit() {
  const all = await api('GET', 'audit');
  const people = [...new Set(all.flatMap(a => [a.who, a.about]).filter(Boolean))].sort();
  const shown = all.filter(a => !auditWho || a.who === auditWho || a.about === auditWho);
  const when = at => { const d = new Date(at * 1000); return `${iso(d)} ${clock12(d)}`; };
  return [card(el('div', { className: 'bar' }, el('b', {}, 'Audit log'),
      select(people.map(n => [n, n]), auditWho, v => { auditWho = v; return render(); }, 'Everyone'),
      el('span', { className: 'muted' }, 'Edits and deletions of logged time, approvals, and changes to people, rates and projects. Newest first.')),
    shown.length ? table(['When', 'By', 'Whose', 'What'], shown.map(a => [el('span', { className: 'clocks' }, when(a.at)), a.who, a.about || '', a.what]))
      : el('div', { className: 'row muted' }, 'Nothing recorded yet.'))];
}

// Which notifications go out, where (Slack, email or both) and when. Only in the hosted build.
let notifyForm = null;
async function notifyScreen() {
  const n = await api('GET', 'notify');
  if (!notifyForm) notifyForm = structuredClone(n.config);
  const f = notifyForm, k = f.kinds;
  const secret = (label, set, hint, field, placeholder, help) => {
    let value = '';
    const send = v => async () => {
      if (v === null && !value.trim()) throw new Error('Paste it in first.');
      await api('PUT', 'notify', { [field]: v === null ? value.trim() : '' });
      await render();
      say(v === null ? `${label} saved.` : `${label} removed.`, true);
    };
    return enterKey(el('div', { className: 'bar' }, el('b', { style: 'min-width:60px' }, label),
      set ? el('span', { className: 'pill' }, `Set, ending in ${hint}`) : el('span', { className: 'pill off' }, 'Not set'),
      input('', v => value = v, { type: 'password', placeholder, autocomplete: 'off', className: 'grow' }),
      button(set ? 'Replace' : 'Save', send(null), 'primary'), set ? button('Remove', send(''), 'link') : null,
      el('span', { className: 'muted small', style: 'flex-basis:100%' }, help)));
  };
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => [i, d]);
  const hoursOfDay = [...Array(24).keys()].map(h => [h, `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`]);
  const num = (o, key, width = 70) => input(o[key], v => o[key] = v, { type: 'number', min: 1, style: `width:${width}px` });
  const pick = (o, key, options) => select(options, o[key], v => { o[key] = +v; });
  const row = (o, title, ...settings) => el('div', { className: 'row' },
    el('span', { className: 'grow' }, el('b', {}, title), ' ', el('span', { className: 'muted' }, ...settings)),
    check('Slack', o.slack, v => { o.slack = v; }), check('Email', o.email, v => { o.email = v; }));
  const when = at => { const d = new Date(at * 1000); return `${iso(d)} ${clock12(d)}`; };
  return [card(el('div', { className: 'bar head' }, 'Where notifications are sent'),
      secret('Slack', n.slack, n.slack_hint, 'slack', 'https://hooks.slack.com/services/…',
        'In Slack: Apps, then Incoming Webhooks, then add one for the channel that should get these messages, and paste its address here.'),
      secret('Email', n.resend, n.resend_hint, 'resend', 'Resend API key (starts with re_)',
        'At resend.com: add and verify your domain, create an API key with sending access, and paste it here.'),
      el('div', { className: 'bar' }, 'Emails come from',
        input(f.from, v => f.from = v, { placeholder: 'Amplify Time <time@amplifyops.io>', style: 'min-width:280px' }),
        'Times below are in', input(f.zone, v => f.zone = v, { placeholder: 'America/New_York', style: 'width:190px' }),
        button('Send a test to me', async () => {
          const r = await api('POST', 'notify', {});
          say(r.problems.length ? r.problems.join(' ') : `Test sent${r.slack ? ' to Slack' : ''}${r.slack && r.email ? ' and' : ''}${r.email ? ` to ${data.me.email}` : ''}.`, !r.problems.length);
        }))),
    card(el('div', { className: 'bar head' }, el('span', {}, 'What gets sent'), el('span', {}, 'Tick where each one goes')),
      row(k.log, 'Reminder to log time.', 'Every ', pick(k.log, 'day', days), ' at ', pick(k.log, 'hour', hoursOfDay),
        ', to anyone under ', num(k.log, 'hours'), ' hours that week.'),
      row(k.submit, 'Reminder to submit last week.', 'Every ', pick(k.submit, 'day', days), ' at ', pick(k.submit, 'hour', hoursOfDay),
        ', to anyone whose last week has time but was not submitted.'),
      row(k.decided, 'Week approved or rejected.', 'Sent to that person straight away.'),
      row(k.retainer, 'Retainer alert.', 'When a monthly retainer passes ', input(k.retainer.levels, v => k.retainer.levels = v, { style: 'width:110px' }),
        ' percent of its hours. Sent to admins.'),
      row(k.timer, 'Timer left running.', 'When a timer has run for ', num(k.timer, 'hours'), ' hours. Sent to that person.'),
      el('div', { className: 'bar' }, button('Save settings', async () => {
        await api('PUT', 'notify', { config: f });
        notifyForm = null;
        await render();
        say('Notification settings saved.', true);
      }, 'primary'), button('Check now', async () => {
        const r = await api('POST', 'notify', { run: true });
        const count = Object.values(r.sent).reduce((a, b) => a + b, 0);
        say(r.problems.length ? r.problems.join(' ') : count ? `Sent ${count}.` : 'Nothing was due.', !r.problems.length);
      }), el('span', { className: 'muted' }, 'Checked automatically every hour. Slack messages go to the one channel the webhook belongs to; emails go to each person.')),
      n.last ? el('div', { className: 'note' }, `Last sent ${when(n.last.at)}: ${Object.entries(n.last.sent).map(([kind, c]) => `${c} ${kind}`).join(', ') || 'nothing'}.`,
        n.last.problems.map(p => el('div', { className: 'warn' }, p))) : null),
    // the jobs that run on their own, and whether their last run worked
    card(el('div', { className: 'bar head' }, 'Background jobs'),
      el('div', { className: 'checklist' }, n.jobs.map(j => el('div', { className: 'checkitem' + (j.ok ? ' ok' : '') },
        el('span', { className: 'checkmark' + (j.ok === null ? ' idle' : '') }, j.ok ? '✓' : j.ok === null ? '–' : '!'),
        el('div', {}, el('div', {}, el('b', {}, j.name), el('span', { className: 'muted small' }, j.at ? `  Last run ${when(j.at)}` : '')),
          el('div', { className: 'small ' + (j.ok === false ? 'overtext' : 'muted') }, j.ok === false && j.since ? `Failing since ${when(j.since)}: ${j.note}` : j.note))))),
      el('div', { className: 'note' }, 'If a job fails, every admin gets a Slack message and an email straight away, a reminder each day it keeps failing, and a note when it works again.')),
    card(el('div', { className: 'bar head' }, 'Backups'),
      el('div', { className: 'note' },
        el('div', {}, n.backup_to.length ? `Every night at 2am (New York time) a backup of everything is emailed to ${n.backup_to.join(', ')} (the admins with rate access, since it holds rates). API keys are never included.`
          : 'No active admin has rate access, so the nightly backup has nobody to go to. Give someone rate access on the Team screen.'),
        n.backup ? el('div', {}, n.backup.error ? `Last attempt ${when(n.backup.at)} was not emailed:`
          : `Last backup ${when(n.backup.at)}: ${n.backup.records} records, ${(n.backup.bytes / 1024).toFixed(0)} KB, emailed to ${n.backup.to} admin${n.backup.to === 1 ? '' : 's'}.`) : el('div', {}, 'No backup emailed yet.'),
        n.backup?.error ? el('div', { className: 'warn' }, n.backup.error) : null,
        el('div', {}, 'Keep the emails, or save the files somewhere safe. To restore one, see “Backups” in the README.')),
      data.me.can_rates ? el('div', { className: 'bar' },
        el('a', { className: 'button outline', href: '/api/backup.json.gz' }, 'Download a backup now'),
        button('Email a backup now', async () => {
          const r = await api('POST', 'notify', { backup: true });
          await render();
          say(r.error ? r.error : `Backup emailed to ${r.to} admin${r.to === 1 ? '' : 's'}.`, !r.error);
        })) : null)];
}

// Where an admin pastes an API key. The key goes to the server and is never shown again, only its last four characters.
function keyBox(c, name, path, steps) {
  let key = '';
  const send = value => async () => {
    if (value === null && !key.trim()) throw new Error('Paste the key first.');
    if (value === '' && !confirm(`Disconnect ${name}? Syncing stops until a key is added again.`)) return;
    await api('PUT', path, { key: value === null ? key.trim() : value });
    await refresh();
    say(value === '' ? `${name} disconnected.` : `${name} connected.`, true);
  };
  return card(el('div', { className: 'bar head' }, el('span', {}, `${name} connection`),
      c.connected ? el('span', { className: 'pill' }, 'Connected') : el('span', { className: 'pill off' }, 'Not connected')),
    c.connected ? el('div', { className: 'bar' }, `Using the key ending in ${c.hint}.`,
      c.from_app ? button('Disconnect', send(''), 'link') : el('span', { className: 'muted' }, 'It is set in Netlify; paste one here to use a different key.')) : null,
    c.connected ? null : el('div', { className: 'note' }, steps.map((t, i) => el('div', {}, `${i + 1}. ${t}`))),
    enterKey(el('div', { className: 'bar' },
      input('', v => key = v, { type: 'password', placeholder: c.connected ? 'Paste a new key to replace it' : 'Paste the key here', autocomplete: 'off', className: 'grow' }),
      button(c.connected ? 'Replace key' : 'Connect', send(null), 'primary'))),
    el('div', { className: 'note' }, 'The key is checked before it is saved, kept on the server, and never shown again. Only admins can change it.'),
    c.error ? el('div', { className: 'bar warn' }, c.error) : null);
}

// Two-way sync with Clockify while the team uses both. Only in the hosted build.
let syncDays = '45';
let clockCheck = null; // the last side-by-side check run on the Clockify screen (kept until the page reloads)
async function clockifyScreen() {
  const c = await api('GET', 'clockify');
  const box = keyBox(c, 'Clockify', 'clockify', ['In Clockify, signed in as a workspace admin, click your picture, then Preferences, then Advanced.',
    'Under API, click Generate and copy the key.', 'Paste it below and click Connect.']);
  if (!c.connected) return [box];
  if (c.workspaces.length > 1 && !c.workspace) {
    return [box, card(el('div', { className: 'bar' }, 'This key can see more than one Clockify workspace. Which one should be used?',
      select(c.workspaces.map(w => [w.id, w.name]), '', async v => { await api('PUT', 'clockify', { workspace: v }); await refresh(); }, 'Choose a workspace')))];
  }
  const when = at => { const d = new Date(at * 1000); return `${iso(d)} ${clock12(d)}`; };
  const run = push => async () => {
    if (push && !confirm('This creates time entries in Clockify for everything made here that Clockify does not have yet. Continue?')) return;
    const r = await api('POST', 'clockify', { days: syncDays, push });
    await refresh();
    say(r.error ? `Stopped early: ${r.error}` : `Brought in ${r.pulled}, matched ${r.matched}, updated ${r.updated}, removed ${r.removed}, sent ${r.sent}.`, !r.error);
  };
  const appMaster = c.mode === 'app';
  // ---- moving off Clockify: the checklist, the side-by-side check and the switch ----
  const runCheck = async () => {
    clockCheck = await api('POST', 'clockify', { check: true, days: 30 });
    await refresh();
    const off = clockCheck.different + clockCheck.only_there + clockCheck.only_here;
    say(off ? `${off} entr${off === 1 ? 'y differs' : 'ies differ'}: see the side-by-side check.` : `All ${clockCheck.same} entries match.`, !off);
  };
  const toApp = async () => {
    const open = c.checklist.filter(i => !i.ok);
    if (!confirm((open.length ? `${open.length} item${open.length === 1 ? ' is' : 's are'} not ticked yet:\n- ${open.map(i => i.text).join('\n- ')}\n\n` : '')
      + 'From now on people track, edit and approve time here. Every hour, what is made, changed or deleted here is copied to Clockify, so you can go back. Make Amplify Time the master?')) return;
    await api('PUT', 'clockify', { mode: 'app' });
    await refresh();
    say('Amplify Time is now the master. Clockify gets a copy every hour.', true);
  };
  const toClockify = async () => {
    if (!confirm('Go back to Clockify as the master? Everything made, changed or deleted here is sent to Clockify first; after that, people track and approve in Clockify again.')) return;
    try {
      await api('PUT', 'clockify', { mode: 'clockify' });
    } catch (e) {
      if (!confirm(`${e.message}\n\nGo back anyway?`)) return;
      await api('PUT', 'clockify', { mode: 'clockify', force: true });
    }
    await refresh();
    say('Clockify is the master again.', true);
  };
  const switchCard = card(
    el('div', { className: 'bar' }, el('b', {}, 'Moving off Clockify'), el('span', { className: 'spacer' }),
      el('span', { className: appMaster ? 'pill' : 'pill off' }, appMaster ? 'Amplify Time is the master' : 'Clockify is the master')),
    el('div', { className: 'note' }, appMaster
      ? `Since ${when(c.switched_at)}, time is tracked, edited and approved here. Every hour, what is made, changed or deleted here is copied to Clockify, and anything someone still adds in Clockify is brought in, so no time is lost. When you no longer need the copy, remove the Clockify key at the bottom of this screen.`
      : 'For now Clockify is the master. When the list below is ticked, make Amplify Time the master: people then track, edit and approve time here, and Clockify is kept as an hourly copy so you can go back with one click.'),
    el('div', { className: 'checklist' }, c.checklist.map(i => el('div', { className: 'checkitem' + (i.ok ? ' ok' : '') },
      el('span', { className: 'checkmark' }, i.ok ? '✓' : '!'), el('div', {}, el('div', {}, i.text), i.detail ? el('div', { className: 'muted small' }, i.detail) : null)))),
    el('div', { className: 'bar' },
      button(c.check ? 'Run the side-by-side check again' : 'Run the side-by-side check', runCheck, 'outline'),
      c.check ? el('span', { className: 'muted small' }, `Last run ${when(c.check.at)}`) : null,
      el('span', { className: 'spacer' }),
      appMaster ? button('Go back to Clockify as the master', toClockify, 'outline') : button('Make Amplify Time the master', toApp, 'primary')));
  const k = clockCheck;
  const checkCard = k ? (() => {
    const sign = s => (s > 0 ? '+' : s < 0 ? '−' : '') + duration(Math.abs(s));
    const diffCell = (here, theirs) => Math.abs(here - theirs) < 60 ? el('span', { className: 'muted' }, 'matches') : el('b', { style: 'color:#c62828' }, sign(here - theirs));
    const span = e => `${clock12(new Date(e.start * 1000))} - ${clock12(new Date(e.end * 1000))}`;
    const listOf = (title, rows, withWhat) => rows.length ? [el('div', { className: 'bar head' }, title),
      table(['Date', 'Time', 'Person', 'Description', 'Project', ...(withWhat ? ['What differs'] : [])],
        rows.slice(0, 50).map(e => [e.day, span(e), e.person, e.description || '(no description)', e.project, ...(withWhat ? [e.what.join(', ')] : [])])),
      rows.length > 50 ? el('div', { className: 'note' }, `and ${rows.length - 50} more`) : null] : null;
    const off = k.different + k.only_there + k.only_here;
    return card(
      el('div', { className: 'bar head' }, `Side-by-side check: the last ${k.days} days`, el('span', { className: 'spacer' }),
        el('span', { className: off ? 'pill over' : 'pill' }, off ? `${off} differ` : `All ${k.same} match`)),
      el('div', { className: 'note' }, `${k.same} entries are the same in both. ${k.different} differ, ${k.only_there} are only in Clockify, ${k.only_here} are only here.` + ' Run “Match Clockify now” to fix most differences while Clockify is the master; anything left only here is listed below the sync box.'),
      el('div', { className: 'crgrid' },
        el('div', {}, el('div', { className: 'bar head' }, 'Per person'), table(['Person', 'Here', 'Clockify', 'Difference'], k.people.map(p => [p.name, duration(p.here), duration(p.theirs), diffCell(p.here, p.theirs)]))),
        el('div', {}, el('div', { className: 'bar head' }, 'Per project'), table(['Project', 'Here', 'Clockify', 'Difference'], k.projects.map(p => [p.name, duration(p.here), duration(p.theirs), diffCell(p.here, p.theirs)])))),
      listOf('Entries that differ', k.list.different, true), listOf('Only in Clockify', k.list.only_there), listOf('Only here', k.list.only_here));
  })() : null;
  if (appMaster) {
    const l = c.last?.mode === 'app' ? c.last : null;
    return [switchCard, checkCard, card(
      el('div', { className: 'bar' }, el('b', {}, 'Copy to Clockify'), el('span', { className: 'pill' }, 'Every hour'), el('span', { className: 'spacer' }),
        button('Copy to Clockify now', async () => {
          const r = await api('POST', 'clockify', { days: 60 });
          await refresh();
          say(r.error ? `Stopped early: ${r.error}` : `Sent ${r.sent} new, updated ${r.updated}, deleted ${r.removed} in Clockify; brought in ${r.pulled}.`, !r.error);
        }, 'primary')),
      el('div', { className: 'note' },
        l ? el('div', {}, `Last copy ${when(l.at)}: ${l.sent} new entries sent, ${l.updated} changed and ${l.removed} deleted in Clockify; ${l.pulled} added in Clockify brought in here. ${l.waiting + l.deleting ? `${l.waiting + l.deleting} still to send.` : 'Nothing waiting.'}`) : el('div', {}, 'No copy yet: it runs within the hour, or click “Copy to Clockify now”.'),
        l?.error ? el('div', { className: 'warn' }, `Stopped early: ${l.error}`) : null,
        l ? Object.entries(l.skipped).map(([why, n]) => el('div', { className: 'warn' }, `Not sent (${n}): ${why}. Add it in Clockify, or change the entry here.`)) : null,
        el('div', {}, 'Entries made here before the switch that Clockify never had are not sent, so old CSV leftovers never land in Clockify.'))),
      box];
  }
  return clockifyMaster();

  function clockifyMaster() {
    const l = c.last;
    return [switchCard, checkCard, card(
      el('div', { className: 'bar' }, el('b', {}, 'Clockify'), el('span', { className: 'pill' }, 'Connected'),
        el('span', { className: 'muted' }, `${c.linked} entries here are matched to Clockify.`)),
      el('div', { className: 'bar' }, 'Look back',
        select([['7', '7 days'], ['45', '45 days'], ['120', '120 days'], ['400', 'A year']], syncDays, v => { syncDays = v; }),
        button('Match Clockify now', run(false), 'primary'),
        button(l?.waiting ? `Also send ${l.waiting} entries to Clockify` : 'Also send new entries to Clockify', run(true))),
      el('div', { className: 'bar' }, check('Every hour, also send new entries made here to Clockify', c.push, async v => {
        await api('PUT', 'clockify', { push: v });
        await refresh();
      })),
      el('div', { className: 'note' },
        l ? el('div', {}, `Last sync ${when(l.at)} (${l.days} days back): ${l.pulled} brought in, ${l.matched} matched to entries already here, ${l.updated ?? 0} updated, ${l.removed ?? 0} removed, ${l.sent} sent to Clockify, ${l.waiting} here not in Clockify.`) : el('div', {}, 'No sync yet. Start with “Match Clockify now”: it changes nothing in Clockify.'),
        l?.error ? el('div', { className: 'warn' }, `Stopped early: ${l.error}`) : null,
        l?.approvals ? (l.approvals.error ? el('div', { className: 'warn' }, `Approvals not copied: ${l.approvals.error}`)
          : el('div', {}, `Approvals from Clockify: ${l.approvals.pending} pending, ${l.approvals.approved} approved, ${l.approvals.rejected} rejected; ${l.approvals.changed} week${l.approvals.changed === 1 ? '' : 's'} updated here.`)) : null,
        l ? Object.entries(l.skipped).map(([why, n]) => el('div', {}, `Skipped ${n}: ${why}`)) : null,
        el('div', {}, 'For now Clockify is the master. Every hour, entries from the last 60 days are made to match it one for one: new ones are brought in, edited ones are updated here, and ones deleted in Clockify are removed here, including in approved weeks. Each entry is tracked by its unique Clockify id, so nothing is copied twice.'),
        el('div', {}, 'A change made here to an entry that came from Clockify is overwritten at the next sync, so make edits in Clockify. Entries made only here are left alone, and go to Clockify only if you send them (at most 40 per run).'))),
      l?.compare?.length ? (() => { // each person's hours per week, here and in Clockify, from the last sync
        const bad = l.compare.filter(w => w.off.length);
        const sign = s => (s > 0 ? '+' : '−') + duration(Math.abs(s));
        return card(
          el('div', { className: 'bar head' }, 'Match check', el('span', { className: 'spacer' }),
            el('span', { className: bad.length ? 'pill over' : 'pill' }, bad.length ? `${bad.length} of ${l.compare.length} weeks differ` : `All ${l.compare.length} weeks match`)),
          table(['Week of', 'Here', 'Clockify', 'Difference', 'Who differs'], l.compare.map(w => [w.week, duration(w.here), duration(w.theirs),
            w.off.length ? el('b', { style: 'color:#c62828' }, sign(w.here - w.theirs)) : el('span', { className: 'muted' }, 'matches'),
            w.off.map(p => `${p.name} ${sign(p.diff)}`).join(' · ')])),
          el('div', { className: 'note' }, 'Hours per person per week, here and in Clockify, at the last sync (whole weeks only). More time here usually means an entry Clockify does not have (see the list below); less means one was skipped (see “Skipped” above).'));
      })() : null,
      c.extra.length ? card(
        el('div', { className: 'bar head' }, `${c.extra.length} entries here are not in Clockify`, el('span', { className: 'spacer' }),
          button(`Remove these ${c.extra.length}`, async () => {
            if (!confirm(`Delete these ${c.extra.length} entries from Amplify Time? Clockify is not changed.`)) return;
            const r = await api('POST', 'clockify', { remove_extra: true });
            await refresh();
            say(`Removed ${r.removed} entries.`, true);
          }, 'primary')),
        el('div', { className: 'note' }, 'The last sync found these for people who are in Clockify, but Clockify has nothing like them. They are usually old copies from the CSV import of entries later changed or deleted in Clockify. If any was made here on purpose, send it to Clockify instead.'),
        table(['Date', 'Time', 'User', 'Description', 'Project', 'Duration'], c.extra.map(e => [e.day,
          `${clock12(new Date(e.start * 1000))} - ${clock12(new Date(e.end * 1000))}`, e.person, e.description, e.project || '', duration(e.end - e.start)]))) : null,
      box];
  }
}

// Links projects to HubSpot Service records and sends each project's hours there. Only in the hosted build.
async function hubspotScreen() {
  const h = await api('GET', 'hubspot');
  const box = keyBox(h, 'HubSpot', 'hubspot', ['In HubSpot, open Settings, then Integrations, then Private Apps (or Legacy Apps), and create a private app.',
    'Give it these scopes: crm.objects.services.read, crm.objects.services.write, crm.schemas.services.read, crm.schemas.services.write.',
    'Copy the app’s access token, paste it below and click Connect.']);
  if (!h.connected) return [box];
  const when = at => { const d = new Date(at * 1000); return `${iso(d)} ${clock12(d)}`; };
  const linked = data.projects.filter(p => p.hubspot_service_id).length;
  const known = new Set(h.services.map(s => s.id));
  return [card(
    el('div', { className: 'bar' }, el('b', {}, 'HubSpot Services'),
      el('span', { className: 'pill' }, 'Connected'),
      el('span', { className: 'muted' }, `${h.services.length} services in HubSpot, ${linked} projects linked.`),
      button('Send hours to HubSpot now', async () => {
        const r = await api('POST', 'hubspot', {});
        await refresh();
        say(`Sent ${r.hours} hours across ${r.services} services.`, true);
      }, 'primary')),
    h.error ? el('div', { className: 'bar warn' }, h.error) : null,
    el('div', { className: 'note' }, h.last ? `Last sent ${when(h.last.at)}: ${h.last.hours} hours across ${h.last.services} services. ` : 'Nothing sent yet. ',
      'Hours are also sent automatically once a day. Each linked Service gets four “Amplify Time” fields: hours tracked, billable hours, hours this month, and last updated.')),
  card(table(['Project', 'Client', 'HubSpot service'], data.projects.map(p => [
    el('span', {}, dot(p.color), p.name), p.client,
    select([...h.services.map(s => [s.id, s.name]),
        ...(p.hubspot_service_id && !known.has(p.hubspot_service_id) ? [[p.hubspot_service_id, `Service ${p.hubspot_service_id} (not found in HubSpot)`]] : [])],
      p.hubspot_service_id || '', async v => { await api('PUT', `hubspot/${p.id}`, { service_id: v }); await refresh(); }, 'Not linked')]))), box];
}

// Calendar: a week (or one day) of entries laid out on the clock, as in Clockify. Click an empty spot to add time
// there, or an entry to change it.
let cal = { mode: 'week', day: '', user: '', form: null };
const HOUR = 44; // pixels per hour
async function calendar() {
  const today = iso(new Date());
  cal.day ||= today;
  cal.user ||= String(data.me.id);
  const first = cal.mode === 'week' ? weekOf(cal.day) : cal.day;
  const days = cal.mode === 'week' ? [0, 1, 2, 3, 4, 5, 6].map(n => addDays(first, n)) : [first];
  const entries = await api('GET', `entries?from=${first}&to=${days.at(-1)}&user=${cal.user}`);
  const mine = cal.user == data.me.id;
  const nowS = Math.floor(Date.now() / 1000);
  const move = n => () => { cal.day = addDays(cal.day, n * days.length); cal.form = null; return render(); };
  const nice = d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const label = cal.mode === 'week'
    ? (days.includes(today) ? 'This week' : `${nice(days[0])} - ${nice(days[6])}`)
    : (first === today ? 'Today' : nice(first));
  const top = el('div', { className: 'bar reporttop' },
    el('div', { className: 'tabs' }, ['week', 'day'].map(m => button(m === 'week' ? 'Week' : 'Day', () => { cal.mode = m; cal.form = null; return render(); }, cal.mode === m ? 'on' : ''))),
    el('span', { className: 'spacer' }),
    data.users.length > 1 ? select(data.users.map(u => [u.id, u.id == data.me.id ? `${u.name} (me)` : u.name]), cal.user,
      v => { cal.user = v || String(data.me.id); cal.form = null; return render(); }) : null,
    el('div', { className: 'range' },
      el('label', { className: 'datebox' }, el('span', { className: 'cal' }), label,
        el('input', { type: 'date', value: cal.day, onclick: e => { try { e.target.showPicker(); } catch { /* older browser */ } }, onchange: guard(e => { if (e.target.value) { cal.day = e.target.value; cal.form = null; } return render(); }) })),
      button('‹', move(-1), 'stepper'), button('›', move(1), 'stepper')));

  // The add/change box above the calendar.
  let editor = null;
  if (cal.form) {
    const f = cal.form;
    editor = card(enterKey(el('div', { className: 'bar' }, fields(f), timeInputs(f),
      button(f.id ? 'Save' : 'Add', async () => {
        if (f.id) await api('PUT', `entries/${f.id}`, payload({ ...f, ...times(f) }));
        else await api('POST', 'entries', payload({ ...f, ...times(f) }));
        cal.form = null;
        await refresh();
      }, 'primary'),
      f.id ? button('Delete', async () => {
        if (confirm('Delete this entry?')) { await api('DELETE', `entries/${f.id}`); cal.form = null; await refresh(); }
      }, 'link') : null,
      button('Cancel', () => { cal.form = null; return render(); }, 'link'))));
  }

  const open = e => {
    if (!mine) return;
    if (data.clockify_master && e.clockify_id) return say('This entry comes from Clockify. Change it in Clockify; it updates here within the hour.');
    if (e.end === null) return say('This timer is still running. Stop it on the Time tracker screen.');
    const s = new Date(e.start * 1000), t = new Date(e.end * 1000);
    cal.form = { ...e, tag_ids: e.tag_ids ?? [], date: iso(s), from: hhmm(s), to: hhmm(t) };
    return render();
  };
  const add = (day, ev) => {
    if (!mine) return;
    const minutes = Math.max(0, Math.min(23 * 60, Math.floor(ev.offsetY / HOUR * 4) * 15)); // to the quarter hour
    const at = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    cal.form = { ...blank(), date: day, from: at(minutes), to: at(Math.min(minutes + 60, 23 * 60 + 59)) };
    return render();
  };

  const head = el('div', { className: 'calhead' }, el('div', { className: 'calgutter' }),
    days.map(d => {
      const list = entries.filter(e => e.day === d);
      const off = offOn(cal.user, d);
      return el('div', { className: 'calday' + (d === today ? ' today' : '') + (off.length ? ' offday' : '') },
        el('div', {}, new Date(d + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })),
        el('div', { className: 'caltotal' }, duration(sum(list))), offChip(off));
    }));
  const hours = el('div', { className: 'calgutter' }, [...Array(24).keys()].map(h =>
    el('div', { className: 'calhour', style: `height:${HOUR}px` }, h ? clock12(new Date(2000, 0, 1, h)).replace(':00', ':00') : '')));
  const columns = days.map(d => {
    const dayStart = new Date(d + 'T00:00').getTime() / 1000;
    const list = entries.filter(e => e.start < dayStart + 86400 && (e.end ?? nowS) > dayStart)
      .sort((a, b) => a.start - b.start);
    // Side-by-side lanes for entries that overlap.
    const lanes = [];
    const placed = list.map(e => {
      const end = e.end ?? nowS;
      let lane = lanes.findIndex(last => last <= e.start);
      if (lane < 0) { lane = lanes.length; lanes.push(0); }
      lanes[lane] = end;
      return { e, lane, end };
    });
    const width = 100 / Math.max(1, lanes.length);
    return el('div', { className: 'calcol' + (d === today ? ' today' : '') + (offOn(cal.user, d).some(t => !t.hours) ? ' offday' : ''), style: `height:${24 * HOUR}px`, onclick: guard(ev => ev.target.classList.contains('calcol') ? add(d, ev) : null) },
      placed.map(({ e, lane, end }) => {
        const from = Math.max(e.start, dayStart), to = Math.min(end, dayStart + 86400);
        const h = Math.max(18, (to - from) / 3600 * HOUR);
        return el('div', { className: 'calentry' + (e.end === null ? ' running' : '') + (mine ? ' mine' : ''),
          style: `top:${(from - dayStart) / 3600 * HOUR}px;height:${h}px;left:calc(${lane * width}% + 2px);width:calc(${width}% - 6px);border-left-color:${e.color || '#999'}`,
          title: `${e.description}\n${e.project || 'No project'}${e.client ? ' - ' + e.client : ''}\n${span12(e)}`,
          onclick: guard(() => open(e)) },
          el('div', { className: 'caldesc' }, e.description || '(no description)'),
          h > 30 ? el('div', { className: 'calproj', style: `color:${e.color || '#999'}` }, e.project || 'No project', e.client ? el('span', { className: 'muted' }, ` - ${e.client}`) : null) : null,
          h > 48 ? el('div', { className: 'caldur' }, el('span', { className: 'ebill' + (e.billable ? ' on' : '') }, '$'), duration((e.end ?? nowS) - e.start)) : null);
      }),
      d === today ? el('div', { className: 'calnow', style: `top:${(nowS - dayStart) / 3600 * HOUR}px` }) : null);
  });
  const body = el('div', { className: 'calbody', onscroll: e => { cal.scroll = e.target.scrollTop; } }, hours, columns);
  const grid = el('div', { className: 'card calendar' + (cal.mode === 'day' ? ' oneday' : '') }, head, body);
  setTimeout(() => { body.scrollTop = cal.scroll ?? 7 * HOUR; }, 0); // opens at 7 AM, then stays where you scrolled
  return [top, editor, grid,
    mine ? el('div', { className: 'note' }, 'Click an empty spot to add time there; click an entry to change it.') : null];
}
// Timesheet: a week as a grid, one row per project and description, one box per day. Typing a total in a box adds an
// entry for the difference, or shortens the day's latest entries (as in Clockify).
let ts = { week: '', user: '', rows: [], adding: null };
function parseHours(text) {
  text = String(text).trim().toLowerCase();
  if (!text) return 0;
  let m;
  if ((m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text))) return (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0));
  if ((m = /^(\d+(?:\.\d+)?)\s*h?$/.exec(text))) return Math.round(+m[1] * 3600);
  if ((m = /^(\d+)\s*m(in)?$/.exec(text))) return +m[1] * 60;
  throw new Error(`“${text}” is not a time. Type 1:30, 1.5 or 90m.`);
}
async function timesheet() {
  const today = iso(new Date());
  ts.week ||= weekOf(today);
  ts.user ||= String(data.me.id);
  const days = [0, 1, 2, 3, 4, 5, 6].map(n => addDays(ts.week, n));
  const entries = (await api('GET', `entries?from=${days[0]}&to=${days[6]}&user=${ts.user}`)).filter(e => e.end !== null);
  const mine = ts.user == data.me.id;
  const status = data.weeks.find(w => w.week === ts.week && w.user_id == ts.user)?.status || 'open';
  const editable = mine && (status === 'open' || status === 'rejected');
  const key = r => `${r.project_id}|${(r.description || '').trim().toLowerCase()}`;
  // Rows: what was logged this week, plus rows added by hand (kept until the week changes).
  const rows = new Map();
  for (const e of [...entries].sort((a, b) => b.start - a.start)) {
    const k = key(e);
    if (!rows.has(k)) rows.set(k, { project_id: e.project_id, description: e.description, tag_ids: e.tag_ids || [], billable: e.billable,
      task_id: e.task_id, requester: e.requester, area: e.area, list: [] });
    rows.get(k).list.push(e);
  }
  for (const r of ts.rows) if (!rows.has(key(r))) rows.set(key(r), { ...r, list: [] });
  const all = [...rows.values()].sort((a, b) => {
    const pa = data.projects.find(p => p.id == a.project_id)?.name || '', pb = data.projects.find(p => p.id == b.project_id)?.name || '';
    return pa.localeCompare(pb) || a.description.localeCompare(b.description);
  });
  const nowTz = -new Date().getTimezoneOffset();

  // Change one box to `want` seconds.
  const setCell = async (row, day, want) => {
    const here = row.list.filter(e => e.day === day).sort((a, b) => a.start - b.start);
    const have = sum(here);
    if (want === have) return;
    if (want > have) { // add the difference after the person's last entry that day (or from 9 AM)
      const lastEnd = Math.max(0, ...entries.filter(e => e.day === day).map(e => e.end));
      const start = lastEnd || Math.floor(new Date(day + 'T09:00').getTime() / 1000);
      await api('POST', 'entries', payload({ ...row, start, end: start + (want - have), tz: nowTz }));
    } else { // take time off the latest entries first
      const locked = here.filter(e => data.clockify_master && e.clockify_id);
      if (locked.length) throw new Error('Some of this time comes from Clockify. Change it in Clockify; it updates here within the hour.');
      if (want === 0 && here.length > 1 && !confirm(`Delete the ${here.length} entries in this box?`)) return render();
      let cut = have - want;
      for (const e of here.reverse()) {
        if (cut <= 0) break;
        if (e.seconds <= cut) { await api('DELETE', `entries/${e.id}`); cut -= e.seconds; }
        else { await api('PUT', `entries/${e.id}`, payload({ ...e, end: e.end - cut })); cut = 0; }
      }
    }
    await refresh();
  };

  const proj = r => {
    const p = data.projects.find(x => x.id == r.project_id);
    const client = data.clients.find(c => c.id == p?.client_id)?.name;
    return el('div', { className: 'tsname' },
      el('div', {}, dot(p?.color), el('span', { style: `color:${p?.color || '#333'}` }, p?.name || 'No project'), client ? el('span', { className: 'muted' }, ` - ${client}`) : null),
      el('div', { className: 'muted small' }, r.description || '(no description)', r.tag_ids.length ? ` · ${r.tag_ids.map(id => data.tags.find(t => t.id == id)?.name).filter(Boolean).join(', ')}` : ''));
  };
  const box = (r, d) => {
    const here = r.list.filter(e => e.day === d);
    const s = sum(here);
    const locked = here.some(e => data.clockify_master && e.clockify_id);
    if (!editable) return el('span', { className: 'tsval' }, s ? duration(s) : '');
    return el('input', { className: 'tscell' + (locked ? ' locked' : ''), value: s ? duration(s) : '', placeholder: '',
      title: locked ? 'Includes time from Clockify: you can add to it here, but change Clockify time in Clockify.' : 'Type 1:30, 1.5 or 90m',
      onchange: guard(async ev => { try { await setCell(r, d, parseHours(ev.target.value)); } catch (err) { ev.target.value = s ? duration(s) : ''; throw err; } }),
      onkeydown: ev => { if (ev.key === 'Enter') ev.target.blur(); } });
  };
  const dayTotal = d => sum(entries.filter(e => e.day === d));
  const offDay = d => offOn(ts.user, d).some(t => !t.hours) ? ' offday' : '';
  const head = el('tr', {}, el('th', {}, 'Projects'), days.map(d => el('th', { className: 'tsday' + (d === today ? ' today' : '') + offDay(d) },
    new Date(d + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), offChip(offOn(ts.user, d)))), el('th', { className: 'tsday' }, 'Total'), el('th', {}));
  const lines = all.map(r => el('tr', {}, el('td', {}, proj(r)), days.map(d => el('td', { className: 'tsd' + offDay(d) }, box(r, d))),
    el('td', { className: 'tstot' }, duration(sum(r.list))),
    el('td', {}, editable && !r.list.length ? button('×', () => { ts.rows = ts.rows.filter(x => key(x) !== key(r)); return render(); }, 'link') : null)));

  // The "new row" form: project, description and tag, so new time has everything an entry needs.
  let adder = null;
  if (editable && ts.adding) {
    const f = ts.adding;
    adder = el('tr', { className: 'tsadd' }, el('td', { colSpan: 10 }, enterKey(el('div', { className: 'bar' }, fields(f),
      button('Add row', () => {
        if (!f.project_id || !f.description.trim() || !f.tag_ids.length) throw new Error('Choose a project, a description and at least one tag for the row.');
        ts.rows.push({ project_id: +f.project_id, description: f.description.trim(), tag_ids: f.tag_ids, billable: f.billable, task_id: f.task_id, requester: f.requester, area: f.area });
        ts.adding = null;
        return render();
      }, 'primary'), button('Cancel', () => { ts.adding = null; return render(); }, 'link')))));
  }
  const totals = el('tr', { className: 'tstotals' }, el('td', {}, 'Total:'), days.map(d => el('td', { className: 'tsd' + offDay(d) }, dayTotal(d) ? duration(dayTotal(d)) : '00:00:00')),
    el('td', { className: 'tstot' }, duration(sum(entries))), el('td', {}));

  const go = n => () => { ts.week = addDays(ts.week, 7 * n); ts.rows = []; ts.adding = null; return render(); };
  const nice = d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const top = el('div', { className: 'bar reporttop' },
    status !== 'open' ? el('span', { className: 'pill' + (status === 'rejected' ? ' over' : status === 'submitted' ? ' hot' : '') }, status) : null,
    el('span', { className: 'spacer' }),
    data.users.length > 1 ? select(data.users.map(u => [u.id, u.id == data.me.id ? `${u.name} (me)` : u.name]), ts.user,
      v => { ts.user = v || String(data.me.id); ts.rows = []; ts.adding = null; return render(); }) : null,
    el('div', { className: 'range' },
      el('label', { className: 'datebox' }, el('span', { className: 'cal' }), days.includes(today) ? 'This week' : `${nice(days[0])} - ${nice(days[6])}`,
        el('input', { type: 'date', value: ts.week, onclick: e => { try { e.target.showPicker(); } catch { /* older browser */ } },
          onchange: guard(e => { if (e.target.value) { ts.week = weekOf(e.target.value); ts.rows = []; } return render(); }) })),
      button('‹', go(-1), 'stepper'), button('›', go(1), 'stepper')));
  const act = action => async () => { await api('POST', 'weeks', { week: ts.week, action }); await refresh(); };
  const foot = el('div', { className: 'bar tsfoot' },
    editable ? button('+ Add new row', () => { ts.adding = { ...blank() }; return render(); }) : null,
    editable ? button('Copy last week’s rows', async () => {
      const last = (await api('GET', `entries?from=${addDays(ts.week, -7)}&to=${addDays(ts.week, -1)}&user=${ts.user}`)).filter(e => e.end !== null);
      for (const e of last) if (!ts.rows.some(r => key(r) === key(e))) ts.rows.push({ project_id: e.project_id, description: e.description, tag_ids: e.tag_ids || [], billable: e.billable, task_id: e.task_id, requester: e.requester, area: e.area });
      if (!last.length) say('Nothing was logged last week.');
      return render();
    }) : null,
    el('span', { className: 'spacer' }),
    data.clockify_master ? (mine ? el('span', { className: 'muted small' }, 'Submit this week in Clockify; its status shows here within the hour.') : null)
      : mine && (status === 'open' || status === 'rejected') ? button('Submit for approval', act('submit'), 'apply hot') : null,
    !data.clockify_master && mine && status === 'submitted' ? button('Withdraw', act('withdraw'), 'link') : null);
  return [top, el('div', { className: 'card' }, el('div', { className: 'scroll' }, el('table', { className: 'timesheet' }, head, lines, adder, totals))), foot,
    editable ? el('div', { className: 'note' }, 'Type a total in a box (1:30, 1.5 or 90m). More time adds an entry for the difference; less time shortens that day’s latest entries.') : null,
    !editable && mine ? el('div', { className: 'note' }, `This week is ${status}, so it cannot be changed.`) : null];
}

// ---------- Retainers: each monthly retainer against its allocation, with pace and a month-end forecast ----------
const monthName = m => new Date(m + '-15T12:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
const lastOfMonth = m => iso(new Date(+m.slice(0, 4), +m.slice(5, 7), 0));
const shiftMonth = (m, n) => iso(new Date(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1)).slice(0, 7);
function workdays(from, to) { // Monday to Friday, both ends counted
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) { const w = new Date(d + 'T12:00').getDay(); if (w > 0 && w < 6) n++; }
  return n;
}
function groupBy(list, key) {
  const m = new Map();
  for (const x of list) { const k = key(x); m.set(k, [...(m.get(k) || []), x]); }
  return [...m];
}
const hrs = s => (s / 3600).toFixed(2);
const archivedProject = p => !p.active || data.archived.some(a => a.kind === 'project' && a.id === p.id);
const bar = pct => el('div', { className: 'progress', title: `${pct.toFixed(0)}% used` },
  el('div', { style: `width:${Math.min(100, pct)}%;${pct > 100 ? 'background:#c62828' : ''}` }));
let ret = { month: '', open: '' };
async function retainers() {
  const today = iso(new Date()), thisMonth = today.slice(0, 7);
  ret.month ||= thisMonth;
  const first = ret.month + '-01', last = lastOfMonth(ret.month);
  const entries = (await api('GET', `entries?from=${first}&to=${last}`)).filter(e => e.end !== null);
  for (const e of entries) e.tag = e.tags.join(', ');
  const can = p => isAdmin() || data.managed.includes(p.id);
  const used = id => entries.some(e => e.project_id === id);
  const monthly = data.projects.filter(p => p.estimate_hours && p.estimate_monthly && can(p) && (!archivedProject(p) || used(p.id)));
  const fixed = data.projects.filter(p => p.estimate_hours && !p.estimate_monthly && can(p) && !archivedProject(p));
  const total = workdays(first, last);
  const ended = ret.month < thisMonth;
  const gone = ended ? total : ret.month > thisMonth ? 0 : workdays(first, today);
  const rows = monthly.map(p => {
    const list = entries.filter(e => e.project_id === p.id);
    const u = sum(list) / 3600, alloc = p.estimate_hours;
    const forecast = ended ? u : gone ? u / gone * total : 0;
    const [label, cls] = ended
      ? (u > alloc ? [`Over by ${(u - alloc).toFixed(1)}h`, 'pill over'] : u < alloc * 0.9 ? [`${(alloc - u).toFixed(1)}h unused`, 'pill off'] : ['On target', 'pill'])
      : u > alloc ? ['Over', 'pill over'] : !gone ? ['Not started', 'pill off']
        : forecast > alloc * 1.1 ? ['Running hot', 'pill hot'] : forecast < alloc * 0.8 ? ['Behind', 'pill off'] : ['On pace', 'pill'];
    return { p, list, u, alloc, forecast, label, cls };
  }).sort((a, b) => b.forecast / b.alloc - a.forecast / a.alloc);
  const allocTotal = rows.reduce((n, r) => n + r.alloc, 0), usedTotal = rows.reduce((n, r) => n + r.u, 0);

  const go = n => () => { ret.month = shiftMonth(ret.month, n); ret.open = ''; return render(); };
  const top = el('div', { className: 'bar reporttop' },
    el('div', { className: 'stats inline' },
      el('div', { className: 'card stat' }, el('div', {}, 'Allocated'), el('div', { className: 'big' }, `${allocTotal.toFixed(1)}h`)),
      el('div', { className: 'card stat' }, el('div', {}, 'Used'), el('div', { className: 'big' }, `${usedTotal.toFixed(1)}h`)),
      el('div', { className: 'card stat' }, el('div', {}, ended ? 'Month' : 'Workdays gone'),
        el('div', { className: 'big' }, ended ? 'Closed' : `${gone} of ${total}`))),
    el('span', { className: 'spacer' }),
    button('‹', go(-1), 'stepper'), el('span', { className: 'monthlabel' }, monthName(ret.month)), button('›', go(1), 'stepper'),
    // month-end lines for invoicing: each project's billable hours and amount, and any retainer overage
    data.me.can_rates ? el('a', { className: 'button outline', href: `/api/invoice.csv?month=${ret.month}`,
      title: 'One line per project: billable hours and amount at each person’s rate, and hours and amount over each retainer’s allocation' }, 'Invoice export (CSV)') : null);

  const breakdown = (list, key, title) => {
    const groups = groupBy(list, e => e[key] || '(none)').map(([n, l]) => [n, sum(l)]).sort((a, b) => b[1] - a[1]);
    return el('div', { className: 'retsub' }, el('div', { className: 'muted small' }, title),
      groups.length ? groups.map(([n, s]) => el('div', { className: 'retline' }, el('span', {}, n), el('span', { className: 'time' }, `${hrs(s)}h`)))
        : el('div', { className: 'muted small' }, 'Nothing yet'));
  };
  const line = r => {
    const pct = r.u / r.alloc * 100;
    const open = ret.open === r.p.id;
    return [el('div', { className: 'erow retrow' },
      el('div', { className: 'ewhat' },
        el('button', { type: 'button', className: 'link caret', textContent: open ? '▾' : '▸', title: 'Show who and where',
          onclick: guard(() => { ret.open = open ? '' : r.p.id; return render(); }) }),
        el('span', { style: `color:${r.p.color}` }, '● '), el('span', {}, r.p.name), el('span', { className: 'muted' }, `  ${r.p.client}`)),
      el('div', { className: 'retcol' }, el('span', { className: r.cls }, r.label)),
      el('div', { className: 'retbar' }, bar(pct), el('span', { className: 'small' }, `${r.u.toFixed(1)} of ${r.alloc}h (${pct.toFixed(0)}%)`)),
      el('div', { className: 'retcol' }, ended ? '' : `${r.forecast.toFixed(1)}h`),
      el('div', { className: 'retcol' }, `${(r.alloc - r.u).toFixed(1)}h`),
      el('div', { className: 'retact' },
        button('Entries', () => {
          Object.assign(filters, { user: '', group: '', client: '', tag: '', billable: '', q: '', project: String(r.p.id), from: first, to: last });
          reportTab = 'detailed'; pending = null; view = 'reports'; return render();
        }, 'link'),
        button('Report', () => { crep.client = String(r.p.client_id); crep.month = ret.month; view = 'clientreport'; return render(); }, 'link'))),
    open ? el('div', { className: 'retdetail' }, breakdown(r.list, 'user', 'By person'), breakdown(r.list, 'area', 'By Delivery Area'),
      breakdown(r.list, 'requester', 'By Requester'), breakdown(r.list, 'tag', 'By tag')) : null];
  };
  const list = el('div', { className: 'card elist' },
    el('div', { className: 'erow ehead' }, el('div', { className: 'ewhat' }, 'Monthly retainers'),
      el('div', { className: 'retcol' }, 'Status'), el('div', { className: 'retbar' }, 'Used'),
      el('div', { className: 'retcol' }, ended ? '' : 'Month-end'), el('div', { className: 'retcol' }, 'Remaining'), el('div', { className: 'retact' })),
    rows.length ? rows.flatMap(line) : el('div', { className: 'note' }, 'No monthly retainers. On the Projects screen, give a project an estimate and tick that it resets every month.'));
  const sows = fixed.length ? el('div', { className: 'card elist' },
    el('div', { className: 'erow ehead' }, el('div', { className: 'ewhat' }, 'Fixed budgets (SoWs), all time'), el('div', { className: 'retbar' }, 'Used'),
      el('div', { className: 'retcol' }, 'Remaining')),
    fixed.map(p => {
      const u = (data.project_seconds?.[p.id] || 0) / 3600, pct = u / p.estimate_hours * 100;
      return el('div', { className: 'erow' },
        el('div', { className: 'ewhat' }, el('span', { style: `color:${p.color}` }, '● '), el('span', {}, p.name), el('span', { className: 'muted' }, `  ${p.client}`)),
        el('div', { className: 'retbar' }, bar(pct), el('span', { className: 'small' }, `${u.toFixed(1)} of ${p.estimate_hours}h (${pct.toFixed(0)}%)`)),
        el('div', { className: 'retcol' }, `${(p.estimate_hours - u).toFixed(1)}h`));
    })) : null;
  return [top, list, sows,
    el('div', { className: 'note' }, 'Pace counts workdays (Monday to Friday). Month-end is where a retainer lands if time keeps coming in at this month’s rate. Click ▸ to see who and where.')];
}

// ---------- Client report: one client's month, ready to print or save as PDF and send ----------
let crep = { client: '', month: '', details: true, names: true, money: false };
async function clientReport() {
  await loadLogos();
  crep.month ||= iso(new Date()).slice(0, 7);
  const clients = data.clients.filter(c => data.projects.some(p => p.client_id === c.id));
  if (!clients.some(c => String(c.id) === crep.client)) crep.client = String(clients[0]?.id ?? '');
  const client = clients.find(c => String(c.id) === crep.client);
  const first = crep.month + '-01', last = lastOfMonth(crep.month);
  const entries = client ? (await api('GET', `entries?client=${client.id}&from=${first}&to=${last}`)).filter(e => e.end !== null) : [];
  const money = crep.money && data.me.can_rates;
  const go = n => () => { crep.month = shiftMonth(crep.month, n); return render(); };
  const controls = el('div', { className: 'bar reporttop noprint' },
    select(clients.map(c => [c.id, c.name]), crep.client, v => { crep.client = v; return render(); }),
    button('‹', go(-1), 'stepper'), el('span', { className: 'monthlabel' }, monthName(crep.month)), button('›', go(1), 'stepper'),
    check('Entry list', crep.details, v => { crep.details = v; return render(); }),
    check('Names', crep.names, v => { crep.names = v; return render(); }),
    data.me.can_rates ? check('Amounts', crep.money, v => { crep.money = v; return render(); }) : null,
    el('span', { className: 'spacer' }),
    button('Print / save as PDF', () => window.print(), 'primary'));
  if (!client) return [controls, card(el('div', { className: 'note' }, 'No clients with projects yet.'))];
  const schedule = isAdmin() ? await scheduleCard(client) : null;

  for (const e of entries) e.tagnames = e.tags.join(', ');
  const byProject = groupBy(entries, e => e.project_id).map(([id, list]) => ({ p: data.projects.find(x => x.id === id), list }))
    .sort((a, b) => sum(b.list) - sum(a.list));
  // monthly retainers with no time this month still show, so the client sees the whole allocation
  for (const p of data.projects) if (p.client_id === client.id && p.estimate_monthly && p.estimate_hours && !archivedProject(p) && !byProject.some(x => x.p?.id === p.id)) byProject.push({ p, list: [] });
  const amount = list => list.reduce((n, e) => n + (e.amount || 0), 0);
  const usd = n => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const short = d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const group = (key, title, head) => {
    const rows = groupBy(entries, e => e[key] || 'Not set').map(([n, l]) => [n, sum(l)]).sort((a, b) => b[1] - a[1]);
    return rows.length ? el('section', {}, el('h3', {}, title), el('table', {}, el('tr', {}, el('th', {}, head), el('th', { className: 'num' }, 'Hours')),
      rows.map(([n, s]) => el('tr', {}, el('td', {}, n), el('td', { className: 'num' }, hrs(s)))))) : null;
  };
  const total = sum(entries), billable = sum(entries.filter(e => e.billable));
  const doc = el('div', { className: 'clientreport' },
    el('div', { className: 'crhead' }, el('span', { className: 'crbrand' }, 'AmplifyOps'), el('span', {}, 'Monthly time report')),
    el('div', { className: 'crbody' },
      el('div', { className: 'crtitle' }, el('h1', {}, client.name), logoImg(client.id, 'crlogo')),
      el('div', { className: 'crsub' }, `${monthName(crep.month)}  (${short(first)} to ${short(last)})`),
      el('div', { className: 'crstats' },
        el('div', {}, el('small', {}, 'Total hours'), el('b', {}, hrs(total))),
        el('div', {}, el('small', {}, 'Billable hours'), el('b', {}, hrs(billable))),
        el('div', {}, el('small', {}, 'Projects'), el('b', {}, String(byProject.filter(x => x.list.length).length))),
        money ? el('div', {}, el('small', {}, 'Amount'), el('b', {}, usd(amount(entries)))) : null),
      el('section', {}, el('h3', {}, 'By project'), el('table', {},
        el('tr', {}, el('th', {}, 'Project'), el('th', { className: 'num' }, 'Hours'), el('th', { className: 'num' }, 'Monthly allocation'),
          el('th', { className: 'num' }, 'Used'), el('th', { className: 'num' }, 'Remaining'), money ? el('th', { className: 'num' }, 'Amount') : null),
        byProject.map(({ p, list }) => {
          const h = sum(list) / 3600, a = p?.estimate_monthly ? p.estimate_hours : null;
          return el('tr', {}, el('td', {}, p?.name || 'No project'), el('td', { className: 'num' }, h.toFixed(2)),
            el('td', { className: 'num' }, a ? a.toFixed(2) : '-'), el('td', { className: 'num' }, a ? `${Math.round(h / a * 100)}%` : '-'),
            el('td', { className: 'num' }, a ? (a - h).toFixed(2) : '-'), money ? el('td', { className: 'num' }, usd(amount(list))) : null);
        }),
        el('tr', { className: 'crtotal' }, el('td', {}, 'Total'), el('td', { className: 'num' }, hrs(total)), el('td', {}), el('td', {}), el('td', {}),
          money ? el('td', { className: 'num' }, usd(amount(entries))) : null))),
      el('div', { className: 'crgrid' }, group('area', 'By Delivery Area', 'Delivery Area'), group('requester', 'By Requester', 'Requester'),
        group('tagnames', 'By type of work', 'Tags')),
      crep.details && entries.length ? el('section', {}, el('h3', {}, 'Entries'), el('table', { className: 'crentries' },
        el('tr', {}, el('th', {}, 'Date'), crep.names ? el('th', {}, 'Team member') : null, el('th', {}, 'Description'), el('th', {}, 'Project'), el('th', { className: 'num' }, 'Hours')),
        [...entries].sort((a, b) => a.start - b.start).map(e => el('tr', {}, el('td', {}, short(e.day)),
          crep.names ? el('td', {}, e.user) : null, el('td', {}, e.description || '(no description)'), el('td', {}, e.project || ''), el('td', { className: 'num' }, hrs(e.seconds)))))) : null,
      !entries.length ? el('p', { className: 'muted' }, 'No time was logged for this client this month.') : null,
      el('div', { className: 'crfoot' }, `Prepared by AmplifyOps on ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`)));
  return [controls, schedule, doc, crep.preview ? modal(crep.preview.subject, () => { crep.preview = null; return render(); },
    el('iframe', { className: 'crpreview', srcdoc: crep.preview.html, title: 'Email preview' })) : null];
}

// The monthly email for one client: who gets it, what it includes, and a preview or a send right now.
async function scheduleCard(client) {
  let all;
  try { all = await api('GET', 'reportschedules'); } catch { return null; } // the Python build has no scheduled reports
  const s = all.find(x => x.client_id === client.id) || { active: 0, recipients: [], review: 1, entries: 1, names: 1, amounts: 0, last_month: null };
  const save = async change => { await api('PUT', `reportschedules/${client.id}`, { ...change }); return render(); };
  const draft = { recipients: s.recipients.join(', ') };
  return el('div', { className: 'card schedcard noprint' },
    el('div', { className: 'schedhead' }, el('strong', {}, 'Monthly email'),
      check('Send on the 1st of each month', s.active, v => save({ active: v })),
      el('span', { className: 'spacer' }),
      s.last_month ? el('span', { className: 'muted small' }, `Last sent automatically: ${monthName(s.last_month)}`) : null),
    el('div', { className: 'schedrow' },
      el('label', {}, 'Client email addresses'),
      input(draft.recipients, v => { draft.recipients = v; }, { placeholder: 'name@client.com, other@client.com', className: 'grow',
        onchange: guard(() => save({ recipients: draft.recipients })) }),
      select([['1', 'Send to the admins to check and forward'], ['0', 'Send straight to the client']], String(s.review ? 1 : 0), v => save({ review: v === '1' }))),
    el('div', { className: 'schedrow' }, el('label', {}, 'Includes'),
      check('Entry list', s.entries, v => save({ entries: v })),
      check('Team member names', s.names, v => save({ names: v })),
      data.me.can_rates ? check('Amounts', s.amounts, v => save({ amounts: v })) : (s.amounts ? el('span', { className: 'muted small' }, 'Amounts (set by someone with rate access)') : null),
      el('span', { className: 'spacer' }),
      button(`Preview ${monthName(crep.month)}`, async () => { crep.preview = await api('GET', `reportpreview/${client.id}?month=${crep.month}`); return render(); }, 'outline'),
      button('Email it to me', async () => { await api('POST', `reportsend/${client.id}`, { month: crep.month, to: 'me' }); say(`Sent the ${monthName(crep.month)} report to ${data.me.email}.`, true); }, 'outline'),
      button('Send now', async () => {
        const where = s.review || !s.recipients.length ? 'the admins, to check and forward' : s.recipients.join(', ');
        if (!confirm(`Send the ${monthName(crep.month)} report for ${client.name} to ${where}?`)) return;
        const out = await api('POST', `reportsend/${client.id}`, { month: crep.month });
        say(`Sent to ${out.to.length} address${out.to.length === 1 ? '' : 'es'}.`, true);
      }, 'primary')),
    el('div', { className: 'note' }, 'On the 1st at 9am (the Notifications screen’s timezone) last month’s report goes out by the email set up there. The month shown above is what Preview and Send now use.'));
}

// ---------- Planning: planned hours per person and project for a week, against available and tracked hours ----------
const plan = { week: '', person: '', adding: {}, cols: [], mode: localStorage.getItem('planmode') || 'grid' };
async function planningScreen() {
  const today = iso(new Date());
  plan.week ||= weekOf(today);
  const r = await api('GET', `plans?week=${plan.week}`);
  const u = data.utilization || { hours: 40, weekly: {} };
  const people = data.users.filter(p => p.active && (isAdmin() || data.team.includes(p.id)) && (!plan.person || p.id == plan.person));
  const projectOf = id => data.projects.find(p => p.id === id);
  const h = n => `${n.toFixed(1)}h`;
  const save = (userId, projectId) => async v => {
    await api('PUT', 'plans', { week: plan.week, user_id: userId, project_id: projectId, hours: v });
    return render();
  };
  const go = n => () => { plan.week = addDays(plan.week, 7 * n); plan.adding = {}; plan.cols = []; return render(); };
  const plannedOf = (uid, pid) => r.plans.find(x => x.user_id === uid && x.project_id === pid)?.hours || 0;
  const trackedOf = (uid, pid) => (r.actual.find(x => x.user_id === uid && x.project_id === pid)?.seconds || 0) / 3600;
  // each person's week in numbers, shared by both views
  const stats = people.map(p => {
    const weekly = u.weekly[p.id] ?? u.hours;
    const available = Math.max(0, weekly - (r.off[p.id] || 0));
    const mine = r.plans.filter(x => x.user_id === p.id), done = r.actual.filter(x => x.user_id === p.id);
    const planned = mine.reduce((n, x) => n + x.hours, 0), tracked = done.reduce((n, x) => n + x.seconds, 0) / 3600;
    const [label, cls] = !weekly ? ['Not counted', 'pill off'] : !available && !planned ? ['Off this week', 'pill off'] : planned > available + 0.5 ? ['Overbooked', 'pill over']
      : planned < available * 0.8 ? ['Has room', 'pill room'] : ['Fully planned', 'pill'];
    return { p, weekly, available, off: r.off[p.id] || 0, mine, done, planned, tracked, label, cls };
  });
  const counted = stats.filter(x => x.weekly);
  const teamPlanned = counted.reduce((n, x) => n + x.planned, 0), teamAvailable = counted.reduce((n, x) => n + x.available, 0), teamTracked = counted.reduce((n, x) => n + x.tracked, 0);
  const hoursBox = (uid, pid, width = 70) => el('input', { type: 'number', min: 0, max: 168, step: 0.5, value: plannedOf(uid, pid) || '', placeholder: '-', style: `width:${width}px`,
    title: 'Planned hours', onchange: guard(e => save(uid, pid)(e.target.value)), onkeydown: e => { if (e.key === 'Enter') e.target.blur(); } });
  const projectLabel = pr => pr ? [dot(pr.color), el('span', {}, pr.name), el('span', { className: 'muted small' }, pr.client)] : '(hidden project)';

  let body;
  if (plan.mode === 'grid') {
    // people down the side, projects across the top: the whole week on one screen
    const shown = new Set(people.map(p => p.id));
    const cols = [...new Set([...r.plans.filter(x => shown.has(x.user_id)).map(x => x.project_id), ...r.actual.filter(x => shown.has(x.user_id)).map(x => x.project_id), ...plan.cols])]
      .sort((a, b) => `${projectOf(a)?.client}${projectOf(a)?.name}`.localeCompare(`${projectOf(b)?.client}${projectOf(b)?.name}`));
    const choices = data.projects.filter(x => x.active && !cols.includes(x.id)).map(x => [x.id, `${x.client}: ${x.name}`]);
    const cell = (uid, pid) => {
      const pl = plannedOf(uid, pid), tr = trackedOf(uid, pid);
      return el('td', { className: 'pgcell' }, hoursBox(uid, pid), tr ? el('div', { className: 'small ' + (pl && tr > pl * 1.1 ? 'overtext' : 'muted'), title: 'Tracked so far' }, `${h(tr)} done`) : null);
    };
    body = el('div', { className: 'card' }, el('div', { className: 'scroll' }, el('table', { className: 'plangrid' },
      el('tr', {}, el('th', { className: 'pgperson' }, 'Person'),
        cols.map(pid => el('th', { className: 'pgproj', title: projectOf(pid) ? `${projectOf(pid).client}: ${projectOf(pid).name}` : '' }, projectLabel(projectOf(pid)))),
        el('th', { className: 'pgnum' }, 'Planned'), el('th', { className: 'pgnum' }, 'Available'), el('th', { className: 'pgnum' }, 'Tracked'), el('th', {}, '')),
      stats.map(x => el('tr', {},
        el('td', { className: 'pgperson' }, el('strong', {}, x.p.name), x.off ? el('div', { className: 'muted small' }, `${h(x.off)} off`) : null),
        cols.map(pid => cell(x.p.id, pid)),
        el('td', { className: 'pgnum strong' + (x.cls.includes('over') ? ' overtext' : '') }, h(x.planned)), el('td', { className: 'pgnum' }, x.weekly ? h(x.available) : '-'),
        el('td', { className: 'pgnum' }, h(x.tracked)), el('td', {}, el('span', { className: x.cls }, x.label)))),
      el('tr', { className: 'pgtotal' }, el('td', { className: 'pgperson' }, 'Total'),
        cols.map(pid => {
          const pl = stats.reduce((n, x) => n + plannedOf(x.p.id, pid), 0), tr = stats.reduce((n, x) => n + trackedOf(x.p.id, pid), 0);
          return el('td', { className: 'pgcell' }, el('div', {}, h(pl)), el('div', { className: 'muted small' }, `${h(tr)} done`));
        }),
        el('td', { className: 'pgnum' }, h(stats.reduce((n, x) => n + x.planned, 0))), el('td', { className: 'pgnum' }, h(teamAvailable)), el('td', { className: 'pgnum' }, h(stats.reduce((n, x) => n + x.tracked, 0))), el('td')))),
      el('div', { className: 'planadd' }, select(choices, '', v => { if (v) plan.cols.push(Number(v)); return render(); }, '+ Add a project column')));
  } else {
    body = stats.map(x => {
      const p = x.p;
      const ids = [...new Set([...x.mine.map(y => y.project_id), ...x.done.map(y => y.project_id), ...(plan.adding[p.id] || [])])];
      const rows = ids.map(id => {
        const pl = plannedOf(p.id, id), tr = trackedOf(p.id, id);
        return el('div', { className: 'trow' },
          el('div', { className: 'acol pgname', style: 'flex:2' }, projectLabel(projectOf(id))),
          el('div', { className: 'acol' }, hoursBox(p.id, id, 80)),
          el('div', { className: 'acol time' }, h(tr)),
          el('div', { className: 'acol time ' + (pl && tr > pl * 1.1 ? 'overtext' : '') }, pl ? `${tr - pl >= 0 ? '+' : ''}${(tr - pl).toFixed(1)}h` : '-'));
      });
      const choices = data.projects.filter(y => y.active && !ids.includes(y.id)).map(y => [y.id, `${y.client}: ${y.name}`]);
      return el('div', { className: 'card tlist planblock' },
        el('div', { className: 'tbarhead planhead' }, el('strong', {}, p.name),
          el('span', { className: 'muted small' }, `${h(x.planned)} planned of ${h(x.available)} available${x.off ? ` (${h(x.off)} off)` : ''}  ·  ${h(x.tracked)} tracked`),
          el('span', { className: 'spacer' }), el('span', { className: x.cls }, x.label)),
        el('div', { className: 'trow thead' }, el('div', { className: 'acol', style: 'flex:2' }, 'Project'), el('div', { className: 'acol' }, 'Planned'),
          el('div', { className: 'acol' }, 'Tracked'), el('div', { className: 'acol' }, 'Difference')),
        rows.length ? rows : el('div', { className: 'note' }, 'Nothing planned or tracked this week.'),
        el('div', { className: 'planadd' }, select(choices, '', v => { if (v) { (plan.adding[p.id] ||= []).push(Number(v)); } return render(); }, '+ Add a project')));
    });
  }
  // the meter runs to 120% so overbooking shows; the dark line marks 100% of available hours
  const meter = el('div', { className: 'umeter big' }, el('div', { className: 'ufill' + (teamPlanned <= teamAvailable ? ' good' : ' over'), style: `width:${Math.min(100, teamAvailable ? teamPlanned / teamAvailable * 100 / 1.2 : 0)}%` }),
    el('div', { className: 'utarget', style: `left:${100 / 1.2}%`, title: '100% of available hours' }));
  const setMode = m => () => { plan.mode = m; localStorage.setItem('planmode', m); return render(); };
  return [el('div', { className: 'bar reporttop' },
      el('div', { className: 'tabs' }, button('Grid', setMode('grid'), plan.mode === 'grid' ? 'on' : ''), button('By person', setMode('people'), plan.mode !== 'grid' ? 'on' : '')),
      el('span', { className: 'datebox' }, el('span', { className: 'cal' }), weekSpan(plan.week)),
      button('‹', go(-1), 'stepper'), button('›', go(1), 'stepper'),
      plan.week !== weekOf(today) ? button('This week', () => { plan.week = weekOf(today); plan.cols = []; return render(); }, 'link') : null,
      select(data.users.filter(p => p.active && (isAdmin() || data.team.includes(p.id))).map(p => [p.id, p.name]), plan.person, v => { plan.person = v; return render(); }, 'Everyone'),
      el('span', { className: 'spacer' }),
      button('Copy last week’s plan', async () => {
        const out = await api('POST', 'plans', { week: plan.week });
        say(out.copied ? `Copied ${out.copied} planned row${out.copied === 1 ? '' : 's'} from last week.` : 'Nothing new to copy from last week.', true);
        return render();
      }, 'outline')),
    card(el('div', { className: 'utop' },
      el('div', { className: 'ubig' }, el('small', {}, 'Team planned'), el('b', {}, teamAvailable ? `${Math.round(teamPlanned / teamAvailable * 100)}%` : '-'),
        el('span', { className: 'muted small' }, 'of available hours')),
      el('div', { className: 'umid' }, meter,
        el('div', { className: 'ulegend muted small' }, el('span', { className: 'lgfill' }), 'Planned', el('span', { className: 'lgline' }), '100% of available hours'),
        el('div', { className: 'muted small' }, `${h(teamPlanned)} planned  ·  ${h(teamAvailable)} available after time off  ·  ${h(teamTracked)} tracked`)))),
    ...[].concat(body),
    el('div', { className: 'note' }, 'Type the hours each person should spend on each project this week; a blank box means none. Available = their weekly hours (set on the Dashboard) less time off (Team > Time off). Overbooked: more planned than available. Has room: under 80% planned.')];
}

const span12 = e => e.end ?`${clock12(new Date(e.start * 1000))} - ${clock12(new Date(e.end * 1000))}` : 'running';

// third item: who sees the menu link (the server enforces access on its own)
const screens = { tracker: ['Time tracker', tracker], calendar: ['Calendar', calendar], timesheet: ['Timesheet', timesheet], dashboard: ['Dashboard', dashboard], reports: ['Reports', reports],
  retainers: ['Retainers', retainers, () => isAdmin() || data.managed.length], clientreport: ['Client report', clientReport, () => isAdmin() || data.managed.length],
  approvals: ['Approvals', approvals, () => isAdmin() || data.team.length], planning: ['Planning', planningScreen, () => isAdmin() || data.team.length],
  projects: ['Projects', projects],
  team: ['Team', team, isAdmin], clients: ['Clients', clientsScreen, isAdmin], tags: ['Tags', tagsScreen, isAdmin], importer: ['Import', importer, isAdmin],
  clockify: ['Clockify', clockifyScreen, () => isAdmin() && data.clockify !== undefined],
  notify: ['Notifications', notifyScreen, () => isAdmin() && data.notify !== undefined],
  hubspot: ['HubSpot', hubspotScreen, () => isAdmin() && data.hubspot !== undefined],
  audit: ['Audit log', audit, isAdmin] };

const SECTION = { dashboard: 'Analyze', reports: 'Analyze', retainers: 'Analyze', clientreport: 'Analyze', approvals: 'Manage', planning: 'Manage', projects: 'Manage', team: 'Manage', clients: 'Manage', tags: 'Manage',
  importer: 'Settings', clockify: 'Settings', notify: 'Settings', hubspot: 'Settings', audit: 'Settings' };
// Simple line icons (16x16), drawn for this app.
const svg = body => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS = {
  tracker: svg('<circle cx="8" cy="8" r="6.2"/><path d="M8 4.5V8l2.5 1.5"/>'),
  timesheet: svg('<rect x="2" y="2.5" width="12" height="11" rx="1"/><path d="M2 6h12M2 9.5h12M6 6v7.5M10 6v7.5"/>'),
  calendar: svg('<rect x="2" y="3" width="12" height="11" rx="1"/><path d="M2 6.5h12M5 1.8v2.4M11 1.8v2.4M5 9h1M7.5 9h1M10 9h1M5 11.5h1M7.5 11.5h1"/>'),
  dashboard: svg('<rect x="2" y="2" width="5" height="6"/><rect x="9" y="2" width="5" height="3.5"/><rect x="2" y="10" width="5" height="4"/><rect x="9" y="7.5" width="5" height="6.5"/>'),
  reports: svg('<path d="M2 14h12"/><rect x="3" y="8" width="2" height="5"/><rect x="7" y="4" width="2" height="9"/><rect x="11" y="10" width="2" height="3"/>'),
  retainers: svg('<circle cx="8" cy="8" r="6.2"/><path d="M8 1.8V8h6.2"/>'),
  clientreport: svg('<path d="M3.5 1.8h6l3 3v9.4h-9z"/><path d="M9.5 1.8v3h3"/><path d="M5.5 12V10M8 12V8M10.5 12V9.5"/>'),
  approvals: svg('<rect x="2.5" y="2" width="9" height="12" rx="1"/><path d="M5 5.5h4M5 8h3"/><circle cx="11.5" cy="11.5" r="2.5"/><path d="M10.4 11.5l.8.8 1.4-1.5"/>'),
  projects: svg('<path d="M3.5 1.8h6l3 3v9.4h-9z"/><path d="M9.5 1.8v3h3M5.5 8h5M5.5 10.5h5"/>'),
  planning: svg('<rect x="2" y="3" width="12" height="11" rx="1"/><path d="M2 6.5h12M5 1.8v2.4M11 1.8v2.4"/><path d="M4.5 9h4M4.5 11.5h7"/>'),
  team: svg('<circle cx="6" cy="5.5" r="2.3"/><path d="M1.8 13.5c.4-2.4 2.1-3.7 4.2-3.7s3.8 1.3 4.2 3.7"/><circle cx="11.3" cy="6" r="1.8"/><path d="M11.5 9.6c1.5.1 2.5 1.2 2.8 3"/>'),
  clients: svg('<circle cx="8" cy="8" r="6.2"/><circle cx="8" cy="6.5" r="2.2"/><path d="M4.2 12.6c.8-1.6 2.2-2.4 3.8-2.4s3 .8 3.8 2.4"/>'),
  tags: svg('<path d="M2 3v4.5l6.5 6.5 5-5L7 2.5H2.5z"/><circle cx="5" cy="5.5" r="1"/>'),
  more: svg('<path d="M4.5 6.5L8 10l3.5-3.5"/>'),
  less: svg('<path d="M4.5 9.5L8 6l3.5 3.5"/>'),
  importer: svg('<path d="M8 2v8M4.8 7l3.2 3.2L11.2 7M2.5 11v2.5h11V11"/>'),
  clockify: svg('<path d="M13.5 6A5.8 5.8 0 0 0 3 4.5M2.5 10a5.8 5.8 0 0 0 10.5 1.5"/><path d="M3 1.8v2.9h2.9M13 14.2v-2.9h-2.9"/>'),
  notify: svg('<path d="M4 11V7a4 4 0 0 1 8 0v4l1.3 1.5H2.7z"/><path d="M6.6 14a1.5 1.5 0 0 0 2.8 0"/>'),
  hubspot: svg('<circle cx="10.5" cy="9.5" r="2.5"/><circle cx="3.5" cy="4" r="1.5"/><path d="M4.7 5l3.8 3M10.5 7V3.5"/><circle cx="10.5" cy="2.8" r=".8"/>'),
  audit: svg('<path d="M3.5 1.8h9v12.4h-9z"/><path d="M5.5 5h5M5.5 7.5h5M5.5 10h3"/>'),
};

let drawing = 0, navMore = false;
async function render() {
  const turn = ++drawing;
  // Left menu in groups, each item with a small line icon, as in Clockify.
  const waitingWeeks = (data.weeks || []).filter(w => w.status === 'submitted' && w.user_id !== data.me.id).length;
  let lastSection = null;
  const items = [];
  // Like Clockify's "Show more": the setup screens stay folded away unless opened (or one of them is in use).
  const extra = key => SECTION[key] === 'Settings';
  const open = navMore || extra(view);
  for (const [key, s] of Object.entries(screens)) {
    if (s[2] && !s[2]()) continue;
    if (extra(key) && !open) continue;
    const section = SECTION[key] || '';
    if (section !== lastSection && section) items.push(el('div', { className: 'navsection' }, section));
    lastSection = section;
    const icon = el('span', { className: 'navicon' });
    icon.innerHTML = ICONS[key] || ''; // fixed drawings from this file, never typed text
    items.push(el('button', { type: 'button', className: key === view ? 'on' : '', title: s[0],
      onclick: guard(() => { view = key; editing = null; projectForm = null; notifyForm = null; pending = null; cal.form = null; listView.q = ''; ts.adding = null; return render(); }) },
      icon, el('span', {}, s[0]), key === 'approvals' && waitingWeeks ? el('span', { className: 'navdot', title: `${waitingWeeks} waiting` }) : null));
  }
  if (Object.entries(screens).some(([key, s]) => extra(key) && (!s[2] || s[2]()))) {
    const icon = el('span', { className: 'navicon' });
    icon.innerHTML = ICONS[open ? 'less' : 'more'];
    const toggle = el('button', { type: 'button', className: 'navmore', onclick: guard(() => { navMore = !open; if (!navMore && extra(view)) view = 'tracker'; return render(); }) },
      icon, el('span', {}, open ? 'Show less' : 'Show more'));
    const at = items.findIndex(x => x.textContent === 'Settings');
    if (at >= 0) items.splice(at, 1, toggle); else items.push(toggle);
  }
  $('nav').replaceChildren(...items);
  $('who').replaceChildren(`${data.me.name} (${data.me.role}) `, button(hosted() ? 'Sign out' : 'Switch user', async () => {
    if (hosted()) await window.auth.logout(); else await api('POST', 'logout', {});
    await signIn();
  }, 'link'));
  document.body.classList.add('busy'); // a thin moving bar under the header while a screen loads
  try {
    const content = await screens[view][1]();
    if (turn === drawing) $('main').replaceChildren(el('h1', { className: 'pagetitle' }, screens[view][0]), ...content.filter(Boolean));
  } finally {
    if (turn === drawing) document.body.classList.remove('busy');
  }
}
async function refresh() { data = await api('GET', 'bootstrap'); await render(); }
// Bring back the last report view, only for the same person who saved it.
function restoreView() {
  try {
    const { tab, who, ...saved } = JSON.parse(localStorage.getItem('reportView') || '{}');
    if (who !== data.me.id) return;
    for (const k of Object.keys(saved)) if (k in filters && k !== 'from' && k !== 'to') filters[k] = saved[k];
    if (['summary', 'detailed'].includes(tab)) reportTab = tab;
  } catch { /* nothing saved */ }
}

async function signIn(why = {}) {
  drawing++;
  data = null; view = 'tracker'; draft = blank(); editing = null; projectForm = null; reportTab = 'summary';
  Object.assign(filters, { user: '', group: '', client: '', project: '', tag: '', billable: '', q: '' });
  savedId = ''; auditWho = ''; Object.assign(saveForm, { name: '', shared: false }); Object.assign(upload, { csv: '', result: null });
  $('nav').replaceChildren(); $('who').replaceChildren();
  if (hosted()) {
    const stranger = why.code === 'not_member'; // signed in, but not on the Team screen
    if (stranger) {
      $('main').replaceChildren(card(el('div', { className: 'bar' }, el('strong', {}, why.error)),
        el('div', { className: 'bar' }, button('Sign out and use another account', async () => { await window.auth.logout(); return signIn(); }))));
      return;
    }
    const form = { email: '', word: '' };
    const note = el('div', { className: 'bar' }, why.detail ? `Sign-in did not finish: ${why.detail}.` : '');
    const need = both => {
      form.email = form.email.trim();
      if (!form.email || (both && !form.word)) throw new Error(both ? 'Enter your work email and a password.' : 'Enter your work email first.');
    };
    const enter = async () => { // signed in with Identity: now see whether the server lets this person in
      const res = await fetch('/api/bootstrap');
      if (!res.ok) return signIn({ ...await res.json().catch(() => ({})), detail: res.headers.get('X-Sign-In') || '' });
      data = await res.json();
      restoreView();
      await render();
    };
    $('main').replaceChildren(card(
      el('div', { className: 'bar' }, el('strong', {}, 'Sign in with your work Google account to use Amplify Time.')),
      el('div', { className: 'bar' }, button('Sign in with Google', () => window.auth.login(), 'primary')),
      el('div', { className: 'bar' }, 'Or use your work email and a password:'),
      el('div', { className: 'bar' },
        input('', v => form.email = v, { type: 'email', placeholder: 'Work email', autocomplete: 'username' }),
        input('', v => form.word = v, { type: 'password', placeholder: 'Password', autocomplete: 'current-password' }),
        button('Sign in', async () => { need(true); await window.auth.password(form.email, form.word); await enter(); }),
        button('Create account', async () => {
          need(true);
          if (await window.auth.create(form.email, form.word)) return enter();
          note.textContent = `Check ${form.email} for a confirmation email and click the link in it to finish.`;
        }),
        button('Forgot password', async () => {
          need(false);
          await window.auth.forgot(form.email);
          note.textContent = `If ${form.email} has an account, a link to set a new password is on its way.`;
        })),
      note));
    return;
  }
  const users = await (await fetch('/api/test-users')).json();
  $('main').replaceChildren(card(el('div', { className: 'bar' }, el('strong', {}, 'Test sign-in (Google sign-in is not connected yet). Pick a person:')),
    el('div', { className: 'bar' }, users.map(u => button(`${u.name} (${u.role})`, async () => {
      await api('POST', 'login', { user_id: u.id });
      data = await api('GET', 'bootstrap');
      restoreView();
      await render();
    })))));
}

// Waits here until the person, already signed in by the link in a "forgot password" email, has saved a new password.
function newPassword() {
  return new Promise(done => {
    let word = '';
    $('main').replaceChildren(card(
      el('div', { className: 'bar' }, el('strong', {}, 'Choose a new password.')),
      el('div', { className: 'bar' },
        input('', v => word = v, { type: 'password', placeholder: 'New password', autocomplete: 'new-password' }),
        button('Save password', async () => {
          if (!word) throw new Error('Enter a new password.');
          await window.auth.setPassword(word);
          done();
        }, 'primary'))));
  });
}

setInterval(() => {
  const clock = $('clock');
  if (clock) clock.textContent = duration(Math.max(0, Date.now() / 1000 - clock.dataset.start));
  document.title = clock ? `${clock.textContent} · Amplify Time` : hosted() ? 'Amplify Time' : 'Amplify Time (test)'; // running time shows on the browser tab
}, 1000);

guard(async () => {
  const came = location.hash.length > 1; // just back from Google
  const trouble = hosted() ? await window.auth.ready() : ''; // finishes a sign-in that has just come back from Google
  if (hosted() && window.auth.newPassword) await newPassword(); // came from a "forgot password" email
  const res = await fetch('/api/bootstrap');
  if (!res.ok) {
    const why = await res.json().catch(() => ({}));
    // Says why a sign-in did not stick, instead of silently showing the button again.
    if (res.status === 401 && (came || !trouble)) why.detail = trouble || res.headers.get('X-Sign-In') || '';
    return signIn(why);
  }
  data = await res.json();
  restoreView();
  await render();
})();

// When a new version goes live while this tab is open, offer a reload (checked every few minutes and when the tab
// comes back into view). Only in the hosted build, where file names carry a version.
const loadedVersion = /app\.js\?v=([a-f0-9]+)/.exec(document.querySelector('script[src*="app.js"]')?.getAttribute('src') || '')?.[1];
async function checkVersion() {
  if (!loadedVersion || $('update')) return;
  try {
    const page = await (await fetch('/', { cache: 'no-store' })).text();
    const live = /app\.js\?v=([a-f0-9]+)/.exec(page)?.[1];
    if (live && live !== loadedVersion) {
      document.body.append(el('div', { id: 'update' }, 'A new version of Amplify Time is ready.',
        el('button', { type: 'button', textContent: 'Reload', onclick: () => location.reload() })));
    }
  } catch { /* offline: try again later */ }
}
setInterval(checkVersion, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
