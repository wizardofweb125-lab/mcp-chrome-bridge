# MCP Chrome Bridge — Architecture & Troubleshooting

## Architecture

```
┌─────────────┐     stdio      ┌──────────┐    ws://localhost:9876    ┌───────────┐    native msg    ┌──────────────┐
│  Agent       │ ─────────────→ │ server.js │ ──────────────────────→ │  relay.js  │ ←─────────────→ │ native-host.js│
│ (Hermes,     │                │ (MCP)     │                         │ (WebSocket)│                  │              │
│  opencode,   │                └──────────┘                         └──────────┘                  └──────┬───────┘
│  script.py)  │                                                          ↕                               │
└─────────────┘                                                    ws connection                    chrome.runtime
                                                                          ↕                          .connectNative()
                                                                   ┌──────────────┐                       │
                                                                   │  Extension    │←──────────────────────┘
                                                                   │  background.js│
                                                                   │  (service     │──→ chrome.debugger API
                                                                   │   worker MV3) │──→ chrome.tabs API
                                                                   └──────────────┘──→ chrome.tabGroups API
```

### Composants

| Composant | Fichier | Rôle | Process |
|---|---|---|---|
| **MCP Server** | `server.js` | Expose les outils MCP (tabs, navigate, click, etc.) via stdio | Lancé par l'agent (Hermes, opencode) |
| **Relay** | `relay.js` | WebSocket hub — route les commandes entre MCP servers et l'extension | Service systemd (`mcp-chrome-relay.service`) |
| **Native Host** | `native-host.js` | Pont entre le relay (WebSocket) et l'extension (Chrome native messaging) | Lancé par Chrome automatiquement |
| **Extension** | `extension/background.js` | Service worker MV3 — exécute les commandes via chrome.debugger/CDP | Géré par Chrome |

### Flux d'une commande

1. Agent envoie `{ type: "command", id: 1, command: "screenshot", params: { tabId: 123 } }` via stdio
2. `server.js` forward au relay via WebSocket
3. `relay.js` route vers l'extension (vérifie que l'envoyeur est un `mcp-server` enregistré)
4. `native-host.js` reçoit du relay, forward à l'extension via `chrome.runtime.connectNative()`
5. `background.js` exécute la commande (chrome.debugger CDP / chrome.tabs / etc.)
6. Réponse remonte par le même chemin

### Handshake obligatoire

Le relay filtre les commandes — seuls les clients identifiés peuvent envoyer :

```javascript
// S'identifier comme extension
ws.send(JSON.stringify({ type: "hello", agent: "opencode-chrome-bridge" }));

// S'identifier comme MCP server (scripts Python, agents)
ws.send(JSON.stringify({ type: "hello", agent: "mcp-server" }));
```

Sans ce handshake, les commandes sont ignorées silencieusement.

### Service systemd

```
~/.config/systemd/user/mcp-chrome-relay.service
```

Commandes :
```bash
systemctl --user status mcp-chrome-relay
systemctl --user restart mcp-chrome-relay
journalctl --user -u mcp-chrome-relay -f
```

Logs : `/tmp/mcp-chrome-relay.log`

---

## Problèmes connus & Solutions

### 1. Relay ne répond pas (timeout WebSocket)

**Symptôme** : `websocket.WebSocketTimeoutException: Connection timed out` ou commande envoyée mais pas de réponse.

**Cause** : L'extension Chrome (service worker MV3) est en veille. Chrome kill les service workers après ~30s d'inactivité.

**Solution** : L'extension se réveille quand elle reçoit un message via native messaging. Normalement le native-host maintient la connexion. Si ça ne marche pas :
- Recharger l'extension dans `chrome://extensions/` (bouton flèche circulaire)
- Ou recharger n'importe quelle page dans Chrome pour réveiller les extensions

### 2. Extension se connecte puis se déconnecte immédiatement

**Symptôme** dans les logs relay :
```
Extension registered (port 44120)
Extension disconnected
```

**Cause** : Le native-host est le pont, pas l'extension directement. Si le service worker crash ou timeout, le native-host se déconnecte et se reconnecte.

**Solution** : Vérifier les erreurs dans `chrome://extensions/` → "Erreurs" de l'extension. Effacer les erreurs et recharger.

### 3. Relay en EADDRINUSE après restart

**Symptôme** :
```
Error: listen EADDRINUSE: address already in use 0.0.0.0:9876
```

**Cause** : Un ancien process relay tourne encore sur le port 9876.

**Solution** :
```bash
pkill -f "relay.js"
sleep 2
systemctl --user restart mcp-chrome-relay
```

### 4. `file_upload` timeout après 90 secondes

**Symptôme** : `Command 'javascript' timed out after 90000ms`

**Cause** : Le fallback JS DataTransfer encode le fichier en base64 dans le JS. Les fichiers > 1MB produisent des payloads JS énormes qui timeout.

**Solution** : Compresser les images avant l'upload :
```bash
# PNG → JPEG quality 85, réduit ~90% la taille
ffmpeg -y -i image.png -q:v 3 -frames:v 1 -update 1 image_compressed.jpg
```
Viser < 500KB pour les logos, < 800KB pour les bannières.

Le CDP `DOM.setFileInputFiles` (méthode native) ne timeout pas mais ne fonctionne pas avec les shadow DOM fermés (YouTube Studio, Fiverr, etc.).

### 5. `DOM.querySelector` ne trouve pas les éléments dans le shadow DOM

**Symptôme** : `Element not found` pour des sélecteurs qui existent dans l'inspecteur Chrome.

**Cause** : YouTube Studio, Fiverr et autres SPA utilisent des web components avec shadow DOM fermé. `document.querySelector()` ne traverse pas le shadow DOM.

**Solution** : Utiliser `javascript` pour traverser manuellement :
```javascript
// Trouver un élément dans le shadow DOM
function deepFind(root, selector) {
    let el = root.querySelector(selector);
    if (el) return el;
    for (const child of root.querySelectorAll('*')) {
        if (child.shadowRoot) {
            el = deepFind(child.shadowRoot, selector);
            if (el) return el;
        }
    }
    return null;
}
deepFind(document, '#file-selector');
```

### 6. Navigation vers `chrome://` URLs crash l'extension

**Symptôme** : `Uncaught (in promise) Error: Navigation timeout` dans background.js

**Cause** : Les URLs `chrome://` sont protégées — la navigation via `chrome.debugger` ne peut pas y accéder. Le listener `webNavigation.onCompleted` ne se déclenche jamais → timeout.

**Solution** : Ne JAMAIS naviguer vers des URLs `chrome://` via le bridge. Utiliser uniquement des URLs `http://` / `https://`.

### 7. Scripts Python ne reçoivent pas de réponse

**Symptôme** : Le script se connecte, envoie une commande, mais `recv()` timeout.

**Cause** : Le handshake `mcp-server` n'a pas été fait. Le relay ignore les commandes venant de clients non identifiés.

**Solution** :
```python
import websocket, json

ws = websocket.create_connection("ws://localhost:9876", timeout=10)
# OBLIGATOIRE — s'identifier comme MCP server
ws.send(json.dumps({"type": "hello", "agent": "mcp-server"}))
time.sleep(0.3)
# Maintenant les commandes passent
ws.send(json.dumps({"type": "command", "id": 1, "command": "tabs_context", "params": {}}))
```

### 8. Relay restart mais l'extension ne se reconnecte pas

**Symptôme** : `systemctl --user restart mcp-chrome-relay` → le relay tourne mais l'extension ne réapparaît pas dans les logs.

**Cause** : Le native-host était connecté à l'ancien relay. Chrome ne relance pas le native-host automatiquement.

**Solution** :
1. Restart le relay : `systemctl --user restart mcp-chrome-relay`
2. Recharger l'extension dans `chrome://extensions/` (bouton reload)
3. Vérifier dans `/tmp/mcp-chrome-relay.log` que "Extension registered" apparaît

---

## Diagnostic rapide

```bash
# 1. Le relay tourne ?
systemctl --user status mcp-chrome-relay

# 2. L'extension est connectée ?
tail -5 /tmp/mcp-chrome-relay.log
# Doit montrer "Extension registered" sans "Extension disconnected" après

# 3. Test de bout en bout
python3 -c "
import websocket, json, time
ws = websocket.create_connection('ws://localhost:9876', timeout=10)
ws.send(json.dumps({'type': 'hello', 'agent': 'mcp-server'}))
time.sleep(0.3)
ws.send(json.dumps({'type': 'command', 'id': 1, 'command': 'tabs_context', 'params': {}}))
ws.settimeout(10)
print(json.loads(ws.recv()))
ws.close()
"

# 4. Process en cours
ps aux | grep -E "relay|native-host|server.js" | grep -v grep
```
