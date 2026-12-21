// Pairing for the instructor's Pair button. Pure functions, no I/O.
//
// formGroups({ students, roles, extraRole, observersPerGroup, sides, history,
//              observed, zones, rng })
//   students:          ids of everyone checked in
//   roles:             one group's roles, e.g. ['A', 'B'] or ['HN', 'HM', 'PN', 'PM']
//   extraRole:         role for remainder students (e.g. 'A2'); null => 'observer'
//   observersPerGroup: observers attached to each group (0 for none)
//   sides:             optional { id: role } for sims whose roles went out in advance
//   history:           Map of pairKey(a, b) -> times already grouped together
//   observed:          Map of id -> times already an observer
//   zones:             [{ name, capacity }] in fill order; capacity = groups held
// Returns [{ group, role, zone, studentId }].

export function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Repeat-partner cost of a set of groups (each group an array of ids).
export function repeatCost(groups, history) {
  let cost = 0;
  for (const g of groups) {
    for (let i = 0; i < g.length; i++) {
      for (let j = i + 1; j < g.length; j++) {
        cost += history.get(pairKey(g[i], g[j])) || 0;
      }
    }
  }
  return cost;
}

// Swap members between groups while it lowers repeat cost. Only swaps students
// that hold the same role slot, so side balance is preserved.
function improve(groups, history, rng, rounds = 2000) {
  const cost = (g) => repeatCost([g], history);
  for (let r = 0; r < rounds; r++) {
    if (groups.length < 2) return groups;
    const gi = Math.floor(rng() * groups.length);
    let gj = Math.floor(rng() * (groups.length - 1));
    if (gj >= gi) gj++;
    const slot = Math.floor(rng() * Math.min(groups[gi].length, groups[gj].length));
    const before = cost(groups[gi]) + cost(groups[gj]);
    [groups[gi][slot], groups[gj][slot]] = [groups[gj][slot], groups[gi][slot]];
    const after = cost(groups[gi]) + cost(groups[gj]);
    if (after > before) {
      [groups[gi][slot], groups[gj][slot]] = [groups[gj][slot], groups[gi][slot]];
    }
  }
  return groups;
}

export function formGroups({
  students,
  roles,
  extraRole = null,
  observersPerGroup = 0,
  sides = null,
  history = new Map(),
  observed = new Map(),
  zones = [],
  rng = Math.random,
}) {
  const size = roles.length;
  let pool = shuffle(students, rng);

  // Observers first, by rotation (fewest past observer turns, ties random).
  let observers = [];
  if (observersPerGroup > 0) {
    const nGroups = Math.floor(pool.length / (size + observersPerGroup));
    const want = nGroups * observersPerGroup;
    // With pre-set sides, the surplus side observes before anyone else.
    const ordered = pool
      .map((id, k) => ({ id, k, n: observed.get(id) || 0 }))
      .sort((x, y) => x.n - y.n || x.k - y.k);
    if (sides) {
      const surplus = surplusIds(pool, roles, sides);
      observers = surplus.slice(0, want);
      for (const o of ordered) {
        if (observers.length >= want) break;
        if (!observers.includes(o.id)) observers.push(o.id);
      }
    } else {
      observers = ordered.slice(0, want).map((o) => o.id);
    }
    pool = pool.filter((id) => !observers.includes(id));
  }

  // Build groups slot by slot so each slot holds one role.
  let groups = [];
  let leftovers = [];
  if (sides) {
    const bySide = Object.fromEntries(roles.map((r) => [r, []]));
    for (const id of pool) {
      if (bySide[sides[id]]) bySide[sides[id]].push(id);
      else leftovers.push(id);
    }
    const n = Math.min(...roles.map((r) => bySide[r].length));
    for (let g = 0; g < n; g++) groups.push(roles.map((r) => bySide[r][g]));
    for (const r of roles) leftovers.push(...bySide[r].slice(n));
  } else {
    const n = Math.floor(pool.length / size);
    for (let g = 0; g < n; g++) groups.push(pool.slice(g * size, (g + 1) * size));
    leftovers = pool.slice(n * size);
  }

  groups = improve(groups, history, rng);

  const out = [];
  groups.forEach((members, g) => {
    members.forEach((id, slot) => out.push({ group: g + 1, role: roles[slot], studentId: id }));
  });

  // Remainders: spread across different groups in the extra role, or observe.
  // If groups ran out (very small class), leftovers observe.
  // Each leftover goes to a group with the fewest extras so far, preferring
  // one with no past partners in it.
  const extras = groups.map(() => 0);
  leftovers.forEach((id) => {
    if (groups.length === 0) {
      out.push({ group: 0, role: 'observer', studentId: id });
      return;
    }
    // With pre-set sides, a leftover would unbalance a group, so they observe.
    const role = sides ? 'observer' : extraRole || 'observer';
    const fewest = Math.min(...extras);
    const order = shuffle(groups.map((_, g) => g), rng).filter((g) => extras[g] === fewest);
    const g = order.reduce((best, c) => (repeatCost([[id, ...groups[c]]], history) < repeatCost([[id, ...groups[best]]], history) ? c : best));
    extras[g]++;
    out.push({ group: g + 1, role, studentId: id });
  });

  // Attach observers round-robin.
  observers.forEach((id, k) => {
    out.push({ group: groups.length ? (k % groups.length) + 1 : 0, role: 'observer', studentId: id });
  });

  return placeInZones(out, zones);
}

// Students on whichever pre-set side has more people than can be matched.
function surplusIds(pool, roles, sides) {
  const bySide = Object.fromEntries(roles.map((r) => [r, []]));
  for (const id of pool) if (bySide[sides[id]]) bySide[sides[id]].push(id);
  const n = Math.min(...roles.map((r) => bySide[r].length));
  return roles.flatMap((r) => bySide[r].slice(n));
}

export function placeInZones(rows, zones) {
  if (!zones.length) return rows.map((r) => ({ ...r, zone: null }));
  const slots = zones.flatMap((z) => Array(z.capacity).fill(z.name));
  return rows.map((r) => ({
    ...r,
    zone: r.group > 0 ? slots[(r.group - 1) % slots.length] : zones[0].name,
  }));
}

// Late arrival: join the group with the fewest extras, in the extra role,
// or observe. Existing assignments never change.
export function placeLate(studentId, current, extraRole) {
  const groups = new Map();
  for (const r of current) {
    if (r.group <= 0) continue;
    const g = groups.get(r.group) || { extras: 0, zone: r.zone };
    if (r.role === extraRole || r.role === 'observer') g.extras++;
    groups.set(r.group, g);
  }
  if (!groups.size) return { group: 0, role: 'observer', zone: null, studentId, late: true };
  const [group, g] = [...groups.entries()].sort((a, b) => a[1].extras - b[1].extras || a[0] - b[0])[0];
  return { group, role: extraRole || 'observer', zone: g.zone, studentId, late: true };
}

// Fill late arrivals: as many complete new groups as the latecomers make
// (avoiding repeat partners), then any remainder joins a group in the extra
// role via placeLate. Existing assignments never change.
export function placeLateArrivals({
  late, current, roles, extraRole = null, history = new Map(), zones = [], rng = Math.random,
}) {
  const size = roles.length;
  const pool = shuffle(late, rng);
  const n = Math.floor(pool.length / size);
  let groups = [];
  for (let g = 0; g < n; g++) groups.push(pool.slice(g * size, (g + 1) * size));
  groups = improve(groups, history, rng);
  const start = current.reduce((m, r) => Math.max(m, r.group), 0);
  const rows = [];
  groups.forEach((members, g) => {
    members.forEach((id, slot) => rows.push({ group: start + g + 1, role: roles[slot], studentId: id }));
  });
  const placed = placeInZones(rows, zones).map((r) => ({ ...r, late: true }));
  const all = [...current, ...placed];
  for (const id of pool.slice(n * size)) {
    const r = placeLate(id, all, extraRole);
    all.push(r);
    placed.push(r);
  }
  return placed;
}

// Partner history from past assignments: [{ activityId, group, studentId }].
export function buildHistory(pastAssignments) {
  const byGroup = new Map();
  for (const a of pastAssignments) {
    if (a.group <= 0) continue;
    const k = `${a.activityId}#${a.group}`;
    if (!byGroup.has(k)) byGroup.set(k, []);
    byGroup.get(k).push(a.studentId);
  }
  const history = new Map();
  for (const ids of byGroup.values()) {
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const key = pairKey(ids[i], ids[j]);
        history.set(key, (history.get(key) || 0) + 1);
      }
    }
  }
  return history;
}
