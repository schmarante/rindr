# Speicher und Gerätegrenzen

Große Modelle passen sich dem Rechner an, statt den Tab abstürzen zu lassen. Grundsatz: **universell, nicht auf den Entwicklungsrechner abgestimmt** – Grenzen kommen aus dem, was der Browser über das Gerät meldet; reicht die Hardware nicht oder fehlt ein Feature, gibt es einen Hinweis im Stil der Panels.

## Warum Tabs abstürzen

| Speicherart | Grenze | Überschreiten |
|---|---|---|
| JS-Heap (Objekte, normale Arrays, Strings) | Chrome: alle JS-Heaps eines Tabs (Haupt-Thread + Worker) teilen sich **4 GB** – unabhängig vom RAM | Absturz, in JS nicht abfangbar |
| ArrayBuffer / SharedArrayBuffer / WASM | RAM und Prozessgrenzen | `RangeError` bzw. das System beendet den Tab |
| GPU | VRAM (nicht abfragbar) | `GPUOutOfMemoryError` / device lost – Tab bleibt (Pathtracing aus) |

Gemessen (RTX 3080, Windows-Chrome, Renderer-Prozess per CDP-Prozess-ID + `tasklist`, Scratchpad `procmem.js`/`mem2.js`):
- Großes binäres .fbx (668 MB, 23 Mio. Dreiecke): three.js' FBXLoader parst synchron im Haupt-Thread (Seite reagiert ab ~8 s nicht mehr) und baut je Polygon-Ecke normale JS-Arrays → 4,6 GB nach 26 s, Tab weg. **Auf jedem Rechner**, da 4-GB-Grenze.
- Große STEP-Baugruppe (929 MB, ein Körper mit 79 000 Flächen): lud, aber bis **7,3 GB** – der Sprung kam beim Tessellieren (16 Worker mit je eigenem Heap), danach 4,7 GB. Auf Rechnern mit weniger RAM / vielen Tabs = Absturz.

## Budget (`src/scripts/memory-budget.js`)

- `deviceMemoryGB()`: `navigator.deviceMemory` (gerundet; ältere Chrome deckelten bei 8, aktuelle melden z.B. 32; Firefox/Safari: fehlt → 4 angenommen). Test: `?deviceMemory=2`.
- `memoryBudget()` = halber gemeldeter RAM, 0,75–6 GB (Rest: System, Browser, andere Tabs); im sparsamen Modus die Hälfte.
- `triangleLimits(IMPORT)`: Dreiecksbudget/-grenze für das Öffnen = Budget ÷ `BYTES_PER_TRIANGLE` (260 B: Geometrie, BVH, Tangenten, Kopie des Pathtracers) – die Werte in config.js sind die Obergrenze, kleinere Geräte skalieren herunter (viewer.js `importLimits()`, `?debug&triangleBudget=…` übersteuert weiterhin). Beispiele: 32 GB → Grenze 24,7 Mio., 8 GB → 16,5 Mio., 2 GB → 4,1 Mio.
- `workersWithin(proWorker, reserviert, max)`: Worker-Zahl nach Budget statt nur nach Kernen.
- `MemoryGate`: Aufträge starten erst, wenn ihr geschätzter Bedarf zusammen mit den laufenden ins Limit passt (mindestens einer läuft immer).

## Wo es greift

- **STEP-Worker-Pool** (`poolSize` in step-importer.js): je Worker 450 MB (gemessen: +370 MB Spitze je Worker beim Tessellieren), reserviert 30 % des Budgets für die Ergebnisse im Haupt-Thread + die Datei (SharedArrayBuffer); ohne Isolation zusätzlich je Worker eine Kopie der Datei. `?workers=N` übersteuert. Große Baugruppe: 7 Worker nach Budget statt 16 nach Kernen, Spitze **4,9 GB** statt 7,3 GB bei gleicher Ladezeit (~54 s); zum Vergleich 4 Worker: 4,2 GB, 61 s.
- **BVH-Aufbau** (`buildBVH`, auch beim Mesh-Import): `MemoryGate` mit 30 % des Budgets, Bedarf je Auftrag ≈ 70 B/Dreieck + 40 B/Eckpunkt. Wird beim Beenden des Pools zurückgesetzt (abgebrochene Aufträge geben nie frei).
- **Kanten abrunden** (`EdgeSystem` in materials/edges.js, docs/materials.md): Worker-Pool `workersWithin(256 MB, 0, min(4, Kerne / 2))`; eine Geometrie ab 400 000 Dreiecken auf so viele Worker, wie `workersWithin(Dreiecke × 120 B)` zulässt (jeder hält die Topologie der ganzen Geometrie); die Eingabe mit Isolation einmal als SharedArrayBuffer. Die Kantendaten aller Geometrien zusammen höchstens `maxStorageBufferBindingSize` des Geräts.
- **.fbx**: eigener schlanker Leser (mesh-import.md) – JS-Heap 9 MB statt > 4 GB. Großes .fbx: Spitze 5,6 GB (Budget 6 GB) bzw. 4,4 GB mit `?deviceMemory=8`.
- **Mesh-Formate ohne Tessellierungsstufen** (glTF/.fbx/STL/PLY): nach dem Lesen ist die Dreieckszahl bekannt – über der Grenze fragt `confirmLargeModel` (viewer.js, Option `checkSize` von `importMeshFile`) vor BVH und GPU-Upload: Dialog „Sehr großes Modell“ mit Dreiecken, geschätztem Bedarf, Arbeitsspeicher des Geräts; „Abbrechen“ ist vorausgewählt.
- **Sehr große Dateien** (abgelegte Datei > halbes Budget): `confirmLargeFile` fragt schon vor dem Einlesen (nur beim Öffnen, nicht beim Neu-Tessellieren). `?model=`-Dateien: Größe erst nach dem Laden bekannt → nur die Dreiecksprüfung.
- STEP ohne Ausweg (auch „Grob“ über der Grenze): Hinweis „Modell zu groß für dieses Gerät“ (`showLimitError` → Hinweis-Karte statt Statuszeile), automatisch gesenkte Qualität ebenfalls als Hinweis.

## GPU-Zeit (Grafikkarten-Watchdog)

Nicht Speicher, aber gleiches Prinzip: Windows setzt die GPU zurück, wenn ein einzelner Auftrag ~2 s läuft (`DXGI_ERROR_DEVICE_HUNG`, WebGPU-Gerät verloren). Pfade je Auftrag und Auflösung beim Drehen richten sich nach gemessener GPU-Zeit (Zeitstempel), große Kernel laufen in Streifen, Geräteverlust zeigt einen Hinweis mit „Neu laden“ – Details docs/pathtracer.md „GPU-Zeit je Auftrag“.

## Absturz erkennen (`src/scripts/load-guard.js`)

- Während eines Ladevorgangs (viewer.js `guardedLoad` um `loadModel`/`loadExtraModel` in `runLoad`) steht `rindr.loading` in sessionStorage; entfernt beim Ende des Ladens und bei `pagehide` (Neuladen, Schließen = kein Absturz).
- Mehrere Player je Seite (docs/player.md, Stufe 3): der Merker ist eine Liste aller laufenden Ladevorgänge der Seite (jeder entfernt beim Ende nur sich – `beginLoad` gibt die Ende-Funktion zurück) und wird einmal beim Laden des Moduls gelesen, nicht je Player (ein später startender Player hielt sonst den Ladevorgang eines Nachbarn für einen Absturz); bei mehreren gilt der größte als Ursache, den Hinweis zeigt der erste Player. Prüfung: `tools/player-check/activate.js` (Absturz-Simulation).
- Beim Start noch da → Hinweis „Letzter Ladevorgang abgebrochen“ (+ Arbeitsspeicher des Geräts), Modell bekommt `rindr.safeLoad`. Ein `?model=`-Modell wird dann **nicht** automatisch erneut geöffnet (Absturzschleife), der Hinweis bietet „Sparsam öffnen“; abgelegte Dateien: „Lege die Datei erneut ab“.
- Sparsamer Modus beim nächsten Öffnen derselben Datei (Name + Größe): halbes Budget (weniger Worker, kleinere Schranke, kleinere Dreiecksgrenzen), STEP startet mit der gröbsten Stufe, Hinweis „Sparsamer Modus“; danach wieder normal.
- Geprüft (Scratchpad `crashsim.js`): Merker gesetzt + Neuladen → Hinweis, kein automatisches Öffnen, „Sparsam öffnen“ → Qualität „Grob“, danach beide Merker leer.

## Hinweise und Dialoge

- `src/scripts/notice.js` `showNotice({ id, icon, title, message, actions, timeout })`: Karten oben mittig, Panel-Stil (`bg-black/60`, Blur), Symbol (Warnung amber / Info sky), Knöpfe, ✕; gleiche `id` ersetzt.
- Fehlermeldungen kommen immer als Hinweis-Karte: `showError(err, { name | title })` in viewer.js (nicht `status.error` in der Statuszeile) – Karte „„Name“ konnte nicht geladen werden“ (bzw. Titel für Pathtracing, Szene öffnen/speichern) mit der Meldung; ist die Szene danach leer, kommt der Start-Hinweis zurück.
- `dialog.js` `choiceDialog({ title, message, icon, facts, buttons })`: mehrere Antworten, Warn-/Info-Symbol im Kopf, Faktenblock (Beschriftung/Wert), Esc/Klick daneben = Knopf mit `cancel`.
- Weitere Hinweise: „HQ nicht verfügbar“ (kein WebGPU, beim Klick auf den gedimmten HQ-Knopf – `ViewModeBar.set({ unavailable })` lässt ihn klickbar, `disabled` nur bei Splats; WebGPU vorhanden, aber kein Adapter = `webgpuBlocked` in viewer.js: Chrome gibt die Grafikkarte nach einem Reset teils bis zum kompletten Browser-Neustart nicht frei (beobachtet: nach Neuladen „kein WebGPU“, erst ein Neustart von Chrome hilft) → Text „Browser komplett neu starten … chrome://gpu“, nach einem Reset in diesem Tab gleich beim Start, dann ohne „Grafikkarte wieder bereit“; Test: `requestAdapter` per `evaluateOnNewDocument` auf `null`, Scratchpad `blocked.js`), „Ohne Animation geladen“ (großes animiertes .fbx über den schlanken Leser).
- **GPU-Puffer von Attributen** (three.js ab r187): `attribute.dispose()` gibt den Puffer frei (r186 nur mit der Geometrie; vergessene gibt r187 per `FinalizationRegistry` frei, wenn das Attribut entsorgt ist). Ersetzte Storage-Puffer werden sofort freigegeben: adaptives Sampling (Block-Puffer bei Größenwechsel, `dispose()`), Bucket-Puffer beim Wachsen (`distributed/bucket.js`), Gaussians im Splat-Volumen (über `attribute.dispose()`, nicht das private `renderer._attributes`), Kanten-Daten (`edges.js`, `dispose?.()` – wirkt erst ab r187).
- **GPU-Speicher großer Exportbilder** (bis 8192 × 6144): die Bildkette in Bildgröße kostete ~200 Byte je Pixel (~11 GB bei 50 MP) → Auslagern, Entrauschen in Minuten. Jetzt ohne Bildfilter/Überblenden/MSAA für das Bild, Entrauschen bei angehaltenen Bildern mit vorher freigegebenen Zielen, danach die Puffer des Entrauschers frei – höchstens ~5,3 GB bei 50 MP (docs/pathtracer.md „Große Bilder für eine Datei“). Den Grafikspeicher nennt WebGPU nicht; die Kachelgröße des Entrauschers ist fest begrenzt (`PATHTRACING.denoiseTiles.maxTileSize`, ~0,8 GB Netz-Puffer), langsamere GPUs bekommen über die gemessene Zeit kleinere Kacheln.
- **Firefox** (beobachtet mit Firefox 159 unter Windows: „kein WebGPU“): `navigator.gpu` ist da, `requestAdapter()` liefert bei jeder Option `null` (auch ohne `powerPreference`, mit `forceFallbackAdapter`) – geprüft nur im Headless-Firefox per WebDriver BiDi (Scratchpad `ff.js`/`ff2.js`, Port 9223, Profil `rindr-ff`; Beenden gezielt über die Kommandozeile mit dem Profilnamen); RINDR läuft dann im WebGL2-Rückfall ohne HQ. Ursache im Browser (Sperrliste/Treiber, `about:support` → WebGPU), nicht in der Anfrage.
- **Eingebaute Grafik** (Rechner mit iGPU und eigener Karte): viewer.js fordert `powerPreference: 'high-performance'` an (Adapter + Renderer), der Browser muss sich nicht daran halten (Chrome meldet in der Konsole: unter Windows derzeit ignoriert, crbug 369219127 – dort bekommt er oft die iGPU, egal was die Seite will – zuverlässig nur über die Windows-Grafikeinstellungen „Hohe Leistung“ für den Browser, die Treiber-Systemsteuerung oder `chrome://flags/#force-high-performance-gpu`). `src/scripts/gpu-info.js`: `gpuLabel(info)` (Beschreibung, sonst Hersteller + Architektur) – steht in „Über“ (Zeile „Grafik“, `buildAbout({ gpu })`) und in der Debug-Anzeige; `looksIntegrated(info)` schätzt, denn WebGPU hat kein Merkmal „integriert“ (`info.type` nur mit den Entwickler-Funktionen des Browsers): Intel-Architekturen mit „hp“ (gen-12hp, xe-2hpg) = eigene Karte, sonst integriert; AMD nur über die Beschreibung (meist leer → unbekannt, kein Hinweis); Geräte mit nur einem Chip (Apple, Mobilgeräte) → unbekannt. Bei `true` Hinweis `gpu.integrated` beim Start (Windows-Schritte bzw. allgemein, dazu „Bildschirm am Mainboard“), „Nicht mehr anzeigen“ merkt den Chip (`localStorage` `rindr.gpuIntegratedHint`) – ein anderer Chip fragt neu. Geprüft im Windows-Chrome: echte Karte → „nvidia ampere“ (auch bei `low-power`), kein Hinweis; vorgetäuschte Intel-iGPU (`GPUAdapter.prototype.info` überschrieben, Scratchpad `gpufake.js`) → Hinweis, nach „Nicht mehr anzeigen“ weg.
- Texte: `memory.*`, `feature.*` in beiden Sprachdateien.

## Worker-Übersicht (Debug-Anzeige)

Wie ein Task-Manager: wie viele Worker laufen und wie stark sie ausgelastet sind.

- `src/scripts/worker-monitor.js` (erster Import von viewer.js, nur mit `?debug` – ersetzt `Worker` durch eine Unterklasse, bevor irgendetwas einen startet) erfasst jeden Worker (Name, Start, Ende über `terminate()`, Nachrichten je Richtung). Auslastung: eigene Modul-Worker (gleicher Ursprung) starten über einen Blob-Bootstrap (`import` von `worker-probe.js`, dann des echten Moduls) – die Sonde umwickelt `self.onmessage`/Message-Listener und meldet Beginn/Ende jeder Nachricht (`__rindrProbe`, auf der Hauptseite per `stopImmediatePropagation` abgefangen, bevor die Handler der App sie sehen; async Handler zählen bis zum Ende ihres Promise) → Belegt-Zeit live, auch während einer langen Rechnung.
- Anzeige (`debug-stats.js` `_renderWorkers`, wie fps & Co. alle 0,1 s; Dreiecke zählen alle 0,5 s, Seitenspeicher alle 5 s): „Worker n aktiv · m gestartet · k Kerne“, darunter je lebendem Worker eine Kachel (vier je Reihe): Halbkreis im Blau des Preloaders, gefüllt nach Auslastung (Anteil der Zeit seit der letzten Aktualisierung, SVG-Bogen mit `pathLength` 100 + `stroke-dasharray`, linearer Übergang über den Takt), % in der Mitte, Name, Aufträge · Speicher, Details als Tooltip; ohne Messung leerer Bogen mit „–“ und Nachrichten. Kacheln je Worker wiederverwendet und nur bei geänderter Menge umsortiert (Verschieben im DOM startet den Übergang neu).
- Takt 100 ms – gemessen (RTX 3080, STEP-Import mit 9 Workern, je 8 s Haupt-Thread): eine Aktualisierung ≈ 0,25 ms Skript; 250/100 ms praktisch kostenlos, 50 ms +0,3 s Skript, jedes Bild +0,3 s Skript + 0,26 s Layout/Style (~8 % des Bildbudgets, auf schwachen Geräten zu viel) und die Auslastung springt dann nur zwischen 0 und 100 %; langsamer zeigt zu wenig.
- Gleiche Namen nummeriert (STEP-Pool), höchstens 16 Kacheln, beendete zusammengefasst (Anzahl, gerechnete Sekunden). Mit `?debug` öffnet das Einstellungsmenü beim Start (viewer.js).
- Worker der three.js-Loader (Draco/KTX2: klassisch/Blob) ohne Messung, nur Nachrichten. Speicher je Worker aus `measureUserAgentSpecificMemory` (Aufschlüsselung `DedicatedWorkerGlobalScope` nach URL = Blob-URL des Bootstraps) – kommt erst mit der Seitenmessung (Browser misst bei der nächsten Speicherbereinigung, erste Werte nach ~20–40 s).
- Alle eigenen `new Worker` haben einen `name` (step, grass, cloud, hdr-decode, studio-hdri, hdri-editor, fbx, max, ifc, splat-load/-parse/-sort …) – erscheint auch in den DevTools.
- Fallstrick: Vite bettet kleine Dateien als `data:`-URL ein – die CSP des Builds blockiert `import` von `data:` im Worker → Sonde per `?url&no-inline`.
- Beobachtung: nach einem STEP-Import bleiben die Pool-Worker leben (9 bei 24 Kernen, kleines Testmodell).
- Prüfskripte: Scratchpad `wmon.js` (Import, Gras, HQ – Zeilen des Panels), `wmon2.js` (nach 25 s), `wmem.js` (Rohdaten der Speicher-Aufschlüsselung).

## Offen

- Spitze beim großen .fbx liegt nach dem BVH-Aufbau (GPU-Upload: three.js behält CPU-Kopien der Attribute) – weiterer Hebel: CPU-Kopien nach dem Upload freigeben.
- Freien Speicher meldet kein Browser; `performance.measureUserAgentSpecificMemory()` (mit Isolation) ist zu langsam zum Steuern, nur zur Anzeige (debug-stats.js).
