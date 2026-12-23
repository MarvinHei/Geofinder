# Geofinder

Multiplayer-Suchspiel auf Google Street View: Lobby erstellen, Suchbegriffe festlegen, in der Runde passende Szenen finden und speichern, danach gemeinsam abstimmen. Ohne Konto – jeder wählt seinen Namen selbst.

Auf der Startseite lässt sich zwischen zwei Spielen wechseln:

- **Geofinder** – Begriffe festlegen, passende Szenen in Street View finden, gemeinsam abstimmen.
- **Earthspotter** – alle landen am selben zufälligen Ort in Street View und tippen auf der Karte, wo sie sind. Je näher der Tipp, desto mehr Punkte (bis zu 5000 pro Runde).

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

## Auf Render bereitstellen (kostenlos)

Das Repository enthält mit `render.yaml` eine fertige Konfiguration.

1. Bei [Render](https://render.com) mit GitHub anmelden und **New → Blueprint** wählen.
2. Dieses Repository verbinden. Render liest `render.yaml` und legt den Dienst `geofinder` im Free-Tarif an.
3. Beim Anlegen den Wert für `GOOGLE_MAPS_API_KEY` eintragen.

Danach ist die App unter einer `…onrender.com`-Adresse erreichbar. Jeder Push auf `main` löst eine neue Bereitstellung aus.

Im Free-Tarif schläft der Dienst nach 15 Minuten ohne Aktivität ein; das Aufwachen dauert etwa eine Minute. Laufende Runden halten ihn wach.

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
