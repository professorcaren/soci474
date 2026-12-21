import { sb, $, h, md, elapsed, STAGE_FORMS } from './lib.js?v=42d86d77';

const app = $('#app');
const params = new URLSearchParams(location.search);
const sessionId = params.get('s');

let me = null;
let session = null;
let activities = [];
let mine = new Map(); // activity id -> assignment
let tick = null;

function show(...kids) {
  app.replaceChildren(...kids);
}

function notice(title, text) {
  show(h('div', { class: 'card' }, h('h2', {}, title), h('p', {}, text)));
}

// Every phone signs in anonymously and joins on its first scan; it stays signed
// in after that, so pairing can avoid repeat partners from week to week.
async function signIn() {
  const { data: { session: auth } } = await sb.auth.getSession();
  if (!auth) {
    const { error } = await sb.auth.signInAnonymously();
    if (error) throw error;
  }
  const { error } = await sb.rpc('join_class');
  if (error) throw error;
}

async function loadMe() {
  const { data } = await sb.from('students').select('id, display_name').maybeSingle();
  me = data;
}

function askName() {
  const input = h('input', { type: 'text', maxlength: 30, placeholder: 'First name or nickname', autocomplete: 'given-name' });
  const form = h('form', {
    class: 'card',
    onsubmit: async (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      await sb.from('students').update({ display_name: name }).eq('id', me.id);
      me.display_name = name;
      start();
    },
  },
  h('h2', {}, 'What should partners call you?'),
  h('p', { class: 'muted' }, 'Shown only to the people you work with in class.'),
  input,
  h('button', { type: 'submit' }, 'Save'));
  show(form);
  input.focus();
}

async function checkIn() {
  await sb.from('checkins').upsert(
    { session_id: sessionId, student_id: me.id },
    { onConflict: 'session_id,student_id', ignoreDuplicates: true },
  );
}

async function loadSession() {
  const { data: s } = await sb.from('sessions').select('*').eq('id', sessionId).single();
  session = s;
  const { data: acts } = await sb.from('activities').select('*').eq('session_id', sessionId).order('sort');
  activities = acts || [];
  const { data: asg } = await sb.from('assignments').select('*').eq('student_id', me.id).in('activity_id', activities.map((a) => a.id));
  mine = new Map((asg || []).map((a) => [a.activity_id, a]));
}

function current() {
  const live = activities.filter((a) => a.status !== 'draft' && mine.has(a.id));
  return live[live.length - 1] || null;
}

async function render() {
  clearInterval(tick);
  const act = current();
  if (!act) {
    const next = activities.find((x) => !mine.has(x.id));
    return show(
      h('div', { class: 'card center' },
        h('p', { class: 'big' }, "You're in."),
        h('p', { class: 'muted' }, `Signed in as ${me.display_name}. Your role and partner will appear here.`)),
      ...(next ? scenarioCard(next, 'Read while you wait') : []),
    );
  }
  const a = mine.get(act.id);
  const label = (k) => (act.role_labels || {})[k] || k;
  const { data: members } = await sb.rpc('group_members', { act: act.id });
  const others = (members || []).filter((m) => !m.is_me);
  // Same side (same role, or same club with different roles): say they're a team.
  const teammates = a.role_key === 'observer' ? [] : others.filter((m) => label(m.role_key) === label(a.role_key));

  const head = h('div', { class: 'card' },
    h('p', { class: 'muted' }, act.title),
    h('h2', {}, a.role_key === 'observer' ? 'You are observing' : `You're on ${label(a.role_key)}`),
    others.length ? h('p', {}, others.length === 1 ? 'Partner: ' : 'Group: ',
      others.map((m) => `${m.display_name} (${label(m.role_key)})`).join(', ')) : null,
    teammates.length ? h('p', { class: 'team' },
      `You and ${teammates.map((m) => m.display_name).join(' and ')} are both on ${label(a.role_key)}, so work together as a team.`) : null,
    a.role_key === 'observer' ? h('p', {}, "Sit with this group and watch how they negotiate. You'll be asked what you saw.") : null,
    a.zone ? h('p', {}, `Sit: ${zoneName(a.zone)}`) : null,
  );

  const timer = h('div', { class: 'timer' });
  if (act.status === 'running' && act.started_at) {
    const upd = () => { timer.textContent = elapsed(act.started_at); };
    upd();
    tick = setInterval(upd, 1000);
  }

  const roleCards = [];
  if (a.role_key !== 'observer' || act.revealed) {
    const { data: texts } = await sb.from('role_texts').select('role_key, body').eq('activity_id', act.id);
    for (const t of texts || []) {
      if (!act.revealed && t.role_key !== a.role_key) continue;
      const c = h('div', { class: t.role_key === a.role_key ? 'card private' : 'card' },
        h('h3', {}, act.revealed ? label(t.role_key) : 'Your role'));
      c.insertAdjacentHTML('beforeend', md(t.body));
      roleCards.push(c);
    }
  }

  const forms = await renderForms(act, a);
  show(timer, head, ...(await officerCard(act, a)), ...scenarioCard(act, 'The situation'), ...roleCards, ...forms);
}

// The latest message from this side's officer, if a logged deal came back.
async function officerCard(act, a) {
  const { data: res } = await sb.from('results').select('data').eq('activity_id', act.id).eq('group_no', a.group_no).maybeSingle();
  if (res?.data?.status !== 'sent_back') return [];
  const { data } = await sb.from('officer_messages').select('body, signed, attempt')
    .eq('activity_id', act.id).eq('group_no', a.group_no).eq('role_key', a.role_key).order('attempt', { ascending: false }).limit(1);
  const m = data?.[0];
  if (!m) return [];
  return [h('div', { class: 'card officer' },
    h('h3', {}, m.signed ? 'Your deal was sent back by the other club' : 'Your deal was sent back'),
    h('p', {}, m.body),
    h('p', { class: 'muted' }, 'Work it out with your partner and log a fixed deal below.'))];
}

function scenarioCard(act, heading) {
  if (!act.general) return [];
  const c = h('div', { class: 'card' }, h('p', { class: 'muted' }, act.title), h('h3', {}, heading));
  c.insertAdjacentHTML('beforeend', md(act.general));
  return [c];
}

// 'L-front' -> 'Left section, front'; 'Floor' -> 'The floor at the front'
function zoneName(z) {
  const [side, row] = z.split('-');
  const sides = { L: 'Left section', C: 'Center section', R: 'Right section' };
  return sides[side] ? `${sides[side]}, ${row}` : z === 'Floor' ? 'The floor at the front' : z;
}

async function renderForms(act, a) {
  const open = STAGE_FORMS[act.status] || [];
  const out = [];
  const { data: prev } = await sb.from('responses').select('form_key, data').eq('activity_id', act.id).eq('student_id', me.id);
  const prevBy = Object.fromEntries((prev || []).map((r) => [r.form_key, r.data]));
  let dealPrev = null;
  if (open.includes('deal') && a.group_no > 0) {
    const { data } = await sb.from('results').select('data').eq('activity_id', act.id).eq('group_no', a.group_no).maybeSingle();
    dealPrev = data?.data || null;
  }
  for (const key of open) {
    const f = (act.forms || {})[key];
    if (!f) continue;
    if (f.roles && !f.roles.includes(a.role_key)) continue;
    if (a.role_key === 'observer') continue;
    const values = key === 'deal' ? dealPrev : prevBy[key];
    out.push(formCard(act, a, key, f, values));
  }
  return out;
}

const DEAL_STATUS = {
  logged: 'Logged. Either of you can change it.',
  signed: 'Both officers signed. Done!',
  sent_back: 'Sent back. Read your officer\'s message at the top.',
  no_deal: 'Logged as no deal.',
};

function formCard(act, a, key, f, values) {
  const fields = f.questions.map((q) => {
    const v = values?.[q.key];
    let input;
    if (q.type === 'choice') {
      input = h('div', { class: 'choices' }, q.options.map((o) =>
        h('label', {}, h('input', { type: 'radio', name: q.key, value: o, checked: v === o }), o)));
    } else if (q.type === 'scale') {
      const opts = [];
      for (let i = q.min; i <= q.max; i++) opts.push(String(i));
      input = h('div', { class: 'choices row' }, opts.map((o) =>
        h('label', {}, h('input', { type: 'radio', name: q.key, value: o, checked: String(v) === o }), o)));
    } else if (q.type === 'number') {
      input = h('input', { type: 'number', name: q.key, inputmode: 'numeric', value: v ?? '', min: q.min, max: q.max });
    } else {
      input = h('textarea', { name: q.key, rows: 3 }, v ?? '');
    }
    return h('div', { class: 'q' }, h('p', {}, q.label), input);
  });
  const saved = key === 'deal' ? DEAL_STATUS[values?.status] : 'Saved. You can change it.';
  const status = h('p', { class: 'muted' }, values ? saved || 'Logged.' : '');
  const form = h('form', {
    class: 'card form',
    onsubmit: async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const data = {};
      for (const q of f.questions) {
        const raw = fd.get(q.key);
        if (raw === null || raw === '') continue;
        data[q.key] = q.type === 'number' || q.type === 'scale' ? Number(raw) : raw;
      }
      if (key === 'deal') {
        const { data: result, error } = await sb.rpc('log_deal', { act: act.id, deal: data });
        status.textContent = error ? `Not saved: ${error.message}` : DEAL_STATUS[result] || 'Logged.';
        return;
      }
      const { error } = await sb.from('responses').upsert({ activity_id: act.id, student_id: me.id, form_key: key, data }, { onConflict: 'activity_id,student_id,form_key' });
      status.textContent = error ? `Not saved: ${error.message}` : 'Saved. You can change it.';
    },
  }, h('h3', {}, f.title), fields, h('button', { type: 'submit' }, 'Save'), status);
  return form;
}

function subscribe() {
  sb.channel('student')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'activities', filter: `session_id=eq.${sessionId}` }, async () => {
      await loadSession();
      render();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'assignments', filter: `student_id=eq.${me.id}` }, async () => {
      await loadSession();
      render();
    })
    // A partner logged a deal, or an officer sent one back.
    .on('postgres_changes', { event: '*', schema: 'public', table: 'results' }, () => render())
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'officer_messages' }, () => render())
    .subscribe();
}

async function start() {
  if (!sessionId) {
    return notice(`Hi, ${me.display_name}.`, 'In class, scan the QR code on the screen to check in.');
  }
  await checkIn();
  await loadSession();
  subscribe();
  render();
}

(async () => {
  try {
    if (!sessionId) return notice('SOCI 474', 'In class, scan the QR code on the screen to check in.');
    await signIn();
    await loadMe();
    if (!me.display_name) return askName();
    start();
  } catch (err) {
    notice('Something went wrong', err.message || String(err));
  }
})();
