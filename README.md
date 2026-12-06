# omp-meta-orchestration

Genau ein Master spawnt sichtbare OMP-Leads in eigenen Terminal-Fenstern (eigener Kontext, eigene Session-Datei) und steuert sie projektübergreifend über einen Dateibus. Jede andere OMP-Hauptsession ist ein **Peer**: Sie darf lesen und senden, aber nichts spawnen oder schließen. Ausdrücklich **nicht** für `task`-Subagenten, kein Herdr, kein PTY-Parsing.

## Installation

```bash
omp plugin install "$HOME/workspace/omp-meta-orchestration"
```

Der Master wird von Hand gestartet, nie gespawnt — genau einer pro Bus:

```bash
env ADA_ROLE=master omp
```

In Orca als eigener Tab:

```bash
orca terminal create --worktree current --title master --command "env ADA_ROLE=master omp"
```

Dauerhaft als Orca-Bot: Bot `ADA` mit Agent `omp` anlegen. Der Bot-Name selbst deklariert die Rolle: `bot.json` im Home mit `"name": "ADA"` ⇒ Master. Ein zweiter Bot-Name (`"name": "Khador"`) ⇒ Lead; alle übrigen Bot-Chats sind Leads. Ein leeres Datei-Marker-File `MASTER` bzw. `LEAD` im Home überschreibt den Bot-Namen (Override); `ADA_ROLE` gewinnt gegen alles.

```bash
# Override, falls der Bot einmal nicht ADA heißen soll:
touch ~/.orca/bots/ada/MASTER
touch ~/.orca/bots/khador/LEAD
```

Sein OMP-Prozess startet mit `cwd = ~/.orca/bots/ada` und wird beim nächsten Sessionstart Master; ohne Bot-Name, Marker oder `ADA_ROLE` bleibt er Peer.

Der Marker ist die Deklaration; die Rollenumsatzung passiert erst ein Neustart des Bot-Chats (Orca-Chat-Tab schließen und neu öffnen). Für einen laufenden Chat gibt es `meta_orchestration({action:"promote", target})`: der Master (oder die Ziel-Session selbst) schickt dem Ziel eine `promote`-Nachricht, und das Ziel registriert sich sofort ohne Neustart als `master-######` um.

Ein LEAD-Marker ohne vererbtes `ADA_MASTER` bindet seinen Lead fest an den einen lebenden Master; ohne lebenden Master bleibt `to:"master"` unbeantwortet (Literal), bis einer startet.

Das Profil des Referenz-Masters (SOUL) steht in [`docs/ada-profile.md`](docs/ada-profile.md); die laufende Kopie liegt in `~/.orca/bots/ada/SOUL.md`.

Jede OMP-Session ohne `ADA_ROLE`, ohne Marker und ohne Bot-Name ist ein Peer — außer ein Orca-Chat (`ORCA_STRUCTURED_SESSION`/`ORCA_AGENT_SESSION_ID`) in einem Projekt-Root: der erste Agent in einem Projekt ist dessen Lead, weitere Chats im selben Root werden Peers. Ein zweiter Prozess mit Master-Rolle erkennt den lebenden Master im Register und wird selbst Peer; die Rolle wird nie geteilt.

Jede beteiligte OMP-Instanz muss das Plugin geladen haben — Master und jeder Lead. Ohne die Extension schreibt ein Lead keinen Registereintrag und pollt kein Postfach.

Für Entwicklung und E2E statt Installation:

```bash
omp -e "$HOME/workspace/omp-meta-orchestration/index.ts"
export META_ORCHESTRATION_EXTENSION="$HOME/workspace/omp-meta-orchestration/index.ts"
```

`META_ORCHESTRATION_EXTENSION` liest der Master und gibt sie als `-e <pfad>` an die von `spawn`/`resume` erzeugten Leads weiter.

Orca ist der Default: eine laufende Orca-App und ein registrierter Workspace (`orca repo add <cwd>`, einmal pro Projekt). Der Spawn ruft `orca terminal create --worktree current --command … --json` auf, bekommt eine `term_…`-ID zurück und öffnet den Lead als Tab, ohne den Fokus zu stehlen. Ist der `cwd` kein Orca-Workspace, scheitert der Versuch mit `selector_not_found` und die Fallback-Kette greift.

Kitty bleibt als Fallback und braucht Remote Control in `~/.config/kitty/kitty.conf`:

```conf
allow_remote_control socket-only
listen_on unix:${XDG_RUNTIME_DIR}/kitty-omp
```

Danach Kitty einmal neu starten; erst dann bekommt OMP `KITTY_LISTEN_ON`. Danach WezTerm, dann OS-Terminals.

Ein laufender OMP-Prozess erkennt seinen Host selbst (`detectHost` in `terminal.ts`): `KITTY_WINDOW_ID` → Kitty, `WEZTERM_PANE` → WezTerm, `ORCA_TERMINAL_HANDLE` oder `TERM_PROGRAM=Orca` → Orca-Tab, `ORCA_STRUCTURED_SESSION`/`ORCA_AGENT_SESSION_ID` → Orca-Chat, sonst OS-Terminal. Ein gesetzter `ADA_PANE_KIND` (Spawn-Tag) gewinnt dagegen. Orca wird nur aus einem Orca-Host als Spawn-Ziel angeboten — ein fremdes Terminal mit Orca-CLI im `PATH` spawnt weiter in Kitty/WezTerm. Ein von Hand gestarteter Lead in einem Orca-Tab oder Kitty-Fenster registriert seine Pane-ID damit selbst und ist ohne Spawn-Tag `close`-/`restart`-fähig.

## Tool-API

Ein Tool, Name `meta_orchestration`. `target`/`from`/`to` akzeptieren den exakten Namen oder ein eindeutiges Präfix; bei Mehrdeutigkeit kommt die Kandidatenliste.

| Aktion | Felder | Wirkung |
|---|---|---|
| `list` | – | Register: Name, Rolle, Projekt, PID, Pane, Status (`alive`/`dead`/`ended`), Heartbeat-Alter, Postfachgröße |
| `spawn` | `name`, `cwd`, `prompt?`, `wait?` (`hello`\|`turn`), `model?`, `role?` | Öffnet Terminal und interaktiven OMP-Lead; `prompt` oder der Continuation-Prompt wird per Bus nachgereicht; `wait:"hello"` wartet auf die Registrierung (30 s), `wait:"turn"` zusätzlich auf die erste Lead-Nachricht (300 s) |
| `send` | `to`, `text` | IRC-Nachricht an Lead/Master; `to:"all"` nur Master (an alle lebenden Nicht-Master). ACP-Chats werden per `orca agent send` geweckt |
| `wait` | `from?`, `timeoutMs?` | Blockiert auf die nächste Bus-Nachricht, optional nur von einem Absender (Default 60000 ms) |
| `read` | `target`, `lines?` | Letzte Assistant-Textnachricht aus der Session-JSONL des Leads, letzte `lines` Zeilen (Default 40) |
| `close` | `target` | Tab per `orca terminal close`, Fenster per `kitty @ close-window` bzw. Pane per `wezterm cli kill-pane` (je nach aufgezeichnetem `paneKind`), danach `SIGTERM` per PID (omp kann beides überleben); Register wird als beendet markiert |
| `restart` | `target`, `cwd?` | OMP in derselben Pane neu starten: `/exit` per `terminal send`/`send-text`, warten auf das PID-Ende, dann `omp --resume <sessionFile>` in die Shell; ohne Pane-ID Fallback `close` + neues Fenster |
| `resume` | `name`, `cwd?` | Startet den Lead in neuem Fenster mit `omp --resume <sessionFile>` und sendet den Continuation-Prompt; `cwd` default: gespeichertes `cwd` |
| `status` | `target?` | Health je Lead: Status, Heartbeat-Alter, Inbox-Größe, Session-Größe, letzte Zeile, Warnungen (stale, dead, volle Inbox) |
| `interrupt` | `target` | Bricht den laufenden Turn ab: Bus-Nachricht `kind:"interrupt"`, die Lead-Extension ruft `ctx.abort()`; Session bleibt |
| `tail` | `target`, `lines?`, `source?` (`session`\|`pane`) | Letzte Session-Events als `role: text` oder den sichtbaren Fenster-/Pane-Text per `orca terminal read --screen`, `kitty @ get-text` bzw. `wezterm cli get-text` |
| `pause`/`unpause` | `target` | Hält die Bus-Zustellung an bzw. gibt sie frei; Nachrichten bleiben in der Inbox |
| `promote` | `target` | Weist der Ziel-Session die Master-Rolle zu. Nur der Master oder die Ziel-Session selbst. Bei einem ACP-Ziel geht die `promote`-Nachricht per Bus und die Ziel-Session meldet sich ohne Neustart als `master-######` an |

## Beispiele

```ts
meta_orchestration({
  action: "spawn",
  name: "star-lead",
  cwd: "~/workspace/star-search",
  prompt: "Projekt star-search. Lies SCOPE.md, plane die nächsten Schritte.",
  wait: "turn",
})
```

```ts
meta_orchestration({ action: "send", to: "star-lead", text: "Status?" })
meta_orchestration({ action: "wait", from: "star-lead", timeoutMs: 120000 })
```

```ts
meta_orchestration({ action: "read", target: "star-lead", lines: 20 })
```

```ts
meta_orchestration({ action: "close", target: "star-lead" })
```

```ts
meta_orchestration({ action: "resume", name: "star-lead" })
```

## Dateibus

- Register: `~/.omp/agent/irc/agents/<name>.json`
- Postfach: `~/.omp/agent/irc/inbox/<name>/<ts>-<id>.json`
- Nachricht: `{id, from, to, body, ts, broadcast?}`

Alles wird atomar per `tmp`+`rename` geschrieben; ein Leser sieht nie eine halbe Datei. Jeder `main`-Agent pollt sein Postfach alle 200 ms und stellt Nachrichten per `pi.sendMessage(..., {triggerTurn:true, deliverAs:"nextTurn"})` zu. Eine ACP-Session (Orca-Chat, `hasUI: false`) kann so keinen Turn starten: Ihre Nachrichten bleiben liegen und kommen über `before_agent_start` mit dem nächsten Prompt. `send` an eine ACP-Session weckt sie deshalb über `orca agent send <ORCA_AGENT_SESSION_ID>`; ohne Orca-ID schlägt `send` fehl, statt die Nachricht zu verlieren.

Zustellung ist **at-least-once**: Die Datei wird nach `sendMessage` gelöscht; ein Crash dazwischen erzeugt ein Duplikat. Offline-Nachrichten bleiben liegen und kommen beim nächsten Start. Kein TTL, keine Reihenfolge über Prozesse außer `ts`/`id`. Heartbeat alle 10 s; `alive`/`dead` ergibt sich aus PID-Lebendigkeit und `endedAt`.

Am terminalen `agent_end` (nicht `willContinue`/`awaitingAsyncWork`) sendet ein Lead automatisch eine einzeilige Nachricht mit `kind: "done"` an `ADA_MASTER`: `[lead] <name> done — <letzte Zeile>`, auf 200 Zeichen gekürzt.

## Identität und Env

| Variable | Bedeutung |
|---|---|
| `ADA_ROLE` | `master` nur für die eine Steuer-Session (von Hand gesetzt); `lead` für gespawnte Worker; ohne Wert wird die Rolle deklariert: Bot-Name (`ADA` ⇒ master, jeder andere ⇒ lead), dann `MASTER`/`LEAD`-Marker, dann Orca-Chat ⇒ lead, sonst peer. Die Rechte hängen an dieser Rolle, nicht an der bloßen Existenz der Variable |
| `ADA_AGENT_NAME` | Registername; Default für den Master `master-######`, für einen Peer `peer-######` (je sechsstellig aus der Session-Datei, Anzeige `#######`), für einen Lead `lead` (gespawnt) bzw. `<ordner>-lead` (Marker-Lead, z. B. `khador-lead`). Ein expliziter Wert ≠ `master` gewinnt |
| `ADA_MASTER` | Name des Masters (`master-######`); Ziel des Auto-Notify, wird an Leads vererbt. Ein Lead darf nur diesen Master adressieren; ein Peer löst `to:"master"` auf den einen lebenden Master auf |
| `ADA_PANE_KIND` | `orca`, `kitty` oder `wezterm`; vom Spawn gesetzt. Ohne Tag erkennt der Lead seinen Host selbst (`detectHost`). Bestimmt, welches Terminal den aufgezeichneten `paneId` steuert |
| `KITTY_WINDOW_ID` | Fenster-ID des Kitty-Leads; landet mit `paneKind: "kitty"` im Register |
| `WEZTERM_PANE` | Pane-ID des WezTerm-Leads; landet mit `paneKind: "wezterm"` im Register |
| `ORCA_TERMINAL_HANDLE` | Tab-Handle des Orca-Leads (`term_…`); landet mit `paneKind: "orca"` im Register |
| `PI_CODING_AGENT_DIR` | Bus-Wurzel, Default `~/.omp/agent` |

Namenskollision: Ein Lead registriert sich bei belegtem Wunschnamen als `<name>-<pid>`. Master- und Peer-IDs (`master`, `master-######`, `peer-######`) sind für Leads reserviert.

## Rollen und Identität

Genau ein Master pro Bus. Er registriert sich als `master-######`: sechs Ziffern aus den ersten 4 Bytes von SHA-256 der Session-Datei modulo 1e6. Die Statuszeile zeigt `master #482913`, als Ziel genügt `#482913`. Die ID bleibt über `omp --resume` stabil; ist sie von einer anderen Session belegt (auch tot oder beendet), wird deterministisch die nächste freie ID gewählt — eine fremde ID wird nie wiederverwendet.

Ein Peer registriert sich als `peer-######` (gleiches Hash-Verfahren) und adressiert den Master mit `to:"master"`. Ohne lebenden Master schlägt das mit `no live master` fehl; bei mehreren mit `ambiguous`. Ein Lead ist fest an `ADA_MASTER` gebunden: `to:"master"` löst auf den eigenen Master auf, jeder fremde Master wird abgelehnt. Bindet `restart` einen Lead neu, zeigt `ADA_MASTER` auf den aufrufenden Master. Ein Lead ohne `ADA_MASTER` übernimmt beim Start den einen lebenden Master als Ziel; hat die Session selbst noch keinen Master, kann sie sich per `promote` selbst zum Master machen (Rolle `master`, keine Sperre gegen einen nachfolgenden Master-Start — die Singleton-Regel greift erst beim nächsten Start der anderen Session).

## Guards

- Subagent (`ctx.agent.kind !== "main"`): jede Aktion wird mit Fehler abgelehnt.
- Master (`role === "master"`): alle Aktionen.
- Lead und Peer: dürfen `list`, `send`, `wait`, `read`, `status`, `tail`; nicht `spawn`, `close`, `restart`, `interrupt`, `pause`, `unpause`, `resume`, `promote`.
- `to:"all"` darf nur der Master und erreicht nur lebende Leads, keine Peers.
- Kontrollziele (`close`, `restart`, `resume`, `interrupt`, `pause`, `unpause`) sind nur gespawnte Leads; Peers und der Master selbst werden abgelehnt. `promote` zielt auf eine lebende Nicht-Master-Session und nur vom Master oder von der Ziel-Session selbst aus.
- Kontroll-Aktionen (`close`, `restart`, `interrupt`, `pause`, `unpause`) auf die aufrufende Session sind gesperrt.

## Tests

```bash
bun test
```

Deckt Dateibus (Register, Nachrichten, Präfix-Auflösung, Warten), Terminal-argv, JSONL-Parser und Guards ab. Kein E2E in `bun test`.

## E2E

```bash
bun e2e.ts
```

Öffnet genau einen sichtbaren Terminal-Tab (Orca zuerst; Kitty/WezTerm als Fallback) mit einem interaktiven Lead aus diesem Checkout (`omp -e ./index.ts`), wartet auf die Registrierung, schickt eine Bus-Nachricht, wartet auf den Auto-Notify mit `TERMOK`, liest die Session-JSONL, startet den Lead per `restart` im selben Tab neu (gleiche Pane-ID, neue PID), schließt den Tab, startet denselben Lead per `--resume` erneut und schließt ihn wieder. Der Lauf räumt Register, Postfächer, Session-Verzeichnis, `.e2e-<pid>` und Tabs selbst auf. Gemessen auf dieser Box, Orca 1.4.283, drei Läufe: Spawn 434–511 ms, Registrierung innerhalb 2 s, Antwort `TERMOK` 1,61–3,22 s nach dem Senden, Restart 2,53–3,14 s, Resume 1,43–1,49 s, gesamter Lauf 11,75–12,97 s.

## Grenzen

- Reihenfolge: `orca terminal create` (Default; braucht laufende Orca-App und registrierten Workspace), Kitty-Remote-Control, `wezterm cli spawn`, `setsid -f wezterm start`, `xdg-terminal-exec`, `gnome-terminal`. Kitty braucht `allow_remote_control socket-only` und `listen_on unix:${XDG_RUNTIME_DIR}/kitty-omp` in `kitty.conf`; ohne Socket (`KITTY_LISTEN_ON`) wird Kitty übersprungen. Nach einer Änderung an `kitty.conf` muss die Kitty-Instanz neu starten.
- Kitty- und WezTerm-Fenster laufen `sh -c '<omp>; exec sh'`, damit `restart` nach `/exit` wieder OMP starten kann; Orca tippt `--command` in seine Login-Shell, dort genügt derselbe Befehl ohne Wrapper. Der Spawn setzt `ADA_PANE_KIND`; der Lead schreibt `paneId` + `paneKind` ins Register, und nur der passende Backend darf dieses Fenster schließen, neu starten oder auslesen (Orca-, Kitty- und WezTerm-IDs kollidieren sonst).
- Das Terminal erbt die Env des Terminal-Servers, nicht die der Master-Session; env-basierte API-Keys müssen dort stehen. Der Lead startet mit dem absoluten Pfad des laufenden OMP-Binaries (`process.execPath`), damit eine PATH des Terminal-Servers ohne `~/.local/bin` nicht ins Leere läuft. `spawn`/`resume` setzen die Bus-Wurzel (`PI_CODING_AGENT_DIR`) deshalb explizit auf die des Masters; zwei unabhängige Master in verschiedenen Profilen sehen sich trotzdem nicht.
- `wezterm start` und die OS-Default-Terminals liefern keine Pane-ID; dort geht `close` über die PID und `restart` über `close` + neues Fenster.
