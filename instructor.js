import { sb, $, h, elapsed } from './lib.js?v=42d86d77';
import { formGroups, buildHistory, placeLateArrivals } from './pairing.js?v=42d86d77';
import QRCode from 'https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm';

const app = $('#app');
const studentPage = new URL('./', location.href).href;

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

// Home: open today's class (or the next one) -----------------------------------

let sessions = [];

async function home() {
  stopTimers();
  const { data } = await sb.from('sessions').select('*').not('slug', 'is', null).order('class_date');
  sessions = data || [];
  if (!sessions.length) {
    return show(h('div', { class: 'card' }, h('h2', {}, 'No class days yet'),
      h('p', {}, 'Class days are added from the course repo with `npm run sync`.'), setupLinks()));
  }
  const today = new Date().toLocaleDateString('en-CA');
  const pick = sessions.find((x) => x.class_date >= today) || sessions[sessions.length - 1];
  openSession(pick.id);
}

function dayPicker() {
  const today = new Date().toLocaleDateString('en-CA');
  const label = (x) => {
    const d = new Date(`${x.class_date}T12:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    return `${d} · ${x.title}${x.class_date === today ? ' (today)' : ''}`;
  };
  return h('select', { class: 'day-picker', onchange: (e) => openSession(e.target.value) },
    sessions.map((x) => h('option', { value: x.id, selected: x.id === session.id }, label(x))));
}

function setupLinks() {
  const link = (text, fn) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); fn(); } }, text);
  return h('p', { class: 'muted small center' }, link('Set a password', setPassword));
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
    dayPicker(),
    h('div', { class: 'card center' }, h('h2', {}, session.title), canvas,
      h('p', { class: 'big', id: 'count' }, '…'), h('p', { class: 'muted small' }, url)),
    ...cards,
    setupLinks(),
  );
  updateCount();
  for (const a of activities) if (a.status !== 'draft') showResults(a);
  const running = activities.find((a) => a.status === 'running');
  if (running) {
    tick = setInterval(() => {
      const el = $(`#timer-${running.id}`);
      if (el) el.textContent = elapsed(running.started_at);
    }, 1000);
  }
}

const NEXT_STEP = {
  draft: () => 'Next: press Pair once everyone has scanned in.',
  paired: () => 'Phones now show roles and seats. Press Start when people are together; the clock counts up.',
  running: () => 'Negotiating. Late arrivals can still be placed.',
  closed: (a) => (a.revealed ? 'Roles are revealed. Results update below.' : 'Done. Reveal all roles for the debrief.'),
};

function activityCard(a) {
  const btn = (label, fn, cls = '') => h('button', { class: cls, onclick: async () => { await fn(); await refreshActivities(); renderSession(); } }, label);
  const controls = {
    draft: [btn('Pair', () => pair(a), 'primary')],
    paired: [btn('Start', () => setStatus(a, 'running'), 'primary'), btn('Fill late arrivals', () => fillLate(a)), btn('Unpair', () => unpair(a))],
    running: [btn('Stop', () => setStatus(a, 'closed'), 'primary'), btn('Fill late arrivals', () => fillLate(a))],
    closed: [btn(a.revealed ? 'Hide roles' : 'Reveal all roles', () => sb.from('activities').update({ revealed: !a.revealed }).eq('id', a.id)), btn('Reopen', () => setStatus(a, 'running'))],
  }[a.status];
  return h('div', { class: 'card' },
    h('h2', {}, a.title, ' ', h('span', { class: 'tag' }, a.status)),
    h('p', { class: 'muted' }, NEXT_STEP[a.status](a)),
    a.status === 'running' ? h('p', { class: 'timer', id: `timer-${a.id}` }, elapsed(a.started_at)) : null,
    h('div', { class: 'controls' }, controls),
    h('div', { id: `groups-${a.id}` }),
    h('div', { id: `results-${a.id}` }));
}

async function setStatus(a, status) {
  const patch = { status };
  if (status === 'running') patch.started_at = new Date().toISOString();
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
  const late = (checks || []).map((c) => c.student_id).filter((id) => !taken.has(id));
  if (!late.length) return alertCard('No late arrivals to place.');
  const { data: past } = await sb.from('assignments').select('activity_id, group_no, student_id');
  const history = buildHistory((past || []).map((p) => ({ activityId: p.activity_id, group: p.group_no, studentId: p.student_id })));
  const { data: zones } = await sb.from('zones').select('*').order('sort');
  const rows = placeLateArrivals({
    late, roles: a.roles, extraRole: a.extra_role, history, zones: zones || [],
    current: (cur || []).map((c) => ({ group: c.group_no, role: c.role_key, zone: c.zone, studentId: c.student_id })),
  });
  const { error } = await sb.from('assignments').insert(rows.map((r) => ({
    activity_id: a.id, student_id: r.studentId, group_no: r.group, role_key: r.role, zone: r.zone, late: true,
  })));
  if (error) return alertCard(error.message);
  const fresh = Math.floor(late.length / a.roles.length);
  const extra = late.length - fresh * a.roles.length;
  alertCard(`${late.length} late: ${fresh} new group${fresh === 1 ? '' : 's'}${extra ? `, ${extra} added to a group as ${a.extra_role ? 'an extra' : 'observer'}` : ''}.`);
}

async function unpair(a) {
  await sb.from('assignments').delete().eq('activity_id', a.id);
  await sb.from('activities').update({ status: 'draft', started_at: null, revealed: false }).eq('id', a.id);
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
    const signoff = (res || []).filter((r) => ['signed', 'sent_back'].includes(r.data?.status));
    if (signoff.length) {
      const firstTry = signoff.filter((r) => r.data.status === 'signed' && r.data.attempt === 1).length;
      const backOnce = signoff.filter((r) => r.data.attempt > 1 || r.data.status === 'sent_back').length;
      const signedNow = signoff.filter((r) => r.data.status === 'signed').length;
      parts.push(h('p', { class: 'big' }, `Signed first try: ${firstTry} · Sent back at least once: ${backOnce} · Signed now: ${signedNow}`));
    }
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
