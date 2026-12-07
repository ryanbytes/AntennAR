import './style.css';

type Site = {
  id: string; country: string; systemId: string; callSign: string; licensee: string; service: string;
  serviceName: string; state: string; city: string; siteName: string;
  lat: number; lon: number; frequencies: number[];
  recordUrl?: string; recordType?: string;
  registrationNumber?: string; statusCode?: string; statusName?: string; heightMeters?: number | null;
};
type Dataset = { schemaVersion: number; country: string; source: string; sourceUrl?: string; attribution?: string; sourceDate: string; importedAt: string; scope: string; services: Record<string,string>; siteCount: number; sites: Site[] };
type TileInfo = { id: string; gridId?: string; layer?: 'uls' | 'asr'; path: string; siteCount: number; bytes: number; transferBytes: number };
type TileCatalog = { schemaVersion: number; sourceDate: string; asrSourceDate?: string; importedAt: string; version: string; tileSizeDegrees: number; tileCount: number; siteCount: number; services: Record<string,string>; tiles: TileInfo[] };
type Origin = { lat: number; lon: number; label: string };
type Nearby = Site & { distance: number; bearing: number; relative: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const field = $('field'), video = $('camera') as HTMLVideoElement, markers = $('markers'), radarPoints = $('radar-points');
const markerNodes = new Map<string, HTMLButtonElement>();
const list = $('site-list'), radiusInput = $('radius') as HTMLInputElement;
const serviceFilter = $('service-filter') as HTMLSelectElement, frequencyFilter = $('frequency-filter') as HTMLSelectElement;
const asrToggle = $('asr-toggle') as HTMLInputElement;
const CAMERA_FOV = 58;
let dataset: Dataset | null = null;
let tileCatalog: TileCatalog | null = null;
const tileById = new Map<string, TileInfo>();
const loadedTiles = new Map<string, Site[]>();
const pendingTiles = new Set<string>();
const failedTileAt = new Map<string, number>();
let origin: Origin | null = null;
let heading: number | null = null;
let headingSource: 'compass' | 'gps' | null = null;
let gpsHeadingSamples: { degrees: number; at: number }[] = [];
let reportedSpeed = 0;
let cameraStream: MediaStream | null = null;
let watchId: number | null = null;
let usingManualOrigin = false;
let nearbySites: Nearby[] = [];
let visibleSiteCache: Nearby[] = [];
let visibleSiteCacheSource: Nearby[] | null = null;
let visibleSiteCacheKey = '';
let focusedSiteId: string | null = null;
let headingLastAt = 0;
let compassInvalidTimer: number | null = null;
let headingSamples: { degrees: number; at: number }[] = [];
let orientationEventType: 'deviceorientation' | 'deviceorientationabsolute' = 'deviceorientation';
let locationSamples: { lat: number; lon: number; accuracy: number; at: number }[] = [];
let orientationEvents = 0;
let sortNearest = true;

function bearingBetween(a: Origin, b: Site) {
  const rad = Math.PI / 180, p1 = a.lat * rad, p2 = b.lat * rad, dl = (b.lon - a.lon) * rad;
  const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function cameraAzimuth(alpha: number, beta: number, gamma: number): number | null {
  // DeviceOrientation is a Z-X'-Y'' rotation. Project the phone's rear-camera
  // axis (-Z) onto the local east/north plane; alpha alone is only a heading
  // when the phone is flat and becomes unreliable for a tilted/upright phone.
  const rad = Math.PI / 180, a = alpha * rad, b = beta * rad, g = gamma * rad;
  const east = -(Math.cos(a) * Math.sin(g) + Math.sin(a) * Math.sin(b) * Math.cos(g));
  const north = -(Math.sin(a) * Math.sin(g) - Math.cos(a) * Math.sin(b) * Math.cos(g));
  if (Math.hypot(east, north) < 0.25) return null;
  return normalize(Math.atan2(east, north) * 180 / Math.PI);
}
function distanceBetween(a: Pick<Origin, 'lat' | 'lon'>, b: Pick<Origin, 'lat' | 'lon'>) {
  const rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 3958.7613 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function compassPoint(deg: number) { return ['N','NE','E','SE','S','SW','W','NW'][Math.round(deg / 45) % 8]; }
function normalize(deg: number) { return (deg + 360) % 360; }
function renderAzimuthGuide() {
  if (heading === null) {
    $('azimuth-left').textContent = $('azimuth-center').textContent = $('azimuth-right').textContent = '—';
    return;
  }
  const edge = CAMERA_FOV / 2;
  const label = (bearing: number) => `${String(Math.round(normalize(bearing))).padStart(3, '0')}° ${compassPoint(bearing)}`;
  $('azimuth-left').textContent = label(heading - edge);
  $('azimuth-center').textContent = label(heading);
  $('azimuth-right').textContent = label(heading + edge);
}
function formatDistance(miles: number) { return miles < 1 ? `${(miles * 5280 / 100).toFixed(0)} ft` : `${miles.toFixed(miles < 10 ? 1 : 0)} mi`; }
function formatSize(bytes: number) { return bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`; }
function isPublicSafety(site: Site) {
  // FCC service descriptions are the authoritative category signal when they
  // explicitly identify a service as public safety (including MW microwave).
  // Keep known public-safety codes for descriptions that are less specific.
  return /public safety/i.test(site.serviceName)
    || ['PW','GE','GF','GP','YE','YF','YP','SG','SY','YW','PA','SL','SP','QM','QT'].includes(site.service);
}
type ServiceKind = 'public-safety' | 'broadcast' | 'microwave' | 'aviation' | 'mobile' | 'structure' | 'radio';
function serviceKind(site: Site): ServiceKind {
  if (site.recordType === 'asr-structure') return 'structure';
  const label = `${site.serviceName} ${site.service}`.toLowerCase();
  if (isPublicSafety(site) || label.includes('public safety')) return 'public-safety';
  if (/broadcast|television|tv station/.test(label)) return 'broadcast';
  if (/microwave|fixed|point.to.point/.test(label)) return 'microwave';
  if (/aviation|aircraft|aeronautical|air.ground/.test(label)) return 'aviation';
  if (/cellular|mobile|paging|wireless|personal communications/.test(label)) return 'mobile';
  return 'radio';
}
function serviceIcon(site: Site) {
  const glyphs: Record<ServiceKind, string> = {
    'public-safety': '<path d="M12 2.8 20 6v5.2c0 5-3.4 8.5-8 10-4.6-1.5-8-5-8-10V6l8-3.2Z"/><path d="M8 12h8M12 8v8"/>',
    broadcast: '<path d="m12 5-5 16M12 5l5 16M8.5 16h7M10 11h4M6 7a8 8 0 0 1 0 10M18 7a8 8 0 0 0 0 10M3 4a12 12 0 0 1 0 16M21 4a12 12 0 0 0 0 16"/>',
    microwave: '<path d="M4 6a12 12 0 0 0 12 12L4 6ZM4 6v12h12M16 18l4 4M19 4a8 8 0 0 1 0 11M16.5 6.5a4.5 4.5 0 0 1 0 6"/>',
    aviation: '<path d="m12 2 2.3 8.3 6.2 3.2v2l-6.8-1.8L13 21l-1-1-1-6.3L4 15.5v-2l6.2-3.2L12 2Z"/>',
    mobile: '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M10 17h4M3 7a13 13 0 0 0 0 10M21 7a13 13 0 0 1 0 10"/>',
    structure: '<path d="m12 3-8 18M12 3l8 18M7 14h10M9 9h6M4 21h16M12 3v18"/>',
    radio: '<path d="M12 3v4M7 21l5-14 5 14M9 15h6M10.5 11h3M4 7a11 11 0 0 1 0 10M20 7a11 11 0 0 0 0 10"/>'
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${glyphs[serviceKind(site)]}</svg>`;
}
function markerIdentity(site: Site) {
  const name = site.siteName || site.callSign || site.licensee;
  return name === site.callSign ? name : `${name} · ${site.callSign}`;
}
function markerFrequency(site: Site) {
  return site.frequencies.slice(0, 2).map(frequency => `${frequency.toFixed(4)} MHz`).join(' / ');
}
function inFrequencyFilter(site: Site) {
  const filter = frequencyFilter.value;
  if (filter === 'all') return true;
  const inBand = (f: number) => filter === 'vhf' ? f >= 30 && f < 300 : filter === 'uhf' ? f >= 300 && f < 700 || f > 800 && f <= 1000 : filter === '700800' ? f >= 700 && f <= 800 : f < 30 || f > 1000;
  return site.frequencies.some(inBand);
}
function visibleSites() {
  const key = `${serviceFilter.value}|${frequencyFilter.value}|${asrToggle.checked}`;
  if (visibleSiteCacheSource === nearbySites && visibleSiteCacheKey === key) return visibleSiteCache;
  visibleSiteCache = nearbySites.filter(s => (s.recordType !== 'asr-structure' || asrToggle.checked)
    && (serviceFilter.value === 'all' || s.service === serviceFilter.value) && inFrequencyFilter(s));
  visibleSiteCacheSource = nearbySites;
  visibleSiteCacheKey = key;
  return visibleSiteCache;
}
function updateNearby() {
  const radius = Number(radiusInput.value);
  $('radius-value').textContent = `${radius} mi`;
  $('radius-chip').textContent = `${radius} mi radius`;
  if (!field.classList.contains('started')) field.classList.toggle('radar-on', Boolean(origin && dataset));
  if (!origin || !dataset) { nearbySites = []; renderSites(); return; }
  nearbySites = dataset.sites.map(site => ({ ...site, distance: distanceBetween(origin!, site), bearing: bearingBetween(origin!, site), relative: 0 }))
    .filter(site => site.distance <= radius)
    .sort((a,b) => a.distance - b.distance);
  if (focusedSiteId && !nearbySites.some(site => site.id === focusedSiteId)) focusedSiteId = null;
  nearbySites.forEach(site => site.relative = heading === null ? site.bearing : normalize(site.bearing - heading));
  renderSites(); renderMarkers(); renderRadar();
}
function updateRelative() {
  nearbySites.forEach(site => site.relative = heading === null ? site.bearing : normalize(site.bearing - heading));
  renderMarkers();
}

function renderSites() {
  const items = visibleSites();
  $('nearby-total').textContent = String(items.length);
  $('site-count').textContent = items.length ? `${items.length} nearby ${items.length === 1 ? 'site' : 'sites'}` : 'No nearby sites';
  if (!items.length) {
    const message = !tileCatalog ? 'FCC coverage catalog unavailable' : !origin ? 'Start to find nearby FCC sites' : !dataset ? 'Loading nearby FCC tiles' : nearbySites.length ? 'No FCC sites match these filters' : 'No mapped FCC records in this radius';
    const explanation = !tileCatalog ? 'No current FCC tile catalog is installed.' : !origin ? 'Tap Start to use live location, or set a local manual origin. Only coarse FCC data tiles around the chosen radius are downloaded; exact coordinates stay on this phone.' : 'No included record has a usable point location in this radius. Area-only authorizations and coordinate gaps remain outside the bearing map.';
    list.innerHTML = `<div class="list-empty"><span>⌁</span><strong>${message}</strong><p>${explanation}</p></div>`;
    updateFocusedTarget();
    return;
  }
  const ordered = [...items].sort((a,b) => sortNearest ? a.distance - b.distance : a.bearing - b.bearing);
  list.innerHTML = ordered.map(site => `<button class="site-card${site.id === focusedSiteId ? ' selected' : ''}" data-site="${escapeHtml(site.id)}" aria-pressed="${site.id === focusedSiteId}" title="Show only this site in the field view"><span class="site-direction">${compassPoint(site.bearing)}</span><span class="site-main"><span class="site-title"><strong>${escapeHtml(site.siteName || site.licensee || site.callSign)}</strong>${site.recordType === 'asr-structure' ? '<span class="badge structure-badge">FCC STRUCTURE</span>' : isPublicSafety(site) ? '<span class="badge">PUBLIC SAFETY</span>' : '<span class="badge">ACTIVE LICENSE</span>'}</span><span class="site-meta">${escapeHtml(site.callSign)} · ${escapeHtml(site.licensee || site.statusName || '')} · ${escapeHtml(site.serviceName)} · ${site.state || site.country}</span></span><span class="site-distance">${formatDistance(site.distance)}<small>${Math.round(site.bearing)}° ${compassPoint(site.bearing)}</small></span></button>`).join('');
  list.querySelectorAll<HTMLButtonElement>('.site-card').forEach(button => button.addEventListener('click', () => {
    focusedSiteId = focusedSiteId === button.dataset.site ? null : button.dataset.site || null;
    renderSites(); renderMarkers();
  }));
  updateFocusedTarget();
}
function updateFocusedTarget() {
  const control = $('focused-target') as HTMLButtonElement;
  const site = nearbySites.find(item => item.id === focusedSiteId);
  control.classList.toggle('hidden', !site);
  control.textContent = site ? `AIMING: ${site.siteName || site.callSign} · CLEAR ×` : '';
  control.title = site ? 'Clear selected target and show nearby markers' : '';
}
function escapeHtml(value: string) { return value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!)); }

function renderMarkers() {
  if (!field.classList.contains('camera-on') || heading === null) {
    markers.replaceChildren(); markerNodes.clear(); return;
  }
  const fov = CAMERA_FOV;
  const candidates = visibleSites().filter(s => focusedSiteId === null || s.id === focusedSiteId).filter(s => {
    const delta = ((s.bearing - heading! + 540) % 360) - 180;
    s.relative = normalize(delta);
    // Keep a small edge buffer so sensor noise does not make a target appear
    // and disappear as the phone points near the camera's viewing limit.
    return focusedSiteId !== null || Math.abs(delta) <= fov / 2 + 7;
  });
  // Dense urban areas often have dozens of license records at the same bearing.
  // Show one readable representative per 12° sector; the list remains complete,
  // and selecting a row isolates that exact site in the camera view.
  const onscreen: Nearby[] = [];
  const occupiedSectors = new Set<number>();
  for (const site of candidates) {
    const sector = Math.round(normalize(site.bearing) / 12) % 30;
    if (focusedSiteId !== null || !occupiedSectors.has(sector)) {
      onscreen.push(site);
      occupiedSectors.add(sector);
    }
    if (onscreen.length >= (focusedSiteId ? 1 : 5)) break;
  }
  const activeIds = new Set(onscreen.map(site => site.id));
  for (const [id, node] of markerNodes) if (!activeIds.has(id)) { node.remove(); markerNodes.delete(id); }
  // Keep labels readable below each bearing pin; stack labels when their boxes collide.
  const fieldWidth = field.clientWidth;
  const labelWidth = Math.min(190, window.innerWidth * 0.58);
  const rowEnds: number[] = [];
  const labelLayout = new Map<string, { row: number; shift: number; side: 'above' | 'below'; offset: number }>();
  for (const site of [...onscreen].sort((a, b) => {
    const aDelta = ((a.bearing - heading! + 540) % 360) - 180;
    const bDelta = ((b.bearing - heading! + 540) % 360) - 180;
    return aDelta - bDelta;
  })) {
    const delta = ((site.bearing - heading! + 540) % 360) - 180;
    const x = Math.max(3, Math.min(97, 50 + delta / (fov / 2) * 50));
    const pinX = fieldWidth * x / 100;
    const labelCenter = Math.max(labelWidth / 2 + 5, Math.min(fieldWidth - labelWidth / 2 - 5, pinX));
    const left = labelCenter - labelWidth / 2, right = labelCenter + labelWidth / 2;
    let row = rowEnds.findIndex(end => left >= end + 5);
    if (row < 0) row = rowEnds.length;
    rowEnds[row] = right;
    labelLayout.set(site.id, {row, shift: labelCenter - pinX, side: row % 2 ? 'above' : 'below', offset: Math.floor(row / 2) * 64});
  }
  const labels = [...labelLayout.values()];
  const highestLabelOffset = Math.max(0, ...labels.filter(label => label.side === 'above').map(label => label.offset));
  const lowestLabelOffset = Math.max(0, ...labels.filter(label => label.side === 'below').map(label => label.offset));
  const fieldHeight = field.clientHeight;
  const minPinY = 24 + 27 + 60 + highestLabelOffset;
  const maxPinY = fieldHeight - 30 - 27 - 60 - lowestLabelOffset;
  const markerY = Math.max(18, Math.min(82,
    Math.max(minPinY, Math.min(fieldHeight * 0.42, maxPinY)) / fieldHeight * 100));
  for (const site of onscreen) {
    const delta = ((site.bearing - heading! + 540) % 360) - 180;
    const x = Math.max(3, Math.min(97, 50 + delta / (fov / 2) * 50));
    const y = markerY;
    const offscreen = Math.abs(delta) > fov / 2;
    const edge = x < 18 ? ' edge-left' : x > 82 ? ' edge-right' : '';
    const focused = site.id === focusedSiteId;
    const kind = serviceKind(site);
    let node = markerNodes.get(site.id);
    if (!node) {
      node = document.createElement('button');
      node.type = 'button';
      node.addEventListener('click', () => {
        if (focusedSiteId === node!.dataset.site) showSite(node!.dataset.site || '');
        else { focusedSiteId = node!.dataset.site || null; renderSites(); renderMarkers(); }
      });
      markerNodes.set(site.id, node); markers.append(node);
    }
    node.dataset.site = site.id;
    const labelPosition = labelLayout.get(site.id)!;
    node.className = `marker service-${kind} label-${labelPosition.side}${offscreen ? ' offscreen' : ''}${edge}${focused ? ' focused' : ''}`;
    node.style.left = `${x}%`; node.style.top = `${y}%`;
    node.style.setProperty('--label-offset', `${labelPosition.offset}px`);
    node.style.setProperty('--label-shift', `${labelPosition.shift}px`);
    const leaderY = 6 + labelPosition.offset;
    const leaderAngle = Math.atan2(labelPosition.side === 'above' ? -leaderY : leaderY, labelPosition.shift) * 180 / Math.PI;
    node.style.setProperty('--leader-length', `${Math.hypot(labelPosition.shift, leaderY)}px`);
    node.style.setProperty('--leader-angle', `${leaderAngle}deg`);
    node.setAttribute('aria-label', `${markerIdentity(site)}, ${site.licensee}, ${site.serviceName}, ${markerFrequency(site)}, ${Math.round(site.bearing)} degrees ${compassPoint(site.bearing)}, ${formatDistance(site.distance)}`);
    const cue = offscreen ? (delta > 0 ? 'TURN RIGHT' : 'TURN LEFT') : `${Math.round(site.bearing)}° ${compassPoint(site.bearing)}`;
    const frequency = markerFrequency(site);
    const content = `<span class="marker-pin">${serviceIcon(site)}</span><span class="marker-card"><strong>${escapeHtml(markerIdentity(site))}</strong><span>${escapeHtml(site.licensee)}</span><span>${escapeHtml(site.serviceName)}</span><span>${frequency ? `${escapeHtml(frequency)} · ` : ''}${cue} · ${formatDistance(site.distance)}</span></span>`;
    if (node.dataset.content !== content) { node.innerHTML = content; node.dataset.content = content; }
  }
}
function renderRadar() {
  radarPoints.innerHTML = '';
  const max = Number(radiusInput.value);
  for (const site of visibleSites().filter(item => focusedSiteId === null || item.id === focusedSiteId).slice(0, focusedSiteId ? 1 : 40)) {
    const distance = Math.min(0.46, site.distance / max * 0.46), angle = site.bearing * Math.PI / 180;
    const dot = document.createElement('i'); dot.className = 'radar-dot';
    dot.style.left = `${50 + Math.sin(angle) * distance * 100}%`; dot.style.top = `${50 - Math.cos(angle) * distance * 100}%`; dot.title = `${site.callSign} ${Math.round(site.bearing)}°`;
    radarPoints.append(dot);
  }
}
function showSite(id: string) {
  const site = nearbySites.find(s => s.id === id); if (!site) return;
  $('site-detail-heading').innerHTML = `<p class="detail-call">${escapeHtml(site.callSign)} · ${escapeHtml(site.service)}</p><div class="detail-title">${escapeHtml(site.siteName || site.licensee)}</div>`;
  const licenseLink = site.recordUrl || `https://wireless2.fcc.gov/UlsApp/UlsSearch/license.jsp?licKey=${encodeURIComponent(site.systemId)}`;
  const isStructure = site.recordType === 'asr-structure';
  const value = isStructure ? (site.heightMeters ? `${site.heightMeters.toFixed(1)} m above ground` : 'Not listed') : site.frequencies.length ? `${site.frequencies.slice(0,8).map(f => `${f.toFixed(4)} MHz`).join(', ')}${site.frequencies.length > 8 ? ` +${site.frequencies.length-8} more` : ''}` : 'Not available in this source record';
  $('site-detail').innerHTML = `<div class="detail-grid"><div class="detail-item"><small>DIRECTION</small><span>${Math.round(site.bearing)}° ${compassPoint(site.bearing)}</span></div><div class="detail-item"><small>DISTANCE</small><span>${formatDistance(site.distance)}</span></div><div class="detail-item"><small>${isStructure ? 'REGISTRANT' : 'LICENSEE'}</small><span>${escapeHtml(site.licensee || 'Not listed')}</span></div><div class="detail-item"><small>${isStructure ? 'REGISTRATION STATUS' : 'RADIO SERVICE'}</small><span>${escapeHtml(isStructure ? (site.statusName || '') : `${site.serviceName} (${site.service}) · United States`)}</span></div><div class="detail-item"><small>${isStructure ? 'STRUCTURE HEIGHT' : 'AUTHORIZED FREQUENCIES'}</small><span>${escapeHtml(value)}</span></div><div class="detail-item"><small>${isStructure ? 'FCC ASR NUMBER' : 'SITE'}</small><span>${escapeHtml(isStructure ? (site.registrationNumber || '') : ([site.siteName,site.city,site.state].filter(Boolean).join(' · ') || 'Licensed site location'))}</span></div></div><p class="notice">${isStructure ? 'FCC ASR identifies a registered antenna structure. It does not establish which radio systems are installed there or whether any transmitter is on air.' : isPublicSafety(site) ? 'Active FCC public-safety license. This is not by itself a confirmed site of a particular radio system or proof of a transmitter on air.' : 'Active FCC license record with transmitter/location details available from the source. A license does not prove a transmitter is on air or that a radio path is clear.'} The marker shows azimuth and distance only, not tower visibility or line of sight.</p><p class="detail-actions"><a href="${escapeHtml(licenseLink)}" target="_blank" rel="noopener">Open FCC ${isStructure ? 'ASR' : 'ULS'} record ↗</a></p>`;
  ($('site-dialog') as HTMLDialogElement).showModal();
}

async function startField() {
  $('start-button').setAttribute('aria-busy','true');
  $('start-label').textContent = 'Starting sensors…';
  field.classList.add('started');
  field.classList.add('radar-on');
  const orientationPermission = requestOrientationPermission();
  const issues: string[] = [];
  if (!window.isSecureContext) issues.push('Camera and motion sensors require HTTPS in phone browsers. Use localhost while developing.');
  if (navigator.mediaDevices?.getUserMedia && window.isSecureContext) {
    try { cameraStream = await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false}); video.srcObject = cameraStream; field.classList.add('camera-on'); $('view-mode').textContent = 'CAMERA VIEW'; }
    catch { issues.push('Camera access is unavailable. The compass/radar view will still work.'); }
  } else issues.push('Camera unavailable here. The compass/radar view will still work.');
  if (!usingManualOrigin && watchId === null) requestLocation();
  if (await orientationPermission) attachOrientation();
  else showHeadingHelp('Compass permission was unavailable. Use the radar view, or allow motion access in browser settings.');
  if (issues.length) { $('sensor-warning').textContent = issues.join(' '); $('sensor-warning').classList.remove('hidden'); }
  $('start-label').textContent = 'Field view running'; $('start-button').querySelector('.start-icon')!.textContent = '●'; $('start-button').removeAttribute('aria-busy');
}
function requestLocation() {
  if (!navigator.geolocation) { $('origin-label').textContent = 'Location unavailable'; return; }
  $('origin-label').textContent = 'Finding location…';
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(position => {
    const now = Date.now();
    locationSamples = locationSamples.filter(sample => now - sample.at <= 2500);
    locationSamples.push({lat:position.coords.latitude,lon:position.coords.longitude,accuracy:position.coords.accuracy,at:now});
    if (locationSamples.length > 5) locationSamples.shift();
    const gpsSpeed = position.coords.speed;
    reportedSpeed = typeof gpsSpeed === 'number' && Number.isFinite(gpsSpeed)
      ? gpsSpeed
      : estimateTravelSpeed(locationSamples);
    const gpsCourse = position.coords.heading;
    if (typeof gpsCourse === 'number' && Number.isFinite(gpsCourse)
      && reportedSpeed >= 1.5 && position.coords.accuracy <= 100) {
      applyGpsCourse(gpsCourse, now);
    } else if (headingSource === 'gps') {
      // Retain vehicle course while stopped; the car body can corrupt the
      // magnetometer exactly when a red light pauses GPS course updates.
      $('cardinal').textContent = 'GPS HOLD';
    }
    const median = (values: number[]) => values.sort((a,b) => a-b)[Math.floor(values.length / 2)];
    const next = {
      // A rolling median steadies a parked phone, but trails a moving car.
      // Follow the latest fix while moving and keep the median while stopped.
      lat: reportedSpeed > 2 ? position.coords.latitude : median(locationSamples.map(sample => sample.lat)),
      lon: reportedSpeed > 2 ? position.coords.longitude : median(locationSamples.map(sample => sample.lon)),
      label: 'Live device location'
    };
    if (origin && !usingManualOrigin) {
      const displacement = distanceBetween(origin, next) * 1609.344;
      const accuracy = median(locationSamples.map(sample => sample.accuracy));
      const movementThreshold = reportedSpeed > 2 ? Math.max(0.75, accuracy * 0.15) : 0.6;
      if (displacement < movementThreshold) return;
      const first = locationSamples[0], last = locationSamples[locationSamples.length - 1];
      const sampleSpeed = distanceBetween(first, last) * 1609.344 / Math.max(1, (last.at - first.at) / 1000);
      const weight = reportedSpeed > 2 ? 0.8 : sampleSpeed > 0.8 ? 0.45 : displacement > accuracy * 2 ? 0.5 : 0.1;
      next.lat = origin.lat + (next.lat - origin.lat) * weight;
      next.lon = origin.lon + (next.lon - origin.lon) * weight;
    }
    origin = next; usingManualOrigin = false;
    $('gps-dot').classList.add('active'); $('origin-label').textContent = reportedSpeed > 2
      ? `Live location · moving · ±${Math.round(position.coords.accuracy)} m`
      : `Live location · ±${Math.round(position.coords.accuracy)} m`;
    updateNearby(); void loadNearbyTiles();
  }, () => { if (!origin) $('origin-label').textContent = 'Location denied · set an origin'; $('gps-dot').classList.remove('active'); }, {enableHighAccuracy:true,maximumAge:0,timeout:12000});
}
function estimateTravelSpeed(samples: { lat:number; lon:number; accuracy:number; at:number }[]) {
  if (samples.length < 2) return 0;
  const first = samples[0], last = samples[samples.length - 1];
  const elapsed = (last.at - first.at) / 1000;
  return elapsed > 0 ? distanceBetween(first, last) * 1609.344 / elapsed : 0;
}
function applyGpsCourse(degrees: number, now: number) {
  gpsHeadingSamples = gpsHeadingSamples.filter(sample => now - sample.at <= 4000);
  gpsHeadingSamples.push({degrees:normalize(degrees),at:now});
  if (gpsHeadingSamples.length > 3) gpsHeadingSamples.shift();
  const course = normalize(degrees);
  if (heading === null || headingSource !== 'gps') heading = course;
  else {
    // A circular median rejects one bad GPS course while a moderate response
    // still lets the markers follow a real vehicle turn promptly.
    const offsets = gpsHeadingSamples.map(sample => ((sample.degrees - heading! + 540) % 360) - 180).sort((a,b) => a-b);
    const middle = Math.floor(offsets.length / 2);
    const targetDelta = offsets.length % 2 ? offsets[middle] : (offsets[middle - 1] + offsets[middle]) / 2;
    if (Math.abs(targetDelta) < 1.2) return;
    heading = normalize(heading + targetDelta * 0.85);
  }
  headingSource = 'gps';
  $('heading').textContent = `${String(Math.round(heading)).padStart(3,'0')}°`;
  $('cardinal').textContent = reportedSpeed < 1.5 ? 'GPS HOLD' : 'GPS COURSE';
  $('sensor-warning').classList.add('hidden');
  renderAzimuthGuide();
  if (field.classList.contains('camera-on')) field.classList.remove('radar-on');
  updateRelative();
}
function requestOrientationPermission(): Promise<boolean> {
  if (typeof DeviceOrientationEvent === 'undefined') return Promise.resolve(false);
  type OrientationCtor = typeof DeviceOrientationEvent & { requestPermission?: (absolute?: boolean) => Promise<'granted'|'denied'> };
  const EventCtor = DeviceOrientationEvent as OrientationCtor;
  if (typeof EventCtor.requestPermission !== 'function') return Promise.resolve(true);
  // Invoke synchronously from Start's click handler; iOS requires transient user activation.
  try { return EventCtor.requestPermission(true).then(permission => permission === 'granted').catch(() => false); }
  catch { return Promise.resolve(false); }
}
function attachOrientation() {
  // Prefer one event stream. If the regular event never yields an absolute
  // compass sample, switch to the absolute-only event rather than merging both.
  orientationEventType = 'deviceorientation';
  window.addEventListener(orientationEventType, onOrientation as EventListener, true);
  setTimeout(() => {
    if (orientationEvents === 0 && field.classList.contains('started')) {
      window.removeEventListener(orientationEventType, onOrientation as EventListener, true);
      orientationEventType = 'deviceorientationabsolute';
      window.addEventListener(orientationEventType, onOrientation as EventListener, true);
    }
  }, 1200);
  $('cardinal').textContent = 'CALIBRATING'; $('radar').setAttribute('aria-hidden','false');
  setTimeout(() => {
    if (orientationEvents === 0) showHeadingHelp('Heading is unavailable. Move outdoors, calibrate the compass, or use radar bearings relative to north.');
  }, 5000);
}
function onOrientation(event: Event) {
  // Once vehicle course is established, do not let a vehicle-disturbed
  // magnetometer take over during brief stops or gaps between GPS fixes.
  if (headingSource === 'gps') return;
  const e = event as DeviceOrientationEvent & { webkitCompassHeading?:number; webkitCompassAccuracy?:number; absolute?:boolean };
  let degrees: number | null = null;
  const compassAccuracy = e.webkitCompassAccuracy;
  // iOS reports -1 when its compass is uncalibrated; never use that heading.
  const appleCompassUnreliable = typeof compassAccuracy === 'number'
    && (!Number.isFinite(compassAccuracy) || compassAccuracy < 0 || compassAccuracy > 30);
  if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)
    && !appleCompassUnreliable) degrees = e.webkitCompassHeading;
  else if (!appleCompassUnreliable && e.absolute && typeof e.alpha === 'number' && typeof e.beta === 'number' && typeof e.gamma === 'number') {
    degrees = cameraAzimuth(e.alpha, e.beta, e.gamma);
  }
  if (degrees === null) {
    if (headingSource === 'compass' && compassInvalidTimer === null) {
      compassInvalidTimer = window.setTimeout(() => {
        compassInvalidTimer = null;
        if (headingSource === 'compass' && field.classList.contains('started')) {
          headingSource = null;
          showHeadingHelp('Compass heading became unreliable. Move away from magnetic interference, recalibrate, or use radar bearings relative to north.');
        }
      }, 1800);
    }
    return;
  }
  if (compassInvalidTimer !== null) { window.clearTimeout(compassInvalidTimer); compassInvalidTimer = null; }
  const now = Date.now();
  if (now - headingLastAt < 100) return;
  if (heading === null) {
    heading = normalize(degrees);
    headingSamples = [{degrees: normalize(degrees), at: now}];
  } else {
    // Keep a short circular median to reject isolated sensor spikes. Use a
    // fixed response time: adapting from the raw sample spread made magnetic
    // noise look like a deliberate turn and could either snap or lag badly.
    headingSamples = headingSamples.filter(sample => now - sample.at <= 350);
    headingSamples.push({degrees: normalize(degrees), at: now});
    if (headingSamples.length > 5) headingSamples.shift();
    const offsets = headingSamples.map(sample => ((sample.degrees - heading! + 540) % 360) - 180).sort((a,b) => a-b);
    const middle = Math.floor(offsets.length / 2);
    const targetDelta = offsets.length % 2 ? offsets[middle] : (offsets[middle - 1] + offsets[middle]) / 2;
    const elapsed = headingLastAt ? Math.min(1000, now - headingLastAt) : 50;
    const smoothed = targetDelta * (1 - Math.exp(-elapsed / 160));
    // Follow deliberate aiming turns quickly while the short median rejects
    // isolated sensor spikes.
    const movement = Math.max(-elapsed * 0.24, Math.min(elapsed * 0.24, smoothed));
    if (Math.abs(movement) < 0.35) { headingLastAt = now; orientationEvents++; return; }
    heading = normalize(heading + movement);
  }
  headingLastAt = now; orientationEvents++;
  headingSource = 'compass';
  $('heading').textContent = `${String(Math.round(heading)).padStart(3,'0')}°`; $('cardinal').textContent = compassPoint(heading); $('sensor-warning').classList.add('hidden');
  renderAzimuthGuide();
  if (field.classList.contains('camera-on')) field.classList.remove('radar-on'); else field.classList.add('radar-on');
  updateRelative();
}
function showHeadingHelp(message: string) {
  heading = null; headingSource = null; $('heading').textContent = '—'; $('cardinal').textContent = 'NO HEADING';
  renderAzimuthGuide();
  field.classList.remove('camera-on'); field.classList.add('radar-on'); $('view-mode').textContent = 'RADAR VIEW';
  $('sensor-warning').textContent = message; $('sensor-warning').classList.remove('hidden'); updateNearby();
}
function saveManualOrigin(latText: string, lonText: string) {
  const lat = Number(latText), lon = Number(lonText);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat)>90 || Math.abs(lon)>180) { alert('Enter a valid latitude and longitude.'); return; }
  localStorage.setItem('antennar.manual-origin', JSON.stringify({lat,lon}));
  origin = {lat,lon,label:'Manual origin · stored on this device'}; usingManualOrigin = true;
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  $('gps-dot').classList.add('active'); $('origin-label').textContent = 'Using manual origin · on device'; updateNearby(); void loadNearbyTiles();
  ($('origin-dialog') as HTMLDialogElement).close(); ($('settings-dialog') as HTMLDialogElement).close();
}
function useLiveLocation() {
  localStorage.removeItem('antennar.manual-origin'); origin = null; usingManualOrigin = false;
  $('origin-label').textContent = 'Location not started'; $('gps-dot').classList.remove('active');
  requestLocation(); ($('origin-dialog') as HTMLDialogElement).close(); ($('settings-dialog') as HTMLDialogElement).close();
}

function tileIdsForOrigin(point: Origin, radiusMiles: number): string[] {
  if (!tileCatalog) return [];
  const size = tileCatalog.tileSizeDegrees;
  const latPad = radiusMiles / 69;
  const lonPad = radiusMiles / (69 * Math.max(0.15, Math.cos(point.lat * Math.PI / 180)));
  const minLat = Math.max(-90, point.lat - latPad), maxLat = Math.min(90, point.lat + latPad);
  const minLon = point.lon - lonPad, maxLon = point.lon + lonPad;
  const firstLat = Math.floor(minLat / size), lastLat = Math.floor(maxLat / size);
  const firstLon = Math.floor(minLon / size), lastLon = Math.floor(maxLon / size);
  const longitudeCells = Math.round(360 / size), found: string[] = [];
  for (let latIndex = firstLat; latIndex <= lastLat; latIndex++) {
    for (let rawLonIndex = firstLon; rawLonIndex <= lastLon; rawLonIndex++) {
      let lonIndex = ((rawLonIndex % longitudeCells) + longitudeCells) % longitudeCells;
      if (lonIndex >= longitudeCells / 2) lonIndex -= longitudeCells;
      const gridId = `${latIndex}_${lonIndex}`;
      for (const layer of (asrToggle.checked ? ['uls', 'asr'] as const : ['uls'] as const)) {
        const id = `${layer}:${gridId}`;
        if (tileById.has(id)) found.push(id);
      }
    }
  }
  return [...new Set(found)];
}
function rebuildDataset() {
  if (!tileCatalog) { dataset = null; return; }
  const sites = [...loadedTiles.values()].flat();
  dataset = {
    schemaVersion: 1, country: 'US', source: 'FCC ULS and optional ASR public access files',
    sourceDate: tileCatalog.sourceDate, importedAt: tileCatalog.importedAt,
    sourceUrl: 'https://wireless.fcc.gov/uls/documentation/pa_intro24.pdf',
    scope: `${loadedTiles.size} cached geographic tiles`, services: tileCatalog.services, siteCount: sites.length, sites,
  };
}
function updateTileStatus(ids: string[], failed = false) {
  if (!tileCatalog) return;
  const stale = [tileCatalog.sourceDate, tileCatalog.asrSourceDate].filter(Boolean).some(date => (Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86400000 > 14);
  const loaded = ids.filter(id => loadedTiles.has(id));
  const neededBytes = ids.reduce((total, id) => total + (tileById.get(id)?.transferBytes || 0), 0);
  const label = failed ? ' · some tiles unavailable' : '';
  $('data-status').textContent = `${stale ? 'STALE · ' : ''}FCC ULS · ${loaded.length}/${ids.length} nearby tiles loaded${label}`;
  $('data-date').textContent = `Source ${tileCatalog.sourceDate} · imported ${tileCatalog.importedAt} · up to ${formatSize(neededBytes)} for this radius`;
  $('data-status').parentElement?.querySelector('.data-dot')?.classList.toggle('active', !stale && !failed && loaded.length === ids.length);
}
async function loadNearbyTiles() {
  if (!tileCatalog || !origin) return;
  const ids = tileIdsForOrigin(origin, Number(radiusInput.value));
  const wanted = new Set(ids);
  for (const id of loadedTiles.keys()) if (!wanted.has(id)) loadedTiles.delete(id);
  rebuildDataset();
  const missing = ids.filter(id => !loadedTiles.has(id) && !pendingTiles.has(id) && Date.now() - (failedTileAt.get(id) || 0) > 30_000);
  const recentFailure = ids.some(id => Date.now() - (failedTileAt.get(id) || 0) <= 30_000);
  updateTileStatus(ids, recentFailure);
  if (!missing.length) { updateNearby(); return; }
  $('data-status').textContent = `FCC data · downloading ${missing.length} nearby tile${missing.length === 1 ? '' : 's'}…`;
  await Promise.all(missing.map(async id => {
    const tile = tileById.get(id);
    if (!tile) return;
    pendingTiles.add(id);
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}${tile.path}`, {cache:'force-cache'});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = await response.json() as Dataset;
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.sites)) throw new Error('Invalid FCC tile');
      loadedTiles.set(id, parsed.sites);
      failedTileAt.delete(id);
    } catch {
      failedTileAt.set(id, Date.now());
    } finally {
      pendingTiles.delete(id);
    }
  }));
  rebuildDataset();
  const failed = ids.some(id => !loadedTiles.has(id) && failedTileAt.has(id));
  updateTileStatus(ids, failed);
  updateNearby();
}
async function loadDataset() {
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}data/fcc-catalog.json`, {cache:'no-cache'});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const ulsCatalog = await response.json() as TileCatalog;
    if (ulsCatalog.schemaVersion !== 1 || !Array.isArray(ulsCatalog.tiles)) throw new Error('Invalid FCC catalog');
    let asrCatalog: TileCatalog | null = null;
    try {
      const asrResponse = await fetch(`${import.meta.env.BASE_URL}data/asr-catalog.json`, {cache:'no-cache'});
      if (asrResponse.ok) {
        const parsed = await asrResponse.json() as TileCatalog;
        if (parsed.schemaVersion === 1 && Array.isArray(parsed.tiles)) asrCatalog = parsed;
      }
    } catch { /* ASR is an optional, separate structure layer. */ }
    tileCatalog = {...ulsCatalog, asrSourceDate:asrCatalog?.sourceDate, tiles:[...ulsCatalog.tiles.map(t => ({...t, id:`uls:${t.id}`, gridId:t.id, layer:'uls' as const})), ...(asrCatalog?.tiles || []).map(t => ({...t, id:`asr:${t.id}`, gridId:t.id, layer:'asr' as const}))], tileCount:ulsCatalog.tileCount + (asrCatalog?.tileCount || 0)};
    tileById.clear();
    for (const tile of tileCatalog.tiles) tileById.set(tile.id, tile);
    serviceFilter.replaceChildren(new Option('All included services', 'all'));
    for (const [code, name] of Object.entries(tileCatalog.services)) { const option=document.createElement('option'); option.value=code; option.textContent=`${name} · ${code}`; serviceFilter.append(option); }
    $('data-status').textContent = `FCC ULS · ${ulsCatalog.tileCount.toLocaleString()} tiles${asrCatalog ? ` · ASR · ${asrCatalog.tileCount.toLocaleString()} structure tiles` : ''}`;
    $('data-date').textContent = `ULS source ${ulsCatalog.sourceDate} · imported ${ulsCatalog.importedAt}${asrCatalog ? ` · ASR source ${asrCatalog.sourceDate} · imported ${asrCatalog.importedAt}` : ' · ASR layer unavailable'}`;
    $('filter-explainer').textContent = `Active ULS license points are included. The optional ASR layer shows active registered antenna structures (constructed or granted); granted registrations may not yet be built. The phone requests coarse 0.5° geographic cells around the current radius and caches them on this device; exact coordinates are not sent. Market/area-only licenses and records without usable transmitter coordinates cannot be placed on the bearing map.`;
    if (origin) void loadNearbyTiles(); else renderSites();
  } catch {
    tileCatalog = null; dataset = null; tileById.clear();
    $('data-status').textContent = 'FCC data catalog unavailable · coverage gap';
    $('data-date').textContent = 'No current FCC tile snapshot is installed';
    $('data-status').parentElement?.querySelector('.data-dot')?.classList.remove('active');
    $('filter-explainer').textContent = 'No FCC ULS site snapshot is installed. The app does not substitute other-country records for U.S. coverage.';
    $('site-list').innerHTML = '<div class="list-empty"><span>⌁</span><strong>FCC coverage is not installed</strong><p>Camera and compass view can run, but FCC site markers require a current tile import. The VPS stores only static public FCC files, not a user database.</p></div>';
  }
}

radiusInput.addEventListener('input', () => { updateNearby(); void loadNearbyTiles(); });
serviceFilter.addEventListener('change', () => { renderSites(); renderMarkers(); renderRadar(); });
frequencyFilter.addEventListener('change', () => { renderSites(); renderMarkers(); renderRadar(); });
asrToggle.addEventListener('change', () => { void loadNearbyTiles(); });
$('sort-button').addEventListener('click', () => { sortNearest = !sortNearest; $('sort-button').textContent = sortNearest ? 'Nearest first ↓' : 'Direction ↑'; renderSites(); });
$('settings-toggle').addEventListener('click', () => ($('settings-dialog') as HTMLDialogElement).showModal());
$('origin-edit').addEventListener('click', () => ($('origin-dialog') as HTMLDialogElement).showModal());
$('start-button').addEventListener('click', () => { if (field.classList.contains('started')) { locationStop(); } else void startField(); });
$('focused-target').addEventListener('click', () => { focusedSiteId = null; renderSites(); renderMarkers(); });
function locationStop() {
  if (compassInvalidTimer !== null) { window.clearTimeout(compassInvalidTimer); compassInvalidTimer = null; }
  if (watchId !== null) navigator.geolocation.clearWatch(watchId); watchId = null;
  cameraStream?.getTracks().forEach(track => track.stop()); cameraStream = null; video.srcObject = null;
  window.removeEventListener(orientationEventType, onOrientation as EventListener, true);
  field.classList.remove('started','camera-on'); $('start-label').textContent='Start field view'; $('start-button').querySelector('.start-icon')!.textContent='▶'; $('view-mode').textContent='RADAR VIEW';
  heading = null; headingSource = null; gpsHeadingSamples = []; reportedSpeed = 0; headingLastAt = 0; headingSamples = []; orientationEvents = 0; $('heading').textContent='—'; $('cardinal').textContent='HEADING';
  // Keep the last locally calculated nearby-site radar visible after sensors
  // stop. Camera/location access remains stopped; this is a static cached view.
  field.classList.toggle('radar-on', Boolean(origin && dataset)); renderMarkers(); renderRadar();
  renderAzimuthGuide();
}
$('save-origin').addEventListener('click', () => saveManualOrigin(($('manual-lat') as HTMLInputElement).value, ($('manual-lon') as HTMLInputElement).value));
$('quick-save').addEventListener('click', () => saveManualOrigin(($('quick-lat') as HTMLInputElement).value, ($('quick-lon') as HTMLInputElement).value));
$('clear-origin').addEventListener('click', useLiveLocation); $('quick-live').addEventListener('click', useLiveLocation);
const saved = localStorage.getItem('antennar.manual-origin');
if (saved) try { const point=JSON.parse(saved) as {lat:number;lon:number}; if (Number.isFinite(point.lat)&&Number.isFinite(point.lon)) { origin={...point,label:'Manual origin · stored on this device'}; usingManualOrigin=true; $('origin-label').textContent='Using manual origin · on device'; $('gps-dot').classList.add('active'); } } catch { localStorage.removeItem('antennar.manual-origin'); }
window.addEventListener('beforeunload', locationStop);
void loadDataset();
if ('serviceWorker' in navigator && import.meta.env.PROD) void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js?refresh=20261207-label-leaders`, { scope: import.meta.env.BASE_URL, updateViaCache: 'none' });
