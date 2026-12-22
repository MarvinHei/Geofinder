# Geofinder

Multiplayer-Suchspiel auf Google Street View: Lobby erstellen, Suchbegriffe festlegen, in der Runde passende Szenen finden und speichern, danach gemeinsam abstimmen. Ohne Konto – jeder wählt seinen Namen selbst.

## Lokal starten

```
npm install
```

`.env.example` nach `.env` kopieren und den Google-Maps-Key eintragen, dann:

```
npm start
```

Die App läuft auf http://localhost:3000.

## Google-Maps-Key

Im Google-Cloud-Projekt muss die **Maps JavaScript API** aktiviert und ein Rechnungskonto hinterlegt sein. Den Key am besten per HTTP-Referrer auf die eigenen Adressen beschränken (z. B. `http://localhost:3000/*` und die Railway-Domain).

## Auf Railway bereitstellen

1. Bei [Railway](https://railway.com) **New Project → Deploy from GitHub repo** wählen und dieses Repository verbinden.
2. Unter **Variables** `GOOGLE_MAPS_API_KEY` mit dem eigenen Key anlegen. `PORT` setzt Railway selbst.
3. Unter **Settings → Networking** eine öffentliche Domain erzeugen (**Generate Domain**).

Railway erkennt das Projekt als Node-App und startet es mit `npm start`. Jeder Push auf `main` löst eine neue Bereitstellung aus.

Hinweise:

- Lobbys liegen nur im Arbeitsspeicher. Bei jedem Neustart oder Deploy gehen laufende Runden verloren.
- Deshalb nur **eine** Instanz betreiben (keine Replikas).

## Technik

Node.js, Express, Socket.IO; Frontend ohne Build-Schritt in `public/`. Länder werden serverseitig über OpenStreetMap/Nominatim ermittelt.
