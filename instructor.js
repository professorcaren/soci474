import { sb, $, h, countdown, sha256hex } from './lib.js';
import { formGroups, buildHistory, placeLate } from './pairing.js';
import QRCode from 'https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm';

const app = $('#app');
const studentPage = new URL('./', location.href).href;

// Default seat zones for Chapman 125: three sections, front and back, plus the floor.
const CHAPMAN_ZONES = [
  ['L-front', 5, 1], ['C-front', 5, 2], ['R-front', 5, 3],
  ['L-back', 5, 4], ['C-back', 5, 5], ['R-back', 5, 6], ['Floor', 3, 7],
];

let session = null;
let activities = [];
let tick = null;
let poll = null;
let channel = null;

function show(...kids) {
  app.replaceChildren(...kids);
}

// Sign-in ------------------------------------------------------------------

async function signInView() {
  const email = h('input', { type: 'email', placeholder: 'you@unc.edu', autocomplete: 'username' });
  const pw = h('input', { type: 'password', placeholder: 'Password (if you set one)', autocomplete: 'current-password' });
  const msg = h('p', { class: 'muted' });
  show(h('form', {
    class: 'card',
    onsubmit: async (e) => {
      e.preventDefault();
      if (pw.value) {
        const { error } = await sb.auth.signInWithPassword({ email: email.value, password: pw.value });
        if (error) msg.textContent = error.message;
        else location.reload();
        return;
      }
      const { error } = await sb.auth.signInWithOtp({ email: email.value, options: { emailRedirectTo: location.href } });
      msg.textContent = error ? error.message : 'Check your email for the sign-in link.';
    },
  }, h('h2', {}, 'Instructor sign-in'), email, pw,
  h('button', {}, 'Sign in'),
  h('p', { class: 'muted' }, 'Leave the password blank to get an email link instead.'), msg));
}

// Lets the lectern computer sign in without checking email.
async function setPassword() {
  const pw = h('input', { type: 'password', placeholder: 'New password (8+ characters)', autocomplete: 'new-password', minlength: 8 });
  const msg = h('p', { class: 'muted' });
  show(h('form', {
    class: 'card',
    onsubmit: async (e) => {
      e.preventDefault();
      const { error } = await sb.auth.updateUser({ password: pw.value });
      msg.textContent = error ? error.message : 'Password set. You can now sign in with it on any computer.';
    },
  }, h('h2', {}, 'Set a password'), pw, h('button', {}, 'Save'),
  h('p', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); home(); } }, 'Back')), msg));
}

async function checkStaff() {
  const { data } = await sb.rpc('is_staff');
  if (data) return true;
  const { data: { user } } = await sb.auth.getUser();
  show(h('div', { class: 'card' },
    h('h2', {}, 'Not staff yet'),
    h('p', {}, 'Run this once in the Supabase SQL editor, then reload:'),
    h('pre', {}, `insert into staff values ('${user.id}');`)));
  return false;
}

// Home: sessions, students, zones ----------------------------------------------

async function home() {
  stopTimers();
  const { data: sessions } = await sb.from('sessions').select('*').order('class_date');
  const { count } = await sb.from('students').select('*', { count: 'exact', head: true });
  const file = h('input', { type: 'file', accept: '.json' });
  const n = h('input', { type: 'number', value: 60, min: 1, max: 150 });

  show(
    h('div', { class: 'card' }, h('h2', {}, 'Sessions'),
      (sessions || []).map((s) => h('p', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); openSession(s.id); } },
        `${s.class_date} · ${s.title}`))),
      h('p', { class: 'muted' }, 'Load a session from an activities file (e.g. activities/day1.json):'),
      file, h('button', { onclick: () => loadFile(file.files[0]) }, 'Load')),
    h('div', { class: 'card' }, h('h2', {}, 'Students'),
      h('p', {}, `${count ?? 0} personal links issued.`),
      h('p', { class: 'muted' }, 'Generate new links (downloads a CSV once; links cannot be shown again):'),
      n, h('button', { onclick: () => makeLinks(Number(n.value)) }, 'Generate')),
    h('div', { class: 'card' }, h('h2', {}, 'Seat zones'),
      h('button', { onclick: setZones }, 'Use Chapman 125 zones')),
    h('p', { class: 'muted' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); setPassword(); } }, 'Set a password for signing in')),
  );
}

async function setZones() {
  await sb.from('zones').upsert(CHAPMAN_ZONES.map(([name, capacity, sort]) => ({ name, capacity, sort })));
  alertCard('Zones set.');
}

async function makeLinks(n) {
  const rows = [];
  const lines = ['number,token,link'];
  for (let i = 0; i < n; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const token = btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
    rows.push({ token_hash: await sha256hex(token) });
    lines.push(`${i + 1},${token},${studentPage}#t=${token}`);
  }
  const { error } = await sb.from('students').insert(rows);
  if (error) return alertCard(error.message);
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  h('a', { href: URL.createObjectURL(blob), download: 'student-links.csv' }).click();
  home();
}

async function loadFile(file) {
  if (!file) return;
  const spec = JSON.parse(await file.text());
  const { data: s, error } = await sb.from('sessions').insert(spec.session).select().single();
  if (error) return alertCard(error.message);
  for (const [i, a] of spec.activities.entries()) {
    const { data: act, error: e2 } = await sb.from('activities').insert({
      session_id: s.id, sort: i + 1, title: a.title, roles: a.roles, extra_role: a.extra_role ?? null,
      observers_per_group: a.observers_per_group ?? 0, forms: a.forms ?? {}, general: a.general ?? '',
      role_labels: a.role_labels ?? {},
    }).select().single();
    if (e2) return alertCard(e2.message);
    const texts = Object.entries(a.role_texts || {}).map(([role_key, body]) => ({ activity_id: act.id, role_key, body }));
    if (texts.length) await sb.from('role_texts').insert(texts);
  }
  openSession(s.id);
}

function alertCard(text) {
  app.prepend(h('div', { class: 'card notice' }, text));
}

// Session console ---------------------------------------------------------------

async function openSession(id) {
  stopTimers();
  const { data } = await sb.from('sessions').select('*').eq('id', id).single();
  session = data;
  await refreshActivities();
  renderSession();
  channel = sb.channel('console')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'checkins', filter: `session_id=eq.${id}` }, updateCount)
    .subscribe();
}

async function refreshActivities() {
  const { data } = await sb.from('activities').select('*').eq('session_id', session.id).order('sort');
  activities = data || [];
}

async function updateCount() {
  const { count } = await sb.from('checkins').select('*', { count: 'exact', head: true }).eq('session_id', session.id);
  const el = $('#count');
  if (el) el.textContent = `${count} checked in`;
}

async function renderSession() {
  stopTimers();
  const url = `${studentPage}?s=${session.id}`;
  const canvas = h('canvas', { class: 'qr' });
  QRCode.toCanvas(canvas, url, { width: 360, margin: 1 });

  const cards = activities.map((a) => activityCard(a));
  show(
    h('p', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); home(); } }, '← Sessions')),
    h('div', { class: 'card center' }, h('h2', {}, session.title), canvas,
      h('p', { class: 'big', id: 'count' }, '…'), h('p', { class: 'muted small' }, url)),
    ...cards,
  );
  updateCount();
  for (const a of activities) if (a.status !== 'draft') showResults(a);
  const running = activities.find((a) => a.status === 'running');
  if (running) {
    tick = setInterval(() => {
      const el = $(`#timer-${running.id}`);
      if (el) el.textContent = countdown(running.timer_ends_at);
    }, 1000);
  }
}

function activityCard(a) {
  const minutes = h('input', { type: 'number', value: 8, min: 1, max: 60, class: 'short' });
  const btn = (label, fn, cls = '') => h('button', { class: cls, onclick: async () => { await fn(); await refreshActivities(); renderSession(); } }, label);
  const controls = {
    draft: [btn('Pair', () => pair(a), 'primary')],
    paired: [minutes, btn('Start timer', () => setStatus(a, 'running', Number(minutes.value)), 'primary'), btn('Fill late arrivals', () => fillLate(a)), btn('Unpair', () => unpair(a))],
    running: [btn('Stop', () => setStatus(a, 'closed'), 'primary'), btn('Fill late arrivals', () => fillLate(a))],
    closed: [btn(a.revealed ? 'Hide roles' : 'Reveal all roles', () => sb.from('activities').update({ revealed: !a.revealed }).eq('id', a.id)), btn('Reopen timer', () => setStatus(a, 'running', Number(minutes.value))), minutes],
  }[a.status];
  return h('div', { class: 'card' },
    h('h2', {}, a.title, ' ', h('span', { class: 'tag' }, a.status)),
    a.status === 'running' ? h('p', { class: 'timer', id: `timer-${a.id}` }, countdown(a.timer_ends_at)) : null,
    h('div', { class: 'controls' }, controls),
    h('div', { id: `groups-${a.id}` }),
    h('div', { id: `results-${a.id}` }));
}

async function setStatus(a, status, minutes) {
  const patch = { status };
  if (status === 'running') patch.timer_ends_at = new Date(Date.now() + minutes * 60000).toISOString();
  await sb.from('activities').update(patch).eq('id', a.id);
}

async function pair(a) {
  const { data: checks } = await sb.from('checkins').select('student_id').eq('session_id', session.id);
  const students = (checks || []).map((c) => c.student_id);
  if (!students.length) return alertCard('No one is checked in yet.');
  const { data: past } = await sb.from('assignments').select('activity_id, group_no, student_id, role_key');
  const history = buildHistory((past || []).map((p) => ({ activityId: p.activity_id, group: p.group_no, studentId: p.student_id })));
  const observed = new Map();
  for (const p of past || []) if (p.role_key === 'observer') observed.set(p.student_id, (observed.get(p.student_id) || 0) + 1);
  const { data: zones } = await sb.from('zones').select('*').order('sort');
  const rows = formGroups({
    students, roles: a.roles, extraRole: a.extra_role, observersPerGroup: a.observers_per_group,
    history, observed, zones: zones || [],
  });
  const { error } = await sb.from('assignments').insert(rows.map((r) => ({
    activity_id: a.id, student_id: r.studentId, group_no: r.group, role_key: r.role, zone: r.zone,
  })));
  if (error) return alertCard(error.message);
  await setStatus(a, 'paired');
}

async function fillLate(a) {
  const { data: checks } = await sb.from('checkins').select('student_id').eq('session_id', session.id);
  const { data: cur } = await sb.from('assignments').select('group_no, role_key, zone, student_id').eq('activity_id', a.id);
  const taken = new Set((cur || []).map((c) => c.student_id));
  const current = (cur || []).map((c) => ({ group: c.group_no, role: c.role_key, zone: c.zone, studentId: c.student_id }));
  const adds = [];
  for (const { student_id } of checks || []) {
    if (taken.has(student_id)) continue;
    const r = placeLate(student_id, current, a.extra_role);
    current.push(r);
    adds.push({ activity_id: a.id, student_id, group_no: r.group, role_key: r.role, zone: r.zone, late: true });
  }
  if (adds.length) await sb.from('assignments').insert(adds);
  alertCard(`${adds.length} late arrival${adds.length === 1 ? '' : 's'} placed.`);
}

async function unpair(a) {
  await sb.from('assignments').delete().eq('activity_id', a.id);
  await sb.from('activities').update({ status: 'draft', timer_ends_at: null, revealed: false }).eq('id', a.id);
}

// Results ------------------------------------------------------------------------

async function showResults(a) {
  const draw = async () => {
    const box = $(`#results-${a.id}`);
    if (!box) return;
    const [{ data: resp }, { data: res }, { data: asg }] = await Promise.all([
      sb.from('responses').select('form_key, data, student_id').eq('activity_id', a.id),
      sb.from('results').select('group_no, data').eq('activity_id', a.id),
      sb.from('assignments').select('student_id, role_key, group_no').eq('activity_id', a.id),
    ]);
    const roleOf = new Map((asg || []).map((x) => [x.student_id, x.role_key]));
    const groups = new Set((asg || []).filter((x) => x.group_no > 0).map((x) => x.group_no)).size;
    const parts = [h('p', { class: 'muted' }, `${groups} groups · ${(res || []).length} deals logged · ${(resp || []).length} form answers`)];
    for (const [key, f] of Object.entries(a.forms || {})) {
      const rows = key === 'deal'
        ? (res || []).map((r) => ({ data: r.data, role: 'group' }))
        : (resp || []).filter((r) => r.form_key === key).map((r) => ({ data: r.data, role: roleOf.get(r.student_id) }));
      if (!rows.length) continue;
      parts.push(h('h3', {}, f.title));
      for (const q of f.questions) parts.push(chart(q, rows));
    }
    box.replaceChildren(...parts);
  };
  await draw();
  poll = poll || [];
  poll.push(setInterval(draw, 3000));
}

function chart(q, rows) {
  const vals = rows.map((r) => r.data?.[q.key]).filter((v) => v !== undefined);
  if (q.type === 'number') {
    const nums = vals.map(Number).filter(Number.isFinite).sort((x, y) => x - y);
    if (!nums.length) return null;
    const median = nums[Math.floor(nums.length / 2)];
    return h('p', {}, `${q.label}: median ${median} (n = ${nums.length}, range ${nums[0]}–${nums[nums.length - 1]})`);
  }
  const options = q.type === 'scale'
    ? Array.from({ length: q.max - q.min + 1 }, (_, i) => String(q.min + i))
    : q.options;
  const counts = Object.fromEntries(options.map((o) => [o, 0]));
  for (const v of vals) if (String(v) in counts) counts[String(v)]++;
  const total = vals.length || 1;
  return h('div', { class: 'chart' }, h('p', {}, q.label),
    options.map((o) => h('div', { class: 'bar-row' },
      h('span', { class: 'bar-label' }, o),
      h('span', { class: 'bar', style: `width:${(100 * counts[o]) / total}%` }),
      h('span', { class: 'bar-n' }, String(counts[o])))));
}

function stopTimers() {
  clearInterval(tick);
  for (const p of poll || []) clearInterval(p);
  poll = [];
  if (channel) { sb.removeChannel(channel); channel = null; }
}

// Start ------------------------------------------------------------------------------

(async () => {
  const { data: { session: auth } } = await sb.auth.getSession();
  if (!auth || auth.user.is_anonymous) return signInView();
  if (await checkStaff()) home();
})();
