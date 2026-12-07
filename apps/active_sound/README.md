# Active Sound 0.6.5 — MGU / iDrive 7

Active Sound Design für die MGU: Die echte Motordrehzahl und das Motormoment steuern einen virtuellen Motor. 21 synthetisierte Motorklänge, jeder einzeln einstellbar, alle eigene Synthese (keine Aufnahmen, keine Samples, keine Markennamen).

| Gruppe | Motoren |
| --- | --- |
| Sport | Inline-6 Turbo (Standard), V8 Biturbo, Inline-4 Turbo, Inline-5 Turbo |
| Race | V8 Flat-Plane, V10 Racing, Flat-6 NA, Twin Rotor, Formula V6 Hybrid |
| Classic / Luxury | V8 Muscle (Kompressor), Flat-4 Rumble, V-Twin, V12 GT |
| Diesel | Diesel Inline-4, Diesel Inline-6, Diesel V6 Biturbo, Diesel V8 Biturbo, Straight-Pipe Diesel (Pickup-V8), Big Rig Diesel (Lkw-R6 mit Motorbremse) |
| Electric | EV Pulse (folgt der Geschwindigkeit), Jet Turbine |

## Wie der Klang entsteht

- **Zündimpuls-Synthese** (`synth.js`): Eine Kurbelwellenphase läuft mit der virtuellen Drehzahl; jeder Zündzeitpunkt (eigene Zündabstände, z. B. ungleich bei Flat-4 und V-Twin) stößt den Auspuff seiner Zylinderbank an.
- **Auspuffmodell (ab 0.3.0)**: je Bank ein Rohr als Laufzeitglied mit gedämpfter, invertierter Reflexion am offenen Ende (Länge je Motor 1,6–4,8 m), danach Resonatoren. Die Abgastemperatur steigt unter Last über Sekunden und kühlt im Schub ab; heißeres Gas verschiebt die Rohrresonanzen nach oben. V- und Boxermotoren haben zwei Bänke in Stereo, der Crossplane-V8 mit der Bankfolge L R L L R L R R (das Blubbern). Jeder Zylinder zündet minimal früher/später und klingt etwas heller/dumpfer; dazu leises Ventiltrieb-Ticken. Dazu Motorordnungen, Ansauggeräusch, Turbo (Spool, Pfeifen, Schubumluft), Kompressor-/E-Motor-Heulen, Diesel-Nageln, Schubknallen und Drehzahlbegrenzer. Pegel je Profil automatisch angeglichen, weicher Begrenzer, nie über 0,95 Vollaussteuerung.
- **Mapping** (`mapping.js`): reale Drehzahl Leerlauf…Abregeldrehzahl → Leerlauf…Redline des Profils (Einstellung „Real redline“, Standard 5000 für den 318d). Last = Moment (`FES.statusActualValueTorque2`) / „Max torque“ (Standard 400 Nm), sonst aus der Längsbeschleunigung.
- **Stille-Regeln**: Motor aus (auch Auto-Start-Stopp) oder keine frische Drehzahl seit 5 s → Ausblenden. Demo-Daten (Auto antwortet nicht) bleiben stumm, außer Einstellung „Demo data“ = „On, with sound“.

## Einstellungen pro Motor (ab 0.2.0)

Seite **Tune** im Auto und Bereich **TUNE** auf dem Handy, je Regler 0–200 % in 25-%-Schritten (100 % = wie entworfen), gespeichert pro Motor in `active-sound.json`. Über 100 % wird eine fehlende Eigenschaft ergänzt (z. B. Pops beim Diesel, Turbo beim Sauger-V8), 0 % schaltet sie ab.

| Regler | Wirkung |
| --- | --- |
| Pops & crackle | Knistern im Schiebebetrieb (Gas weg über Leerlauf) |
| Exhaust resonance | Klingen und Dröhnen des Auspuffrohrs (Reflexion 0–100 %) |
| Bangs | Einzelne Fehlzündungs-Knaller beim Gaswegnehmen/Schalten, im Schub und am Begrenzer |
| Exhaust bass | Tiefe und Druck des Auspuffs |
| Rasp | Rauheit und Helligkeit |
| Idle lope | Unrunder Leerlauf |
| Intake roar | Ansauggeräusch unter Last |
| Turbo whistle / Blow-off | Turbopfeifen / Schubumluftventil |
| Whine | Kompressor- bzw. E-Motor-Heulen |
| Diesel clatter | Einspritznageln |
| Engine brake | Nur Diesel: Motorbremse („Jake Brake“), bellendes Stakkato im Schub |

Elektro und Turbine haben nur Bass, Rasp und Whine. Pops, Bangs und Motorbremse laufen über einen eigenen, helleren Signalweg, damit sie bei geschlossener Drosselklappe nicht im gedämpften Kabinenklang untergehen. Die Pegelangleichung der Profile bezieht sich auf den Werkszustand, Einstellungen werden also nicht wieder herausgerechnet. „Engines“ markiert eingestellte Motoren mit TUNED; „Reset sound“ setzt den aktuellen Motor zurück.

## 0.6.5: Weiche Lastwechsel, kein Knistern beim Mischen (mit Equalizer PCM DSP 0.4.2)

Rückmeldung aus dem G21 (07.12.): Das tiefe Dröhnen aus dem Subwoofer passt und muss nicht tiefer werden. Beim Wechsel zwischen Gas und Schub klang es aber hart umgeschaltet, und zwischendurch knisterte es.
- **Lastwechsel:** Pegel, Dunkelheit und Motorordnungen des Characters „Subtle“ folgen der Last jetzt langsamer, mit 0,25 s beim Gasgeben und 0,45 s beim Gaswegnehmen (vorher 0,05 und 0,12 s). Ein Lastwechsel schwillt so innerhalb einer halben Sekunde an oder ab, statt abzureißen. Das Auslösen von Pops und Bangs reagiert weiter sofort.
- **Knistern:** CarPlay-Musik reicht bis fast an die Vollaussteuerung. Kam der Motor dazu, schnitt der Filter die Spitzen hart ab, und das knisterte. Ab DSP 0.4.2 biegt der Filter die Summe ab −2,5 dBFS weich ab. Außerdem helfen die geringeren Lücken aus 0.6.2/0.4.1, beides wirkt erst nach einem Neustart der MGU.
- Das Pfeifen beim Gaswegnehmen kam von den Schub-Pops, die bis 0.6.3 bis 650 Hz reichten. Seit 0.6.4 liegen sie unter 130 Hz.

## 0.6.4: Tiefere Fehlzündungen im Character „Subtle“

Rückmeldung aus dem G21 (07.12.): Diesel und V8 Muscle klingen gut. Das Blubbern der Fehlzündungen (Pops und Bangs) ist aber zu hoch und hörbar vorn aus dem Armaturenbrett. In „Subtle“ laufen Pops und Bangs jetzt durch einen Tiefpass bei 130 Hz mit 24 dB/Oktave statt bei 650 Hz. Unterhalb von 150 Hz bleiben sie etwa gleich stark. So bekommt sie vor allem der Subwoofer, und man kann sie kaum noch orten. Das Bellen der Motorbremse bei den Diesel-Lkw bleibt wie bisher (650 Hz). „Detailed“ ist unverändert.

## 0.6.2: Lücken im CarPlay-Mix (mit Equalizer PCM DSP 0.4.1)

Messung im G21 (07.12., 0.6.0 mit DSP 0.4.0) über die Bridge:
- Der Filter war im CarPlay-Prozess geladen und mischte (`mix_state=2`, 287 s).
- 1755 Lücken in 13449 Blöcken (13 %) und 34 Neusynchronisierungen.
- Pegel im Ring: −32,8 dBFS RMS (V8, Subtle, Leerlauf, +0 dB).

Ursache der Lücken: Der Filter las nur 64 ms hinter dem Schreiber. CarPlay schreibt bis zu 64 ms voraus, und die Node-Ereignisschleife der App hakt auf der MGU ab und zu. Beides passte nicht in den Abstand. DSP 0.4.1 liest 128 ms dahinter, der Ring fasst 683 ms, neu synchronisiert wird erst bei mehr als 3/4 Füllung. Die Statuszeile zeigt jetzt auch die Lücken. Nach dem Store-Update muss die MGU einmal neu starten (oder in der Equalizer-App „Jetzt aktivieren“), damit CarPlay den neuen Filter lädt.

## 0.6.1: Pegel des CarPlay-Mix

Erster Test im G21 (07.12.): Der Filter mischte (über 133 s), zu hören war aber nichts. Der Character „Subtle“ liegt im Leerlauf bei etwa −37 dBFS und bei 2000 U/min unter halber Last bei etwa −24 dBFS. CarPlay-Musik liegt um −14 dBFS und überdeckt das vollständig. Neue Einstellung unter Setup: **CarPlay mix level** mit 0, +6, +12, +18 oder +24 dB, Standard +12 dB. Ab −2 dBFS greift ein weiches Knie statt hartem Übersteuern. Der Mix sitzt vor der Lautstärkeregelung des Autos: Der Motor folgt dem Lautstärkeregler wie die Musik, die Einstellung bestimmt nur das Verhältnis zur Musik. Die Zeile „Head unit test“ (PCM-Route) ist dafür entfallen.

## 0.6.0: Motorsound in der CarPlay-Musik (Ausgabe „Head unit via CarPlay“)

Aus den Fahrzeugtests 0.5.x: Die BMW-App-Kanäle spielen zwar, das Auto schaltet sie aber stumm, sobald CarPlay Ton sendet. Außerdem nimmt der BMW-Player nur fertige Dateien an, keinen Live-Strom. Der CarPlay-Filter der Equalizer-App (`libmgu_cp_live.so`) sitzt genau dort, wo CarPlay die Musik schreibt (`smartx:CarPlayMain_CF_48_STEREO`, S16LE 48 kHz Stereo). Ab Equalizer PCM DSP 0.4.0 mischt er dort einen zweiten Strom dazu:

1. Active Sound rendert den Motor live (48 kHz Stereo, Character „Subtle“ als Standard) und schickt ihn uhrgetaktet mit 60 ms Vorlauf über `/run/mgu-equalizer-dsp/mix.sock` an den DSP-Dienst (`carplay_mix.js`).
2. Der Dienst schreibt die Blöcke in einen Ringpuffer in tmpfs: `/run/mgu-equalizer-pub/engine-mix.ring`, 341 ms, für den CarPlay-Prozess lesbar (`native/equalizer-dsp/mix.js`).
3. Der Filter im CarPlay-Prozess bildet den Ring nur lesend ab, liest 64 ms hinter der Schreibposition und addiert ihn zu jedem Musikblock, mit Sättigung und Einblendung (`experiments/carplay_alsa/mix_ring.c`). Der EQ wirkt nur auf die Musik. Ist er aus, bleibt die Musik bitgenau, solange kein Motor läuft. Kommen 400 ms lang keine Daten, blendet der Filter den Motor innerhalb eines Blocks aus.

Voraussetzungen und Grenzen:
- Equalizer PCM DSP 0.4.0 (kommt per Store-Abhängigkeit mit) und in der Equalizer-App im Tab CarPlay der Schalter **an**. Die EQ-Bänder dürfen flach bleiben.
- Nach dem Update einmal die MGU neu starten oder in der Equalizer-App „Jetzt aktivieren“ wählen. Erst dann lädt CarPlay den neuen Filter.
- Zu hören ist der Motor nur, während CarPlay Musik abspielt. Ohne Musik schreibt CarPlay nichts, in das gemischt werden könnte.
- Siri, Telefon und Navi-Ansagen laufen über andere PCMs und bleiben unberührt.
- Die Statuszeile „Head unit (CarPlay mix)“ zeigt, ob der Filter mischt (`mix_state=2`) und wie viele Sekunden schon gemischt wurden.

## 0.5.6: Interrupt-Kanal (Test)

Fahrzeugtest mit 0.5.5: `playFile` und **danach** die eigene Verbindung `OAPGenericOverlay` → `MediaSink_Front` spielt den MP3-Clip hörbar ab (Uhr läuft, `PLAYER_STATE_PLAY`). Das gilt aber nur, solange CarPlay keinen Ton sendet. Läuft CarPlay-Musik, bleibt der Overlay-Kanal stumm, obwohl die Verbindung als `CS_CONNECTED` gemeldet wird. Die Schnittstelle für Apps kann die Klangeigenschaften einer Quelle nicht ändern. 0.5.6 bietet deshalb zusätzlich die Ausgabe **Head unit interrupt (test)**: derselbe Ablauf über die Player-Instanz `OapGenericInterrupt` und die Quelle `OAPGenericInterrupt` (id 1047, BMW-Ansagekanal). Der Bericht landet in `active-sound-interrupt-report.json`.

## 0.5.5: Verbindung erst nach dem Laden (Test)

Fahrzeugtest mit 0.5.4: Ohne eigene Verbindung nimmt der Player das MP3 an und meldet keinen Fehler. Schon nach 0,5 s steht die Uhr aber am Clip-Ende (6060 ms, `PLAYER_STATE_STOP`). Die Overlay-Quelle ist dabei mit keinem Ausgang verbunden, der Clip läuft also ohne Tonweg durch. 0.5.4 hatte das fälschlich als Wiedergabe gewertet und den Test alle 15 s wiederholt. 0.5.5 verbindet `OAPGenericOverlay` erst **direkt nach** `playFile` mit dem Front-Ausgang (`+late`). Als Wiedergabe gilt nur noch eine Uhr, die zwischen zwei Messungen weiterläuft und noch nicht am Ende steht. Ein Testclip wird nicht mehr automatisch wiederholt (5 min Pause).

## 0.5.4: Overlay ohne eigene Verbindung (Test)

Fahrzeugtest mit 0.5.3: Der **erste** `playFile` nach der eigenen AudioManager-Verbindung endet immer mit `ITEM_UNPLAYABLE`, egal ob HTTP, Pipe oder WAV. Alle späteren Versuche (WAV 44,1 kHz, MP3, AAC) bleiben trotz PLAY auf `PLAYER_STATE_STOP`. `playerCapabilities` meldet Play/Stop/Sprung als verfügbar. Die Overlay-Quelle (`OapGenericOverlay`, id 1048, MediaEngine4, `CF_TS_MEDIA_OVERLAY`) gehört zur BMW-Media-App (`mediaapp`, Benutzer 4100). 0.5.4 spielt deshalb zuerst MP3 und AAC **ohne** eigene Verbindung, damit die Media-App die Quelle selbst schaltet. Erst danach folgen MP3 und WAV mit eigener Verbindung (`+link`). Der Bericht hält je Versuch die Verbindungen der Overlay-Quelle und des Front-Ausgangs vor und nach dem Abspielen fest.

## 0.5.3: Formattest auf dem Overlay-Player (Test)

Fahrzeugtest mit 0.5.2 (G21): Die Named Pipe meldet `ITEM_UNPLAYABLE`. Die WAV-Datei (48 kHz) in `/tmp` ist für die Media-Engine lesbar (Benutzer `ent_meng`, gleicher Mount-Namespace). Sie und die Datei-URI werden per `playFile` angenommen, die Abspielzeit bleibt aber bei 0. Der App-Datenordner ist für die Media-Engine nicht lesbar. 0.5.3 spielt nacheinander laute, sechs Sekunden lange Testclips ab: WAV mit 48 kHz und 44,1 kHz (gerendert) sowie MP3 und AAC (`overlay_clips.js`, mit ffmpeg erzeugt). Läuft die Uhr nach einer Sekunde nicht, drückt die App einmal PLAY. `playerState` (auch als Ereignis) und `playerCapabilities` werden im Bericht festgehalten. Ein Neustart wartet, bis die vorige Overlay-Verbindung getrennt ist.

## 0.5.2: Wiedergabenachweis und lokale Eingänge (Test)

Beim Fahrzeugtest mit 0.5.1 rief der BMW-Player die HTTP-URL nicht ab. 0.5.2 versucht zuerst eine Named Pipe, dann lokale WAV-Testdateien (Pfad, Datei-URI und App-Datenordner), danach HTTP-Streams. Eine akzeptierte `playFile`-Antwort allein gilt nicht als Wiedergabenachweis: Der Player muss Daten abrufen oder seine Abspielzeit muss fortschreiten. Eine abspielbare sechs Sekunden lange Testdatei ist kein Nachweis für Live-Motorsound. Die Versuche werden in `active-sound-overlay-report.json` protokolliert. Die Einstellungen werden Node-8-kompatibel atomar gespeichert. Die tatsächliche hörbare Overlay-Ausgabe auf der MGU ist weiterhin nicht bestätigt.

## 0.5.0: Headunit-Overlay über BMWs App-Audiokanal (historischer Stand)

Befund im G21 (Head unit test + MGU-Bridge, 29.11.2026):
- Verfügbar sind 32 von 60 AudioManager-Quellen. Die Frontlautsprecher hält **CarPlayMedia**, solange CarPlay verbunden ist. **CarLifeMedia** ist vorhanden, aber nicht verfügbar; ActiveSoundMedia/GameStationMedia gibt es nicht. Die übrigen verfügbaren Quellen sind Telefon, Klingeln, eCall, Navigation, Sprache, CarPlay-Hinweise und Touch-Feedback – für einen Dauerton tabu.
- Ebenfalls verfügbar: **OAPGenericMedia (1046), OAPGenericInterrupt (1047), OAPGenericOverlay (1048)** – die Audiokanäle für Store-Apps. Laut `/etc/mediaconfig/mediaapp_config_hu.xml` hängt `OapGenericOverlay` an *MediaEngine4* mit Verbindungsformat `CF_TS_MEDIA_OVERLAY`, also an BMWs Medien-Engine und nicht an einem rohen SmartX-Endpunkt; gedacht als Ton über der laufenden Quelle.
- Einziger Eingang ist der BMW-Player `de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer` (Instanz `OapGenericOverlay`): `playFile`, Playlisten, Tasten, Position, Geschwindigkeit – keine Methode für rohes PCM (Schnittstelle in `/usr/lib/oap-mainapp/src-gen/…MediaPlayer.json`).

Daher **Sound output → „Head unit overlay (test)“** (`overlay.js`): Die App stellt den Live-Motorsound als endlosen WAV-Stream (48 kHz, Stereo, an der Uhr getaktet, 80 ms Vorlauf) auf `http://127.0.0.1:18886/engine-<token>.wav` bereit, verbindet `OAPGenericOverlay` mit `MediaSink_Front` (CarPlay bleibt verbunden) und gibt dem Player die Adresse per `playFile`. Lehnt der Player eine URL ab, folgt eine Named Pipe in `/tmp`. Abbruch, wenn die Overlay-Quelle schon belegt ist; beim Stoppen STOP an den Player und nur die eigene Verbindung trennen. Die Sound-Seite zeigt, wie viele Sekunden der Player gelesen hat und seine Abspielposition.

Offen am Auto: Nimmt der Player einen Stream an (URL oder Pipe)? Kommt der Ton über CarPlay-Musik hinweg hörbar? Wie groß ist die Verzögerung (die Medien-Engine puffert)? Wird die Musik abgesenkt?

## 0.4.1: Headunit-Diagnose lesbar

Im G21 meldete die Headunit-Ausgabe „No free BMW media source …“ (Text abgeschnitten). Jetzt nennt der Fehler je Kandidat *missing*, *unavailable* oder *busy*, und **Setup → Head unit test** zeigt das Ergebnis vollständig unter den Zeilen: Kandidaten, Belegung der Frontlautsprecher, alle verfügbaren und nicht verfügbaren BMW-Quellen. Die MGU-Bridge kann den Bericht im App-Datenordner nicht lesen (Agent-Allowlist: `/etc/cinemo`, `/etc/oap`, `/usr/lib/oap-mainapp`, `/var/log`).

## 0.4.0: dezenter Werks-ASD-Charakter und Headunit-Ausgabe

Rückmeldung aus dem Auto (Handy-Ausgabe über die BMW-Lautsprecher): zu präsent, zu hoch, man hört, dass es aus Lautsprechern kommt – gewünscht ist ein dumpfes, unterschwelliges Motorgeräusch im Hintergrund.

- **Character „Subtle (factory ASD)“, jetzt Standard**: fast nur die tiefen Motorordnungen plus der dumpfe Kern des Auspuffs, Tiefpass 24 dB/Okt. zwischen ~190 und ~500 Hz (wandert mit Last und Drehzahl), kein Zischen, mono. Im Leerlauf ~21 dB und beim Mitschwimmen ~13 dB unter Volllast; erst unter Last richtig da. Pops, Bangs und Motorbremse laufen gedämpft (650 Hz) daran vorbei, die Regler wirken also weiter. **„Detailed“** ist der bisherige volle Auspuffklang. Umschalten im Setup oder auf dem Handy, gespeichert im Auto.
- **Handy mischt mit Musik**: „Mix with music: ON“ (Standard) setzt die iOS-Audiositzung auf *ambient* – Spotify & Co. laufen weiter, der Motorsound liegt darunter; der Stummschalter des iPhones schaltet ihn dann aber stumm. OFF = *playback* (unterbricht andere Wiedergabe).
- **Headunit-Ausgabe** über das neue Werkzeug **Active Sound PCM Output** (`mgu-sound-pcm`, [README](../../native/sound-pcm/README.md)) und `hu_route.js`: AudioManager verbindet eine freie BMW-Medienquelle (Kandidaten `ActiveSoundMedia`, `GameStationMedia`, `CarLifeMedia`; per `hu-route.json` im App-Datenordner überschreibbar) mit `MediaSink_Front`, der Helfer schreibt live in deren SmartX-Endpunkt (`plug:smartx:<Quelle>_CF_48_STEREO`). Nur wenn die Frontlautsprecher frei sind: Spielt dort Musik, verweigert die App, statt sie zu ersetzen (dann das Handy nehmen). Getrennt wird nur die eigene, bestätigte Verbindung. Nichts wird als verfügbar gemeldet oder umgemappt.
- **Setup → Head unit test** (nur lesend): listet die BMW-Quellen, prüft die Kandidaten samt Endpunkt-Aushandlung und schreibt `active-sound-hu-report.json` in den App-Datenordner.
- **Offen am Auto**: Welche Quellen der G21 anbietet und ob eine davon frei und verfügbar ist (CarLifeMedia ist in Europa ungenutzt, wird aber evtl. als nicht verfügbar gemeldet); ob der SmartX-Endpunkt hörbar auf die Lautsprecher geht; Verhalten bei Navigationsansagen und Telefon.

## Erster Test im Auto (28.11.2026, G21, 0.3.1)

- Läuft: App startet, Drehzahl, Geschwindigkeit und **Motormoment** (`FES.statusActualValueTorque2`) kommen an (Leerlauf 890 rpm, 4 Nm).
- Headunit ohne `aplay`/`ffmpeg` bestätigt. Seit 0.3.2 gilt dann immer die Handy-Ausgabe, egal was unter „Sound output“ gespeichert ist.
- BMWs Tastenleiste lag über der Button-Zeile der Seite. Seit 0.3.2 blendet die App alle ihre Leistenbuttons aus (`ctx.hideButton`), weil die Seite sie selbst zeichnet.
- „Port helper mgu-sound-net not running“: Das Werkzeug **Active Sound Phone Port** war im Auto nicht aktiv. Im MGU Store prüfen, ob es installiert ist (sonst installieren); ist es installiert, die Headunit neu starten. Ohne den Helfer erreicht das Handy die Seite über das Auto-WLAN nicht.

## Klangbalance und Handy-Lautsprecher (0.3.1)

Bis 0.3.0 bestanden Leerlauf und Teillast fast nur aus dem tiefen Zündgrundton (Diesel-R6 bei 1000–2000 U/min: 83–97 % der Energie unter 100 Hz). Das klang wie ein elektrisches Summen; das Diesel-Nageln wurde vom Kabinenfilter abgeschnitten. Seit 0.3.1:
- Verbrennungsgeräusch je Zündung (breitbandig um 1,4 kHz), Nageln und Ventiltrieb laufen am Kabinenfilter vorbei; der Kabinenfilter geht nie unter ~1 kHz.
- Zündimpulse bleiben bei Teillast kräftiger, die glatten Motorordnungen wirken vor allem bei hoher Drehzahl, der Tiefbass-„Thump“ hängt an der Last.
- Leerlauf etwa 12–16 dB leiser als Volllast (vorher ~24 dB).
- Ergebnis Diesel-R6 bei 1000/2000 U/min: 58 % / 50 % unter 100 Hz, Rest in Mitten und Höhen.
- **Handy-Seite „Plays through“**: *Phone speaker* schneidet unter ~140 Hz ab (kleine Lautsprecher verzerren dort nur) und erzeugt die Obertöne des Zündtons, damit der tiefe Takt hörbar bleibt; *Car / headphones* gibt das volle Spektrum aus. Standard: Demo-Seite = Phone speaker, Auto-Seite = Car / headphones; die Wahl merkt sich der Browser.

## Demo ohne Auto: Fahrzeugmodell (ab 0.3.0)

`vehicle.js` simuliert für Handy-Demo und WAV-Export ein Auto: Drehmomentkurve (Diesel früh flach, Turbo mit Plateau, Sauger steigend), Turboloch, 6–12 Gänge mit Sport-Schaltlogik (Zugkraftunterbrechung beim Schalten → Knaller/Blow-off, Kickdown, im Schub Gang halten), anfahrende Kupplung, Trägheit, Luft- und Rollwiderstand, Motorbremse, Bremse, Begrenzer. Fahrzeugdaten je Motor (z. B. Lkw 18 t, 12 Gänge; V-Twin als Motorrad). Auf dem Handy: Gaspedal-Fläche (höher drücken = mehr Gas), Bremse, Auto-Fahrt. Im Auto wird das Modell nicht benutzt, dort kommen Drehzahl und Moment vom echten Motor.

## Wo der Ton herauskommt

1. **Handy (Standard)**: mischt mit laufender Musik (ab 0.4.0). Seite *Phone*, QR-Code scannen (Handy im Auto-WLAN), auf dem Handy **TAP TO START SOUND**. Das Handy rechnet denselben Synthesizer (AudioWorklet) und spielt ihn ab; mit CarPlay- oder Bluetooth-Audio kommt er aus den Fahrzeuglautsprechern. Das Auto schickt nur Drehzahl und Last (~16×/s); ohne Daten für 1,5 s blendet das Handy aus. Braucht das Root-Tool **Active Sound Phone Port** (`mgu-sound-net` 0.1.0, öffnet TCP 18885 auf `wlan_bridge`, nur solange die App lauscht; eigener nft-Tag).
2. **Headunit (experimentell)**: freie BMW-Medienquelle über `mgu-sound-pcm` und SmartX oder BMW-App-Audiokanal `OapGenericOverlay` (Test). Der PCM-Weg benötigt eine geeignete freie Quelle und darf laufende Musik nicht verdrängen. Der Overlay-Weg prüft Live-Eingänge und lokale Testdateien wie oben beschrieben. Eine hörbare Live-Ausgabe ist noch nicht im Fahrzeug bestätigt.
3. **WAV-Export** (Setup → Export): 30-s-Demofahrt durch das Fahrzeugmodell (Leerlauf, Gasstoß, Volllast durch die Gänge, Schub, Teillast, Kickdown, Bremsen) mit den Einstellungen des Motors als `active-sound-<motor>.wav` (~5 MB) im App-Datenordner, z. B. per Phone Terminal/SFTP auf USB-Stick.

Bedienung: Seite *Sound* (Drehzahlmesser des virtuellen Motors, Status), *Engines* (Antippen wählt), *Tune*, *Phone*, *Setup*. iDrive-Liste: Sound an/aus, nächster/vorheriger Motor, Lautstärke, Export, Tuning zurücksetzen.

## Offen am Auto

- Handy-Route: Erreicht das iPhone über das CarPlay-WLAN Port 18885? Spielt Safari-Audio bei Wireless CarPlay über die Lautsprecher, Latenz?
- Signale am G21: `statusActualValueTorque2` vorhanden und plausibel; Drehzahl-Benachrichtigungsrate im Leerlauf.
- Pegel im Fahrzeug, Zusammenspiel mit BMW-eigenem ASD und Warntönen.

## Tests

```sh
node tests/active_sound.test.js
python3 tools/build_store_app.py active_sound
```
Geprüft am PC: Klangbalance (Leerlauf/Teillast mit Anteil über 200 Hz, Pegelabstand zu Volllast, Handy-Lautsprecher-Modus), alle Profile (auch mit allen Reglern auf 0 % und 200 %), Stereo der Bänke, Erhitzung des Auspuffs, Fahrzeugmodell (0–100, Gänge, Schub, Bremsen, Schaltunterbrechung) (endlich, begrenzt, ähnliche Lautheit, Zündfrequenz als stärkste Linie), Ausblenden, Mapping, getakteter Player mit Fake-`aplay`, WAV-Header, Tuning (Bereinigung, Pops/Bangs und Motorbremse messbar lauter im Schub, Live-Änderung ohne Filter-Reset), Handy-Server (Token, Health, Größenlimit), Worklet in simuliertem AudioWorklet-Scope, Firewall-Helfer. Zusätzlich Handy-Seite in Headless-Chrome: AudioWorklet lädt und erzeugt Ton.

Lizenz: GPL-3.0-only wie das Repo; `qr_vendor.js` MIT (siehe `QR_VENDOR_LICENSE.txt`).
