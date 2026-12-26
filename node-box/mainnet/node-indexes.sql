-- The Midnight node 2.1.300 creates these at startup without CONCURRENTLY, which locks db-sync out of the table for
-- the whole build (tx_out address hash index on mainnet: 6.5 h concurrently on magenta2). Built ahead, same names and
-- definitions, so the node finds them (IF NOT EXISTS) and db-sync keeps writing. 2026-12-25.
\set ON_ERROR_STOP on
\timing on
SET maintenance_work_mem = '2GB';
SELECT now(), '1/5 idx_tx_out_data_hash';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tx_out_data_hash ON tx_out(data_hash);
SELECT now(), '2/5 idx_tx_in_tx_out_id_tx_out_index';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tx_in_tx_out_id_tx_out_index ON tx_in(tx_out_id, tx_out_index);
SELECT now(), '3/5 idx_ma_tx_out_id_ident';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ma_tx_out_id_ident ON ma_tx_out(tx_out_id, ident);
SELECT now(), '4/5 idx_multi_asset_policy_name';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_multi_asset_policy_name ON multi_asset(policy, name);
SELECT now(), '5/5 idx_tx_out_address';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tx_out_address ON tx_out USING hash (address);
SELECT now(), 'done';
