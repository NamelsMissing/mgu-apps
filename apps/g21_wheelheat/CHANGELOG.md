# Heating Comfort changelog

## 0.6.10

Logs of a G30 of 26 and 27 December (#30): many read requests got no reply, and the head unit's transport then turned further requests away for 2-4 s. In one drive the passenger seat, in the next the driver seat was given up. Why replies get lost in that car is not known yet; the new `DIAG TRAFFIC` log line is meant to show it. Checked with offline simulations only, not in a car.

- A read without a reply is asked once more at once, and it no longer uses up one of the six start attempts. An ON command whose result is unknown is still never repeated.
- Identity and coding of a seat module are checked during the 15 s cold dwell and confirmed once per ignition instead of before every command. The seat level is still read directly before every command.
- A heater planned within the 2-minute start window keeps trying until 4 minutes after ignition ON.
- Steering wheel (and seats driven by the BDC): the renewal starts 60 s before the BDC timer ends instead of 12 s, so lost replies no longer end the heating after about 4 minutes. A single OFF reading after that timer no longer ends the cycle.
- If the OFF of a seat module cannot be sent, the log says `OFF NOT SENT`; the app then reads whether the module switched off by itself (`SEAT OFF`) and only otherwise reports `STOP UNCONFIRMED`.
- Rear window / defrost: unanswered IHKA reads before the start are repeated instead of giving up after three.
- New log line `DIAG TRAFFIC` (at most once a minute, only if something was unusual): own requests answered / without reply / late / turned away, and control unit and identifier of replies to other apps. Reply data are never logged.
- The console no longer lists the app's own events a second time as `SDK` lines.

## 0.6.9

- Fix (cars whose steering wheel or seats are heated by the BDC, e.g. G21): turning off **Steering wheel heating** or a seat's heating setting while it heats now switches that heater OFF. Before, it kept heating, including renewals, until the configured time ended.
- Fix: turning off **Automatic heating** while heating now sends OFF for the heaters the app switched on. Before, the OFF was refused because the setting was already off, and the BDC timer ran on for up to 4 minutes. ON commands still require the setting.
- An OFF at the end of the heating time that fails is repeated like STOP (up to 3 tries; one the head unit turned away does not count). Before, it was sent only once.
- Checked with offline simulations only, not in a car.

## 0.6.8

Report from a G30 (#30): the head unit's diagnostic transport repeatedly answered `APP_REQUEST_TEMPORARILY_NOT_ACCEPTED`. Such a request is turned away before it reaches the car. The seat code did not change between 0.6.5 and 0.6.7; these weaknesses already existed and show up when the transport is busy. Why it was busy in that car is not known. Checked with offline simulations only, not in a car.

- A request the transport turned away is repeated up to three times (about 2 s). Before a repeated seat write the seat is read again, so a level set by hand is never overwritten. A command that may have reached the car is still never repeated blindly.
- Attempts in which nothing was sent no longer use up the six start attempts; the app keeps trying until the 2-minute start window ends. Before, both seats could be given up after about 70 s.
- `Diagnostic guards not ready` names the reason, and the 3 s pause between two writes is checked against the clock (it could end a moment too early and block the second seat).
- A seat renewal that could not be sent is repeated while the previous command is still active, instead of ending the seat cycle at once.
- OFF that could not be sent is repeated (seat modules: until 110 s after the last ON) instead of three tries within a few seconds. Meanwhile the Comfort tab shows `SWITCHING OFF, WAITING FOR ECU` instead of `CYCLE FINISHED`.
- Rear window / defrost: if the app's own press takes effect late, the app keeps the timer. Before, it could report `already ON, left to driver` and never switch OFF. If the state is unreadable after the press, the timer runs too.
- Rear window / defrost: at the end of the timer the app keeps reading for up to 3 minutes until it can switch OFF, instead of giving up after three failed reads. It still never presses without a fresh reading that shows ON.
- **False "manual control".** The app now remembers what it switched ON itself (also across ignition changes and restarts, only as long as that command can last). A heater still ON from the app's own command after a short stop, or one the BDC switched on although it answered with an error, is taken over with timer and OFF. A control unit timer that simply ran out is logged as `HEATER TIMER ENDED`, not as `MANUAL OVERRIDE`. A heater that was ON without an app command, or a different seat level, is still left alone.
- Rear window / defrost keep their timer across a short stop (`WINDOW RESUMED`). Before, the timer was lost and the app never switched them OFF.
- A steering-wheel or BDC seat reading that was 30-60 s old was accepted but could not be used and cost start attempts; it is now read again.
- One unanswered BDC identity request at start keeps the stored control-unit profile and is repeated after about 3 s instead of 20 s.
- A clock set back by the head unit after a write no longer stalls the app's control loop.
- **Test next ignition ON** stays switched on until it is used and can be switched off again. Before, the switch jumped back at once although the test was armed.

## 0.6.7

- **Windscreen now means defrost (air).** The option pressed the climate panel's heated-windscreen key (`0x1A`, HFS). Cars without an electrically heated windscreen, like the G21 in the logs of 22 and 23 December, accepted the press and did nothing (`WINDOW START FAILED Windscreen: still OFF after 2 button presses`). The setting **Windscreen defrost (air)** now presses the defrost key (`0x03`, `ENTFROSTUNG`) and reads its state from `D8DB` byte 7 (`STAT_KLIMA_VORN_PRG_DEFROST_EIN`), identical in IHKA_G05 and IHKA_G11. Same rules as before: press only after a fresh read showing the opposite state, app timer (default 3 min), OFF by a second press.
- The precautionary release of both keys at every app start (0.6.6) is removed. The logs showed every release confirmed by the IHKA; a release is repeated only when it was not confirmed.
- Rear window on 23 December: the IHKA reported it OFF at 11:58:20, 27 s before the app timer, so the app pressed nothing more (`WINDOW MANUAL OFF`). No held key was found in the logs.

## 0.6.6

- Fix (report of 23 December: rear window stayed ON and could be switched off neither with the button nor in the app): the app presses the climate panel key virtually (`31 01 A126`, press then release). The release was sent only once and never checked; if it got lost, the key stayed *held* in the IHKA and the physical button no longer worked either. The release is now repeated up to three times until the IHKA confirms it; a still unconfirmed release is retried every 3 s and blocks every further press (`WINDOW KEY HELD` / `WINDOW KEY RELEASED`). As a precaution both keys (rear window, windscreen) are released once at every app start when window heating is enabled, which also frees a key left held by 0.6.0–0.6.5.
- Fix: switching OFF is always allowed. Before, the OFF press was refused once *Automatic heating* had been turned off in Settings, so disabling it left the window ON.
- Fix (windscreen did not switch ON): a press refused because the diagnostic channel was busy (seat or steering-wheel command at the same moment) counted as one of the two press attempts, so the windscreen could be given up for the drive without any press reaching the car. A busy channel is now retried and no longer counts.
- The `WINDOW PRESS` log line starts with the release result, because the line is capped and the long press reply used to hide it.

## 0.6.5

- The settings **Experimental SMFA driver heating** and **Experimental SMBF passenger heating** are gone. Seat modules are detected and used automatically: **Driver seat heating** and **Passenger seat heating** heat through SMFA/SMBF whenever detection finds a verified seat module (FAS_G11/BFS_G11 with 2-circuit heating, BDC_G05 or BDC_G11 not driving the seat itself). All safety checks stay: live identity and coding, a fresh OFF reading before the first ON, no write over a level set by hand. Turning a seat's heating setting off sends OFF for an app-owned activation. If a seat module is installed but a condition is missing, the Comfort tab and the `SKIP` line name it (`SMFA: …`, `SMBF: …`). The route label no longer says *read-only*.
- Checked against the reporter's G30 screenshots from issue #28 (0.6.1): the real IHKA_G11 `D8DB` reply has the 28-byte IHKA_G05 layout (seat levels 0/0 like both `D714` readings, rear window and windscreen OFF); it is now a test case.

## 0.6.4

- BDC_G11 (G30/G11): `bdc_g11.prg` has **no** `E432`/`E430`/`E434`. Its own seat heating (for seats without a seat module) is `D737` driver / `D72A` passenger (level 0-3 plus seconds, like `E432`), with `D726`/`D727` "seat heating fitted" (0/1). The NRC 0x31 that 0.6.2 accepted on `E432`/`E430` therefore proved nothing on a BDC_G11. Detection now reads `D737`/`D72A` and `D726`/`D727` there (read only, never written), and experimental seat-module heating runs only if the BDC answers NRC 0x22/0x31 on `D737`/`D72A` or reports its own seat heating as not fitted (`D726`/`D727` = 0). If `D737` is readable and `D726` is not 0, the seat stays skipped with the reason, e.g. `SMFA: BDC D737 readable, D726 = 1, needs D726 = 0`. Stored BDC_G11 profiles from 0.6.2/0.6.3 are detected again once. `E432`/`E430`/`E434` are no longer read on a BDC_G11. A G30 without seat modules stays without automatic seat heating (no write path for `D737`/`D72A`). Steering wheel `D074` has the same layout as on BDC_G05. Not yet tested on a G30.

## 0.6.3

- IHKA_G11 (G30/G11, index `0F21B0`): `ihka_g11.prg` has the same `D8DB` layout, window-heating values and climate-panel key table as IHKA_G05, and the same key-state positions in the `31 01 A126` reply (only the six trailing reserve bytes are missing). The Diagnostics tab now decodes the IHKA_G11 front seat levels (bytes 19/20) instead of showing *layout unknown*, and rear window / windscreen heating also runs on an IHKA_G11. IHKA_G09 and unknown variants stay skipped. Not yet tested on a G30.

## 0.6.2

- Seat-module heating (experimental SMFA/SMBF switches) now also runs with a **BDC_G11** body controller (G30 and related models, issue #28), not only with BDC_G05. The heating command goes to the FAS_G11/BFS_G11 seat module as before; the BDC only has to show that it is not the seat-heating path, which now accepts NRC 0x22 (BDC_G05) or NRC 0x31 (DID not supported). All other conditions stay: matching module index `0F21F0`, 2-circuit heating coded, live D714 checks before every write. Not yet tested on a G30.
- When an experimental seat switch is on but the seat is still skipped, the Comfort tab and the `SKIP` log line now name the missing condition (for example `SMFA: BDC variant … not verified`, `SMFA heating 1-circuit, needs 2-circuit`, `BDC E432 no reply, needs NRC 22/31`) instead of only `Seat module SMFA (read-only)`.
- Window heating safety: before the first button press of a drive the app reads the IHKA identification (`22 F150`) and only continues with IHKA_G05 (`0F2830`), the only variant whose `D8DB` status bytes and button codes are verified. IHKA_G09/G11 and unknown variants are skipped with a `WINDOW SKIP` line; an unreadable identification also blocks all presses. A busy diagnostic channel is retried and no longer counts as a failed read.
- IHKA_G11 `D8DB` decoding (seat levels in Diagnostics) is unchanged: its layout needs `ihka_g11.prg`.

## 0.6.0

- New: rear window and windscreen heating as AutoHeat options (default 6 and 3 minutes, both off until enabled). The app presses the climate panel's own buttons through the IHKA (`31 01 A126`, keys `0x02` HHS / `0x1A` HFS, press then release) and reads the state from `22 D8DB` bytes 5/6 (IHKA_G05.prg). The timer runs in the app; OFF is a second press. Presses only follow a fresh read that shows the opposite state, so the physical buttons keep working and an unknown state never toggles a heater. A window that is already ON or switched off by hand is left alone; a windscreen reported as not installed is skipped.

## 0.5.7

- Fix: a seat was given up after one reading. When the BDC reported the seat as already ON right before the first ON (log of 15 December: driver seat, 16 s after ignition), the app treated it as a manual setting, sent nothing and made no further attempt; the seat stayed cold. The app now logs `ALREADY ON?` with the raw reply, forces a fresh read at least 4 s later and sends ON if the seat is OFF by then. Only if the seat still reports ON is it left to the driver (`MANUAL ON`, with the raw reply).

## 0.5.6

- Fix: AutoHeat could never start after an `ENTRY_POINT` process start. The new-cycle and resume paths required `startReason === 'AUTOSTART'`, but the MGU also starts autostart apps with `ENTRY_POINT` (the runtime then opens the last entry itself, which is why the log showed `UI OPEN` one second after the process start). The start reason is now diagnostic only.
- Fix: a blocked ON no longer consumes a persisted vehicle OFF timestamp.
- New cycle evidence that does not need an observed OFF: a drive-ready heartbeat (persisted at most once a minute) compared with the MGU boot time (`os.uptime`). If the last drive-ready heartbeat lies before the MGU boot, the MGU was down for at least 2 minutes, and the MGU booted no more than 15 minutes before the first drive-ready signal, the parked time is measured from that heartbeat. Without uptime, an AUTOSTART process can use the same gap against its own start time.
- An OFF (Wohnen) that is first seen right after an MGU wake is measured from the last drive-ready heartbeat, not from the wake.
- An unknown cycle is re-evaluated every second. A new VehicleCondition event is no longer required.
- Same journey: an MGU or app restart during a drive, start-stop and readiness 12 → 10 do not start heating again. The original two-minute start window can still be resumed after a restart, without the AUTOSTART requirement.
- Diagnostics: a new *start conditions* view (Diagnostics → AutoHeat status → Start conditions) shows real values for service, enable switch, ignition, temperature, ECU, cycle state, evidence, missing evidence, MGU uptime, last OFF/ON, calculated OFF time, cycle ID, last confirmed heating, each heater and the final blocking reason. **Evaluate AutoHeat now** re-evaluates immediately and writes the full block to the log without bypassing any guard. Changes are logged as `START CONDITIONS` and `CYCLE CHECK` only when they change.
- Legacy and corrupt journals: invalid fields are discarded and reported, and timestamps in the future are ignored. A 0.5.5 journal with an observed OFF still works. The heartbeat-based evidence needs one drive with 0.5.6 first.

## 0.5.5

- Use the last observed vehicle OFF and a drive-ready report to assign an unattended startup to a new session. Resume an eligible existing session only within its original start window.
- Persist write reservations and readback confirmations separately for each heater. Retry transient failures with bounded delays and give manual changes precedence.
- Start the background service before RHMI settings and entry-point initialization finish. Add AutoHeat status and live-log filters.
