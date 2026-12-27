# Veiled Presence Protocol (v1)

`veiled-presence` supports two transports in `auto` mode:

1. **Veiled Desktop Local IPC** (preferred — zero authentication setup, never conflicts with Discord's `discord-ipc-0`).
2. **Scoped Activity Token HTTP API** (fallback for browser-only Veiled users).

---

## 1. Payload Schema (`VeiledCodingActivity`)

All fields are strictly bounded and sanitized before leaving the editor:

```json
{
  "type": "CODING",
  "app": "Visual Studio Code",
  "language": "ts",
  "details": "Editing transport.ts",
  "state": "Workspace: veiled-presence",
  "largeImageKey": "ts",
  "largeImageText": "Editing a TS file",
  "smallImageKey": "vscode",
  "smallImageText": "Visual Studio Code",
  "startedAt": 1796914978755
}
```

- `type`: always `"CODING"`.
- `app`, `details`, `state`, `largeImageText`, `smallImageText`: UTF-8 strings with control characters stripped, max **64 characters**.
- `language`, `largeImageKey`, `smallImageKey`: lowercase icon keys matching `/^[a-z0-9_-]{1,48}$/` (no arbitrary external image URLs).
- `startedAt`: optional epoch timestamp in milliseconds.
- `repositoryUrl`: optional `https://` URL (no embedded credentials; omitted by default unless `veiled.removeRemoteRepository` is set to `false`).

---

## 2. Veiled Desktop Local IPC

- **Windows:** `\\.\pipe\veiled-ipc-0` (probes slots `0..3`)
- **macOS / Linux:** `$XDG_RUNTIME_DIR/veiled-ipc-0` (falls back to `$TMPDIR/veiled-ipc-0` or `/tmp/veiled-ipc-0`, slots `0..3`)

### Framing
Each message is a **4-byte little-endian unsigned integer (`uint32LE`)** byte length followed by a UTF-8 JSON object (max frame size `65536` bytes):

```
+--------------------+---------------------------------+
| uint32LE byteLen   | UTF-8 JSON IpcFrame             |
+--------------------+---------------------------------+
```

### Handshake & Operations
1. Client connects and sends:
   ```json
   { "op": "HELLO", "version": 1, "pid": 12345, "client": "veiled-presence-vscode" }
   ```
2. Veiled Desktop replies:
   ```json
   { "op": "READY", "version": 1 }
   ```
3. Client sends activity updates:
   ```json
   { "op": "SET_ACTIVITY", "version": 1, "pid": 12345, "payload": { ... } }
   ```
4. Client clears activity on idle / disconnect:
   ```json
   { "op": "CLEAR_ACTIVITY", "version": 1, "pid": 12345 }
   ```
5. Heartbeat: Desktop may send `{ "op": "PING", "version": 1 }`; client replies `{ "op": "PONG", "version": 1 }`.
6. When the IPC socket closes, Veiled Desktop automatically clears that editor's `CODING` activity slot.

---

## 3. Scoped Activity Token HTTP Fallback

Used when `veiled.transport` is `"http"` or when `"auto"` cannot detect Veiled Desktop and a token is stored in VS Code `SecretStorage` (`Veiled Presence: Set Activity Token`).

- **Update coding activity:**
  - `POST {veiled.apiBaseUrl}/api/v1/presence/coding`
  - Headers: `Authorization: Bearer <scoped-activity-token>`, `Content-Type: application/json`
  - Body: `{ "activity": VeiledCodingActivity }`
- **Clear coding activity:**
  - `DELETE {veiled.apiBaseUrl}/api/v1/presence/coding`
  - Headers: `Authorization: Bearer <scoped-activity-token>`
- **Rate limiting:** Client deduplicates identical payloads and enforces a minimum 5-second interval between HTTP updates.
- **Invalid/revoked token:** On `401` or `403`, the extension stops sending updates and surfaces a status bar prompt to update the token.
