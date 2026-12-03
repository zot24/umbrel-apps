targets: ui=7e2d3a57cdbfb402467d29731dee6ba6a61d836f connector=af5506c7575d739d1bf00bc848d366fb301df6ef umbrel=bf751598a25cdb1fa7ae0b6fed46f68d1d11e8dc

Upstream product changes for this app. Cloudflared image tags are
not in this pull request; the hourly update-cloudflared job commits those.
Merge this if the applied edits look right. Port any forked files
below before merging, and keep our digest, update-bin.sh, metrics
port, and the three-column route layout. A source whose SHA did not
move in `ci/upstreams.json` did not apply cleanly. The next run tries
it again after this pull request is closed.

Repos we maintain:
- this one, zot24/umbrel-apps
- zot24/umbrel-apps-gallery (icons and screenshots; this job cannot open a PR there)

Upstreams:

## ui

Unchanged `Radiokot/umbrel-cloudflared` `7e2d3a5`.


## connector

`Radiokot/umbrel-cloudflared-connector` `2ec28d0` -> `af5506c`

Commits:
- af5506c Update cloudflared to 2026.11.2

Ignored cloudflared release bumps. The hourly job owns those:
- `Dockerfile`

No product changes under the paths we vendor.


## umbrel

`getumbrel/umbrel-apps` `1129e29` -> `bf75159`

Commits:
- cbc9688 Update poznote to v6.156.2
- b5e15fe Update readur to v3.1.4
- 0e1f563 Update Murmur to 0.15.2 (#6396)
- d357bed Update donetick to v0.1.89
- a51513c Update docuseal to v3.4.0
- 5dae4f9 Update freshrss to v1.31.0
- efefd5c Update n8n to v2.48.8
- 94159aa Update notediscovery to v0.36.0
- d50294d Update penpot to v2.19.4
- 096f04a Update poznote to v6.157.0
- 3e1accb Update searxng to v2026.11.23
- a88f986 Update downtify to v3.14.0
- e7f4d6c Update jackett to v0.25.28
- d8688b4 Update onedev to v17.2.3
- 5538083 Update plausible to v3.2.2
- 7f674fa Update poznote to v6.158.1
- 80a0c40 Update twenty to v2.62.2
- 1cc063a Update home-assistant to v2026.11.3
- 22e40b2 Update kimai to v2.73.0
- b6aefec Update poznote to v6.158.2
- 714bd9d Update prowlarr to v3.1.0.5799
- 356caa0 Update copyparty to v1.20.28
- 2b12ec9 Update gitea-mirror to v3.55.0
- 7eb003f Update komga to v1.30.2
- 8a13094 Update metube to v2026.11.24
- e0d5dca Update n8n to v2.49.5
- d8d4a49 Update ollama to v0.40.18
- abd7e62 Update penpot to v2.19.5
- 5038679 Update element to v1.12.36
- dafdc20 Update gitea-mirror to v3.56.1

Ignored cloudflared release bumps. The hourly job owns those:
- `cloudflared/docker-compose.yml`

Product changes are in `ci/pending/umbrel.diff`. Our compose and manifest stay as written for this store. Image tag lines in that diff are still the hourly job.
