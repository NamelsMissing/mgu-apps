# Equalizer DSP 0.5.0 für iDrive 7

Parametrischer Equalizer mit 15 frei einstellbaren Bändern (Glocke, Low-Shelf, High-Shelf). Er wirkt auf **CarPlay-Musik** (im Tab CarPlay einschalten) und auf verbundene PCM-Apps wie Video Hub. Dazu gibt es die BMW-eigenen Klangregler (Bass, Höhen, Balance, Fader) mit automatischer Einrichtung.

## Installation

Im MGU Store die Quelle **NamelsMissing/mgu-apps** auf **main** aktualisieren und **Equalizer DSP** installieren. Der Store installiert den Dienst **mgu-equalizer-dsp 0.3.2** mit dem CarPlay-Filter und seinem Startschritt. Die Filterkonfiguration gehört dem Hintergrunddienst und bleibt beim Schließen der Oberfläche erhalten. Gespeicherte 7-Band-Einstellungen und -Profile aus 0.3.x werden übernommen und klingen gleich.

## CarPlay-EQ

1. Im Stand den Tab **CarPlay** öffnen und **CarPlay-EQ einschalten** tippen, dann zum Bestätigen noch einmal tippen. CarPlay startet einmal neu; etwa 10 Sekunden fehlen Ton und Bild.
2. Danach wirken **DSP EIN**, **BYPASS EIN**, alle Bänder und Profile sofort auf die CarPlay-Musik, ohne weiteren Neustart.
3. Der Tab zeigt, ob der Filter geladen ist. Außerdem zeigt er die gefilterte Laufzeit, die Rechenzeit je Audioblock und übernommene Einstellungen.

Das funktioniert wie bei Waze on Cluster: Ein kleiner Startschritt bindet den Filter bei jedem Start des Autos ein, **bevor** CarPlay startet. Er bleibt aktiv, bis du ihn ausschaltest, und CarPlay muss dafür nicht neu starten. Nur Ein- und Ausschalten startet CarPlay einmal neu. CarPlay-Programmdateien werden nicht verändert, Waze bleibt aktiv. Stürzt CarPlay mit Filter ab oder läuft es zweimal nach dem Start nicht stabil, schaltet sich der CarPlay-EQ selbst aus und zeigt den Grund an. **CarPlay-EQ ausschalten** stellt das Original sofort wieder her. Telefon, Siri und Navigation sind nicht betroffen. Technik: [DSP-Dienst](../../native/equalizer-dsp/README.md).

## DSP und Profile

| Parameter | Bereich |
| --- | --- |
| Bänder | 15, Start im 2/3-Oktav-Raster 25 Hz … 16 kHz |
| Frequenz | 20 bis 20.000 Hz in 1/12-Oktav-Schritten (121 Stufen) |
| Gain | −12 bis +12 dB in 0,5-dB-Schritten |
| Filtertyp | Glocke (Peak), Low-Shelf, High-Shelf |
| Q | 0,3 bis 10 (Shelf 0,3 bis 2) |
| Vorverstärkung | −24 bis 0 dB |

Ein Band antippen (oder **Band wählen**), mit der Parametertaste zwischen Gain, Frequenz, Q, Typ und Vorverstärkung wechseln, mit **− / +** einstellen und mit **DSP übernehmen** speichern. Den Gain kann man auch direkt am Schieberegler ziehen. **Band zurücksetzen** stellt Frequenz, Typ, Q und Gain des gewählten Bands auf den Startwert, **Alle Bänder 0 dB** setzt alle Gains auf null. Unter den Reglern steht der Filtertyp; Low und High (Shelves) sind farbig. **DSP EIN** und **BYPASS EIN** übernehmen den Zustand sofort, einschließlich vorbereiteter Änderungen. Die Kurve zeigt den Verlauf inklusive Headroom. **Auto-Headroom** senkt den Pegel um die höchste Anhebung der Kurve, damit nichts übersteuert. Der Wert steht auf der Taste, z. B. „Auto −6.5 dB“.

Unter **Profile** gibt es drei Vorlagen und drei eigene Plätze. **Vorschau laden** bereitet die Änderung vor. **Übernehmen** schreibt sie in den Dienst. Gespeicherte DSP-Profile lassen sich über **Profil bearbeiten** umbenennen oder löschen.

## BMW-Klang

Die BMW-eigenen Regler (Bass, Höhen, Balance, Fader) lassen sich in der App bedienen, nachdem sie einmal unter **Einrichten** erkannt wurden:

1. **Erkennung starten**.
2. Ins BMW-Menü Klang wechseln. Die App darf dabei im Hintergrund sein. Bass ganz nach links und ganz nach rechts stellen, danach Höhen, Balance und Fader genauso, nur die vorhandenen. Die Lautstärke nicht ändern.
3. In die App zurück, **Auswerten** und das Ergebnis mit **Speichern** übernehmen.

Die App beobachtet dabei nur und schreibt nichts. Werte, die sich immer gemeinsam ändern, zählen als ein Regler. Die Reihenfolge der Bewegung bestimmt die Zuordnung, der gemessene Bereich die Grenzen. Unter **BMW-Klang** werden Änderungen vorbereitet und mit **Übernehmen** geschrieben und zurückgelesen. Die frühere Einrichtung mit vier Einzelmessungen je Regler entfällt.

## PCM-Quellen und Diagnose

Die Diagnose zeigt die vom AudioManager gemeldete BMW-Medienroute, den DSP-Zustand, kürzlich verarbeitete PCM-Quellen, Framezähler und Fehler. **DSP LIVE** erscheint, wenn eine PCM-App gerade gefiltert wird oder der CarPlay-EQ aktiv ist. Radio und Bluetooth sind nicht angebunden. **Diagnose exportieren** schreibt `equalizer-diagnostics.json` in den App-Datenordner.

Video Hub **0.2.0** kann seine eigene Decoder-Ausgabe vor dem Übergang an ALSA durch den Dienst schicken. Bei Verlust des DSP-Sockets reicht sein Client die PCM-Daten unverändert weiter. Die lokale Prüfung misst diesen PCM-Pfad bis zum Test-Sink. Die ALSA-Ausgabe am G21 steht zur Abnahme aus. [DSP-Dienst](../../native/equalizer-dsp/README.md)

## Entfernt in 0.5.0

Testmusik, WAV-Export und der BMW-A/B-Test (BMW Original / BMW DSP / BMW-Test stoppen) waren Prüfwerkzeuge aus der Zeit, bevor der Equalizer auf CarPlay wirkte. Sie spielten eine eingebaute Musikdatei über den BMW-Player, einmal original und einmal gefiltert. Seit der CarPlay-EQ läuft, hört man den Unterschied direkt mit DSP EIN / BYPASS EIN an der eigenen Musik.

## Entwicklung

```sh
node kit/tools/test_equalizer.js
node tests/equalizer_dsp.test.js
node tests/equalizer_carplay.test.js
node tests/equalizer_client_math.test.js
node tests/equalizer_snapshot.test.js
node tests/equalizer_video_pipe.test.js
python3 tests/equalizer_store.test.py
python3 kit/tools/build.py equalizer && node kit/tools/test_equalizer_ui.js
```

Der Store-Build und der UI-Test benötigen ein lokal bereitgestelltes BMW-SDK, beispielsweise aus dem App-Donor `x_call@4.25.3` (`node kit/tools/extract_sdk.js <app.js>`). Der UI-Test verwendet die gebaute App, einen Mock für BMW-Audio und einen simulierten CarPlay-Schalter. Der Unix-Socket-Test betreibt den echten DSP-Dienst mit synthetischen Samples.
