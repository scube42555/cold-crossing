#!/usr/bin/env bash
cd $HOME/midnight-mainnet
echo "== start $(date -u)"
docker compose exec -T postgres psql -U midnight -d cexplorer -X -f - < node-indexes.sql
echo "== psql exit $? $(date -u)"
echo "== invalid indexes (must be none; drop and rebuild any listed):"
docker compose exec -T postgres psql -U midnight -d cexplorer -tA -c "select indexrelid::regclass from pg_index where not indisvalid;"
echo "== end"
