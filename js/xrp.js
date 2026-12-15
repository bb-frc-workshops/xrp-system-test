import {
  SERVICE_UUID, CONTROL_UUID, STATUS_UUID, NAME_PREFIX, buildControl, parseStatus,
} from './protocol.js?v=dev';

const HEARTBEAT_MS = 50; // firmware watchdog is 500 ms
const STATUS_STALE_MS = 2500;

/**
 * Web Bluetooth connection to an XRP running the WPILib firmware.
 * Emits: 'status' (parsed status), 'connection' ({connected, name}), 'log' (msg, level),
 *        'enabled' (bool), 'stale' (bool)
 */
export class XRP extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.control = null;
    this.statusChar = null;
    this.connected = false;
    this.enabled = false;
    this.motors = [0, 0, 0, 0];
    this.servos = [null, null, null, null];
    this.led = null; // null = leave to firmware, true/false = force DIO1
    this.seq = 0;
    this.writing = false;
    this.oneShots = [];
    this.timer = null;
    this.lastStatusAt = 0;
    this.stale = false;
    this.status = null;
    this.statusTimes = [];
    this._onNotify = this._onNotify.bind(this);
    this._onDisconnect = this._onDisconnect.bind(this);
  }

  static get supported() {
    return !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
  }

  get name() {
    return this.device?.name || 'XRP';
  }

  get statusRate() {
    const now = performance.now();
    this.statusTimes = this.statusTimes.filter((t) => now - t < 1000);
    return this.statusTimes.length;
  }

  async connect() {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: NAME_PREFIX }, { services: [SERVICE_UUID] }],
      optionalServices: [SERVICE_UUID],
    });
    this.device = device;
    device.addEventListener('gattserverdisconnected', this._onDisconnect);
    this._log(`Connecting to ${device.name}…`);
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(SERVICE_UUID);
    this.control = await svc.getCharacteristic(CONTROL_UUID);
    this.statusChar = await svc.getCharacteristic(STATUS_UUID);
    this.statusChar.addEventListener('characteristicvaluechanged', this._onNotify);
    // Firmware rejects control writes until status notifications are enabled.
    await this.statusChar.startNotifications();

    this.seq = 0;
    this.enabled = false;
    this.motors = [0, 0, 0, 0];
    this.servos = [null, null, null, null];
    this.led = null;
    this.oneShots = [{ label: 'SYSCHK' }];
    this.lastStatusAt = performance.now();
    this.connected = true;
    this._emit('connection', { connected: true, name: device.name });
    this._log(`Connected to ${device.name}`, 'ok');
    this.timer = setInterval(() => this._tick(), HEARTBEAT_MS);
  }

  async disconnect() {
    if (!this.device) return;
    if (this.connected) {
      this.setEnabled(false);
      this.stopAll();
      // Send a final disabled packet before dropping the link.
      try { await this._send(buildControl(this._nextSeq(), false, { motors: [0, 0, 0, 0] })); } catch { /* ignore */ }
    }
    this.device.gatt.disconnect();
  }

  setEnabled(on) {
    on = !!on && this.connected;
    if (on === this.enabled) return;
    this.enabled = on;
    this.motors = [0, 0, 0, 0]; // never resume a stale setpoint on enable
    this._emit('enabled', on);
    this._log(on ? 'Outputs ENABLED' : 'Outputs disabled', on ? 'warn' : 'info');
  }

  setMotor(i, value) {
    this.motors[i] = Math.max(-1, Math.min(1, value));
  }

  setServo(i, deg) {
    this.servos[i] = deg;
  }

  stopAll() {
    this.motors = [0, 0, 0, 0];
  }

  setLed(on) {
    this.led = on;
  }

  identify() {
    this.oneShots.push({ identify: true });
  }

  _nextSeq() {
    this.seq = (this.seq + 1) & 0xffff;
    if (this.seq === 0) this.seq = 1;
    return this.seq;
  }

  _tick() {
    if (!this.connected || this.writing) return;
    const now = performance.now();
    const stale = now - this.lastStatusAt > STATUS_STALE_MS;
    if (stale !== this.stale) {
      this.stale = stale;
      this._emit('stale', stale);
      if (stale) this._log('No telemetry from the robot. See the tips in the Telemetry card.', 'warn');
    }

    let fields;
    if (this.oneShots.length) {
      fields = this.oneShots.shift();
    } else {
      fields = { motors: this.enabled ? this.motors : [0, 0, 0, 0] };
      if (this.servos.some((s) => s != null)) fields.servos = this.servos;
      if (this.led != null) fields.dio = { present: 0x02, value: this.led ? 0x02 : 0 };
    }
    // Identify packets don't feed the watchdog, but one skipped beat is fine (500 ms budget).
    const pkt = buildControl(this._nextSeq(), this.enabled, fields);
    this._send(pkt).catch((e) => this._log(`Write failed: ${e.message}`, 'err'));
  }

  async _send(pkt) {
    this.writing = true;
    try {
      if (this.control.writeValueWithoutResponse) await this.control.writeValueWithoutResponse(pkt);
      else await this.control.writeValue(pkt);
    } finally {
      this.writing = false;
    }
  }

  _onNotify(e) {
    const s = parseStatus(e.target.value);
    if (!s) return;
    const now = performance.now();
    this.lastStatusAt = now;
    this.statusTimes.push(now);
    if (this.statusTimes.length > 200) this.statusTimes.splice(0, 100);
    s.t = now;
    this.status = s;
    if (s.ack && s.ack.mask === 0x4000 && !this._ackSeen?.has(s.ack.seq)) {
      (this._ackSeen ||= new Set()).add(s.ack.seq);
      this._log(s.ack.ok ? 'Identify acknowledged (LED blinking for 5 s)' : 'Identify rejected', s.ack.ok ? 'ok' : 'err');
    }
    this._emit('status', s);
  }

  _onDisconnect() {
    clearInterval(this.timer);
    this.timer = null;
    const wasEnabled = this.enabled;
    this.connected = false;
    this.enabled = false;
    this.writing = false;
    this.status = null;
    if (wasEnabled) this._emit('enabled', false);
    this._emit('connection', { connected: false, name: this.device?.name });
    this._log('Disconnected', 'warn');
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _log(msg, level = 'info') {
    this._emit('log', { msg, level });
  }
}
