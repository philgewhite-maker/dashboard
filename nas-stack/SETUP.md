# Radarr, Sonarr, Prowlarr and qBittorrent on the QNAP, with Proton VPN

Roughly 45 minutes, most of it waiting for images to pull.

qBittorrent and Prowlarr run inside the VPN (the gluetun container);
Radarr, Sonarr and Plex don't. See the top of `docker-compose.yml` for why.

## 1. Get the WireGuard key from Proton (on your PC)

1. Sign in at https://account.protonvpn.com → **Downloads** → **WireGuard configuration**.
2. Name: `qnap`. Platform: **GNU/Linux**. VPN options: tick
   **NAT-PMP (Port Forwarding)**. Leave the rest as they are.
3. Pick any **P2P** server (the double-arrow icon) and **Create**.
4. In the config it shows, find the line `PrivateKey = ...`. You'll type
   that value into the NAS's `.env` in step 3. Don't save the file
   anywhere under OneDrive, and don't paste it into chat.

The key isn't tied to the server you picked: gluetun chooses its own P2P
server from `VPN_COUNTRIES`.

## 2. Check the NAS (on the NAS, over SSH)

QTS: Control Panel → Telnet/SSH → enable, then from your PC `ssh admin@QNAP210-79`.

```sh
ls /share/Media/Video
```
Expected: `Movies` and your TV folder. If `/share/Media` doesn't exist, try
`ls /share/CACHEDEV1_DATA/Media` and use that path for `MEDIA_ROOT`.

```sh
id admin
```
Expected: `uid=... gid=...`. Note both numbers for `PUID`/`PGID`.

```sh
ls -l /dev/net/tun
```
Expected: a line starting `crw`. If it says "No such file", run
`modprobe tun` and check again; gluetun can't start without it.

Use the full `/share/CACHEDEV1_DATA/...` path. Plain `/share/Container` can be a small folder in memory rather than
the shared folder: it fills up, and a restart wipes it. `df -h /share/Container` must not say `tmpfs`.

```sh
mkdir -p /share/Media/downloads/complete /share/Media/downloads/incomplete
mkdir -p /share/CACHEDEV1_DATA/Container/arr
```

## 3. Copy the files and fill in .env

On your PC: copy `C:\Users\philg\OneDrive\Claude\dashboard\nas-stack\docker-compose.yml`
and `.env.example` to `/share/CACHEDEV1_DATA/Container/arr-stack/` on the NAS (File Station or the
Container share).

On the NAS, over SSH:

```sh
cd /share/CACHEDEV1_DATA/Container/arr-stack
cp .env.example .env
vi .env
```
Set `MEDIA_ROOT`, `PUID`, `PGID` from step 2 and `WIREGUARD_PRIVATE_KEY`
from step 1. Then check the key is there without printing it:

```sh
grep -c '^WIREGUARD_PRIVATE_KEY=.\{40,\}' .env
```
Expected: `1`.

## 4. Start it and prove the VPN works (on the NAS, over SSH)

```sh
docker compose up -d
docker logs --tail 40 gluetun
```
Expected, within a minute: `Wireguard setup is complete`, a public IP
line naming a Proton server in the Netherlands or Switzerland, and
`port forwarded is NNNNN`.

Prove the tunnel's address is Proton's, not yours (qBittorrent and
Prowlarr share gluetun's network, so this is their address too):

```sh
docker exec gluetun wget -qO- https://ipinfo.io/country
```
Expected: `NL` or `CH`, never `GB`.

| App | Address | What it's for |
|---|---|---|
| Radarr | http://QNAP210-79:7878 | Films |
| Sonarr | http://QNAP210-79:8989 | TV |
| Prowlarr | http://QNAP210-79:9696 | Indexers, shared with both |
| qBittorrent | http://QNAP210-79:8090 | Downloading |

## 5. Wire them together

Do these in order; later steps need the earlier ones.

**qBittorrent** (http://QNAP210-79:8090). User `admin`; the first-run
password is in `docker logs qbittorrent`. Then in Options:

- Web UI: change the password. Tick **Bypass authentication for clients
  on localhost** (this is how gluetun sets the forwarded port).
- Downloads: default save path `/data/downloads/complete`, keep incomplete
  in `/data/downloads/incomplete`.
- Advanced → Network interface: `tun0` (a second lock: qBittorrent
  refuses to use anything but the tunnel).

Check the port: Options → Connection → "Port used for incoming
connections" should equal the `port forwarded is NNNNN` number from step 4.
If it doesn't, restart gluetun (`docker restart gluetun`, then
`docker restart qbittorrent prowlarr`) and check again.

**Radarr** (http://QNAP210-79:7878). Settings → Media Management → Add
Root Folder → `/data/Video/Movies`; turn ON "Use Hardlinks instead of Copy".
Settings → Download Clients → **+** → qBittorrent:

- Host **`gluetun`**, Port **`8080`** (qBittorrent lives inside gluetun's network)
- Your qBittorrent username and password
- Category: `radarr`

**Sonarr** (http://QNAP210-79:8989). The same, with root folder
`/data/Video/TV` (whatever your TV folder is called) and category `sonarr`.

**Prowlarr** (http://QNAP210-79:9696). Settings → Apps → **+** → Radarr:

- Prowlarr Server: `http://gluetun:9696`
- Radarr Server: **`http://172.30.0.11:7878`** (an address, not a name:
  inside the VPN Prowlarr can't look up "radarr")
- API Key: from Radarr's Settings → General

Repeat for Sonarr with `http://172.30.0.12:8989`. Then add indexers under
Indexers → **+**; Prowlarr pushes them into both apps. Sites UK ISPs
block now work, because Prowlarr reaches them through the VPN.

**Plex.** Point the libraries at the same folders if they aren't already.

## If the VPN drops

qBittorrent and Prowlarr just stop (no traffic leaves outside the tunnel).
gluetun reconnects on its own. If it was restarted or recreated, restart
the two that ride on it, since they hold on to its old network:

```sh
docker restart qbittorrent prowlarr
```

## The one rule that matters

Everything is mounted as a single `/data`, so a finished download is
**hardlinked** into the library: instant, no second copy, and the torrent
keeps seeding. Two separate volumes would make every import a slow full
copy that doubles disk use.

## Quality preferences

This is where "h265 not h264", "no Dolby Vision", "under 5GB/hour" and a
preferred release group live, not in the dashboard:

- Settings → Profiles → **Quality Profiles**: which resolutions are
  acceptable, in what order.
- Settings → **Custom Formats**: scored rules. Positive for x265,
  negative for DV, positive for a release group you trust. Radarr picks
  the highest total score.
- Each quality has a **size limit in MB per minute**, which is where a
  per-hour ceiling goes.

Make a second profile for anything with different needs (weekly sport,
say, where small and fast beats pristine); the dashboard's download
route sends a profile name, so it can ask for that one by name.

## Checking it works end to end

In Radarr: Movies → **+** → search a film you don't have → Add. Watch
Activity → Queue. When it finishes, the file should appear under
`/share/Media/Video/Movies` and Plex should pick it up on its next scan.

The home agent reaches Radarr and Sonarr on `localhost:7878`/`8989` as
before; nothing changes there.

## Not covered by these

- **Books**: Readarr is no longer maintained; keep using the Media tab's
  buy and search routes.
- **Music**: add Lidarr the same way if you want it automated.
- **A specific release group for something not in a catalogue** (your F1
  example): that's Autobrr's job, matching announces by pattern, rather
  than Sonarr's.
