import { XRP } from './xrp.js?v=dev';
import { ENCODER_CPR } from './protocol.js?v=dev';

// Replaced with the commit SHA by the Pages deploy workflow (.github/workflows/pages.yml).
const APP_VERSION = 'dev';

const $ = (id) => document.getElementById(id);
const xrp = new XRP();

const MOTOR_NAMES = ['Left', 'Right', 'Motor 3', 'Motor 4'];
// The firmware sends raw PWM to every channel. The drive motors are mounted mirrored, so +PWM on
// the right motor turns its wheel backward. Like WPILib's XRP template (rightMotor.setInverted(true)),
// we invert the right motor so +power = robot-forward on both sides. The firmware already negates the
// left encoder, so both drive encoders count up when the robot moves forward.
const MOTOR_INVERT = [false, true, false, false];
// Expected encoder sign for +power: drive motors must count up; motors 3/4 have no fixed orientation.
const MOTOR_EXPECT = [1, 1, null, null];
const SERVO_NAMES = ['Servo 1', 'Servo 2'];

// Client-side tare offsets
const encOffset = [0, 0, 0, 0];
const angleOffset = [0, 0, 0];
const encHist = [[], [], [], []];

// ---------------------------------------------------------------- setup

if (!XRP.supported) {
  $('unsupported').classList.remove('hidden');
  $('btn-connect').disabled = true;
}

const motorUI = MOTOR_NAMES.map((name, i) => {
  const row = document.createElement('div');
  row.className = 'motor';
  row.innerHTML = `
    <span class="label">${name}</span>
    <input type="range" min="-100" max="100" step="1" value="0" disabled aria-label="${name} power">
    <span class="pwr">0%</span>
    <div class="enc">
      <span>count <b class="count">–</b></span>
      <span><b class="rpm">–</b> rpm</span>
      <span class="spacer"></span>
      <button class="ghost small zero" disabled>0</button>
      <button class="ghost small test" disabled>Test ±</button>
    </div>`;
  $('motors').append(row);
  const slider = row.querySelector('input');
  const pwr = row.querySelector('.pwr');
  const set = (pct) => {
    slider.value = pct;
    pwr.textContent = `${pct}%`;
    xrp.setMotor(i, (MOTOR_INVERT[i] ? -pct : pct) / 100);
  };
  slider.addEventListener('input', () => set(Number(slider.value)));
  row.querySelector('.zero').addEventListener('click', () => set(0));
  row.querySelector('.test').addEventListener('click', () => quickMotorTest(i));
  return { slider, set, count: row.querySelector('.count'), rpm: row.querySelector('.rpm'),
    buttons: row.querySelectorAll('button') };
});

const servoUI = SERVO_NAMES.map((name, i) => {
  const row = document.createElement('div');
  row.className = 'servo';
  row.innerHTML = `
    <span class="label">${name}</span>
    <input type="range" min="0" max="180" step="1" value="90" disabled aria-label="${name} angle">
    <span class="deg">–</span>
    <button class="ghost small" disabled>Sweep</button>`;
  $('servos').append(row);
  const slider = row.querySelector('input');
  const deg = row.querySelector('.deg');
  const btn = row.querySelector('button');
  const set = (d) => {
    slider.value = d;
    deg.textContent = `${d}°`;
    xrp.setServo(i, d);
  };
  slider.addEventListener('input', () => set(Number(slider.value)));
  btn.addEventListener('click', () => sweepServo(i, set));
  return { slider, btn, set, deg };
});

// Heading dial ticks
{
  const g = document.querySelector('#heading .ticks');
  for (let a = 0; a < 360; a += 30) {
    const l = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    const r = (a * Math.PI) / 180;
    l.setAttribute('x1', 48 * Math.sin(r)); l.setAttribute('y1', -48 * Math.cos(r));
    l.setAttribute('x2', 54 * Math.sin(r)); l.setAttribute('y2', -54 * Math.cos(r));
    g.append(l);
  }
}

// ---------------------------------------------------------------- drive joystick
// Arcade drive: stick up = forward, sideways = turn. Inputs are squared (as in WPILib arcadeDrive)
// for finer control near center. Output goes through the Left/Right motor rows, so the sliders
// mirror what the robot is being told and the right-motor inversion is applied in one place.

const joy = $('joystick');
const knob = joy.querySelector('.knob');
const driveMax = $('drive-max');
let joyPointer = null;
const driveKeys = new Set();
const KEY_DIRS = {
  KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down',
  KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right',
};

driveMax.value = localStorage.getItem('xrp.driveMax') || 50;
$('drive-max-val').textContent = `${driveMax.value}%`;
driveMax.addEventListener('input', () => {
  $('drive-max-val').textContent = `${driveMax.value}%`;
  localStorage.setItem('xrp.driveMax', driveMax.value);
});

const canDrive = () => xrp.enabled && !checkRunning;

/** x: right +, y: forward +, both in -1..1 (vector clamped to unit circle). */
function drive(x, y) {
  const sq = (v) => Math.sign(v) * v * v;
  const max = Number(driveMax.value) / 100;
  let l = sq(y) + sq(x), r = sq(y) - sq(x);
  const m = Math.max(1, Math.abs(l), Math.abs(r));
  l = Math.round((l / m) * max * 100);
  r = Math.round((r / m) * max * 100);
  motorUI[0].set(l);
  motorUI[1].set(r);
  $('drive-readout').textContent = `L ${l}% · R ${r}%`;
  const R = joy.clientWidth / 2 * 0.66;
  knob.style.transform = `translate(${x * R}px, ${-y * R}px)`;
}

function driveStop() {
  const wasActive = joyPointer != null || driveKeys.size > 0 || joy.classList.contains('active');
  joyPointer = null;
  driveKeys.clear();
  joy.classList.remove('active');
  knob.style.transform = '';
  $('drive-readout').textContent = 'L 0% · R 0%';
  if (wasActive) { motorUI[0].set(0); motorUI[1].set(0); }
}

function joyVector(e) {
  const r = joy.getBoundingClientRect();
  const R = (r.width / 2) * 0.66;
  let x = (e.clientX - (r.left + r.width / 2)) / R;
  let y = -(e.clientY - (r.top + r.height / 2)) / R;
  const mag = Math.hypot(x, y);
  if (mag > 1) { x /= mag; y /= mag; }
  return [x, y];
}

joy.addEventListener('pointerdown', (e) => {
  if (!canDrive() || joyPointer != null) return;
  e.preventDefault();
  joyPointer = e.pointerId;
  joy.setPointerCapture(e.pointerId);
  joy.classList.add('active');
  drive(...joyVector(e));
});
joy.addEventListener('pointermove', (e) => {
  if (e.pointerId !== joyPointer) return;
  if (!canDrive()) return driveStop();
  drive(...joyVector(e));
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  joy.addEventListener(ev, (e) => { if (e.pointerId === joyPointer) driveStop(); });
}

function keyDrive() {
  if (!driveKeys.size) return driveStop();
  const has = (d) => [...driveKeys].some((k) => KEY_DIRS[k] === d);
  let x = (has('right') ? 1 : 0) - (has('left') ? 1 : 0);
  let y = (has('up') ? 1 : 0) - (has('down') ? 1 : 0);
  if (x && y) { x *= Math.SQRT1_2; y *= Math.SQRT1_2; }
  joy.classList.add('active');
  drive(x, y);
}
window.addEventListener('keydown', (e) => {
  if (!KEY_DIRS[e.code] || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select')) return; // let arrows move focused sliders
  if (!canDrive() || joyPointer != null) return;
  e.preventDefault();
  driveKeys.add(e.code);
  keyDrive();
});
window.addEventListener('keyup', (e) => {
  if (!driveKeys.has(e.code)) return;
  driveKeys.delete(e.code);
  keyDrive();
});
window.addEventListener('blur', driveStop);

// ---------------------------------------------------------------- update check
// GitHub Pages lets browsers cache files for 10 minutes, so an open (or cached) page can be stale.
// Compare against the deployed version and offer a reload. Never auto-reload: it would drop the BLE link.

$('app-version').textContent = APP_VERSION;
$('btn-update').addEventListener('click', () => location.reload());

async function checkForUpdate() {
  if (APP_VERSION === 'dev') return;
  try {
    const res = await fetch(`version.txt?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const live = (await res.text()).trim();
    if (live && live !== APP_VERSION) $('update-banner').classList.remove('hidden');
  } catch { /* offline: ignore */ }
}
checkForUpdate();
setInterval(checkForUpdate, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });

// ---------------------------------------------------------------- connection

$('btn-connect').addEventListener('click', async () => {
  if (xrp.connected) return xrp.disconnect();
  $('btn-connect').disabled = true;
  try {
    await xrp.connect();
  } catch (e) {
    if (e.name !== 'NotFoundError') log(`Connect failed: ${e.message}`, 'err');
    try { xrp.device?.gatt?.disconnect(); } catch { /* ignore */ }
  } finally {
    $('btn-connect').disabled = !XRP.supported;
  }
});

xrp.addEventListener('connection', ({ detail }) => {
  const on = detail.connected;
  $('conn-pill').textContent = on ? detail.name : 'Not connected';
  $('conn-pill').className = `pill ${on ? 'ok' : ''}`;
  $('btn-connect').textContent = on ? 'Disconnect' : 'Connect';
  $('btn-connect').classList.toggle('primary', !on);
  for (const id of ['chk-enable', 'btn-stop', 'btn-run-check', 'chk-led', 'btn-identify']) $(id).disabled = !on;
  if (!on) {
    $('chk-led').checked = false;
    $('vin-pill').classList.add('hidden');
    $('stale-tip').classList.add('hidden');
    servoUI.forEach((s) => { s.deg.textContent = '–'; });
    encHist.forEach((h) => (h.length = 0));
    checkAbort = true;
  }
});

xrp.addEventListener('enabled', ({ detail: on }) => {
  $('chk-enable').checked = on;
  $('enable-label').textContent = on ? 'ENABLED' : 'Disabled';
  $('safety').classList.toggle('enabled', on);
  motorUI.forEach((m) => {
    m.set(0);
    m.slider.disabled = !on;
    m.buttons.forEach((b) => (b.disabled = !on));
  });
  servoUI.forEach((s) => { s.slider.disabled = !on; s.btn.disabled = !on; });
  driveStop();
  joy.classList.toggle('disabled', !on);
  if (!on) {
    sweepToken++;
    if (motorPhase) checkAbort = true; // user disabled mid motor test
  }
});

xrp.addEventListener('stale', ({ detail }) => $('stale-tip').classList.toggle('hidden', !detail));
xrp.addEventListener('log', ({ detail }) => log(detail.msg, detail.level));

$('chk-enable').addEventListener('change', (e) => xrp.setEnabled(e.target.checked));
$('btn-stop').addEventListener('click', stop);
$('chk-led').addEventListener('change', (e) => xrp.setLed(e.target.checked));
$('btn-identify').addEventListener('click', () => xrp.identify());
$('btn-zero-enc').addEventListener('click', () => {
  const s = xrp.status;
  if (s) s.encoders.forEach((e, i) => { if (e) encOffset[i] = e.count; });
});
$('btn-zero-yaw').addEventListener('click', () => {
  const g = xrp.status?.gyro;
  if (g) g.angle.forEach((a, i) => (angleOffset[i] = a));
});

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && xrp.connected) {
    e.preventDefault();
    stop();
  }
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) xrp.setEnabled(false);
});
window.addEventListener('beforeunload', () => xrp.setEnabled(false));

function stop() {
  checkAbort = true;
  xrp.stopAll();
  xrp.setEnabled(false);
}

// ---------------------------------------------------------------- telemetry rendering

const fmt = (v, d = 2) => (v == null || Number.isNaN(v) ? '–' : v.toFixed(d));
const setMeter = (id, frac) => ($(id).style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`);

xrp.addEventListener('status', ({ detail: s }) => {
  // Encoders
  s.encoders.forEach((e, i) => {
    const ui = motorUI[i];
    if (!e) { ui.count.textContent = '–'; ui.rpm.textContent = '–'; return; }
    const h = encHist[i];
    h.push({ t: s.t, c: e.count });
    while (h.length > 2 && s.t - h[0].t > 300) h.shift();
    ui.count.textContent = e.count - encOffset[i];
    ui.rpm.textContent = fmt(encoderRpm(i), 0);
  });

  // IMU
  if (s.gyro) {
    s.gyro.rate.forEach((v, i) => ($(`gr${i}`).textContent = fmt(v, 1)));
    const ang = s.gyro.angle.map((a, i) => a - angleOffset[i]);
    ang.forEach((v, i) => ($(`ga${i}`).textContent = fmt(v, 1)));
    const yaw = ang[2];
    $('heading-needle').setAttribute('transform', `rotate(${-yaw})`);
    $('heading-text').textContent = `${fmt(yaw, 0)}°`;
  }
  if (s.accel) {
    const a = accelG(s.accel);
    a.forEach((v, i) => ($(`ac${i}`).textContent = fmt(v, 2)));
    $('acc-mag').textContent = fmt(Math.hypot(...a), 2);
    // Bubble level: robot +X forward = screen up, +Y left = screen left; bubble drifts to the high side.
    const k = 54 * 2.2;
    const clampR = (x) => Math.max(-46, Math.min(46, x));
    $('bubble').setAttribute('cx', clampR(-a[1] * k));
    $('bubble').setAttribute('cy', clampR(-a[0] * k));
  }

  // Analog
  const [l, r, range] = s.analog;
  $('v-line0').textContent = l == null ? '–' : `${fmt(l)} V`; setMeter('m-line0', (l ?? 0) / 5);
  $('v-line1').textContent = r == null ? '–' : `${fmt(r)} V`; setMeter('m-line1', (r ?? 0) / 5);
  if (range != null) {
    const cm = rangeCm(range);
    $('v-range').textContent = range >= 4.99 ? '≥ 400 cm' : `${fmt(cm, 0)} cm`;
    setMeter('m-range', range / 5);
  }

  // Battery
  if (s.vin != null) {
    $('v-vin').textContent = `${fmt(s.vin)} V`;
    setMeter('m-vin', (s.vin - 4) / (7 - 4));
    const pill = $('vin-pill');
    pill.classList.remove('hidden');
    pill.textContent = `🔋 ${fmt(s.vin, 1)} V`;
    pill.className = `pill ${batteryLevel(s.vin)}`;
  }

  // IO
  $('btn-indicator').classList.toggle('on', !!s.dio?.button);

  // Telemetry
  $('t-rate').textContent = `${xrp.statusRate} Hz`;
  $('t-seq').textContent = s.seq;
  $('t-cseq').textContent = s.timing ? s.timing.lastControlSeq : '–';
  $('t-age').textContent = s.timing?.rxAgeMs != null ? `${fmt(s.timing.rxAgeMs, 1)} ms` : '–';
  $('t-ctrl').textContent = s.ctrl === 1 ? 'yes' : 'no';
});

function encoderRpm(i) {
  const h = encHist[i];
  if (h.length < 2) return 0;
  const a = h[0], b = h[h.length - 1];
  const dt = (b.t - a.t) / 1000;
  return dt > 0 ? ((b.c - a.c) / ENCODER_CPR / dt) * 60 : 0;
}

/** Accept accel in g or m/s² and return g. */
function accelG(a) {
  const m = Math.hypot(...a);
  return m > 4 ? a.map((v) => v / 9.80665) : a;
}

const rangeCm = (v) => (v / 5) * 400;
const batteryLevel = (v) => (v >= 5.0 ? 'ok' : v >= 4.4 ? 'warn' : 'err');

// ---------------------------------------------------------------- manual tests

async function quickMotorTest(i) {
  const ui = motorUI[i];
  ui.buttons.forEach((b) => (b.disabled = true));
  try {
    for (const [pct, ms] of [[50, 700], [0, 250], [-50, 700]]) {
      if (!xrp.enabled) break;
      ui.set(pct);
      await sleep(ms);
    }
  } finally {
    ui.set(0);
    ui.buttons.forEach((b) => (b.disabled = !xrp.enabled));
  }
}

let sweepToken = 0;
async function sweepServo(i, set) {
  const token = ++sweepToken;
  const steps = [...range(90, 180, 5), ...range(180, 0, -5), ...range(0, 90, 5)];
  for (const d of steps) {
    if (token !== sweepToken || !xrp.enabled) return;
    set(d);
    await sleep(40);
  }
}

function* range(from, to, step) {
  for (let v = from; step > 0 ? v <= to : v >= to; v += step) yield v;
}

// ---------------------------------------------------------------- guided system check

let checkRunning = false;
let checkAbort = false;
let motorPhase = false;

class Abort extends Error {}

$('btn-run-check').addEventListener('click', () => {
  if (checkRunning) { checkAbort = true; return; }
  runCheck();
});

async function runCheck() {
  checkRunning = true;
  driveStop();
  checkAbort = false;
  const btn = $('btn-run-check');
  btn.textContent = 'Cancel';
  $('check-results').innerHTML = '';
  xrp.setEnabled(false);
  encHist.forEach((h) => (h.length = 0));

  try {
    await checkTelemetry();
    checkBattery();
    await checkImu();
    checkLineSensors();
    checkRangefinder();
    await checkButton();
    await checkMotors();
    summary();
  } catch (e) {
    if (e instanceof Abort || checkAbort) addResult('Check cancelled').set('skip', xrp.connected ? 'Stopped by user.' : 'Robot disconnected.');
    else { addResult('Check error').set('fail', e.message); console.error(e); }
  } finally {
    xrp.stopAll();
    xrp.setEnabled(false);
    hidePrompt();
    checkRunning = false;
    btn.textContent = 'Run check';
    btn.disabled = !xrp.connected;
  }
}

async function checkTelemetry() {
  const r = addResult('Telemetry link');
  const ok = await waitFor(() => xrp.statusRate >= 5, 3000);
  if (!ok) {
    r.set('fail', 'No status packets are arriving, so the check can\'t continue. See the Telemetry card.');
    throw new Error('No telemetry');
  }
  const s = xrp.status;
  const missing = [];
  if (!s.gyro) missing.push('gyro');
  if (!s.accel) missing.push('accel');
  if (s.vin == null) missing.push('battery');
  if (!s.encoders[0] || !s.encoders[1]) missing.push('drive encoders');
  r.set(missing.length ? 'warn' : 'pass',
    `${xrp.statusRate} Hz status rate` + (missing.length ? `; missing: ${missing.join(', ')}` : ''));
}

function checkBattery() {
  const r = addResult('Battery voltage');
  const v = xrp.status?.vin;
  if (v == null) return r.set('fail', 'Battery voltage not reported');
  if (v < 1) return r.set('fail', `${fmt(v)} V: no battery power. Is the power switch on, or is it running from USB only? Motors need batteries.`);
  if (v < 4.4) return r.set('fail', `${fmt(v)} V: batteries are very low`);
  if (v < 5.0) return r.set('warn', `${fmt(v)} V: batteries are getting low`);
  r.set('pass', `${fmt(v)} V`);
}

async function checkImu() {
  const ra = addResult('Accelerometer');
  const rg = addResult('Gyro (stationary)');
  ra.set('run', 'Keep the robot still…');
  rg.set('run', 'Keep the robot still…');
  const samples = await collect(1200, (s) => s.gyro && s.accel ? { g: s.gyro.rate, a: accelG(s.accel) } : null);
  if (!samples.length) { ra.set('fail', 'No IMU data'); rg.set('fail', 'No IMU data'); return; }

  const mags = samples.map((x) => Math.hypot(...x.a));
  const mag = mags.reduce((a, b) => a + b, 0) / mags.length;
  const allZeroA = samples.every((x) => x.a.every((v) => v === 0));
  if (allZeroA) ra.set('fail', 'All readings are 0. IMU not responding.');
  else if (mag > 0.9 && mag < 1.1) ra.set('pass', `|a| = ${fmt(mag)} g`);
  else if (mag > 0.75 && mag < 1.25) ra.set('warn', `|a| = ${fmt(mag)} g (expected about 1.00)`);
  else ra.set('fail', `|a| = ${fmt(mag)} g (expected about 1.00)`);

  const maxRate = Math.max(...samples.flatMap((x) => x.g.map(Math.abs)));
  const allZeroG = samples.every((x) => x.g.every((v) => v === 0));
  if (allZeroG) rg.set('warn', 'Rates are exactly 0. The IMU may not be outputting data.');
  else if (maxRate < 2) rg.set('pass', `max drift ${fmt(maxRate, 2)} °/s`);
  else if (maxRate < 6) rg.set('warn', `max ${fmt(maxRate, 1)} °/s. Was the robot moving? It may need a reboot to recalibrate.`);
  else rg.set('fail', `max ${fmt(maxRate, 1)} °/s while it should be still`);
}

function checkLineSensors() {
  const r = addResult('Line sensors');
  const [l, rr] = xrp.status?.analog ?? [];
  if (l == null || rr == null) return r.set('fail', 'Not reported');
  if (l === 0 && rr === 0) return r.set('warn', 'Both read 0.00 V. Is the reflectance sensor plugged in?');
  r.set('pass', `L ${fmt(l)} V · R ${fmt(rr)} V (0 V is white, 5 V is black)`);
}

function checkRangefinder() {
  const r = addResult('Rangefinder');
  const v = xrp.status?.analog?.[2];
  if (v == null) return r.set('fail', 'Not reported');
  if (v <= 0.005) return r.set('warn', 'Reads 0. Is the ultrasonic sensor plugged in?');
  if (v >= 4.99) return r.set('warn', 'At max range. Point it at something within 4 m to verify.');
  r.set('pass', `${fmt(rangeCm(v), 0)} cm`);
}

async function checkButton() {
  const r = addResult('User button');
  if (xrp.status?.dio?.button == null) return r.set('fail', 'Button state not reported');
  r.set('run', 'Waiting for a press…');
  let choice = null;
  ask('<b>Press the USER button</b> on the XRP board.', [['Skip', 'skip']])
    .then((v) => (choice = v), () => {});
  const pressed = await waitFor(() => choice === 'skip' || xrp.status?.dio?.button === true, 20000);
  hidePrompt();
  if (choice === 'skip') r.set('skip', 'Skipped');
  else if (pressed) r.set('pass', 'Press detected');
  else r.set('fail', 'No press detected within 20 s');
}

async function checkMotors() {
  const choice = await ask(
    '<b>Motor test:</b> lift the robot so the wheels spin freely. Each motor runs forward, then backward, for under a second.',
    [['Start motor test', 'go', 'primary'], ['Skip', 'skip']],
  );
  hidePrompt();
  if (choice !== 'go') { addResult('Motors').set('skip', 'Skipped'); return; }

  const en = addResult('Enable outputs');
  xrp.setEnabled(true);
  motorPhase = true;
  try {
    await runMotorTests(en);
  } finally {
    motorPhase = false;
    xrp.setEnabled(false);
  }
}

async function runMotorTests(en) {
  const accepted = await waitFor(() => xrp.status?.ctrl === 1, 1500);
  if (!accepted) return en.set('fail', 'Robot did not report enabled');
  en.set('pass', 'Robot accepted the enable');

  const results = [];
  for (let i = 0; i < 4; i++) results.push(await testMotor(i, i < 2));

  const [L, R] = results;
  if (L?.ok && R?.ok) {
    const a = (Math.abs(L.fwd) + Math.abs(L.rev)) / 2;
    const b = (Math.abs(R.fwd) + Math.abs(R.rev)) / 2;
    const diff = Math.abs(a - b) / Math.max(a, b);
    const r = addResult('Drive balance (L vs R)');
    const d = `L ${a.toFixed(0)} vs R ${b.toFixed(0)} counts (${(diff * 100).toFixed(0)}% difference)`;
    r.set(diff < 0.2 ? 'pass' : diff < 0.35 ? 'warn' : 'fail', d + (diff >= 0.2 ? '. Check for friction or a weak motor.' : ''));
  }
}

async function testMotor(i, required) {
  const name = MOTOR_NAMES[i];
  const r = addResult(`${name} motor + encoder`);
  r.set('run', 'Running…');
  const ui = motorUI[i];
  const count = () => xrp.status?.encoders?.[i]?.count;
  if (count() == null) { r.set(required ? 'fail' : 'skip', 'Encoder not reported'); return null; }

  const T = 40; // counts; a healthy motor at 60% does several hundred in 0.7 s
  ui.set(0); await sleep(250);
  const c0 = count();
  ui.set(60); await sleep(700);
  const c1 = count();
  ui.set(0); await sleep(350);
  const c2 = count();
  ui.set(-60); await sleep(700);
  const c3 = count();
  ui.set(0); await sleep(350);

  const fwd = c1 - c0, rev = c3 - c2;
  const d = `+60%: ${signed(fwd)} counts, −60%: ${signed(rev)} counts`;
  const tracks = fwd > T && rev < -T;   // encoder counts up with + power
  const inverse = fwd < -T && rev > T;  // encoder counts down with + power
  const expect = MOTOR_EXPECT[i];
  if (tracks || inverse) {
    if (expect == null) r.set('pass', `${d}${inverse ? ' (counts down with + power; that\'s fine for an aux motor)' : ''}`);
    else if (tracks) r.set('pass', d);
    else r.set('fail', `${d}. Direction is reversed: + power should drive the robot forward and count up. Check the motor and encoder cables.`);
    return { ok: expect == null || tracks, fwd, rev };
  }
  if (Math.abs(fwd) <= T && Math.abs(rev) <= T) {
    if (required) r.set('fail', `${d}. No movement detected: the motor isn't turning, or the encoder isn't connected.`);
    else r.set('skip', 'Nothing detected (normal if no motor is attached)');
    return { ok: false, fwd, rev };
  }
  r.set('warn', `${d}. Inconsistent: one direction only, or the encoder is intermittent.`);
  return { ok: false, fwd, rev };
}

function summary() {
  const items = [...$('check-results').children];
  const n = (c) => items.filter((li) => li.classList.contains(c)).length;
  const fails = n('fail'), warns = n('warn');
  const r = addResult('Summary');
  r.set(fails ? 'fail' : warns ? 'warn' : 'pass',
    `${n('pass')} passed, ${warns} warnings, ${fails} failed, ${n('skip')} skipped`);
  log(`System check complete: ${fails} failed, ${warns} warnings`, fails ? 'err' : warns ? 'warn' : 'ok');
}

const signed = (v) => (v > 0 ? `+${v}` : `${v}`);

// ---------------------------------------------------------------- check helpers

const ICONS = { pass: '✓', warn: '!', fail: '✕', run: '●', skip: '–' };

function addResult(name) {
  const li = document.createElement('li');
  li.innerHTML = `<span class="icon"></span><span class="name"></span><span class="detail"></span>`;
  li.querySelector('.name').textContent = name;
  $('check-results').append(li);
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  const api = {
    set(state, detail = '') {
      li.className = state;
      li.querySelector('.icon').textContent = ICONS[state] ?? '';
      li.querySelector('.detail').textContent = detail;
      return api;
    },
  };
  return api.set('run');
}

let promptResolve = null;
function ask(html, buttons) {
  const el = $('check-prompt');
  el.innerHTML = `<p>${html}</p>`;
  el.classList.remove('hidden');
  let poll;
  return new Promise((resolve) => {
    promptResolve = resolve;
    for (const [label, value, cls] of buttons) {
      const b = document.createElement('button');
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener('click', () => resolve(value));
      el.append(b);
    }
    poll = setInterval(() => {
      if (checkAbort || !xrp.connected) resolve('abort');
    }, 100);
  }).then((v) => {
    clearInterval(poll);
    if (v === 'abort') throw new Abort();
    return v;
  });
}

function hidePrompt() {
  $('check-prompt').classList.add('hidden');
  $('check-prompt').innerHTML = '';
  const r = promptResolve;
  promptResolve = null;
  r?.('closed');
}

function guard() {
  if (checkRunning && (checkAbort || !xrp.connected)) throw new Abort();
}

/** Sleep in short slices so a cancel/disconnect is noticed within ~50 ms. */
async function sleep(ms) {
  const end = performance.now() + ms;
  do {
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(50, end - performance.now()))));
    guard();
  } while (performance.now() < end);
}

async function waitFor(cond, timeout) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (cond()) return true;
    await sleep(50);
  }
  return !!cond();
}

async function collect(ms, pick) {
  const out = [];
  const h = ({ detail }) => { const v = pick(detail); if (v) out.push(v); };
  xrp.addEventListener('status', h);
  try { await sleep(ms); } finally { xrp.removeEventListener('status', h); }
  return out;
}

// ---------------------------------------------------------------- log

function log(msg, level = 'info') {
  const el = $('log');
  const d = document.createElement('div');
  d.className = level;
  const t = document.createElement('time');
  t.textContent = new Date().toLocaleTimeString();
  d.append(t, msg);
  el.append(d);
  while (el.childElementCount > 200) el.firstChild.remove();
  el.scrollTop = el.scrollHeight;
}

log(XRP.supported ? 'Ready. Press Connect and choose your WPIXRP-… robot.' : 'Web Bluetooth not available in this browser.', XRP.supported ? 'info' : 'err');
