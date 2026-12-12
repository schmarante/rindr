# Aufteilung Oberfläche / Rendering / Bucket-Rendering (Plan, Branch `render-split`)

Ziel: RINDR läuft in drei Teilen, die im selben Browser oder auf verschiedenen Rechnern laufen können.

| Teil | Inhalt |
|---|---|
| **Oberfläche** | alle Panels, Menüs, Dialoge, Leiste, Scene Graph, Eigenschaften, Material-Panel, Node-/HDRI-/IES-Editor, Setup, Status/Fortschritt, Drop-Fläche, Tasten, View-Cube (CSS) |
| **Rendering (Engine)** | Szene, Import, alle Darstellungsarten (Basic, Standard, UV, Draht, HQ) samt Übergabe Raster → HQ, Kamera, Picking, Gizmo, Hervorhebung/Outline, Explosion, Schnittebene, Rückgängig, Szenen-Zustand, Vorschaubilder (Material-Kugeln, Umgebung, Node-Vorschau), Bild-Export |
| **Bucket-Rendering** | `src/scripts/distributed/` – Master verteilt Buckets, Clients rendern Regionen (`pathTracing.renderRegion`) |

Betriebsarten (alle aus demselben Code):

1. **Alles lokal** – wie heute.
2. **Lokale Vorschau + entfernte Buckets** – Oberfläche und Engine lokal, Endbilder (EXR/PSD/PNG) über Render-Clients.
3. **Lokale Oberfläche + entferntes 3D-Fenster** – die Engine läuft auf dem Render-Rechner (alle Darstellungsarten),
   das 3D-Fenster kommt als Video, die Oberfläche bleibt lokal und scharf; keine GPU auf dem Gerät nötig.

Grundsatz: Die Oberfläche spricht **immer** über eine Engine-Schnittstelle (Befehle hin, Zustand/Ereignisse zurück).
Lokal sind das direkte Aufrufe (kein Serialisieren, kein Tempoverlust), entfernt dieselben Aufrufe über einen Kanal –
keine zweite Version der Oberfläche.

## Ist-Stand (Analyse)

- `viewer.js` `createPlayer` (≈ 9000 Zeilen, ≈ 400 innere Funktionen) ist eine Closure ohne Schicht zwischen
  Oberfläche und Engine. Abschnitte: Engine (Szene, Renderer, Batcher, Schatten, Pathtracer, Umgebung, Materialien,
  Import, `setViewMode`, Render-Loop), Oberfläche (Status/Fortschritt, HQ-Status `#pt-status*`, Drop-Overlay, Setup,
  Werkzeugleiste, Dialoge), gemischt (Properties-Kontext, Szenen-Graph, Picking + Quad-Menü, Tasten, Distributed).
- **Hauptblocker** (in dieser Reihenfolge):
  1. Auswahl und Scene-Graph-Einträge halten lebende `THREE.Object3D` (`entry.object`); fast jedes Oberflächen-Modul
     nimmt oder liefert solche Objekte.
  2. `SceneGraph` ist keine reine Ansicht: schaltet `object.visible`, läuft über `parent/children`, hält Sperren,
     Gelöscht/Versteckt-Zustand (den scene-state.js und host-api lesen).
  3. `PropertiesPanel` verändert Lichter, Kamera, Umgebung, Schnittebene, DOF, Objektiv-Effekte direkt am Objekt.
  4. GPU-Arbeit in Oberflächen-Modulen: `MaterialThumbs` (Kugel mit dem echten Renderer + Readback),
     Bibliotheks-Vorschau (`graphApplier.applyNow`), Node-Vorschau (`previewNode`), HDRI-Editor erzeugt `DataTexture`,
     Umgebungs-Vorschau liest `texture.image.data`.
  5. `history.js`: Schritte sind Closures – Rückgängig bleibt in der Engine, die Oberfläche bekommt nur Labels.
  6. Render-Loop ruft Oberfläche (`viewCube.update(camera)`, HQ-Status) direkt.
- **Vorhandene Ansätze für das Protokoll:** `player/host-api.js` (Teile per Pfad aus `part-paths.js`, Methoden +
  Ereignisse), `player/frame.js`/`frame-proxy.js` (funktionierendes RPC über postMessage: Aufruf/Antwort/Ereignis,
  Whitelist, Blobs), `scene-state.js` (`captureState`/`applyState` = kompletter Zustand als JSON), Setup-Bindungen
  (`get`/`set` auf `pathTracing.*` – fast 1:1 `getOption`/`setOption`), die API-Objekte `lightApi`, `cameraViewApi`,
  `morphApi`, `skeletonApi`, `hdriApi`, `uvMapping`, `volumes`, `partQuality` (schon befehlsförmig, nur mit Objekten
  statt IDs), `distributed/protocol.js` (Transporte: BroadcastChannel, WebRTC-Datenkanal mit Binärteilen, Hub).
- **Bucket-Client** ist heute die ganze App mit `?render-client`; `loadScene` → `openSceneFile`, `renderRegion` →
  `ensurePathTracer` → `setViewMode('hq')`. Szenen-Wiederherstellung und HQ-Aufbau müssen aus `viewer.js` heraus,
  damit eine Engine ohne Oberfläche Buckets rendern kann.

## Stufen

Jede Stufe auf dem Branch in kleinen Schritten, Verhalten unverändert, geprüft mit `tools/player-check` (run.js,
multi.js, api.js …) und Bildvergleichen vorher/nachher.

**Stufe 0 – Engine-Kern herauslösen (ohne Verhaltensänderung).** `viewer.js` in Engine (`engine/…`) und
Oberflächen-Verdrahtung (`ui/…`) aufteilen; ein Engine-Objekt mit expliziter Schnittstelle; Inline-Oberfläche
(Status/Fortschritt, HQ-Status, Drop-Overlay, Distributed-Status, Tastenbelegung → Befehle) in eigene Module.

Stand Stufe 0: Oberflächen-Module `ui/hq-status.js`, `ui/status-line.js`, `ui/drop.js`, `ui/setup-gui.js`
(Pathtracer-Einstellungen per Name, `PT_OPTIONS` in viewer.js), `ui/keys.js` (Taste → Befehlsname, `keyCommands`);
Engine-Module `engine/environment.js` (Umgebungs-Objekt, meldet die Statustext-Farbe per `onBackdrop`),
`engine/env-preview.js`; Port Engine → Oberfläche `toUi` in viewer.js (Darstellungsart, Einstellungen neu lesen,
Kamera für den View-Cube). Offen für später: die übrigen direkten Aufrufe der Engine in die Oberfläche hängen fast alle
an Scene Graph (≈ 80) und Eigenschaften-Panel (≈ 55) – Stufe 1.

**Stufe 1 – IDs statt Objekte.** Einträge, Lichter, Kameras über stabile IDs (Pfade/Schlüssel wie `part-paths.js`
und scene-state); Scene Graph als reine Ansicht eines Baum-Schnappschusses (Sichtbarkeit, Sperren, Gelöscht in der
Engine); Auswahl per ID; Properties über Parameter-Objekte je Bereich (Licht, Kamera, Umgebung, Schnittebene, DOF,
Objektiv, Explosion, Transform).

Stand Stufe 1: Scene Graph geteilt in `engine/scene-tree.js` (Einträge mit ihren Objekten, Sichtbarkeit, Sperren,
Gelöscht, Auswahl; `rows(expanded)` liefert die sichtbaren Zeilen als reine Daten) und `ui/scene-graph-view.js` (zeichnet
die Zeilen, Aufklappen, Hover, Doppelklick; Klicks → Befehle per Schlüssel), `scene-graph.js` als Fassade mit der alten
Schnittstelle. Eigenschaften-Panel über `engine/panel-params.js`: je Bereich `get` (Werte als reine Daten) und `set`
(Änderung als Patch) – Licht per Scene-Graph-Schlüssel (`lightByKey` in viewer.js, auch für ein gelöschtes Licht, das
die Rückgängig-Liste noch hält), Umgebung (welche Schlüssel die ganze Umgebung neu anwenden, welche nur Parameter/Geometrie,
steht im Modul), Kamera, Schärfentiefe, Bild-Look, Objektiv samt Stil-Filter, Schnittebene, Explosion, Transform
(Gizmo), Größe eines Teils. Rückgängig bleibt im Panel (get/set-Paare). Das Panel bekommt den ausgewählten Eintrag
als reine Daten (`panelItem` in viewer.js: Schlüssel, Art, Name, Teile, Kamera-Daten; `showProperties()`), alle übrigen
Bereiche fragt es per Schlüssel bzw. Kamera-ID: Licht-Befehle (`panelLights`), Morph, Skelett, Teil-Qualität,
UV-Mapping, Instanzen (`byKey` – Schnittstellen, die einen Eintrag nehmen, über `panelEntry(key)`: die Auswahl selbst,
wenn ihr Schlüssel passt – Mehrfachauswahl, mehrere Kameras –, sonst der Scene Graph), Volumen (Liste `{ name, look }`,
Ändern per Index), Sperren, Ausgeblendet, fehlende Modelle, BIM, Splats.
Material-Panel: bekommt die Material-IDs der Auswahl (`selectionMaterials()` in viewer.js; `setSelection(ids)`, `refresh(ids)`, `hasSelection()`), kein 3D-Objekt. View-Cube: View-Matrix als Zahlen (`toUi.view`), Klick liefert die Richtung als Array. IES-Editor: arbeitet mit dem Licht-Schlüssel (`open(key)`, Hooks per Schlüssel über `lightByKey`).
Offen in Stufe 1: viewer.js selbst greift noch über Einträge auf den Scene Graph zu (Auswahl, Sichtbarkeit, Sperren).

**Stufe 2 – Vorschauen in die Engine.** Material-Kugeln, Bibliotheks-Vorschau, Node-Vorschau, Umgebungs-Vorschau
rendert die Engine und liefert Bilder; HDRI-Editor schickt Pixel statt Texturen.

Stand Stufe 2: Material-Vorschauen – das Material-Panel fordert Bilder per Beschreibung an (`engine/material-previews.js`:
Bibliotheks-Preset oder Szenen-Material per ID, `request(beschreibung)`; welches Material gerendert wird, entscheidet die
Engine), bekommt URLs über die Ereignisse von `material-thumbs.js`. Node-Editor: Bilder aus der Datei als reine Daten
(`engine/import-maps.js`: je Map-Schlüssel Textur-ID + Vorschaubild); Node-Vorschauen liefen schon über `preview()`
(Pixel). Umgebungs-Vorschau: die Engine liefert die Pixel (`environment.preview(w, h)` → ImageData), das Panel zeichnet. HDRI-Editor: schickt Pixel (`onApply({ half, width, height })`), die Textur legt die Engine an. Material-Vorschauschlüssel in `material-thumb-key.js` (klein – `material-thumbs.js` lädt weiter erst mit dem Material-Panel).

**Stufe 3 – Zustand und Ereignisse.** Rückgängig/Wiederholen (Labels, möglich?), Status/Fortschritt, HQ-Phasen,
Kamera-Drehung für den View-Cube als Ereignisse; Render-Loop ruft keine Oberfläche mehr.

Stand Stufe 3: Statuszeile – was sie zeigt (Meldung: Text, Drop-Hinweis, ausgeblendet; Fortschritt: Text + Anteil;
dunkle Schrift) samt den Timern kurzer Meldungen liegt in `engine/status.js`; jede Änderung geht mit dem geänderten Teil
über `toUi.status(state, part)` an `ui/status-line.js` (zeichnet nur). Die Engine fragt ihren eigenen Zustand
(`status.progressVisible()`/`progressLabel()` – HQ-Status, Gras/Haar-Fortschritt), nicht mehr die Seite. `toUi` entsteht
früh (Statuszeile) und wird weiter unten um Darstellungsart, Einstellungen und Kamera ergänzt. Alle Meldungen der Engine
an die Oberfläche laufen über `toUi` – die Liste dort ist das spätere Protokoll: `status`, `hq.*` (Pathtracing-/
Verteilt-Status), `tree` (Scene-Graph-Zeilen neu), `panel` (Eintrag als reine Daten), `cameraValues`, `focusValues`,
`viewState`, `environmentPreview`, `selectionMaterials`, `openMaterial`, `mode`, `settings`, `view`. Offen: Fenster mit
eigener Logik (Asset-Fenster, HDRI-/IES-/Node-Editor, Dialoge/Hinweise) werden noch direkt aufgerufen.

**Stufe 4 – Entferntes 3D-Fenster (Betriebsart 3).** Engine-Seite ohne Oberfläche (`?engine`), Oberflächen-Seite
verbindet sich (Kopplung wie beim verteilten Rendern); Befehle/Zustand über den Datenkanal, 3D-Fenster als Video
(WebCodecs H.264 über Datenkanal, Größe folgt dem 3D-Bereich der Oberfläche, Eingaben zurück – Erfahrungen aus
`tests/render-server/remote`); Dateien hochladen, Exporte zurück.

Stand Stufe 4: Entferntes 3D-Fenster läuft (Engine-Seite `?engine=<sitzung>`, Oberflächen-Seite `?remote=<sitzung>` –
zwei Tabs dieses Browsers über BroadcastChannel; ohne Sitzung: Kopplung zweier Rechner per Link + Antwort-Code wie beim
verteilten Rendern, WebRTC-Datenkanal, `remote/pairing-view.js`).
- `remote/link.js`: Aufrufe mit Antwort (`call`/`handle`) und Meldungen (`notify`/`on`) über einen Transport
  (BroadcastChannel oder `distributed/rtc.js` `channelTransport` – Binärteile wie Video-Chunks und Dateien inklusive).
- `remote/engine-host.js` (Engine): leitet alles aus `toUi` weiter (auch `hq.*`; die View-Matrix nur geändert) und die
  Aufrufe der Scene-Graph-Ansicht (`render`, `prepare`, `expand`, `scrollTo`, `clearHover` – die letzte Vorbereitung
  gemerkt für eine später verbundene Oberfläche); beantwortet Befehle per Name: `tree` (die Befehle der Ansicht:
  `rows` mit dem aufgeklappten Satz der Oberfläche, `visible`, `select` …), `key` (Tastenbefehle), `cube`, `mode`,
  `cancel`, `files` (wie abgelegt), `viewSize` (Spieler-Element auf die CSS-Größe des 3D-Bereichs der Oberfläche,
  Pixelverhältnis `pixelRatioOverride` in viewer.js); Eingaben (`input`: Zeiger, Rad, Doppelklick, Kontextmenü, Tasten
  als Bruchteile des 3D-Bereichs) als synthetische Ereignisse auf der Leinwand – `setPointerCapture` dort abgefangen
  (kein echter Zeiger). `hello` liefert Statuszeile, Darstellungsart, Scene-Graph-Vorbereitung + aufgeklappte Einträge.
- `remote/video.js`: Leinwand → je gezeichnetem Bild `new VideoFrame(canvas)` (der Player meldet es am Ende des Bilds über
  `toUi.frameDone` → `frame()`, gelesen sofort im selben Takt, höchstens 60 je Sekunde) → WebCodecs → Oberfläche:
  Software-Decoder → 2D-Leinwand. Die Engine zeichnet nur, solange sich etwas ändert (`docs/player.md` „S5“): jede Nachricht
  der Oberfläche weckt sie (`link.onreceive`); beim Einschlafen geht ihr letztes Bild noch einmal als Schlüsselbild mit
  feinster Quantisierung hinaus (`toUi.settled` → `settle()`); ein gewünschtes Schlüsselbild lässt sie ein Bild mehr
  zeichnen (`needFrame` → `drawOnce`). Verworfen: das Bild beim nächsten Animations-Takt holen – nach dem letzten Bild vor
  dem Einschlafen war das ein Takt ohne Zeichnen, die WebGPU-Leinwand gab dem Hardware-Encoder ein ungültiges Bild
  („Encoding error“); sofort gelesen kommt außerdem jedes Bild einen Takt früher (beim Drehen 36–44 statt 28–30 Bilder/s).
  Schlüsselbild bei neuer Größe/neuer Oberfläche, alle 240 Bilder, nach verworfenen Bildern. Format nach
  Videogröße: passt sie in 1920 × 1080 quer, H.264 auf dem Hardware-Encoder; größer (HiDPI, 21:9, 4K) VP9 in Software,
  ohne VP9 H.264 in Software. Chrome auf Windows bietet den Hardware-Encoder nur in diesem Rahmen an (Breite ≤ 1920 und
  Höhe ≤ 1080, H.264 wie HEVC; 2560 × 720 nicht, hochkant nicht – die Karte könnte mehr). Die Oberfläche fordert ihr
  Pixelverhältnis an (höchstens `MAX_VIDEO_PIXELS` = 4K-Pixelzahl), die Engine rendert das; das Video ist die Leinwand ×
  Faktor (die Encoder skalieren selbst). Lässt der Software-Encoder zu wenig durch (< 24 Bilder/s bei verworfenen),
  sinkt der Faktor um 20 % bis die Hardware bei 1920 × 1080 übernimmt, nach 30 s ohne Verwerfen wieder hoch – nicht,
  solange der Pathtracer rechnet (`pathTracingBusy`): er füllt die GPU, jeder Encoder bekommt dann wenig Bilder (gemessen
  2400 × 1350 an der echten Leinwand: in HQ VP9 4/s, Hardware 14/s; in der Raster-Ansicht VP9 voll 60/s 12 ms, Hardware
  auf 1080p 60/s 9 ms, Hardware-Kacheln 2 × 2 57/s 13 ms – Kacheln verworfen: kein Gewinn, mehr Aufwand). Geprüft
  (`remote-hidpi-test.cjs <port> <dpr> <BxH>`): 1600 × 900 → H.264 Hardware; 150 % → 2400 × 1350 VP9; 21:9 2560 × 1080 →
  VP9; 21:9 bei 150 % → 3840 × 1620 VP9 – auch nach 4 s Drehen in voller Größe.
  Verworfen: `canvas.captureStream` – solange es die WebGPU-Leinwand der Engine abgriff, bekam keine andere Seite desselben
  Browsers mehr einen GPU-Adapter (`requestAdapter` antwortete nie; nachgestellt: Engine + Oberfläche offen, dritte Seite
  fragt – mit `captureStream` hängt es, mit `VideoFrame` nicht). Der Hardware-Encoder steigt beim Start ein-, zweimal aus
  („Encoding error“, während die Engine ihren Pathtracer kompiliert): sofort neu eingerichtet, still (`debugLog`); erst ab
  dem vierten Mal Warnung und Software.
  Die Oberfläche begrenzt das Pixelverhältnis auf ≤ 1920 × 1080 (hochkant 1080 × 1920 – Grenze des Hardware-Encoders).
- `remote/ui-client.js` (Oberfläche; `rindr-player.js` mit `remoteUi` statt `createPlayer`): Statuszeile, HQ-Status,
  Darstellungsarten, View-Cube, Scene Graph (Zeilen asynchron – `SceneGraphView.render` nimmt auch ein Promise), Tasten,
  Datei-Drop, 3D-Bereich (Video + Eingaben, Zeigerbewegungen je Bild zusammengefasst).
- Engine-Seite ohne Oberfläche: `?engine` startet nur mit den Funktionen, die im 3D-Bild wirken (`ENGINE_FEATURES` in
  viewer.js: Gizmo, Explosion, Schnittebene, Kameras, Animation, Öffnen/Speichern/Export/Rendern – sie steuern Verhalten
  wie Auswahl per Klick, Rückgängig, Drop-Hinweis), ohne Leiste; Panels, Einstellungen, View-Cube werden nicht geladen.
  Der Engine-Host (`headless`) blendet die Status- und Panel-Bereiche der Vorlage aus und zeigt nichts von `toUi` selbst
  an (Hinweise, Menüs, Status gehen nur an die Oberfläche); Dialoge ohne verbundene Oberfläche bleiben auf der
  Engine-Seite. `&panels` behält die Panels (Tests vergleichen sie mit denen der Oberfläche: `remote-test.cjs <port> <dir>
  panels`; `headless` vergleicht die Oberfläche mit diesem Lauf).
- Fenster mit eigener Logik auf der Oberflächen-Seite – Muster: die Engine meldet (`toUi.<fenster>.*`: öffnen, „hat sich
  geändert“ mit Schlüssel, Liste des Vorhandenen), die Oberfläche entscheidet, ob ihr offenes Fenster betroffen ist; das
  Fenster holt seinen Zustand per Schlüssel und schickt Änderungen als Befehle (Rückgängig in der Engine).
  IES-Editor: `iesHooks` in viewer.js (per Licht-Schlüssel), `toUi.ies.open/reload/lights`; die Oberfläche holt
  `ies.state` (Name, Lichtverteilung, Form, Vorlagen), rechnet beim Ziehen die Verteilung selbst aus der Form
  (`curveValues`/`planesValues`, flüssig) und schickt die Form als Vorschau (`ies.preview`), Loslassen = `ies.commit`;
  Export als Download auf der Oberfläche. Geprüft (remote-test headless): IES-Licht über das Panel der Oberfläche
  angelegt, Editor dort geöffnet, Symmetrie, Vorlage, Strg+Z wirken in der Engine, der Editor liest neu.
- Abspielleiste: viewer.js `updatePlaybar` meldet den Zustand über `toUi.playbar` ({ visible, playing, time, duration,
  clips, clipIndex } – `showPlaybar` in animation.js zeigt ihn an), `playbarHooks` (Abspielen, Ziehen, Clip) sind
  Engine-Befehle. Geprüft (`remote-anim-test.cjs`, Engine ohne Oberfläche): Leiste mit dem Clip sichtbar, Abspielen,
  Pause, Ziehen wirken in der Engine, die Zeit kommt zurück.
- Asset-Fenster: viewer.js ruft es über `toUi.assets(methode, …)` (show/render/refresh mit den Zeilen von `assetRows()`,
  hide, Zieh-Hervorhebung, Fortschritt des Ladens vom Server); die Oberfläche hat ihr eigenes Fenster auf diesen Zeilen
  (`createRemoteAssets`), Dateien darauf = Neuverknüpfen (`files` mit `{ relink: true }`), Laden vom Server als
  Engine-Befehle; der Knopf in der Leiste mit Zustand (fehlende Dateien, `toUi.tool('assets')` – `toolSetters` entstehen
  früh, gefüllt wo die Werkzeuge entstehen). Die Drop-Fläche der Oberfläche kennt ihr Fenster, fehlende Dateien und ob ein
  Modell geladen ist (aus den Zeilen).
- HDRI-Editor: `hdriHooks` in viewer.js, `toUi.hdri.open(doc)/close()`. Auf der Oberfläche mit eigenem Worker für seine
  Leinwand; die Szene bekommt nur die Beschreibung (`hdri.apply` – live klein beim Ziehen, fertig in ihrer Auflösung; die
  Engine rendert mit ihrem `hdriService` und zeigt das Ergebnis – keine 16-MB-Pixel über den Kanal). Speichern, Kopie,
  Löschen, Import einer .hdri.json und „+ Würfel“ (Licht per Klick ins 3D-Bild – die Engine schickt den Treffer zurück,
  `hdri.lightHit`) als Engine-Befehle; der Stift im Panel zeigt den Editor der Oberfläche.
- Rückgängig für Fenster mit eigenem Zustand (HDRI-Editor: seine Beschreibung): die Rückrufe bleiben auf der Oberfläche,
  die Engine nimmt einen Schritt auf, der zurückruft (`history.record` → `history.run`) – Strg+Z auf beiden Seiten in
  der Reihenfolge mit den Engine-eigenen Schritten. Geprüft: neues HDRI über das Panel der Oberfläche, Editor dort,
  Auflösung 1024 → Textur der Engine folgt, Strg+Z → 2048.
- Node-Editor: `nodeHooks` in viewer.js, `toUi.nodes.open/follow`; auf der Oberfläche auf dem Material-Spiegel
  (`setGraph` dort; die Engine schickt die Ereignisse des Managers mit ihren Details – `restored`, `linked`, `outside`,
  `layout` –, der Editor übernimmt damit Graph und Lage bei Rückgängig). Node-Vorschauen rendert die Engine
  (`nodes.preview`) – die Oberfläche gibt die Material-ID dazu (die Beschreibung des Editors hat keine), die Engine setzt
  die Bilder aus der Datei des Materials ein (der Spiegel kennt sie nur als Schlüssel); Bilder aus der Datei je Material
  vorher geholt (`nodes.importMaps`), Neu-Verknüpfen/Ersetzen als Befehle (Dateien hochgeladen); Esc schließt den offenen
  Editor zuerst. Geprüft (`remote-nodes-test.cjs`, car.glb): Editor aus dem Material-Panel der Oberfläche, Vorschauen wie
  lokal (Helligkeit gleich), Knoten verschoben → Graph der Engine, Strg+Z → zurück auf beiden Seiten.
- Zwei Rechner (WebRTC): drei Datenkanäle einer Verbindung – Befehle (`rindr-render`), Video, Dateien (`files`). Aufrufe
  mit Dateien (Modelle, Bilder zum Neu-Verknüpfen …) gehen über den Datei-Kanal (`link.call` in ui-client.js erkennt die
  Datei, `callWith(…, { onProgress })`; die Engine beantwortet sie mit den Handlern des Befehlskanals – `createLink(…, {
  fallback })`), Fortschritt „Wird übertragen: <Name>“ in der Statuszeile, danach wieder der Status der Engine. Der
  Datei-Kanal hält höchstens 1 MB im Puffer (`channelTransport(…, { buffer })`): die Kanäle teilen sich den Weg, was in
  einem wartet, geht vor die Nachrichten der anderen – mit 8 MB wartete ein Klick während des Hochladens 3,4 s, mit 1 MB
  0,5 s. Fallstrick: der HQ-Status ging jedes Bild an die Oberfläche (ohne Bildratenbremse ~3000 Nachrichten/s, ~1 MB/s)
  – die Datei in der Gegenrichtung kam kaum durch (2 MB in 40 s). Jetzt nur bei Änderung, neue Phase sofort, Fortschritt
  höchstens alle 100 ms (`THROTTLED` in engine-host.js; ein neues `hello` bekommt ihn trotzdem). Ohne `how` (Datei-Dialog)
  kommt `null` über den Kanal – `openFiles(files, how ?? undefined)`. Geprüft (`remote-upload-test.cjs`: gekoppelt wie
  zwei Rechner, Bytes je Kanal auf beiden Seiten gezählt): 19 MB in ~2 s übertragen, IFC geladen.
- Material ziehen auf der Oberfläche: aufs 3D-Bild als nachgespielte Drag-Ereignisse (`dragover` nur bei geänderter
  Position, `drop` mit den Daten – die Engine sucht das Teil, hebt es hervor und weist zu wie in der App); auf eine
  Scene-Graph-Zeile per Schlüssel (`materialDrop.over/drop`). Ein Material aus dem Panel der Oberfläche ist eines der
  Engine (Spiegel) – es geht mit seiner ID hinüber, nicht als Kopie aus einem fremden Tab (`materialDropData`). Die
  Drop-Fläche der Oberfläche erkennt Material-Züge (sonst hielt sie sie für Dateien). Geprüft im selben Test: aufs größte
  Teil gezogen → 40 Flächen, ein Rückgängig-Schritt; auf die Modell-Zeile → alle 154.
- Gizmos auf der Oberfläche (Bedienelemente, keine Bildteile): der Transform-Gizmo der Auswahl und der Gelenk-Gizmo der
  Skelett-Ansicht. Die Engine behält die Rechnung (`remote-gizmo.js`: `RemoteGizmo` je Besitzer – transform.js,
  skeleton-view.js –, `use()` blendet den eigenen Gizmo aus und nimmt ihm die Eingaben; Ziehen kommt als Start /
  Weltmatrix des Griffs / Ende an, dieselben Schritte wie beim eigenen – Rückgängig, Mehrfachauswahl, Shift-Kopie
  unverändert). Sie meldet je Quelle (`object`, `joint`) Modus, Raum, Größe und Lage (`gizmo`, nur bei Änderung – die
  Skelett-Ansicht setzt ihren Griff jedes Bild) und, solange einer hängt, die Kamera (`gizmoCamera`: Weltmatrix,
  Projektion, Bildwinkel). Die Oberfläche zeichnet threes `TransformControls` auf Stellvertretern in einer durchsichtigen
  Leinwand über dem Video (eigener `WebGPURenderer`, erst mit dem ersten Gizmo geladen); Hover und Ziehen antworten
  sofort, das Teil im Video folgt mit dessen Verzögerung. Zeiger auf dem Gizmo gehen nicht an die Engine (kein Drehen der
  Ansicht, keine Auswahl). Geprüft: `remote-gizmo-test.cjs` (Teil per Klick gewählt, Gizmo nur auf der Oberfläche,
  verschoben → Position der Engine, ein Rückgängig-Schritt, Kamera unverändert; Strg+Z; Taste E → Dreh-Gizmo; Esc → weg),
  `remote-joint-test.cjs` (Gelenk gedreht, Schritt „Gelenk …“, Strg+Z).
- Tiefenschärfe von der Oberfläche geprüft (`remote-dof-test.cjs`): Kamera im Scene Graph der Oberfläche, DOF an, Blende,
  Autofokus aus, Fokus per Klick ins Modell, Drehpunkt, Schärfe-Regler, 0 getippt → 1 mm; HQ-Bild mit Unschärfe.
- Bibliothek: die Kategorien lädt eine Seite erst beim ersten Blick auf die Bibliothek (`loadLibraryPresets`) – die
  Bibliothek zeigt nur die Oberfläche, die Engine kannte sie nie. Ihre Vorschauen (Holz, Kristallglas …: nur der
  CSS-Ersatz mit Glanzpunkt, „Material thumbnail failed“) und das Übernehmen in die Szene (Doppelklick: nichts angelegt)
  scheiterten; nur die Grund-Presets gingen. Jetzt lädt die Engine sie, wenn ein Preset fehlt
  (`engine/material-previews.js` `source`, engine-host `fromLibrary`); die Material-Befehle laufen dafür nacheinander
  (ein Befehl direkt nach dem Übernehmen gilt diesem Material). Geprüft (`remote-library-test.cjs`): Holz 13/13
  sichtbare Kacheln mit Bild (vorher 0), Glas 13/13 (vorher 7), „Eiche geölt“ per Doppelklick mit Graph angelegt.
- Regler auf der Oberfläche (`remotePanelCtx` in ui-client.js): je Feld höchstens ein Schreiben unterwegs, ein neuer Wert
  ersetzt den wartenden (Schlüssel: Pfad + Felder des Patches – ein anderes Feld ist ein eigenes Schreiben); danach
  höchstens eine Runde Neu-Lesen gleichzeitig, eine weitere, wenn inzwischen geschrieben wurde. Vorher ging jeder
  Reglerschritt einzeln hinaus und danach jedes Mal alle Werte neu: die Engine zeigte die Drehung des HDRI sofort, die
  Oberfläche Sekunden später. Gemessen (`remote-lag-test.cjs`, HDRI-Drehung 3 s über das Panel, gekoppelt wie zwei
  Rechner; misst je Bild Kodieren → Decoder der Oberfläche → dekodiert und den Drehwert der Engine mit Zeit): jeder
  Schritt auf der Engine ≈ 30 ms nach dem Senden, der letzte 24 ms nach dem letzten; Bild unterwegs 11 ms (Raster) bzw.
  30 ms (HQ beim Ziehen – Bewegungsvorschau), Dekodieren 1–2 ms. Was die Oberfläche nach dem Loslassen noch an
  Bildänderungen sieht, ist Nachreifen (weiche Schatten, HQ-Samples), kein Nachlauf. Fallstricke der Messung:
  `drawImage`/`VideoFrame` der WebGPU-Leinwand außerhalb des Animations-Takts liefert immer dasselbe Bild; Reglerwerte
  außerhalb seines Bereichs bleiben am Anschlag.
- Bildqualität des Videos: (1) Farbraum – die Oberfläche bekommt die Decoder-Konfiguration, wie der Encoder sie meldet
  (`meta.decoderConfig` mit dem ersten Paket: Farbraum-Matrix, Wertebereich; nur bei Änderung erneut), vorher nur Format
  und Größe: der Decoder rechnete YUV mit anderen Annahmen zurück, das Bild war heller und blasser (wirkte „stark
  komprimiert“). Gemessen am selben Bild (Eingang Encoder ↔ Ausgang Decoder, `remote-orbit-test.cjs`, beim Drehen in HQ):
  26,3 → 41,8 dB. (2) Ratensteuerung – der Hardware-H.264-Encoder nutzte mit seiner eigenen Steuerung nur einen Bruchteil
  der Rate (Drehen: 1,4–9 von 26 Mbit/s); jetzt feste Quantisierung je Bild (`bitrateMode: 'quantizer'`, `avc.quantizer`),
  hier gesteuert: Ziel-Rate = Basis × Faktor (0,25–3, beginnt bei 1,5; voller Kanal −30 %, sonst +10 %/s), QP 18–44
  (gröber über dem Ziel oder bei vollem Kanal, sofort +2 bei einem Bild über dem Doppelten seines Anteils – Bewegung nach
  Standbild –, feiner nur wenn Bilder fließen und klein sind). 41,8 dB bei ≈ 19–36 Mbit/s gegen 38,9 dB bei 8,7 Mbit/s
  mit der Steuerung des Encoders (Testschalter `globalThis.__rindrVideoRateControl`). VP9 behält seine Steuerung (nutzt
  die Rate; Standard-Ansicht 35,7 dB, 30/s). Die Datenrate eines laufenden Encoders lässt sich ohne Schlüsselbild ändern
  (gemessen); ein nicht kodiertes Bild braucht kein Schlüsselbild danach (die Kette des Encoders bleibt). Was beim
  Drehen in HQ grob aussieht, ist die Entwurfsvorschau selbst (35 % Auflösung, 1–2 Samples, Kuwahara-Filter) – das Video
  gibt sie wieder. Mit `?remote&debug` zeigt die Oberfläche unten links Größe, Format, Bilder/s (kodiert → gezeigt),
  Rate (gesendet/Ziel), Verworfene (Kanal/Encoder), Faktor, QP (`videoStats` der Engine).
- Video bei voller Leitung (zwei Rechner): `channelTransport.backlog` (wartende Nachrichten + Bytes im Puffer, Videokanal
  mit 512 KB Puffer); wartet mehr als das Bild unterwegs, lässt die Engine Bilder aus und schickt danach ein
  Schlüsselbild (`congested` in `startVideoSender`) – sonst reihte sie jedes Bild ein und die Oberfläche sah ein immer
  älteres. Der Decoder der Oberfläche verwirft Zwischenbilder, wenn mehr als 3 warten, und holt ein Schlüsselbild
  (`onBehind` → `video.keyFrame`). Die Messung mit gedrosseltem Kanal im Test-Browser taugt nicht (Engine und Oberfläche
  teilen dort einen Renderer-Prozess, die Drossel bremst beide).
- Mauszeiger: die Engine meldet den Zeiger ihrer Leinwand (`cursor`, z.B. Fadenkreuz bei Fokus/Licht per Klick), das
  Video der Oberfläche übernimmt ihn (`remote-hidpi-test.cjs`).
- HiDPI: die Oberfläche fordert ihr Pixelverhältnis an, bis zur Grenze des Hardware-Encoders der Engine
  (`hardwareVideoLimit`, mit `hello`). Chrome auf Windows kodiert H.264/HEVC in Hardware nur bis 1080p (die Karte könnte
  mehr) – darüber nur Software. Gemessen (wechselndes Bild): 1080p Hardware 20 ms je Bild, Software 1080p 38 ms, 1440p
  68 ms, 4K 145 ms. Darum bleibt das Video bis 1080p; offen: scharfes Standbild in voller Auflösung, wenn die Kamera ruht
  (Software, einzelnes Schlüsselbild), oder Kacheln ≤ 1080p mit mehreren Hardware-Encodern.
- Offen (Browser): neben einer Engine-Seite im selben Browser-Prozess wird bei anderen Seiten kein asynchrones Kompilieren
  mehr fertig (eine frische Seite: Adapter und Gerät ja, `createComputePipelineAsync` nie – auch ohne Oberfläche und Video;
  neben einer App-Seite nicht). Ein Render-Client-Tab neben der Engine hing deshalb beim Laden der Szene (Node-Graphen
  backen). Ursache nicht weiter eingegrenzt (Szenen-Zustand identisch, Ruhezustand gleich). Darum: kein „Client-Tab öffnen“
  auf der Oberfläche; Render-Slaves laufen in einem eigenen Browser-Prozess (`clients/`: eigenes Profil) oder auf einem
  anderen Rechner – geprüft mit `remote-slave-test.cjs` (`SLAVE_PORT`: Slave in einer zweiten Chrome-Instanz): Kopplung über
  die Einstellungen der Oberfläche, 77/77 Buckets vom Slave, PNG auf der Oberfläche.
- Fallstrick: die Engine-Seite muss sichtbar sein – ein Hintergrund-Tab (oder minimiertes Fenster) zeichnet keine Bilder,
  es kommt kein Video (im Test: Engine in eigenem Fenster, `Target.createTarget` mit `newWindow`). Für einen
  Render-Rechner: Chrome mit `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding` (wie `clients/`).
- Zwischen zwei Rechnern läuft das Video über einen eigenen Datenkanal (`rtc.js` `createOffer({ extra: ['video'] })` /
  `answerOffer(code, { extra })` → `channels.video`): eine große Datei auf dem Hauptkanal hält die Bilder nicht auf.
- Kopplung zweier Rechner geprüft mit `tests/render-split/remote-pair-test.cjs` (Oberfläche `?remote` zeigt den Link, die
  Engine-Seite daraus den Antwort-Code, der in die Oberfläche geht – WebRTC-Datenkanal statt BroadcastChannel: Video,
  Scene Graph, Befehle, Drehen). Elemente des Kopplungsfensters mit `data-pair-*` (das Einstellungsfenster hat auch
  schreibgeschützte Felder).
- Prüfweg: `tests/render-split/remote-test.cjs` (Engine + Oberfläche in zwei Fenstern: Video kommt an, Scene Graph
  gespiegelt, Zeilen-Klick wählt in der Engine, Ziehen dreht, Rad zoomt, Tasten 2/3, Klick ins Modell wählt).
- Eigenschaften-Panel auf der Oberflächen-Seite: dasselbe `properties.js`. Rückgängig nimmt die Engine auf
  (`panel-params.js` `set(…, { undo })`, Sonderfälle als Engine-Befehle). Die Engine braucht kein Panel: viewer.js
  `panelCtx` (womit das Panel arbeitet – auch ohne Panel da) beantwortet Lesen und Befehle. Das Panel der Oberfläche
  bekommt einen ctx aus dessen Form (`panelShape`); welche Aufrufe lesen: `PANEL_READS`. Lesen: aus geholten Werten –
  `render(fn)` baut das Panel, holt was gelesen wurde und fehlte (`panel.read`, ein Aufruf für alle) und baut erneut, bis
  nichts mehr fehlt (wenige Runden – was ein Panel liest, hängt von schon Gelesenem ab); eine neue Auswahl (`toUi.panel`)
  leert den Zwischenspeicher. Befehle: `panel.write`, danach alle gelesenen Werte neu. Werte, die sich in der Engine
  ändern, holen die Meldungen gezielt neu (`cameraValues` → `params.camera`, `focusValues` → `params.dof`,
  Gizmo `panelRefresh` → `params.transform`/`params.partSize`, `environmentPreview` – je Art eine Anfrage zugleich,
  beim Drehen sonst ein Stau). Neuaufbau = `panel.reshow` (die Engine meldet die Auswahl neu), Umgebungs-Vorschau als
  Pixel (`panel.preview`), BIM-Eigenschaften auf Abruf (`panel.bim`). Material-Panel ebenso über `materialHooks`
  (viewer.js, ohne Panel da), Vorschauen über `material-thumbs.js` als eigenes Engine-Modul. Geprüft: beide
  Panels gleich (Umgebung, Licht, Modell, Kamera, Schnittebene, Lichter-Ordner), Regler und Rückgängig wirken in der
  Engine. Grenzen: Fenster, die ein Panel-Knopf öffnet (HDRI-/IES-Editor, Dateiwahl für .ies), erscheinen auf der
  Engine-Seite; „Pose speichern“ gibt die neue Pose nicht sofort zum Umbenennen frei.
- Material-Panel auf der Oberflächen-Seite: dasselbe `material-panel.js` auf einem Spiegel des Material-Managers
  (`remote/materials-mirror.js`): die Engine schickt bei jeder Änderung des Managers (einmal je Aufgabe) die
  Beschreibungen ohne Textur-Objekte (`render.maps` nur als Schlüssel) und die Nutzungszahlen; Namensgleiche und der
  JSON-Export entstehen im Spiegel. Befehle gehen an die Engine (`materials.call`), was das Panel sofort zeigt (Name,
  Parameter, ein neues Material) gilt im Spiegel schon vorher; die ID eines neuen Materials (neu, Kopie, aus der
  Bibliothek) vergibt die Oberfläche (das Panel öffnet es sofort – `fromLibrary(…, { id })` im Manager). Haken des
  Panels (Zuweisen, Objekte auswählen, Duplikate zusammenfassen …) als Engine-Befehle (`materials.hook`). Vorschauen:
  Beschreibungen mit `engine/material-previews.js` auf dem Spiegel, gerendert von der Engine (`previews.request` – ein
  schon fertiges Bild schickt sie sofort), Bilder als Bytes → Objekt-URLs. Fallstrick: Getter mit `Object.assign`
  übernehmen nur ihren Wert (`list` blieb leer) – `Object.defineProperty`. Grenze: MaterialX-Export/-Import
  öffnen sich auf der Engine-Seite.
- Einstellungen auf der Oberflächen-Seite: dasselbe `setup-menu.js` + `ui/setup-gui.js`, Zahnrad in der Leiste; die
  Render-Einstellungen per Name von der Engine (`setup.state`, `setup.option`, `setup.hq`, `setup.tessellation`, nach
  `toUi.settings` neu gelesen); KI- und BIM-Einstellungen gehören dem Browser der Oberfläche (wie in der App).
  Die Render-Clients gehören der Engine (sie ist der Master): „Distributed Rendering“ ist dasselbe
  `buildDistributedSection` auf einer Kopie ihres Zustands (`dist.state`, neu gelesen nach `toUi.dist`), Schalter als
  Befehle (`dist.setRenderLocal`, `dist.setBucket`, `dist.cancel`). „Rechner koppeln“ läuft über die Engine – ihr
  Angebot, ihre Verbindung trägt den Client (`dist.offer`/`dist.accept`, in settings.js über `api.pair`); „Client-Tab
  öffnen“ nur, wenn die Engine im selben Browser läuft (`?remote=<Sitzung>` – ein Tab erreicht nur einen Master dort).
- Hinweise und Dialoge: `showNotice`/`confirmDialog`/`choiceDialog` in viewer.js gehen über `toUi.notice/confirm/choice`.
  Mit verbundener Oberfläche zeigt die Engine-Seite den Hinweis weiter selbst und schickt ihn mit (Knöpfe als Beschriftung,
  ihre Rückrufe bleiben auf der Engine und werden per Index ausgelöst – `notice.action`; `close` schließt beide); Dialoge
  beantwortet dann die Oberfläche (der Aufruf `dialog` der Engine an die Oberfläche liefert die Antwort). Geprüft: eine
  kaputte Datei auf die Oberfläche gezogen → Fehlerhinweis der Engine auf beiden Seiten.
- Leiste der Oberflächen-Seite: Rückgängig/Wiederholen/Zurücksetzen und Explosion als Engine-Befehle (`command`), ihr Zustand
  über `toUi.tool(name, …)` (viewer.js `toolSetters`); Rendern = Export-Dialog (`image-export.js`) auf der Oberfläche,
  das Bild rendert die Engine (`export.image`, verlustfrei als PNG; nicht transparent als Leinwand – PNG/JPG macht der
  Dialog); GLB-Export und andere Dateien der Engine über `toUi.download(file)` (mit verbundener Oberfläche nur dort);
  Oberfläche ausblenden und Vollbild auf der Oberflächen-Seite selbst. Geprüft: Explosion an (Knopf zeigt den
  Engine-Zustand), Rückgängig, GLB- und PNG-Download auf der Oberflächen-Seite.
- Rechtsklick-Menü: viewer.js öffnet es über `toUi.quadMenu(x, y, panels)`; mit verbundener Oberfläche zeigt diese es an
  ihrem Zeiger (Rechtsklick im 3D-Bereich oder auf einer Scene-Graph-Zeile – `treeMenu` per Schlüssel, viewer.js
  `treeContextMenu`), die Rückrufe der Einträge bleiben auf der Engine (`quadMenu.action` per Index). Geprüft: Menü im
  3D-Bereich → „Drehen“ stellt den Gizmo der Engine um; Menü auf einer Zeile → „Auswahl ausblenden“ blendet das Teil aus.
- Verteiltes Rendern und Licht-Passes (EXR/PSD, transparentes PNG) aus dem Export-Dialog der Oberfläche: die Engine
  rendert (`dist.render`, `dist.passes` – als Master mit ihren Render-Clients oder allein), die Datei kommt als Bytes
  zurück, die Oberfläche speichert sie (`encodeLayered` in viewer.js liefert die Datei statt sie selbst
  herunterzuladen – in der App speichert ebenso der Dialog). Fortschritt und ✕ über die HQ-Anzeige wie beim Bild;
  Fehlernamen gehen über den Kanal mit (`link.js`: ein Abbruch bleibt `AbortError`, der Dialog meldet ihn nicht).
  Geprüft (`remote-export-test.cjs`: Engine headless + Render-Client-Tab + Oberfläche): Client in der Liste der
  Oberfläche, EXR (`v/1`) und PSD (`8BPS`) sowie ein verteiltes PNG als Download auf der Oberfläche (der Client-Tab
  blieb dabei mehrfach im Kompilieren hängen – Übernahme hängender Buckets, docs/distributed.md „Master“).
- Offen: Szene speichern/laden (in der App noch ausgeschaltet).

**Stufe 5 – Bucket-Rendering auf der Engine (Betriebsart 2).** Render-Client = Engine ohne Oberfläche; Szene auf den
Clients behalten, nur Änderungen schicken (offener Punkt aus `docs/distributed.md`).

Stand Stufe 5: Clients behalten Szene und Dateien zwischen Aufträgen (Master schickt nur fehlende Dateien + Zustand –
docs/distributed.md). Ein Render-Client ist die Engine mit seiner Statusseite (`?render-client`), die Oberfläche fehlt dort
schon. Offen: aufbereitete Szenendaten statt Originaldateien (docs/distributed.md Punkt 2).

**Stufe 6 – Render-Rechner als Programm.** Paket wie der Test (Chrome/Edge im Hintergrund + Starter), später native
Engine mit Hardware-Raytracing (`tests/render-server`, RayQuery 1,2–12×).

Stand Stufe 6: Render-Rechner-Starter in `clients/` – Windows `clients/windows/RINDR-Render.exe` (Quelle
`rindr-render.cpp`, gebaut mit `build.bat` – sucht Visual Studio und das installierte C++-Toolset; aus WSL immer mit `clients/windows/build-wsl.sh`: `cmd.exe` baut nicht in einem WSL-Pfad, das Skript baut im Windows-Temp-Ordner (`rindr-render-build`) und legt Exe samt `tint.exe`, `dxc.exe`, `dxcompiler.dll`, `dxil.dll` nach `clients/windows` – ohne die Werkzeuge daneben läuft die Exe ohne Beschleuniger; Exe und Werkzeuge sind nicht in git),
Linux `clients/linux/rindr-render.sh` (→ `rindr-render.py`, unten); je eine `LIESMICH.txt` (deutsch) und `README.txt` (englisch, inhaltsgleich – Änderungen in beiden nachziehen). Beide nehmen den Kopplungs-Link (als Argument oder
eingefügt) und erkennen daran, was dieser Rechner wird: `…?engine#pair=…` die Engine eines entfernten 3D-Fensters,
`…?render-client#pair=…` ein Render-Slave des verteilten Renderns (Link aus „Rechner koppeln …“ des Masters, auch auf der
Oberfläche eines entfernten 3D-Fensters). Öffnen ihn in Chrome/Edge (Linux: erster Chromium-Browser, `RINDR_BROWSER`, WebGPU
über Vulkan) als eigenes App-Fenster mit eigenem Profil je Art (Engine und Slave auf einem Rechner: getrennte Prozesse), Hochleistungs-GPU (`--force_high_performance_gpu`,
`--use-webgpu-power-preference=default-high-performance`) und ohne Drosselung im Hintergrund
(`--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling` – sonst
steht das Video, wenn das Fenster verdeckt ist); listet die GPUs der Sitzung (Remotedesktop-Hinweis), Browser im
Job-Objekt (Fenster schließen beendet alles). `--base <adresse>`: die Render-Seite von einer anderen Adresse (der
Render-Rechner erreicht die der Oberfläche nicht immer – die Seiten sprechen nur über WebRTC); `--print` zeigt nur den
Browser-Befehl (Prüfweg der Link-Erkennung). Kein Node, kein eigener Server. Links fremder Adressen (beide Starter): nur Adressen
der Liste des Beschleunigers (`so.origins` der Exe bzw. `TRUSTED` in rindr-render.py, `:*` = jeder Port; dazu `--base` bzw.
die öffentliche Adresse) öffnen sich, wie sie sind – sonst nimmt der Starter nur den `#pair=`-Code und öffnet ihn auf der
eigenen RINDR-Adresse. Grund: ein untergeschobener „Kopplungs-Link“ öffnete sonst eine beliebige Seite im Fenster des
Programms – mit Zugang zum Beschleuniger (Exe) bzw. zur Brücke samt Token und ohne Rückfrage ins lokale Netz (Linux).
Geprüft: Linux mit `--print`, die Exe-Logik wortgleich in einem g++-Prüfprogramm (Scratchpad) – auch
`rindr.dev.dasachtegebot.local.boese.example`, `localhost.boese.example:80`, `localhost:43x` gehen auf die eigene Adresse.

**Linux-Starter** (`clients/linux/rindr-render.py`, gestartet über `rindr-render.sh`; Python 3, nur Standardbibliothek): dieselben
Rollen wie die Exe ohne deren HQ-Beschleuniger – ohne Argument das RINDR-Fenster, ein Kopplungs-Link, `--node`, `--manager`,
`--farm`, `--base`, `--print`, `--gpus`, `--debug-port`. Fenster sind App-Fenster eines Chromium-Browsers (Profil je Rolle
unter `~/.local/share/rindr-render/<app|engine|client|node|manager>`). Statt des WebView2-Kanals spricht die Seite mit dem
Programm über einen WebSocket auf 127.0.0.1 (`?bridge=<port>.<token>`, `src/scripts/native/host.js`: `nativeHost()` liefert
`chrome.webview` oder die Brücke mit denselben Nachrichten als JSON-Text, `openChannel()` den Kanal „relay“ des Managers als
eigenen WebSocket `/rindr-host/relay`); das Programm nimmt nur Seiten mit dem Token (Vergleich zeitkonstant) und der Herkunft eines
geöffneten Fensters; den Token bekommen nur Fenster vertrauter RINDR-Adressen (siehe oben). Rest-Risiko: der Token steht in
der Kommandozeile des Browsers (`ps` – andere Nutzer desselben Rechners könnten die Brücke bedienen: Fenster vertrauter
Adressen öffnen, Knoten koppeln; keine Dateien, keine Befehle). Netz wie die Exe (UDP/TCP 39840, WebSocket 39841) – Viewer, Knoten und Manager beider Starter finden einander.
Die App-Seite verbindet sich gleich beim Start (`app.js`): das Programm endet, wenn kein Browser-Prozess und keine Seite mehr
da ist (nach 30 s Anlauf – ein schon laufender Browser mit demselben Profil übernimmt das Fenster, sein Prozess endet
sofort). Doppelklick im Dateimanager: kein Terminal – Ausgabe (auch die des Browsers) nach `log.txt` bzw. `log-node.txt`/
`log-manager.txt`, Fehler als Dialog (kdialog/zenity/notify-send); aus einem Terminal eingefügte Links öffnen weitere
Fenster. Fallstricke: die alte Fassung fragte den Link per `read` ab – per Doppelklick ohne Terminal EOF, stiller Abbruch;
TCP-Ports mit SO_REUSEADDR (sonst schlägt ein Neustart kurz nach einer Kopplung an TIME_WAIT fehl – einen zweiten Listener
lässt Linux trotzdem nicht zu, ein zweiter Knoten scheitert schon am UDP-Port); Wayland-Sitzung → `--ozone-platform=x11` (XWayland; Chromium 159 nutzt für WebGPU unter Linux Vulkan auch ohne
`--enable-features=Vulkan`, mit Wayland-Fenstern: leeres Fenster, Grafikmüll beim Verschieben – geprüft unter KDE/Wayland,
NVIDIA 620); WebGPU mit `--enable-features=Vulkan` ohne `--enable-unsafe-webgpu` (das zeigt in jedem Fenster eine
Warnleiste „nicht unterstütztes Befehlszeilen-Flag“; ohne beides keine Karte) – `--unsafe-webgpu` schaltet es für ältere
Browser wieder ein; `--disable-features=LocalNetworkAccessChecks`
im eigenen Profil (die https-Seite erreicht 127.0.0.1 ohne Rückfrage). Prüfweg (Scratchpad): Schein-Browser
(`RINDR_BROWSER`, merkt sich die URL) + Python-Clients als Seiten – Suche, Kopplung mit/ohne richtiges Farm-Passwort,
falsches Token/Herkunft abgewiesen, „open“, Manager-Weiterleitung beider Richtungen (3 MB binär); dann Chromium headless
(`--use-angle=vulkan`) gegen die lokale Seite: Viewer koppelt den Knoten von selbst, ein Viewer-WebSocket auf 39841 bekommt
das „welcome“ der Manager-Seite samt Knotenliste.

Shader-Cache der WebView2 (Fenster der Exe): Die Seite kompiliert den Megakernel auch selbst (~20 s, parallel zum Beschleuniger, dessen Kernel aus `%LOCALAPPDATA%\RINDR-Render\kernels` in ~0,3 s kommt; HQ wartet nicht darauf – unten „Megakernel der Exe zuerst“). Chromium hält den WebGPU-Cache im GPU-Prozess im Speicher (6 MB; der Schalter für die Größe erreicht den GPU-Prozess nicht) und füllt ihn beim Start vom Plattencache, neueste Einträge zuerst – ist die Platte größer als der Speicher, verdrängen die alten die neuesten: jeder Start kompilierte den aktuellen Megakernel neu (je Variante ~1,1 MB). Darum startet die Exe die WebView2 mit `--enable-features=AggressiveShaderCacheLimits` (Speicher 12 MB) und `--gpu-disk-cache-size-kb=3072` (Platte 6 MB): die Platte verdrängt die ältesten, alles darauf passt in den Speicher – die zuletzt benutzten ~4–5 Kernel-Varianten kommen nach einem Neustart aus dem Cache (geprüft: 7 Varianten, Neustart → die neuesten 4 ohne Kompilieren, fertig nach 5–8 s statt ~21 s). Verworfen: nur `--gpu-disk-cache-size-kb` groß (Platte wächst, Speicher bleibt 6 MB – noch mehr verloren), `--gpu-program-cache-size-kb` (gilt nur für GL-Programme). Im Browser ohne Exe gilt Chromiums Voreinstellung.

**Stufe 7 – HQ-Beschleuniger (nativ).** RINDR-Render.exe rechnet den Megakernel des Pathtracers mit Hardware-Raytracing
(D3D12, DXR 1.1 Inline-RayQuery). Fenster: mit WebView2 (Laufzeit auf Windows 10/11 vorhanden; `native/webview.cpp`) öffnet die
Exe RINDR in eigenen Fenstern (Profil `%LOCALAPPDATA%\RINDR-Render\window`, dieselben Chromium-Schalter wie für Chrome,
`--devtools` für F12, `window.open` ebenfalls als eigenes Fenster) – der Beschleuniger dann über einen Kanal je Seite statt des
WebSockets: zwei Ringe zu je 256 MB im geteilten Speicher (`CreateSharedBuffer` → `PostSharedBufferToScript`, Kopf: Leseposition
des Empfängers als double), je Nachricht nur `{o, n, w}` über `postMessage`/`PostWebMessageAsJson` (`WindowLink` in
`native/window-link.js` – für den übrigen Code ein WebSocket; im Dienst ein `service::Link` wie der WebSocket eines
Browser-Tabs). Benannte Kanäle je Fenster: `{op:'connect', name}` – „accel“ (ohne Namen, 256 MB je Richtung) bedient der
Beschleuniger, andere (64 MB) das Programm über `Options::onChannel`, Meldungen mit `c: name` (der Render-Manager: „relay“ –
docs/distributed.md „Render-Manager“).
Gemessen (Beispielszene, 1578 × 844): Szene hinüber 0,5–0,7 s statt 5–6 s (≈ 480 MB/s statt 60–75), Zwischenbild zurück
54 ms statt 130–170, 46–47 Samples/s; frische Seite, 128 Samples: erstes Bild 4,1–4,3 s (nur Browser 4,4–4,5), jedes weitere
1,7 s statt 3,1–3,4. Die Übertragungsrate misst der Beschleuniger selbst (`bytesPerMs`, Startwert je Kanal) – die Abwägung
`worthIt` nimmt sie. Ohne WebView2 oder mit `--browser`: Chrome/Edge als App-Fenster wie zuvor. Der WebSocket bleibt für
Browser-Tabs (`service::listen`). Windows-Programm ohne Konsole (`/SUBSYSTEM:WINDOWS`, Einstieg `wmain`): Start ohne
Argument öffnet RINDR im Fenster (`--base`, sonst die öffentliche Adresse) mit `?native`; ein Kopplungs-Link als Argument
nur dessen Fenster. Weitere Kopplungs-Links fügt man in RINDR ein (Einstellungen > Distributed Rendering > „Dieser Rechner
als Render-Rechner“, nur in einem Fenster der Exe – `serveBox` in `distributed/settings.js`): die Seite schickt
`{op:'open', url}`, die Exe öffnet das Engine-/Render-Client-Fenster, ebenfalls mit `&native` (Origins der geöffneten
Fenster erlaubt `service::allowOrigin`), Antwort `{op:'opened'}`. Ausgabe: aus einer Eingabeaufforderung dorthin
(`AttachConsole`), umgeleitet (Pipe/Datei – Tests) dorthin, sonst `%LOCALAPPDATA%\RINDR-Render\log.txt`; was der Nutzer
sehen muss (kein WebView2/Browser, Port belegt), als Meldungsfenster (`fail`). Programm-Icon `clients/windows/rindr.ico`
(aus `public/favicon.svg`, 16–256 px) über `rindr.rc`: Explorer, Taskleiste, Titelleiste (`hIconSm`), Infobereich.
Hell/dunkel wie Windows („App-Modus“, `AppsUseLightTheme`; `native/theme.cpp`): Titelleiste per DWM
(`DWMWA_USE_IMMERSIVE_DARK_MODE` 20, ältere Windows-10-Stände 19), Menüs (Systemmenü, Infobereich) über uxtheme
`SetPreferredAppMode` (Ordinal 135, nicht dokumentiert – fehlt es, bleiben nur die Menüs hell); Wechsel bei offenem Fenster
über `WM_SETTINGCHANGE` „ImmersiveColorSet“, das Menü im Infobereich liest die Einstellung beim Öffnen.
Das letzte geschlossene Fenster beendet das Programm. `--service`: nur der Beschleuniger (normaler Browser-Tab mit der
Einstellung), ohne Fenster – Symbol im Infobereich mit „Quit“ (`native/tray.cpp`). Die Seite versucht mit `?native` bis zu 8 s lang zu verbinden (die Exe startet parallel). Linux: gleiches Verhalten mit dem
installierten Chrome/Chromium, Kernel über Tint → SPIR-V (Vulkan, Ray-Query), WebSocket bleibt. Reihenfolge der Ausbaustufen: (1) lokal, Vollbild ✓,
(2) entfernte Engine nutzt ihn (Exe mit Engine-Link: `&native` ✓, ungetestet auf zwei Rechnern), (3) Render-Slave mit
aufbereiteten Szenendaten übers Netz, (4) Linux (Vulkan).
- Aufteilung: die Seite bleibt das Gehirn (Szene, Materialien, Kernel-WGSL, Bildkette, Entrauscher); die Exe ist eine
  kleine entfernte GPU hinter einem WebSocket auf 127.0.0.1 (Ports 39821–39824, `service::PORTS`; 47821 war auf dem
  Testrechner trotz freier Anzeige nicht bindbar – WSAEADDRINUSE) mit Origin-Liste (feste Adressen, localhost, die Adresse
  des Links, `--allow-origin`). Protokoll `clients/windows/native/service.h`: Ressourcen per Schlüssel, Schreiben,
  Kopieren, Kernel (WGSL), Dispatch mit Binding-Liste – mehrere Seiten gleichzeitig (App-Fenster + eingefügte Links, ein
  Browser-Tab): ein Thread je Seite, Schlüssel mit Präfix `c<n>:`, eigene BLAS/TLAS je Seite, eine Sperre um die GPU,
  Kompilieren außerhalb der Sperre (bis dahin bediente der Dienst nur eine Seite – die zweite gab nach 5 s auf) (einmal je Liste als „Set“, danach nur die Nummer), Lesen
  (`half`: Float-Daten als Float16), Sync mit GPU-Zeit.
- Exe (`clients/windows/native/`): `ws.cpp` (WebSocket-Server, Winsock + bcrypt), `kernel.cpp` (WGSL → `tint.exe` →
  HLSL, Namen von Intrinsics als lokale Variablen umbenannt, RT-Patch (`raycastFirstHit` und `raycastShadow` als
  Inline-RayQuery – unten „three-gpu-pathtracer 0.0.30“), → `dxc.exe`
  cs_6_5 – Ray Query braucht 6.5; 6.6 kennt die D3D12-Laufzeit erst ab Windows 11 (Windows 10 antwortet `E_INVALIDARG`),
  6.5 Windows 10 ab 2004. Tint bietet 6.4 oder 6.6 an – das HLSL des Pathtracers ist für beide gleich (alle Kernel
  verglichen), DXC übersetzt alle für `cs_6_5`, Bild pixelgleich; verworfen: die D3D12-Laufzeit als DLL beilegen (Lizenz
  mit Weitergabe-Bedingungen, unnötig); Cache je WGSL im Prozess), `gpu.cpp` (Ressourcen, Root-Signatur je Kernel aus den Registern, Deskriptor-Ringe,
  Zustände, Command-Lists ohne Warten mit drei Allocatoren, Upload-Arena je Liste – ein `CreateCommittedResource` je
  Uniform-Schreiben kostete ~1 ms je Dispatch –, BLAS/TLAS aus den BVH-Puffern der Szene, neu gebaut, wenn einer
  geschrieben wurde; Pipeline des Treibers außerhalb der GPU-Sperre – `createKernel`, eingetragen mit `addKernel`). `build.bat` kopiert DXC aus dem Windows-SDK und `tint.exe` (`%TINT_EXE%`, gebaut mit
  `clients/windows/tint/build-tint.bat` – Dawn, nur WGSL-Leser + HLSL-Schreiber; `shim/atlbase.h` ersetzt ATL).
- Seite (`src/scripts/native/accelerator.js`, geladen von `runtime.js` vor dem Renderer – nur wenn gewollt: Einstellung
  „HQ-Beschleuniger“ je Browser, wirkt nach Neuladen, oder `?native`): Hooks auf den WebGPU-Objekten (Puffer bekommen
  `COPY_SRC`). Die Ressourcen des Megakernels werden gespiegelt – einmal kopiert (Übergabe, sobald die Exe den Kernel hat:
  eine nach der anderen), danach CPU-Schreibvorgänge und Kopien zwischen gespiegelten Ressourcen mitgeschickt.
  Übersetzen: bestellt, sobald der Browser das Shader-Modul des Megakernels anlegt (parallel zu seinem eigenen Übersetzen);
  die Exe hält Kompilate auf der Platte (`%LOCALAPPDATA%\RINDR-Render\kernels`, Schlüssel SHA-256 über WGSL, RT-Patch,
  Format und Größe/Datum von tint.exe/dxc.exe, höchstens 64) – erster Start Tint 0,6 s + DXC 7 s, danach 0,2 s (Pipeline:
  der Treiber cacht selbst). Übergabe der Szene: in Paketen bis 256 MB (je Paket ein Submit, alle Staging-Puffer sofort
  gemappt – einzeln wartete jedes `mapAsync` hinter den Samples des Browsers: 45 MB/s), gesendet direkt aus dem gemappten
  Speicher in Nachrichten ≤ 4 MB (Texturen nach Ebenen/Zeilenbändern) mit Zeitscheiben (alle 8 ms eine Pause – ohne fror
  die Seite sekundenlang ein); effektiv ≈ 60–75 MB/s. Ob sie sich für das laufende Bild lohnt, entscheidet `worthIt`
  (pathtracer.js): Restzeit des Browsers (eigene Rate ab dem 2. Sample über ≥ 1 s – `samplesPerSecond` der Bibliothek
  zählt ab dem Neustart samt Kompilieren, die ersten Samples sind langsamer) gegen die doppelte Übertragungszeit; Buckets
  und endlose Samples immer. Lohnt sie nicht, rechnet der Browser das Bild allein und die Szene geht erst danach hinüber
  (`prefetch` bei Phase „done“ – nicht schon während des Entrauschers, der wurde dadurch langsamer); die folgenden Bilder
  (Kamera, Material) laufen dann über die Exe, nur die Ausgaben werden nachkopiert. Während einer Übergabe rechnet der
  Browser weiter (seine Ausgaben gelten als hier neuer und werden vor dem ersten Dispatch dort nachkopiert). Megakernel-Dispatches im Gültigkeitsbereich (`scope` = nur `backend.update()` des Pathtracers, ohne Orbit) laufen nur
  dort. Jede Spiegelung ist gleich, „dirty“ (hier neuer: vor der nächsten Nutzung dort neu kopiert) oder „exe“ (dort
  neuer: nie von hier überschrieben). Andere Kernel: lesen/schreiben sie exe-Daten im Sample-Schritt → laufen dort mit
  (adaptiver Sampler: Fehlerkarte, Markierung), überschreiben sie exe-Daten ohne sie zu lesen → dort mit, danach gleich
  (Nullsetzen beim Neustart); sonst nur hier. Was ein Kernel schreibt, steht im WGSL (Zuweisung, `&name`,
  `textureStore`) – three.js deklariert Puffer read_write, auch wenn nur gelesen wird; ohne das galt die ganze Szene als
  geschrieben (9 GB Uploads). Rücklesungen des Browsers (Kopie aus exe-Daten in einen Lesepuffer) füllt `mapAsync` mit den
  Daten der Exe (adaptive Zähler).
- Bild: nach jeder Runde (Frame) `endRound`, höchstens 2 Runden unterwegs; das Zwischenbild kommt als Float16 in die
  Ausgabetextur zurück (alle 250 ms, seltener wenn es lange dauert – höchstens ~20 % der Zeit), nach dem letzten Sample
  exakt samt allem, was dort neuer ist (danach Entrauscher wie gewohnt). Solange Runden/Rückholen laufen, zeigt `render()`
  nur das Bild (`pt.pause`) – nicht beim Drehen (dort rechnet der Browser selbst; Warten zeigte einen Takt lang sein noch leeres
  Bewegungsbild: schwarzes Aufblitzen). Nach einem Neustart deckt die Raster-Ansicht das Bild ab, bis das erste Bild der Exe
  zurück ist (`accelCover`; das erste Zurückholen sofort nach der ersten Runde – `soon`); ein Zwischenbild, das erst nach Beginn
  des Drehens oder nach einem weiteren Neustart ankommt, wird verworfen (`wanted`). Vorher ~150 ms Schwarz nach jedem
  Neustart (die Überblendung zählt die Samples schon beim Abschicken). Prüfweg: `tests/render-split/flash-watch.cjs`
  (das Fenster der Exe mit `--debug-port`: Helligkeit jedes gezeichneten Bilds samt Zustand – nur Takte mit Zeichnen zählen,
  sonst liefert das Auslesen der WebGPU-Leinwand Schwarz). Buckets (`renderRegion`, nicht mit Licht-Passes): Ergebnis direkt aus der Exe. Verlust der
  Verbindung oder ein Fehler dort → `lostListeners` → Neustart des Bildes im Browser.
- Verworfen: Weiterleiten des ganzen Bildes per Video/Tiles statt WebGPU-Ebene (dann wäre die Bildkette doppelt);
  „Kernel, die exe-Daten lesen, laufen dort“ ohne Eingrenzung auf den Sample-Schritt – erfasste die Bildkette
  (Kuwahara, Überblendung), deren Texturen wurden laufend kopiert, der Browser lief aus dem Speicher für Lesepuffer.
- Messung mit three-gpu-pathtracer 0.0.28 (RTX 3080, Beispielszene 1600 × 900, Kamera ruht, `tests/render-split/native-rate-test.cjs`; mit 0.0.30 siehe unten): Browser
  14 Samples/s, Beschleuniger 39 Samples/s (Exe zu ~80 % ausgelastet; ~10 ms je Dispatch). Buckets 32 Samples:
  128 px 34 ms statt 49–84 ms, 256 px 71 ms statt 114–163 ms. Bild gegen Browser 0,03 % mittlere Abweichung
  (Hardware-Dreieckstest statt Software-BVH: einzelne Ausreißer an anderer Stelle; Browser gegen Browser bitgleich).
  Alltag (`native-done-test.cjs`, frische Seite, 128 Samples bis fertig): erstes Bild wie ohne Beschleuniger (5–5,5 s;
  vor `worthIt` 8–12 s), danach Übertragung im Hintergrund (Seite bleibt bedienbar: längste Aufgabe < 100 ms); zweites Bild
  2,8–2,9 s statt 3,2–3,4 s – bei dieser kleinen Szene wenig, der Gewinn wächst mit schweren Materialien, Auflösung und
  Samplezahl.
- three-gpu-pathtracer 0.0.30 / three-mesh-bvh 0.10 (Megakernel neu geschrieben, `docs/pathtracer.md` „Bibliothek und RINDRs Anpassungen“):
  - Datenlayout: ein gepackter Geometrie-Puffer `bvh_geometry` (je Geometrie ein Index- und ein Vertex-Block, Dreiecks-
    und Vertex-Indizes relativ dazu; Vertex-Stride nach `attributeLayout`, die Position zuerst), Objekt-Datensätze
    `bvh_objects` (Matrix, Inverse, `visible`, `indexOffset`, `attributesOffset`, `materialIndex`, `visibleToShadowRays`,
    RINDRs Wörter 37/38, Farbe), Materialien mit RINDRs angehängten Feldern (Größe wechselt je Szene: 1584 Byte in der
    Beispielszene). Die Exe liest Offsets und Größen aus dem WGSL des Kernels (`kernel::RtLayout`: Layout-Regeln von WGSL
    für die Structs, Stride aus `bvh_getVertexPosition`) – kein festes Layout mehr in C++. Fallstrick: `std::regex` über
    den ganzen Kernel (170 KB) brauchte Sekunden – Suche per Text.
  - BLAS je Dreiecksbereich einer Geometrie (Instanzen teilen ihn), Vertex-Puffer = Vertex-Block mit dessen Stride.
    Wolle (`fogVolume` 4) und Haar (Wort 38): Boxen = die Blätter der eigenen BVH des Objekts – RINDRs `getBVH`-Hülle
    (`pt-shading.js`) hat deren Grenzen schon um Fasern bzw. Radius wachsen lassen; der Kernel prüft die Dreiecke des
    Blatts mit seiner Routine. Vorher rechnete die Exe Boxen je Dreieck aus Faserlänge und Radius nach (doppelte
    Kenntnis der Fasern). t41: je Objekt das erste Dreieck bzw. wo seine Blätter (Offset, Anzahl) beginnen.
  - Opak (die Hardware entscheidet allein): Seite 0/1, nicht transparent, kein Alpha-Test, `fogVolume` 0 (keine Medien,
    Wolken, Wolle, Splat-Box), sichtbar für Schattenstrahlen. Alles andere: jeder Kandidat durch `intersectRange` bzw.
    `intersectShadowRange` des Kernels (mit RINDRs Patches: Wolle, Haar, `CURVE_SKIP`, Splat-Box per `getHitOpacity`,
    Alpha). Ein opaker erster Treffer wird aus den Werten der Hardware geschrieben (Abstand, Baryzentrische – wie die
    Dreiecks-Routine) statt das Dreieck noch einmal zu testen: eine Dreiecks-Routine weniger je Aufrufstelle – Glas-Kernel (4 Stellen
    `raycastFirstHit`, 1 `raycastShadow`) DXC 45 → 7,5 s, Pipeline des Treibers 38 → 7,6 s; Bild weiter im Rauschen
    (Beispielszene 0,019 % statt 0,009 %, Glas 0,12 % statt 0,07 %: der Abstand der Hardware ist minimal anders, Glaspfade
    biegen dann woanders ab).
  - Schattenstrahlen (`raycastShadow`, seit 0.0.29 eine eigene Traversierung der Bibliothek) ebenfalls per RayQuery:
    `ACCEPT_FIRST_HIT_AND_END_SEARCH`, beide Seiten (wie die Bibliothek), teilweise Verdeckung je Kandidat genau einmal
    (`NO_DUPLICATE_ANYHIT_INVOCATION` an allen Geometrien – sonst zählte ein doppelt gemeldetes Dreieck doppelt).
    Entschieden nach Messung (Beispielszene, Fenster der Exe): 65 Samples/s gegen 39 mit Schatten über den BVH-Code
    (Prüfschalter `RINDR_RT_SHADOWS=0` als Umgebungsvariable der Exe); Preis: das erste Übersetzen dauert länger (s. u.).
  - Seite: `writesOf` sieht die Ausgabe am `textureStore` je Lage (0.0.30 reichte sie an `storeOutput( … )` weiter –
    die Erkennung als Funktionsargument ist mit 0.0.31 entfallen); Rückholen und `_readOutput` mit Lagen (Ausgabe 4 × r32float, je Lage nacheinander, Zeilen
    von oben); die Sample-Zähler zählt seit 0.0.29 ein Kernel auf der GPU (`_measureSampleCounts`, auch außerhalb von
    `update`) – er läuft jetzt im Gültigkeitsbereich, also dort, wo die Exe die Zähler hat (sonst zählte er die alten des
    Browsers: Fortschritt/„fertig“ falsch). Kernel-Cache `rindr-kernel-cache-3`, der Text des RT-Patches und die
    DXC-Argumente im Schlüssel (ein geänderter Patch übersetzt neu).
  - Fallstrick (gefunden mit der Exe, betrifft auch den Browser allein): HQ hing nach einem Neustart während eines langen
    Kompilierens der Bibliothek (Wolke auf dem Sockel im Fenster der Exe – Browser und Exe übersetzen gleichzeitig, der
    Browser brauchte 20–47 s statt 4 s). `_renderFirstSample` rief `update()` der Bibliothek, solange sie noch übersetzte:
    mit laufender Render-Aufgabe prüft `compileKernels` den Stand nie wieder, die Stufe bleibt „compiling“, nichts wird
    gerechnet. Jetzt keine eigenen `update()`-Aufrufe (erstes Sample, Zusatz-Samples, Drehen), solange
    `_pathTracer.compiling`.
  - Pipeline außerhalb der GPU-Sperre: der Treiber braucht beim ersten Mal für einen Megakernel mit RayQuery bis ~40 s
    (danach aus seinem Cache 0,2 s); vorher stand solange jede Seite der Exe. Eine zweite Seite mit demselben Kernel
    nimmt den fertigen.
  - Gemessen (RTX 3080, Fenster der Exe 1578 × 844, Kamera ruht, ohne Entrauscher/adaptiv; Scratchpad `accel-ab.cjs`:
    Samples/s Browser → Exe, Bild nach N Samples gegen den Browser – mittlere relative Abweichung):
    | Fall | Browser | Exe | Faktor | Bild |
    |---|---|---|---|---|
    | Beispielszene | 33,1 | 60,7 | 1,8× | 0,018 % |
    | Kanten (Metall, `edgeRadius` 4) | 43,1 | 89,2 | 2,1× | 0,007 % |
    | Auto (glTF, 16 Samples) | 174 | 401 | 2,3× | 0,04 % |
    | Glas, Glas-Schatten durchlässig | 1,6 | 12,2 | 7,7× | 0,11 % |
    | Glas, Schatten opak (Schattenstrahl der Bibliothek) | 7,3 | 24,5 | 3,4× | 0,06 % |
    | Kaustik | 1,5 | 12,3 | 8,0× | 0,12 % |
    | Wolke (`cloud-white` auf dem Sockel) | 2,2 | 11,6 | 5,3× | 0,04 % |
    | Gaussians (Volumen) | 21,7 | 27,6 | 1,3× | 0,03 % |
    | Wolle (16 Samples bis fertig) | 124 s | 88 s | 1,4× | 0,04 % |
    | Haar (`hair-badger`) | 3,5 | 5,1 | 1,5× | 1,2 % |

    (Beispielszene, Kanten, Glas, Haar mit dem fertigen Stand; die übrigen vor `-Gis` – das kostet auf einfachen Szenen
    5–8 %: Beispielszene vorher 65–66, Kanten 96 Samples/s.)
    Mit three-gpu-pathtracer 0.0.31 (Exe neu gebaut, C++ unverändert; GPU nebenher anderweitig belegt): Beispielszene
    16,0 → 43,2 Samples/s (2,7×, Bild 0,019 %), Glas 1,27 → 8,58 (6,8×, 0,11 %), Wolke 1,76 → 8,28 (4,7×, 0,03 %),
    Kaustik in der Exe 5,9 (0,11 %) – Abweichungen wie mit 0.0.30.
    Licht-Passes (`native-passes-test.cjs`, Bucket 256 × 256, 16 Samples): 203 → 193 ms, Bild 0,024 %, Passes 0,048 %
    (einzeln ≤ 0,3 %); EXR-Job 10,4 → 9,3 s (Entrauschen und Kodieren im Browser). Wolle, Haar, Gaussians gewinnen wenig:
    dort zählt der Fasertest bzw. das Marschieren durch die Splats, nicht die Traversierung.
    Abweichungen: einzelne Pixel, deren Pfad am Hardware-Dreieckstest anders abbiegt (Glas, Haar: viele Flächen
    hintereinander); Mittelwerte gleich, Browser gegen Browser bitgleich. Haar wich zuerst um 3,7 % ab und war 0,13 %
    heller – auch ganz ohne Hardware-Raytracing (Prüfschalter `RINDR_RT=0`: der Kernel mit seiner eigenen BVH, nur von
    der Exe übersetzt): DXC rechnete ohne `-Gis` mit schneller Gleitkomma-Mathematik, das Haar-Modell (viele Fasern,
    chaotische Pfade) driftete. Mit `-Gis` (IEEE-genau, wie der Browser übersetzt) 1,2 % bei gleicher Helligkeit; Haar
    nicht langsamer, einfache Szenen 5–8 % (entschieden für dasselbe Bild wie im Browser).
  - Erstes Übersetzen eines neuen Kernels (Variante je Szene/Funktionen): Tint 0,5 s, DXC 6–8 s, Pipeline 5–8 s; hat der
    Browser seinen schon (Shader-Cache), rechnet er derweil selbst, die Exe übernimmt danach; aus dem Cache (Exe + Treiber)
    0,2–0,3 s. Fallstrick: eine Seite der Exe übersetzt nacheinander (ein Thread je Seite) – ihre kleinen Kernel warten
    hinter dem Megakernel.
  - **Megakernel der Exe zuerst** (Stellvertreter-Pipeline, `_early` in accelerator.js): Die Bibliothek rechnet nichts,
    solange ihr `compileComputeAsync` läuft (`compiling`) – im Browser ohne Cache ~18–20 s (Glas ~40 s), obwohl die Exe den
    Kernel nach 0,3 s (Cache) bzw. ~8 s (neu) hat. Der Hook auf `createComputePipelineAsync` lässt für den Megakernel
    (nur mit nutzbarem Beschleuniger und bestelltem Kernel) gewinnen, was zuerst fertig ist: die echte Pipeline des
    Browsers oder – sobald die Exe meldet, dass sie ihn übersetzt hat – ein Stellvertreter: eine leere Compute-Pipeline
    (`@compute fn main() {}`) mit **demselben** Pipeline-Layout (three.js legt Layouts ausdrücklich an, keine `'auto'`-Layouts
    – die Bind Groups passen zu beiden; ohne `GPUPipelineLayout` kein Stellvertreter). three.js und die Bibliothek halten
    ihn für den Kernel, `compiling` endet, das Bild läuft. Die echte Pipeline übersetzt weiter und ersetzt ihn, sobald sie
    da ist (`setPipeline` setzt dann die echte – nötig zum Drehen, ohne Exe, `paused`). Dispatches des Stellvertreters
    gehen zur Exe (Gültigkeitsbereich, Szene drüben) oder werden ausgelassen (`_skip`, gezählt in `skippedHere`) – die
    Übergabe der Szene dann sofort (`worthIt` wird nicht gefragt: der Browser kann dieses Bild nicht selbst rechnen).
    pathtracer.js: ein Bild mit ausgelassenen Dispatches zählt wie eins während des Kompilierens (Raster-Ansicht,
    `_compiled` → Neustart: die Bibliothek zählt die Samples auf der CPU mit und hörte sonst zu früh auf); solange
    `waitsHere(scope)` gilt (ausgelassen, echte Pipeline fehlt, und die Exe nimmt sie gerade nicht: Übergabe läuft, Drehen,
    Exe weg, `paused`), rechnet es gar nicht (`render()` zeigt das Raster wie beim Kompilieren, `renderRegion` wartet).
    Verworfen: ein Hook in der Bibliothek, der `compiling` übergeht (dann fehlt three.js die Pipeline – `compute()` legte sie
    synchron an und blockierte den GPU-Prozess ~20 s, oder RINDR übersprang alle Dispatches; dazu ein Patch an
    `_compileState`) – der Stellvertreter bleibt auf der WebGPU-Ebene, auf der der Beschleuniger ohnehin sitzt, ohne Patch
    an Bibliothek oder three.js.
    Fallstricke: Drehen während der Browser noch übersetzt → Raster (das Drehbild rechnet nur der Browser); das Ende des
    Drehens (Haltezeit, verpasstes Loslassen) prüft `render()` deshalb vor dem Warten – sonst hing HQ nach dem Loslassen
    bis zur echten Pipeline. Schließt das Fenster, bevor die echte fertig ist, landet sie nicht im Shader-Cache des Browsers
    (beim nächsten Start wieder der Stellvertreter, die Exe hat den Kernel im Cache). Verworfene Varianten (Material-,
    Szenenwechsel) übersetzt der Browser im Hintergrund zu Ende – sie bleiben ungenutzt, nichts lebt wieder auf (die
    Pipeline gehört zum alten Knoten). Meldet die Exe einen Fehler beim Übersetzen, wartet HQ wie ohne Exe auf den Browser;
    scheitert umgekehrt die echte Pipeline, steht `console.error` – ohne Exe kann der Browser diesen Kernel dann nicht.
    Gemessen (RTX 3080, Fenster der Exe 1578 × 844, Beispielszene, je 2–3 Läufe; leerer Browser-Cache:
    `native-cold-cache.sh cold`, Zeiten `native-early-time.cjs`: Bild sichtbar / fertig mit Entrauscher):
    | Fall | vorher | jetzt |
    |---|---|---|
    | Seite neu, Browser-Cache leer, Kernel der Exe im Cache (ab Navigation) | 21,5–22,3 s / 25,1–25,5 s | 5,4–5,6 s / 7,9–8,0 s |
    | dazu Kernel der Exe neu (Tint + DXC + Pipeline ~8 s) | ≈ wie oben | 11,6–12,2 s / 14,3–15,0 s |
    | Material auf Glas (neue Variante, ab der Änderung) | 40,8–45,7 s / 47,4–52,8 s | 2,6–2,8 s / 7,2–7,5 s |
    | Browser-Cache warm (seine Pipeline zuerst, kein Stellvertreter) | 2,6 s / 6,1 s | 2,3 s / 5,3–5,4 s |

    Bild (`native-ab-test.cjs sample` mit leerem Browser-Cache): Exe gegen Browser 0,019 % wie zuvor, Browser gegen Browser
    bitgleich (der Browser-Teil rechnet erst mit seiner echten Pipeline, ~19 s). Bucket-Job während des Übersetzens
    (Stellvertreter) gleich dem Job über die Exe danach, gegen den Browser 0,02 %. Ohne Exe (Chrome, `pt-smoke.cjs`, auch
    mit kaltem Profil) unverändert. Zwei Seiten (`native-two-pages-test.cjs` in einem kalten Chrome-Profil über den
    WebSocket): beide mit Stellvertreter, beide fertig, die erste geschlossen vor ihrer echten Pipeline – ohne Fehler.
- Zurückgestellt: Szenendaten aus dem Arbeitsspeicher statt Rücklesen von der GPU (und über Ladevorgänge behalten).
  Gemessen (Beispielszene, 542 MB übertragen): 334 MB entstehen auf der GPU (Material-Texturatlanten 117 + 101 MB,
  Ausgaben), 138 MB per `writeBuffer`/`writeTexture` (HDRI 2 × 67 MB), 70 MB `mappedAtCreation` (BVH-Puffer) – nur gut
  die Hälfte käme ohne Rücklesen aus; mit dem Fensterkanal (≈ 480 MB/s) dauert die ganze Übergabe ~0,6 s (große Szene
  ~3 s, einmal je Szene) – der Gewinn (0,3 bzw. ~1,5 s) rechtfertigt Abgreifen, Prüfsummen und einen Speicher mit Grenzen
  im Programm derzeit nicht.
- Licht-Passes (EXR/PSD, transparentes PNG): über den Fensterkanal laufen auch die Buckets mit Passes über die Exe – der
  Kernel schreibt sie dort in den Bucket-Puffer, `readPasses` liest ihn über `getArrayBufferAsync`, das Zurücklesen füllt
  `mapAsync` aus der Exe. Über den WebSocket nicht (`fastChannel`): die Pass-Summen jedes Buckets (bis 44 MB) kamen
  langsamer zurück, als der Browser sie selbst rechnet (EXR, 16 Samples: 17,2 s statt 11,4 s). Gemessen im Fenster
  (Beispielszene, 16 Samples): Passes gegen den Browser 0,05 % (der Eigenleuchten-Pass 4 % – kleine Werte, einzelne
  Ausreißer), EXR-Job 10,9 s statt 12,7 s (Entrauschen und Kodieren der 14 Passes laufen im Browser).
- Fallstrick bei Tests im eigenen Fenster: minimiert bekommt die Seite keine Animations-Takte (Chromium) – HQ steht;
  verdeckt ist es kein Problem. `tests/render-split/restore.ps1 <pid>` holt die Fenster der Exe ohne Fokus zurück
  (`windows.ps1 <pid>`: Fenster, Zustand).
- Offen: das Zwischenbild ohne Blockieren der
  Runden, Mehr-GPU, Stufen (2)–(4).

## Messwerte und Grenzen aus den Tests (`tests/render-server`)

- Eingabe → Bild im LAN-Test ≈ 80 ms (WebCodecs H.264, Software-Decoder); WebRTC-Videospur 117–175 ms
  (Abspielpuffer); Hardware-H.264-Decoder hält ≈ 4 Bilder (65 ms) zurück.
- Chromes Hardware-Encoder (WebCodecs) nimmt höchstens 1920 × 1080 (hochkant 1080 × 1920); Bitrate beim Drehen
  ≈ 10 Mbit/s, im Stand ≈ 0.
- Eigene Permissions-Policy verbietet `display-capture` – in Betriebsart 3 nimmt die Engine ihre Leinwand direkt auf
  (kein Tab-Capture nötig, da die Oberfläche lokal ist).

## Prüfweg

- A/B mit `tools/player-check` (README dort): Build A = Stand vor dem Schritt, B = danach, je ein eigener Server
  (`server.js`, Ports 8401/8402, Modell-Links in `tests/render-split/models`), `run.js` (19 Szenarien), `compare.js A1 B
  --ref A2`. Dazu Lint: `eslint --no-eslintrc -c tools/player-check/eslintrc.json` (no-undef über alle Skripte – fängt
  beim Verschieben fehlende Variablen) und ein unabhängiges Review je Schritt (altes gegen neues Verhalten).
- HQ-Beschleuniger (RINDR-Render.exe ohne Link gestartet): `native-service-test.cjs <szene> <referenz.bin>` (Protokoll
  ohne Browser: aufgenommene Szene aus `tests/render-server/scenes`, Bild bitgleich zur Referenz), `native-hq-test.cjs`
  (eine Seite, A/B über `getAccelerator().paused`: Samples/s, gleiche N Samples verglichen; `ADAPTIVE=0`),
  `native-rate-test.cjs` (getrennte Ladevorgänge, eingeschwungen), `native-flow-test.cjs` (HQ bis fertig, Orbit,
  Bucket-Job – je ohne/mit; Abweichung 0,0003 oder 0,026 – die zwei Rauschvarianten der Beispielszene, siehe unten),
  `native-two-pages-test.cjs` (zwei Seiten in eigenen Fenstern gleichzeitig – ein Hintergrund-Tab zeichnet nichts),
  `native-app-gpu-test.cjs` (das echte App-Fenster der Exe über `--debug-port`, GPU-Last je Prozess und Engine aus den
  Windows-Zählern mit `gpu-watch.ps1` – wie der Task-Manager: Fenster 2501 × 940 bei 150 %, HQ über den Beschleuniger:
  Chrome 35–88 % (Rückholen, Anzeige, am Ende der Entrauscher), Exe 10–30 %; fertig: Chrome ~21 % (Bildschleife), Exe 0;
  Fenster zu: 0), `native-passes-test.cjs [query] [samples] [tab|window|attach]` (ein Bucket mit Passes Browser gegen Exe,
  je Pass verglichen; EXR-Job beide Wege), `native-window-test.cjs` (startet die Exe mit `--debug-port 9555` – das eigene Fenster per CDP: Kanal,
  Beschleunigung, Samples/s, Rückholen), `native-resize-test.cjs` (Fenstergröße und Orbit während HQ: das Zwischenbild kam in eine
  inzwischen zerstörte Ausgabetextur – „Destroyed texture used in a submit“, Pathtracer aus; `pull` prüft nach jedem Warten),
  `native-early-time.cjs` / `native-early-edge.cjs` (Megakernel der Exe zuerst: Zeiten ab Navigation bzw. Material-Wechsel;
  Grenzfälle `fail` – Exe übersetzt nicht, `orbit`, `bucket`, `scene` – Wechsel während des Übersetzens, `passes`; vorher
  `native-cold-cache.sh cold` – startet die eigene Exe mit leerem WebGPU-Cache des Fenster-Profils, der eigentliche liegt
  solange als `DawnWebGPUCache.keep-early` daneben, `restore` legt ihn zurück; nur ohne andere laufende Exe),
  `native-ab-test.cjs <name> '<opts>'` (im Fenster einer schon laufenden Exe mit `--debug-port`, Port `PORT`, Standard 9577:
  Szene/Material wie die A/B-Skripte des Pathtracer-Updates – `lib`, `params`, `target`, `model`, `glass`, `waitFor`,
  `setup` –, Samples/s Browser gegen Exe, dasselbe Bild nach N Samples, Bilder nach `OUT`; Fälle in `native-ab-suite.sh`,
  Exe starten/stoppen mit Umgebungsvariablen `native-exe.sh` + `native-exe-env.ps1`). Statistik der Seite: `__viewer.getAccelerator().stats` (`byKey`: Bytes je Ressource,
  `dirty`: warum neu kopiert, `kernels`: welcher Kernel warum wo).
- Gezielte A/B-Tests je Bereich (lokal, `tests/render-split/`, `NODE_PATH=tools/player-check/node_modules`):
  `sg-test.cjs` (Scene Graph: 29 Schritte Klicks/Tasten – Zeilen, Häkchen, Auswahl, ausgeblendete Teile, Kamera),
  `props-test.cjs` + `props-compare.cjs` (Eigenschaften-Panel: 121 Schritte über die Felder des Panels – nach jedem
  Schritt alle Felder und der bearbeitete Engine-Zustand samt Rückgängig-Liste; aufgeklappte Abschnitte werden vorher
  fest gesetzt, asynchrones Anlegen von Lichtern abgewartet; mit drittem Argument `extra`: 33 Schritte mit eigenen
  Modellen – Volumen (.vdb), Skelett/Posen und UV-Mapping (glTF mit Skelett), Mehrfachauswahl, Teil-Qualität (STEP),
  zwei Kameras zusammen löschen; Vergleich `props-compare.cjs A B props-extra.json`); weitere Suiten `mat`
  (Material-Panel: Markierung, Zuweisen, Rückgängig), `cube` (View-Cube: Klicks, Ziehen), `ies` (IES-Editor: Vorlage,
  Symmetrie, Rückgängig, Licht gelöscht), `thumbs` (Material-Vorschauen: Hash je Bild, Szene/Bibliothek/ohne Raster/Größe),
  `nodes` (Node-Editor mit Bildern aus der Datei), `envprev` (Umgebungs-Vorschau: Pixel-Hash), `hdri` (HDRI-Editor: neues HDRI,
  Auflösung, gespiegelt – Textur-Daten-Hash), `status` (Statuszeile: jede Änderung per MutationObserver mitgeschnitten –
  Abtasten verpasste kurze Zustände –, Zahlen normalisiert; leer, Laden STEP/Beispielszene/HDRI, kurze Meldungen, helle
  Hintergrundfarbe). Zwei Läufe desselben Builds sind identisch (View-Cube: Drehung in der 4.
  Stelle je nach Ende des Kameraflugs). Tests nacheinander starten – das Skript schließt beim Start andere Test-Tabs.
- Fallstrick: das HQ-Bild (`*.hq.json`) hat zwischen zwei Läufen desselben Builds genau zwei bitgleiche Varianten
  (rmse gegen A1 entweder 0 oder ein fester Wert, z.B. Sample-Szene 0.01510, „reattach“ 0.02559) – reines
  Rauschmuster, kein Versatz. Eine Abweichung zählt erst, wenn sie in keinem von mehreren A-Läufen vorkommt.
- `npm i` im Ordner `tools/player-check` braucht dort ein eigenes `package.json` – sonst installiert npm ins Projekt
  (ändert `package.json`/`package-lock.json`).
