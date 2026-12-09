# Material-Bibliothek (Presets aus den MAX-Bibliotheken)

Die Bibliothek übernimmt die besten Materialien aus `tests/MatLibs` (615 MAX-Materialien) als eigene Presets. Regeln: **ähnliche nur einmal**, **keine Texturen** (Optik prozedural mit den Nodes nachgebaut, MAX-Werte nur Orientierung, eigene Werte und Namen), **keine Markennamen**. Weggelassen: gedruckte Motive (Blumenteppiche, Mustertapeten, Läufer), Geometrie-Dinge (Zäune, Maschendraht, Reifenprofile, Glasbausteine).

- Aufbau: je Kategorie eine Datei `src/scripts/presets/<bereich>.js` (Default-Export = Preset-Array, per `import.meta.glob` in `material-presets.js` angehängt), Graphen mit dem Baukasten `presets/graph.js` (`graph({ size, relief })`, `node`, `link`, `out`, `done`). Namen in `materials.presets.<id>` (beide Sprachen). Insgesamt 253 Presets: 56 Grund-Presets in `material-presets.js` (darunter „Milchglas“ und „Jade“ mit Trübung – docs/material-format.md „Streuende Medien“) und 197 in den Kategorie-Dateien (darunter 22 Flüssigkeiten, unten).
- Ablauf für einen neuen Bereich: ein Agent je Bereich in eigenem Worktree, der Hauptagent prüft (Vorschaukugeln + gebackene Maps) und führt zusammen.
- Diamant klar / hellblau (`gem-diamond-clear`, `gem-diamond-blue`, Grund-Presets in `material-presets.js`, Kategorie Glas; Vorbild: Brillanten klar und hellblau; Vorgabe: echtes Material ohne Facetten-Trick): IOR 2,417, Dispersion 1 mit Abbe-Zahl 55 (HQ: eine Wellenlänge je Pfad → Farbblitze, Regenbogen-Kaustiken), Rauheit 0. Das Funkeln kommt von den Facetten des Modells – auf einer glatten Kugel eine stark brechende Glaskugel. Hellblau über Absorption #b0dcff auf 180 mm (blass bei kleinen, kräftiger bei großen Steinen). Verworfen: #a8dcf0/100 mm (bei 18 cm stahlblau), #9fe4f5 (kippt ins Türkis). Prüfskript Scratchpad `diamond.js` (Brillant als Drehkörper mit flachen Facetten – Krone 34,5°, Pavillon 40,75°, Tafel 53 % – anstelle der Kugel der Beispielszene, nur HQ; mit `attach` in die Modell-Gruppe, die eine eigene Transformation hat).
- `presets/glass.js` (Dispersion – docs/pathtracer.md „Dispersion im Glas“): Kristallglas (`glass-crystal`, IOR 1,56, Abbe 32 – echt), Glas mit Farbsaum (`glass-rainbow`, Abbe 4 – künstlerisch übertrieben, etwa 5 × schweres Flintglas), Glas mit Flakes (`glass-flakes`, Flake-Normale aus dem Flakes-Node, Kachel 50 mm, Auflösung 2048, Abbe 6). Die Säume brauchen HQ, viele Samples, dickes Glas und für die mehrfachen Bänder am Rand mehr „Bounces Refraktion“ (Einstellungen, getestet 12 – kostet deutlich Zeit).
- `presets/palette.js` (ohne Graph): Glas blau/bronze/Flaschengrün, Sonnenschutzglas verspiegelt, rückseitig lackiertes Glas, Spiegel, Klavierlack schwarz/weiß, Alu eloxiert blau/rot, Neon-Rot.
- Prüfen: Scratchpad `tools/preset-tests.mjs <presets/x.js> <tests.json> [ids]` → `tools/bake.js` (Kugel = Bibliotheks-Vorschau, gebackene Maps 2 × 2 Kacheln; Aufwärm-Kugel vorweg – die erste Kugel eines Laufs kam schwarz). Vorschaukugel: eine Kachel über die sichtbare Hälfte, unabhängig von `size`; helles Prüfmuster lässt Farben heller wirken als in der Szene.
- Fallstrick Gewebe-Node: `imod` darf kein ½ addieren, `wrap()` (node-lib) rundet schon selbst am Zellmittelpunkt – sonst zeigt Leinwand nur Kette und Köper wird 3/1 (Details unten bei Stoff).


## Eigene Bibliotheken (`material-libraries.js`, Paket `.rindr-lib.zip`)

Anwendungsfall: vorhandene Renderings aus MAX mit RINDR nachstellen – die Materialbibliothek, mit der sie entstanden sind, wird eine eigene Bibliothek in RINDR. Auch für eigene Sammlungen (Hausfarben, Werkstoffe eines Herstellers).

- **Paket** `<Name>.rindr-lib.zip` (Zip ohne Kompression, `zipStore`): `library.json` (`format: "rindr-library"`, `version: 1`, `id`, `name`, `revision`, `created`, `generator`, `materials[]` – je Material `id`, `name`, `params`, `graph?`, `maps?` (Slot → `{ file, colorSpace, flipY, repeat, offset, center, rotation, wrapS/T, channel }`), `render?` (Relief-Höhe, Seite, Alpha-Test …), `preview?`), `textures/<Datei>` (die Bilder wie sie kamen, sonst PNG), `previews/<id>.png` (Vorschaukugeln, nur zur Ansicht anderswo – RINDR rendert seine eigenen). Materialien in der verlustfreien RINDR-Beschreibung wie die `.rindr.json` eines Material-Pakets (docs/material-format.md); Materialien mit Bildern haben den Import-Graphen (Bild-Nodes „Import-Textur“ auf den Modell-UVs).
- **Laden:** Material-Panel → Reiter Bibliothek → Ordner-Symbol „Bibliothek laden …“ (Paket oder `.mat` mit den Bildern), oder das Paket / die `.mat` samt Bildern ins Fenster ziehen (`openLibraryFiles` in viewer.js; ein Zip zählt als Bibliothek, wenn es `library.json` enthält). Die App merkt sich geladene Pakete in diesem Browser (IndexedDB `rindr-libraries`, die Paket-Bytes) bis zum Entfernen und lädt sie beim ersten Blick auf den Bibliotheks-Reiter (`loadStoredLibraries`); nichts wird hochgeladen. Ein eingebetteter Player merkt sich nichts – dort kommen Bibliotheken über das Attribut `libraries="url …"` (docs/player.md) oder einen Drop für die Dauer des Besuchs.
- **Anzeige:** jede Bibliothek ist eine eigene Kategorie (ihr Name) vor den eingebauten; Ziehen auf Modelle/Scene Graph, Doppelklick, Host-API wie bei Presets. Presets-Id `lib:<Bibliotheks-Id>/<Material-Id>` (`MATERIAL_PRESETS`, Eintrag `custom` mit Bibliothek, Revision, Bildern; Name aus dem Paket statt aus der Sprachdatei – `presetName`, `CUSTOM_CATEGORIES` in material-presets.js). Vorschaukugeln wie bei Presets (je Browser gespeichert, Schlüssel mit Bibliothek@Revision/Material; die Bilder kommen vor dem Rendern dazu – `libraryMaps`). Am Kategorie-Kopf: **Nach Namen zuweisen** (jedes Szenen-Material, das – ohne Groß/Klein und Kopie-Endungen – so heißt wie ein Material der Bibliothek, wird auf allen Teilen durch dieses ersetzt – auch eine Kopie aus einer älteren Revision derselben Bibliothek, nur die aktuelle bleibt –, ein Rückgängig-Schritt; so bekommen MAX-Szenen, die mit der Bibliothek gebaut wurden, deren Materialien), **Paket speichern**, **Entfernen** (mit Rückfrage; Szenen behalten ihre Materialien).
- **Aus MAX** (`.mat`, gleiche Objektliste wie eine Szene – max-parse.js `library`): `readMaxLibrary` in mesh-importer.js setzt die Materialien mit demselben Code um wie der MAX-Import (`maxMaterialSet` + `convertMaterial` – gleiche Namen und Werte wie die Materialien der Szenen), Multi/Sub-Einträge als ihre Teil-Materialien, Matte/Shadow (Boden fürs Compositing) weggelassen; Bilder über ihren Dateinamen unter den mitgegebenen Dateien. Einfarbige Bilder (Farbmuster eines Farbsystems als Grundfarbe) werden die Grundfarbe selbst (`flatColor`: 64 × 64 Punkte, jeder Kanal höchstens 3 Stufen Spanne) – gleiche Optik, die Farbe bleibt einstellbar, das Paket braucht keine Bilder dafür. Name = Dateiname ohne `.mat`, Id aus dem Namen (`file-<hash>`): erneutes Umsetzen derselben Datei ersetzt die Bibliothek als nächste Revision.
- **Als Bibliothek exportieren** (Reiter Szene, Download-Symbol): alle Materialien der Szene außer STEP-Platzhaltern (`buildSceneLibrary`); der gewählte Dateiname wird der Name der Bibliothek (beim Download-Rückfall der Vorschlag). Stammen alle aus einer eigenen Bibliothek, wird es deren nächste Revision (gleiche Id) – so lassen sich Bibliotheken in RINDR pflegen; sonst eine neue Bibliothek. Bilder wie sie kamen (Bibliotheks-Bilder, Modell-Dateien), sonst als PNG gezeichnet.
- **Ids und Revisionen:** Bibliotheks-Id bleibt über Revisionen gleich, Material-Id je Bibliothek stabil (aus dem Namen, eindeutig gemacht, beim Re-Export die bisherige). Szenen-Materialien aus einer Bibliothek sind Kopien (`source: 'library'`, `libraryId`, dazu `def.library = { id, name, revision, material, maps }`). Die Szene behält, womit sie gespeichert wurde – wird eine neuere Revision geladen, ändern sich vorhandene Szenen nicht; Ziehen aus der Bibliothek gibt die aktuelle Revision (`fromLibrary` nimmt eine vorhandene Kopie nur bei gleicher Revision und unverändert). Wer eine Szene auf die neue Revision bringen will: „Nach Namen zuweisen“ bzw. die Materialien neu ziehen.
- Geladen wird zuletzt Geladenes (gleiche Id ersetzt die Bibliothek, auch eine ältere Revision).
- Offen: entfernte Oberfläche (docs/render-split.md) – die Engine kennt eigene Bibliotheken nur, wenn sie dort geladen sind; Bilder in `.tga`/`.tif` liest der MAX-Weg nicht (Browser) – solche Maps fallen auf die Vorschaufarbe zurück.
- Prüfweg (Scratchpad `lib/`): `lib1.js` über `probe.cjs` (Studio-Bibliothek der Testdateien samt Bildern → Bibliothek, Vorschaukugeln, Paket), `unpack1.py` (Bogen der Vorschaukugeln mit Werten), `scenes.cjs` (Szene der Datei öffnen, Bibliothek nach Namen zuweisen, Entwicklung je Kamera übers Panel, über die Leiste speichern), `tex1.js` (Material mit Bildern zuweisen, Szene ohne Bibliothek wieder öffnen, Export als Bibliothek), `evalraw.py` (HQ gegen die Roh-Referenzbilder).

## Holz-Presets (`src/scripts/presets/wood.js`, Kategorie `wood`)

21 Presets, alle prozedural (Holz-, Fliesen-, Sprenkel-, Rauschen-Node). Oberfläche: geölt = ohne Klarlack, Rauheit
aus den Poren (offene Poren rauer); lackiert = Klarlack über glatterer Basis. Maße aus der Realität (Kachelgröße 300–2400 mm).

| Preset | Aufbau | deckt aus den MAX-Bibliotheken ab |
|---|---|---|
| Eiche geölt (`wood-oak`) | Fladerschnitt, ringporig | Wood_Oak, Oakgrtrt, Finish Carpentry Red/White Oak, Roble |
| Räuchereiche (`wood-oak-smoked`) | dunkle Eiche | EnglishOak, Goncalo |
| Nussbaum (`wood-walnut`) | geölt | Wood_Walnut, Finish Carpentry Walnut |
| Ahorn lackiert (`wood-maple`) | hell, fast porenfrei, Seidenlack | Maple, Poplar, Wood Stairs Ash (hell) |
| Kirsche lackiert (`wood-cherry`) | rötlich, Seidenlack | Cherry, Cherry.2, Red Birch, Lacquer |
| Kiefer / Fichte (`wood-pine`) | Nadelholz, kräftige Jahresringe, keine Poren | Pine, Spruce |
| Teak (`wood-teak`) | geölt | Teak, Ironwood |
| Esche (`wood-ash`) | grobe Poren | Ash, Ashen, White Ash, Hickory, Wood Doors.Ash |
| Buche (`wood-beech`) | schlicht, rötlich | Beech, Bubing |
| Mahagoni Hochglanz (`wood-mahogany`) | Riftschnitt, Hochglanzlack | Mahogany, Andiroba, Redwood, Shellac, Urethane |
| Wenge (`wood-wenge`) | dunkles Edelholz, Riftschnitt | Bocote, Cocobolo |
| Bambus (`wood-bamboo`) | Lamellen 20 mm mit versetzten Stößen | Flooring.Bamboo |
| Altholz grau (`wood-weathered`) | verwittert, starkes Relief, matt | Wood_Old, Driftwood, Grey_Plank |
| Sperrholz Birke (`wood-plywood`) | Schälfurnier, breite Flader | Laminate.Plywood, Paneling |
| OSB-Platte (`wood-osb`) | 5 Lagen gestreckter Strands (Rauschen mit Schwelle) | – (neu) |
| Spanplatte roh (`wood-chipboard`) | 2 Sprenkel-Lagen | Cardboard.Chipboard, Pressboard.Paneling |
| MDF roh (`wood-mdf`) | feines Rauschen | Hartfaser-Paneele |
| Kork (`wood-cork`) | Granulat, 2 Sprenkel-Lagen | Flooring.Cork |
| Dielenboden Eiche (`wood-floor-planks`) | Dielen 200 × ~1200 mm, Tönung je Diele, Seidenlack | Flooring.Wood.Plank, Plank.Beech, Hardwood, Hardwood.1, White_Plank, Wood.Boards |
| Fischgrätparkett (`wood-floor-herringbone`) | Stäbe ~70 × 420 mm, geölt | Flooring.Wood.Parquet, Parquet.1 |
| Flechtparkett Nussbaum (`wood-floor-basket`) | Würfel 240 mm aus 4 Stäben, lackiert | Flooring.Wood.Inlay |

Ähnliches zusammengefasst (Kirsche 2×, Eiche rot/weiß, mehrere Dielen-/Hardwood-Varianten, Lack/Schellack/Urethan als Oberfläche statt eigener Materialien).

### Ausgelassen
- Wurzelholz (BurrElm, Burloak): zwei Versuche (Turbulenz-Rauschen + Sprenkel-Augen; Holz-Node mit maximaler Unregelmäßigkeit) sahen nach Leder/Stein bzw. normaler Maserung aus – bräuchte einen eigenen Maser-Node (Wirbel um Augen).
- RoseMyrtle (Flammen-/Wolkenfigur): wie Wurzelholz.
- Rinde (Bark, Bark2, Treebark), Zäune (Fences & Gates), Pegboard (Lochmuster → eher Metall/Platten), Schindeln (Wood_Shingle), Fassadenschalung/Siding: Geometrie bzw. Bereich Außen.
- Kunststoff-Laminate (Plastic Laminates), Wachs-Farben (Wax.Black/Red), Pappe: Kunststoff-/Sonstiges.
- Schalungsbeton mit Brett-/Sperrholz-Abdruck: Beton-Bereich.

## Presets Naturstein & Mauerwerk (`src/scripts/presets/stone.js`)

28 Materialien, alles prozedural (Marmor-, Speckle-, Kachel-, Zellen-, Rauschen-, Wellen-Node). Poliert = flach (kein Relief) + Klarlack; geschliffen/gespalten = matt mit Relief und Rauheit aus den Masken.

### Naturstein (`stone`)
| ID | deckt ab (MAX-Vorlagen, nur Orientierung) |
|---|---|
| stone-marble-white | Marble White, White-Black, White-Black Large Veins, White-Brown(-Black), Finishes Flooring Marble White |
| stone-marble-black | Masonry Flooring Marble (dunkel), Onyx Black |
| stone-marble-green | Marble Green, Deep Green, Green Offset Squares, White & Green |
| stone-marble-beige | Marble Beige-Grid, Brown, Rose/Rose.1 (Farbe im Node anpassbar) |
| stone-granite-grey | Granite Grey, Grey Speckled, Stacked Polished 4, Black-White, Stones White Granite |
| stone-granite-black | Granite Mauve-Black(1), Brown-Black, Mauve-Grey (dunkle Sorten) |
| stone-granite-red | Granite Multi-colored, Copper-Black, Pink-Black-Grey, Brown Mauve-Black |
| stone-onyx-honey | Onyx Blue/Rose (gebändert, poliert) |
| stone-travertine | Travertine Cream/DarkBrown/DarkRed, Flooring Travertine Mauve, Stones Travertine |
| stone-limestone | Stones Limestone(_3), Limestone (Fläche) |
| stone-sandstone | Sandstein (gebändert) – ergänzt |
| stone-slate | Slate, Slate Green/Mottled/Red, Flooring Slate(.1/.Red) |
| stone-soapstone | Soapstone BlueGreen, DarkGrey |

### Mauerwerk (`masonry`)
| ID | deckt ab |
|---|---|
| brick-running-red | Brick Modular Running (Red, Brown, Grey), Common, Bricks_1/2, Face, Press, Cored, Header, Rowlock, Sailor, Soldier, Shiner |
| brick-clinker-dark | Brick Clinker, Fire |
| brick-english-red | English, English Cross, Garden Wall |
| brick-flemish-yellow | Flemish, Flemish Cross/Diagonal, Bricks_Yellow, Norman Soldier (hell) |
| brick-glazed-white | Brick Glazed, Running Glazed Blue (Farbe anpassbar), Stack, Stacked Grey |
| brick-herringbone | Herringbone, Herringbone.1 |
| brick-basket-weave | Basket Weave |
| masonry-block-grey | CMU Stretcher Running/Stacked, Retaining Wall, Sailor, Shadow, Sound Absorbing, Scored (Fugenraster ähnlich), Sandblasted, Exposed Aggregate, Efflorescence, Glazed Blue |
| masonry-block-split-face | CMU Split-Face |
| masonry-block-ribbed | CMU Ribbed Stacked |
| masonry-ashlar | Ashlar Broken Coursed (Grouted), Ashlar Patterned, Limestone Ashlar Coursed |
| masonry-rustication | Limestone Rustication, Rustic Joint Pink |
| masonry-dry-stone | Limestone Rubble (lagenhaft), geschichtete Bruchsteinwände |
| masonry-rubble | Fieldstone Uncoursed Loose/Tight/Weathered |
| masonry-river-stone | Flusssteinmauer (Rundsteine in Mörtel) |

### Ausgelassen
- Glass Block, CMU Screen, Brick Screen: Geometrie (Durchbrüche/Glas), nicht als Oberfläche sinnvoll.
- Lehmziegel, Norman One-Third Running: zu ähnlich zu den vorhandenen Ziegeln (Läuferverband, Farbe/Verband im Node umstellbar).
- Terrazzo (Finishes): Bereich Fliesen & Böden; Flagstone, Cobble Stone, Riverstone-Pflaster, Pavers (SiteWork): Außenbereich.
- Amethyst/Edelsteine: kein Naturstein-Belag.
- Control Joints Black: reine Fugenfarbe.

### Hinweise
- Größen real: NF-Ziegel 240 × 71 mm + 10 mm Fuge (4 × 12 je 1 m), Betonstein 390 × 190 mm (3 × 6 je 1,2 m), Pflaster/Flechtziegel 200 × 100 mm, Quader 600–1200 mm.
- Granit: zwei verkettete Speckle-Nodes (dunkle Glimmer + helle Quarze); Ziegel/Quader: Kachel-`uv` → Rauschen für Flecken je Stein.

## Presets SSS (`src/scripts/presets/subsurface.js`, Kategorie `subsurface`)

Die schlichten SSS-Materialien (Gelee, Schleim, Jade, Wachs) sind Grund-Presets in `material-presets.js`; hier die mit Node-Graph.

- „Jade wolkig“ (`sss-jade-cloudy`, Kategorie SSS – `src/scripts/presets/subsurface.js`). Ziel-Look: tiefgrüne, polierte Jade bis Rohjade in kräftigem Smaragdgrün – Licht scheint durch, dunklere Wolken, feine Fasern, feine dunkle Risse, Kristall-Facetten verschieden hell, wenige gelbgrüne Stellen, glänzend. Streumedium (HQ: Tönung #14a86e über 9 mm – mehr Licht im Stein, Trübung weiß, IOR 1,62); die Struktur tönt nur die Oberfläche (Farbkarte = Tönung der Glas-Lobe): Wolken-Rauschen × Haarrisse aus dem Marmor-Node ohne scharfe Adern, grobe Risse (`cellular` chips, Maßstab 2, Fuge 0,99, Rauheit 0,9 – die Fugen behalten 45 % Licht), feine Haarrisse (`cellular` cells, Maßstab 6, 70 %) und je Chip eine Helligkeit (Zufallswert 0,5–1) → Rampe #043a24 … #d8ffe8, gelbgrün eingemischt, wo es klar ist; Politur (Rauheit) 0,1–0,2. Verworfen: Durchlässigkeits-Karte (trübe Stellen werden milchig weiß – der diffuse Rest nimmt die Grundfarbe), genaues SSS (rot läuft am weitesten → gelb-beige Kanten), Rauheit 0,07–0,13 (wirkt wie grünes Glas), Rauheit 0,2–0,32 (stumpf neben glänzenden Steinen), scharfe Adern (Zellumrisse wie Marmor), dicke Fugen (Wabenmuster wie Schlangenhaut), dunklere Tönung über 5–6 mm (Risse fressen das Licht). Prüfskript Scratchpad `jade.js` + Generatoren `jade/gen.py`, `jade/gen2.py` (Material auf die Teile der Beispielszene); Test-Skripte laden ohne Cache (`setCacheEnabled(false)` – sonst rendert das alte Preset). Daneben gibt es die schlichte „Jade“ (`sss-jade`, homogen, Grund-Preset).

## Presets Beton & Putz / Fliesen & Böden (`src/scripts/presets/concrete.js`)

Alle Looks prozedural (Node-Graph, auf der GPU gebacken), eigene Werte und Namen; MAX-Bibliotheken nur zur Orientierung.

### Beton & Putz (`concrete`)
| Preset | Aufbau | deckt ab (MAX) |
|---|---|---|
| concrete-smooth – Sichtbeton glatt | Rauschen (Wolken) + Dellen (Luftporen, abgedunkelt), 1000 mm | Concrete.Cast-In-Place.Flat.Grey.1/2/3, Precast.Smooth, Concrete_Grey/Grey2/Cement, Concrete.mat |
| concrete-tie-holes – Sichtbeton mit Ankerlöchern | Schaltafeln 2400×1200 (Fliesen, Raster) + Ankerlöcher alle 600 mm (Lochmuster) | Formwork.Holes, Formwork.Holes.Staggered, Formwork.Wood.Plywood |
| concrete-board-formed – Beton Brettschalung | Dielen-Muster (~120 mm Bretter) + Maserungsabdruck je Brett (Rauschen über `uv` des Fliesen-Knotens) | Formwork.Wood.Boards |
| concrete-broom – Beton Besenstrich | gestrecktes Rauschen (feine Linien) | Flat.Broom.Grey |
| concrete-polished – Beton geschliffen | Wolken + zwei Sprenkel (dunkler/heller Zuschlag), Klarlack 0,5 | Flat.Polished.Grey, Exposed Aggregate.Fine |
| concrete-exposed-aggregate – Waschbeton | Zellen „Kiesel“ (Fraktal 2) | Exposed Aggregate.Coarse/Medium/Recessed |
| concrete-sandblasted – Beton sandgestrahlt | Sprenkel (Zuschlag) + dichte Dellen | SandBlasted, Efflorescence (ähnlich) |
| concrete-ribbed – Rippenbeton | Wellen Trapez, 150 mm Raster, + Poren | Ribbed.Vertical.1/2 |
| concrete-precast-panels – Betonfertigteile mit Fugen | Raster 1500×750, 20-mm-Fasenfuge, hell sandfarben | Panels.Reveal.1/2/3/Smooth/Speckled, Panels.Square |
| plaster-fine – Putz fein | geschwelltes Rauschen → Höhe | Stucco.Fine.1/White/Brown/Mauve, Stucco.Medium.White |
| plaster-coarse – Putz grob | Sprenkel als Körnung | Stucco.Coarse.White |
| plaster-troweled – Spachtelputz | großes, eng geschwelltes Rauschen → flache Kellenflächen mit Graten | Stucco.Troweled.Grey/White/Light Yellow |
| plaster-wet-dash – Spritzputz | weiche runde Sprenkel → Klumpen | Stucco.Wet-Dash.Grey |
| plaster-venetian – Venezianischer Putz weiß | Wolken + Turbulenz-Schlieren, Rauheit nach Schlieren, Klarlack | Venetian.Smooth |
| plaster-venetian-terracotta – Venezianischer Putz terrakotta | dasselbe, fleckig, seidenmatt | Venetian.Rough |
| wallpaint-flat – Wandfarbe matt | nur Rollerstruktur (Höhe), Farbe frei wählbar | Gypsum Board.Painted.White, Painting.Paint/White/Black, Fireproofing |
| wallpaint-eggshell – Wandfarbe seidenmatt | wie oben, Rauheit 0,5 | Painting.Eggshell.White, LightGloss.White |
| paint-flaking – Farbe abblätternd | geschwelltes Rauschen = Farbinseln über grauem Grund, feines Craquelé (Zellen „Platten“) in der Farbe | Paint.White.Flaking, Paint.Black.Flaking |

### Fliesen & Böden (`tiles`)
| Preset | Aufbau | deckt ab (MAX) |
|---|---|---|
| tiles-white-15 – Wandfliese weiß 15×15 | Raster 4×4 / 600 mm, Klarlack nur auf der Fliese (Maske) | weiße glasierte Wandfliesen (Tiling.Ceramic) |
| tiles-grey-60 – Feinsteinzeug grau 60×60 | Raster 2×2 / 1200 mm, Wolken je Kachel, matt | Flooring.Tile.Square.Grey.Dark |
| tiles-terracotta – Terrakottafliese | 30×30, unglasiert, Kanten abgenutzt, Farbmischung | Tile.Square.Terra Cotta/Brown/Tan |
| tiles-blue-10 – Fliese blau glasiert 10×10 | 4×4 / 400 mm, glasiert | Tile.Square.Blue/Blue.1 |
| tiles-diagonal – Bodenfliese diagonal | Muster „Diagonal“ | Tile.Diamond.Red, VCT.Diamonds |
| tiles-mosaic-blue – Mosaik blau | 25 mm, 12×12 / 300 mm, Farbmischung zweier Blautöne | Ceramic.Mosaic.Blue/Grey/Yellow-Grid, Circular Mosaic |
| tiles-checker – Schachbrett schwarz/weiß | Schachbrett-Knoten → Fliesenfarbe (gleiche Teilung) | Vinyl.Checker.Black-White, Ceramic.Checker |
| terrazzo-white / -black / -red | zwei Sprenkel-Knoten hintereinander, poliert (Klarlack) | Terrazzo.White/White.1/Tan/Brown/Green, Black/Black.1, Black-Red/Tan.1/Brown.1 |
| tiles-vinyl – Vinylplatten | gestrecktes Rauschen (Schlieren) + längliche Sprenkel, 30×30, gewachst | Flooring.VCT.* (Grid, Squares, Dots, Mosaic), Woods&Plastics.Plastics.Vinyl |
| ceiling-acoustic – Akustikdecke 60×60 | Raster 2×2 mit gefaster Kante, Turbulenz-Risse | Acoustical Tile 2x2/2x4 Fissured + Pebble |
| ceiling-perforated – Lochdecke Metall | Raster + Lochmuster (48 Löcher je 1200 mm), schwarzes Vlies dahinter | Acoustical Tile.Perforated.2x2, Ceilings.Linear (ähnlich) |

### Weggelassen
- Bedruckte Motive: Ceramic.Mosaic.Floral.Rose & Green, VCT.Diamond.Rosette (Rosettenmuster) – nicht sinnvoll prozedural.
- Doppelte/ähnliche Varianten zusammengefasst (siehe Tabellen): mehrere Grautöne Sichtbeton, Stucco-Farben (Farbe im Material frei änderbar), Terrazzo-Farbvarianten, Fliesenfarben.
- Concrete_Asphalt (Außenbereich), Concrete_Blue/Brown_Stucco (Farbvarianten von Putz), Control Joints.Black (nur schwarze Farbe), Concrete_Tiles (Gehwegplatten → Außenbereich), Lack/Wachs-Finishes (Painting.HighGloss/Lacquer, Wax.*: einfache Lack-Parameter, Kategorie Lack), Metall-Ständerwerk (Furring/Stud – Geometrie), Gummiboden mit Noppen (Kunststoff, `rubber-studded`).
- Holzböden/Parkett und Natursteinplatten gehören zu Holz bzw. Naturstein.

### Prüfung
Gebacken mit `bake.js` (echte GPU), Kontaktbögen im Scratchpad `tools/work-p-concrete/final-*.jpg`.

## Bibliotheks-Materialien: Metall (presets/metal.js)

Ergänzt die schlichten Parameter-Metalle (Chrom, Alu, Stahl, Gold, Kupfer, Messing, Titan …) um strukturierte
Varianten mit Node-Graph. Regel: Farben a/b nah beieinander – die Schattierung kommt aus Normalen und Rauheit.

| Preset | Aufbau | MAX-Vorlagen (nur Orientierung) |
|---|---|---|
| Edelstahl gebürstet | Noise gestreckt (feine Schliffspuren) → Farbe, Höhe, Rauheit | Ornamental Metals Stainless (Satin, Patterned), Chrome Satin, Stainless Curtain Wall, Metal_Brushed |
| Aluminium gebürstet, Schliff | wie oben, heller, gröber | Aluminum Brushed (auch Random, Blue-Silver), RayTraced BrushedMetal |
| Messing gebürstet | wie oben, Messingtöne | Brass Satin, Gold Satin, Metal_Dark_Gold |
| Bronze satiniert | feines ungerichtetes Korn + Wolken → Farbe, Rauheit | Bronze Satin, Pewter |
| Aluminium eloxiert dunkelbronze | gebürstet, dunkel | Anodized Dark Bronze (+ Satin), Doors&Windows Aluminum Frame Anodized |
| Stahl feuerverzinkt | Cellular „chips“ = Zinkblumen, Rauheit je Zelle | Galvanized (Ornamental, Doors&Windows, Metal Stairs), Metal_Galvanized |
| Kupfer mit Patina | Noise-Maske mischt Kupfer/Grünspan, Patina nicht metallisch + rau | Copper Patina (Standing Seam, Roofing), Metal_PlateOX |
| Stahl rostig | Noise-Maske Rost/Stahl, Grübchen (Dent) nur im Rost, Metalness/Rauheit gemischt | Rust 1–3, Weathered, Metal_Rust |
| Wetterfester Baustahl | ganz verrostet, stabil braun, nicht metallisch | Weathered, Muddy, Sandy |
| Metall alt, fettig | Flecken mit wechselnder Rauheit, leichter Schliff | Greasy, Dusty, Metal_OldMetal, Metal_Black_Plain/Grey_Plain |
| Metall gehämmert / Kupfer gehämmert | Dent (Facetten) → Höhe, Rauheit | (Ausbau; kein direktes Vorbild) |
| Blattgold | Tiles (Blätter mit Versatz, unruhige Kanten) × Knitter-Noise | Leaf Gold (Silber-/Kupferblatt = gleiche Struktur, anderer Farbton → weggelassen) |
| Lochblech Rund / Quadrat / Langloch | Dots → Alpha-Ausschnitt + Höhe | Plate Perforated (+ .1), Acoustical Tile Perforated |
| Streckmetall | Dots „expanded“ → Alpha + verdrehte Stege | Plate Mesh (.1, .2) |
| Riffelblech Aluminium | Dots „bars“ (5er-Riffel, 90° wechselnd) → Höhe | Checker Plate Parquet, Metal_Plate |
| Tränenblech Stahl | Dots „tread“ (Tränen, versetzt) → Höhe | Checker Plate 45deg |
| Wellblech verzinkt | Waves Sinus → Höhe, Noise-Ton → Farbe/Rauheit | Corrugated Steel |
| Trapezblech anthrazit | Waves Trapez → Höhe; bandbeschichtet = Lack (Metalness 0) | Metal Ribbed, Metal_Wall |
| Stehfalzdach Kupfer | Waves „seam“ → Höhe, Noise-Ton | Standing Seam Copper (.3), Corrugated StandingSeam Zinc/Aluminum Coated |
| Stahlblech genietet | Dots „dots“ (gewölbte Niete) + Noise-Zunder | Plate Riveted (Flat Grey, .2) |

**Weggelassen:** Chrom/Chrom-Varianten der Raytrace-Bibliotheken (farbige Chrome, Reflection_*: vorhandenes Chrom
reicht, farbiges Chrom = Parameter), Zinn/Silber/Titan/Tin einfach (Parameter-Metalle, ähnlich vorhandenen),
Silber-/Kupferblatt (wie Blattgold), lackierte Türen/Geländer weiß (= Lack, keine Metall-Struktur), Metallständer/
Profile (Furring, Stud, Joists, Structural Framing: einfarbig), Tinfoil (zerknitterte Folie – kein passender Node),
Maschendrahtzaun (Geometrie), Stainless Patterned (geprägte Motive aus Bildern).

## Presets Stoff & Teppich / Kunststoff (`src/scripts/presets/fabric.js`)

29 Presets, alle prozedural (Gewebe, Wellen, Zellen, Sprenkel, Dellen, Lochmuster, Rauschen). Größen real (mm je Kachel).

### Wichtig: Fehler im Gewebe-Node (`nodes/weave.js`)
Fallstrick (behoben): `imod` darf kein zusätzliches ½ addieren (`wrap` rundet schon am Zellmittelpunkt), sonst wird `imod(1, 2)` = −1 statt 1:
Leinwandbindung zeigt nur Kettfäden, Denim (3/1) nur Kette, Köper ist 3/1 statt 2/2, Satin 3/5. Richtig: `const imod = (i, period) => wrap(i, period);`
(geprüft mit einem Rot/Blau-Testbild: Leinwand, Köper, Fischgrat korrekt). Die Presets sind **auf den korrigierten Node abgestimmt** (mit dem
Fehler: Denim fast schwarzblau, Leinen/Canvas ohne Schuss, Streifen zu kräftig).

### Stoff & Teppich (`fabric`)
| ID | Aufbau | MAX-Vorlagen (nur Orientierung) |
|---|---|---|
| fabric-linen | Leinwand, Slubs, Fasern | Fabrics.Linen.Beige/White |
| fabric-canvas | dichte Leinwand, gleichmäßig grau | Fabrics.Canvas.Gray/Tan/White, Bandage |
| fabric-denim | Köper 3/1, Indigo/Weiß | Fabrics.Denim.Blue/Black |
| fabric-wool-twill | Köper 2/2, Glanz (Sheen) | Wollstoffe allgemein |
| fabric-herringbone | Fischgrat | Carpet.Saxony.Herringbone (Muster) |
| fabric-tweed | Köper, Kette aus zwei Sprenkel-Knoten (orange/petrol) | Fabrics.Linen.Tweed |
| fabric-satin | Satin, glatt, niedrige Rauheit | – |
| fabric-velvet | feiner Schnittflor + Sheen | Fabrics.Velvet.Red/Black, Velour.Black/Blue |
| fabric-corduroy | Wellen (Rippen) × Schnittflor, dunkle Rillen, Sheen | Fabrics.Corduroy.Black/Blue |
| fabric-chenille | grobe, sehr flauschige Leinwand + Sheen | Fabrics.Chenille.Blue/Red |
| fabric-burlap | offene Leinwand, unregelmäßiges Garn | Fabrics.Burlap |
| fabric-plaid | Kette/Schuss je aus 3 verketteten Wellen (Blöcke, rote Linie, gelbe Linie), Köper | Fabrics.Plaid, Plaid.1/3/4 |
| fabric-stripes | Kette aus Rechteck-Wellen (blau/weiß), weißer Schuss | Fabrics.Stripes.1–7, Wall Covering.Stripes.* |
| fabric-netting | Lochmuster versetzt → Alpha (Tüll) | Fabrics.Mesh, Netting, Lace |
| fabric-cane | offene Leinwand, Öffnungen über max(Welle u, Welle v) → Alpha | Fabrics.Caning.Tan |
| leather-smooth | feine Zellen (Narbung), Rauschen-Fleckung, Rauheit aus Höhe | Leather.Black/Brown/Tan |
| leather-pebbled | grobe Zellen, Fraktal 2 | Leather.Pebble.Light Brown/Mauve, Leather.Black.1 |
| leather-patent | Klarlack, leichte Welligkeit | – |
| carpet-berber | Schlingenflor | Carpet.Berber.Pattern.1–3, Loop.1–7, Fabric_Tan_Carpet |
| carpet-velour | Schnittflor + Sheen | Carpet.Saxony.*, Fabric_Blue/Grey_Carpet |
| carpet-needle-punch | Turbulenz-Rauschen + gestreckte Sprenkel | Carpet.NeedlePunch.Black/Tan/White, Carpet.Pad.Foam |
| carpet-sisal | Panama 2×2, Naturfaser | Carpet.Sisal.Pattern.1–3 |

### Kunststoff (`plastic`)
| ID | Aufbau | MAX-Vorlagen |
|---|---|---|
| plastic-carbon | Köper 2/2, Rauheit Kette/Schuss verschieden, Klarlack | Laminate.CarbonFiber |
| plastic-grained | feine Zellen-Narbung (Armaturenbrett, Gehäuse) | Plastics.Vinyl (Struktur) |
| plastic-laminate | zweifarbiger Sprenkel, leichte Orangenhaut | Plastic Laminates.* (6 Farben → eins) |
| rubber-neoprene | feine Poren (Dellen), matt | poriger Gummi, Rubber.Black.Textured1 |
| rubber-studded | Noppen auf Raster | RubberBlack (Raytrace) |
| foam-polystyrene | verschmolzene Perlen (Zellen) | Plastics.PolyStyrene, Rigid Insulation |
| foam-rubber | dichte offene Poren (Dellen) | Plastics.Foam.Rubber, Carpet.Pad.Waffled |

### Zusammengelegt / weggelassen
- Dubletten: PVC weiß (= vorhandenes „Kunststoff weiß glänzend“), Latex (= „Kunststoff schwarz glänzend“/„Gummi schwarz“), Rubber.Black/Pink
  (= „Gummi schwarz“), Velour vs. Samt (ein Samt), Leinen weiß/beige (eins), Laminat-Farben (eins).
- Nicht prozedural sinnvoll: bedruckte Motive (Carpet.Floral, Saxony.FlowerPattern.*, Saxony.Squares, Wall Covering.Floral/Pattern1–5/Tan),
  Spitze mit Motiv (nur als Tüll/Netz), Reifenprofile (TireTread.* – Geometrie), Folie/Acryl/Polyethylen (Glas-Kategorie: plastic-clear).
- Wiener Geflecht ohne Diagonalstränge (achteckige Öffnungen bräuchten gedrehte Muster) – quadratische Öffnungen.

Prüfbilder: Scratchpad `tools/work-p-fabric/final-spheres.jpg`, `final-colors.jpg` (mit korrigiertem Gewebe-Node), `nofix-spheres.jpg` (mit dem Fehler).

## Presets Außenbereich (`src/scripts/presets/outdoor.js`)

25 Presets, Kategorie `outdoor`, alle prozedural (Node-Graph, gebacken). Größen aus realen Maßen (`size` = mm je Kachel).

| Preset | Aufbau | Deckt aus den MAX-Bibliotheken ab |
|---|---|---|
| `outdoor-asphalt-fine` | 2× Sprenkel (Bindemittel + helle Splitt-Körner), 300 mm | Paving Asphalt / Asphalt.1, Concrete_Asphalt |
| `outdoor-asphalt-coarse` | wie oben, gröber, abgefahren heller, 400 mm | Asphalt (helle Variante) |
| `outdoor-gravel-round` | Zellen „Kiesel“, Fraktal 3, 500 mm | Gravel.Loose, Gravel.Mixed |
| `outdoor-gravel-crushed` | Sprenkel, kantige Splitter in 3 Körnungen, 400 mm | Gravel.Crushed |
| `outdoor-gravel-path` | Rauschen (Sand) + feine Sprenkel, 400 mm | Gravel.Compact |
| `outdoor-sand` | Sprenkel-Körnung + Windrippel (Wellen, verzerrt) als Relief | Planting.Sand, Ground_Sand/SandShore |
| `outdoor-soil` | Dellen (Schollen) + Sprenkel | Planting.Soil, Ground_Grey_Dirt |
| `outdoor-mud` | Rauschen, Pfützen-Maske → Klarlack + glatte Rauheit, Dellen nur im Trockenen | (neu) |
| `outdoor-leaves` | 3× Sprenkel (gestreckte Blätter, Brauntöne) | Ground_Leaves, Ground_Foliage |
| `outdoor-lawn-texture` | Rauschen + feine gestreckte Sprenkel (Halme), Sheen | Grass.Bermuda/Bluegrass/StAugustine/Short/Thick, Ground_Grass (flache Textur, getrennt vom Gras-Material mit echter Geometrie) |
| `outdoor-pavers-square` | Fliesen Raster 200×200, Fase, Körnung | Pavers.1/.4/.Square |
| `outdoor-pavers-running` | Fliesen Läuferverband 200×100 anthrazit | Pavers.2/.3 |
| `outdoor-pavers-herringbone` | Fliesen Fischgrät 200×100 rotbraun | Pavers.Interlocking, Cobble Stone.Heringbone, Cobble Stone.Glazed.Multi-color |
| `outdoor-setts-granite` | Fliesen „Dielen“ (zufällige Längen) ~100 mm, Granit-Sprenkel, ausgebrochene Kanten | Cobble Stone.1 |
| `outdoor-riverstone-mortared` | Zellen „Kiesel“ in hellem Mörtel | Riverstone, Riverstone.Mortared |
| `outdoor-flagstone` | Zellen „Platten“ (Polygonalplatten), 1500 mm | Stones / Bruchstein-Pflaster |
| `outdoor-terracotta-pavers` | Fliesen Raster 300×300, Farbmischung | Pavers.Terra Cotta |
| `outdoor-roof-barrel` | Wellen Sinus (Mönch/Nonne) + Sägezahn (Reihen-Überdeckung), Ziegel-Farbe je Stück, AO | Roof Tiles.Spanish.Red/.Red.1/.Red.2 (Blau-Varianten weggelassen) |
| `outdoor-roof-flat-tiles` | Fliesen Läuferverband + Sägezahn-Überdeckung, AO | Shingles.Even/Uneven (Ton), Wood_Shingle-Raster |
| `outdoor-shingles-asphalt` | Fliesen Läuferverband (3er-Laschen) mit Granulat-Sprenkel + Sägezahn | Shingles.Asphalt Roofing, 3-Tab Black/Grey, Deep Shadow |
| `outdoor-shakes-wood` | Fliesen „Dielen“ (zufällige Breiten) + feine Längsfasern (Wellen über `uv`) + Reihen-Überdeckung | Shakes.Weathered, Wood_Shingle |
| `outdoor-siding-lap` | Wellen Sägezahn (Stülpschalung) + Holz je Brett über `uv`, AO | Siding.Bevel/ShipLap/Tongue & Groove, Wood.Horizontal(.Cedar) |
| `outdoor-siding-board-batten` | Wellen Rechteck (Deckleisten) + feine senkrechte Faser unter roter Farbe | Siding.Board & Batten, Wood Batten.New, Wood.Vertical.White |
| `outdoor-decking` | Fliesen „Dielen“ + Holz je Diele + Riffelung (Wellen) | (Terrassendielen, neu) |
| `outdoor-water` | Wellen „Wasserringe“, glatt, IOR 1,33 | Ground_Water |

### Weggelassen
- Zäune, Maschendraht, Sichtschutz (Fences & Gates) und geflochtene Körbe (Basket.Woven) – Geometrie bzw. andere Kategorie.
- Metall-Dach-/Fassadenpaneele (Stehfalz, Wellblech, Kupfer/Patina), Composite Panels – gehören zu Metall.
- Blaue „Spanish“-Ziegel – nur Farbvariante; Farbe im Preset anpassbar.
- Split-Log-Fassade – Rundholz-Geometrie.
- Asphalt Shingles „Deep Shadow“ als eigene Variante – zu ähnlich zu den 3er-Laschen.
- Evergreen/Mulch/Seafloor-Bilder – bildhafte Motive, prozedural nicht sinnvoll.

### Hinweise
- Holz läuft im Holz-Knoten immer entlang u; senkrechte Bretter/Schindeln bekommen ihre Faser deshalb aus einem feinen Wellen-Knoten (Achse u, Verzerrung) statt aus dem Holz-Knoten.
- Vorschau-Kugel wirkt durch die bunte Umgebung heller als die Albedo; Farbwerte bewusst eher dunkel gewählt.

## Natur (`src/scripts/presets/nature.js`, Kategorie `nature`)

Kategorie „Natur“ für Obst, Gemüse u.ä.

| Preset | Aufbau |
|---|---|
| Kürbis (`nature-pumpkin`) | Kachel 300 mm. Tiefes Orange mit breiten, schwachen Streifen entlang v (Rauschen, Streckung 6, um 90° gedreht – auf den Seiten der Box-UVs senkrecht, also entlang der Rippen eines stehenden Kürbisses), weiche hellere Flecken Richtung Gelb (zweites Rauschen über `mix`), wenige kleine helle Poren (Sprenkel); wachsartig halbglänzend (Rauheit 0,40–0,62, in hellen Flecken und Poren matter, Klarlack 0,2 / 0,35). Die Rippen kommen aus der Geometrie. |

Verworfen: feine Streifen (Streckung 16), kräftiger Kontrast und Relief – sieht nach gebürstetem Holz aus, Poren erhaben wie Wassertropfen; darum breit, kontrastarm, satt, Poren flach. Kein Relief: die Normal-Map zeigt die Box-UV-Nähte auf dem runden Körper als Treppen. Mit der Box-Projektion je Dreieck (docs/step-import.md) bleibt an geraden Nähten nur eine leichte Farbstufe. Kein Sheen (macht die Farbe pastellig). Prüfweg: erzeugter Test-Kürbis (STL, 10 Rippen, `public/models/pumpkin-test.stl`, nicht im Repo) in Default und HQ (Scratchpad `pumpkin.js`).


## Flüssigkeiten (`src/scripts/presets/liquids.js`, Kategorie `liquid`)

Säfte, Milchprodukte, Honig, Marmeladen, Getränke und Öl. Klare und trübe Flüssigkeiten = Glas mit OpenPBR-Medium (Tönung über ihre Tiefe, Trübung = `transmission_scatter`, in HQ Random Walk), deckende (Milch, Joghurt, Rapshonig cremig) SSS, Schokolade und Ketchup schlicht glänzend (als SSS machte die Raster-Näherung sie beige bzw. rosa). Stücke (Fruchtfleisch, Marmeladen-Stücke, Erdbeerkerne) als Sprenkel in der Farb-Map – sie tönt das Licht an der Oberfläche, das Medium selbst ist gleichmäßig.

| Preset | Aufbau |
|---|---|
| Wasser (`liquid-water`) | IOR 1,333, leicht blaugrün über 100 mm |
| Orangensaft (`liquid-orange-juice`), mit Fruchtfleisch (`-pulp`) | Farbe nur aus der Trübung (Tönung weiß) über 3 bzw. 2 mm; mit Fruchtfleisch längliche helle Sprenkel |
| Apfelsaft klar / naturtrüb (`liquid-apple-juice`, `-cloudy`) | klar: Tönung über 60 mm; trüb: Trübung über 12 mm |
| Milch, Joghurt (`liquid-milk`, `liquid-yoghurt`) | SSS, Joghurt matter |
| Honig, Rapshonig cremig (`liquid-honey`, `-rapeseed`) | Honig klar bernstein über 25 mm, kaum Trübung; Rapshonig SSS hell |
| Ahornsirup (`liquid-maple-syrup`) | Tönung über 25 mm |
| Erdbeer-, Kirsch-, Quittenmarmelade (`liquid-jam-*`) | dicht, halb glänzend; Erdbeere mit Stücken + Kernen, Kirsche mit Stücken, Quitte Farbe aus der Trübung |
| Rotwein, Weißwein, Bier hell, Kaffee, Tee, Olivenöl | Tönung über 15–120 mm (Bier golden über 90 mm) |
| Hefeweizen mit Schaumkrone (`liquid-wheat-beer`) | Ziel-Look nach einem Referenzfoto (nicht im Repo): kräftiges Goldorange, lichtdurchlässig, weiße Krone mit sehr feinen Bläschen und harter Kante. Kräftige Hefetrübung (μs 0,2/mm: Trübung weiß über 5 mm), die Absorption aus der Zielfarbe des Fotos rückwärts gerechnet (Streu-Albedo je Kanal per van de Hulst: Rot ~0,995, Grün ~0,835, Blau fast 0 → Tönung `#a39508` über 5 mm) – dünne Wände gelb-trüb, dicke goldorange; Zylinder-Mitte G/R 0,62 (Foto 0,70, also etwas oranger). Krone: Verlauf „Objekt (einmal)“ entlang V mit harter Kante bei 78,5–79 % der Höhe, fast weiß, Transmission 0, rau, sehr feine Zellen als Relief. Verworfen: klares Helles mit Krone (wirkt unter dem Schaum wässrig); leichte Trübung mit Farbe aus der Absorption über 30 mm (auf dem Zylinder wie im Foto, auf kleinen Modellen mit 1–2-mm-Wänden fast klar; mehr Absorption allein macht dicke Stellen rotbraun, dünne nicht deckender); aufsteigende Bläschen unter der Krone |
| Schokolade geschmolzen, Ketchup | glänzend, deckend |

Fallstricke: kräftig gesättigte Tönung färbt dicke Körper rot (über lange Wege bleibt nur Rot) – Säfte bekommen ihre Farbe deshalb aus der Trübung (Tönung weiß; OpenPBR absorbiert, was der Trübungsfarbe fehlt; Streu-Albedo aus der gewünschten Farbe über die van-de-Hulst-Formel gerechnet). Klare Flüssigkeiten sind im Raster dunkel wie Glas vor dunklem Hintergrund. Schaumkrone: braucht UVs, deren V am Modell nach oben läuft (Box-UVs der Seiten, Mapping je Objekt „Zylinder“); der Deckel hat flach projizierte UVs und bleibt klar. Prüfen: Scratchpad `liquids.js <bild> <ids>` (Testkörper Kugel/Platten, HQ oder `RASTER=1`), `beer.js` (Zylinder `mkcyl.js` → `public/models/test-cylinder.stl`, nicht committen; Box- und Zylinder-Mapping, HQ).

## Alte Bibliothek → RINDR-Materialien (`tools/matlib/` – nur lokal, nicht in git)

Neben dem kompakten Viewer entsteht eine eigene Materialbibliothek. Grundlage ist eine frühere Online-Bibliothek (`tests/alte_Materials/`, außerhalb von git): 2.517 Ordner mit 2.562 `.mat`-Dateien (MAX-Materialbibliotheken; 90 % Material eines Render-Plugins, dazu Standard, Blend, Multi/Sub, Licht-, SSS-Materialien; Bitmaps in 2/3 der Dateien, prozedurale Maps: Falloff, Mix, Noise, Cellular, Tiles, Speckle, Gradient, Checker, Dent …), je Ordner meist ein altes Vorschaubild (Demo-Kugel ~20 cm). Alle Ordner sind umgesetzt (~2.200 Materialien).

**Vorgaben:** je Ordner ein Material, **im Ordner selbst** abgelegt (Ordner ohne `.mat`/`.max` ignoriert); nur mit den **bestehenden** Parametern und Nodes nachgebaut; Texturen **nie übernommen**, nur zur Analyse gelesen (Farben, Kontrast, Richtung) und prozedural nachgestellt; **neutrale Namen** de/en; fast gleiche zusammenfassen. Ablage: nur `<name>.rindr.json` (Parameter + Node-Graph – vollständig ohne Texturen, als einzelne Datei importierbar, docs/material-format.md) + `<name>_preview.png` – beide klein; ein MaterialX-Paket entsteht bei Bedarf in RINDR (Material-Panel → MaterialX exportieren).

**MAX-Leser** (`max-parse.js`, für die Bibliothek erweitert, nützt auch dem MAX-Import): Strom `MatLib` statt `Scene` (gleiche Objektliste; Bibliotheksmaterialien = Materialobjekte, auf die kein anderes verweist → `described.library`, dazu jede Bitmap-Datei aufgelöst), Parameterblock-Einträge `0x000a` mit 11 Byte Kopf (ältere Dateien), Farben Typ 2, `FileAssetMetaData2` (GUID, Typ, Pfad – ohne zweiten Pfad), gzip-Ströme. Material des Render-Plugins (Klasse 37bf3f2f:7034695c/c00) – Parameterblock in Slot 1: 0x01 Diffusfarbe, 0x02 Spiegelfarbe, 0x03 Spiegel-Glanz, 0x3e Glanzlicht-Glanz, 0x08 Fresnel, 0x3f Fresnel-IOR, 0x40/0x41 Kopplungen, 0x05 Brechungsfarbe, 0x06 Brechungs-Glanz, 0x09 Brechungs-IOR, 0x17/0x18 Nebelfarbe/-stärke, 0x42 Nebel-Bias, 0x19 Transluzenz-Art, 0x1a Dicke, 0x25 Transluzenzfarbe; Slot 2: 0x0a BRDF, 0x36/0x3a Anisotropie/Drehung; Maps als eigene Verweise am Material in **Slot 7 + Index** (Diffus, Spiegelung, Brechung, Relief, Spiegel-Glanz, Brechungs-Glanz, Brechungs-IOR, Verschiebung, Transluzenz, Umgebung, Glanzlicht-Glanz, Spiegel-IOR, Deckkraft …), im Map-Block (Slot 4) je Map 0x64 + Index Map, 0x96 + Index an/aus, 0xc8 + Index Stärke (Relief 30 vorbelegt). Abgeleitet am Vergleich Aluminium ↔ Glas ↔ Betonwand (Farb-, Normal-, Glanz-Map).

**Ablauf** (`tools/matlib/README.md`): `classes.mjs` (Klassen je Datei) → `pick.mjs N` (nächste N offene Ordner) → `extract.mjs` (Quellbeschreibung: Materialbaum, entschlüsselte Werte, Maps, Texturdateien, Vorschaubild = Bild, auf das kein Bitmap verweist) → `texstats.js` (Textur-Kennwerte im Browser) → `derive.mjs` (Steckbrief + erste Übersetzung in RINDR-Parameter) → `library.mjs` erzeugt `existing-library.md` im Arbeitsordner (Presets mit Parametern + bisher Nachgebautes als `old:<Ordner>` – Dubletten auch gegen die bestehende Bibliothek, `duplicateOf` = Preset-Id oder `old:<Ordner>`) → Agenten je ~10 Ordner nach `AGENT.md` (alphabetisch, damit ähnliche Varianten beim selben Agenten landen; schreiben `out/<folder>.json`, prüfen mit `validate.js`: Graph gegen NODE_TYPES, Material im Viewer, Kugel-Vorschau zum Vergleich mit dem alten Render; Hilfsdateien je Agent in `WORK/tmp/<Ordner>/`) → `export.js` (in die Ordner + Vergleichsseite `<Bibliothek>/_review.html`). Node-Katalog `catalog.js` aus dem gebauten Viewer (`__viewer.materialGraph()`, nur mit `?debug`). Agenten mit einem günstigeren Modell, in Etappen in eigener Sitzung.

**Gesamtcheck** nach jedem Durchlauf: `node tools/matlib/check.mjs [--fix] [Ordner …]` – Ordner = Dateiname, fehlende Dateien/Vorschauen (nachziehen mit validate.js), keine Bild-Nodes, Kategorie gültig, (`old:` auf eine Dublette) auf das Endziel gesetzt, Reste im Arbeitsordner; dazu Stichproben ähnlicher Materialien (gleiche Kategorie, Farbe/Rauheit nah) gegen Presets.

**Durchläufe** (alle Ergebnisse gültig, keine Bild-Nodes, keine alten Namen):

| Durchlauf | Ordner | Agenten | neu / Dubletten | Agenten-Tokens (je Material) |
|---|---|---|---|---|
| Pilot | 53 quer durch alle Arten | 5 | – | ~740 000 (~14 000) |
| Etappe 1 | 100 (`002_wood` … `architectural_…`) | 10 à 10 | 79 / 21 (viel Aluminium, Gold, Kupfer, mattes Weiß) | ~786 000 (~7 900), ~3–4 min je Agent |
| Etappe 2 | 200 (`architectural_porcelain` … `brushed_aluminio_champagne`) | 20 in zwei Wellen à 10 | 183 / 17 | ~1,69 Mio. (~8 400) |
| Etappe 3 | 2 078 (`brushed_aluminium` … `zomby_skin`) | 208 à 10, fortlaufend (je fertigem Agent startet der nächste) | 1 918 / 160 | ~19,2 Mio. (~9 200 – Prüfläufe im überlasteten Test-Chrome wiederholt) |

Pilot: nah dran sind Ziegel, Schiefer, Parkett, Leder, Tarnmuster, Lack, Mayonnaise; schwächer freie Motive (Goldranken, unregelmäßige Ringe, geschlungene Kordeln, Augen, Glasrisse); 22 Ordner ohne altes Vorschaubild. Etwa die Hälfte aller Ordner hat kein altes Vorschaubild – dort nur nach Zahlen. Ornamente bleiben grob (Arabeske, Sternrelief, Figuren-Relief, Tapetenmuster).

**Fallstricke / Regeln für die Agenten:**
- Größen in **realen Maßen** (Ziegel ~25 × 8 cm, Parkettstab ~7 cm). Datei-UVs legen ein Objekt auf 0..1, RINDR nimmt eine UV-Einheit als 100 mm (Kugel der Sample-Szene: 340 mm → 3,4× zu groß) → Option **„Realer Maßstab“** im Objekt-Mapping (docs/materials.md); die Kugel-Vorschau zeigt den Maßstab nicht (eine Kachel einmal herum).
- Hauptmaterial: manche Bibliotheksdateien enthalten Nebenmaterialien der alten Demo-Szene (Logo, innere Kugel) – `extract.mjs` nimmt das erste Bibliotheksmaterial; besser erkennen (offen).
- Glas/Flüssigkeiten: die Raster-Vorschau zeigt Tönung kaum – nach Zahlen oder HQ-Vorschau (offen).
- Lose `.mat` direkt im Bibliotheksordner (ohne Ordner) werden übersprungen.
- Einzelne Dateien liefern keine Materialklassen (z.B. ein Holz-Ordner, dessen Klassenverzeichnis anders aufgebaut ist – `classes.json` mit leerer Liste, Quelle `?`): ansehen, wenn sie gehäuft auftreten.
- Schwäche von `extract.mjs`: das „alte Vorschaubild“ ist ein Bild, auf das keine Map verweist – manchmal nur eine unbenutzte Textur (Foto, Kratzer); die Agenten merken es meist und gehen nach den Zahlen.
- Jede Vorschau mit altem Render ansehen (AGENT.md) – sonst sehen sich Agenten nur 2–3 von 10 an.
- „render“ im Ordnernamen = Putz, nicht Kunststoff.
- Kachelmosaik zweifarbig („jede Zelle eine von zwei Farben“): Stufe aus `random` → `math` (sub/mul/mul/add) → `ramp` (klemmt auf 0..1).
- **Nebenläufigkeit:** mehr als ~10 Agenten gleichzeitig oder parallele/hintergründige validate-Läufe je Agent machen den gemeinsamen Test-Chrome so langsam (zeitweise 5 min je Datei), dass Prüfläufe abbrechen (schon bei 10 einzelne Timeouts von validate.js, die beim zweiten Lauf durchgehen). AGENT.md verlangt einen Prüflauf nach dem anderen; validate.js/export.js schließen ihren Tab auch bei Abbruch (sonst rendern offene Tabs weiter). Den Export nicht neben laufenden Agenten (dort ~1 Material/min, allein ~1/s). Agenten, die nach ihrem Bericht „auf Hintergrundarbeit warten“, belegen weiter einen Platz – beenden.
- **Marken/Handelsnamen:** Agenten übernehmen Handelsnamen von Werkstoffen als Gattungsbegriff (Mikrofaser-Velours, Polystyrol-Hartschaum, Acrylglas, Klettband …) – Regel in AGENT.md, im Auftrag je Gruppe genannt, wenn der Ordnername eine Marke/Firma/Person/einen Film enthält; `check.mjs` sucht Marken- und Ordnernamen-Wörter in Namen und Notizen.
- **Dubletten:** Agenten markieren zu großzügig (andere Farbe/Oberfläche als „fast gleich“) – AGENT.md: Dublette = austauschbar, im Zweifel keine (in Etappe 3 ~15 von Hand zurückgenommen). Sondermaterialien von RINDR (Seifenblase, Leuchtmarmor …) als Ziel nutzen.
- **Glatte Metalle** wirken in der Raster-Vorschau dunkel – nicht durch weniger Metallic „ausgleichen“ (AGENT.md).
- `export.js` überschreibt `_review.html` mit den exportierten Ordnern – bei Nach-Exporten vorher sichern.

**Flake-Lacke:** Flakes nicht als Sprenkel → Höhe (Relief) bauen – das gibt dunkle Ringe um Glanzpunkte (und traf in HQ einen inzwischen behobenen Fehler des Pathtracers, bei dem der Lack das Relief abbekam – docs/pathtracer.md). Die 9 Metallic-/Flake-Lacke (Ordnerliste `_work/flake-paints.list` – Ordnernamen enthalten Marken, darum nicht hier; beim Graphit-Lack Grund/Flake-Farbe getauscht, Flakes grün) nutzen den Ausgang Flake-Normale (+ Metall/Rauheit je Flake, Auflösung 2048); die übrigen 13 Materialien mit Sprenkel-Relief unter Lack (Granit, Terrazzo, Asphalt, Erdbeere …) behalten ihr Relief – dort sind es echte Erhebungen. Originale im Scratchpad `flake-backup/`.

**Glitzer statt Flecken** – Rezept „K“ für die 9 Flake-Lacke (Ziel: wie Glitzer unter dem Klarlack, Vorbild die Beispielbilder von `flake_paints_1915`): Grund = Lackfarbe, metallisch 0,6, Rauheit 0,4; Sprenkel als feine Splitter (`scale` 200, `size` 0,75, `density` 0,8, `layers` 1, `roundness` 0, `softness` 0, `tone` 0,6–0,8, Flake-Neigung 0,3–0,45), Flake-Farbe = aufgehellte Lackfarbe (Faktor ≤ 2 bis max. 230, damit helle Lacke nicht grell werden), im Flake Metall 1 / Rauheit 0,12; Flake-Größe über die Kachel (fein ~0,12 mm, mittel ~0,19 mm, grob ~0,35 mm). Einzelne helle Flakes auf rauem Grund wirken wie „Schnee“ (jeder spiegelt irgendwo ein Fenster) – der Schimmer muss aus den vielen Flakes selbst entstehen, dann funkelt es nur zum Licht hin. `car_paint_metallic_blue_27` und `car_paint_black_metallic_812` hatten Grund- und Sprenkelfarbe vertauscht (hell mit dunklen Sprenkeln) – mit dem Rezept neu gebaut. Offen: weitere Metallic-Autolacke (Sprenkel → Metall, ohne Flake-Normale) könnten das Rezept ebenfalls bekommen.

**Varianten „… mit Wirbelkratzern“:** für 39 glänzende Autolacke (Klarlack ≥ 0,8, ohne matt/seidenmatt/Streifen/Schlamm/Felgen) – Kratzer-Node im Klarlack mit dem Rezept des Presets `paint-car-swirl-black` (docs/materials.md): Kratzer ~3,2 mm unabhängig von der Kachel (Raster = Kachel-mm × 50 / 32, höchstens 200 – darüber gleicht die Länge aus: 3,2 × Raster / Kachel-mm), 8 je Zelle, Anisotropie voll (Abdeckung × 4), quer Rauheit 0,5, Auflösung 4096. Als zweite `.rindr.json` im Ordner des Originals; Arbeitsdatei `out/<ordner>__swirl.json` mit `variantOf: "old:<ordner>"`; `export.js` nimmt Varianten über den Dateinamen (`node export.js <ordner>__swirl`), `validate.js` benennt die Vorschau nach dem Dateinamen, `check.mjs` akzeptiert `__`-Varianten. Liste: `_work/swirl-variants.list`.

**In RINDRs Bibliothek:** `presets/car-paint.js` – `paint-car-swirl-black` „Autolack schwarz mit Wirbelkratzern“ und `paint-car-flakes-blue` „Autolack tiefblau metallic mit Flakes“ (Glitzer-Rezept K).

## Displacement der Presets

Presets, die mit echter Verschiebung besser aussehen (z.B. Ziegel), tragen den Wert direkt am Preset (`displacement: <cm>` – Objekt-Presets als Eigenschaft, `P(…)`/`m(…)` in outdoor.js/metal.js als 4. Argument `{ displacement }`; keine eigene Sammeldatei), `loadLibraryPresets` (material-presets.js) schreibt ihn an den Ausgabe-Knoten (Regler 0–5 cm). 40 Presets: Ziegel, Mauersteine, Quader, Rustika, Trockenmauer, Geröll, Flusssteine, Pflaster, Großpflaster, Polygonalplatten, Kies, Erde, Dachziegel, Schindeln, Holzschindeln, Stülp-/Deckleistenschalung, Terrassendielen, Well-/Trapezblech, Stehfalz, Rippen-/Fertigteil-/Waschbeton, Ankerlöcher. Werte aus der echten Tiefe und der gebackenen Höhe je Preset (Perzentile, Scratchpad `displib/stats.js`, `calc.py`): cm = Tiefe ÷ (p99 − p1) ÷ 10 (z.B. Ziegel 0,85, Trockenmauer 4,48, Mönch-Nonne 4,75); Mitte überall der Standard 0,5. Über konvexe Kanten wächst nichts, weil die Verschiebung an harten Kanten ausgeblendet wird (displace.js – am Wandstück geprüft: Flusssteine, Mönch-Nonne, Ziegel, Stehfalz sauber); verworfen: Mitte bei p95 für feste Körper (Wände behalten ihr Maß – nur nötig ohne dieses Ausblenden). Echte Tiefen (mm): Ziegel 8 (glasiert 5), Mauersteine 10–20, Quader 15, Rustika 30, Trockenmauer 40, Geröll/Flusssteine 30, Pflaster 10, Großpflaster/Polygonalplatten 15, Terrakotta-Pflaster 6, Kies 8–20, Erde 15, Mönch-Nonne 50, Flachziegel 15, Schindeln 6, Holzschindeln 12, Schalung 18–20, Dielen 10, Wellblech 18, Trapezblech 35, Stehfalz 25, Rippenbeton 20, Fertigteilfugen 15, Ankerlöcher 15, Waschbeton 6. Unter ~5 mm weggelassen (Riffel-/Tränenblech, Nieten, Noppen, Putze, Brettschalungsbeton, Fliesen): auf normale Entfernung sieht das Relief-Shading gleich aus, die Geometrie kostet Millionen Dreiecke. Prüfweg Scratchpad `disp/d.js` mit `wall.stl` (Wandstück 1000 × 600 × 200 mm, Box-UVs), je Preset HQ mit und ohne (`amount=0`). Vorschaubilder der Bibliothek bleiben ohne (Vorschau-Materialien verschieben nichts); Szenen mit schon übernommenen Presets behalten ihren gespeicherten Graphen.
