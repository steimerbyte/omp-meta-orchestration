# omp-meta-orchestration — Scope & Plan (v2)

Stand: 2026-11-24. v2 ersetzt die RPC-Architektur aus v1: Leads laufen **sichtbar** in eigenen Terminal-Fenstern; Kommunikation läuft über einen prozessübergreifenden IRC-Dateibus. Vorbild für die Rollentrennung: `~/workspace/omp-herdr-tools`. Herdr selbst entfällt.

## 1. Ziel

- Genau eine **Master-Session** steuert projektübergreifend **Leads**, je Lead ein eigenes Terminal-Fenster (Orca als Frontend, Kitty/WezTerm als Fallback) mit vollständiger OMP-TUI. Der Mensch kann zusehen und eingreifen.
- Jede andere OMP-Hauptsession ist ein **Peer**: Sie darf lesen und senden, aber nichts spawnen oder schließen. Ein zweiter Prozess mit `ADA_ROLE=master` wird zum Peer; die Steuerrolle bleibt bei einer Session.
- Leads kommunizieren **projektübergreifend** miteinander und mit dem Master über einen IRC-Bus. **Subagents nicht.**
- Ein Tool **`meta_orchestration`** in der Master-Session: `spawn`, `list`, `send`, `wait`, `read`, `close`, `restart`, `resume`, `status`, `interrupt`, `tail`, `pause`, `unpause`.

Ein Lead hat ein eigenes Kontextfenster, eine eigene Session-Datei und ein eigenes Terminal. Worker bleiben `task`-Subagenten des Leads.

## 2. Warum kein RPC (v1 verworfen)

- Ein RPC-Lead ist unsichtbar. Der Nutzer will ihn im Terminal sehen. Der komplette NDJSON-Wire-Client entfällt.
- OMPs `IrcBus`/`AgentRegistry` sind **prozessglobal** ("the main session plus every subagent") — kein Cross-Process-Bus. Für Leads in verschiedenen Projekten und Prozessen braucht es einen Dateibus mit derselben Semantik.
- `orca terminal create --worktree current --command … --json` funktioniert aus dem OMP-Prozess und liefert ein Tab-Handle (`term_…`, gemessen 2026-11-30: 1,0 s im warmen Lauf); der Lead erbt `ORCA_TERMINAL_HANDLE` in seiner Shell. `terminal send` schreibt in dieselbe Shell, `terminal read --screen` liefert den gerenderten Frame, `terminal close` beendet die PTY. `kitty @ launch --type=os-window` (Fenster-ID) und `wezterm cli spawn --new-window` (Pane-ID) bleiben als Fallback.
- Interaktive TUI + Dateipostfach + `pi.sendMessage(..., {triggerTurn:true, deliverAs:"nextTurn"})` funktioniert: Nachricht im Postfach → Turn → Antwort `TERMOK` 1,61–3,22 s nach dem Senden (drei Läufe, 2026-11-30, Orca 1.4.283).

## 3. Architektur

```text
Master (Meta-Session, Tool `meta_orchestration`)
├── orca terminal create --command '… omp …'   → Lead A (Projekt A, TUI sichtbar)
├── orca terminal create --command '… omp …'   → Lead B (Projekt B, TUI sichtbar)
└── Dateibus  ~/.omp/agent/irc/
      agents/<name>.json     Register: role, project, cwd, pid, paneId, sessionFile, heartbeat
      inbox/<name>/*.json    Nachrichten: id, from, to, body, ts, broadcast?
```

- Jeder **main**-Agent (Master, Peer und Lead) hat die Extension geladen, die sein Postfach alle 500 ms pollt und Nachrichten per `pi.sendMessage` zustellt. Idle ⇒ Turn startet; busy ⇒ `nextTurn`-Queue.
- **Subagents** (`ctx.agent.kind === "sub"`) pollen nicht und dürfen das Tool nicht benutzen.
- **Register**: Jeder main-Agent schreibt bei `session_start` seinen Eintrag, aktualisiert ihn per Heartbeat (10 s) und markiert ihn bei `session_shutdown` als beendet. Die PID im Eintrag ist die des OMP-Prozesses.
- **Master-Identität**: Nur eine Session mit `ADA_ROLE=master` oder einem `MASTER`-Marker im `cwd` (Bot-Home; von Hand gestartet, nie gespawnt) registriert sich als `master-######` (SHA-256 der Session-Datei, erste 4 Bytes mod 1e6, sechsstellig). Die ID bleibt über `--resume` stabil, eine fremde Session erbt sie nie — bei Belegung wird deterministisch die nächste freie ID gewählt. Anzeige `master #482913`, als Ziel `#482913`. Ein zweiter `ADA_ROLE=master` findet den lebenden Master im Register und wird Peer. `promote` (Master oder Ziel-Session) gibt einer lebenden Nicht-Master-Session die Rolle ohne Neustart.
- **Peer-Identität**: `peer-######` aus demselben Hash; lesen und senden, kein Spawn. `to:"master"` löst auf den einen lebenden Master auf, ohne Master klarer Fehler.
- **Lead-Identität**: `ADA_ROLE=lead`, `ADA_AGENT_NAME=<name>`, `ADA_MASTER=<master-######>`. Jeder Lead darf nur seinen Master adressieren (`to:"master"` löst auf ihn auf). Ein Bot-Home mit `LEAD`-Marker (ohne lebenden Master auf dem Bus) startet als Lead ohne vererbtes `ADA_MASTER` und übernimmt den einen lebenden Master als Ziel.

## 4. Terminal-Adapter

Reihenfolge, erster Treffer gewinnt:

1. `orca terminal create --worktree current --command '…' --json` → Tab-Handle `term_…` (Default; braucht laufende Orca-App und registrierten Workspace, sonst `selector_not_found`).
2. `kitty @ launch --type=os-window --cwd <cwd> -- sh -c 'cd <cwd> && env … omp …; exec sh'` → Fenster-ID (braucht `allow_remote_control` + `listen_on`).
3. `wezterm cli spawn --new-window --cwd <cwd> -- sh -c '…'` → Pane-ID.
4. `setsid -f wezterm start --cwd <cwd> -- sh -c '…'` (neues GUI-Fenster, keine Pane-ID).
5. `xdg-terminal-exec sh -c '…'` (XDG-Spec; auf diesem System nicht installiert).
6. `gnome-terminal --working-directory=<cwd> -- sh -c '…'` (nicht installiert).

Der Spawn setzt `ADA_PANE_KIND`; der Lead schreibt `paneId` + `paneKind` ins Register (Orca liest `ORCA_TERMINAL_HANDLE`, Kitty `KITTY_WINDOW_ID`, WezTerm `WEZTERM_PANE`). Fehlt der Spawn-Tag, erkennt eine Session ihren Host selbst (`detectHost`): Kitty/WezTerm über ihre Pane-IDs, Orca-Tab über `ORCA_TERMINAL_HANDLE`/`TERM_PROGRAM=Orca`, Orca-Chat über `ORCA_STRUCTURED_SESSION`/`ORCA_AGENT_SESSION_ID`. Orca ist nur aus einem Orca-Host ein Spawn-Ziel; ein fremdes Terminal mit CLI im `PATH` bleibt bei Kitty/WezTerm. `close`, `restart` und `tail --source pane` benutzen nur den passenden Backend — `orca terminal close/send/read` bzw. `kitty @ close-window/send-text/get-text` bzw. `wezterm cli kill-pane/send-text/get-text`. Fremde IDs werden nie angefasst, weil Orca-, Kitty- und WezTerm-IDs kollidieren können.

`close`: passendes Fenster/Pane killen; ohne ID `kill <pid>`.
`restart`: `send-text /exit`, auf das PID-Ende warten, dann `send-text 'env … omp --resume <sessionFile>'`; ohne ID `close` + neues Fenster.
`resume`: neues Fenster mit `omp --resume <sessionFile>`.

Warum diese Reihenfolge: Orca ist das aktuelle Frontend und damit der Default; Kitty und WezTerm bleiben vollständig unterstützt; `xdg-terminal-exec` und `gnome-terminal` fehlen auf diesem System.

## 5. Tool-API

Ein einziges Tool, Name **`meta_orchestration`**. Jeder Call ist damit eindeutig von `task`, `read`, `write` und Co. getrennt:

`meta_orchestration({ action: "spawn", name: "starsearch-lead", cwd: "~/workspace/star-search" })`

Der Präfix sitzt am Tool-Namen, nicht an jeder Aktion; die Aktionen bleiben kurz. Die Tool-Beschreibung beginnt mit `Meta-orchestration:` und grenzt explizit ab: Leads in eigenen Terminals und ein IRC-Bus, **keine** `task`-Subagenten.

| `action` | Felder | Wirkung |
|---|---|---|
| `list` | – | Register: Name, Rolle, Projekt, PID, Pane, Status, Heartbeat |
| `spawn` | `name`, `cwd`, `prompt?`, `wait?`, `model?`, `role?` | Terminal + OMP-Lead; wartet optional auf `hello`, sendet optional das Briefing |
| `send` | `to`, `text` | IRC-Nachricht an Lead/Master (`to:"all"` nur Master) |
| `wait` | `from?`, `timeoutMs?` | auf die nächste Bus-Nachricht warten (optional von einem Absender) |
| `read` | `target`, `lines?` | letzte Assistant-Nachricht aus der Lead-Session-JSONL |
| `close` | `target` | Pane killen, Prozess beenden, Register schließen |
| `restart` | `target`, `cwd?` | OMP in derselben Pane neu starten (`/exit` + `--resume`), Pane bleibt; Fallback `close` + neues Fenster |
| `resume` | `name`, `cwd?` | Lead aus seiner Session-Datei in neuem Fenster starten |
| `status` | `target?` | Health: Status, Heartbeat-Alter, Inbox, Session-Größe, letzte Zeile, Warnungen |
| `interrupt` | `target` | Bus-Nachricht `kind:"interrupt"`; die Lead-Extension ruft `ctx.abort()` |
| `tail` | `target`, `lines?`, `source?` | Session-Events (`role: text`) oder Pane-Text |
| `pause`/`unpause` | `target` | Zustellung anhalten/freigeben (Flag `paused/<name>.json`) |

- `target`/`from`/`to`: exakter Name, sonst eindeutiges Präfix; bei Mehrdeutigkeit Kandidatenliste.
- `spawn wait:"hello"` wartet auf die Registrierung des Leads, `wait:"turn"` zusätzlich auf seinen ersten Turn.
- `read` liest die Session-Datei, nicht das Terminal; kein PTY-Parsing.

## 6. Nachrichten und Zustellung

Format: `{id, from, to, body, ts, broadcast?}` als JSON, atomar per `tmp`+`rename` in `inbox/<to>/`.

- Zustellung ist **at-least-once**: Datei wird nach `sendMessage` gelöscht; ein Crash dazwischen kann ein Duplikat erzeugen. Kein Exactly-once.
- Offline-Leads: Nachricht bleibt im Postfach und wird beim nächsten Start zugestellt. Kein TTL in v1; `list` zeigt das Alter.
- Ein Postfach hat genau einen Empfänger; kein Locking nötig.
- **Auto-Notify**: Bei terminalem `agent_end` (`kind=main`, nicht `willContinue`/`awaitingAsyncWork`) sendet ein Lead eine einzeilige Nachricht an `ADA_MASTER`: `[lead] <name> turn ended — <letzte Zeile>`, 200 Zeichen. Das ersetzt Herdr-Notify und `report`.
- Lead-zu-Lead-Antworten sind normale `send`-Aufrufe; der Empfänger sieht sie als Custom Message und kann antworten.

## 7. Guards

- `spawn`/`resume`/`close`/`restart`/`interrupt`/`pause`/`unpause` nur wenn `ctx.agent.kind === "main"` **und** `role === "master"`. Lead und Peer steuern keine anderen Agenten.
- `send`/`wait`/`read` nur für `main`; Subagents bekommen einen Fehler.
- Broadcast `to:"all"` nur vom Master und nur an lebende Leads, nicht an Peers.
- Kontrollziele (`close`, `restart`, `resume`, `interrupt`, `pause`, `unpause`) sind nur gespawnte Leads; Peers und Masters werden abgelehnt.
- Postfach-Polling nur in `main`-Sessions; `session_shutdown` stoppt den Timer.

## 8. Was gegenüber Herdr wegfällt

- Herdr, Panes als Steuerung, PTY-Parsing, `keys`, `explain`, `report`, `mode:"terminal"`.
- Der RPC-Wire-Client aus v1.
- Rollen-/Task-Templates: Rolle ist eine Datei (`--append-system-prompt` nicht nötig, der Lead läuft interaktiv; Rolle über `ADA_ROLE` und die globale Lead-Anweisung).

## 9. Fehlerfälle

| Fall | Verhalten |
|---|---|
| Orca ohne registrierten Workspace (`selector_not_found`), Kitty ohne Socket, kein Terminal erreichbar | Der jeweilige Versuch wird übersprungen; sonst Fallback-Kette; ohne Terminal-Strategie klarer Fehler |
| Lead stirbt | Heartbeat stale + PID tot ⇒ `dead` in `list`; `close` räumt Pane ab |
| doppelter Name | Fehler; `list` zeigt den lebenden Eintrag |
| `send` an unbekannten Namen | Fehler; an bekannten toten Lead Fehler mit `resume`-Hinweis |
| Master wird beendet | Leads laufen weiter (eigene Terminals); nächster Master findet sie per `list`/`read` |
| Pane-ID fehlt (`wezterm start`, OS-Terminal) | `close` per PID |
| Nachricht doppelt | möglich (at-least-once); Empfänger sieht zwei identische Nachrichten |

## 10. Tests & Abnahme

- **Unit** (ohne Modell, ohne Terminal): Register lesen/schreiben, Nachrichten-JSON, Präfix-Auflösung, Terminal-Kommandoaufbau, JSONL-Parser, Subagent-Guard, Notify-Suppression.
- **E2E**: `spawn` öffnet ein Fenster, `hello` kommt an; `send` weckt den Lead, Antwort per Notify/`read`; zwei Leads in verschiedenen `cwd` senden sich gegenseitig; `restart` startet OMP im selben Tab neu (gleiche Pane-ID, neue PID); `close` killt den Tab; `resume` lädt die Session.
- **Beweis-Messung**: `bun e2e.ts` mit Orca 1.4.283, drei Läufe: Spawn 434–511 ms, `TERMOK` 1,61–3,22 s nach dem Senden, Restart gleiche Pane-ID in 2,53–3,14 s, Resume 1,43–1,49 s, gesamter Lauf 11,75–12,97 s.
- **Abnahme**: alle Aktionen funktionieren; Subagent kann nicht senden; Master sieht nach Neustart die laufenden Leads.

## 11. Meilensteine

1. **M1** Dateibus + Register + Extension-Polling, E2E mit einem Lead.
2. **M2** Terminal-Adapter + `spawn`/`list`/`close`.
3. **M3** `send`/`wait`/`read`/`resume`, Guards, Auto-Notify.
4. **M4** Tests, README, Installation, CHANGELOG.

## 12. Risiken

- **Orca-App** muss laufen und der `cwd` ein registrierter Workspace sein (`orca repo add <path>`); sonst greift der Fallback. **Kitty-Remote-Control** (`allow_remote_control` + `listen_on`) bzw. **WezTerm-Server** muss laufen; sonst greift der nächste Fallback (andere Flag-Syntax, nicht alle Pfade getestet).
- **Dateibus** ist at-least-once und hat kein Ordering über Prozesse außer `ts`/`id`.
- **Agent-Dir global**: Unterschiedliche `PI_CODING_AGENT_DIR`-Profile sehen sich nicht.
- **`sendMessage`-Wake** ist in einer interaktiven TUI bewiesen, aber nicht unter paralleler Last mit mehreren Leads gemessen.
- **Terminal-Umgebung** erbt die Umgebung des Terminal-Servers, nicht die der Meta-Session; env-basierte API-Keys müssen dort vorhanden sein.
