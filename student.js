import { sb, $, h, md, countdown, STAGE_FORMS } from './lib.js?v=a3ad7778';

const app = $('#app');
const params = new URLSearchParams(location.search);
const sessionId = params.get('s');
const token = new URLSearchParams(location.hash.slice(1)).get('t');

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

async function signIn() {
  let { data: { session: auth } } = await sb.auth.getSession();
  if (!auth && !token) return false;
  if (!auth) {
    const { error } = await sb.auth.signInAnonymously();
    if (error) throw error;
  }
  if (token) {
    const { error } = await sb.rpc('claim_token', { token });
    if (error) throw error;
    history.replaceState(null, '', location.pathname + location.search);
  }
  return true;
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
  const { data: asg } = await sb.from('assignments').select('*').in('activity_id', activities.map((a) => a.id));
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
    const at = session.pair_at ? ` Pairings at ${session.pair_at.slice(0, 5)}.` : '';
    return show(
      h('div', { class: 'card center' },
        h('p', { class: 'big' }, "You're in."),
        h('p', {}, `${session.title}.${at}`),
        h('p', { class: 'muted' }, `Signed in as ${me.display_name}.`)),
    );
  }
  const a = mine.get(act.id);
  const label = (k) => (act.role_labels || {})[k] || k;
  const { data: members } = await sb.rpc('group_members', { act: act.id });
  const others = (members || []).filter((m) => !m.is_me);

  const head = h('div', { class: 'card' },
    h('p', { class: 'muted' }, act.title),
    h('h2', {}, a.role_key === 'observer' ? 'You are observing' : label(a.role_key)),
    h('p', {}, a.zone ? `Zone ${a.zone} · ` : '', a.group_no > 0 ? `Group ${a.group_no}` : ''),
    others.length ? h('p', {}, 'With: ', others.map((m) => `${m.display_name} (${label(m.role_key)})`).join(', ')) : null,
  );

  const timer = h('div', { class: 'timer' });
  if (act.status === 'running' && act.timer_ends_at) {
    const upd = () => { timer.textContent = countdown(act.timer_ends_at); };
    upd();
    tick = setInterval(upd, 1000);
  }

  const general = h('div', { class: 'card' });
  general.innerHTML = md(act.general || '');

  const roleCards = [];
  if (a.role_key !== 'observer' || act.revealed) {
    const { data: texts } = await sb.from('role_texts').select('role_key, body').eq('activity_id', act.id);
    for (const t of texts || []) {
      if (!act.revealed && t.role_key !== a.role_key) continue;
      const c = h('div', { class: t.role_key === a.role_key ? 'card private' : 'card' },
        h('h3', {}, act.revealed ? label(t.role_key) : 'Your private role'));
      c.insertAdjacentHTML('beforeend', md(t.body));
      roleCards.push(c);
    }
  }

  const forms = await renderForms(act, a);
  show(timer, head, ...forms, ...roleCards, general);
}

async function renderForms(act, a) {
  const open = STAGE_FORMS[act.status] || [];
  const out = [];
  const { data: prev } = await sb.from('responses').select('form_key, data').eq('activity_id', act.id);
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
      input = h('input', { type: 'number', name: q.key, inputmode: 'numeric', value: v ?? '' });
    } else {
      input = h('textarea', { name: q.key, rows: 3 }, v ?? '');
    }
    return h('div', { class: 'q' }, h('p', {}, q.label), input);
  });
  const status = h('p', { class: 'muted' }, values ? 'Saved. You can change it.' : '');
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
      const { error } = key === 'deal'
        ? await sb.from('results').upsert({ activity_id: act.id, group_no: a.group_no, submitted_by: me.id, data }, { onConflict: 'activity_id,group_no' })
        : await sb.from('responses').upsert({ activity_id: act.id, student_id: me.id, form_key: key, data }, { onConflict: 'activity_id,student_id,form_key' });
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
    .subscribe();
}

async function start() {
  if (!sessionId) {
    return notice(`Hi, ${me.display_name}.`, "This phone is set up. In class, scan the QR code on the screen to check in.");
  }
  await checkIn();
  await loadSession();
  subscribe();
  render();
}

(async () => {
  try {
    if (!(await signIn())) {
      return notice('Open your personal link first', 'Use the link from Canvas on this phone once. After that, scanning the QR code in class is enough.');
    }
    await loadMe();
    if (!me) return notice("This phone isn't linked", 'Open your personal link from Canvas again.');
    if (!me.display_name) return askName();
    start();
  } catch (err) {
    notice('Something went wrong', err.message || String(err));
  }
})();
