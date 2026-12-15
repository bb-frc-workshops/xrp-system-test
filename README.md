# XRP System Check

A web app for a quick hardware sanity check of an [XRP robot](https://experientialrobotics.org/)
over Bluetooth LE. It works from a laptop or phone, with no install.

It needs the XRP **WPILib firmware with Bluetooth support** (v3.0+):
<https://github.com/wpilibsuite/xrp-wpilib-firmware>

## Features

- **Quick system check:** a guided pass/fail run covering the telemetry link, battery voltage,
  accelerometer (about 1 g), gyro drift, line sensors, rangefinder, user button, and each motor
  driven forward and back with its encoder direction verified. It also compares left and right drive.
- **Live panels:** motor sliders with encoder counts and rpm, an IMU heading dial and bubble level,
  line and rangefinder meters, user button state, an onboard LED toggle, Identify (blinks the LED),
  servo sliders and sweep, and telemetry stats with a log.
- **Safety:** outputs start disabled. **STOP** (or the space bar) disables outputs instantly, and
  outputs also disable when the tab is hidden. The firmware's 500 ms watchdog stops the motors if
  the page or link stalls.

## Browser support

Web Bluetooth only works in some browsers:

| Platform | Works in |
|---|---|
| Windows / macOS / Linux / ChromeOS | Chrome, Edge |
| Android | Chrome |
| iPhone / iPad | [Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055) (Safari doesn't support Web Bluetooth) |

Firefox isn't supported. The page must be served over HTTPS (GitHub Pages is) or from `localhost`.

If the app connects but shows no telemetry, the BLE link probably negotiated an ATT MTU below 95.
The robot's 87–92 byte status packet doesn't fit in a smaller MTU, so the firmware drops it.

## Deploy to GitHub Pages

The site deploys with GitHub Actions ([.github/workflows/pages.yml](.github/workflows/pages.yml)).

1. Push this folder to a GitHub repository.
2. Go to **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**.
3. Push to `main`, or run **Deploy to GitHub Pages** from the **Actions** tab.
4. Open `https://<user>.github.io/<repo>/`. The footer shows the deployed commit ID.

There's no compile step. The site is plain HTML, CSS and ES modules. The workflow only does
cache-busting, because GitHub Pages lets browsers cache files for 10 minutes:

- Every asset URL in the source ends in `?v=dev`, and that includes the imports between JS modules.
  The workflow replaces `dev` with the commit ID, so each deploy loads fresh files. Use the same
  `?v=dev` suffix when you add a file or an import. The workflow fails if any reference is left
  unstamped.
- The workflow also writes a `version.txt` file. A page that's out of date compares itself
  against it and shows a **Reload** banner. It never reloads by itself, which would drop the
  robot's Bluetooth connection.

## Run locally

```sh
python -m http.server 8000   # then open http://localhost:8000
```

When run locally, the footer shows version `dev` and the update check is off.

## Code layout

- `js/protocol.js`: XRP binary protocol (GATT UUIDs, control packet builder, status parser)
- `js/xrp.js`: Web Bluetooth connection, 20 Hz heartbeat, enable/disable session handling
- `js/app.js`: UI and the guided system check

### Protocol notes (firmware v3)

- Service `7d2ea28a-f7bd-485d-9d6a-2c3f0b214a3f`. Control `…28b` (write without response),
  status `…28c` (notify). Notifications must be enabled before the firmware accepts control writes.
- Every packet starts with `[seq u16][ctrl u8][fieldMask u16]` (big-endian), followed by fields
  in mask-bit order. `ctrl = 1` enables outputs. Each new session must send a disabled (`ctrl = 0`)
  packet first.
- Motors are int16 in -255..255. Servos are uint8 degrees in 0..180. DIO1 is the onboard LED.
  Analog channels 0, 1 and 2 are the left line sensor, right line sensor and rangefinder
  (0–5 V scaled to 0..65535).
- **Motor direction:** the firmware sends raw PWM to every channel and doesn't invert any motor.
  The drive motors are mounted mirror-image, so +PWM on the right motor turns its wheel backward.
  Like WPILib's XRP template (`rightMotor.setInverted(true)`), this app inverts the right motor,
  so +power drives the robot forward on both sides. The firmware negates only the left encoder,
  so both drive encoders count up when the robot moves forward. Motors 3 and 4 have no fixed
  mounting, so the check accepts either encoder direction for them. This is set by
  `MOTOR_INVERT` and `MOTOR_EXPECT` at the top of `js/app.js`.
