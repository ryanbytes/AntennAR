# AntennAR

AntennAR is a mobile-first antenna-aiming PWA. It uses the rear camera as a live background and places licensed radio-site markers by compass azimuth. The phone calculates bearings, distances, and radius filtering locally. It downloads only coarse FCC map cells around the local origin and selected radius, then loads more cells automatically as the phone moves.

## Run locally

```sh
npm install
npm run dev
```

Open the displayed localhost URL. Camera, location, and motion access are requested only after **Start field view** is tapped. iPhone compass permission is requested directly from that gesture. Camera and sensors require HTTPS in normal hosted phone browsers; localhost is allowed for development.

Build and preview the PWA with:

```sh
npm run build
npm run preview
```

## FCC data

The FCC layer is derived from all 14 FCC ULS complete license public-access ZIP archives listed by FCC. The importer reads `HD` records with license status `A`, joins their current location (`LO`), entity (`EN`), and frequency (`FR`) records, and retains only point locations with usable coordinates in the selected states and territories. The LO “Site Status” field is a protection code, not an Active/Inactive flag; it is not used as a license-status filter. Active records from Land Mobile Commercial, Market-based, BRS/EBS, and FRC archives are included when the FCC record itself supplies a usable point location. Licenses without mapped points remain off the aiming map.

Import every U.S. state and territory into versioned 0.5-degree geographic cells:

```sh
python3 tools/import_fcc.py \
  --states "AL,AK,AZ,AR,CA,CO,CT,DE,FL,GA,HI,ID,IL,IN,IA,KS,KY,LA,ME,MD,MA,MI,MN,MS,MO,MT,NE,NV,NH,NJ,NM,NY,NC,ND,OH,OK,OR,PA,RI,SC,SD,TN,TX,UT,VT,VA,WA,WV,WI,WY,DC,AS,GU,MP,PR,VI" \
  --spatial-tiles
```

The official source ZIP files are downloaded to ignored `data/raw/`. Generated compact JSON tiles, gzip sidecars, and `public/data/fcc-catalog.json` are ignored by Git. The client uses the current location and radius locally to find intersecting cells; requests contain only a tile ID at 0.5-degree granularity, never exact coordinates. As the user moves, it requests missing cells and reuses cached versioned cells from the device. The server serves precompressed `.json.gz` sidecars for `.json` requests (`gzip_static` in the included Nginx configuration). The VPS contains only these public static FCC files, not a user database or local origin records.

The production updater applies FCC ULS daily transaction ZIPs to the existing tile snapshot. Install `tools/import_fcc.py` and `tools/update_fcc_daily.py` on the VPS under `/opt/antennar-fcc-refresh/tools`, then install `deploy/antennar-fcc-refresh.cron` as `/etc/cron.d/antennar-fcc-refresh`. It runs the daily transaction updater at 15:00 UTC, after the FCC daily file listing normally updates. The updater verifies FCC's directory publication date, processes only through the latest daily transaction for all 14 archives with corresponding daily files, and leaves the live catalog untouched when a current file is missing or invalid. An empty transaction day still advances the catalog's source date. A gap beyond six days requires a complete-file rebuild on a higher-memory import machine, followed by copying the generated static catalog and tiles to the VPS. Unreferenced tile snapshots are pruned after three days to cap disk use. The VPS only serves the public files; it stores no license database. Logs contain archive names and aggregate counts only. The published catalog displays FCC source date and import date; FCC transaction batches can lag a calendar day because the files describe the prior day's changes.

The importer uses the FCC complete ZIPs for full rebuilds and the matching lowercase daily service-group ZIPs (`ac`, `am`, `cg`, `cl`, `fc`, `gm`, `lb`, `lc`, `lp`, `mi`, `mk`, `mw`, `pg`, `sh`) for incremental updates. The current daily directory also has an `rb` transaction group with no matching complete archive; the updater applies published changes from it, but a full baseline cannot be reconstructed until FCC provides a complete file. The current VPS has under 1 GiB of RAM, so the all-country complete importer is not scheduled there. The FCC documentation describes complete files and daily transaction files as the public-access update path. [FCC ULS Public Access Files introduction](https://wireless.fcc.gov/uls/documentation/pa_intro24.pdf).

For a faster regional refresh, use `--states "IN,IL,MI,OH,KY"`. The importer updates the source date, import date, tile counts, included-site counts, and compressed download sizes. The UI marks snapshots older than 14 days as stale; it does not silently relabel stale records as current.

### Coverage gaps

The imported layer covers FCC ULS license records that include usable point locations. It does **not** cover FCC broadcast stations maintained in the separate Licensing and Management System (LMS), market/area authorizations without a transmitter point, ASR tower registrations as a separate layer, or records without usable coordinates. It is not a complete inventory of every FCC authorization or every physical transmitter. The app states this scope in the interface and shows the exact selected region and source date.

An FCC license is an authorization, not proof that equipment is currently transmitting. SAFE-T is not inferred from public-safety service codes or frequencies. A site is labeled as a confirmed SAFE-T match only when a separately reviewed exact FCC system/location cross-reference is supplied through `--safe-t-matches`.

The importer uses FCC's public access files and does not scrape or repackage third-party copies. FCC format and field references:

- [ULS Public Access Files introduction](https://wireless.fcc.gov/uls/documentation/pa_intro24.pdf)
- [ULS data-file field definitions](https://wireless.fcc.gov/wtbfiles/pa_ddef51.pdf)
- [FCC ULS public data page](https://opendata.fcc.gov/Wireless/FCC-Universal-Licensing-System-ULS-/x28i-i4z4)

## Privacy

- Camera video remains on the device and is attached directly to a local video element.
- GPS and compass readings remain in page memory. Radius, bearing, and distance calculations run locally; the app makes no location-aware server request.
- Manual origin coordinates are stored in this browser's local storage only.
- The app contains no analytics, advertising, third-party scripts, external fonts, or tracking SDKs. Nginx access logging is disabled for the AntennAR virtual host.

## HTTPS deployment

Production URL: [https://antennar.ftnsa.com](https://antennar.ftnsa.com)

The host is the existing VPS, using a dedicated Nginx site root at `/var/www/antennar.ftnsa.com`. Do not place AntennAR files under a Wabash Scanner directory. Cloudflare supplies the proxied DNS/HTTPS edge; the origin uses a Let's Encrypt certificate and Cloudflare SSL mode Full (strict). Install `deploy/nginx-antennar.conf`. The Nginx configuration applies a same-origin Content Security Policy and Permissions Policy, serves compressed FCC tile JSON, redirects HTTP to HTTPS, and turns off access logs.

Build with `npm run build` and sync the contents of `dist/` to the dedicated document root. Keep `public/data/fcc-catalog.json` and versioned `public/data/fcc/**/*.json` tiles plus their gzip sidecars with the deployed static files. Verify both `https://antennar.ftnsa.com/` and a nearby tile after every import. Camera and sensor permissions work only on the HTTPS origin in normal phone browsers.
