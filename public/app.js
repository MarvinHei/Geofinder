/* global io, google */
(() => {
  const $ = (s) => document.querySelector(s);
  const socket = io();

  const SUGGESTIONS = [
    'Ein roter Briefkasten', 'Ein Hund', 'Eine Katze', 'Ein Fahrrad mit Korb', 'Eine Windmühle',
    'Ein Leuchtturm', 'Eine Palme', 'Ein gelbes Auto', 'Eine Telefonzelle', 'Ein Zebrastreifen',
    'Eine Kirche', 'Ein Spielplatz', 'Ein Traktor', 'Eine Brücke über einen Fluss', 'Ein Polizeiauto',
    'Ein Bus', 'Eine Tankstelle', 'Ein Mensch mit Hut', 'Ein Boot', 'Ein Kreisverkehr',
    'Eine Flagge', 'Graffiti', 'Ein Motorrad', 'Eine Kuh', 'Ein Schaf', 'Ein Pferd',
    'Schnee', 'Ein Strand', 'Ein Wohnmobil', 'Ein Fußballplatz', 'Ein Stoppschild',
    'Ein Regenschirm', 'Eine Baustelle', 'Ein Kran', 'Eine Statue', 'Ein Springbrunnen',
    'Ein Marktstand', 'Ein Kinderwagen', 'Eine Parkbank', 'Ein Zug', 'Ein Flugzeug',
    'Ein Lieferwagen', 'Eine Ampel auf Rot', 'Ein Wasserturm', 'Ein Tunnel', 'Ein Taxi',
    'Jemand, der in die Kamera winkt', 'Ein Basketballkorb', 'Ein Müllwagen', 'Ein Esel',
  ];


  // Länder für die Whitelist/Blacklist (ISO-Codes, Namen liefert der Browser auf Deutsch)
  const COUNTRY_CODES = ('AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BM BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CL '
    + 'CM CN CO CR CU CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FO FR GA GB GD GE GG GH GI GL GM GN GQ GR GT GW GY HN HR HT HU '
    + 'ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN '
    + 'MR MT MU MV MW MX MY MZ NA NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN '
    + 'SO SR SS ST SV SY SZ TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VN VU WS XK YE ZA ZM ZW').split(' ');
  const regionNames = new Intl.DisplayNames(['de'], { type: 'region' });
  const COUNTRIES = COUNTRY_CODES
    .map((code) => ({ code, name: regionNames.of(code) || code }))
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const countryName = (code) => (COUNTRIES.find((c) => c.code === code) || { name: code }).name;

  // Flagge mit Ländername als Tooltip
  function flag(code, name) {
    if (!code) return null;
    const label = name || countryName(code.toUpperCase());
    return el('img', { class: 'flag', src: `/flags/${code.toLowerCase()}.svg`, alt: label, title: label });
  }

  function countryAllowed(code) {
    const { countryMode, countries } = state.settings;
    if (countryMode === 'allow') return countries.includes(code);
    if (countryMode === 'block') return !countries.includes(code);
    return true;
  }

  function countryRuleNodes() {
    const { countryMode, countries } = state.settings;
    if (countryMode === 'all' || (countryMode === 'block' && !countries.length)) return [];
    const flags = countries
      .map((code) => ({ code, name: countryName(code) }))
      .sort((x, y) => x.name.localeCompare(y.name, 'de'))
      .map((c) => flag(c.code, c.name));
    return [el('span', { textContent: countryMode === 'allow' ? 'Nur erlaubt:' : 'Nicht erlaubt:' }), ...flags];
  }

  let state = null;
  let prevPhase = null;
  let clockOffset = 0;
  let voteKey = null;

  // ---------- Hilfsfunktionen ----------

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3200);
  }

  function showView(id) {
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== id;
  }

  // Sitzung dauerhaft im Browser merken: übersteht Neuladen, Schließen des Tabs und Browser-Neustart
  const SESSION_MAX_AGE = 12 * 60 * 60 * 1000;
  const session = {
    get() {
      try {
        const sess = JSON.parse(localStorage.getItem('gf-session'));
        if (!sess || !sess.code || Date.now() - (sess.at || 0) > SESSION_MAX_AGE) return null;
        return sess;
      } catch { return null; }
    },
    set(sess) {
      try { localStorage.setItem('gf-session', JSON.stringify({ ...sess, at: Date.now() })); } catch { /* privater Modus */ }
    },
    clear() {
      try { localStorage.removeItem('gf-session'); } catch { /* egal */ }
    },
  };

  function setUrlCode(code) {
    const url = new URL(location.href);
    if (code) url.searchParams.set('lobby', code);
    else url.searchParams.delete('lobby');
    history.replaceState(null, '', url);
  }

  // ---------- Google Maps laden ----------

  let mapsError = null;
  const mapsReady = new Promise((resolve, reject) => {
    window.__gfMapsReady = resolve;
    window.gm_authFailure = () => {
      mapsError = 'Google Maps hat den API-Key abgelehnt. Prüfe GOOGLE_MAPS_API_KEY in der .env-Datei und ob die „Maps JavaScript API“ aktiviert ist.';
      showMapsError();
    };
    fetch('/config')
      .then((r) => r.json())
      .then((cfg) => {
        const s = document.createElement('script');
        const key = cfg.mapsKey ? `key=${encodeURIComponent(cfg.mapsKey)}&` : '';
        s.src = `https://maps.googleapis.com/maps/api/js?${key}v=weekly&loading=async&callback=__gfMapsReady`;
        s.async = true;
        s.onerror = () => reject(new Error('load'));
        document.head.append(s);
      })
      .catch(reject);
  });
  mapsReady.catch(() => {
    mapsError = 'Google Maps konnte nicht geladen werden. Prüfe deine Internetverbindung und lade die Seite neu.';
    showMapsError();
  });

  function showMapsError() {
    const box = $('#maps-error');
    box.textContent = mapsError;
    box.hidden = !mapsError;
  }

  // Karten zeigen die Welt genau einmal: kein Herauszoomen, bis sie sich wiederholt
  const WORLD_ONLY = { latLngBounds: { north: 85, south: -85, west: -180, east: 180 }, strictBounds: true };

  // ---------- Suchphase: Street View + Karte ----------

  let playPano = null;
  let playMap = null;
  let coverageLayer = null;
  let svService = null;

  function ensurePlayMaps() {
    if (playMap) return;
    svService = new google.maps.StreetViewService();
    playMap = new google.maps.Map($('#pano'), {
        restriction: WORLD_ONLY,
      center: { lat: 48, lng: 10 },
      zoom: 4,
      minZoom: 2,
      disableDefaultUI: true,
      zoomControl: true,
      streetViewControl: true, // das Männchen zum Ablegen auf der Karte
      gestureHandling: 'greedy',
      clickableIcons: false,
    });
    // Street View der Karte: öffnet sich, sobald das Männchen abgelegt wird
    playPano = playMap.getStreetView();
    playPano.setOptions({
      addressControl: false,
      fullscreenControl: false,
      motionTracking: false,
      motionTrackingControl: false,
      enableCloseButton: false, // eigener „Zur Karte“-Button
      zoomControl: false,
      panControl: false,
    });
    coverageLayer = new google.maps.StreetViewCoverageLayer();
    // Sperrflächen: decken nicht erlaubte Länder samt blauer Abdeckung ab
    playMap.data.setStyle({
      fillColor: '#c9ced6', fillOpacity: 0.96,
      strokeColor: '#7d8794', strokeWeight: 1, clickable: false,
    });
    syncMapLayers();
    playPano.addListener('visible_changed', syncMapLayers);
    playPano.addListener('visible_changed', () => state && state.phase === 'playing' && render());
    playPano.addListener('visible_changed', checkCountryHere);
    playPano.addListener('position_changed', checkCountryHere);
  }

  // Solange Street View offen ist, ruhen die Karten-Ebenen darunter (spart Rechenarbeit)
  function syncMapLayers() {
    if (!playMap) return;
    const onMap = !playPano.getVisible();
    coverageLayer.setMap(onMap && $('#toggle-coverage').checked ? playMap : null);
    playMap.data.setMap(onMap ? playMap : null);
  }

  // Länderregel: Street View in einem nicht erlaubten Land wird sofort wieder geschlossen.
  // Geprüft wird beim Betreten und danach alle ~500 m (z. B. beim Überqueren einer Grenze).
  let lastChecked = null;
  let checkSeq = 0;

  function distanceMeters(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
    return Math.sqrt(dLat * dLat + dLng * dLng) * 6371000;
  }

  function checkCountryHere() {
    if (!state || state.phase !== 'playing' || state.settings.countryMode === 'all') return;
    if (!playPano.getVisible()) {
      lastChecked = null;
      return;
    }
    const p = playPano.getPosition();
    if (!p) return;
    const here = { lat: p.lat(), lng: p.lng() };
    const local = localVerdict(here);
    if (local && !local.allowed) {
      // eindeutig in einem gesperrten Land: sofort schließen, ohne auf den Server zu warten
      checkSeq++;
      lastChecked = null;
      playPano.setVisible(false);
      toast(`${countryName(local.code)} ist in dieser Runde nicht erlaubt – setze das Männchen woanders ab.`);
      return;
    }
    if (local && local.allowed) return; // eindeutig erlaubt: keine Server-Anfrage nötig
    if (lastChecked && distanceMeters(lastChecked, here) < 500) return;
    lastChecked = here;
    const seq = ++checkSeq;
    socket.emit('country:check', here, (res) => {
      if (seq !== checkSeq || !res || res.allowed !== false || !playPano.getVisible()) return;
      playPano.setVisible(false);
      toast(`${res.name} ist in dieser Runde nicht erlaubt – setze das Männchen woanders ab.`);
    });
  }

  // Ländergrenzen werden nur geladen, wenn eine Länderregel gilt
  let borders = null;
  function loadBorders() {
    if (!borders) {
      borders = fetch('/geo/countries.json')
        .then((r) => r.json())
        .then((topo) => {
          const features = window.topojson.feature(topo, topo.objects.countries).features;
          borderIndex = features.filter((f) => f.geometry).map((f) => {
            const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
            let minX = 180, minY = 90, maxX = -180, maxY = -90;
            for (const poly of polys) for (const [x, y] of poly[0]) {
              if (x < minX) minX = x; if (x > maxX) maxX = x;
              if (y < minY) minY = y; if (y > maxY) maxY = y;
            }
            return { iso2: f.properties.iso2, polys, box: [minX, minY, maxX, maxY] };
          });
          return features;
        })
        .catch(() => { borders = null; return []; });
    }
    return borders;
  }

  // Land an einer Koordinate laut Grenzdaten ('' = Meer/unbekannt, null = Daten noch nicht geladen)
  let borderIndex = null;
  function inRing(ring, x, y) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function countryAt(lat, lng) {
    if (!borderIndex) return null;
    for (const c of borderIndex) {
      if (lng < c.box[0] || lng > c.box[2] || lat < c.box[1] || lat > c.box[3]) continue;
      for (const poly of c.polys) {
        let inside = false;
        for (const ring of poly) if (inRing(ring, lng, lat)) inside = !inside; // Löcher heben sich auf
        if (inside) return c.iso2;
      }
    }
    return '';
  }

  // Sofort-Urteil aus den Grenzdaten. Weil diese grob sind, zählt es nur, wenn auch der Umkreis
  // (~8 km) eindeutig ist – sonst entscheidet wie bisher der Server.
  function localVerdict(here) {
    const center = countryAt(here.lat, here.lng);
    if (!center) return null;
    const dLat = 0.07;
    const dLng = 0.07 / Math.max(0.2, Math.cos((here.lat * Math.PI) / 180));
    const allowed = countryAllowed(center);
    for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const code = countryAt(here.lat + a * dLat, here.lng + b * dLng);
      if (!code || countryAllowed(code) !== allowed) return null;
    }
    return { allowed, code: center };
  }

  let maskKey = '';
  function updateCountryMask() {
    if (!playMap || !state) return;
    const { countryMode, countries } = state.settings;
    const key = `${countryMode}:${[...countries].sort().join(',')}`;
    if (key === maskKey) return;
    maskKey = key;
    playMap.data.forEach((f) => playMap.data.remove(f));
    if (countryMode === 'all') return;
    loadBorders().then((features) => {
      if (key !== maskKey) return;
      const blocked = features.filter((f) => f.properties.iso2 && !countryAllowed(f.properties.iso2));
      playMap.data.addGeoJson({ type: 'FeatureCollection', features: blocked });
    });
  }

  function showMapAt(pos, zoom) {
    playPano.setVisible(false);
    playMap.setCenter(pos);
    playMap.setZoom(zoom);
  }

  function enterPlay() {
    mapsReady.then(() => {
      if (!state || state.phase !== 'playing') return;
      ensurePlayMaps();
      playPano.setVisible(false); // jede Runde beginnt auf der Karte
      // Handy: Begriffe zunächst als eingeklapptes Bottom-Sheet, damit die Karte frei ist
      setCollapsed(isMobile());
      updateCountryMask();
      render();
    }).catch(() => {});
  }

  function captureScene(termId) {
    if (!playPano || !playPano.getVisible() || !playPano.getPano() || !playPano.getPosition()) {
      return toast('Setze zuerst das Männchen auf die Karte.');
    }
    const pov = playPano.getPov();
    const pos = playPano.getPosition();
    const view = {
      pano: playPano.getPano(),
      heading: pov.heading,
      pitch: pov.pitch,
      zoom: playPano.getZoom() || 0,
      lat: pos.lat(),
      lng: pos.lng(),
    };
    const term = state.terms.find((t) => t.id === termId);
    if (state.settings.countryMode !== 'all') toast('Land wird geprüft …');
    socket.emit('capture:save', { termId, view }, (res) => {
      if (res && res.error) return toast(res.error);
      toast(`Gespeichert: ${term ? term.text : ''}`);
    });
  }

  // ---------- Abstimmung: Street View ----------

  let votePano = null;
  let viewerPano = null;

  // Gespeicherte Ansicht in einem frei begehbaren Street View zeigen
  function newSavedPano(node) {
    return new google.maps.StreetViewPanorama(node, {
      addressControl: false,
      fullscreenControl: false,
      motionTracking: false,
      motionTrackingControl: false,
      enableCloseButton: false,
      zoomControl: false,
      panControl: false,
      linksControl: true, // Pfeile zum Weitergehen
      clickToGo: true,
      scrollwheel: true,
    });
  }

  function showSavedView(pano, view) {
    svService = svService || new google.maps.StreetViewService();
    const apply = (panoId) => {
      pano.setPano(panoId);
      pano.setPov({ heading: view.heading, pitch: view.pitch });
      pano.setZoom(view.zoom);
      pano.setVisible(true);
    };
    // Falls die Panorama-ID nicht mehr gültig ist, über die Koordinaten suchen
    svService.getPanorama({ pano: view.pano })
      .then(() => apply(view.pano))
      .catch(() => svService.getPanorama({ location: { lat: view.lat, lng: view.lng }, radius: 50 })
        .then(({ data }) => apply(data.location.pano))
        .catch(() => toast('Diese Szene konnte nicht geladen werden.')));
  }

  function showVoteView(view) {
    if (!votePano) votePano = newSavedPano($('#vote-pano'));
    showSavedView(votePano, view);
  }

  // ---------- Ergebnis: Funde einzeln ansehen ----------

  let viewerItems = [];
  let viewerIndex = -1;

  function openViewer(index) {
    if (!viewerItems.length) return;
    viewerIndex = (index + viewerItems.length) % viewerItems.length;
    const r = viewerItems[viewerIndex];
    $('#viewer').hidden = false;
    $('#viewer-progress').textContent = `${viewerIndex + 1} / ${viewerItems.length}`;
    $('#viewer-term').textContent = r.term;
    $('#viewer-player').replaceChildren(r.playerName, ' ', flag(r.view.countryCode, r.view.country) || '');
    $('#viewer-prev').hidden = $('#viewer-next').hidden = viewerItems.length < 2;
    mapsReady.then(() => {
      if (!viewerPano) viewerPano = newSavedPano($('#viewer-pano'));
      showSavedView(viewerPano, r.view);
    }).catch(() => toast(mapsError || 'Google Maps fehlt.'));
  }

  function closeViewer() {
    $('#viewer').hidden = true;
    viewerIndex = -1;
  }

  // ---------- Earthspotter ----------

  // Länder mit brauchbarer Street-View-Abdeckung – daraus werden ohne Länderregel die Orte gezogen
  const SPOT_COUNTRIES = ('US CA MX GT CO EC PE BO CL AR UY BR GB IE IS PT ES FR BE NL LU DE CH AT IT MT DK NO SE FI EE LV LT '
    + 'PL CZ SK HU SI HR RS ME MK AL GR BG RO UA TR IL JO AE IN LK BD KG MN TH KH MY SG ID PH TW JP KR '
    + 'ZA LS SZ BW KE UG RW GH SN NG TN AU NZ').split(' ');
  const PLAYER_COLORS = ['#ffb347', '#5cc8ff', '#ef6461', '#b78cff', '#4cc38a', '#ff8ad1', '#f5e960', '#7fa6ff', '#ff9f6b', '#9be37a', '#d0d5dd', '#c08457'];

  const formatKm = (km) => (km < 1 ? `${Math.round(km * 1000)} m`
    : km < 100 ? `${km.toFixed(1).replace('.', ',')} km` : `${Math.round(km).toLocaleString('de-DE')} km`);

  function randomPointIn(country) {
    // größere Landesteile häufiger wählen als kleine Inseln
    const polys = country.polys;
    const weights = polys.map((poly) => poly[0].length);
    let pick = Math.random() * weights.reduce((a, b) => a + b, 0);
    let poly = polys[0];
    for (let i = 0; i < polys.length; i++) { pick -= weights[i]; if (pick <= 0) { poly = polys[i]; break; } }
    let minX = 180, minY = 90, maxX = -180, maxY = -90;
    for (const [x, y] of poly[0]) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    for (let i = 0; i < 40; i++) {
      const lng = minX + Math.random() * (maxX - minX);
      const lat = minY + Math.random() * (maxY - minY);
      let inside = false;
      for (const ring of poly) if (inRing(ring, lng, lat)) inside = !inside;
      if (inside) return { lat, lng };
    }
    return null;
  }

  // Sucht zufällige Orte mit offizieller Street-View-Abdeckung (läuft im Browser des Hosts)
  async function pickSpots(n) {
    await loadBorders();
    if (!borderIndex) return [];
    const sv = new google.maps.StreetViewService();
    const strict = state.settings.countryMode === 'allow';
    const pool = borderIndex.filter((c) => c.iso2 && countryAllowed(c.iso2) && (strict || SPOT_COUNTRIES.includes(c.iso2)));
    if (!pool.length) return [];
    const weight = (c) => Math.sqrt((c.box[2] - c.box[0]) * (c.box[3] - c.box[1])) + 2;
    const total = pool.reduce((a, c) => a + weight(c), 0);
    const spots = [];
    for (let tries = 0; spots.length < n && tries < n * 30; tries++) {
      let pick = Math.random() * total;
      let country = pool[0];
      for (const c of pool) { pick -= weight(c); if (pick <= 0) { country = c; break; } }
      const point = randomPointIn(country);
      if (!point) continue;
      try {
        const { data } = await sv.getPanorama({
          location: point, radius: 30000,
          preference: google.maps.StreetViewPreference.NEAREST,
          sources: [google.maps.StreetViewSource.OUTDOOR],
        });
        const lat = data.location.latLng.lat();
        const lng = data.location.latLng.lng();
        const code = countryAt(lat, lng);
        if (code && !countryAllowed(code)) continue;
        if (!data.links || !data.links.length) continue; // einzelne 360°-Fotos auslassen
        if (!/Google/i.test(data.copyright || '')) continue; // nur offizielle Aufnahmen, keine Nutzerfotos
        if (spots.some((sp) => distanceMeters(sp, { lat, lng }) < 20000)) continue;
        spots.push({ pano: data.location.pano, lat, lng });
      } catch { /* hier gibt es kein Street View – weiter */ }
    }
    return spots;
  }

  let picking = false;
  async function startSpotterGame() {
    if (picking) return;
    picking = true;
    render();
    try {
      await mapsReady;
      const locations = await pickSpots(state.settings.rounds);
      if (!state || state.phase !== 'lobby') return;
      if (locations.length < state.settings.rounds) {
        toast('Es wurden nicht genug Orte mit Street View gefunden – lockere die Länderregel.');
        return;
      }
      socket.emit('game:start', { locations }, (res) => res && res.error && toast(res.error));
    } catch {
      toast(mapsError || 'Google Maps konnte nicht geladen werden.');
    } finally {
      picking = false;
      render();
    }
  }

  let spotPano = null;
  let spotMap = null;
  let spotMarker = null;
  let spotStart = null; // Start-Panorama der Runde
  let spotKey = null;
  let resultMap = null;
  let resultKey = null;
  let resultOverlays = [];

  function placeSpotMarker(pos) {
    if (!spotMarker) spotMarker = new google.maps.Marker({ map: spotMap, position: pos });
    else { spotMarker.setPosition(pos); spotMarker.setMap(spotMap); }
    render();
  }

  function setSpotFull(full) {
    $('#spot-guess').classList.toggle('full', full);
    const label = full ? 'Vollbild verlassen' : 'Karte im Vollbild';
    const btn = $('#spot-full');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(full));
  }

  function setupSpotRound() {
    const sp = state.spot;
    const moving = state.settings.moving;
    if (!spotPano) {
      spotPano = new google.maps.StreetViewPanorama($('#spot-pano'), {
        addressControl: false, showRoadLabels: false, fullscreenControl: false,
        motionTracking: false, motionTrackingControl: false, enableCloseButton: false,
        zoomControl: false, panControl: false,
      });
      // „Nur umsehen“: jeder Schritt wird sofort zurückgenommen
      spotPano.addListener('pano_changed', () => {
        if (state && state.phase === 'playing' && state.spot && !state.settings.moving
          && spotStart && spotPano.getPano() !== spotStart) spotPano.setPano(spotStart);
      });
      spotMap = new google.maps.Map($('#spot-map'), {
        restriction: WORLD_ONLY,
        center: { lat: 25, lng: 10 }, zoom: 1, minZoom: 1,
        disableDefaultUI: true, zoomControl: true, clickableIcons: false,
        gestureHandling: 'greedy', draggableCursor: 'crosshair',
      });
      spotMap.addListener('click', (e) => {
        if (!state || state.phase !== 'playing' || !state.spot || state.spot.myGuess) return;
        placeSpotMarker({ lat: e.latLng.lat(), lng: e.latLng.lng() });
      });
    }
    spotStart = sp.pano;
    spotPano.setOptions({ linksControl: moving, clickToGo: moving });
    spotPano.setPano(sp.pano);
    spotPano.setPov({ heading: Math.floor(Math.random() * 360), pitch: 0 });
    spotPano.setZoom(0);
    spotPano.setVisible(true);
    if (spotMarker) spotMarker.setMap(null);
    spotMap.setCenter({ lat: 25, lng: 10 });
    spotMap.setZoom(1);
    if (sp.myGuess) placeSpotMarker(sp.myGuess); // nach dem Neuladen
    $('#spot-guess').classList.remove('open');
    setSpotFull(false);
    render();
  }

  function renderSpot() {
    const s = state;
    const sp = s.spot;
    const me = s.players.find((p) => p.id === s.you.id);
    $('#spot-round').textContent = `Runde ${sp.round}/${sp.total}`;
    $('#spot-score').textContent = `${(me ? me.score : 0).toLocaleString('de-DE')} Punkte`;

    if (s.phase === 'playing') {
      $('#spot-reveal').hidden = true;
      resultKey = null;
      const key = `${s.round}:${sp.round}`;
      if (key !== spotKey) {
        spotKey = key;
        mapsReady.then(() => state && state.spot && state.phase === 'playing' && setupSpotRound()).catch(() => toast(mapsError || 'Google Maps fehlt.'));
      }
      const active = s.players.filter((p) => p.connected);
      const guessed = active.filter((p) => p.guessed).length;
      const hasMarker = !!(spotMarker && spotMarker.getMap());
      $('#spot-submit').hidden = !!sp.myGuess;
      $('#spot-submit').disabled = !hasMarker;
      $('#spot-status').textContent = sp.myGuess
        ? `Tipp abgegeben – warte auf die anderen (${guessed}/${active.length}).`
        : (hasMarker ? '' : 'Klicke auf die Karte, um deinen Tipp zu setzen.');
      $('#spot-home').hidden = !s.settings.moving;
      $('#spot-end').hidden = !s.you.isHost;
      $('#spot-map-toggle').hidden = false;
      $('#spot-guess').hidden = false;
      updateTimer();
      return;
    }

    // Auflösung
    $('#spot-reveal').hidden = false;
    $('#spot-timer').textContent = '--:--';
    const ans = sp.answer;
    $('#spot-reveal-title').replaceChildren(`Runde ${sp.round}/${sp.total}`, flag(ans.countryCode, ans.country) || '',
      el('span', { class: 'muted', textContent: ans.country || '' }));
    const colorOf = (id) => PLAYER_COLORS[Math.max(0, s.players.findIndex((p) => p.id === id)) % PLAYER_COLORS.length];
    $('#spot-reveal-list').replaceChildren(...sp.guesses.map((g) =>
      el('li', {},
        el('span', { class: 'dot', style: `background:${colorOf(g.playerId)}` }),
        el('span', { class: 'name', textContent: g.name + (g.playerId === s.you.id ? ' (Du)' : '') }),
        el('span', { class: 'dist', textContent: g.km === null ? 'kein Tipp' : formatKm(g.km) }),
        el('span', { class: 'points', textContent: `+${g.points.toLocaleString('de-DE')}` }))));
    $('#spot-next').hidden = !s.you.isHost;
    $('#spot-next').textContent = sp.last ? 'Zum Ergebnis' : 'Nächste Runde';
    const host = s.players.find((p) => p.isHost);
    $('#spot-reveal-hint').textContent = s.you.isHost ? '' : `${host ? host.name : 'Der Host'} startet die nächste Runde.`;

    const key = `${s.round}:${sp.round}`;
    if (key === resultKey) return;
    resultKey = key;
    mapsReady.then(() => {
      if (!resultMap) {
        resultMap = new google.maps.Map($('#spot-result-map'), {
        restriction: WORLD_ONLY,
          center: ans, zoom: 3, minZoom: 1, disableDefaultUI: true, zoomControl: true,
          clickableIcons: false, gestureHandling: 'greedy',
        });
      }
      for (const o of resultOverlays) o.setMap(null);
      resultOverlays = [];
      const bounds = new google.maps.LatLngBounds();
      bounds.extend(ans);
      resultOverlays.push(new google.maps.Marker({
        map: resultMap, position: ans, zIndex: 10, title: 'Gesuchter Ort',
        icon: { path: google.maps.SymbolPath.CIRCLE, scale: 11, fillColor: '#4cc38a', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 3 },
        label: { text: '★', color: '#06301c', fontSize: '13px' },
      }));
      for (const g of sp.guesses) {
        if (g.km === null) continue;
        const pos = { lat: g.lat, lng: g.lng };
        const color = colorOf(g.playerId);
        bounds.extend(pos);
        resultOverlays.push(new google.maps.Polyline({
          map: resultMap, path: [pos, ans], geodesic: true, strokeColor: color, strokeOpacity: 0.9, strokeWeight: 2,
        }));
        resultOverlays.push(new google.maps.Marker({
          map: resultMap, position: pos, title: `${g.name}: ${formatKm(g.km)}`,
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 9, fillColor: color, fillOpacity: 1, strokeColor: '#0f1720', strokeWeight: 2 },
          label: { text: (g.name[0] || '?').toUpperCase(), color: '#0f1720', fontSize: '11px', fontWeight: '700' },
        }));
      }
      if (sp.guesses.some((g) => g.km !== null)) resultMap.fitBounds(bounds, 70);
      else { resultMap.setCenter(ans); resultMap.setZoom(5); }
    }).catch(() => toast(mapsError || 'Google Maps fehlt.'));
  }

  // ---------- Spielwahl (Startseite) ----------

  const MODES = {
    finder: { name: 'Geofinder', tagline: 'Einigt euch auf Begriffe, sucht sie auf Street View und stimmt gemeinsam über die Funde ab.' },
    spotter: { name: 'Earthspotter', tagline: 'Ihr landet irgendwo auf der Welt in Street View und tippt auf der Karte, wo ihr seid. Je näher, desto mehr Punkte.' },
  };
  let homeMode = localStorage.getItem('gf-mode') === 'spotter' ? 'spotter' : 'finder';

  function applyMode() {
    const mode = state ? state.mode : homeMode;
    document.body.dataset.mode = mode;
    document.title = MODES[mode].name;
    for (const n of document.querySelectorAll('.game-name')) n.textContent = MODES[mode].name;
    $('#home-tagline').textContent = MODES[mode].tagline;
    for (const b of document.querySelectorAll('#mode-switch button')) b.classList.toggle('active', b.dataset.mode === mode);
  }

  // ---------- Rendering ----------

  function render() {
    applyMode();
    if (!state) {
      showView('view-home');
      return;
    }
    const spotter = state.mode === 'spotter';
    const views = { lobby: 'view-lobby', playing: spotter ? 'view-spot' : 'view-play', reveal: 'view-spot', voting: 'view-vote', results: 'view-results' };
    showView(views[state.phase]);
    if (state.phase === 'lobby') renderLobby();
    if (spotter && (state.phase === 'playing' || state.phase === 'reveal')) renderSpot();
    if (!spotter && state.phase === 'playing') renderPlay();
    if (state.phase === 'voting') renderVote();
    if (state.phase === 'results') renderResults();
    else if (!$('#viewer').hidden) closeViewer();
  }

  function playerRow(p) {
    return el('li', { class: p.connected ? '' : 'offline' },
      el('span', { class: 'name', textContent: p.name }),
      p.id === state.you.id ? el('span', { class: 'tag you', textContent: 'Du' }) : null,
      p.isHost ? el('span', { class: 'tag', textContent: 'Host' }) : null,
      p.connected ? null : el('span', { class: 'muted', textContent: 'offline' }),
      state.you.isHost && p.id !== state.you.id && p.connected
        ? el('button', { class: 'btn small ghost', title: 'Host-Rolle übergeben', textContent: 'Zum Host', dataset: { host: p.id } }) : null,
      state.you.isHost && p.id !== state.you.id && state.phase === 'lobby'
        ? el('button', { class: 'x-btn', title: 'Aus der Lobby entfernen', textContent: '×', dataset: { kick: p.id } }) : null);
  }

  let sliding = false; // Host zieht gerade am Zeitlimit-Regler

  function renderLobby() {
    const s = state;
    $('#lobby-code').textContent = s.code;
    $('#player-count').textContent = s.players.length;
    $('#player-list').replaceChildren(...s.players.map(playerRow));

    const sel = $('#set-minutes');
    sel.hidden = !s.you.isHost;
    const minutesText = (m) => (m === 1 ? '1 Minute' : `${m} Minuten`);
    if (!sliding) {
      sel.value = String(s.settings.minutes);
      $('#set-minutes-value').textContent = minutesText(s.settings.minutes);
    }
    $('#set-minutes-value').hidden = !s.you.isHost;
    $('#set-minutes-text').hidden = s.you.isHost;
    $('#set-minutes-text').textContent = s.settings.minutes === 1 ? '1 Minute' : `${s.settings.minutes} Minuten`;

    const progSel = $('#set-progress');
    progSel.hidden = !s.you.isHost;
    if (document.activeElement !== progSel) progSel.value = s.settings.showProgress ? '1' : '0';
    $('#set-progress-text').hidden = s.you.isHost;
    $('#set-progress-text').textContent = s.settings.showProgress ? 'Sichtbar' : 'Verborgen';

    // Earthspotter-Einstellungen
    const spotter = s.mode === 'spotter';
    const secText = (sec) => (sec < 60 ? `${sec} Sekunden` : sec % 60 ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} Minuten` : minutesText(sec / 60));
    for (const [id, value, text] of [
      ['rounds', s.settings.rounds, s.settings.rounds === 1 ? '1 Runde' : `${s.settings.rounds} Runden`],
      ['seconds', s.settings.roundSeconds, secText(s.settings.roundSeconds)],
    ]) {
      const input = $(`#set-${id}`);
      input.hidden = !s.you.isHost;
      $(`#set-${id}-value`).hidden = !s.you.isHost;
      $(`#set-${id}-text`).hidden = s.you.isHost;
      $(`#set-${id}-text`).textContent = text;
      if (!sliding) { input.value = String(value); $(`#set-${id}-value`).textContent = text; }
    }
    const moveSel = $('#set-moving');
    moveSel.hidden = !s.you.isHost;
    if (document.activeElement !== moveSel) moveSel.value = s.settings.moving ? '1' : '0';
    $('#set-moving-text').hidden = s.you.isHost;
    $('#set-moving-text').textContent = s.settings.moving ? 'Erlaubt' : 'Nur umsehen';

    $('#btn-start').hidden = !s.you.isHost;
    $('#btn-start').disabled = spotter ? picking : s.terms.length === 0;
    $('#btn-start').textContent = spotter && picking ? 'Orte werden gesucht …' : 'Runde starten';
    const host = s.players.find((p) => p.isHost);
    $('#lobby-hint').textContent = s.you.isHost
      ? (!spotter && s.terms.length === 0 ? 'Legt mindestens einen Begriff fest.' : '')
      : `Warte, bis ${host ? host.name : 'der Host'} die Runde startet …`;

    $('#term-count').textContent = s.terms.length;
    $('#term-empty').hidden = s.terms.length > 0;
    $('#term-intro').textContent = s.you.isHost
      ? 'Du legst die Begriffe fest. Vorschläge der anderen kannst du übernehmen oder ablehnen.'
      : 'Schlage Begriffe vor – der Host entscheidet, welche in die Runde kommen.';
    $('#term-submit').textContent = s.you.isHost ? 'Hinzufügen' : 'Vorschlagen';
    $('#term-list').replaceChildren(...s.terms.map((t) =>
      el('li', { class: s.you.isHost ? '' : 'fixed' },
        el('span', { textContent: t.text }),
        s.you.isHost ? el('button', { class: 'x-btn', title: 'Entfernen', textContent: '×', dataset: { remove: t.id } }) : null)));

    $('#suggest-box').hidden = s.suggestions.length === 0;
    $('#suggest-count').textContent = s.suggestions.length;
    $('#suggest-list').replaceChildren(...s.suggestions.map((t) =>
      el('li', {},
        el('span', { class: 'what' },
          el('span', { textContent: t.text }),
          el('span', { class: 'muted', textContent: ` – von ${t.by === s.you.id ? 'dir' : t.byName}` })),
        s.you.isHost ? el('button', { class: 'btn small', textContent: 'Übernehmen', dataset: { accept: t.id } }) : null,
        s.you.isHost || t.by === s.you.id
          ? el('button', { class: 'x-btn', title: s.you.isHost ? 'Ablehnen' : 'Zurückziehen', textContent: '×', dataset: { reject: t.id } }) : null)));

    // Länderregel
    const { countryMode, countries } = s.settings;
    const modeSel = $('#set-country-mode');
    modeSel.hidden = !s.you.isHost;
    if (document.activeElement !== modeSel) modeSel.value = countryMode;
    $('#set-country-text').hidden = s.you.isHost;
    $('#set-country-text').textContent = { all: 'Alle Länder', allow: 'Nur bestimmte Länder', block: 'Länder ausgeschlossen' }[countryMode];
    $('#country-box').hidden = countryMode === 'all';
    $('#country-hint').hidden = !s.you.isHost || countryMode !== 'all';
    $('#country-form').hidden = !s.you.isHost;
    $('#country-empty').hidden = countries.length > 0;
    $('#country-empty').textContent = countryMode === 'allow' ? 'Noch kein Land erlaubt.' : 'Noch kein Land ausgeschlossen.';
    $('#country-list').replaceChildren(...countries
      .map((code) => ({ code, name: countryName(code) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'de'))
      .map((c) => el('li', { class: s.you.isHost ? '' : 'fixed' },
        flag(c.code, c.name),
        el('span', { textContent: c.name }),
        s.you.isHost ? el('button', { class: 'x-btn', title: 'Entfernen', textContent: '×', dataset: { country: c.code } }) : null)));
    if (s.you.isHost && countryMode === 'allow' && countries.length === 0) {
      $('#btn-start').disabled = true;
      $('#lobby-hint').textContent = 'Wähle mindestens ein erlaubtes Land aus.';
    }
  }

  function renderPlay() {
    const s = state;
    const caps = s.myCaptures || {};
    const mine = new Set(Object.keys(caps));

    $('#found-count').textContent = `${mine.size}/${s.terms.length}`;
    $('#play-terms').replaceChildren(...s.terms.map((t) => {
      const found = mine.has(t.id);
      const cls = `term-btn${found ? ' found' : ''}`;
      return el('li', {},
        el('button', { class: cls, dataset: { term: t.id } },
          el('span', { class: 'check', textContent: found ? '✓' : '' }),
          el('span', { class: 'label', textContent: t.text }),
          found ? flag(caps[t.id].code, caps[t.id].name) : null));
    }));

    const inStreetView = !!(playPano && playPano.getVisible());
    $('#btn-to-map').hidden = !inStreetView;
    $('.map-box').hidden = inStreetView; // Karten-Optionen nur auf der Karte
    $('#play-terms').classList.toggle('armed', inStreetView);

    $('#play-players').replaceChildren(...s.players.filter((p) => p.id !== s.you.id).map((p) =>
      el('div', { class: p.done ? 'done' : '' },
        el('span', { textContent: p.name + (p.connected ? '' : ' (offline)') }),
        el('span', { textContent: p.done ? 'fertig' : (p.found === null ? 'sucht …' : `${p.found}/${s.terms.length}`) }))));

    const me = s.players.find((p) => p.id === s.you.id);
    $('#btn-done').textContent = me && me.done ? 'Doch weitersuchen' : 'Ich bin fertig';
    $('#btn-done').classList.toggle('primary', !!(me && me.done));
    $('#btn-end').hidden = !s.you.isHost;
    const rule = countryRuleNodes();
    $('#play-rule').replaceChildren(...rule);
    $('#play-rule').hidden = !rule.length;
    showMapsError();
    updateTimer();
  }

  function renderVote() {
    const v = state.voting;
    const own = v.playerId === state.you.id;
    $('#vote-progress').textContent = `${v.index + 1} / ${v.total}`;
    $('#vote-term').textContent = v.term;
    $('#vote-player').replaceChildren(own ? `${v.playerName} (Du)` : v.playerName, ' ', flag(v.view.countryCode, v.view.country) || '');
    $('#vote-bonus').hidden = !v.bonus;
    $('#btn-bonus').hidden = !state.you.isHost || own;
    $('#btn-bonus').classList.toggle('active', v.bonus);
    $('#btn-bonus').textContent = v.bonus ? '★ Extrapunkt zurücknehmen' : '★ Extrapunkt geben';
    $('#vote-yes').textContent = v.yes;
    $('#vote-no').textContent = v.no;
    $('#btn-yes').disabled = own;
    $('#btn-no').disabled = own;
    $('#btn-yes').classList.toggle('active', v.myVote === true);
    $('#btn-no').classList.toggle('active', v.myVote === false);

    const cast = v.yes + v.no;
    let status;
    if (own) status = `Dein Fund – die anderen stimmen ab (${cast}/${v.eligible}).`;
    else if (v.myVote === null) status = `Zeigt das Bild „${v.term}“? (${cast}/${v.eligible} Stimmen)`;
    else status = `Stimme abgegeben (${cast}/${v.eligible}).`;
    if (v.eligible > 0 && cast >= v.eligible) status = 'Alle haben abgestimmt – gleich geht es weiter …';
    if (v.eligible === 0) status = 'Niemand kann abstimmen – der Fund zählt.';
    $('#vote-status').textContent = status;
    $('#btn-next').hidden = !state.you.isHost;
    $('#btn-next').textContent = v.index + 1 >= v.total ? 'Zum Ergebnis' : 'Weiter';

    const key = `${state.round}:${v.index}`;
    if (key !== voteKey) {
      voteKey = key;
      mapsReady.then(() => showVoteView(v.view)).catch(() => toast(mapsError || 'Google Maps fehlt.'));
    }
  }

  function mapsLink(view) {
    const q = new URLSearchParams({
      api: '1', map_action: 'pano', pano: view.pano,
      viewpoint: `${view.lat},${view.lng}`,
      heading: view.heading.toFixed(1), pitch: view.pitch.toFixed(1),
    });
    return `https://www.google.com/maps/@?${q}`;
  }

  function renderResults() {
    const s = state;
    const ranked = [...s.players].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const top = ranked.length ? ranked[0].score : 0;
    let place = 0;
    let lastScore = null;
    $('#ranking').replaceChildren(...ranked.map((p, i) => {
      if (p.score !== lastScore) { place = i + 1; lastScore = p.score; }
      return el('li', { class: p.score === top && top > 0 ? 'first' : '' },
        el('span', { class: 'place', textContent: `${place}.` }),
        el('span', { class: 'name', textContent: p.name + (p.id === s.you.id ? ' (Du)' : '') }),
        el('span', { class: 'points', title: s.mode === 'spotter' ? '' : `${p.found} eingereicht, ${p.score} nach Abstimmung`, textContent: `${p.score.toLocaleString('de-DE')} ${p.score === 1 ? 'Punkt' : 'Punkte'}` }),
        el('span', { class: 'submitted', textContent: `${p.found} eingereicht` }));
    }));

    $('#result-title').textContent = s.mode === 'spotter' ? 'Runden' : 'Alle Funde';
    if (s.mode === 'spotter') {
      for (const li of document.querySelectorAll('#ranking .submitted')) li.remove();
      $('#result-empty').hidden = true;
      const rounds = [];
      (s.spotHistory || []).forEach((round, i) => {
        rounds.push(el('li', { class: 'term-head' },
          el('strong', {}, `Runde ${i + 1} `, flag(round.answer.countryCode, round.answer.country) || ''),
          el('span', { class: 'muted', textContent: round.answer.country || '' })));
        for (const g of round.guesses) {
          rounds.push(el('li', {},
            el('span', { class: 'what', textContent: g.name }),
            el('span', { class: 'muted', textContent: g.km === null ? 'kein Tipp' : formatKm(g.km) }),
            el('strong', { textContent: `${g.points.toLocaleString('de-DE')}` })));
        }
      });
      $('#result-items').replaceChildren(...rounds);
      $('#btn-restart').hidden = !s.you.isHost;
      const h = s.players.find((p) => p.isHost);
      $('#results-hint').textContent = s.you.isHost ? '' : `${h ? h.name : 'Der Host'} kann eine neue Runde starten.`;
      return;
    }

    // Funde nach Begriff gruppiert, mit Anzahl der Spieler, die ihn eingereicht haben
    $('#result-empty').hidden = s.terms.length > 0;
    const rows = [];
    viewerItems = [];
    for (const t of s.terms) {
      const items = s.results.filter((r) => r.termId === t.id);
      rows.push(el('li', { class: 'term-head' },
        el('strong', { textContent: t.text }),
        el('span', { class: 'muted', textContent: items.length ? `${items.length} von ${s.players.length} eingereicht` : 'von niemandem gefunden' })));
      for (const r of items) {
        rows.push(el('li', {},
          el('span', { class: `verdict ${r.accepted ? 'ok' : 'bad'}`, textContent: r.accepted ? '✓' : '✗', title: r.accepted ? 'Zählt' : 'Zählt nicht' }),
          el('span', { class: 'what' },
            el('span', { textContent: r.playerName }),
            r.view ? flag(r.view.countryCode, r.view.country) : null,
            el('span', { class: 'muted', textContent: ` · ${r.yes} dafür, ${r.no} dagegen${r.bonus ? ' · ★ Extrapunkt' : ''}` })),
          r.view ? el('button', { class: 'link-btn', textContent: 'Ansehen', dataset: { viewer: String(viewerItems.length) } }) : null,
          r.view ? el('a', { class: 'ext', href: mapsLink(r.view), target: '_blank', rel: 'noopener', title: 'In Google Maps öffnen', textContent: '↗' }) : null));
        if (r.view) viewerItems.push({ term: t.text, playerName: r.playerName, view: r.view });
      }
    }
    $('#result-items').replaceChildren(...rows);

    $('#btn-restart').hidden = !s.you.isHost;
    const host = s.players.find((p) => p.isHost);
    $('#results-hint').textContent = s.you.isHost ? '' : `${host ? host.name : 'Der Host'} kann eine neue Runde starten.`;
  }

  function updateTimer() {
    if (!state || state.phase !== 'playing' || !state.endsAt) return;
    const left = Math.max(0, Math.ceil((state.endsAt - (Date.now() + clockOffset)) / 1000));
    const t = $('#timer');
    const text = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
    t.textContent = text;
    t.classList.toggle('low', left <= 30);
    $('#spot-timer').textContent = text;
    $('#spot-timer').classList.toggle('low', left <= 10);
  }
  setInterval(updateTimer, 250);

  // ---------- Socket ----------

  socket.on('state', (s) => {
    clockOffset = s.serverNow - Date.now();
    state = s;
    if (s.mode === 'finder' && s.phase === 'playing' && prevPhase !== 'playing') enterPlay();
    if (s.phase !== 'playing' && s.phase !== 'reveal') { spotKey = null; resultKey = null; }
    if (s.phase === 'voting' && prevPhase === 'playing') toast('Runde vorbei! Jetzt wird abgestimmt.');
    if (s.phase !== 'voting') voteKey = null;
    prevPhase = s.phase;
    render();
  });

  socket.on('connect', () => {
    const sess = session.get();
    if (!sess) return;
    // Einladungslink zu einer anderen Lobby geöffnet: nicht automatisch in die alte zurück
    const linked = new URL(location.href).searchParams.get('lobby');
    if (!state && linked && linked.toUpperCase() !== sess.code) return;
    socket.emit('lobby:join', sess, (res) => {
      if (!res.error) {
        session.set({ code: res.code, playerId: res.playerId, name: sess.name });
        setUrlCode(res.code);
      }
      if (res.error) {
        session.clear();
        setUrlCode(null);
        state = null;
        prevPhase = null;
        render();
        toast(res.error);
      }
    });
  });

  socket.on('kicked', (info) => {
    const byHost = info && info.reason === 'host';
    session.clear();
    setUrlCode(null);
    state = null;
    prevPhase = null;
    render();
    toast(byHost ? 'Der Host hat dich aus der Lobby entfernt.' : 'Du hast diese Lobby in einem anderen Tab geöffnet.');
  });

  function joined(res, name) {
    const err = $('#home-error');
    if (!res.error) session.set({ code: res.code, playerId: res.playerId, name });
    if (res.error) {
      err.textContent = res.error;
      err.hidden = false;
      return;
    }
    err.hidden = true;
    session.set({ code: res.code, playerId: res.playerId, name });
    setUrlCode(res.code);
  }

  function readName() {
    const name = $('#home-name').value.trim();
    if (!name) {
      $('#home-error').textContent = 'Bitte gib einen Namen ein.';
      $('#home-error').hidden = false;
      $('#home-name').focus();
      return null;
    }
    localStorage.setItem('gf-name', name);
    return name;
  }

  function leave() {
    socket.emit('lobby:leave');
    session.clear();
    setUrlCode(null);
    state = null;
    prevPhase = null;
    render();
  }

  // ---------- Events ----------

  $('#btn-create').addEventListener('click', () => {
    const name = readName();
    if (name) socket.emit('lobby:create', { name, mode: homeMode }, (res) => joined(res, name));
  });

  $('#join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = readName();
    const code = $('#home-code').value.trim().toUpperCase();
    if (!name) return;
    if (!code) {
      $('#home-error').textContent = 'Bitte gib einen Lobby-Code ein.';
      $('#home-error').hidden = false;
      return;
    }
    socket.emit('lobby:join', { code, name }, (res) => joined(res, name));
  });

  $('#btn-leave').addEventListener('click', leave);
  $('#btn-leave2').addEventListener('click', leave);

  $('#btn-copy').addEventListener('click', () => {
    const url = `${location.origin}/?lobby=${state.code}`;
    (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject())
      .then(() => toast('Einladungslink kopiert.'))
      .catch(() => window.prompt('Einladungslink:', url));
  });

  // Kleiner Scherz: Bestimmte Vorschläge landen nicht in der Liste, sondern bei Rick Astley
  const RICKROLL = /markus\s*s(ö|oe|o)der|atomkraftwerk/i;

  function addTerm(text) {
    if (RICKROLL.test(text)) {
      window.open('https://www.youtube.com/watch?v=dQw4w9WgXcQ', '_blank', 'noopener');
      return toast('Netter Versuch.');
    }
    socket.emit('term:add', { text }, (res) => {
      if (res && res.error) toast(res.error);
      else if (res && res.suggested) toast('Vorschlag gesendet.');
    });
  }

  $('#suggest-list').addEventListener('click', (e) => {
    const { accept, reject } = e.target.dataset;
    if (accept) socket.emit('suggestion:accept', { id: accept }, (res) => res && res.error && toast(res.error));
    if (reject) socket.emit('suggestion:remove', { id: reject });
  });

  $('#set-country-mode').addEventListener('change', (e) => {
    socket.emit('settings:update', { countryMode: e.target.value });
  });

  // Eigene Auswahlliste für Länder: zeigt beim Tippen (oder Fokus) passende, noch nicht gewählte Länder
  function countryMatches() {
    const q = $('#country-input').value.trim().toLowerCase();
    const free = COUNTRIES.filter((c) => !state.settings.countries.includes(c.code));
    if (!q) return free;
    const starts = free.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = free.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
    return [...starts, ...contains];
  }

  function renderCountryOptions() {
    const box = $('#country-options');
    const hits = countryMatches();
    box.replaceChildren(...(hits.length
      ? hits.map((c) => el('li', { textContent: c.name, dataset: { add: c.code } }))
      : [el('li', { class: 'none', textContent: 'Kein passendes Land' })]));
    box.hidden = false;
  }

  function addCountry(code) {
    socket.emit('settings:update', { countries: [...state.settings.countries, code] });
    $('#country-input').value = '';
    $('#country-options').hidden = true;
  }

  $('#country-input').addEventListener('focus', renderCountryOptions);
  $('#country-input').addEventListener('click', renderCountryOptions);
  $('#country-input').addEventListener('input', renderCountryOptions);
  $('#country-input').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('#country-options').hidden = true;
  });
  // mousedown statt click, damit die Auswahl vor dem Schließen durch den Fokusverlust ankommt
  $('#country-options').addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (e.target.dataset.add) addCountry(e.target.dataset.add);
  });
  $('#country-input').addEventListener('blur', () => ($('#country-options').hidden = true));

  $('#country-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const hits = countryMatches();
    if (!$('#country-input').value.trim()) return;
    if (!hits.length) return toast('Land nicht gefunden.');
    addCountry(hits[0].code); // Enter übernimmt den ersten Treffer
  });

  $('#country-list').addEventListener('click', (e) => {
    const code = e.target.dataset.country;
    if (code) socket.emit('settings:update', { countries: state.settings.countries.filter((x) => x !== code) });
  });

  $('#term-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#term-input');
    if (input.value.trim()) addTerm(input.value);
    input.value = '';
    input.focus();
  });

  $('#btn-suggest').addEventListener('click', () => {
    const have = new Set([...state.terms, ...state.suggestions].map((t) => t.text.toLowerCase()));
    const free = SUGGESTIONS.filter((x) => !have.has(x.toLowerCase()));
    if (!free.length) return toast('Keine Vorschläge mehr übrig.');
    addTerm(free[Math.floor(Math.random() * free.length)]);
  });

  $('#term-list').addEventListener('click', (e) => {
    const id = e.target.dataset.remove;
    if (id) socket.emit('term:remove', { id });
  });

  // Zeitlimit-Regler: Anzeige läuft beim Ziehen mit, gesendet wird beim Loslassen
  $('#set-minutes').addEventListener('input', (e) => {
    sliding = true;
    const m = Number(e.target.value);
    $('#set-minutes-value').textContent = m === 1 ? '1 Minute' : `${m} Minuten`;
  });
  $('#set-minutes').addEventListener('change', (e) => {
    sliding = false;
    socket.emit('settings:update', { minutes: Number(e.target.value) });
  });

  $('#btn-start').addEventListener('click', () => {
    if (state.mode === 'spotter') return startSpotterGame();
    socket.emit('game:start', {}, (res) => res && res.error && toast(res.error));
  });

  $('#play-terms').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-term]');
    if (!btn) return;
    if (btn.classList.contains('found')) {
      socket.emit('capture:remove', { termId: btn.dataset.term });
      return toast('Fund entfernt.');
    }
    captureScene(btn.dataset.term);
  });

  $('#btn-done').addEventListener('click', () => {
    const me = state.players.find((p) => p.id === state.you.id);
    socket.emit('player:done', { done: !(me && me.done) });
  });

  $('#btn-end').addEventListener('click', () => {
    if (window.confirm('Runde jetzt für alle beenden und zur Abstimmung gehen?')) socket.emit('game:end');
  });

  $('#toggle-coverage').addEventListener('change', (e) => {
    syncMapLayers();
  });

  const isMobile = () => window.matchMedia('(max-width: 640px)').matches;

  function setCollapsed(collapsed) {
    $('#view-play').classList.toggle('collapsed', collapsed);
    $('#btn-collapse').textContent = collapsed ? '›' : '‹';
    $('#btn-collapse').title = collapsed ? 'Begriffe einblenden' : 'Begriffe ausblenden';
  }

  $('#btn-collapse').addEventListener('click', () => setCollapsed(!$('#view-play').classList.contains('collapsed')));

  // Handy: Bottom-Sheet am Griff hoch- und herunterwischen (Antippen klappt um)
  {
    const handle = $('#sheet-handle');
    const sheet = $('.side-panel');
    // Eingeklappt bleibt genau der Griff sichtbar – auch wenn sich die Höhe des Inhalts ändert
    new ResizeObserver(() => {
      sheet.style.setProperty('--sheet-shift', `${Math.max(0, sheet.offsetHeight - handle.offsetHeight)}px`);
    }).observe(sheet);
    let startY = null;
    let base = 0;
    let moved = 0;
    handle.addEventListener('pointerdown', (e) => {
      if (!isMobile()) return;
      startY = e.clientY;
      moved = 0;
      const collapsed = $('#view-play').classList.contains('collapsed');
      base = collapsed ? sheet.offsetHeight - handle.offsetHeight : 0;
      sheet.style.transition = 'none';
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (startY === null) return;
      moved = e.clientY - startY;
      const max = sheet.offsetHeight - handle.offsetHeight;
      sheet.style.transform = `translateY(${Math.min(max, Math.max(0, base + moved))}px)`;
    });
    const end = () => {
      if (startY === null) return;
      startY = null;
      sheet.style.transition = '';
      sheet.style.transform = '';
      const collapsed = $('#view-play').classList.contains('collapsed');
      if (Math.abs(moved) < 8) setCollapsed(!collapsed); // Antippen
      else if (moved < -30) setCollapsed(false);
      else if (moved > 30) setCollapsed(true);
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  $('#btn-to-map').addEventListener('click', () => playPano && playPano.setVisible(false));

  $('#btn-yes').addEventListener('click', () => socket.emit('vote:cast', { accept: true }));
  $('#btn-no').addEventListener('click', () => socket.emit('vote:cast', { accept: false }));
  $('#btn-bonus').addEventListener('click', () => socket.emit('vote:bonus', { on: !state.voting.bonus }));
  for (const id of ['#player-list']) {
    $(id).addEventListener('click', (e) => {
      if (e.target.dataset.kick) socket.emit('player:kick', { id: e.target.dataset.kick });
      if (e.target.dataset.host) socket.emit('host:transfer', { id: e.target.dataset.host });
    });
  }
  $('#btn-next').addEventListener('click', () => socket.emit('vote:next'));
  $('#btn-reset-view').addEventListener('click', () => {
    if (state && state.voting && votePano) showVoteView(state.voting.view);
  });
  $('#btn-restart').addEventListener('click', () => socket.emit('game:restart'));

  $('#set-progress').addEventListener('change', (e) => {
    socket.emit('settings:update', { showProgress: e.target.value === '1' });
  });

  $('#result-items').addEventListener('click', (e) => {
    const idx = e.target.dataset.viewer;
    if (idx !== undefined) openViewer(Number(idx));
  });
  $('#viewer-prev').addEventListener('click', () => openViewer(viewerIndex - 1));
  $('#viewer-next').addEventListener('click', () => openViewer(viewerIndex + 1));
  $('#viewer-close').addEventListener('click', closeViewer);
  $('#viewer-reset').addEventListener('click', () => {
    if (viewerIndex >= 0 && viewerPano) showSavedView(viewerPano, viewerItems[viewerIndex].view);
  });
  document.addEventListener('keydown', (e) => {
    if ($('#viewer').hidden) return;
    if (e.key === 'Escape') closeViewer();
  });

  // Earthspotter: Spielwahl, Einstellungen, Tipp
  $('#mode-switch').addEventListener('click', (e) => {
    const mode = e.target.dataset.mode;
    if (!mode) return;
    homeMode = mode;
    localStorage.setItem('gf-mode', mode);
    applyMode();
  });
  for (const [id, key, label] of [
    ['rounds', 'rounds', (v) => (v === 1 ? '1 Runde' : `${v} Runden`)],
    ['seconds', 'roundSeconds', (v) => (v < 60 ? `${v} Sekunden` : v % 60 ? `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')} Minuten` : v === 60 ? '1 Minute' : `${v / 60} Minuten`)],
  ]) {
    $(`#set-${id}`).addEventListener('input', (e) => {
      sliding = true;
      $(`#set-${id}-value`).textContent = label(Number(e.target.value));
    });
    $(`#set-${id}`).addEventListener('change', (e) => {
      sliding = false;
      socket.emit('settings:update', { [key]: Number(e.target.value) });
    });
  }
  $('#set-moving').addEventListener('change', (e) => socket.emit('settings:update', { moving: e.target.value === '1' }));
  $('#spot-submit').addEventListener('click', () => {
    if (!spotMarker || !spotMarker.getMap()) return;
    const p = spotMarker.getPosition();
    socket.emit('spot:guess', { lat: p.lat(), lng: p.lng() });
    $('#spot-guess').classList.remove('open');
    setSpotFull(false);
  });
  $('#spot-map-toggle').addEventListener('click', () => {
    $('#spot-guess').classList.toggle('open');
    setSpotFull(false);
  });
  $('#spot-full').addEventListener('click', () => setSpotFull(!$('#spot-guess').classList.contains('full')));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setSpotFull(false);
  });
  $('#spot-home').addEventListener('click', () => spotPano && spotStart && spotPano.setPano(spotStart));
  $('#spot-end').addEventListener('click', () => socket.emit('game:end'));
  $('#spot-next').addEventListener('click', () => socket.emit('spot:next'));

  // ---------- Start ----------

  $('#home-name').value = localStorage.getItem('gf-name') || '';
  const urlCode = new URL(location.href).searchParams.get('lobby');
  if (urlCode) $('#home-code').value = urlCode.toUpperCase();
  render();
})();
