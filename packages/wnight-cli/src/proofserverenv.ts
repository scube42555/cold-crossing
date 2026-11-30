// The wnight CLI's MIDNIGHT_PROOF_SERVER, kept working now that the endpoints come from the hot layer's config
// (core/config.ts), which reads PROOF_SERVER_URL. Imported by wallets.ts right after dotenv, before any endpoint is read.
if (process.env['MIDNIGHT_PROOF_SERVER']?.trim() && !process.env['PROOF_SERVER_URL']?.trim()) {
  process.env['PROOF_SERVER_URL'] = process.env['MIDNIGHT_PROOF_SERVER'];
}
export {};
