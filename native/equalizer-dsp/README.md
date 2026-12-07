# Equalizer PCM DSP 0.4.2

Gemeinsamer Hintergrunddienst für den Equalizer. Er filtert angeschlossene PCM-Audioquellen (Video Hub, Testmusik) und, wenn der Nutzer es in der Equalizer-App einschaltet, die **CarPlay-Musik**. Die Standardeinstellung ist Bypass, der CarPlay-EQ ist standardmäßig aus.

## Verarbeitung

- Bis zu 16 parametrische Biquad-Bänder nach dem [W3C Audio EQ Cookbook](https://www.w3.org/TR/audio-eq-cookbook/). Standard sind 15 Bänder im ISO-2/3-Oktav-Raster: 25, 40, 63, 100, 160, 250, 400, 630 Hz sowie 1, 1,6, 2,5, 4, 6,3, 10 und 16 kHz.
- Jedes Band ist frei einstellbar:
  - Frequenz 20–20.000 Hz; die App stellt sie in 1/12-Oktav-Schritten ein (R40-Normzahlen, 121 Stufen);
  - Gain −12 bis +12 dB;
  - Filtertyp Glocke (Peak), Low-Shelf oder High-Shelf;
  - Q 0,3–10 bei Glocken und 0,3–2 bei Shelves.
- Getrennter Filterzustand pro Kanal, Mono/Stereo, S16LE bei 44,1 / 48 / 88,2 / 96 kHz.
- Vorverstärkung −24 bis 0 dB. **Auto-Headroom** zieht seit 0.3.0 die höchste Anhebung der tatsächlichen Filterkurve ab, nicht mehr die Summe aller Gains. Ausgewertet werden 121 Frequenzen sowie jede Bandmitte. Zwei benachbarte +6-dB-Bänder kosten so z. B. etwa 9 dB statt 12 dB Lautstärke. Der C-Filter in CarPlay rechnet identisch (Test `curve.headroom`).
- Ausgangssättigung verhindert Integer-Überlauf. Begrenzte Samples werden als `clippedSamples` gezählt.
- Filterwechsel übernehmen den jüngsten realen Eingang als Vorlauf und überblenden 25 ms lang.
- Die Konfiguration wird atomar gespeichert. Revisionen verhindern das Überschreiben zwischenzeitlicher Änderungen anderer Clients.
- **Übernahme aus 0.2.x:** Gespeicherte 7-Band-Einstellungen wandern beim Start auf das 15-Band-Raster. Jedes alte Band behält Frequenz, Gain und Q und ersetzt das nächstgelegene Standardband, daher klingt es gleich.

## Anbindung

Die Unit läuft unter Root mit Gruppe `12202` (OAP-App-Gruppe). Es gibt nur lokale Unix-Sockets in `/run/mgu-equalizer-dsp`, keinen HTTP-Server und keinen Netzwerksocket:

| Socket | Protokoll |
| --- | --- |
| `control.sock` | Eine JSON-Zeile, Antwort `{ok,data}` bzw. `{ok:false,error}`. Operationen: `status`; `set` mit vollständigem `config` und `expectedRevision`; `carplay` mit `action: status \| enable \| disable \| activate` |
| `mix.sock` | Motorsound von Active Sound (seit 0.4.0): JSON-Zeile `{protocol:1,format:"s16le",sampleRate:48000,channels:2,source,gain?}`, Antwort `{ok,protocol,capacity,rate}`. Danach je Block 4 Byte LE-Länge plus PCM, ohne Antwort. Es gibt nur einen Schreiber; ein neuer ersetzt den alten |
| `pcm.sock` | JSON-Zeile `{protocol:1,format:"s16le",sampleRate:44100,channels:2,source:"app-name"}`, dann JSON-Bestätigung. Danach je Block 4 Byte LE-Länge plus PCM-Daten; die Antwort kommt im selben Blockformat |

### Nativer Snapshot (Layout 2)

Nach dem Start und nach jedem `set` schreibt der Dienst die aktive Konfiguration atomar als `carplay.snapshot`:
- privat: `/run/mgu-equalizer-dsp`, Modus 0640;
- öffentlich lesbar: `/run/mgu-equalizer-pub`, Modus 0644. Diese Kopie braucht der CarPlay-Prozess (`cia_13002`), weil er nicht in Gruppe 12202 ist.

Format: Layout 2 mit 556 Byte. Es enthält Magic `MGEQSNP1`, Bandanzahl, je Band Frequenz/Gain/Q/Typ und CRC-32; Details stehen in `snapshot.js`. Layout 1 (204 Byte, 7 Glocken) wird weiterhin gelesen. Ein Filter von 0.2.x lehnt Layout 2 ab und reicht den Ton dann unverändert durch.

### Motor-Mix in die CarPlay-Musik (seit 0.4.0, `mix.js`, `mix_ring.c`)

- `mix.sock` schreibt den Strom von Active Sound in den Ring `/run/mgu-equalizer-pub/engine-mix.ring` (0644, 32768 Frames = 683 ms; bis 0.4.0 16384 Frames). Layout siehe `experiments/carplay_alsa/mix_ring.h`:
  - Magic `MGASDRG1`, Rate, Kanäle, Kapazität, Gain Q15;
  - Schreibposition A, Heartbeat (`CLOCK_MONOTONIC` ms), Schreibposition B;
  - ab Byte 4096 die Samples.
- Ein Neustart des Dienstes verwendet die Datei weiter (gleiche Inode), damit die Abbildung im CarPlay-Prozess gültig bleibt.
- Die Env-Datei für CarPlay enthält zusätzlich `MGU_CP_LIVE_MIX=<Ring>`. Der Bridge-Thread des Filters bildet den Ring nur lesend ab (`fstat` per Syscall wegen glibc 2.27). Der Audio-Thread liest 128 ms hinter der Schreibposition (bis 0.4.0: 64 ms, im Auto 13 % Lücken) und synchronisiert erst bei mehr als 3/4 Füllung neu, addiert nach dem EQ mit weichem Knie ab −2,5 dBFS (seit 0.4.2; vorher harte Sättigung, knisterte im Auto) und blendet über einen Block ein bzw. aus.
- Ein Ring ohne frischen Heartbeat (> 400 ms) oder mit Gain 0 bleibt stumm. Bei ausgeschaltetem EQ und stummem Ring wird bitgenau durchgereicht.
- Nur S16LE Stereo mit der Rate des Rings (48 kHz) wird gemischt. Telefon, Siri und Navi bleiben unberührt.
- Statusdatei: `mix_state` (0 kein Ring, 1 abgebildet, 2 mischt), `mix_frames`, `mix_resyncs`, `mix_underruns`.

### CarPlay-EQ (`carplay.js`)

Aufgebaut wie Waze on Cluster (im Auto am 05.12.2026 nachgesehen). Es gibt einen dauerhaften Drop-in für `carplay.service` und einen Startschritt vor CarPlay. CarPlay-Programmdateien bleiben unverändert. Eingeschaltet wird der CarPlay-EQ in der Equalizer-App im Tab **CarPlay**, nur im Stand und mit Bestätigung. Danach läuft im Dienst Folgendes ab:

1. **Ladetest:** `libmgu_cp_live.so` wird als CarPlay-Benutzer mit der exakten `LD_PRELOAD`-Liste in `/bin/ls` geladen (`LD_BIND_NOW=1`). Jede Ausgabe bricht ab.
2. **Dateien:**
   - `/run/mgu-equalizer-carplay/carplay.env` enthält `LD_PRELOAD` (die aktuelle Liste von CarPlay bzw. Waze on Cluster plus Filter), `MGU_CP_LIVE_SNAPSHOT` und `MGU_CP_LIVE_STATUS`;
   - der dauerhafte Drop-in `/etc/systemd/system/carplay.service.d/60-mgu-equalizer.conf` (`carplay-dropin.conf`) setzt `SuccessExitStatus=SIGKILL` und `EnvironmentFile=-…/carplay.env`. `/` ist auf der MGU schreibgeschützt: Den Drop-in legt der MGU Store (`mgu-deploy`, `"dropins"` in `component.json`) bei der Installation an und entfernt ihn bei der Deinstallation, wie bei Waze. Der Dienst schreibt nie nach `/etc`. Ohne die Datei in `/run` bewirkt der Drop-in nichts.
3. **Neustart wie bei Waze:** SIGKILL auf den Hauptprozess, warten, `systemctl start carplay`. Niemals `systemctl restart/stop carplay`: Stock-CarPlay kann beim Beenden abstürzen, und `OnFailure` startet dann die MGU neu (Feldnotiz 01.12.2026).
4. **Prüfung:** Ist die Bibliothek im neuen Prozess geladen? Sonst wird sofort zurückgebaut.

Weitere Regeln:
- **Bypass, Bänder und Profile** wirken ohne Neustart. Der Filter liest den Snapshot alle 250 ms und überblendet in 25 ms. Bei Bypass reicht er den Ton bitgenau durch.
- **Nach jedem Start, ohne CarPlay-Neustart:** `mgu-equalizer-carplay-boot.service` (`Before=carplay.service`, `After=waze-on-cluster-boot.service`) führt `carplay.js prepare` aus. Ist der CarPlay-EQ an und erlaubt es die Startsperre, folgt der Ladetest, dann wird die Env-Datei geschrieben. CarPlay startet direkt mit Filter. Ist er aus, wird eine alte Env-Datei entfernt. Der Schritt startet oder beendet nie etwas. Der DSP-Dienst startet CarPlay ebenfalls nie von selbst neu: Läuft CarPlay ohne Filter, bietet die App „Jetzt aktivieren“ an.
- **Waze:** Ändert Waze seine `LD_PRELOAD`-Liste, schreibt der Dienst seine Datei sofort nach (inotify und Abfrage alle 2 s). Ein späterer Waze-Neustart lädt so beide Bibliotheken.
- **Schutz:**
  - Stürzt CarPlay mit Filter ab (`Result` core-dump/signal/watchdog/…), schaltet sich der CarPlay-EQ sofort und dauerhaft aus, mit Grund in der App.
  - Jeder Start mit Filter zählt mit. Läuft CarPlay nach zwei Starts in Folge nicht mindestens 2 Minuten stabil mit Filter, lässt der Startschritt den Filter weg und schaltet ihn aus. Dasselbe gilt, wenn der Ladetest beim Start scheitert.
- **Status** (`status().carplay`): Schalter, Zustand, PID, Grund sowie die Statusdatei des Filters aus `/proc/<pid>/root/tmp/mgu-cp-live.status`. Sie enthält Rate, gefilterte und durchgereichte Frames, Rechenzeit je Block und übernommene bzw. abgelehnte Snapshots.

Nur die Musik-PCM `smartx:CarPlayMain_CF_48_STEREO` wird gefiltert. Telefon, Siri, Navi-Ansagen und Mikrofon laufen über andere PCMs und bleiben unberührt. Radio, Bluetooth und andere BMW-Quellen sind nicht angebunden.

`libmgu_cp_live.so` wird mit `build_carplay_filter.sh` aus `experiments/carplay_alsa` gegen die glibc-2.27-Stubs gebaut und mit `check_mgu_abi.py` geprüft. `libmgu_cp_live.sources` hält die Quell-Hashes fest; CI und `tests/equalizer_store.test.py` lehnen ein veraltetes Binary ab.

Der Client in `kit/runtime/dsp-client.js` stellt `request()`, den Stream-Transform `PcmFilter` und dieselbe EQ-Mathematik für die App bereit (Kurve, Headroom, Raster). Fehlt der Dienst, gibt `PcmFilter` den Originalblock genau einmal aus und leitet danach unverändert weiter.

## Fahrzeugdiagnose für weitere Quellen

```sh
node /var/opt/mgu-equalizer-dsp/current/probe.js
```

Listet Audio-Gerätenamen, relevante Prozesse, ALSA-Konfigurationen und Audiobibliotheken auf. Das Programm liest nur.

## Prüfungen

```sh
node tests/equalizer_dsp.test.js          # 15 Bänder, Shelves, Headroom, Übernahme 0.2.x, Sockets
node tests/equalizer_snapshot.test.js     # Layout 2, Layout 1 lesbar
node tests/equalizer_carplay.test.js      # CarPlay-Schalter gegen simuliertes systemd/CarPlay
node tests/equalizer_mix.test.js          # Motor-Mix: Ring-Layout, mix.sock, Env-Eintrag
node tests/equalizer_client_math.test.js  # App und Dienst rechnen identisch
node tests/equalizer_video_pipe.test.js
node tests/equalizer_node8_smoke.js
sh native/equalizer-dsp/build_carplay_filter.sh   # Filter neu bauen
```

Die C-Seite (Filter, Snapshot, Fake-ALSA, ThreadSanitizer) prüft `.github/workflows/carplay_pcm_prototype.yml`. Messungen im Auto: [CARPLAY_LIVE_DSP.md](../../experiments/carplay_alsa/CARPLAY_LIVE_DSP.md).
