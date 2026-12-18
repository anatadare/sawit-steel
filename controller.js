// sawit-steel: an original battle.training Armor controller by haraheta.
// Design: draft three MBTs (480 hp, three 45-damage guns), precompute
// terrain-cost distance fields from every objective in hello(), send the
// concentrated group to the heaviest scoring point, focus
// fire on one target, halt MBTs before they shoot (moving dispersion is
// real in Season 3), keep firing lanes clear of friendlies, dodge warned
// artillery, and remember contacts after they leave sensor range.

const FP = 65536;
const TURN = 4096;
const DRAFT = ["mbt", "mbt", "mbt"];

let R = null;          // rules
let MAP = null;        // map
let SIDE = 0;
let FIELDS = [];       // distance field per objective (Float32Array)
let SPAWN_FIELD = null;
let OBJ0 = [];         // objectives as seen in hello (positions/weights)
let memory = new Map(); // enemy id -> {kind,x,y,vx,vy,seen,hpFrac}
let unitState = new Map(); // own id -> {blockedFor, reverseUntil, smokeAt, mineAt, lockId, role}
let mainObj = 0;
let lastAssignTick = -999;

const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const distT = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay) / FP; // tiles
function angTo(ax, ay, bx, by) {
  return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * TURN) & (TURN - 1);
}
function angDiff(a, b) { // b - a, signed
  let d = (b - a) & (TURN - 1);
  return d > TURN / 2 ? d - TURN : d;
}
function tileAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return -1;
  return ty * MAP.width + tx;
}
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  return (R.terrainSpeed[MAP.terrain[ty * MAP.width + tx]] ?? 0) > 0;
}
function passableAt(x, y) {
  const i = tileAt(x, y);
  return i >= 0 && (R.terrainSpeed[MAP.terrain[i]] ?? 0) > 0;
}

// Dijkstra over tiles; entering a tile costs 1/speedFactor so roads are
// preferred and forest/fords are priced in. Impassable classes come from
// the rules, which is what keeps hulls out of Season 3 buildings.
function distanceField(sx, sy) {
  const W = MAP.width, H = MAP.height, N = W * H;
  const field = new Float32Array(N).fill(Infinity);
  const heapC = new Float64Array(N + 64);
  const heapI = new Int32Array(N + 64);
  let heapN = 0;
  const push = (c, i) => {
    let k = heapN++;
    heapC[k] = c; heapI[k] = i;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heapC[p] <= heapC[k]) break;
      const tc = heapC[p]; heapC[p] = heapC[k]; heapC[k] = tc;
      const ti = heapI[p]; heapI[p] = heapI[k]; heapI[k] = ti;
      k = p;
    }
  };
  const gx = Math.floor(sx / FP), gy = Math.floor(sy / FP);
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const tx = gx + dx, ty = gy + dy;
    if (!passableTile(tx, ty)) continue;
    const i = ty * W + tx;
    const c = Math.hypot(dx, dy);
    if (c < field[i]) { field[i] = c; push(c, i); }
  }
  let guard = 0;
  while (heapN > 0 && guard++ < N * 6) {
    const c = heapC[0], i = heapI[0];
    heapN--;
    if (heapN > 0) {
      heapC[0] = heapC[heapN]; heapI[0] = heapI[heapN];
      let k = 0;
      for (;;) {
        let m = k;
        const l = k * 2 + 1, r = l + 1;
        if (l < heapN && heapC[l] < heapC[m]) m = l;
        if (r < heapN && heapC[r] < heapC[m]) m = r;
        if (m === k) break;
        const tc = heapC[m]; heapC[m] = heapC[k]; heapC[k] = tc;
        const ti = heapI[m]; heapI[m] = heapI[k]; heapI[k] = ti;
        k = m;
      }
    }
    if (c > field[i] + 0.001) continue;
    const x = i % W, y = (i / W) | 0;
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0);
      const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
      if (!passableTile(nx, ny)) continue;
      const ni = ny * W + nx;
      const sp = (R.terrainSpeed[MAP.terrain[ni]] ?? 0) / FP;
      const nc = c + 1 / Math.max(0.25, sp);
      if (nc < field[ni] - 0.001) { field[ni] = nc; push(nc, ni); }
    }
  }
  return field;
}

function fieldAt(field, x, y) {
  const i = tileAt(x, y);
  return i < 0 ? Infinity : field[i];
}

// Heading that best descends a distance field from (x,y): probe 16 compass
// points a couple of tiles out, reject probes whose path crosses a closed
// tile, and prefer the lowest field value.
function descendHeading(field, x, y, air) {
  let best = null, bestScore = Infinity;
  for (let k = 0; k < 16; k++) {
    const a = k * (TURN / 16);
    const rad = a / TURN * 2 * Math.PI;
    const px = x + Math.cos(rad) * FP * 2.4;
    const py = y + Math.sin(rad) * FP * 2.4;
    if (!air) {
      if (!passableAt(px, py)) continue;
      if (!passableAt(x + Math.cos(rad) * FP * 1.2, y + Math.sin(rad) * FP * 1.2)) continue;
    }
    const v = fieldAt(field, px, py);
    if (v < bestScore) { bestScore = v; best = a; }
  }
  return best;
}

function steerToward(order, u, wantAngle, throttle) {
  const spec = R.units[u.kind];
  const d = angDiff(u.heading, wantAngle);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  let t = throttle;
  if (Math.abs(d) > 900) t = Math.min(t, Math.round(FP * 0.15));
  else if (Math.abs(d) > 450) t = Math.min(t, Math.round(FP * 0.55));
  order.throttle = t;
}

// Drive along a field toward a goal point; returns true when arrived
// (within arriveTiles of the goal centre).
function driveField(order, u, field, gx, gy, arriveTiles, speedFrac) {
  const d = distT(u.x, u.y, gx, gy);
  if (d <= arriveTiles) { order.throttle = 0; return true; }
  const air = !!R.units[u.kind].air;
  let want = air ? angTo(u.x, u.y, gx, gy) : descendHeading(field, u.x, u.y, false);
  if (want === null) want = angTo(u.x, u.y, gx, gy);
  // Blend in the direct bearing when the way is visibly open, so the hull
  // does not staircase along the grid on open ground.
  if (air || (passableAt(u.x + Math.cos(angTo(u.x, u.y, gx, gy) / TURN * 2 * Math.PI) * FP * 2,
                          u.y + Math.sin(angTo(u.x, u.y, gx, gy) / TURN * 2 * Math.PI) * FP * 2))) {
    const direct = angTo(u.x, u.y, gx, gy);
    if (Math.abs(angDiff(want, direct)) < 420) want = direct;
  }
  const slow = d < arriveTiles + 2.5 ? 0.45 : 1;
  steerToward(order, u, want, Math.round(FP * (speedFrac ?? 1) * slow));
  return false;
}

function drivePoint(order, u, gx, gy, arriveTiles, speedFrac) {
  const d = distT(u.x, u.y, gx, gy);
  if (d <= arriveTiles) { order.throttle = 0; return true; }
  const air = !!R.units[u.kind].air;
  let want = angTo(u.x, u.y, gx, gy);
  if (!air) {
    // fan out around closed tiles ahead
    for (const off of [0, 256, -256, 512, -512, 768, -768, 1024, -1024]) {
      const a = (want + off) & (TURN - 1);
      const rad = a / TURN * 2 * Math.PI;
      if (passableAt(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
    }
  }
  steerToward(order, u, want, Math.round(FP * (speedFrac ?? 1)));
  return false;
}

const KIND_VALUE = { mbt: 100, missile: 90, artillery: 85, apc: 80, engineer: 55, scout: 45, drone: 30 };

function contactVelocity(c) {
  const rad = c.heading / TURN * 2 * Math.PI;
  return [Math.cos(rad) * c.speed, Math.sin(rad) * c.speed]; // FP tiles/tick
}

// Shared focus target: the enemy our heavy guns should delete first.
function pickFocus(contacts, units) {
  let best = null, bestScore = -Infinity;
  for (const c of contacts) {
    if (c.kind === "drone") continue;
    const spec = R.units[c.kind];
    const hpLeft = Math.max(1, (c.hpFrac / FP) * (spec ? spec.hp : 100));
    let nearest = Infinity;
    for (const u of units) if (u.alive) nearest = Math.min(nearest, distT(u.x, u.y, c.x, c.y));
    // value per remaining hp, discounted by how far our squad is
    const score = (KIND_VALUE[c.kind] ?? 50) * 60 / hpLeft - nearest * 0.9;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function laneClear(u, tx, ty, units) {
  // Season 3 friendly fire: never shoot through a friendly hull, and keep
  // MBT splash off friendlies hugging the target.
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of units) {
    if (!f.alive || f.id === u.id || R.units[f.kind].air) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t > 0.04 && t < 0.97) {
      const px = u.x + dx * t, py = u.y + dy * t;
      if (distT(f.x, f.y, px, py) < 1.05) return false;
    }
    if (u.kind === "mbt" && distT(f.x, f.y, tx, ty) < 1.7) return false;
  }
  return true;
}

function shellLaneClear(u, tx, ty) {
  const d = distT(u.x, u.y, tx, ty);
  if (d < 3) return true;
  const gi = tileAt(u.x, u.y), ti = tileAt(tx, ty);
  const g0 = (MAP.ground ? MAP.ground[gi] : MAP.heights[gi]) || 0;
  const g1 = (MAP.ground ? MAP.ground[ti] : MAP.heights[ti]) || 0;
  let forest = 0;
  const steps = Math.ceil(d * 2);
  for (let k = 2; k < steps - 1; k++) {
    const t = k / steps;
    const x = u.x + (tx - u.x) * t, y = u.y + (ty - u.y) * t;
    const i = tileAt(x, y);
    if (i < 0) continue;
    const cls = MAP.terrain[i];
    if (cls === 6) return false;
    if (cls === 1) { forest++; if (forest > 7) return false; }
    const lineH = (g0 + 5) + ((g1 + 3) - (g0 + 5)) * t;
    if ((MAP.heights[i] || 0) > lineH + 2) return false;
  }
  return true;
}

function leadPoint(u, c, extraTicks) {
  const gun = R.units[u.kind].gun;
  const d = distT(u.x, u.y, c.x, c.y);
  const shell = gun.shellSpeed > 0 ? gun.shellSpeed / FP : 3; // tiles/tick
  const ticks = d / shell + (extraTicks || 0);
  const [vx, vy] = contactVelocity(c);
  return [Math.round(c.x + vx * ticks), Math.round(c.y + vy * ticks)];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const cost = DRAFT.reduce((s, k) => s + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && DRAFT.every(k => d.roster.includes(k))) return DRAFT.slice();
    return undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    OBJ0 = h.objectives || [];
    FIELDS = OBJ0.map(o => distanceField(o.x, o.y));
    const sp = MAP.spawns[SIDE];
    SPAWN_FIELD = distanceField(sp[0] * FP + FP / 2, sp[1] * FP + FP / 2);
    memory = new Map();
    unitState = new Map();
    mainObj = 0; lastAssignTick = -999;
  },

  tick(o) {
    const tick = o.tick;
    const units = o.units;
    const contacts = o.contacts || [];
    const objectives = o.objectives && o.objectives.length ? o.objectives : OBJ0;
    const centreOpens = R.centreOpensAt ?? 0;
    const myScore = o.score ? o.score[SIDE] : 0;
    const foeScore = o.score ? o.score[1 - SIDE] : 0;
    const totalWeight = objectives.reduce((s, ob) => s + ob.weight, 0) || 1;
    const ticksLeft = Math.max(0, (R.maxTicks ?? 4800) - tick);

    // --- contact memory -------------------------------------------------
    const seenNow = new Set();
    for (const c of contacts) {
      seenNow.add(c.id);
      const [vx, vy] = contactVelocity(c);
      memory.set(c.id, { id: c.id, kind: c.kind, x: c.x, y: c.y, vx, vy, seen: tick, hpFrac: c.hpFrac });
    }
    for (const [id, m] of memory) if (tick - m.seen > 400) memory.delete(id);

    // --- choose the main objective --------------------------------------
    // Effective weight: the heavy centre only scores after centreOpens;
    // enemy-held points are worth contesting, ours are worth defending
    // only while the enemy is actually coming.
    const effWeight = (ob, i) => {
      let w = ob.weight;
      const isCentre = ob.weight >= 3 && Math.abs(ob.x / FP - MAP.width / 2) < 14
        && Math.abs(ob.y / FP - MAP.height / 2) < 14;
      if (isCentre && tick < centreOpens) w *= 0.55; // pre-position, do not brawl early
      if (ob.owner === 1 - SIDE) w *= 1.7;
      else if (ob.state === "contested") w *= 1.4;
      else if (ob.owner === SIDE) w *= 0.45;
      return w;
    };
    if (tick - lastAssignTick >= 60 || !objectives[mainObj]) {
      lastAssignTick = tick;
      let best = mainObj, bestScore = -Infinity;
      objectives.forEach((ob, i) => {
        // travel cost for the main group (use the slowest heavy alive)
        let travel = 30;
        for (const u of units) {
          if (!u.alive || (u.kind !== "mbt" && u.kind !== "apc" && u.kind !== "missile")) continue;
          const f = fieldAt(FIELDS[i], u.x, u.y);
          if (isFinite(f)) travel = Math.min(travel === 30 ? f : travel, f);
        }
        const score = effWeight(ob, i) * 100 / (1 + travel / 55);
        // hysteresis: do not flip the whole squad for a marginal gain
        const adj = i === mainObj ? score * 1.35 : score;
        if (adj > bestScore) { bestScore = adj; best = i; }
      });
      mainObj = best;
    }
    const main = objectives[mainObj];
    const focus = pickFocus(contacts, units);
    const leading = myScore - foeScore > totalWeight * ticksLeft * 0.35 && tick > 1200;
    const trailingLate = foeScore - myScore > totalWeight * ticksLeft * 0.25 && tick > 2400;

    const orders = [];
    // role counters so two scouts split instead of stacking
    let scoutIdx = 0, mbtIdx = 0;
    const alive = units.filter(u => u.alive);
    const heavies = alive.filter(u => u.kind === "mbt" || u.kind === "apc" || u.kind === "missile");

    for (const u of units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { blockedFor: 0, reverseUntil: -1, smokeAt: -999, mineAt: -999, lockId: 0 }; unitState.set(u.id, st); }

      // nearest visible enemy + nearest remembered enemy
      let near = null, nearD = Infinity;
      for (const c of contacts) {
        const d = distT(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }
      const seenByMe = c => !c.seenBy || c.seenBy.includes(u.id);

      // --- artillery dodge (overrides everything except firing) ---------
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 30 && distT(u.x, u.y, inc.x, inc.y) < 4.2 && !spec.air) {
          const away = angTo(inc.x, inc.y, u.x, u.y);
          const gx = u.x + Math.cos(away / TURN * 2 * Math.PI) * FP * 6;
          const gy = u.y + Math.sin(away / TURN * 2 * Math.PI) * FP * 6;
          drivePoint(order, u, gx, gy, 0.5, 1);
          dodging = true;
          break;
        }
      }

      // --- blocked recovery ---------------------------------------------
      if (u.blocked && o.canMove && !dodging) st.blockedFor++; else st.blockedFor = 0;
      if (st.blockedFor >= 14 && tick > st.reverseUntil) st.reverseUntil = tick + 16;
      const reversing = tick <= st.reverseUntil && !dodging;
      if (reversing) {
        order.throttle = -FP;
        order.steer = (u.id % 2 === 0 ? 1 : -1) * FP;
      }

      // --- movement by role ---------------------------------------------
      const myScoutIdx = u.kind === "scout" ? scoutIdx++ : 0;
      const myMbtIdx = u.kind === "mbt" ? mbtIdx++ : 0;
      const hpFrac = u.hp / u.maxHp;

      if (!dodging && !reversing && o.canMove) {
        if (u.kind === "drone") {
          // Spot ahead of the main group toward the main objective, but
          // stay outside scout/APC anti-air range of known contacts.
          let gx = main ? main.x : u.x, gy = main ? main.y : u.y;
          if (focus) { gx = focus.x; gy = focus.y; }
          if (near && nearD < 21) {
            const away = angTo(near.x, near.y, u.x, u.y);
            drivePoint(order, u, u.x + Math.cos(away / TURN * 2 * Math.PI) * FP * 10,
                       u.y + Math.sin(away / TURN * 2 * Math.PI) * FP * 10, 0.5, 1);
          } else {
            // hover offset toward our side of the point so it keeps seeing
            drivePoint(order, u, gx, gy, 9, 0.9);
            if (distT(u.x, u.y, gx, gy) <= 10) order.throttle = Math.round(FP * 0.25);
          }
        } else if (u.kind === "scout") {
          // First scout: flank objective that is not the main one.
          // Second scout: the other flank / centre, else screen the heavies.
          let targetObj = null, targetIdx = -1, bestScore = -Infinity;
          objectives.forEach((ob, i) => {
            if (ob.owner === SIDE && ob.state === "held") return;
            const travel = fieldAt(FIELDS[i], u.x, u.y);
            if (!isFinite(travel)) return;
            let score = effWeight(ob, i) * 100 / (1 + travel / 45);
            if (i === mainObj && heavies.length) score *= myScoutIdx === 0 ? 0.35 : 0.6;
            if (score > bestScore) { bestScore = score; targetObj = ob; targetIdx = i; }
          });
          const threat = near && near.kind !== "drone" ? near : null;
          if (threat && nearD < 15 && !(targetObj && distT(u.x, u.y, targetObj.x, targetObj.y) < (targetObj.radius / FP) * 0.8 && nearD > 9)) {
            // kite: orbit at 13-16 tiles, tangent + radial correction
            const toThreat = angTo(u.x, u.y, threat.x, threat.y);
            const radial = nearD < 13 ? 1 : nearD > 16.5 ? -1 : 0; // 1 = back away
            const orbitDir = (u.id % 2 === 0) ? 1 : -1;
            const want = (toThreat + orbitDir * 1024 + radial * -orbitDir * 420) & (TURN - 1);
            // if backing away dominates, head mostly away from the threat
            const heading = nearD < 10.5 ? (toThreat + 2048) & (TURN - 1) : want;
            steerToward(order, u, heading, FP);
          } else if (targetObj) {
            const arrived = driveField(order, u, FIELDS[targetIdx], targetObj.x, targetObj.y,
                                       Math.max(1.2, (targetObj.radius / FP) * 0.45), 1);
            if (arrived && threat && nearD < 20) {
              // on the point: keep moving slowly inside it, hard to hit
              const a = (tick * 7 + u.id * 900) & (TURN - 1);
              steerToward(order, u, a, Math.round(FP * 0.4));
            }
          } else if (focus) {
            drivePoint(order, u, focus.x, focus.y, 14, 1);
          } else if (main) {
            driveField(order, u, FIELDS[mainObj], main.x, main.y, 4, 0.9);
          }
        } else if (u.kind === "mbt" || u.kind === "apc") {
          const gunRange = spec.gun.maxRange / FP;
          const fightTarget = (focus && seenByMe(focus)) ? focus
            : (near && near.kind !== "drone" && seenByMe(near) ? near : null);
          const fightD = fightTarget ? distT(u.x, u.y, fightTarget.x, fightTarget.y) : Infinity;
          const onMain = main && distT(u.x, u.y, main.x, main.y) <= (main.radius / FP);
          const lowAmmo = u.kind === "mbt" && u.ammo === 0;
          if (lowAmmo && !onMain) {
            const sp = MAP.spawns[SIDE];
            driveField(order, u, SPAWN_FIELD, sp[0] * FP, sp[1] * FP, 2.5, 1);
          } else if (fightTarget && fightD <= gunRange + 2) {
            // Combat positioning: face the threat (front armour), hold a
            // band where our gun is accurate and theirs is not free.
            const ideal = u.kind === "mbt" ? 19 : 12;
            const face = angTo(u.x, u.y, fightTarget.x, fightTarget.y);
            const dAng = angDiff(u.heading, face);
            order.steer = clamp(Math.round(dAng / Math.max(1, spec.turnRate) * FP), -FP, FP);
            if (u.reload <= 14 && Math.abs(dAng) < 260) order.steer = 0; // steady gun
            if (u.kind === "mbt" && fightD > 4.5 && !shellLaneClear(u, fightTarget.x, fightTarget.y)) {
              order.throttle = FP; // forest/ridge eats shells: close until the lane is real
            } else if (fightD < ideal - 7 && hpFrac < 0.85) {
              order.throttle = -Math.round(FP * 0.75); // reverse, armour forward
            } else if (fightD > gunRange - 1 && !onMain) {
              order.throttle = FP; // close into range
            } else if (onMain && u.kind === "apc") {
              order.throttle = 0; // APC doubles the point: sit on it
            } else if (u.reload > 30 && main && !onMain && fightD > ideal - 4) {
              // use the reload to gain the objective, halt before firing
              driveField(order, u, FIELDS[mainObj], main.x, main.y,
                         Math.max(1.5, (main.radius / FP) * 0.5), 0.85);
              order.steer = clamp(Math.round(dAng / Math.max(1, spec.turnRate) * FP), -FP, FP);
            } else {
              order.throttle = 0; // halted = no dispersion
            }
            // badly hurt and outnumbered here: fall back toward spawn
            if (hpFrac < 0.22 && fightD < 16 && !onMain) {
              order.throttle = -FP;
            }
          } else if (main) {
            // APC sits centre of the point; MBTs take offset slots inside
            // the radius so one splash / lane does not cover both.
            const slot = u.kind === "apc" ? 0 : (myMbtIdx - 1);
            const off = slot * Math.min(3.2, (main.radius / FP) * 0.48);
            const sp2 = MAP.spawns[SIDE];
            const axv = main.x / FP - sp2[0], ayv = main.y / FP - sp2[1];
            const alen = Math.hypot(axv, ayv) || 1;
            const gx = main.x + Math.round((-ayv / alen) * off * FP);
            const gy = main.y + Math.round((axv / alen) * off * FP);
            const arrived = driveField(order, u, FIELDS[mainObj], gx, gy,
                                       Math.max(1.2, (main.radius / FP) * 0.4), 1);
            if (arrived) {
              // face the likely approach: enemy spawn / remembered contact
              let face = null;
              let bestMem = null, bestAge = Infinity;
              for (const m of memory.values()) {
                if (tick - m.seen < bestAge) { bestAge = tick - m.seen; bestMem = m; }
              }
              if (bestMem) face = angTo(u.x, u.y, bestMem.x, bestMem.y);
              else {
                const es = MAP.spawns[1 - SIDE];
                face = angTo(u.x, u.y, es[0] * FP, es[1] * FP);
              }
              const dAng = angDiff(u.heading, face);
              order.steer = clamp(Math.round(dAng / Math.max(1, spec.turnRate) * FP), -FP, FP);
              const droneWatching = contacts.some(c => c.kind === "drone")
                && !contacts.some(c => c.kind !== "drone");
              order.throttle = droneWatching ? Math.round(FP * 0.35) : 0;
            }
          }
        } else if (u.kind === "missile") {
          const lockTarget = contacts.find(c => c.id === st.lockId && c.kind !== "drone")
            || focus || (near && near.kind !== "drone" ? near : null);
          if (u.ammo === 0) {
            const sp = MAP.spawns[SIDE];
            driveField(order, u, SPAWN_FIELD, sp[0] * FP, sp[1] * FP, 2.5, 1);
          } else if (lockTarget) {
            const d = distT(u.x, u.y, lockTarget.x, lockTarget.y);
            if (d < 17) {
              const away = angTo(lockTarget.x, lockTarget.y, u.x, u.y);
              drivePoint(order, u, u.x + Math.cos(away / TURN * 2 * Math.PI) * FP * 9,
                         u.y + Math.sin(away / TURN * 2 * Math.PI) * FP * 9, 0.5, 1);
            } else if (d > 36) {
              drivePoint(order, u, lockTarget.x, lockTarget.y, 30, 1);
            } else if (main) {
              // drift toward the main point while keeping lock range
              driveField(order, u, FIELDS[mainObj], main.x, main.y, 6, 0.55);
            }
          } else if (main) {
            driveField(order, u, FIELDS[mainObj], main.x, main.y, 5, 0.9);
          }
        } else if (u.kind === "artillery") {
          if (u.ammo === 0) {
            const sp = MAP.spawns[SIDE];
            driveField(order, u, SPAWN_FIELD, sp[0] * FP, sp[1] * FP, 2.5, 1);
          } else if (near && nearD < 15) {
            const away = angTo(near.x, near.y, u.x, u.y);
            drivePoint(order, u, u.x + Math.cos(away / TURN * 2 * Math.PI) * FP * 10,
                       u.y + Math.sin(away / TURN * 2 * Math.PI) * FP * 10, 0.5, 1);
          } else if (main) {
            // park off the point, in range of it, not on it
            driveField(order, u, FIELDS[mainObj], main.x, main.y, 14, 0.9);
          }
        } else if (u.kind === "engineer") {
          // follow the APC / main point, smoke and mine the approach
          const anchor = alive.find(a => a.kind === "apc") || heavies[0];
          if (main && distT(u.x, u.y, main.x, main.y) > (main.radius / FP) * 0.9) {
            driveField(order, u, FIELDS[mainObj], main.x, main.y,
                       Math.max(1.5, (main.radius / FP) * 0.55), 1);
          } else if (anchor && distT(u.x, u.y, anchor.x, anchor.y) > 5) {
            drivePoint(order, u, anchor.x, anchor.y, 4, 0.9);
          } else order.throttle = 0;
          const charges = u.charges || {};
          if (near && nearD < 17 && charges.smoke > 0 && tick - st.smokeAt > 320) {
            const allyCapturing = main && main.owner !== SIDE;
            if (allyCapturing || hpFrac < 0.6 || nearD < 11) {
              order.ability = "smoke"; st.smokeAt = tick;
            }
          } else if (main && charges.mine > 0 && tick - st.mineAt > 240
                     && distT(u.x, u.y, main.x, main.y) < (main.radius / FP) + 1
                     && tick > 200) {
            order.ability = "mine"; st.mineAt = tick;
          }
        }
      }

      // --- weapons --------------------------------------------------------
      const gun = spec.gun;
      if (gun.mode === "direct" && u.kind !== "missile") {
        // target: focus if we can see and reach it, else best own contact;
        // anti-air guns take drones when nothing better is in range
        let target = null;
        const candidates = contacts.filter(c => seenByMe(c) && distT(u.x, u.y, c.x, c.y) <= gun.maxRange / FP);
        const ground = candidates.filter(c => c.kind !== "drone");
        if (focus && ground.some(c => c.id === focus.id)) target = focus;
        else if (ground.length) {
          ground.sort((a, b) =>
            (KIND_VALUE[b.kind] / Math.max(0.15, b.hpFrac / FP)) -
            (KIND_VALUE[a.kind] / Math.max(0.15, a.hpFrac / FP)));
          target = ground[0];
        } else if (gun.antiAir && candidates.length) {
          candidates.sort((a, b) => distT(u.x, u.y, a.x, a.y) - distT(u.x, u.y, b.x, b.y));
          target = candidates[0];
        }
        if (target) {
          const aim = leadPoint(u, target, 0);
          order.aimAt = aim;
          const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, aim[0], aim[1]))) <= Math.max(10, gun.aimTolerance);
          const d = distT(u.x, u.y, target.x, target.y);
          let holdFire = false;
          if (u.kind === "mbt") {
            if (u.ammo > 0 && u.ammo <= 3 && d > 22 && target.kind !== "mbt") holdFire = true;
            // do not waste a 4 s reload on a shot taken at full speed
            if (Math.abs(u.speed) > spec.maxSpeed * 0.55 && d > 12) holdFire = true;
          }
          if (u.reload === 0 && u.ammo !== 0 && aimed && !holdFire && laneClear(u, aim[0], aim[1], units) && shellLaneClear(u, aim[0], aim[1])) {
            order.fire = true;
          }
        } else if (focus) {
          order.aimAt = [focus.x, focus.y]; // pre-aim turret toward the fight
        }
      } else if (u.kind === "missile") {
        // keep the same lock until it dies or vanishes; switching resets it
        let target = contacts.find(c => c.id === st.lockId && c.kind !== "drone");
        if (!target) {
          const pool = contacts.filter(c => c.kind !== "drone");
          pool.sort((a, b) => (KIND_VALUE[b.kind] - KIND_VALUE[a.kind])
            || (distT(u.x, u.y, a.x, a.y) - distT(u.x, u.y, b.x, b.y)));
          target = pool[0] || null;
          st.lockId = target ? target.id : 0;
        }
        if (target) {
          order.target = target.id;
          order.aimAt = [target.x, target.y];
          const d = distT(u.x, u.y, target.x, target.y);
          const need = gun.lockTicks ?? 50;
          if (u.reload === 0 && u.ammo !== 0 && (u.lockTicks ?? 0) >= need
              && d >= gun.minRange / FP && d <= gun.maxRange / FP) {
            order.fire = true;
          }
        }
      } else if (gun.mode === "indirect") {
        // artillery: shoot clustered / slow / point-holding enemies,
        // leading by shell flight time; never splash our own hulls
        if (u.reload === 0 && u.ammo !== 0) {
          let best = null, bestScore = -Infinity, bestAim = null;
          for (const c of contacts) {
            if (c.kind === "drone") continue;
            const d = distT(u.x, u.y, c.x, c.y);
            if (d < gun.minRange / FP || d > gun.maxRange / FP) continue;
            const flightTicks = 40 + d; // 2 s + 0.05 s/tile at 20 Hz
            const [vx, vy] = contactVelocity(c);
            const ax = Math.round(c.x + vx * flightTicks);
            const ay = Math.round(c.y + vy * flightTicks);
            let score = KIND_VALUE[c.kind];
            for (const c2 of contacts) if (c2.id !== c.id && distT(ax, ay, c2.x, c2.y) < 3) score += 45;
            if (Math.abs(c.speed) < 4000) score += 35; // parked targets eat splash
            let friendlyNear = false;
            for (const f of units) if (f.alive && !R.units[f.kind].air && distT(ax, ay, f.x, f.y) < 3.6) friendlyNear = true;
            if (friendlyNear) continue;
            if (score > bestScore) { bestScore = score; best = c; bestAim = [ax, ay]; }
          }
          if (best && bestScore >= 70) order.fire = bestAim;
        }
        // secondary MG
        if (!order.fire && spec.secondary && u.reload2 === 0 && near
            && nearD <= spec.secondary.maxRange / FP && seenByMe(near)) {
          order.fire = true;
        }
      } else if (spec.secondary) {
        // engineer MG fires along the hull: only when roughly facing
        if (u.reload2 === 0 && near && nearD <= spec.secondary.maxRange / FP && seenByMe(near)
            && Math.abs(angDiff(u.heading, angTo(u.x, u.y, near.x, near.y))) < 220) {
          order.fire = true;
        }
      }

      // --- stuck watchdog: commanded to drive but barely moved ---------
      if (!st.anchor || tick - st.anchorTick >= 55) {
        if (st.anchor && st.wantMove && !dodging && !reversing) {
          const moved = distT(u.x, u.y, st.anchor[0], st.anchor[1]);
          const goalD = main ? distT(u.x, u.y, main.x, main.y) : 0;
          if (moved < 1.1 && goalD > (main ? main.radius / FP : 3) && nearD > 30) {
            st.stuckCount = (st.stuckCount || 0) + 1;
            st.reverseUntil = tick + 22 + (st.stuckCount % 3) * 8;
            st.reverseDir = (st.stuckCount % 2 === 0) ? 1 : -1;
          }
        }
        st.anchor = [u.x, u.y]; st.anchorTick = tick;
      }
      st.wantMove = Math.abs(order.throttle || 0) > FP * 0.3 && !reversing;
      if (tick <= st.reverseUntil && !dodging && o.canMove && st.reverseDir) {
        order.throttle = -FP;
        order.steer = st.reverseDir * FP;
      }
      orders.push(order);
    }

    return { units: orders };
  },
};
