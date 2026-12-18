# VillaForge Villa – autonome Projektfertigstellung

Dieses Repository enthält jetzt einen ausführbaren Laufzeitdienst: Jedes über die API neu angelegte Projekt erhält einen isolierten Workspace, einen überprüfbaren Aufgabenplan und wird automatisch Schritt für Schritt umgesetzt. Status und Ergebnisse werden lokal gespeichert. Ein Projekt gilt erst als fertig, wenn alle Planaufgaben erledigt und die abschließenden Tests bestanden sind.

## Voraussetzungen und Start

- Node.js 20 oder neuer
- Ein OpenAI-kompatibler Chat-Completions-Endpunkt und ein Modell mit Tool-Calling

```sh
export VILLA_LLM_BASE_URL="https://your-provider.example/v1"
export VILLA_LLM_API_KEY="…"
export VILLA_LLM_MODEL="<vom Provider unterstützte Modell-ID>"
npm test
npm run check
npm start
```

Es gibt keine Laufzeit-NPM-Abhängigkeiten. Die Anbieterwerte sind absichtlich Konfiguration und nicht im Quellcode festgeschrieben. Standardmäßig bindet der Dienst ausschließlich an `127.0.0.1:4317`. Daten landen in `.villa-data/`, Arbeitsbereiche in `workspaces/`; beide Ordner sind lokal und werden nicht durch den Agenten veröffentlicht. Überschreibe Speicherorte bei Bedarf mit `VILLA_DATA_DIR` und `VILLA_WORKSPACE_ROOT`, den Port mit `PORT`.

Für einen bewusst extern erreichbaren Dienst müssen `VILLA_HOST` und ein starkes `VILLA_API_TOKEN` gesetzt werden. Jede API-Anfrage muss dann `Authorization: Bearer <token>` senden. Betreibe ihn zusätzlich nur hinter einer abgesicherten TLS-Terminierung. Das Modell kann Projektdateien bearbeiten; verwende deshalb einen eigenen, isolierten Laufzeitbenutzer und keine vertraulichen Dateien in den Projekt-Workspaces.

## Neues Projekt anlegen

```sh
curl -sS http://127.0.0.1:4317/api/projects \
  -H 'Content-Type: application/json' \
  -d '{"name":"Mein Projekt","objective":"Baue eine kleine Webanwendung mit Dokumentation und automatisierten Tests."}'
```

Das Anlegen startet die Fertigstellung automatisch. Das Ergebnis enthält eine Projekt-ID. Fortschritt und Aufgaben liest du mit:

```sh
curl -sS http://127.0.0.1:4317/api/projects/<UUID>
curl -sS http://127.0.0.1:4317/api/projects
```

Ein blockiertes Projekt lässt sich nach Behebung des angegebenen Problems fortsetzen:

```sh
curl -sS -X POST http://127.0.0.1:4317/api/projects/<UUID>/resume
```

`GET /health` meldet den Dienststatus. Projektstatus sind `queued`, `planning`, `running`, `verifying`, `completed` und `blocked`. Nach einem Prozessneustart wird ein unterbrochener Lauf gespeichert und kann wieder aufgenommen werden.

## Arbeits- und Abnahmegrenzen

Der Agent kann Projektdateien lesen/schreiben und auflisten; `.git`, `.env*`, `node_modules`, Symlinks, absolute Pfade und Pfad-Ausbrüche sind gesperrt. Beliebige Shell-Kommandos sind nicht verfügbar. Wenn nötig, kann er bis zu 40 direkte npm-Registry-Abhängigkeiten mit semver-Versionen installieren; alle Lifecycle-Skripte sind dabei abgeschaltet. Tests/Builds sind nur zulässig, wenn `package.json` die exakt erlaubten Befehle `node --test` oder `vitest run` für Tests bzw. `tsc --noEmit` oder `vite build` für Build enthält.

Ein Plan ist auf zwölf Aufgaben begrenzt, pro Schritt gibt es höchstens 18 Tool-Aufrufe und einen Wiederholungsversuch. Nach Fehlschlag bleibt das Projekt mit Fehlerdetails erhalten und wird nicht als fertig markiert. Es gibt keine automatische Git-Änderung, Paketinstallation, Veröffentlichung, Zahlungsaktion oder externe Projektsynchronisierung.

## API-Übersicht

| Methode | Pfad | Funktion |
|---|---|---|
| `GET` | `/health` | Laufzeitstatus |
| `GET` | `/api/projects` | Alle Projekte (ohne lokale absolute Workspace-Pfade) |
| `POST` | `/api/projects` | Projekt erstellen und automatisch starten; Body: `{ "name", "objective" }` |
| `GET` | `/api/projects/:id` | Status, Aufgaben, Abnahme und Fehler eines Projekts |
| `POST` | `/api/projects/:id/resume` | Blockiertes Projekt fortsetzen |

Die API ist absichtlich minimal und synchronisiert weder auf GitHub noch führt sie Deployments aus. Solche extern sichtbaren Aktionen benötigen separate explizite Integration und Konfiguration.
