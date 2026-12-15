// XRP WPILib firmware (v3.x) Bluetooth LE protocol.
// Reference: https://github.com/wpilibsuite/xrp-wpilib-firmware (include/wpilib_protocol.h)
//
// Every GATT write / notification carries exactly one packet. All multi-byte
// values are big-endian; floats are IEEE-754 single precision.
//
//   header: [seq:u16][ctrl:u8][fieldMask:u16]  then fields in ascending bit order

export const SERVICE_UUID = '7d2ea28a-f7bd-485d-9d6a-2c3f0b214a3f';
export const CONTROL_UUID = '7d2ea28b-f7bd-485d-9d6a-2c3f0b214a3f'; // write without response
export const STATUS_UUID = '7d2ea28c-f7bd-485d-9d6a-2c3f0b214a3f'; // notify
export const NAME_PREFIX = 'WPIXRP';

// Control (host -> XRP) field mask bits
export const C = {
  MOTOR0: 0x0001, // left drive
  MOTOR1: 0x0002, // right drive
  MOTOR2: 0x0004, // motor 3
  MOTOR3: 0x0008, // motor 4
  SERVO0: 0x0010, // servo 1 (bits 4..7 = servos 1..4)
  DIO: 0x0100,
  LABEL: 0x0200,
  IDENTIFY: 0x4000,
  DEVICE_NAME: 0x8000,
};

// Status (XRP -> host) field mask bits
export const S = {
  ENCODER0: 0x0001, // bits 0..3 = encoders for motors 0..3
  DIO: 0x0010,
  GYRO: 0x0020,
  ACCEL: 0x0040,
  ANALOG0: 0x0080, // bits 7..9 = analog 0..2
  VIN: 0x0400,
  TIMING: 0x0800,
  ACK: 0x1000,
};

export const MOTOR_MAX = 255;
export const ENCODER_CPR = 585; // XRP motor: 12 CPR * 48.75:1 gearbox (output shaft)

/**
 * Build a control packet.
 * @param {number} seq      16-bit sequence number
 * @param {boolean} enabled ctrl byte = 1 enables outputs, 0 disables
 * @param {object} f        { motors?: number[4] (-1..1), servos?: (number|null)[4] (deg 0..180),
 *                            dio?: {present:number, value:number}, label?: string,
 *                            identify?: true }
 */
export function buildControl(seq, enabled, f = {}) {
  const bytes = [];
  let mask = 0;
  const u8 = (v) => bytes.push(v & 0xff);
  const i16 = (v) => { u8(v >> 8); u8(v); };

  if (f.identify) {
    mask = C.IDENTIFY; // must be the only field
  } else {
    if (f.motors) {
      f.motors.forEach((m, i) => {
        mask |= C.MOTOR0 << i;
        // Round half away from zero so +x and -x give symmetric PWM (Math.round(-127.5) is -127).
        const v = clamp(m, -1, 1) * MOTOR_MAX;
        i16(Math.sign(v) * Math.round(Math.abs(v)));
      });
    }
    if (f.servos) {
      f.servos.forEach((deg, i) => {
        if (deg == null) return;
        mask |= C.SERVO0 << i;
        u8(Math.round(clamp(deg, 0, 180)));
      });
    }
    if (f.dio) {
      mask |= C.DIO;
      u8(f.dio.present);
      u8(f.dio.value);
    }
    if (f.label != null) {
      const s = f.label.replace(/[^\x20-\x7e]/g, '').slice(0, 8);
      mask |= C.LABEL;
      u8(s.length);
      for (const ch of s) u8(ch.charCodeAt(0));
    }
  }

  const buf = new Uint8Array(5 + bytes.length);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, seq & 0xffff);
  dv.setUint8(2, enabled ? 1 : 0);
  dv.setUint16(3, mask);
  buf.set(bytes, 5);
  return buf;
}

/** Parse a status notification. Returns null if the packet is malformed. */
export function parseStatus(dv) {
  if (dv.byteLength < 5) return null;
  const s = {
    seq: dv.getUint16(0),
    ctrl: dv.getUint8(2),
    mask: dv.getUint16(3),
    encoders: [null, null, null, null],
    analog: [null, null, null],
  };
  let o = 5;
  const need = (n) => { if (o + n > dv.byteLength) throw new RangeError('short packet'); };
  try {
    for (let i = 0; i < 4; i++) {
      if (s.mask & (S.ENCODER0 << i)) {
        need(8);
        const period = dv.getUint32(o + 4);
        s.encoders[i] = {
          count: dv.getInt32(o),
          // period: (periodUs << 1) | direction(1 = forward); 0xFFFFFFFF = invalid
          periodUs: period === 0xffffffff ? null : period >>> 1,
          forward: (period & 1) === 1,
        };
        o += 8;
      }
    }
    if (s.mask & S.DIO) {
      need(2);
      const present = dv.getUint8(o), value = dv.getUint8(o + 1);
      s.dio = { present, value, button: (present & 1) ? !!(value & 1) : null };
      o += 2;
    }
    if (s.mask & S.GYRO) {
      need(24);
      const f = (k) => dv.getFloat32(o + 4 * k);
      s.gyro = { rate: [f(0), f(1), f(2)], angle: [f(3), f(4), f(5)] };
      o += 24;
    }
    if (s.mask & S.ACCEL) {
      need(12);
      s.accel = [dv.getFloat32(o), dv.getFloat32(o + 4), dv.getFloat32(o + 8)];
      o += 12;
    }
    for (let i = 0; i < 3; i++) {
      if (s.mask & (S.ANALOG0 << i)) {
        need(2);
        s.analog[i] = (dv.getUint16(o) / 65535) * 5.0; // volts, 0..5
        o += 2;
      }
    }
    if (s.mask & S.VIN) {
      need(2);
      s.vin = dv.getUint16(o) / 1000; // volts
      o += 2;
    }
    if (s.mask & S.TIMING) {
      need(4);
      const age = dv.getUint16(o + 2);
      s.timing = { lastControlSeq: dv.getUint16(o), rxAgeMs: age === 0xffff ? null : age / 100 };
      o += 4;
    }
    if (s.mask & S.ACK) {
      need(5);
      s.ack = { seq: dv.getUint16(o), mask: dv.getUint16(o + 2), ok: dv.getUint8(o + 4) === 0 };
      o += 5;
    }
  } catch {
    return null;
  }
  return s;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(v) || 0));
}
