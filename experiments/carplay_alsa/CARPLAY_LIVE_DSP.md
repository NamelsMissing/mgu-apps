# Live CarPlay DSP – isolated offline prototype

**Status: fake ALSA only.** The DSP daemon 0.2.3 publishes a snapshot for the offline tests. The native interposer is outside the Store component and no vehicle process uses it. [Integration report](../../docs/equalizer-audio-integration.md)

## Findings

- Recorded BMW AudioManager connection: `CarPlayMedia` (266) -> `MediaSink_Front` (1024). This demonstrates AudioManager routing, not a PCM capture API.
- CarPlay stereo SmartX candidate: `smartx:CarPlayMain_CF_48_STEREO`. It is not proven that all CarPlay music uses precisely this handle.
- From the user-supplied Cinemo `libNmeAudioDevice.so` binary, ALSA imports `snd_pcm_writei` and `snd_pcm_mmap_writei` as well as RW and MMAP interleaved access selection. `libNmeCarPlay.so` lists multiple PCM16/PCM24 configurations. **Runtime ALSA format and call mode on the car have not been measured.**

## What's now implemented

`carplay_live_filter.c` is a test-only interposer that:
- Watches only playback opening the exact named SmartX candidate, never PCM from any other ALSA handle.
- Starts **disabled**, even if a process were to load the library.
- Can be armed only from an explicit **in-process** test function, after a successful `snd_pcm_hw_params` negotiation of 44.1 or 48 kHz stereo, using S16_LE (2), S24_LE (6, four bytes per sample), or S24_3LE (32, three bytes per sample) with either RW_INTERLEAVED (access 3) or MMAP_INTERLEAVED (access 0). There is **no remote/car controller that calls this function**.
- Uses the existing native 7-band `eq_dsp.c` for S16 and S24 PCM filtering while forwarding the underlying ALSA calls. The caller's PCM input buffer is untouched.
- Fails open for wrong format, non-target streams, oversized blocks, DSP errors, concurrent audio callbacks, and unsupported access mode; if RW and MMAP calls are unexpectedly mixed, filtering is disarmed.
- Handles short ALSA writes by restoring DSP state then advancing only by the accepted frames, without changing return values.
- Can be disarmed without restarting ALSA in mock tests.

**This is a code-level prototype, not a field-ready injection mechanism.** In particular, the negotiated format and whether Cinemo uses exactly these exported write functions remain assumptions for testing. Potential CarPlay audio mixing, phone calls, notifications, mmap modes, and service stability are unverified. No MGU build artifact or installer is supplied.

## Snapshot bridge (roadmap step 3, implemented offline)

The interposer now follows the settings of the existing Node DSP service without any IPC on the audio path:

```
Equalizer app --control.sock--> mgu-equalizer-dsp 0.2.3
                                  | atomic write (tmp + fsync + rename)
                                  v
                    /run/mgu-equalizer-dsp/carplay.snapshot   (204 B, v1, CRC-32)
                                  | bridge thread / poll (non-realtime: open, read, validate)
                                  v
                    wait-free triple buffer (one atomic exchange per side)
                                  | consumed at the start of a target write
                                  v
                    audio thread: 25 ms crossfade into the new filter bank
```

- **Format**: `native/equalizer-dsp/snapshot.js` and `eq_snapshot.c` implement the same layout. CI writes fixtures from Node and checks that the C encoder produces byte-identical files and that the parser rejects corrupt, truncated, unknown-flag, out-of-range and symlinked files.
- **Audio thread**: no I/O, no allocation and no blocking lock. It never touches the bridge lock; it only exchanges the triple-buffer index and, on a change, rebuilds seven biquads and warms them with the stored history. The native path has not been timed on the MGU CPU. The callback still includes the original ALSA write and the bound applies only to DSP block size, not to driver scheduling.
- **Behaviour**: valid + enabled arms with a crossfade from exact bypass or reconfigures; valid + disabled (app Bypass) fades out and then disarms to bit-exact pass-through; a missing or corrupt file behaves like disabled. **Deleting the snapshot is therefore a rollback lever.** A reopened or renegotiated CarPlay stream inherits the newest configuration.
- **Bridge stop** publishes bypass and the next callback finishes the transition to pass-through.
- **Manual gate**: the bridge thread starts only through `mgu_cp_live_bridge_start()` or when the host process has `MGU_CP_LIVE_SNAPSHOT=<path>` set while opening the exact target PCM. Nothing in the repository sets this variable or loads the library.
- **Evidence**: `test_carplay_bridge.c` covers the cases above plus a concurrent producer/audio stress test, which CI also runs under ThreadSanitizer.

## Runtime format probe (read-only, for step 1)

`carplay_format_probe.c` is a separate pass-through `LD_PRELOAD` library. It does not change PCM data or return values and never reads samples. Per PCM handle it logs name, playback/capture, negotiated format, channels, rate, access, period and buffer size, call counts and frames of `snd_pcm_writei` / `snd_pcm_mmap_writei`, frames per call, short writes, errors, writer threads and the largest gap between writes.

- Write path: fixed 16-slot pointer scan, vDSO clock and relaxed atomics only. A signal-blocked logger thread writes once per second (stats every 10 s) to `MGU_CP_PROBE_LOG` (default `/tmp/mgu-cp-probe.<pid>.log`), capped at 512 KiB.
- glibc: link against the stubs in `mgu_abi/` so `dlsym` binds to `libdl.so.2` and `pthread_*` to `libpthread.so.0`, as on the MGU's glibc 2.27; `mgu_abi/check_mgu_abi.py` (also in CI) rejects anything else. Before touching `carplay.service`, preflight on the car with `LD_BIND_NOW=1 LD_PRELOAD=<lib> /bin/ls /`.
- Use in the car only by a temporary systemd drop-in for `carplay.service` that keeps `libschedconfig.so.1` and Waze's `libwocpatch.so` in `LD_PRELOAD`, with a CarPlay restart and an agreed rollback. Not shipped by the Store.

```sh
sh mgu_abi/build.sh build/mgu_abi
cc -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared -o build/libmgu_cp_probe.so carplay_format_probe.c \
  -Wl,--no-as-needed build/mgu_abi/libdl.so.2 build/mgu_abi/libpthread.so.0 build/mgu_abi/libm.so.6
python3 mgu_abi/check_mgu_abi.py build/libmgu_cp_probe.so
cc -std=c11 -O2 -Wall -Wextra -Werror -o build/test_cp_probe test_carplay_format_probe.c \
  -Lbuild -lfakealsa_live -lmgu_cp_probe -Wl,-rpath,'$ORIGIN'
LD_PRELOAD=./build/libmgu_cp_probe.so ./build/test_cp_probe build/probe.log
```

### In-car measurement 2026-12-05 (probe v1, G21, wireless CarPlay)

Third attempt with the ABI-fixed probe: preflight clean, SIGKILL restart path, no head unit restart, clean rollback. Music, navigation prompt, Siri and a call were played; log kept on the car at `/var/opt/mgu-cp-probe/probe-20261205.log`.

| PCM (all `smartx:`) | Direction | Use (observed) | Frames per `writei` | Derived rate |
|---|---|---|---|---|
| `CarPlayMain_CF_48_STEREO` | playback | music / main audio | 1024 | 48 kHz (469 calls per 10 s = 48.0 k frames/s) |
| `CarPlayAlternate_CF_24_MONO` | playback | prompts / Siri over music | 256 | 24 kHz by name |
| `CarPlayMain_Mono_CF_24_MONO` | playback | call / Siri downlink | 256 | 24 kHz by name |
| `CarPlaySink_CF_24_MONO` | capture | microphone | (reads, not counted) | 24 kHz by name |

- Access: only `snd_pcm_writei` (RW interleaved); `snd_pcm_mmap_writei` never called. No short writes, no errors.
- One writer thread per handle (`foreign_tid_writes=0`); a new thread per open. Largest gap between music writes 38 ms (period 21.3 ms).
- The music PCM is reopened on every source change; the interposer already re-arms on open.
- **Bug found:** all hw_params getters reported failure. alsa-lib exports them as old `ALSA_0.9` (returns the value) and new `ALSA_0.9.0rc4`; on glibc 2.27 a plain `dlsym(RTLD_NEXT, …)` returned the old ABI. The live filter had the same lookup and would therefore never have armed (fail-safe bypass). Fixed: getters are resolved with `dlvsym(…, "ALSA_0.9.0rc4")` in the probe (v2, also logs `getter_rc`), the live filter and `alsa_route_probe.c`; CI rejects unversioned lookups.
- **Probe v2 (same day, `dlvsym` getters, `getter_rc=0`):** `CarPlayMain_CF_48_STEREO` negotiates `format=2` (S16_LE), 2 channels, 48000 Hz, `access=3` (RW_INTERLEAVED), period 1024, buffer 3072 frames. `CarPlayAlternate_CF_24_MONO`: S16_LE, 1 channel, 24000 Hz, RW_INTERLEAVED, period 256, buffer 1024. This matches exactly what the live filter arms on (48 kHz S16LE stereo RW); the getter fix is confirmed in the car. Log: `/var/opt/mgu-cp-probe/probe-v2-20261205.log`.

### CPU cost on the MGU 2026-12-05

`bench_eq_dsp.c` (built as a preload object, run inside `/bin/true`, CarPlay untouched) on the Intel Atom A3960 at load ~9 on 4 cores, two runs of 3000 blocks of 1024 frames S16LE stereo 48 kHz (one music `writei`, 21.33 ms of audio):

| Case | avg | p50 | p99 | max | avg / max share of a 21.33 ms period |
|---|---|---|---|---|---|
| Bypass bank | 0.20–0.23 ms | 0.17 ms | 0.6–1.1 ms | 2.6–4.4 ms | 1.0 % / 12–21 % |
| 7 bands active | 0.40 ms | 0.35 ms | 1.1–1.2 ms | 2.8–3.1 ms | 1.9 % / 13–14 % |
| Reconfigure + first crossfade block | 1.07–1.08 ms | 0.98 ms | 2.7–3.3 ms | 3.4 ms | 5.0 % / 16 % |

About 8–9× slower than the development PC. The averages leave a wide margin; the maxima are most likely preemption on the busy head unit (the benchmark runs at normal priority, CarPlay's audio thread uses `libschedconfig`/RT limits), and even 3.4 ms is small against the 64 ms (3072-frame) ALSA buffer CarPlay negotiates. The bypass path is not free (~0.2 ms): it still converts and clamps every sample; a pure pass-through when disarmed costs nothing because the interposer then calls the real `writei` directly.

### Shipped with DSP 0.3.0 / Equalizer 0.4.0 (2026-12-05)

After the successful live test the filter ships as `native/equalizer-dsp/libmgu_cp_live.so`:
- `build_carplay_filter.sh` builds it with `-Os` against the `mgu_abi/` stubs, and `libmgu_cp_live.sources` pins the source hashes;
- the root service switches it on and off through `native/equalizer-dsp/carplay.js`. The steps are the same as in the manual test: preflight, runtime drop-in with `SuccessExitStatus=SIGKILL`, SIGKILL + start, a mapped check and automatic rollback;
- it uses a permanent drop-in in `/etc/systemd/system/carplay.service.d/60-mgu-equalizer.conf`, inert without the `/run` env file. `/` is read-only (`EROFS` on the first in-car attempt), so the MGU Store installs it from `component.json` `"dropins"`, as mgu-deploy does for Waze and the boot step `mgu-equalizer-carplay-boot.service` (`Before=carplay.service`, `After=waze-on-cluster-boot.service`). The boot step writes the env file before CarPlay starts, exactly like Waze on Cluster's `waze-on-cluster-boot.service`, so CarPlay never restarts at boot. It is guarded by the boot counter, a boot-time preflight and crash detection.

The switch is the **CarPlay** tab of the Equalizer app (parked, confirmed twice). Changes from the tested build:
- up to 16 bands, 15 by default on the 2/3-octave grid;
- low/high shelf filters;
- snapshot layout 2 (556 bytes); layout 1 is still read, and the filter installed on 05.12.2026 ignores layout 2, so it passes audio through;
- auto headroom from the real curve maximum instead of the sum of gains.

Expected CPU cost: on the development PC, 15 bands take 1.25× the 7-band time per block (bench: 105 µs vs 85 µs). In the car that is about 0.5 ms average per 1024-frame block (2.3 % of a period). A reconfiguration still warms the new filters with 2048 frames and costs about 3 ms once, against a 64 ms ALSA buffer. The auto-headroom evaluation computes coefficients and trig values once per change. Still to be measured in the car.

### First live CarPlay EQ test 2026-12-05 (G21, wireless CarPlay, parked)

Live filter (`-Os`, built against `mgu_abi/` stubs, sha256 `bc3f4cc0…061f`, 26288 bytes) preloaded behind Waze on Cluster 0.14.29 (`LD_PRELOAD=libschedconfig.so.1 libwocpatch.so libmgu_cp_live.so`) through the runtime drop-in `/run/systemd/system/carplay.service.d/60-mgu-cp-probe.conf` with `MGU_CP_LIVE_SNAPSHOT=/run/mgu-equalizer-pub/carplay.snapshot` and `MGU_CP_LIVE_STATUS=/tmp/mgu-cp-live.status`. Restart via `cp-restart.sh` (SIGKILL + start), no reboot, no `OnFailure`; Waze's patch stayed loaded.

Test in the Equalizer app: 100 Hz +6.5 dB, Q 1.0, headroom auto −6.5 dB; switched between *Bypass ein* and *DSP ein* (each with *DSP übernehmen*) while playing music from the phone over CarPlay.

- **By ear:** Bypass unchanged. DSP on: music overall quieter, bass at the same level, exactly what +6.5 dB at 100 Hz with −6.5 dB headroom should do. No crackling, no dropouts, switching was smooth.
- **Status file** at the end (final state Bypass):

```
armed=0 negotiated=1 rate=48000 applied_valid=1 applied_revision=4
write_calls=5995 processed_frames=1123328 bypassed_frames=5015552 unsupported=0 partial_writes=0
dsp_blocks=1097 dsp_avg_us=387.7 dsp_max_us=761.4
bridge_polls=644 publishes=3 applies=3 rejects=0 last_error=0
```

  About 23 s of music were filtered and 104 s passed through. The 48 kHz S16LE stereo negotiation was recognised, there were no unsupported formats, no partial writes and no rejected snapshots, and all 3 settings changes from the app were applied. DSP time inside CarPlay was 0.39 ms on average (1.8 % of a 21.33 ms period) and 0.76 ms at most (3.6 %). That is lower than the benchmark maxima, because it runs in CarPlay's own audio thread.
- **Rollback:** `rollback.sh` removed the drop-in and env file and restarted CarPlay via SIGKILL + start. CarPlay came back `active` with the original `LD_PRELOAD` (schedconfig + Waze only), and `DropInPaths` shows just `50-waze-on-cluster.conf`.

Result: the CarPlay bridge works end to end in the car (app → DSP service → public snapshot → bridge thread → audio thread). Still open before a Store component: a longer drive test (phone calls, Siri and navigation prompts on the other PCMs must stay untouched), 44.1 kHz sources, and a persistent, default-off enable gate instead of the manual `/run` drop-in.

### Field note 2026-12-01, second attempt: glibc symbol binding

The SIGKILL + `systemctl start` path worked (no `OnFailure`), but the new carplay process died at startup: `relocation error: libmgu_cp_probe.so: symbol dlsym version GLIBC_2.2.5 not defined in file libc.so.6 with link time reference`. The `.symver` pins fixed the version but not the file: linked on glibc 2.39, `dlsym`/`pthread_*` are recorded against `libc.so.6`, while glibc 2.27 has them in `libdl.so.2`/`libpthread.so.0`. The unit failed with `exit-code`, `mediaddpserver` was killed, and the MGU restarted again. Waze on Cluster's recovery counted two patched crashes and turned its in-memory CarPlay patch off (its *Patch* button applies it again). Fixed with the `mgu_abi/` link stubs and checker; the live filter had the same problem plus `fstat@GLIBC_2.33` and `pow@GLIBC_2.29` and is fixed too.

### Field note 2026-12-01: never `systemctl restart carplay`

The first in-car probe attempt rebooted the head unit. Sequence from the crash journal kept by Waze on Cluster:

1. `systemctl restart carplay` sends SIGTERM. The **stock** process (probe not loaded) segfaulted while stopping (`AirPlayScreenRe` in `libvsomeip3-cfg.so.3.1.34`).
2. The unit failed with `signal`, so `OnFailure=mediaddpserver_kill.service` ran; `mediaddpserver` was killed with SIGQUIT and the crash handler restarted the MGU (restart record `carplay`, `core-dump`).
3. Independently, the probe was not loaded: `/var/opt/mgu-cp-probe` had been created with mode `0700`, so `cia_13002` could not open the library (`ld.so: ... cannot be preloaded ... ignored`).

Rules for the next attempt: restart CarPlay the way Waze's `patchd.js` does it, i.e. SIGKILL the main PID (Waze's drop-in sets `SuccessExitStatus=SIGKILL`, so `OnFailure` does not run), wait until it is reaped, then `systemctl start carplay`; the same for rollback. The probe directory and library must be `0755`. A runtime drop-in under `/run/systemd/system` disappears with the next boot, so a reboot is always a full rollback.

## Build and test on a development PC

```sh
cd experiments/carplay_alsa
mkdir -p build
cc -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared -o build/libfakealsa_live.so fake_alsa_live.c -lm
cc -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared -o build/libmgu_cp_live.so carplay_live_filter.c eq_dsp.c eq_snapshot.c -ldl -lm -pthread
cc -std=c11 -O2 -Wall -Wextra -Werror -o build/test_cp_live test_carplay_live.c -Lbuild -lfakealsa_live -lmgu_cp_live -lm -pthread -Wl,-rpath,'$ORIGIN'
cc -std=c11 -O2 -Wall -Wextra -Werror -o build/test_cp_bridge test_carplay_bridge.c -Lbuild -lfakealsa_live -lmgu_cp_live -lm -pthread -Wl,-rpath,'$ORIGIN'
cc -std=c11 -O2 -Wall -Wextra -Werror -o build/test_eq_snapshot test_eq_snapshot.c eq_snapshot.c eq_dsp.c -lm
LD_PRELOAD=./build/libmgu_cp_live.so ./build/test_cp_live
LD_PRELOAD=./build/libmgu_cp_live.so ./build/test_cp_bridge /tmp
mkdir -p build/fixtures && node ../../tests/equalizer_snapshot.test.js --fixture build/fixtures && ./build/test_eq_snapshot build/fixtures
```

The test verifies actual gain on 100-Hz stereo samples, exact-device isolation, default bypass, on-the-fly reconfiguration, short-write recovery, mode-specific RW/MMAP filtering, mismatch rejection, and fail-open on format mismatch, without BMW hardware.

## What must happen before real vehicle installation

1. **Runtime format probe** (`carplay_format_probe.c`, see below, not yet run in the car). G21 measurements of 2026-11-29: CarPlay uses `libasound` + the smartx plugin (no `/dev/snd` handles), Cinemo `DeviceSampleRate 0` (rate follows the source, hence 44.1 kHz support), `DevicePeriod 10` ms, `carplay` runs as `cia_13002` under `WatchdogSec=30`, Waze on Cluster already preloads `libwocpatch.so` via a drop-in. Still needed: verification on the actual HU of CarPlay audio PCM format (S16, S24 or other), 48-kHz frame rate, access mode (RW vs MMAP), thread/concurrency behavior, and source-name ownership. Observing a SHM pathname or ALSA symbols alone is insufficient.
2. Verify interception for the actual tested mode (including direct mmap_begin/commit paths if used) and verify latency, thread safety, partial writes, timeouts, and system stability in an isolated harness.
3. ~~Implement a bounded, versioned, realtime-safe snapshot bridge from the existing DSP control service to native EQ filters.~~ Done offline (see above). Still open: CPU cost on the MGU (Intel Atom A3960, 4 cores, x86_64). Read access: DSP 0.2.3 publishes a world-readable copy at `/run/mgu-equalizer-pub/carplay.snapshot`.
4. ~~Parked-only, reversible test with a manual enable gate~~ Done 2026-12-05 for music (see "First live CarPlay EQ test"). Still open: a longer test on the drive with calls, Siri and navigation prompts. Requirements: isolate alerts, phone and emergency channels. Include a documented rollback that restores unmodified CarPlay immediately on a fault.
5. ~~Optional Store component, disabled by default, isolated to CarPlay music~~ Done in DSP 0.3.0 (switch in the Equalizer app). Still open: first in-car run of the shipped switch, 15-band CPU measurement, a drive with calls/Siri/navigation and 44.1 kHz sources.

Equalizer 0.3.0 uses the separate `OapGenericMedia` MediaPlayer instance for local A/B files. The MediaPlayer contract provides file playback and transport controls. [Integration report](../../docs/equalizer-audio-integration.md)
