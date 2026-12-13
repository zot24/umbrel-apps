# Drive Tools

Sets how much space ext4 reserves for root on the external drives of an Umbrel.

ext4 reserves 5% of a drive by default. Apps write as a normal user, so on a 2 TB backup
drive 100 GB stays unused. Changing it takes `tune2fs -m`, which needs root, and umbrelOS
does not give the `umbrel` user root. This app does it from a container.

- **App ID**: `zot24-drive-tools`
- **Port**: 7747 (behind the Umbrel login)
- **Image**: `python:3.12-alpine`, with `e2fsprogs-extra` (tune2fs) installed when it starts

## What it can touch

| | |
|---|---|
| Drives | Only ext2/3/4 filesystems mounted directly at `External/<name>`. The Umbrel's own disk is never listed. |
| Changes | Only the reserved percentage: 0, 1, 2 or 5. |
| Container | Not privileged. `device_cgroup_rules: b *:* rwm` lets it open block devices; it creates a drive's node from the device number in `/proc/self/mountinfo`. External is mounted read-only. |
| Page | Behind the Umbrel login. Changes need a JSON POST, which a cross-site form cannot send. |

## API

```
GET  /api/drives                                   # name, device, size, free, reserved
POST /api/reserve  {"drive": "backup", "percent": 0}   # returns the drive as it now reads
```

The change takes effect at once on a mounted drive (`df` shows the new free space) and
survives reboots, because it is written to the drive's superblock.

## Test

`.github/workflows/test-drive-tools.yml` mounts a loop-device ext4 under a fake
`external` folder after the app has started, then checks that the page lists it, that
`percent: 0` frees the reserved blocks (read back with `tune2fs -l` on the host), and that
bad requests and the root disk are refused.
