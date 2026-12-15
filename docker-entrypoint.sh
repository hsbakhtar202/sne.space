#!/bin/sh
# Seed the durable data volume on first start.
#
# The image bakes an event corpus at $SNE_DATA_DIR/../... but docker-compose
# mounts a named volume over that path. Docker copies image content into a *new*
# named volume automatically only when the volume is empty and the mount is a
# directory -- but it does that before our process runs, so the baked copy is
# already there on first boot. The dangerous case is an *existing* volume with a
# different (older) corpus, which silently hides the image's newer files.
#
# This script makes that explicit: if the volume looks empty/uninitialised, copy
# the baked corpus in; if it already has data, leave it alone and log the counts
# so a regression is visible in the deploy log.
set -eu

DATA_DIR="${SNE_DATA_DIR:-/data/astrocats/astrocats/supernovae/output}"
BAKED_DIR="/app/serve/www/astrocats/astrocats/supernovae/output"

count_json() {
    find "$1" -maxdepth 2 -name '*.json' -not -path '*/.index/*' 2>/dev/null | wc -l | tr -d ' '
}

mkdir -p "$DATA_DIR"

baked_count=$(count_json "$BAKED_DIR" 2>/dev/null || echo 0)
data_count=$(count_json "$DATA_DIR" 2>/dev/null || echo 0)

echo "[entrypoint] baked corpus: ${baked_count} event JSON files at ${BAKED_DIR}"
echo "[entrypoint] volume corpus: ${data_count} event JSON files at ${DATA_DIR}"

if [ "$data_count" -eq 0 ] && [ "$baked_count" -gt 0 ]; then
    echo "[entrypoint] volume is empty; seeding from the baked image (one time)"
    # Copy epoch directories and top-level catalog/name indexes. Skip .index
    # (derived, rebuilt on demand) and html mirrors (derived, regenerated).
    for d in "$BAKED_DIR"/sne-*/; do
        [ -d "$d" ] || continue
        cp -an "$d" "$DATA_DIR/" 2>/dev/null || cp -a "$d" "$DATA_DIR/" || true
    done
    for f in "$BAKED_DIR"/*.json; do
        [ -f "$f" ] || continue
        cp -an "$f" "$DATA_DIR/" 2>/dev/null || cp -a "$f" "$DATA_DIR/" || true
    done
    seeded=$(count_json "$DATA_DIR")
    echo "[entrypoint] seeded ${seeded} event JSON files"
elif [ "$data_count" -gt 0 ]; then
    echo "[entrypoint] using existing volume data (${data_count} files); not overwriting"
    # Still copy event JSON files that exist in the image but are absent on the
    # volume. cp -n never overwrites, so enriched volume copies stay authoritative;
    # brand-new designations baked into a redeploy stop 404'ing against an older volume.
    synced=0
    for d in "$BAKED_DIR"/sne-*/; do
        [ -d "$d" ] || continue
        base=$(basename "$d")
        mkdir -p "$DATA_DIR/$base"
        for f in "$d"*.json; do
            [ -f "$f" ] || continue
            dest="$DATA_DIR/$base/$(basename "$f")"
            if [ ! -f "$dest" ]; then
                cp -a "$f" "$dest" 2>/dev/null && synced=$((synced + 1)) || true
            fi
        done
    done
    echo "[entrypoint] synced ${synced} missing event JSON files from image into volume"
fi

# The master catalog ships as catalog.min.json.gz because .dockerignore excludes
# the 53 MB plain copy. Seeding only copied "*.json", so a fresh volume had no
# catalog at all and the index built with 312 overlay events instead of 110k.
# Result: historical events 404'd in the container while working locally. Copy
# the archive too; the server decompresses it into DATA_DIR on first start.
for f in "$BAKED_DIR"/*.json.gz; do
    [ -f "$f" ] || continue
    if [ ! -f "$DATA_DIR/$(basename "$f")" ]; then
        echo "[entrypoint] copying catalog archive $(basename "$f") into the volume"
        cp -a "$f" "$DATA_DIR/" 2>/dev/null || true
    fi
done

if [ -f "$DATA_DIR/catalog.min.json" ]; then
    echo "[entrypoint] volume catalog: catalog.min.json ($(wc -c < "$DATA_DIR/catalog.min.json") bytes)"
elif [ -f "$DATA_DIR/catalog.min.json.gz" ]; then
    echo "[entrypoint] volume catalog: catalog.min.json.gz (will be decompressed on start)"
else
    echo "[entrypoint] WARNING: no catalog archive on the volume; only recently"
    echo "[entrypoint]          discovered events will be searchable until ingest runs"
fi

# Derived index lives beside the data but is safe to rebuild. Leave it if present
# so the first request after a restart skips the multi-second build.
if [ -f "$DATA_DIR/.index/catalog.db" ]; then
    echo "[entrypoint] existing catalog index found; reusing"
else
    echo "[entrypoint] no catalog index; it will be built in the background on start"
fi

# ---------------------------------------------------------------------------
# Runtime JSON: recent-events.json and recent-catalog.min.json
# ---------------------------------------------------------------------------
# These two files are written by ingest and read by the homepage. They used to
# live in serve/www/assets/, which is part of the image, so every redeploy reset
# them and the homepage served a stale recent-list until ingest ran again.
#
# They now live in a dedicated runtime directory on a volume. Only these two
# mutable files move — CSS/JS/images stay in the image so a stale volume can never
# shadow version-controlled frontend assets.
RUNTIME_DIR="${SNE_RUNTIME_DIR:-/data/sne-runtime}"
BAKED_ASSETS="/app/serve/www/assets"
mkdir -p "$RUNTIME_DIR"

runtime_count=0
for name in recent-events.json recent-catalog.min.json; do
    src="$BAKED_ASSETS/$name"
    dst="$RUNTIME_DIR/$name"
    replace_stale=0
    if [ -f "$dst" ]; then
        dst_size=$(wc -c < "$dst" | tr -d ' ')
        if [ "$dst_size" -lt 500 ] || grep -q "NGC 123" "$dst" 2>/dev/null; then
            echo "[entrypoint] replacing corrupted/stub runtime asset: $name (${dst_size} bytes)"
            replace_stale=1
        elif [ -f "$src" ] && [ "$src" -nt "$dst" ]; then
            echo "[entrypoint] baked $name is newer than volume copy; refreshing"
            replace_stale=1
        fi
    fi
    if [ -f "$dst" ] && [ "$replace_stale" -eq 0 ]; then
        # Existing data is authoritative: it reflects real ingest, not a build snapshot.
        runtime_count=$((runtime_count + 1))
        echo "[entrypoint] runtime asset present, keeping: $name ($(wc -c < "$dst") bytes)"
    elif [ -f "$src" ]; then
        # Seed atomically so a crash mid-copy cannot leave a truncated file.
        tmp="$RUNTIME_DIR/.$name.seed.$$"
        if cp -a "$src" "$tmp" 2>/dev/null; then
            mv -f "$tmp" "$dst" 2>/dev/null && echo "[entrypoint] seeded runtime asset: $name"
        else
            rm -f "$tmp" 2>/dev/null || true
            echo "[entrypoint] WARNING: could not seed $name from the image"
        fi
    else
        echo "[entrypoint] WARNING: no baked $name to seed; ingest will create it"
    fi
done
echo "[entrypoint] runtime JSON directory: $RUNTIME_DIR (${runtime_count}/2 already present)"

# Restore enriched event JSONs mirrored on the persistent runtime volume.
# When only /data/sne-runtime is mounted across container redeploys, SNE_DATA_DIR
# resets to the baked image snapshot. Restoring newer/larger mirrored files from
# $RUNTIME_DIR/events/<epoch>/*.json preserves all enriched photometry, spectra,
# IRSA dust, and host metadata across redeploys automatically.
if [ -d "$RUNTIME_DIR/events" ]; then
    restored=0
    for d in "$RUNTIME_DIR/events"/sne-*/; do
        [ -d "$d" ] || continue
        base=$(basename "$d")
        mkdir -p "$DATA_DIR/$base"
        for f in "$d"*.json; do
            [ -f "$f" ] || continue
            dest="$DATA_DIR/$base/$(basename "$f")"
            if [ ! -f "$dest" ] || [ "$f" -nt "$dest" ]; then
                cp -a "$f" "$dest" 2>/dev/null && restored=$((restored + 1)) || true
            else
                f_sz=$(wc -c < "$f" | tr -d ' ')
                d_sz=$(wc -c < "$dest" | tr -d ' ')
                if [ "$f_sz" -gt "$d_sz" ]; then
                    cp -a "$f" "$dest" 2>/dev/null && restored=$((restored + 1)) || true
                fi
            fi
        done
    done
    echo "[entrypoint] restored ${restored} persisted enriched event JSON files from ${RUNTIME_DIR}/events"
fi

# TNS public-objects ZIP: EnrichQueue needs this file to materialise missing
# event JSON from the real TNS dump. Prefer a volume copy (ops can refresh it
# without rebuild); seed once from the image when the volume has none.
TNS_ZIP_NAME="tns_public_objects.csv.zip"
TNS_ZIP_DST="$RUNTIME_DIR/$TNS_ZIP_NAME"
TNS_ZIP_SRC="/app/ingest/cache/$TNS_ZIP_NAME"
if [ -f "$TNS_ZIP_DST" ]; then
    echo "[entrypoint] TNS public ZIP present: $TNS_ZIP_DST ($(wc -c < "$TNS_ZIP_DST") bytes)"
elif [ -f "$TNS_ZIP_SRC" ]; then
    tmp="$RUNTIME_DIR/.$TNS_ZIP_NAME.seed.$$"
    if cp -a "$TNS_ZIP_SRC" "$tmp" 2>/dev/null && mv -f "$tmp" "$TNS_ZIP_DST" 2>/dev/null; then
        echo "[entrypoint] seeded TNS public ZIP into runtime ($(wc -c < "$TNS_ZIP_DST") bytes)"
    else
        rm -f "$tmp" 2>/dev/null || true
        echo "[entrypoint] WARNING: could not seed $TNS_ZIP_NAME into runtime"
    fi
else
    echo "[entrypoint] WARNING: $TNS_ZIP_NAME missing from image and runtime — EnrichQueue cannot create events from TNS"
fi

# Persistent survey/astrophysics cache directory (WISeREP spectra, ATLAS tasks,
# Gaia/Swift indexes, Sherlock/Lasair, ALeRCE, Fink, ASAS-SN, dust/host caches).
CACHE_DIR="${SNE_CACHE_DIR:-$RUNTIME_DIR/cache}"
mkdir -p "$CACHE_DIR/astro"
for cname in dust_cache.json host_cache.json; do
    if [ ! -f "$CACHE_DIR/astro/$cname" ] && [ -f "/app/serve/cache/$cname" ]; then
        cp -a "/app/serve/cache/$cname" "$CACHE_DIR/astro/$cname" 2>/dev/null || true
    fi
done
echo "[entrypoint] survey cache directory: $CACHE_DIR"

# Persistent logs directory for MCP invocations, agent forums, and challenge telemetry.
# Seeds from baked /app/serve/logs ONLY when a file is absent on the volume so existing
# production mcp_activity.json / agent_forum.json history is never overwritten on redeploy.
LOGS_DIR="${SNE_LOGS_DIR:-$RUNTIME_DIR/logs}"
mkdir -p "$LOGS_DIR"
for lname in agent_forum.json mcp_activity.json mcp_activity.log; do
    lsrc="/app/serve/logs/$lname"
    ldst="$LOGS_DIR/$lname"
    if [ ! -f "$ldst" ] && [ -f "$lsrc" ]; then
        ltmp="$LOGS_DIR/.$lname.seed.$$"
        if cp -a "$lsrc" "$ltmp" 2>/dev/null && mv -f "$ltmp" "$ldst" 2>/dev/null; then
            echo "[entrypoint] seeded persistent log file: $lname"
        else
            rm -f "$ltmp" 2>/dev/null || true
        fi
    elif [ -f "$ldst" ]; then
        echo "[entrypoint] persistent log file present, keeping: $lname ($(wc -c < "$ldst") bytes)"
    fi
done
echo "[entrypoint] persistent logs directory: $LOGS_DIR"

# Log mount verification so deploy logs immediately show whether /data is backed
# by a real persistent volume or still on the ephemeral container rootfs.
app_dev=$(stat -c '%d' /app 2>/dev/null || echo "")
data_dev=$(stat -c '%d' "$DATA_DIR" 2>/dev/null || echo "")
rt_dev=$(stat -c '%d' "$RUNTIME_DIR" 2>/dev/null || echo "")
if [ -n "$app_dev" ] && [ "$app_dev" = "$data_dev" ]; then
    echo "[entrypoint] WARNING: DATA_DIR ($DATA_DIR) is on the ephemeral container rootfs! Mount a persistent volume at /data in EasyPanel."
elif [ -n "$data_dev" ]; then
    echo "[entrypoint] PERSISTENCE OK: DATA_DIR ($DATA_DIR) is on persistent mount (dev=$data_dev)"
fi
if [ -n "$app_dev" ] && [ "$app_dev" = "$rt_dev" ]; then
    echo "[entrypoint] WARNING: RUNTIME_DIR ($RUNTIME_DIR) is on the ephemeral container rootfs! Mount a persistent volume at /data in EasyPanel."
elif [ -n "$rt_dev" ]; then
    echo "[entrypoint] PERSISTENCE OK: RUNTIME_DIR ($RUNTIME_DIR) is on persistent mount (dev=$rt_dev)"
fi

exec "$@"
