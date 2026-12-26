# Own Midnight Preprod endpoints: the node box

Blockfrost, our Preprod indexer and node, is shutting down; Midnight no longer hosts Preprod. This box replaces it for
the hot side: a Midnight node (archive) and the Midnight indexer, with the Cardano Preprod node and db-sync the Midnight
node needs. Nothing here touches the cold machine.

**Built 2026-12-16 on `tela`** (`192.168.42.110`, also named `docker`), **with Docker**: see "As built" below.
Steps 1-5 are the docs' native way, written first (2026-12-15) and not used; they stay as the reference for each
piece's settings. Not yet compared with Blockfrost or used by the hot side (still syncing, 2026-12-16).

**Where each piece comes from.** Every download is the project's own: GitHub releases of IntersectMBO (Cardano node,
db-sync), Input Output (Mithril) and midnightntwrk (Midnight node), PostgreSQL's own apt repository, and Docker Hub for
the indexer. Check each one as the steps say: a checksum file from the release, a signed apt repository, or an image
pinned by digest. A checksum from the same release page catches a damaged or swapped download, not a compromised
release.

| Piece | Source | Check |
|---|---|---|
| cardano-node 11.0.1 | `github.com/IntersectMBO/cardano-node/releases` | `cardano-node-11.0.1-sha256sums.txt` |
| Mithril client 2650.0 | `github.com/input-output-hk/mithril/releases` | `CHECKSUM.asc` (signed) |
| Mithril Preprod snapshot | `aggregator.release-preprod.api.mithril.network` | verified by the client against Mithril's genesis key |
| PostgreSQL 17 | `apt.postgresql.org` (PGDG) | apt signature, key `ACCC4CF8` |
| cardano-db-sync 13.7.1.0 | `github.com/IntersectMBO/cardano-db-sync/releases` | **no checksum file**: GitHub's HTTPS only; or its image, pinned below |
| db-sync config | `book.world.dev.cardano.org/environments/preprod/` | none: a small JSON, read it |
| midnight-node 2.1.300 | `github.com/midnightntwrk/midnight-node/releases` | `SHA256SUMS` |
| indexer 4.4.101 | Docker Hub `midnightntwrk/indexer-standalone` | digest `sha256:40932f15…92372d7` |
| Docker | Docker's apt repository (`download.docker.com`) or the distribution's `docker.io` with the compose plugin | apt signature |

Sources, read 2026-12-15: Midnight's [Cardano node](https://docs.midnight.network/nodes/cardano-node.md),
[db-sync](https://docs.midnight.network/nodes/cardano-db-sync.md), [full node](https://docs.midnight.network/nodes/full-node),
[RPC node](https://docs.midnight.network/nodes/rpc-node.md), [indexer](https://docs.midnight.network/nodes/run-an-indexer.md)
and [support matrix](https://docs.midnight.network/relnotes/support-matrix.md) pages, and the
[node 2.1.300 release](https://github.com/midnightntwrk/midnight-node/releases/tag/node-2.1.300). Lines marked
**(ours)** are not from those pages: they fill a gap the docs leave, and are untested.

## Versions

| Part | Version | Why this one |
|---|---|---|
| cardano-node (Preprod) | 11.0.1 | Midnight's docs pair db-sync 13.7.1.0 with it. The owner's other box runs 11.1.2; no doc says db-sync 13.7.1.0 supports it, so this box runs its own 11.0.1 |
| cardano-db-sync | 13.7.1.0 | as above |
| PostgreSQL | 17 | the db-sync page |
| midnight-node | **2.1.300** | the support matrix; its runtime (spec 2001300) is enacted on Preprod since block 3,762,640, and a 2.1.101 node stops importing there. The full-node page still names 2.1.101: out of date |
| midnight-indexer | 4.4.101 (`midnightntwrk/indexer-standalone`) | the support matrix |

The 3.0 node pre-releases (alpha, beta) are a separate line, presumably for ledger 10: not for this box.

On `tela`, db-sync 13.7.1.0 runs against the owner's own cardano-node **11.1.2** (not 11.0.1) and reached the tip
on 2026-12-16 with no errors seen: one data point, not a support statement.

## As built: `tela` with Docker (2026-12-16)

The hot machine is `192.168.42.30`. Its `docker` CLI uses the context `docker_tela` (`ssh://docker`), so **every
`docker` command typed on the hot machine runs on tela**; the hot machine has no Docker daemon of its own.

The node, Postgres, db-sync and Ogmios come from Midnight's compose project in `~/midnight-node-docker` on tela
(`compose.yml`, `compose-partner-chains.yml` and the owner's `compose-local.yml`, network
`midnight-node-docker_default`). The indexer and the proof server were started by hand with `docker run`.

| Container | Image | Published on tela | Notes |
|---|---|---|---|
| cardano node | none (native) | 3001 | The owner's host cardano-node 11.1.2, Preprod config and socket in `/ada/preprod`. The compose services `cardano-node` and `ogmios` are `alpine` placeholders (`sleep infinity`) |
| `db-sync-postgres` | `postgres:17` | not published | TLS on (`--ssl=on`, self-signed cert in `./certs`); user **`midnight`**, database `cexplorer` |
| `cardano-db-sync` | `ghcr.io/intersectmbo/cardano-db-sync:13.7.1.0` | none | reads the host socket `/ada/preprod/db/node.socket` |
| `cardano-ogmios` | `cardanosolutions/ogmios:latest` | 1337 | `--host 0.0.0.0`; **pin a tagged release** (it reports a nightly build) |
| `midnight-node` | `midnightntwrk/midnight-node:2.1.300` | 9944, 9615, 30333 | `--state-pruning archive --blocks-pruning archive`; `APPEND_ARGS` adds `--rpc-external --rpc-cors all --prometheus-external`. Connects to `postgres:5432/cexplorer?sslmode=require` |
| `midnight-indexer` | `midnightntwrk/indexer-standalone:4.4.101` | `192.168.42.110:8088` | see below |
| `proof-server` | `midnightntwrk/proof-server:9.0.2` | `192.168.42.110:6300` | see below |
| `portainer` | `portainer/portainer-ce:latest` | 9443 | management UI; holds the Docker socket |

Image digests pulled (2026-12-16): node `sha256:7d9c59e6…56803aad`, indexer `sha256:119f35db…bd54499d` (the
multi-arch index; its amd64 image is step 5's `40932f15…92372d7`, the same build), proof server
`sha256:787ef99d…bda63dc64`, db-sync `sha256:b84a0b8b…ad915af9` (as step 3), postgres `sha256:97fb5337…9a455af1a9`.
`docker image inspect <image> --format '{{.RepoDigests}}'` shows them in full.

**The indexer.** It must be on the node's network and be told where the node is: its built-in config
(`/opt/indexer-standalone/config.yaml`) points `node` and `spo_node` at `ws://localhost:9944`, which inside its own
container is itself. Started that way (default `bridge` network, no URL, restart policy `no`) it retried for about five
minutes, exited, and stayed down. As run now:
```
docker rm midnight-indexer
export APP__INFRA__SECRET=$(openssl rand -hex 32)
docker run -d --name midnight-indexer --restart unless-stopped \
  --network midnight-node-docker_default \
  -p 192.168.42.110:8088:8088 \
  -v indexer-data:/data \
  -e APP__APPLICATION__NETWORK_ID=preprod \
  -e APP__INFRA__NODE__URL=ws://midnight-node:9944 \
  -e APP__INFRA__SPO_NODE__URL=ws://midnight-node:9944 \
  -e APP__INFRA__SPO_NODE__BLOCKFROST_ID=dummy-not-using-spo \
  -e APP__INFRA__SECRET \
  midnightntwrk/indexer-standalone:4.4.101
unset APP__INFRA__SECRET
```
The secret only encrypts what the indexer stores; a new random one is fine while its database is empty. The image's
config accepts a placeholder Blockfrost ID when the stake-pool features are not used, so the indexer does not depend on
Blockfrost.

**The proof server.** It receives the sponsor's DUST secret key in every proof request, so it is reachable from the
hot machine only (firewall, step 6), and those requests cross the LAN unencrypted (the owner's choice, 2026-12-16,
over running it on the hot machine at `127.0.0.1`):
```
docker run -d --name proof-server --restart unless-stopped \
  -p 192.168.42.110:6300:6300 midnightntwrk/proof-server:9.0.2
curl -s http://192.168.42.110:6300/version          # 9.0.2
```
`-p 127.0.0.1:6300:6300` publishes it to tela itself only; a `docker restart` keeps the old mapping, so changing it
means `docker rm -f` and a new `docker run`. Its log ends with `listening on: 0.0.0.0:6300` once its parameters are
loaded (it fetches them from `srs.midnight.network` and verifies them).

**Progress seen.** db-sync was at about 34 % on 2026-12-15 and at the tip by 16:56 UTC on 2026-12-16. The Midnight
node was then at block 946,235 of 3,868,337, about 24 blocks a second: roughly 34 hours to go if that rate holds.

## New box: Preprod with `node-box/preprod/compose.yml` (written 2026-12-16, not yet run)

Tela's replacement runs everything in one compose project, `midnight-preprod`, from `node-box/preprod/`:
Cardano node 11.0.1, Postgres 17 (TLS), db-sync 13.7.1.0, Ogmios v7.0.0 (built against node 11.0.1), Midnight node
2.1.300 (archive), indexer 4.4.101 and proof server 9.0.2, every image pinned by digest. It differs from tela on
purpose: the Cardano node runs in the project too (the image's own Preprod config, shared with db-sync and Ogmios),
the indexer is a compose service on the node's network with its node URL set, and nothing is started by hand.

**Host ports: Preprod's own, so a mainnet project can use the standard ones later.**

| Service | Preprod (this file) | Mainnet (later) | Published on |
|---|---|---|---|
| Midnight node RPC | 9945 | 9944 | `BOX_IP` |
| Indexer | 8089 | 8088 | `BOX_IP` |
| Proof server | 6301 | 6300 | `BOX_IP` |
| Ogmios | 1338 | 1337 | `BOX_IP` |
| Midnight p2p | 30334 | 30333 | all addresses |
| Midnight metrics | 9616 | 9615 | `127.0.0.1` |
| Postgres, Cardano p2p | not published | not published | |

**Before the first pull** (once per box): Docker from Docker's apt repository with the compose plugin, its data on
the NVMe and log limits (`/etc/docker/daemon.json`, then `sudo systemctl restart docker`):
```json
{ "data-root": "/<nvme mount>/docker",
  "log-driver": "json-file", "log-opts": { "max-size": "50m", "max-file": "3" } }
```

**Set up** (on the box, in a folder holding `compose.yml` and `.env.example` from `node-box/preprod/`):
```
cd ~/midnight-preprod
cp .env.example .env && chmod 600 .env
sed -i "s/^BOX_IP=.*/BOX_IP=<the box's LAN address>/" .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 16)/; s/^NODE_KEY=.*/NODE_KEY=$(openssl rand -hex 32)/; s/^INDEXER_SECRET=.*/INDEXER_SECRET=$(openssl rand -hex 32)/" .env

# Postgres TLS: a self-signed certificate; its key must belong to the container's postgres user (uid 999)
mkdir certs
openssl req -new -x509 -days 3650 -nodes -subj "/CN=postgres" -keyout certs/server.key -out certs/server.crt
sudo chown 999:999 certs/server.key && sudo chmod 600 certs/server.key

# The node's own Preprod config, for db-sync and Ogmios
mkdir cardano-config
docker run --rm --entrypoint sh -v "$PWD/cardano-config:/out" \
  ghcr.io/intersectmbo/cardano-node:11.0.1@sha256:007da778998d0bdb043fb834c62b9da1c95e33610f31f6f9cccab29a945e2b99 \
  -c 'cp -L /opt/cardano/config/preprod/* /out/'
ls cardano-config            # config.json, db-sync-config.json, topology.json, the four *-genesis.json, ...

docker compose config --quiet && docker compose up -d
docker compose ps
```

**Cardano node from a Mithril snapshot** (optional, before the first `up`; saves the node about a day). Mithril
publishes no client image for release 2650.0, so this uses the release's own binary, checked as in step 1. The
Preprod snapshot was about 22 GB unpacked on 2026-12-16 (epoch 331).
```
cd ~/midnight-preprod && mkdir -p mithril && cd mithril
M=2650.0
curl -L -O https://github.com/input-output-hk/mithril/releases/download/$M/mithril-$M-linux-x64.tar.gz
curl -L -O https://github.com/input-output-hk/mithril/releases/download/$M/CHECKSUM.asc
grep "mithril-$M-linux-x64.tar.gz" CHECKSUM.asc | sha256sum -c -      # OK
tar -xzf mithril-$M-linux-x64.tar.gz mithril-client && chmod +x mithril-client
export CARDANO_NETWORK=preprod
export AGGREGATOR_ENDPOINT=https://aggregator.release-preprod.api.mithril.network/aggregator
export GENESIS_VERIFICATION_KEY=$(curl -fsSL https://raw.githubusercontent.com/input-output-hk/mithril/main/mithril-infra/configuration/release-preprod/genesis.vkey)
export ANCILLARY_VERIFICATION_KEY=$(curl -fsSL https://raw.githubusercontent.com/input-output-hk/mithril/main/mithril-infra/configuration/release-preprod/ancillary.vkey)
./mithril-client cardano-db download --include-ancillary --download-dir . latest
rm -rf db/ledger                          # the 11.1.3 ledger state: 11.0.1 rebuilds its own from the chain files
cd ~/midnight-preprod
docker compose create                     # makes the volumes, starts nothing
docker run --rm -v "$HOME/midnight-preprod/mithril/db:/src:ro" -v midnight-preprod_cardano-db:/data alpine sh -c 'cp -a /src /data/db'
docker run --rm -v midnight-preprod_cardano-db:/data alpine du -sh /data/db      # about 20G, not 4.0K
docker compose up -d cardano-node postgres cardano-db-sync ogmios proof-server   # the Midnight node after its data
docker compose logs -f cardano-node       # replaying the ledger from the snapshot's blocks, not syncing from genesis
rm -rf ~/midnight-preprod/mithril         # once the node runs
```
The snapshot's nodes ran 11.1.3 (the client says so, and offers a `snapshot-converter` for 11.1.3: not for this
project); this project runs 11.0.1, which Midnight pairs with db-sync 13.7.1.0 and Ogmios v7.0.0. The chain files
(`immutable/`) are the same for any version; the ledger state (`ledger/`) is left out and 11.0.1 rebuilds it from the
blocks. On magenta2 (2026-12-16) the node was at 100% about an hour after `up`. Give the copy a full path: `$PWD` is
wherever the shell stands, and a missing source folder is created empty by Docker and copied as such. db-sync has no
such shortcut: it reads the chain from genesis through the node (about a day on tela), and the
Midnight node waits for it.
`NODE_KEY` is the node's peer-to-peer identity, not a wallet key; a fresh one per box, so two boxes never share one.
The secrets stay in `.env` (mode 600) and in the containers' environment: nothing a hot-side user should see.

**First checks** (on the box; the hot machine uses `BOX_IP` instead of `127.0.0.1` once the firewall allows it):
```
docker compose logs --tail 20 cardano-node cardano-db-sync midnight-node indexer
docker compose exec cardano-node cardano-cli query tip --testnet-magic 1 --socket-path /ipc/node.socket
docker compose exec postgres psql -U midnight -d cexplorer -At -c "select block_no, time from block order by id desc limit 1;"
curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"system_syncState","params":[]}' http://<BOX_IP>:9945
curl -s -w ' [%{http_code}]\n' http://<BOX_IP>:8089/ready
curl -s http://<BOX_IP>:6301/version            # 9.0.2
curl -s http://<BOX_IP>:1338/health
```
- The Midnight node waits at block 0 until db-sync is near the tip, then climbs; the indexer follows it (`/ready`
  answers 503 until both are caught up).
- If the node's log complains about TLS or the connection string, check `sslmode=require` reaches Postgres:
  `docker compose exec postgres psql -U midnight -d cexplorer -c 'SHOW ssl;'` must say `on`.

**The indexer's catch-up is slow** (magenta2, 2026-12-20/21). Its height is
`curl -s -H 'content-type: application/json' -d '{"query":"{ block { height } }"}' http://<BOX_IP>:8089/api/v4/graphql`.
From 2026-12-17 it reached 1.67 million of 3.92 million blocks in four days, then about 1.6 blocks/s (135,000
blocks in a day), so weeks to the tip. Two things take turns, neither of them the disk or memory:
- **The indexer's garbage collection.** While catching up it collects every 500 blocks (`gc_catch_up_interval`), for
  up to `gc_bound` per block (default 200 ms, so up to 100 s), and indexing waits: its height froze at every
  …499 and …999 for 1.5-3 minutes. The compose file now sets `APP__APPLICATION__GC_BOUND: "20ms"` (2026-12-21); the
  indexer resumed from its height after `docker compose up -d indexer`, and the next ten minutes showed no such
  pause. `ledger-db.sqlite` grows faster meanwhile; watch the `indexer-data` volume.
- **The Midnight node.** In long stretches the node uses 6-7 cores for each block the indexer asks for, and the
  indexer waits (0.2 blocks/s there, about 9 blocks/s outside them); after the gc change it was most of the time.
  The box has 4 cores (8 threads), so that is nearly all of it. The Preprod compose file ran the node with
  `--trie-cache-size 0` (no cache of chain state); it gives 1 GiB since 2026-12-22 (the node reads `APPEND_ARGS`
  itself: the `trie_cache_*` metrics on 127.0.0.1:9616 appear only with a cache). The first ten minutes showed the
  same stretches (the node's memory grew only from 0.9 to 1.3 GB): the node seems to compute, not wait on reads.
  Compare blocks per hour over hours before deciding; the mainnet file still says 0.
- Since the gc change the indexer did about 3.1 blocks/s over three hours (1,807,563 to 1,840,423), twice the day
  before.
- With the trie cache as well: about 3.4 blocks/s over 41.5 hours (1,843,542 on 2026-12-22 00:40 UTC to 2,349,437
  on 2026-12-23 18:20 UTC), within the variation between stretches of blocks, so not credited to the cache. The node
  was then at 3,962,137 and grows about 0.17 blocks/s: at that rate the indexer reaches the tip around 2026-12-29,
  a day before Blockfrost's Preprod closes. No restarts or errors; its volume grew from 21.4 to 39.5 GB with the
  shorter gc.

**Firewall.** Step 6's `DOCKER-USER` rule with this project's ports:
`--dports 6301,8089,1338,9945`. With the mainnet project beside it, one line carries both sets (mainnet, step 4).

**Starting from tela's data instead of genesis** (saves the Midnight node's day and a half): once tela's Midnight
node is at the tip (or as far as it got), copy its data volume into this project's before the Midnight node first
starts here. On the new box, `docker compose create` makes the project's volumes without starting anything; then on
tela (where `<newbox>` is the new box's SSH name):
```
docker stop midnight-indexer midnight-node
docker run --rm -v midnight-node-docker_midnight-data-testnet:/v:ro alpine tar -C /v -cf - . \
  | ssh <newbox> 'docker run --rm -i -v midnight-preprod_midnight-data:/v alpine tar -C /v -xf -'
```
then `docker compose up -d` on the new box. The indexer starts fresh (slowly: see "The indexer's catch-up is slow" above). Tela's Cardano
database (node 11.1.2) and db-sync's Postgres are tied to that node version: start those from scratch here (db-sync
took about a day on tela), or the Cardano node from a Mithril snapshot (step 1).

## New box: mainnet with `node-box/mainnet/compose.yml` (written 2026-12-18; started 2026-12-23)

**2026-12-23:** with Demeter serving Midnight Preprod (README, T74), the owner stopped the Preprod project on magenta2
(`docker compose stop` in `~/midnight-preprod`: containers and volumes kept, its indexer at 2,353,250; `docker compose
start` resumes it) and started step 1 below: the mainnet Cardano node replaying the Mithril chain. Before step 3, give
this indexer the Preprod file's `APP__APPLICATION__GC_BOUND` ("The indexer's catch-up is slow").

Beside the Preprod project on magenta2, to have mainnet endpoints when Blockfrost stops (2026-12-30). The same pinned
images as Preprod: Midnight's docs pair mainnet with cardano-node 11.0.1 and db-sync 13.7.1.0, and its support matrix
names node 2.1.300 and indexer 4.4.101 for mainnet (the full-node page still says 2.1.101; the matrix says a 2.1.101
node stops at the runtime 2001300 block). The Midnight preset `mainnet` is in the image (`res/cfg/mainnet.toml`), and
its chain spec carries the four mainnet bootnodes, so no `BOOTNODES` is set. Ports: the standard ones (table above).

**The order is the point.** The Midnight node checks every block against db-sync's data and must wait until db-sync is
at the tip (Midnight's docs), and the indexer follows the node. So: the Cardano node from Mithril, db-sync from IOG's
snapshot, then the Midnight node from genesis, then the indexer. Two downloads make the first two take hours instead
of weeks; neither needs RAM, so they can run while Preprod syncs.

**Not the 13.7 snapshot.** IOG's only mainnet "schema 13.7" snapshot (block 14,120,216, 2026-10-26) was written by a
newer db-sync than 13.7.1.0: its `schema_version` is at stage two 51, and from migration 49 (db-sync 13.7.2.x) `epoch`
is a view over `epoch_finalized` and `epoch_current`. 13.7.1.0 restores it without complaint, runs no migration,
syncs to the next epoch boundary and then loops on `cannot update view "epoch"` (magenta2, 2026-12-24: 199 restarts
at block 14,162,972). db-sync 13.7.1.0 is documented as compatible with 13.6 snapshots and migrates them itself; the
newest is eight months older, so db-sync catches up for days instead of hours:

| Download | Size | Checked by |
|---|---|---|
| db-sync snapshot, schema 13.6, block 13,334,131 (2026-04-24), from `update-cardano-mainnet.iohk.io/cardano-db-sync/13.6/` | 78 GB | its `.sha256sum` |
| Mithril mainnet chain (epoch 674 on 2026-12-18), Mithril client 2650.0 | 239 GB unpacked | the client, against Mithril's mainnet genesis key |

The download script on magenta2 is `~/midnight-mainnet/download.sh` (run in `screen -S mainnet-dl`, log
`~/midnight-mainnet/download.log`); it writes `~/midnight-mainnet/downloads/` and `~/midnight-mainnet/mithril/`.

**RAM (ours, not measured yet).** Midnight's docs give 32 GB for a mainnet cardano-node alone and large Postgres
settings for a mainnet box of its own. Beside Preprod (about 35 GB while it syncs) on 64 GB, expect the Cardano node
plus db-sync with its ledger state to fit only just, and the Midnight node and indexer not to fit beside a full
Preprod until Preprod's indexer has caught up. Watch `free -g` and `/proc/pressure/memory` at each step.

**Set up** (on the box; `compose.yml`, `.env.example` and `.gitignore` from `node-box/mainnet/` in `~/midnight-mainnet`):
```
cd ~/midnight-mainnet
cp .env.example .env && chmod 600 .env
sed -i "s/^BOX_IP=.*/BOX_IP=<the box's LAN address>/" .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 16)/; s/^NODE_KEY=.*/NODE_KEY=$(openssl rand -hex 32)/; s/^INDEXER_SECRET=.*/INDEXER_SECRET=$(openssl rand -hex 32)/" .env

mkdir certs        # Postgres TLS, as for Preprod
openssl req -new -x509 -days 3650 -nodes -subj "/CN=postgres" -keyout certs/server.key -out certs/server.crt
sudo chown 999:999 certs/server.key && sudo chmod 600 certs/server.key

mkdir cardano-config   # the node image's own mainnet config, for db-sync and Ogmios
docker run --rm --entrypoint sh -v "$PWD/cardano-config:/out" \
  ghcr.io/intersectmbo/cardano-node:11.0.1@sha256:007da778998d0bdb043fb834c62b9da1c95e33610f31f6f9cccab29a945e2b99 \
  -c 'cp -L /opt/cardano/config/mainnet/* /out/'
ls cardano-config
docker compose config --quiet
```

**1. Cardano node from the Mithril download** (when the RAM is in: the replay is the heavy part).
```
cd ~/midnight-mainnet
ls mithril/db                              # immutable/, volatile/, ledger/, ...
rm -rf mithril/db/ledger                   # made by node 11.2.4: 11.0.1 rebuilds its own from the chain
mkdir -p cardano-db && mv mithril/db cardano-db/db      # same disk: instant, no second copy
docker compose up -d cardano-node
docker compose logs -f cardano-node        # replaying eight years of chain: many hours; the socket appears after it
```

**2. db-sync from the snapshot** (once the node has its socket):
```
mkdir -p snapshots && mv downloads/db-sync-snapshot-schema-13.6-block-13334131-x86_64.tgz snapshots/
sed -i "s|^RESTORE_SNAPSHOT=.*|RESTORE_SNAPSHOT=/snapshots/db-sync-snapshot-schema-13.6-block-13334131-x86_64.tgz|" .env
grep -q '^DBSYNC_PASSWORD=' .env || echo "DBSYNC_PASSWORD=$(openssl rand -hex 16)" >> .env
docker compose up -d postgres
# db-sync's own role, owner of cexplorer (the password from .env, never shown):
P=$(grep '^DBSYNC_PASSWORD=' .env | cut -d= -f2-)
echo "CREATE ROLE dbsync LOGIN CREATEDB PASSWORD :'pw';" | docker compose exec -T postgres psql -U midnight -d cexplorer -v pw="$P" -q
echo "ALTER DATABASE cexplorer OWNER TO dbsync;" | docker compose exec -T postgres psql -U midnight -d cexplorer -q
docker compose up -d cardano-db-sync ogmios proof-server
docker compose logs -f cardano-db-sync     # the restore (hours), migrations 13.6 -> 13.7, then it catches up from block 13,334,131
sed -i "s|^RESTORE_SNAPSHOT=.*|RESTORE_SNAPSHOT=|" .env     # once it syncs: the image deleted the file
```
The restore first runs `DROP OWNED BY CURRENT_USER`, which Postgres refuses for `midnight`, the role it was set up
with (it owns system objects): on 2026-12-24 db-sync looped on "cannot drop objects owned by role midnight because they
are required by the database system". Hence db-sync's own role `dbsync` (the compose file since then); `pg_restore
--no-owner` makes it the owner of every table, and the Midnight node reads as `midnight`, a superuser. The image
unpacks the snapshot into the container's `/tmp` (the 13.7 one, 82 GB, in about two minutes on magenta2) before
`pg_restore`. The restore drops and refills the database, and the restored database is several times the download
(526 GB from the 13.7 one). Its "done" marker is named after the snapshot file, so a snapshot with another name is
restored even into a database that had one. Leaving `RESTORE_SNAPSHOT` set is harmless while the same container runs,
but a recreated one would try again and fail. A second restore also needs an empty ledger state folder: the image
removes only `*.lstate`, not the per-slot folders db-sync 13.7 writes, and stops with "Ledger state directory
(/var/lib/cexplorer) is not empty" (2026-12-24). With db-sync stopped:
```
docker run --rm -v midnight-mainnet_db-sync-data:/v alpine sh -c 'ls -la /v/cexplorer && rm -rf /v/cexplorer/*'
```

**3. Midnight node, then the indexer**, once db-sync is at the tip
(`psql … -c "select max(block_no), max(time) from block;"` against the newest block on an explorer).

First its indexes on db-sync's tables, built ahead (`node-indexes.sh` and `node-indexes.sql` from `node-box/mainnet/`). The node creates
them itself at startup, but without `CONCURRENTLY`: on 2026-12-25 its hash index on `tx_out(address)` (368 million
rows) ran for three hours, slowed to about 900 rows/s at 42%, and held db-sync's `INSERT INTO tx_out` the whole time,
so db-sync stood still. Built concurrently under the same names, db-sync keeps writing, and the node's `IF NOT EXISTS`
finds them. On magenta2 (2026-12-25) the four B-trees took 19 minutes together and the hash index 6 h 34 min, with
db-sync at the tip throughout. A failed concurrent build leaves an invalid index that the node would then skip: the
script stops at the first error and lists invalid ones (drop and rebuild any). The list is from the node binary
(`grep -a 'CREATE INDEX'`); re-check it for a new node version.
```
nohup ./node-indexes.sh > node-indexes.log 2>&1 < /dev/null &     # node-indexes.sql through psql, then lists invalid indexes
tail node-indexes.log
docker compose exec -T postgres psql -U midnight -d cexplorer -c "select index_relid::regclass, phase, blocks_done, blocks_total, tuples_done, tuples_total from pg_stat_progress_create_index;"
```
Once the log ends with no invalid index:
```
docker compose up -d midnight-node
docker compose logs -f midnight-node       # importing from genesis; "Verification failed for block": db-sync not caught up
docker compose up -d indexer
```

**4. Firewall:** add 9944, 8088, 6300 and 1337 to the DOCKER-USER rule beside Preprod's (step 6): one line in
`/etc/ufw/after.rules` for both projects, then `sudo ufw reload`:
```
-A DOCKER-USER -i enp89s0 -p tcp -m multiport --dports 9945,8089,6301,1338,9944,8088,6300,1337 ! -s 192.168.42.30 -j DROP
```
`sudo iptables -L DOCKER-USER -n -v --line-numbers` should then show one DROP line with all eight ports. ufw's own
rules do not help here: magenta2's `ALLOW IN from 192.168.42.0/24` lets the whole LAN in, and Docker's ports skip
them anyway. Done on magenta2 on 2026-12-26: from the hot machine the RPC, indexer, proof server and Ogmios answer;
from another LAN machine `curl -m 5 http://192.168.42.252:6300/version` timed out. Midnight p2p (30333) stays open
to all, as peers need.

## Hardware and system

- 8 cores, 32 GB RAM, 1-2 TB NVMe with good random I/O, wired network, always on.
  The docs give numbers only for the Cardano Preprod node (16 GB RAM, 4 cores, 40 GB NVMe, 30,000 IOPS); none for
  db-sync, the Midnight node or the indexer. An archive Midnight node is larger than a pruned one. The disk headroom
  is also for a ledger 10 re-index, which last time (ledger 9) meant building the index again from genesis.
- Ubuntu 24.04+ or Debian 13+ (GLIBC 2.39 or newer: `ldd --version`).
- A user `midnight` (every path below assumes `/home/midnight`):
  ```
  sudo adduser midnight
  sudo usermod -aG sudo midnight
  su - midnight
  ```
- `~/.local/bin` on the PATH (**ours**): `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc`

## 1. Cardano Preprod node 11.0.1

**Install** (downloaded once and checked before unpacking, **ours**; the docs pipe `curl` into `tar`):
```
VERSION="11.0.1"
ARCH="linux-amd64"
BASE="https://github.com/IntersectMBO/cardano-node/releases/download/${VERSION}"
mkdir -p ~/tmp ~/.local/bin ~/.local/share && cd ~/tmp
curl -L -O "$BASE/cardano-node-${VERSION}-${ARCH}.tar.gz"
curl -L -O "$BASE/cardano-node-${VERSION}-sha256sums.txt"
sha256sum -c --ignore-missing cardano-node-${VERSION}-sha256sums.txt      # cardano-node-11.0.1-linux-amd64.tar.gz: OK
tar -xzf cardano-node-${VERSION}-${ARCH}.tar.gz -C ~/.local/bin --strip-components=2 ./bin
tar -xzf cardano-node-${VERSION}-${ARCH}.tar.gz -C ~/.local/share --strip-components=1 ./share
chmod +x ~/.local/bin/cardano-*
cardano-node --version            # cardano-node 11.0.1 - linux-x86_64 - ghc-9.6
ls ~/.local/share/preprod         # config.json, topology.json, ...
```

**Fast start with a Mithril snapshot** (minutes instead of days). Only the client is needed. The docs install it with
a script from Mithril's `main` branch and its "unstable" build; this takes the stable release 2650.0 (2026-12-10)
instead, checked against its signed checksum file (**ours**):
```
mkdir -p ~/tmp/mithril && cd ~/tmp/mithril
M=2650.0
curl -L -O https://github.com/input-output-hk/mithril/releases/download/$M/mithril-$M-linux-x64.tar.gz
curl -L -O https://github.com/input-output-hk/mithril/releases/download/$M/CHECKSUM.asc
grep "mithril-$M-linux-x64.tar.gz" CHECKSUM.asc | sha256sum -c -      # OK
tar -tzf mithril-$M-linux-x64.tar.gz | head                          # where mithril-client sits in it
tar -xzf mithril-$M-linux-x64.tar.gz && chmod +x mithril-client && ./mithril-client --version
export CARDANO_NETWORK=preprod
export AGGREGATOR_ENDPOINT=https://aggregator.release-preprod.api.mithril.network/aggregator
export GENESIS_VERIFICATION_KEY=$(wget -q -O - https://raw.githubusercontent.com/input-output-hk/mithril/main/mithril-infra/configuration/release-preprod/genesis.vkey)
export ANCILLARY_VERIFICATION_KEY=$(wget -q -O - https://raw.githubusercontent.com/input-output-hk/mithril/main/mithril-infra/configuration/release-preprod/ancillary.vkey)
export SNAPSHOT_DIGEST=latest
./mithril-client cardano-db snapshot show $SNAPSHOT_DIGEST
./mithril-client cardano-db download --include-ancillary $SNAPSHOT_DIGEST
mkdir -p ~/cardano-data && mv ~/tmp/mithril/db ~/cardano-data/
```
`CHECKSUM.asc` is also signed: `gpg --verify CHECKSUM.asc` checks it once Mithril's release key (named in its
releases' notes) is imported. If `grep … | sha256sum -c -` finds no line, read the file: its format is what counts.

**Run it as a service**, `/etc/systemd/system/cardano-node.service`:
```
[Unit]
Description=Cardano Preprod node
Wants=network-online.target
After=network-online.target

[Service]
User=midnight
Type=simple
WorkingDirectory=/home/midnight/cardano-data
ExecStart=/home/midnight/.local/bin/cardano-node run \
  --topology /home/midnight/.local/share/preprod/topology.json \
  --database-path /home/midnight/cardano-data/db \
  --socket-path /home/midnight/cardano-data/db/node.socket \
  --host-addr 0.0.0.0 --port 3001 \
  --config /home/midnight/.local/share/preprod/config.json
KillSignal=SIGINT
Restart=always
RestartSec=5
LimitNOFILE=32768

[Install]
WantedBy=multi-user.target
```
```
sudo systemctl daemon-reload && sudo systemctl enable --now cardano-node
journalctl -fu cardano-node
export CARDANO_NODE_SOCKET_PATH="$HOME/cardano-data/db/node.socket"
cardano-cli query tip --testnet-magic 1      # "syncProgress": "100.00" when caught up
```

## 2. PostgreSQL 17

```
sudo apt install curl ca-certificates -y
sudo install -d /usr/share/postgresql-common/pgdg
sudo curl -s -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc --fail https://www.postgresql.org/media/keys/ACCC4CF8.asc
sudo sh -c 'echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list'
sudo apt update && sudo apt -y install postgresql-17 postgresql-server-dev-17
```

**The database and its user.** Pick a new password for this box only (it is no wallet secret, but keep it off the hot
machine and out of any repo):
```
sudo -i -u postgres psql
  CREATE USER midnight WITH PASSWORD '<password>';
  ALTER ROLE midnight WITH SUPERUSER CREATEDB;
  CREATE DATABASE cexplorer;
  \q
read -rs POSTGRES_PASSWORD
printf '/var/run/postgresql:5432:cexplorer:midnight:%s\nlocalhost:5432:cexplorer:midnight:%s\n' "$POSTGRES_PASSWORD" "$POSTGRES_PASSWORD" > ~/.pgpass
chmod 600 ~/.pgpass
psql -h /var/run/postgresql -U midnight -d cexplorer -c "SELECT current_user, now();"
```
(The `localhost` line is **ours**: the Midnight node connects over TCP, see step 4.)

**Tuning**, in `/etc/postgresql/17/main/postgresql.conf`. The docs' example (`shared_buffers = 16GB`,
`effective_cache_size = 48GB`, `maintenance_work_mem = 4GB`, `max_parallel_maintenance_workers = 4`) is for mainnet on
a large host. For Preprod on 32 GB (**ours**): `shared_buffers = 8GB`, `effective_cache_size = 20GB`,
`maintenance_work_mem = 2GB`, `max_parallel_maintenance_workers = 4`. Then `sudo systemctl restart postgresql`.

**TLS.** Node 2.x reaches db-sync's database "over TLS only"; the docs give no steps. On Debian and Ubuntu the
PostgreSQL packages usually turn TLS on already, with the system's self-signed certificate (**ours**, check it):
```
psql "host=localhost dbname=cexplorer user=midnight sslmode=require" -c "SHOW ssl;"     # on
```
If it says `off`: set `ssl = on` with `ssl_cert_file` and `ssl_key_file` in `postgresql.conf` (for example the
`ssl-cert` package's `/etc/ssl/certs/ssl-cert-snakeoil.pem` and `/etc/ssl/private/ssl-cert-snakeoil.key`), restart, and
check again. Whether the node accepts a self-signed certificate is not documented: step 4's log tells.

## 3. Cardano db-sync 13.7.1.0

The release has **no checksum file**: this download rests on GitHub's HTTPS alone. Write down its SHA-256
(`sha256sum cardano-db-sync-13.7.1.0-linux.tar.gz`) so a later download can be compared. The release also links an
official image, `ghcr.io/intersectmbo/cardano-db-sync:13.7.1.0` (digest
`sha256:b84a0b8b281fa36da1f137668d2079d5758718ae8c1f36ebf5d11063ad915af9`, read 2026-12-15), if you prefer Docker
for it as for the indexer; the steps below are the docs' tarball way.
```
mkdir -p ~/tmp && cd ~/tmp
curl -L -O https://github.com/IntersectMBO/cardano-db-sync/releases/download/13.7.1.0/cardano-db-sync-13.7.1.0-linux.tar.gz
tar -xzf cardano-db-sync-13.7.1.0-linux.tar.gz
cp bin/* ~/.local/bin/ && chmod +x ~/.local/bin/cardano-db-sync*
cardano-db-sync --version
mv ~/tmp/schema ~/cardano-data/
cd ~/cardano-data
curl -O https://book.world.dev.cardano.org/environments/preprod/db-sync-config.json
sed -i 's|"NodeConfigFile": "config.json"|"NodeConfigFile": "/home/midnight/.local/share/preprod/config.json"|' db-sync-config.json
```

`/etc/systemd/system/cardano-db-sync.service`:
```
[Unit]
Description=Cardano db-sync (Preprod)
After=cardano-node.service postgresql.service
Requires=cardano-node.service

[Service]
User=midnight
Type=simple
Environment="PGPASSFILE=/home/midnight/.pgpass"
WorkingDirectory=/home/midnight/cardano-data
ExecStart=/home/midnight/.local/bin/cardano-db-sync \
  --config /home/midnight/cardano-data/db-sync-config.json \
  --socket-path /home/midnight/cardano-data/db/node.socket \
  --schema-dir /home/midnight/cardano-data/schema \
  --state-dir /home/midnight/cardano-data/db-sync-state
KillSignal=SIGINT
Restart=always
RestartSec=10
LimitNOFILE=32768

[Install]
WantedBy=multi-user.target
```
```
sudo systemctl daemon-reload && sudo systemctl enable --now cardano-db-sync
journalctl -fu cardano-db-sync        # may sit 5-20 minutes initializing
psql -d cexplorer -c "SELECT block_no, slot_no, time FROM block ORDER BY id DESC LIMIT 1;"
psql -d cexplorer -c "SELECT 100 * (EXTRACT(epoch FROM (MAX(time) AT TIME ZONE 'UTC')) - EXTRACT(epoch FROM (MIN(time) AT TIME ZONE 'UTC'))) / (EXTRACT(epoch FROM (NOW() AT TIME ZONE 'UTC')) - EXTRACT(epoch FROM (MIN(time) AT TIME ZONE 'UTC'))) AS sync_percent FROM block;"
```
db-sync has no snapshot to start from here: it reads Preprod from genesis, which can take many hours. **Wait for at
least 99 %** before step 4.

## 4. Midnight node 2.1.300, archive

**Install:**
```
mkdir -p ~/data ~/res ~/tmp && cd ~/tmp
curl -L -O https://github.com/midnightntwrk/midnight-node/releases/download/node-2.1.300/midnight-node-2.1.300-linux-amd64.tar.gz
curl -L -O https://github.com/midnightntwrk/midnight-node/releases/download/node-2.1.300/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS       # midnight-node-2.1.300-linux-amd64.tar.gz: OK
tar -xvzf midnight-node-2.1.300-linux-amd64.tar.gz
mv ~/tmp/midnight-node ~/.local/bin/ && mv ~/tmp/res/* ~/res/
ls ~/res/preprod/chain-spec-raw.json
```
(The URL follows the 2.1.101 page's pattern; the 2.1.300 release lists that file name. If the tarball's layout
differs, `tar -tzf` shows it.)

**Its settings**, `/home/midnight/midnight-node.env`, mode 600. This is systemd's format: no `export`, no quotes
(**ours**):
```
CFG_PRESET=preprod
CARDANO_SECURITY_PARAMETER=2160
DB_SYNC_POSTGRES_CONNECTION_STRING=postgresql://midnight:<password>@localhost:5432/cexplorer
```

`/etc/systemd/system/midnight-node.service` (**ours**: the docs give only the command):
```
[Unit]
Description=Midnight node (Preprod, archive)
After=cardano-db-sync.service postgresql.service
Wants=network-online.target

[Service]
User=midnight
Type=simple
EnvironmentFile=/home/midnight/midnight-node.env
WorkingDirectory=/home/midnight
ExecStart=/home/midnight/.local/bin/midnight-node \
  --chain /home/midnight/res/preprod/chain-spec-raw.json \
  --base-path /home/midnight/data \
  --state-pruning archive --blocks-pruning archive \
  --rpc-port 9944 --rpc-methods Safe \
  --rpc-external --rpc-cors all
KillSignal=SIGINT
Restart=always
RestartSec=10
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```
- **Archive from the very first start.** The pruning mode is fixed when `~/data` is created; the indexer refuses a
  pruned node ("State already discarded"), and changing it later means deleting `~/data` and syncing again.
- **`--rpc-external --rpc-cors all`** let the hot machine reach port 9944 over the LAN: without them the node listens on
  localhost only, and answers 403 to a request whose `Host` is the box's address. `all` turns that check off, so the
  firewall below must limit 9944 to the hot machine. `--rpc-methods Safe` keeps the unsafe methods off.

```
sudo systemctl daemon-reload && sudo systemctl enable --now midnight-node
journalctl -fu midnight-node
```
In the log: `Using candidate data source configuration` (it reached db-sync's database); a peer count above 0; `best: #`
climbing. `Could not connect to database` means the connection string, the password or TLS (step 2). A repeating
`Verification failed for block` means db-sync is not caught up yet. `Idle (0 peers)`: the docs list no Preprod boot
nodes on that page; the chain spec should carry them, and Midnight's boot-node page has them if not.
```
curl -s -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"system_syncState","params":[]}' http://127.0.0.1:9944
curl -s -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"state_getRuntimeVersion","params":[]}' http://127.0.0.1:9944 | grep -o '"specVersion":[0-9]*'   # 2001300
```
(`system_syncState` shows `currentBlock` against `highestBlock`, **ours**.)

## 5. Midnight indexer 4.4.101

Docker with Compose 2.40 or newer (`docker compose version`).
```
mkdir -p ~/indexer && cd ~/indexer
printf 'NETWORK_ID=preprod\nNODE_URL=ws://localhost:9944\nINDEXER_SECRET=%s\n' "$(openssl rand -hex 32)" > .env
chmod 600 .env        # keep a copy: the secret encrypts what the indexer stores
```
`compose.yaml` (the docs' file, except `APP__INFRA__API__ADDRESS`, so the hot machine can reach it, and the image pinned
by its digest, read from Docker Hub on 2026-12-15, so a re-pushed tag cannot change what runs):
```
services:
  indexer:
    image: midnightntwrk/indexer-standalone:4.4.101@sha256:40932f157a1a5b6067017022395ee322c2b79b65966a11a86c8166f4692372d7
    restart: unless-stopped
    network_mode: host
    volumes:
      - indexer_data:/data
    secrets:
      - source: indexer_secret
        target: indexer_secret
        uid: "10001"
        mode: 0400
    environment:
      APP__APPLICATION__NETWORK_ID: "${NETWORK_ID:?set NETWORK_ID in .env}"
      APP__INFRA__NODE__URL: "${NODE_URL:?set NODE_URL in .env}"
      APP__INFRA__SPO_NODE__URL: "${NODE_URL:?set NODE_URL in .env}"
      APP__INFRA__SPO_NODE__BLOCKFROST_ID: "${BLOCKFROST_ID:-not-using-spo}"
      APP__INFRA__SECRET_FILE: "/run/secrets/indexer_secret"
      APP__INFRA__API__ADDRESS: "0.0.0.0"
      APP__TELEMETRY__METRICS__ENABLED: "true"
      APP__TELEMETRY__METRICS__ADDRESS: "127.0.0.1"

secrets:
  indexer_secret:
    environment: INDEXER_SECRET

volumes:
  indexer_data:
```
The stake-pool part wants a Blockfrost ID; the placeholder `not-using-spo` is the docs' own, and we use no stake data.
```
docker compose up -d
docker compose logs -f indexer
curl -s -w '%{http_code}\n' http://127.0.0.1:8088/ready          # 503 while catching up, 200 when caught up
curl -s http://127.0.0.1:9000/metrics | grep -E '^indexer_(block_height|node_block_height|caught_up)'
curl -s -X POST http://127.0.0.1:8088/api/v4/graphql -H 'content-type: application/json' -d '{"query":"{ block { height hash } }"}'
```
The indexer can start once the node is running; it follows the node as it syncs.

## 6. Firewall (ours)

Only the hot machine may reach the node's RPC, the indexer, Ogmios and the proof server; Cardano and Midnight peers
need only outgoing connections, plus 30333 (Midnight) and 3001 (Cardano) incoming if the box should accept peers.

**With Docker, ufw does not filter published ports.** Docker forwards their traffic to the containers through its own
chains, which accept it before ufw's rules see it: on tela, 6300 and 8088 answered the whole LAN with ufw active. Two
things limit them:
- publish on one address (`-p 192.168.42.110:8088:8088`, or `127.0.0.1:` for something only tela itself uses: Postgres
  is not published at all, and 9615 and 9443 should be `127.0.0.1` too);
- a rule in Docker's `DOCKER-USER` chain, which ufw loads when it is put at the **end** of `/etc/ufw/after.rules`,
  after the existing `COMMIT` (replace `<lan-if>` with tela's LAN interface, `ip -br addr`):
  ```
  # Docker-published ports: only the hot machine
  *filter
  :DOCKER-USER - [0:0]
  -A DOCKER-USER -i <lan-if> -p tcp -m multiport --dports 6300,8088,1337,9944 ! -s 192.168.42.30 -j DROP
  COMMIT
  ```
  ```
  sudo ufw reload
  sudo iptables -L DOCKER-USER -n -v --line-numbers     # one DROP line; remove a duplicate with iptables -D DOCKER-USER <n>
  ```
  `-i <lan-if>` keeps container-to-container traffic out of the rule. The `ufw-docker` helper is no shortcut here: its
  standard rules let every private address (all of `192.168.x.x`) through. Check from a third LAN machine that
  `curl -m 5 http://192.168.42.110:6300/version` times out, and from the hot machine that it still answers.

Without Docker (steps 1-5), plain ufw is enough:
```
sudo ufw default deny incoming
sudo ufw allow from <hot machine's IP> to any port 9944,8088 proto tcp
sudo ufw allow ssh        # if you manage the box over SSH: better, from your own machine's IP only
sudo ufw enable
```

## 7. Disk to watch

```
du -sh ~/cardano-data/db ~/data /var/lib/postgresql /var/lib/docker/volumes/indexer_indexer_data
df -h /
docker system df -v        # with Docker: each volume's size
```
On tela, 2026-12-16 (node at about 24 %): `midnight-node-docker_midnight-data-testnet` (the archive node) **99.8 GB**,
`midnight-node-docker_postgres-data` (db-sync, at the tip) 42.3 GB, `midnight-node-docker_db-sync-data` 3.3 GB,
`indexer-data` 0.2 GB (just started). The node's share grows with its height; if it grew in proportion it would pass
350 GB, so watch `df -h` while it syncs. Note the sizes again once everything has caught up.

## 8. Pointing the hot side at the box

On the hot machine, before `optical_hot.py` (or any hot script), with the box's LAN address (`<box>` is `docker` or
`192.168.42.110` for tela):
```
export INDEXER_HTTP_URL=http://<box>:8088/api/v4/graphql
export INDEXER_WS_URL=ws://<box>:8088/api/v4/graphql/ws
export NODE_URL=http://<box>:9944
export PROOF_SERVER_URL=http://<box>:6300
```
`NODE_URL` is turned into `ws://` for the wallet's connection. With all three set, no Blockfrost token is needed
(`config.ts`, since 2026-12-15); with only some set, the rest still come from Blockfrost and the token is asked for.

**Until the box's indexer is at the tip**, Demeter's Midnight Preprod endpoints (beta, 2026-12-23) serve the same
three settings, the key as the first label of each host: `INDEXER_HTTP_URL=https://<key>.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql`,
`INDEXER_WS_URL` the same with `wss://` and `/ws`, `NODE_URL=wss://<key>.midnight-preprod.midnight-rpc-m1.dmtr.host`
(the keys are `DEMETER_MIDNIGHT_PREPROD_GRAPHQL_KEY` and `_RPC_KEY` in `.env`). `hot-watch` passed through them (README, T74).
Those URLs hold the key: `redact.ts` strips it from the scripts' output (since 2026-12-23), but never print them.

First checks, read-only, in this order:
1. The box's indexer and Blockfrost give the same block hash at the same height, and the box is at the tip.
2. `hot-watch` for the cold address through the box: its snapshot's SHA-256 equals one taken through Blockfrost the
   same minute.
3. `sponsor-sync` through the box, from the saved state.
4. Then a goal over light: `status`, then a 1-NIGHT `transfer`, then a shielded send (the zswap feed reads the indexer).

## 9. Upkeep

- **Before any node upgrade, copy `~/data`:** a node release can be one-way (2.1.101 left 1.0.400 unable to open its
  data folder).
- **A cardano-node upgrade** means replaying db-sync's database, not just swapping the binary.
- **Ledger 10** (no versions or dates published yet; the 3.0 node is in beta): expect a new node and indexer, and a
  re-index from genesis (`docker compose down -v && docker compose up -d`; on tela, where the indexer was started by
  hand: `docker rm -f midnight-indexer && docker volume rm indexer-data`, then step "As built"'s `docker run` with the
  new tag). Watch the support matrix.
- **Pin by digest** when re-creating a container (`image@sha256:…`), so a re-pushed tag cannot change what runs; the
  `latest` tags (Ogmios, Portainer) especially.
