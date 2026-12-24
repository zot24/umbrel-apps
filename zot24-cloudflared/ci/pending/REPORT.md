targets: ui=7e2d3a57cdbfb402467d29731dee6ba6a61d836f connector=af5506c7575d739d1bf00bc848d366fb301df6ef umbrel=f4ed8a3f4351b4bcc09a72515134aa5ffe783c99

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

`getumbrel/umbrel-apps` `1129e29` -> `f4ed8a3`

Commits:
- 612fe7b Update jackett to v0.25.225
- 5fcdfd0 Update ollama to v0.40.25
- 780affc Update open-webui to v0.14.3
- 16dabf5 Update opencode to v2.6.6
- 9d19e8f Update poznote to v7.6.3
- 22b965a Update Hermes Agent to 1.0.8 (#6627)
- f55fee9 Update Murmur to 0.23.0 (#6628)
- 0df2b99 Sync app-store updates
- b6df4ea Update readur to v3.1.7
- c3cf8fa Update tududi to v2.1.8
- fad61e2 Update wizarr to v2026.12.1
- 01977c4 Update audiobookshelf to v3.0.0
- 60fea71 Update gitea-mirror to v3.88.0
- e3ef861 Update libredb-studio to v2.5.0
- 3c7d354 Update pi-hole to v2026.12.0
- b7bf29e Update reitti to v5.14.3
- 7e67eea Update searxng to v2026.12.20
- 8ed6122 Update esphome to v2026.12.2
- afe538d Update iris-drive to v0.1.63
- 70fc9cb Update kimai to v2.77.0
- 7d32748 Update lazylibrarian to v05e43927
- 75f1210 Update mainsail to v2.20.0
- 78d67d1 Update vaultwarden to v1.38.0
- fb8aea2 Update firefly-iii to v6.7.23
- 03703d7 Update hestiacp to v1.10.11 (#6616)
- 965769e Update tunnelsats to v3.6.6 (#6626)
- dcd1593 Update manifold-fedimint-guardian to v0.1.26 (#6620)
- df52fba Update bitcoin-cash-node to v29.1.47 (#6623)
- 32c7aa6 Update bch-explorer to v1.0.0-patch.2 (#6629)
- b752b43 Update bassin to v2.2.1 (#6621)

Ignored cloudflared release bumps. The hourly job owns those:
- `cloudflared/docker-compose.yml`

Product changes are in `ci/pending/umbrel.diff`. Our compose and manifest stay as written for this store. Image tag lines in that diff are still the hourly job.
