# Optical serial link between the hot and cold machines: design note

Status: **design, not built.** Branch `optical`. Written 2026-12-05.
Done so far: `tools/serial_test.py` (error-rate test), passed on a real FT232R loopback wire
(9600 and 115200 baud clean at 100 %; 3 Mbaud lost 0.06 %, a host-side overrun); H1 over light clean up to 57600
baud with a 1 kΩ load, working speed 38400 (2026-12-10, section 2).

## 1. Why

QR transfer (README section 7) works but is slow and fiddly for large or numerous files:
zswap and contract feeds, bridge payout inputs, several files per step, a camera to aim, frames
to wait for, a file to download and decode on each side. The owner wants a link that:

- carries files both ways with no camera and no hand steps,
- runs a whole job (a "goal") as one batch, **started on the cold side**,
- lets the hot side do its part automatically when the cold side's request arrives,
- stops only where a person must agree: the cold script's own typed word (**SEND**, or for the bridge MINT, BURN,
  PAY, MARK, SIGN) on the cold machine (and, if chosen, SUBMIT on the hot one).

Light is the only connection. The two machines are never wired together electrically.

## 2. Hardware

One USB-UART adapter (FTDI FT232R) per machine, jumper at 5V, used for both directions. Each
machine powers its own half from its own adapter: no shared ground, no shared supply.

```
HOT                                                    COLD
TXD ─1kΩ─ 2N2222 ─ IR LED (940 nm)   ~~~~~~~~>   phototransistor ─ 74HC14 ─ RXD
RXD ─ 74HC14 ─ phototransistor       <~~~~~~~~   IR LED ─ 2N2222 ─1kΩ─ TXD
```

- **Transmitter:** TXD drives a 2N2222 through 1 kΩ; the transistor switches the LED's ground
  (the KY-005-style board: DAT and VCC to 5V, its GND to the collector). TXD idle high = LED on.
- **Receiver:** common emitter: 5V ─ load resistor (1–4.7 kΩ) ─ collector; emitter to GND;
  collector into a 74HC14 or CD40106B gate (pin 1 in, pin 2 out to RXD). 0.1 µF across pins 14/7,
  unused inputs to GND. Light pulls the collector low and the inverter makes RXD high: idle high, as UART expects.
- **Separate the beams** (short black tubes or a divider): a machine's own LED must not reach its own receiver.
- The 38 kHz receiver modules (KY-022) do not fit this design: they answer only to a 38 kHz carrier.

Expected speed: the phototransistor's edges (10–20 µs) limit it, about 19200–38400 baud with
1 kΩ. Each pair of machines gets the highest speed `serial_test.py` measures clean, minus one step.

**Measured so far** (FT232R, TX wired to RX on the same adapter):
- Arch, 2026-12-05: clean at 9600 and 115200 baud; 3 Mbaud lost 0.06 % (the host not keeping up, no flow control).
- Tails, 2026-12-06: clean at 115200 (60 s) and 1 Mbaud. At 9600 and 19200, 1.5–6 % of packets were damaged or
  lost, on both USB controllers. **The cause is the kernel's `tcdrain`**: while it waits for an FTDI adapter to
  finish, it keeps asking the chip over USB whether it has, and bytes arriving meanwhile get damaged or lost. At
  9600 about 4.6 s of each run arrives during that wait, at 115200 only 0.4 s, hence the low speeds. A/B test on
  the ehci port, nothing else changed: polling the output queue instead (`TIOCOUTQ`, the default now) clean 6 of
  6 runs; `--drain kernel` (`tcdrain`) errors 6 of 6 (4.69–6.25 %), from the home folder and from the USB stick
  alike. **So neither tool calls `tcdrain`**: both poll the queue, with a time limit (`tcdrain` also waited
  forever when the adapter stalled).
- On the xhci port the adapter once stalled with 2 bytes stuck (unpaced, polling); paced at 90 % it was clean.
  One run each, so thin evidence; the link layer writes at 90 % of the line rate (`PACE` in `optical_link.py`) as
  insurance, at a cost of 10 %, to be revisited on the optical link.
- Tails setup per session: an administrator password at the Welcome Screen, then `sudo systemctl stop ModemManager`.
  The port opened without a `chmod`, also after replugging.
- Arch, 2026-12-06, two FT232R adapters on one machine, wired TX to RX both ways (H2 by wire): `optical_link.py pair`
  clean at 9600 baud (whole session 82.4 s, 20 KB in about 34 s, so about 860 B/s at 90 % pace) and 115200 (9.8 s,
  20 KB in 3.3 s). 0 bad lines, 0 resends. The first 9600 run took 151.5 s: every message the other side started a
  moment before `receive()` was dropped and sent again whole (a link bug, found here, fixed: rule 2). The G0 status
  goal ran over the same wire with the real `hot-watch` on Preprod.

**Measured over light** (H1: one FT232R, its LED into its own receiver; KY-005-style LED board through a 2N2222,
receiver load 4.7 kΩ ∥ 5.1 kΩ ≈ 2.45 kΩ into a 74HC14):
- Arch, 2026-12-10, LED close inside a light tube: clean up to 4800 baud, nothing readable at 9600. The phototransistor
  was **saturated**: too much light, so it switched off too slowly.
- Same day, LED moved back and the tube removed, 20 s per speed: clean at 4800, 9600 and 19200 (64/64, 107/107,
  193/193 packets, 100 % of the line rate); at 38400 only garbled lines. **Working speed 9600** (the clean maximum,
  one step down). The light level matters as much as the resistor: fix the distance and angle, and test again after
  moving anything.
- Same day, a 1 kΩ added in parallel (load ≈ 0.71 kΩ): at the old distance nothing at all arrived (too little light
  to pull the collector below the 74HC14's threshold, which now takes about 5 mA). With the LED moved closer, 20 s
  per speed: **clean at 9600, 19200, 38400 and 57600** (107/107, 193/193, 365/365, 537/537 packets, 100 % of the
  line rate). 57600 again in a second sweep, clean; 115200 and 230400 only garbled lines. **Ceiling 57600, working
  speed 38400** (about 3.8 KB/s). A smaller load gives faster edges and resists saturation, but needs more light.
- Same day, a single 1 kΩ load, the LED left at the 0.71 kΩ distance, 60 s per speed: clean at 9600 and 19200
  (279/279, 537/537); 38400 and above only garbled lines. Ceiling 19200, like 2.45 kΩ: most likely the 0.71 kΩ
  distance gives the 1 kΩ load too much light (saturated: it saturates at about 5 mA instead of 7 mA).
- Same day, 1 kΩ with the LED moved back a little, 20 s per speed: clean at 9600, 19200 and 38400 (107/107,
  193/193, 365/365); at 57600, 536 of 537 (1 garbled line, 0.19 %). **Saturation confirmed**: the light level must
  suit the load, and each pair is tuned by distance and resistor together.
- Same day, 1 kΩ, the LED backed off a little more: **57600 clean for 60 s** (1571/1571 packets, 100 % of the line
  rate). **H1 result: one 1 kΩ load, ceiling 57600 (115200 failed with 0.71 kΩ), working speed 38400** (about
  3.8 KB/s). This run was in the dark (blinds closed, lights off); every earlier run that day had a window open
  and room lights on, and the 0.71 kΩ load was clean at 57600 in that light. So ambient light made no visible
  difference on this open path.
- Same day, the same 1 kΩ setup with the blinds open and room lights on, nothing else changed, 60 s each: 57600 clean
  (1571/1571) and 38400 clean (1055/1055). **H1 done**: one adapter over light, working speed 38400, room light no
  effect. Next: H2 (two adapters, both directions).
- Same day, a second breadboard on the same adapter: plugging it in first gave `usb2-port6: over-current condition`
  and nothing arrived (cause not recorded; a loose or wrong connection). Rewired: clean at 9600 to 57600, 20 s each.

**H2 over light** (two FT232R clones, both reporting serial A50285BI, so told apart by USB port, `/dev/serial/by-path`;
one board each, 1 kΩ loads, each LED crossed to the other's receiver):
- Arch, 2026-12-10: `serial_test.py pair`, 20 s per speed and direction: clean both ways at 9600, 19200, 38400 and
  57600 (2,404 packets, 0 errors). The first try failed (nothing one way, garbled lines the other): one adapter was
  not fully seated in its breadboard.
- `optical_link.py pair` at 38400, ttyUSB0 cold, ttyUSB1 hot: 20 KB hot→cold in 9.8 s (session 23.0 s) and 200 KB in
  85.1 s (session 98.3 s, about 2.35 KB/s of payload); 0 resends, 0 bad lines. **H2 done.** Next: H3, across the
  two machines.

**H3 over light** (one adapter and board on each machine, nothing between them but the two beams; `serial_test.py`
copied to the cold machine and checked by SHA-256; `recv` opened read-only on the receiving side):
- 2026-12-10, hot (Arch) and cold (Tails), 30 s sends: clean both ways at 9600 (151/151), 19200 (279/279), 38400
  (537/537) and 57600 (796/796), 100 % of the line rate. **H3 done; working speed 38400** (57600 is the highest
  speed tried, so the true ceiling may be higher). Next: a whole session across the machines (G0 status, then G1).

**G0 over light** (the status goal across the two machines, 38400 baud; `optical_cold.py status` on Tails,
`optical_hot.py` on Arch):
- 2026-12-13, session cfbbb58f: the cold side's wallet panel (`COLD_MNEMONIC` set) showed both addresses and checked
  `cold-public.json` against the phrase (it had been copied over by USB stick and checked by SHA-256); clocks within
  2 s; `cold-public.json` cold→hot, `hot-watch` on Preprod (resumed from a saved state), the snapshot hot→cold
  (3 coins, NIGHT 14896, the same totals on both screens). **G0 over light done.**
- The first try stopped on the cold side with "no answer from the hot side", and `serial_test.py` cold→hot received
  nothing: **the LEDs were not aligned** after the boards were moved for the session. When one direction goes
  silent, check the aim first, then run `serial_test.py` in that direction.

**G1 over light** (a Preprod NIGHT transfer, started on Tails, 38400 baud):
- 2026-12-13, session 178bcb5a: 1 NIGHT from the cold wallet (`…nsu4kjp7`) to `…aqmvcg8l`. Wallet panel and
  `cold-public.json` checked against the phrase; clocks within 2 s; the hot side's background `sponsor-sync` resumed
  and finished in 4 s; `hot-watch`, the snapshot hot→cold; `cold-transfer` on Tails (summary, **SEND**; 6 s, the proof
  stub not called); `tx.hex` (1268 bytes) cold→hot in about 1 s; `sponsor-submit` (signatures verify; fee
  0.986 DUST; its SUBMIT answered by the cold side's SEND) submitted
  `0028dfce31c968890ad4fbac3d99dc18d2c568212b3376c85535407a00b4ca3c35`; the receipt reached the cold side. About
  52 s from HELLO to the receipt. **Only SEND was typed: L4's "done when" is met.**
- Found here: the receipt carried the id cut to 64 hex (`optical_hot.py` matched exactly 64; Midnight ids are 66).
  Fixed the same day; the stand-in sponsor-submit now prints a 66-hex id.

**G2 over light** (a shielded wNIGHT transfer, proved on Tails, 38400 baud):
- 2026-12-13, session eb178b1b: 1 wNIGHT from the cold wallet's shielded address to another wallet's. The zswap feed
  (13 listed transactions, 10 collapsed updates, tree root checked against the tip; 26,120 bytes) hot→cold; the cold
  side found 40 wNIGHT in 2 coins (token `ad9a26ef…78656707`), **SEND**, proved 1 spend and 1 output in **4 min 48 s**
  with the ledger's verifier accepting them; `tx.hex` (10,369 bytes, 20,738 hex characters) cold→hot in about 9 s;
  `sponsor-submit` (fee 0.665 DUST) submitted `0082a697884e0b2e60561d12a949bc7bb2c5e8f925dc67da4588cb8018915ebac0`
  and added it to `cold-shielded-txs.txt`; the whole 66-hex id reached the cold side. About 6 min 15 s in all.
  **G2 over light done.**
- **Ledger 9 proving baseline on this Tails machine** (for ledger 10): `cold-shielded-transfer` peak memory (VmHWM)
  **265 MB**; the machine has 3,232 MB, of which `free -m` showed 978 MB available and 1,103 MB of swap in use before
  proving (swap the size of RAM: zram, compressed RAM, if `swapon --show` says `/dev/zram0`; to confirm).
- The first try stopped at the end, after proving: `PROOF_SERVER_URL` was not set on the hot machine (the proof
  server runs on a LAN Docker host). `optical_hot.py` now checks the proof server as a sponsored goal opens, before
  the cold side builds or proves, and stops the session at once with the reason.

**G3 wrap over light** (1 NIGHT into wnight, 1 wNIGHT out, proved on Tails, 38400 baud):
- 2026-12-14, session ad7edc0d, from a clean unpack of the rebuilt bundle (its `wnight/` added from the hot machine's
  copy: the rebuild had skipped `npm run copy:wnight`; the pins are unchanged since phase 5 and `cold-deposit` accepts
  the files by their pinned hashes only). The snapshot (3 coins, 14,895 NIGHT) and the pinned wnight contract's feed
  (22,040 bytes) hot→cold; `cold-deposit` showed 1 NIGHT locked and 1 wNIGHT minted to the wallet's own shielded key
  (token `ad9a26ef…78656707`), **SEND**, proved in **3 min 38 s** (3 min 19 s on 2026-11-30, T51), added and signed
  the NIGHT inputs offline; `tx.hex` (12,241 bytes) cold→hot in about 10 s; `sponsor-submit` showed the wnight call
  (one 4,837 NIGHT coin spent, 4,836 back as change), fee 0.897 DUST, submitted
  `00bea3f201eda474b6bd22512aa0e2a675bf725c033ab5c712e327c4c91c0cca3c` and listed it in `cold-shielded-txs.txt`.
  About 5 min in all. On the Preprod indexer: block 3844375, status SUCCESS. The redeem's zswap feed then showed
  the cold wallet 40 wNIGHT in 2 coins (39 after G2 sent 1 away, plus this 1), and the redeem spent this very coin.
  **G3 wrap over light done.**
- **Ledger 9 proving baseline, a contract call:** `cold-deposit` peak memory (VmHWM) **907 MB**, against 265 MB for
  G2's zswap spend; `free -m` before proving: 3,232 MB total, 1,144 MB available, 618 MB of swap in use. The redeem
  (README section 15 gives about 1.6 GiB for it in the page; not yet measured in Node) is the one to watch here.
**G3 redeem over light** (1 wNIGHT burned, 1 NIGHT paid out, proved on Tails, 38400 baud):
- 2026-12-14, session 1c946dcc, 8 minutes after the wrap. The zswap feed (15 listed transactions, the wrap's
  included; 11 collapsed updates; root checked against the tip; 28,635 bytes) and the contract feed (22,304 bytes)
  hot→cold; `cold-redeem` found 40 wNIGHT in 2 coins, showed 1 wNIGHT burned from one coin of exactly 1 (the wrap's;
  no change) and 1 NIGHT paid to the wallet's own unshielded address, **SEND**, proved in **12 min 36 s** (README
  estimate for an old laptop: 11½–13); `tx.hex` (27,262 bytes, 54,524 hex characters, the largest yet) cold→hot in
  about 23 s; `sponsor-submit` showed the redeem call, fee 1.235 DUST, submitted
  `00761e42eeb212b76bcd29f47f49384c0887c87557a1e740d34650eb278a5029b0`: block 3844584, status SUCCESS (Preprod
  indexer). About 14 min in all. **G3 over light done** (wrap and redeem).
- **Ledger 9 proving baseline, the heaviest call:** `cold-redeem` peak resident memory (VmHWM) **1,552 MB**, and at
  most **215 MB** of it swapped out at once: about 1.75 GB in all, on a 3,232 MB machine that had 1,319 MB available
  and 561 MB of swap in use before. Tails' swap is **zram** (`/proc/swaps`: `/dev/zram0`): compressed RAM, so the
  proof's memory, which holds secret keys, never reached a disk or the stick. Close everything else on Tails before a
  redeem. For ledger 10 this is the number to compare (`swapon` is in `/sbin`, not on the user's PATH; `/proc/swaps`
  needs no root).

- The sponsor this time was the Preprod address of the bridge sponsor's phrase (`…aqmvcg8l`, 5,000 DUST), not
  `…3q222lwj`: either works, each with its own saved state.

**G6 ADA over light** (a Cardano Preprod transfer, signed on Tails, 38400 baud):
- 2026-12-14 (UTC), session efbb3880, from a cold bundle rebuilt from commit 784a59d (the stick's bundle of
  2026-12-01 had no `cardano-sign` and no Cardano library). The cold Cardano wallet's address from its phrase,
  `cold-cardano.json` saved on **SHARE**; the payment asked for (1 ADA) cold→hot; `cardano-build` through Demeter, the
  unsigned transfer (841 bytes) hot→cold; `cardano-sign` checked it was exactly that payment, showed spends, change
  and fee (0.168581 ADA), **SIGN**; the signature only (379 bytes) cold→hot; `cardano-submit` (signature verifies and
  covers every input; its SUBMIT answered by SIGN) submitted
  `beaf1c4f9422449071e3933c00696dbe80ef420b6fd3bee4241a2d959e2b104c`, on chain in block 5526263 (checked again
  through Demeter: valid, fee 168581 lovelace). About 1 minute in all. **G6 ADA over light done**: half of L5's "done
  when"; the other half is a bridge lock-to-mint round trip.

**G5 over light** (a recipient proposed by the hot side, the address book; Preprod, 38400 baud):
- 2026-12-14/15, from a clean unpack of a bundle rebuilt from `dd8ccd2` (with `wnight/`, `bridge/` and `tools/`;
  the wallet files and `bridge-work/` carried over through a small `~/keep` folder, since Tails had no room for two
  bundles at once). Hot side: `optical_hot.py --recipient mn_addr_preprod1zrcljm…aqmvcg8l`.
- **Run 1, session 31d1ad3c:** `transfer --to-from-hot 1000000`; the hot side proposed the address, the cold side
  checked form, checksum and network and showed **NEW ADDRESS** whole and in groups with the warning to compare it
  with the recipient's own wallet; named `bob`, `address-book.enc` written (1 name, sealed with the wallet's key);
  `cold-transfer` **SEND** (it spent the 1 NIGHT coin from the G3 redeem); `00ff80c21cd291953025b419cd7064cf2f7d9ffd5c37dab5edeb683311aa1b77c9`,
  block 3845587, SUCCESS (Preprod indexer).
- **Run 2, session c6eebc83:** the same command; the cold side found the address in the book: "Recipient from the
  hot machine: bob, in the address book", no prompt; **SEND**;
  `0063378e7865beac769eff43e41934dae282b5bf52af805f1a9bf6ec92b0f56bba`, block 3845654, SUCCESS. About 1 minute.
  `address-list --network preprod` showed `bob`, `midnight-preprod unshielded`, "added 2026-12-14, hot".
  **G5 over light done.**
- Found on the way: (1) the first try reached a hot side still running in `bridge-work/` on Preview without
  `--recipient` (it asked for a Preview address; stopped with an empty answer, nothing built): start the hot side
  afresh for each network; (2) the name prompt ("Type a name to keep it in the address book, once to use it this time
  only, or nothing to stop") hid that `once` is a word to type: it now lists the three choices on lines of their own.

**Bridge lock → mint over light** (bridge 0: Cardano Preprod → Midnight Preview, 38400 baud):
- 2026-12-14 (UTC). Hot side `optical_hot.py --bridge` in a bridge folder of its own (`bridge-work/`: `bridge-config.json`,
  the Preview sponsor's saved state, the Preview transaction list, copied from the repo folder where the 2026-12-05
  bridge tests ran); cold side in `bridge-work/` inside a clean unpack of the rebuilt bundle.
- **Lock**, session ee6ffdfb: the Preview wallet panel (its own `cold-public.json`, SHARE), the destination (the cold
  wallet's Preview shielded address) sealed on Tails by `bridge-seal`; `bridge-lock --sealed` through Demeter;
  `cardano-sign --expect-lock` (1 tUSDM to the 2-of-2 address, label 8545, change back), **SIGN**; the signature over
  light; `cardano-submit`: `d9f55ee7748e1c566c111d46e5b9e46453f5a7d8a05ab73151f19bc22dea7ec3`, block 5526498 (checked
  through Demeter: valid, fee 0.186753 ADA). About 1 minute.
- **Mint**, session e7924102, 9 minutes later: proof server checked; background sponsor-sync (Preview) resumed and
  done in 6 s; `bridge-scan` (2 locks; the cold side skipped the one minted on 2026-12-05) and the bridge contract feed
  (22 KB) hot→cold; `bridge-mint` with the operator phrase showed the lock and the destination opened from the seal,
  **MINT**, proved in **3 min 43 s**; `tx.hex` (24 KB of hex) cold→hot in about 10 s; `sponsor-submit` (fee 0.873
  DUST) submitted `004d62ffd1f49544e262997d4ea6f143ba849b3efe5eafb06737c847cd6a736366`: block 532084 on Preview,
  status SUCCESS (checked on the Preview indexer). About 5 minutes. **L5's "done when" met** (with G6 ADA).
- Found on the way: (1) the hot side was first started with the Preprod sponsor's phrase, which has no Preview state
  (a sync from scratch): the Preview sponsor is another wallet; (2) `bridge-seal` failed with "Uint8Array expected":
  the new bundle had been unpacked over the old one, which left a stale `@noble/curves/node_modules/@noble/hashes`
  behind. **Unpack a bundle into an empty folder**, never over an old one; (3) the hot side's log said "the cold side's
  SEND is the consent" for a mint: it now names the goal's own word (MINT, BURN, MARK).

**Bridge burn over light** (the way back, step 1 of 3: Midnight Preview, 38400 baud):
- 2026-12-14, session ca61766c, from `bridge-work/` on both sides. The Preview zswap feed (3 listed transactions:
  the 2026-12-05 mint and burn and the 2026-12-14 mint; root checked; 6,073 bytes) and the bridge contract's feed
  hot→cold; `bridge-burn` found 1,000,000 units of the bridged token in 1 coin (the 12-14 mint), showed 1 tUSDM burned,
  no change, paid out to the cold Cardano wallet `addr_test1qqyzn87k…` (sealed to the operator), **BURN**, proved in
  **12 min 39 s**; `tx.hex` (26,858 bytes) cold→hot in about 23 s; `sponsor-submit` showed the bridge burn, fee 1.206
  DUST, submitted `00a65ede2c80227d5f2eaf5388394a45c803c15216cd2a1e9e868218ae97e3c7da`: block 544481, status SUCCESS
  (Preview indexer), and listed it as "bridge burn". About 14 min in all.
- **Proving memory:** `bridge-burn` peak resident **1,590 MB** and up to **367 MB** swapped (zram): about 1.95 GB, the
  most of any goal so far (the redeem: about 1.75 GB); 1,421 MB available before.
- Found on the way: (1) **`sponsor-submit` did not list a bridge mint** in `cold-shielded-txs.txt` (only spends and
  wnight deposits), so the 12-14 mint was missing from the burn's feed; it was added by hand (as the 12-05 one had
  been), and `sponsor-submit` now lists a mint with a shielded output as "bridge mint" and labels burns "bridge burn"
  (before: "cold wnight redeem"); (2) the hot side's "it asks for SEND there" line now names the goal's word (BURN).

**Bridge payout over light** (step 2 of 3: Cardano Preprod, 38400 baud):
- 2026-12-14, session f267f6e1, 14 minutes after the burn. Hot side with the Preview sponsor, `BRIDGE_HOT_MNEMONIC`
  and Demeter; cold side with the operator phrase only. `bridge-payout-prep` (the lock address's one coin, the fee
  wallet's 2 coins, 1 payout so far) and the contract feed hot→cold; `bridge-payout` read 1 burn waiting (id
  `14edb9dc…`; the 12-05 one already paid), opened its sealed destination, showed 1 tUSDM with 1.18 ADA to the cold
  Cardano wallet `addr_test1qqyzn87k…` and the fee (0.195 ADA) from the fee wallet, **PAY**, signed with the cold
  share; `bridge-payout.json` cold→hot; `bridge-payout-submit` added the hot share, checked both signatures, submitted
  `2b50cabd50d7be86773fb5d04bb16c1567c3abdca647e50fb3778986acbda51d`: block 5529888 (checked through Demeter: valid,
  fee 0.195069 ADA). About 1 minute, no proof. The lock address now holds nothing: 0 lock coins = 0 units outstanding
  + 0 pending mints + 0 pending payouts (the burn is paid, marked or not).

**Bridge mark-paid over light** (step 3 of 3: Midnight Preview, 38400 baud):
- 2026-12-14, session abd05914, 3 minutes after the payout, same terminals. `bridge-payout-prep` (2 payouts so far, the
  lock address empty) and the contract feed hot→cold; `bridge-mark-paid` matched burn `14edb9dc…` to payout
  `2b50cabd…` by opening the payouts' sealed burn ids, **MARK**, proved in **58 s**; `tx.hex` (6,065 bytes) cold→hot in
  about 5 s; `sponsor-submit` (fee 0.511 DUST) submitted
  `0054ab939fff25c2dd299e5f616144f7911eb29b387b3f9bb3dea1a166672c40ab`: block 544678, status SUCCESS (Preview
  indexer). About 2 minutes. The contract: 2 mints, 2 burns, both paid and marked, 0 units out.
- **The full bridge cycle over light is done:** lock → mint (2026-12-13/14) → burn → payout → mark-paid (2026-12-14),
  every signature and proof made on Tails, every file across the light link, only the five words typed (SIGN, MINT,
  BURN, PAY, MARK). The bridge scripts now say how long they prove (`Proving:` line: mint about 4 min, burn 12–13 on
  Tails, mark about 1).

**Hardware milestones** (each measured with `serial_test.py`):

| | Setup | Command |
|---|---|---|
| H1 | One adapter: its LED shines into its own receiver | `loopback /dev/ttyUSB0 --baud 9600`, then higher. **Done 2026-12-10**: 1 kΩ, clean to 57600, working 38400 |
| H2 | Two adapters on one machine, both directions (A→B and B→A) | `pair A B`, then `pair B A`. **Done 2026-12-10**: clean both ways to 57600; 200 KB session at 38400 in 98 s |
| H3 | Across the two machines, each direction | `recv` on one side, `send` on the other, then swap. **Done 2026-12-10**: clean both ways to 57600; working 38400 |

## 3. What must stay true (the rules)

The link adds an input to the cold machine that is always listening, and a faster output from it.
These rules keep the cold machine cold. Every later phase is checked against them.

1. **No electrical path.** Light only. Each side powered by its own adapter.
2. **The cold side leads.** The hot side never starts a goal; it only answers a cold request. A
   message of a kind the cold side did not ask for, at the step it is in, ends the session. (One
   message that arrives a moment before the step asks is held, under its kind's cap, and checked
   when the step asks; the wired pair test showed that otherwise every such message is sent twice.)
3. **Received data is only data.** It is never run, never used as a file name or a command
   argument, and never decides which program runs. Files are written under fixed names into one
   session folder. Each kind has a size cap, and decompression is capped as in `qr-decode`.
   The existing checks still apply (snapshot checks, feed checks, contract pins, network names).
4. **The link helpers never see a secret.** The cold helper starts the cold scripts with fixed
   arguments; the seed and passphrase stay in the terminal's environment for the scripts to read,
   as with `hot_server.py`. The helper never reads, logs or sends them.
5. **The cold script's typed word is the consent.** Every cold script already shows its summary and
   asks for a word (SEND; for the bridge MINT, BURN, PAY, MARK, SIGN) before it signs. The helper runs
   it on the person's own terminal, so the word is typed into the script itself: the helper never sees
   or answers the question. The signed result is sent only after that.
6. **The cold side sends only a fixed list of kinds** (section 5): public data and signed
   transactions, each a file a cold script wrote. The hot side logs everything it receives, so
   the owner can see what came across.
7. **The hot side still checks before it submits** (sponsor-submit's checks, `wellFormed`,
   crosscheck) and refuses a mismatch, whatever the cold side sent.
8. **The cold page keeps the QR path.** Tor Browser cannot open a serial port; the link is for
   the cold scripts run from a terminal.

What the rules do not change: a cold machine whose software is already compromised could hide
data in what it sends, over QR as well as light. The fixed kinds and the hot-side log narrow
that; they do not close it. The defence remains a cold machine that only ever runs the bundle.

## 4. Protocol

### 4.1 Link layer

Raw 8N1, no flow control, the speed fixed per pair (`--baud`, default 38400 since 2026-12-15, the working speed of H1 and every goal run; it was 9600). Text lines, so a receiver that
missed bytes finds the next line by its start and newline:

```
OL1 <type> <session> <fields...> <crc32 hex>\n
```

The CRC32 covers everything between `OL1 ` and the CRC. Lines are at most 600 bytes; a longer
or unparsable line is dropped and counted, as in `serial_test.py`.

| Type | Direction | Fields | Meaning |
|---|---|---|---|
| `HELLO` | cold → hot | version, goal | Starts a session. The session id is 8 random hex, chosen by the cold side; repeated until READY |
| `READY` | hot → cold | version | The hot side took the session (repeated if a HELLO comes again). An unknown goal gets `ABORT unknown-goal` |
| `OFFER` | either | msg#, kind, bytes, chunks, sha256 | A message is about to follow |
| `DATA` | either | msg#, chunk#, base64url | One chunk (up to 400 characters) |
| `PING` | either | msg# | "Send me your STATUS for this message" |
| `STATUS` | either | msg#, then `done`, `need` + chunk ranges (`0-4,9`), `offer` (resend the OFFER) or `wait` (not receiving yet) | The receiver's answer |
| `EVENT` | either | event#, code, base64url text | Progress ("syncing", "submitted <tx id>"), sent once; numbered so a repeat shows once. Text is reduced to printable characters before it is shown. `alive` every 20 s keeps a quiet session open |
| `ABORT` | either | reason | Ends the session on both sides |

**Delivery** is selective repeat. The sender sends `OFFER` and every `DATA` line, then `PING`.
The receiver answers `STATUS need …` with the gaps, or `done`. The sender resends only the gaps.
It gives up (`ABORT`) after 12 PINGs in a row with no answer (about 35 s at 9600 baud), or 12
answers in a row with no progress. The payload is deflated before it is split (MQR1 does the
same), and the receiver inflates it with the kind's cap and checks the length and the SHA-256.
A receiver not yet waiting answers `wait`, which is not counted as a failure. A side that closed a
session still answers a late `PING` for a message it took with `done` (its last `done` may have
been lost), and nothing else.

Both directions run at once, one line at a time on each beam. A short `STATUS` costs little,
so the return path is cheap even on a slow link.

### 4.2 Sessions

A session is one goal: the cold side sends `HELLO`, then the steps of that goal in a fixed order
(section 6). Each side knows the goal's steps, so each knows which kind comes next and refuses
the rest. Both sides send `EVENT alive` every 20 s, so a long step (a hot sync, a cold proof)
keeps the session open; a side that hears nothing from the other for 2 minutes ends it (the link
is lost). Stale lines from an earlier session are dropped by the id.

## 5. Message kinds

The kinds reuse the file formats the scripts already read and write; nothing new is invented on
the cold side. Caps are starting values, to be set from real file sizes.

| Kind | Direction | File | Cap |
|---|---|---|---|
| `pubkey` | cold → hot | `cold-public.json` | 16 KiB |
| `snapshot` | hot → cold | `cold-unshielded.snapshot.json` | 4 MiB |
| `zswapfeed` | hot → cold | `cold-zswap.feed.json` | 4 MiB |
| `contractfeed` | hot → cold | `cold-contract.feed.json` | 1 MiB |
| `tx` | cold → hot | `tx.hex` | 1 MiB |
| `receipt` | hot → cold | the submitted transaction's id and block (new, small JSON) | 4 KiB |
| `recipient` | hot → cold | G5: one proposed recipient address (new, small JSON), only when the cold side asks | 1 KiB |
| `cardanoreq` | cold → hot | G6 `ada`: the payment asked for, `{"kind": "cardano-request", "from", "to", "ada"}` (new) | 2 KiB |
| `cunsigned` | hot → cold | G6: `cardano-unsigned.json` (cardano-build) | 256 KiB |
| `cwitness` | cold → hot | G6: `cardano-witness.json` (cardano-sign): one signature, public | 4 KiB |
| `lockreq` | cold → hot | G6 `lock`: `{"kind": "bridge-lock-request", "from", "size", "toShielded", "sealed"}` (new) | 2 KiB |
| `bpending` | hot → cold | G6 `mint`: `bridge-pending.json` (bridge-scan) | 256 KiB |
| `bpayin` | hot → cold | G6 `payout`, `mark-paid`: `bridge-payout-input.json` (bridge-payout-prep; about 70 KB after a few payouts) | 1 MiB |
| `bpayout` | cold → hot | G6 `payout`: `bridge-payout.json`, the payout and the cold share's signature | 64 KiB |
| `settleplan` | cold → hot | G7 `settle`: the round's counts, `{"kind": "bridge-settle-plan", "mint", "pay", "mark"}` (new; 0 to 100 each) | 1 KiB |
| `settlestep` | cold → hot | G7 `settle`: the next act, `{"kind": "bridge-settle-step", "act": "mint"\|"pay"\|"mark"\|"skip"\|"done"}` (new) | 1 KiB |
| `btranche` | cold → hot | G8 `tranche-pay`: `bridge-tranche.json`, 1 to 20 payouts held for later, each signed by the cold share (new) | 256 KiB |

When the `bridge` branch is merged: `bpending`, `bpayin` (hot → cold), `cunsigned` (hot → cold),
`cwitness`, `bpayout` (cold → hot), with the kinds and checks the bridge already has.

## 6. Goals

The person picks a goal on the cold machine and gives its details (recipient, amount). **The
details stay on the cold side**: the hot side learns only the goal's name, and the transaction
when it is signed.

**G0. Status** (no signing)
1. cold → hot: `HELLO status`, `pubkey`
2. hot: `hot-watch` (and `hot-zswap-feed` when the cold transaction list exists); `EVENT` lines while syncing
3. hot → cold: `snapshot` (and `zswapfeed`)
4. cold: shows the balances

**G1. NIGHT transfer** (unshielded)
1. cold → hot: `HELLO transfer`, `pubkey`
2. hot: `hot-watch`, then `snapshot` back
3. cold: `cold-transfer <to> <amount>` builds the transaction and shows its summary, then waits for **SEND**
4. cold → hot: `tx`
5. hot: `sponsor-submit` (its checks; SUBMIT question only if the hot side asks it, section 8)
6. hot → cold: `receipt`

**G2. Shielded transfer:** no public key crosses. The hot side runs `hot-zswap-feed` over its
`cold-shielded-txs.txt` (the payments into the cold shielded address, listed there by hand as now, and
the wallet's own earlier spends) and sends the feed; then as G1, with `cold-shielded-transfer` (SEND,
then it proves locally for minutes); `sponsor-submit` appends the spend to the list, so the next feed
has the change. Any refusal on the cold side, once a session is open, sends ABORT at once.
**A hot step that fails** (2026-12-18, after a preview indexer blip stopped a settle round; helper tests, not yet run
over light): a step that only reads (hot-watch, hot-zswap-feed, hot-contract-feed, bridge-scan, bridge-payout-prep)
rests 15 s and runs again, then 30 s, 3 tries in all, each try shown on both sides (`hot retry: …`). Never a step that
signs or submits: a second try could submit twice. After the third, the hot side sends the reason as an event, then
`ABORT hot-failed`, and the cold side's STOPPED line repeats that reason (`the hot side stopped: after 3 tries, …`).
The scripts' own reasons are more specific too: `hot-contract-feed` names the indexer's HTTP status, a timeout or the
connection error's code (never the URL).

**G3. Wrap / redeem wNIGHT** (goals `wrap` and `redeem`). Wrap: as G1 for the snapshot, then the
hot side runs `hot-contract-feed` (the pinned contract) and sends it, then `cold-deposit` (SEND; proves
about 3 minutes). Redeem: no public key; the zswap feed as G2, then the contract feed, then
`cold-redeem` (SEND; proves about 10 minutes), the NIGHT going to the wallet's own unshielded address
unless `--to`. The contract feed comes last, just before the cold side builds, because any wrap or
redeem on chain makes it stale. `prover-keys/` and `wnight/` are the cold folder's, as by hand.

**G4. Time and wallet checks** (all goals; decided 2026-12-07)
- **Port:** `--port` is optional. With one USB serial adapter it is used and named (`Port: /dev/ttyUSB0 (FTDI ...)`);
  with none or several the tool stops and lists them. The `pair` tests keep both ports as arguments.
- **Wallet panel (cold):** with `COLD_MNEMONIC` set, before the hot side is contacted, `optical_cold.py` runs
  `cold-export-public` in a fresh private folder and `cold-shielded-transfer --address` (the scripts read the phrase;
  the helper still never does) and shows the network and both addresses. With no `cold-public.json` yet it says this
  is the first time, shows what this wallet will use from now on, and saves the file only after **SHARE** (anything
  else stops, nothing sent). With one, its address must be the phrase's, or the goal stops before anything is sent
  (a mistyped phrase or the wrong folder). `status` without the phrase uses the file as it is.
- **Sponsor ahead (hot):** for a goal that submits, the hot side starts `sponsor-sync` in the background as the
  session opens, so the sponsor catches up while the cold side proves. If it reports no saved state (a first sync,
  hours), the session stops at once, before the cold side builds anything, and the sync keeps running. Only one sync
  runs at a time, across sessions; `sponsor-submit` waits for it to end, so the two never share the state file. Its
  progress reaches the cold screen (`sponsor: ...`).
- **Clock:** the hot side sends its time (UTC, and local with its zone) as an event when the session opens and again
  before it waits for `tx.hex`. The cold side compares it with its own clock (the line takes under a second to cross
  at 9600 baud, so 2 s is the noise level), says how far off it is, and above 2 s suggests
  `sudo date --utc --set="+205 seconds"` (stays right however late it is typed) and the absolute form. **It never sets
  the clock itself**: the time comes from the networked machine, which could lie; a wrong clock cannot move funds but
  can make a transaction expire or a feed be refused. Above 5 minutes it warns; it does not stop. A lost event is
  said ("no clock from the hot side this time"), not guessed. The cold scripts already print each `tx.hex`'s expiry.

**G5. Address book** (cold; after G4)
- One book, on the cold USB stick (Tails here keeps nothing in RAM across reboots): `address-book.enc` in the cold
  working folder, or `--book`. **Encrypted and authenticated with a key derived from `COLD_MNEMONIC`** by a small cold
  script (`cold-address-book`), so the hot machine, if the stick ever passes through it, can neither read it nor
  add or change an entry: a changed book fails its check and is not used. One book per cold wallet.
- Entries: a name, then addresses by chain and network, the date added and where from:
  `{"savings": {"midnight-preprod": {"unshielded": ..., "shielded": ..., "dust": ...}, "cardano-preprod": {"address": ...}}}`.
  Lookups are only ever within the goal's chain and network.
- Adding: `optical_cold.py address-add <name> <address> --network <net>` (the prefix gives the chain and kind; Midnight
  prefixes must agree with `--network`; Cardano `addr_test1` / `addr1` must agree with test or main, and only
  `--network` tells Preprod from Preview), or `address-add <name>` with `RECIPIENT_MNEMONIC` set: every address that
  phrase gives (Midnight unshielded, shielded and DUST; Cardano account 0, address 0) shown together and saved on a
  typed word. **With a typed address `--network` is required: nothing is assumed**, now or when mainnet comes. With a
  phrase nothing needs assuming: it gives the addresses on every network, so all of preview, preprod and mainnet are
  added (decided 2026-12-07), or only `--network`'s; `undeployed` only when asked for. Lookups stay within the goal's
  network, and mainnet goals stay refused by the scripts until `ALLOW_MAINNET=1`.
- Recipient from the hot machine: `transfer --to-from-hot <amount>`; the hot side sends the address given with
  `optical_hot.py --recipient`, or asks for it on the hot terminal at that moment. The cold side checks its form,
  checksum and network, then: **known** shows its name and goes on; **new** says "NEW ADDRESS, proposed by the hot
  machine. Compare all of it with the recipient's own wallet or the person who gave it, not with the hot screen" and
  asks for a name to keep it (or `once`). The ends of an address are not enough: they are what an attacker matches.
  The cold script's own summary before SEND is unchanged.
- **As built (2026-12-07):** `cold-address-book` (`read`, `write`, `derive`): HKDF-SHA256 over the BIP-39 seed (the
  passphrase counts) with a fresh salt, AES-256-GCM with a fresh IV, the header as additional data; `read` and `write`
  load only the address codecs (0.3 s), `derive` loads the wallet SDK. An existing book must open before it is
  written over, so another wallet's book is never replaced. Every Midnight entry is decoded for its own network and
  kind before it is sealed. `tools/addresses.py` checks form, checksum, kind and network first (Bech32m for Midnight,
  Bech32 and the header byte for Cardano) and refuses any other `mn_` type unshown (`mn_shield-esk` is a secret
  key). Commands: `address-add` (typed: ADD after the address is shown whole and in groups), `address-list`,
  `address-remove` (REMOVE). A name never replaces an address, and an address is never under two names. A recipient
  can be a name (`transfer bob 5000000`; `redeem --to bob`); a typed address that is in the book shows its name.
  Since 2026-12-18 the name also reaches the script's own summary, the one its word answers: the helper passes
  `--name <name>` (display only; checked against the book's name rule; the address stays what is checked and
  signed) to cold-transfer, cold-shielded-transfer, cold-redeem, bridge-burn and cardano-sign (`ada`), which show
  `("bob" in the address book)` after the address (core/recipientname.ts; helper tests, not yet run over light).
  `--to-from-hot` (transfer, shielded, redeem) opens the goal as `<goal>-to-from-hot`: the hot side sends
  `recipient` (`{"kind", "address"}`) from `--recipient` when it is of the kind asked, otherwise asks on its terminal
  (a wrong kind or network is refused there and asked again). The cold side refuses another network or kind with
  ABORT `bad-recipient`; a known address shows its name; a new one is shown whole and in groups, then a name keeps
  it (`from: hot`), `once` uses it, nothing stops the session. `derive` works out every network asked for in one run
  (about 6 s: it loads the wallet SDK), gets `RECIPIENT_MNEMONIC` and not the cold phrase; the book's runs get the cold phrase and not the recipient's.
  The Cardano address of a phrase (built 2026-12-07) comes from the same `derive` run, with the bridge's Cardano
  library: the CIP-1852 base address (account 0, address 0, as Lace and Eternl show it) on `cardano-preprod` and
  `cardano-mainnet`, never `cardano-preview`. It comes from the phrase's entropy without a passphrase, as Cardano
  wallets make it, so with `RECIPIENT_PASSPHRASE` set (or `RECIPIENT_SEED`, which has no phrase) no Cardano address is
  given: the cold side says so and the address must be typed. Checked against cardano-sign `--address` for the same
  phrase and against CIP-19's test vectors (preprod and mainnet). **Not stopped:** an older copy of the same wallet's book put back in place of the current
  one opens (it is missing the newest entries; nothing can be added or changed that way).

**G6. Bridge and ADA** (phase L5, after `bridge` is merged): mint, burn, payout and mark-paid as goals,
with the relay's output as the hot answer and the Cardano witness or payout as the cold reply; and `ada`, a plain
Cardano transfer (`cardano-build` hot, `cardano-sign` cold with SIGN, `cardano-submit` hot). The wallet panel gains
the rows these use: the cold Cardano address (`COLD_CARDANO_MNEMONIC`; `cardano-sign` needs an `--address` option),
the operator's public values (`BRIDGE_OPERATOR_MNEMONIC`), and, from `bridge-config.json`, the 2-of-2 lock address
and the fee wallet address (the fee wallet is the hot share: its key never comes to the cold side). Each public file
the cold side makes (`bridge-operator.json`, like `cold-public.json`) is made, checked against its phrase and shared
on SHARE the same way. One phrase for both chains is possible (set both variables) but means one leak loses both.
  **As built so far (2026-12-07): `ada`**, after `bridge` was merged into `optical`. `optical_cold.py ada <recipient>
  <amount>`: `cardano-sign --address` gives the address of `COLD_CARDANO_MNEMONIC`, kept in `cold-cardano.json` (saved on
  SHARE the first time, checked against the phrase after); the recipient is an `addr_test1…` address or a name with a
  `cardano-preprod` address in the book. Unlike the Midnight goals the hot side has to be told the payment, since it
  builds the transfer: `cardanoreq` carries from, to and amount. The cold side then runs `cardano-sign … --expect-to
  <to> --expect-ada <amount>`, new options with which it refuses anything but exactly that one payment, in ADA, besides
  change (on top of its existing checks), so a hot machine that builds another payment gets no signature. Only the
  signature crosses back; `cardano-submit` answers its own SUBMIT as `sponsor-submit` does (`--confirm-submit` asks).
  No sponsor and no Midnight network are involved. Each cold script now gets only its own phrase: `cardano-sign` gets
  `COLD_CARDANO_MNEMONIC` without `COLD_MNEMONIC`, and the Midnight scripts get the reverse.
  **The bridge goals, as built (2026-12-07).** Run in the cold bridge folder (its own `bridge-config.json`, `prover-keys/`,
  `bridge/`), always on Midnight preview; the hot side answers them only when started with `--bridge` in its bridge
  folder (with `MIDNIGHT_NETWORK=preview`). Every bridge goal first shows the panel rows from this machine's own config:
  the lock address, the token, the fee wallet (the hot share's address, shown by its key hash: a base address cannot be
  worked out from that alone) and the Midnight contract. The hot side never sends a config.
  - `lock <1|10|100> [--to <shielded preview address or name>]` (`COLD_CARDANO_MNEMONIC`; `COLD_MNEMONIC` too for the
    default destination, this wallet's own shielded address). **The destination is sealed on the cold side**
    (`bridge-seal`, new: the operator's public key from the cold config) and sent with the request; the hot side builds
    the lock with that seal (`bridge-lock --sealed`, new); `cardano-sign --expect-lock <config> --expect-size
    --expect-sealed` (new) refuses anything but one payment of exactly that size of the token to the config's lock
    address, at most 5 ADA beside it, and exactly that lock metadata. So a hostile hot machine cannot have the mint
    go to its own address: before this, the seal was made hot, and the cold signer could not read it (only the operator
    sees it, at the mint, after the token is locked).
  - `mint` and `mark-paid` (`BRIDGE_OPERATOR_MNEMONIC`), `burn <size> <addr_test1… or name>` (`COLD_MNEMONIC`): the hot
    side sends `bridge-pending.json` (mint) or the zswap feed (burn) or `bridge-payout-input.json` (mark-paid), then the
    bridge contract's feed; the cold script asks MINT, BURN or MARK; `tx.hex` crosses and the sponsor submits it, as for
    the Midnight goals.
  - `payout` (`BRIDGE_OPERATOR_MNEMONIC`): `bridge-payout-input.json` and the contract feed; `bridge-payout` asks PAY and
    signs with the cold share; `bridge-payout.json` crosses; `bridge-payout-submit` adds the hot share and submits
    (its SUBMIT answered as `cardano-submit`'s).
  - **The operator panel row:** `bridge-operator` works out the operator's public values from the phrase; they must be
    the ones in `bridge-config.json` (a wrong phrase stops before the hot side is contacted); `bridge-operator.json`
    is saved on SHARE the first time and checked after.
  - **One phrase per script:** `cold-*` and `bridge-burn` get `COLD_MNEMONIC` only, `cardano-sign` `COLD_CARDANO_MNEMONIC`
    only, the operator's scripts `BRIDGE_OPERATOR_MNEMONIC` only. On the hot side `BRIDGE_HOT_MNEMONIC` goes only to
    `bridge-payout-prep` and `bridge-payout-submit`.
  The Cardano address of a recipient phrase: `address-add <name>` with `RECIPIENT_MNEMONIC` (G5, above).

**G7. Settle: one operator round** (phase L5b, planned 2026-12-14; built 2026-12-16; **passed over light 2026-12-17**,
README T65). The bridge goals are one act each,
because in a real bridge the user and the operator are different people. The operator's three acts (mint, payout,
mark-paid) are grouped by **role**, not by direction, into one goal: `optical_cold.py settle`, with the operator phrase
only on the cold side and `BRIDGE_HOT_MNEMONIC` on the hot side. It does whatever is pending, in this order:
  1. **mint** every lock with enough Cardano confirmations (the scan's rule) and not yet minted;
  2. **pay** every burn waiting in the contract and not yet paid on Cardano (`bridge-payout`'s check of earlier
     payouts' sealed burn ids);
  3. **mark** every burn paid on Cardano and not yet marked, including the payouts step 2 just made, once the hot side
     sees them on chain.
- Each act keeps its own word (MINT, PAY, MARK), its own summary and its own check, exactly as the single goals do:
  settle is a loop over them, not a new consent. The cold side shows the round's plan first (n mints, n payouts,
  n marks) and the hot side never adds work to it after that.
- **One call at a time:** every mint and mark changes the bridge contract's state, so each is submitted and the hot side
  sends a fresh contract feed before the next is built (about 4 min of proving per mint, 1 per mark).
- **Stopping halfway is safe** and needs no new recovery: the next settle skips minted locks, paid burns (it reports
  "paid on Cardano, not marked yet") and marked ones, as the single goals already do.
- **Mixed order:** within a round the pending mints and payouts are taken in random order, not oldest first, so the
  order of the work does not repeat the order of the locks and burns (`BRIDGE-DESIGN.md` section 7, timing).
- **No settle on demand:** a round is run on the operator's own schedule, never triggered by a lock or a burn. On a real
  network a lock followed by a settle minutes later links the two; for the tests on Preprod and Preview it is harmless.
- **Not combined with the user's acts:** `lock` and `burn` stay goals of their own with the user's phrases only, so the
  operator phrase is never in the same terminal as a user wallet's.
- **The books first:** before any work the round checks, with one bridged size (`BRIDGE-DESIGN.md` section 7),
  **lock coins held on Cardano = units outstanding + pending mints + pending payouts** (the scan gives the left side, the
  contract's counts and the two queues the right) and stops if they differ: a lost lock, a double mint or a payout
  never marked shows here first.
- **At most n payouts per round** (`--max-payouts n`, default all): with n = 1 and rounds on the operator's schedule,
  the pending-payout queue becomes the user's delay without another cold step (for the operator who also burns, G8).
- Done when: over light, one settle round that pays and marks a burn, and one that mints a lock (or one doing both).
  **Done 2026-12-17** (Tails, `--secrets`): round 1 minted a lock; then a lock and a burn to `bob` from the address
  book; round 2 did all three, mint (`00824a9b…`), payout (Cardano `ba458ee9…`) and mark (`00930f37…`), with the books
  balanced both times (1 = 0 + 1 + 0; 2 = 0 + 1 + 1). Found on the way: a burn needs tUSDM already minted, so a first
  test with no bridged tUSDM is lock → settle → burn → settle; and a mistyped `--book` passed for an empty book (now a
  stop naming the path).
- **As built (2026-12-16):**
  - **The plan:** a new cold script, `bridge-plan`, reads the scan, the payout input and the contract feed with the
    operator's keys (it signs nothing and asks nothing), lists the locks to mint, the burns to pay and the burns to
    mark, and checks the books (`core/bridgesettle.ts`, unit tested). Exit 4 when they do not balance: the round stops
    before any act. The plan file stays on the cold machine; the hot side gets only the counts.
  - **The acts:** `bridge-mint --lock <tx#i>` and `bridge-payout --burn <id>` take the item the round chose (exit 3 if
    it is no longer waiting: skipped). The order is shuffled with `random.SystemRandom`. Marks come last, as many as
    the earlier marks plus this round's payouts; `bridge-mark-paid` takes the first paid burn, and when none is left
    (a payout not listed yet) the marks end and the next settle picks it up.
  - **Two new message kinds**, cold → hot: `settleplan` (the counts, once) and `settlestep` (`mint`, `pay`, `mark`,
    then `skip` or `done`). The hot side refuses a step beyond the counts. Each act gets fresh files: a contract feed,
    and for payouts and marks a payout input.
  - **Waiting for a call to land:** `sponsor-submit` returns once it has submitted, not once the call is in a block.
    After a submitted mint or mark the hot side reads the contract feed again (every 10 s, up to 10 min) until the
    state differs from the one that call was built on; if it never does, the round stops there.
  - **Stopping:** any word not typed, a failed submit or a refusal ends the session on both sides; the cold side shows
    what the round did (`Round: n minted, n paid out, n marked.`).
  - **Young locks** (added 2026-12-17, after T65; **passed over light the same day**, README T66: a settle 3 blocks
    after a lock balanced with it as young and did nothing; the next round minted it): a lock fewer than the scan's depth blocks
    deep used to make the books differ and stop the whole round, payouts included. `bridge-scan` now lists such locks
    apart (`young`, with their depth; no extra transfer, the scan is sent anyway), `bridge-plan` counts them in the
    books (held = outstanding + pending mints + pending payouts + young) and shows each one ("6 of 10 blocks"), and a
    later round mints them. The hot side's list is not taken on trust: a young lock counts only if the payout input's
    lock coins hold that coin with that amount, one of the sizes, not also listed as deep, younger than the depth;
    anything else stops the plan. A wait-and-poll round was rejected: feeds resent over light every few minutes, and a
    round that waits for a lock ties the mint's time to it.

**G8. Tranche: a scheduled unbridge** (phase L5c, planned 2026-12-14; being built from 2026-12-17: the pre-signed
payouts first, see "As built so far" below). For moving many units of the one
bridged size out with the timing spread (`BRIDGE-DESIGN.md` section 7: hold, then burn one unit at a time; the
amount never varies, the time does). Burns and Cardano payouts cannot be built ahead and kept: a burn refers to a
coin-tree root the ledger accepts for one hour (`past_roots`) and to the contract state, which every burn changes; a
payout spends particular coins. So the work comes in **tranches**:
  1. **Schedule (hot, no secret):** the hot side proposes a random plan, for example 10 units as tranches of 3, 2, 3, 2
     on random days, each payout at a random time in the days after its tranche. The person accepts it or asks for
     another; the plan is kept in a file on the hot side (which tranche is next, which burns wait), so neither side has
     to stay running.
  2. **Tranche, part 1: `tranche-burn` (cold, `COLD_MNEMONIC` only):** one summary for the tranche ("3 burns of one
     unit, paid out to B") and **BURN once**; then a pipeline with nobody typing: fresh zswap feed and contract feed →
     prove the burn (10–14 min) → `tx.hex` → the hot side submits and waits for the block → the next burn. Sequential
     by necessity (each burn's proof covers the state after the last). A failed burn is retried with fresh feeds; the
     ones on chain stay done. Its own session; the link may close after it.
  3. **Tranche, part 2: `tranche-pay` (cold, operator phrase only), any time later** (the burns wait in the contract;
     nothing expires; part 2 reads everything fresh): **pre-signed payouts** (below), one summary of every payout
     (burn, B, window) and **PAY once**.
  4. **The hot side alone** submits each payout when its window opens, adding the hot share's signature then.
  5. **Later, `settle`** marks every payout made (mark-paid is a contract call: it cannot be built ahead either, and a
     late mark is harmless because payouts are checked against Cardano's record, not the mark).
- **Pre-signed payouts:** a Cardano transaction can carry a validity window (not before slot X, not after slot Y), and
  the 2-of-2 is a native script, so no Plutus time limit applies. `bridge-payout` gains a start time (today its window
  starts now, `--valid-min 120`). Safe to hold on the hot side: it can pay only B, only that amount, and is useless
  without the hot share, which the hot side holds anyway. Each payout uses **its own lock coins and fee-wallet coins**,
  which the hot side reserves; if one is spent elsewhere, or a protocol change lands before the window, that payout
  fails harmlessly and is signed again. **To be verified on Preprod before it is relied on.**
- **Reminders:** when part 1's last burn is in a block, the hot side shows a desktop notification once (`notify-send`,
  if there is a notification daemon) and rings the terminal bell every 5 minutes for the first hour, then stays quiet
  (`--remind 5m,1h`); the cold side rings when its part ends (proving takes long enough to walk away); a failure rings
  with a different pattern.
- **Two parts, two phrases:** the user's phrase and the operator's are never in one terminal (G7). With `--secrets`
  (G9) each goal takes only the one it needs.
- Done when: over light on Preprod and Preview, one tranche of at least 2 burns, its payouts pre-signed, one of them
  submitted by the hot side alone at the opening of its window, then marked by a settle.
- **As built so far** (2026-12-17/18; **a tranche passed over light on Preprod, T67, 2026-12-18**, see README section 4):
  - `buildPayout` (`core/bridgepayout.ts`) takes a window start (`validFromSlot`) and the coins other held payouts
    already spend (`reserved`); with `reserved` it takes one fee coin, not up to ten, and returns the coins it spends.
    `payoutWindow` reads the window back from the transaction.
  - `cold:bridge-payout --start-in <minutes>` (0 to 43200) signs one held payout; `hot:bridge-payout-submit` reads the
    window from the transaction, refuses a closed one, stops before an unopened one (exit 4) or waits with `--wait`.
  - `hot:bridge-fee-split` gives the fee wallet one coin per held payout (hot share alone; only back to itself).
  - `tranche-pay` (2026-12-18; unit and helper tests, not yet run on a network): `cold:bridge-tranche-pay` picks the
    burns and the opening times **on the cold side** (crypto random, at least `--gap` apart; the hot side cannot bias
    them), signs every payout after one PAY, and records them in `bridge-held.json` first; over light
    (`optical_cold.py tranche-pay`) the hot side checks the tranche (`bridge-tranche-submit --check`) and starts
    `bridge-tranche-submit --yes` detached, with its own log; the receipt says HELD. Part 1's schedule on the hot side
    is not needed for this: the cold side chooses the windows.
  - **Paid twice is the risk a held payout brings**, and the cold record (`core/bridgetranche.ts`) is its guard:
    `bridge-plan` counts a held burn as a pending payout but never lists it to pay, `bridge-payout` refuses it and
    leaves its coins alone, until the payout is on Cardano or its window is past by both the hot tip and the cold
    clock. On Tails the record must be kept like the address book.
  - **The hot report** (2026-12-18; unit and helper tests): the hot side files each tranche in `held-tranches/`, and
    `bridge-payout-prep` reports what can still land (`held` in the payout input). The cold side keeps an entry only
    with its own cold share's signature over that transaction, reads everything from the transaction
    (`heldFromReport`), and merges by transaction id into `bridge-held.json` (`mergeHeld`). The two guard each other:
    a cold record lost (a Tails power cut) is covered by an honest hot side; a hot side that leaves one out is caught
    by the cold record. Paid twice needs both at once, and pays only the burn's own address.
  - **Run on Preprod (T67, 2026-12-18):** a tranche of 2 (windows 19 min apart), the cold record moved away and
    rebuilt from the hot report in a `settle` before the windows opened (To pay 0, books balanced), each payout
    submitted alone at its opening and on chain with `invalid_before` equal to it, then both marked.
  - **Windows of their own** (after T67; unit tests): T67's two windows were both exactly `--valid-min` long and their
    openings exactly 19 × 60 slots apart, from one tip: anyone reading `invalid_before` / `invalid_hereafter` could
    group a tranche. `pickWindows` now picks each opening to the second and each length between `--valid-min` and
    twice that (at most 24 h).
  - Next: `tranche-burn` (the burn pipeline) and the reminders. Hiding which burn a payout pays rests on mixing:
    several people's burns in one tranche, a fresh Cardano address per burn, and burns spread in time.

**G9. Secrets on the cold machine** (phase L7, planned 2026-12-14; **`--secrets` and `COLD_CARDANO_PASSPHRASE` built
2026-12-15 and run on Tails the same day**; `cold-keys.enc` not built).

*Run on Tails, 2026-12-15* (a bundle with G9, `~/cold.env` with `COLD_MNEMONIC` and `COLD_CARDANO_MNEMONIC`, nothing
exported, Preprod). Refusals, each before the hot side was contacted: a copy of the file with a wrong
`COLD_CARDANO_PASSPHRASE` derived another address and stopped on `cold-cardano.json`; a `BRIDGE_HOT_MNEMONIC` line was
refused by its line number; `COLD_MNEMONIC` both in the terminal and in the file was refused. Over light, all with
`--secrets`: `status` (3 coins, 14,893 NIGHT); `transfer bob 1000000`, Midnight `0071c3e9…270caa` (block 3,856,092);
`ada` 2 ADA to the bridge's fee wallet, Cardano `5bdb0d3a…aa624e` (block 5,533,100), the panel saying "Cardano passphrase:
none". No warning about the file. Found: the wallet panels said "from the phrase in this terminal" when it came from the
file, and the Cardano panel did not show whether a passphrase is set; both now name the source (`COLD_MNEMONIC in
~/cold.env`) and the passphrase (fixed after the run).
- **`--secrets <file>`** (every goal): the goal reads the named lines itself (`COLD_MNEMONIC`, `COLD_PASSPHRASE`,
  `COLD_CARDANO_MNEMONIC`, `COLD_CARDANO_PASSPHRASE`, `BRIDGE_OPERATOR_MNEMONIC`; never `source`d), hands each script
  only its own (as `only_env` does now), and nothing is exported, so a program started by hand in that terminal never
  sees a phrase. It refuses a file holding `BRIDGE_HOT_MNEMONIC` (the hot share never on the cold machine), and warns
  if the file is inside the bundle folder or readable by others. The owner's routine: create `~/cold.env` in RAM at
  each boot (`umask 077`, `read -rs`, `printf` to the file), outside the bundle folder; gone at shutdown. What remains:
  while the session runs, any program of the `amnesia` user can read it; on an offline Tails running only the bundle
  that is the trust already given to `node_modules`.
- **`cold-keys.enc`** (later, an owner decision): the same named lines encrypted on the stick next to the address book
  (which is sealed with the Midnight wallet's key and so cannot hold that phrase), with its **own passphrase**: scrypt
  or Argon2 and ChaCha20-Poly1305 from `@noble`, already in the bundle. `--secrets cold-keys.enc` asks for the
  passphrase once per goal and decrypts in memory only. One passphrase then guards every key, the operator's too:
  a conscious trade; the paper stays the backup.
- **`COLD_CARDANO_PASSPHRASE`** (the "25th word"), for `cardano-sign` only: the passphrase's **UTF-8 bytes**, the
  trailing newline dropped and nothing else changed (spaces count; no Unicode normalization), passed to
  `Bip32PrivateKey.from_bip39_entropy` where `packages/core/src/cardano.ts` passes an empty one now. Checked
  2026-12-14 with a throwaway phrase and passphrase: `cardano-address` 4.0.2 and `cardano-wallet` v2026-09-16
  (`key from-recovery-phrase Shelley --passphrase from-utf8`, phrase and passphrase on two lines of stdin, or
  `--from-file`) give the same payment key hash as CSL given the UTF-8 bytes; without `--passphrase` a second line is
  refused ("Invalid number of words"). The other formats (`from-mnemonic`, `from-hex`, …) give other bytes and are
  added only if needed. A unit test keeps throwaway reference hashes from `cardano-address`. Before any use:
  `cardano-sign --address` must print the wallet's known first address.
- **Cardano mainnet:** the cold Cardano code has a mainnet switch but runs on Preprod only; mainnet gets its own
  explicit opt-in (as `ALLOW_MAINNET` on the Midnight side) and its own test.

## 7. Software

| Piece | Where | What |
|---|---|---|
| `tools/optical_link.py` | both | The link layer (section 4.1): framing, CRC, selective repeat, sessions. Python stdlib only, so it runs on Tails |
| `tools/optical_file.py` | both | One file by command (phase L2): `get`/`put` (cold), `serve`/`take` (hot) |
| `tools/optical_cold.py` | cold | `status` / `transfer <recipient> <amount>` / `shielded` / `wrap` / `redeem` (`--port` optional): the wallet panel and SHARE first (G4), then starts the session, saves what arrives in `optical-sessions/<time>-<session>/`, runs the cold script there on the person's terminal (it asks for its word; Ctrl-C reaches it), sends only a fresh `tx.hex` from a run that ended well, shows the receipt. Checks the snapshot is this wallet's. Opens the port read-write (the link needs the return path) |
| `tools/optical_hot.py` | hot | In a terminal: waits for sessions, one at a time; runs `hot-watch` and `sponsor-submit` in `optical/<time>-<session>/` with that session's files, echoes their output and sends its latest line to the cold side every 5 s; answers sponsor-submit's SUBMIT question itself unless `--confirm-submit`; sends a receipt (submitted with the id, failed with the reason, or cancelled); runs `sponsor-sync` in the background from the session's start and sends its clock (G4). The hot page may get the same later |
| the cold scripts | cold | **Unchanged.** Their existing prompts are the consent (decision of 2026-12-06), so the cold bundle and its tested pages stay as they are |

**Lean cold bundle.** The QR route's parts are not used by the optical goals: `pylibs/` (OpenCV and NumPy for
`qr_scan.py`, 272 MB with native libraries), the HTML pages in `dist/` (46 MB), `qr_scan.py` and `hot_server.py`.
An `--optical` option of the bundle script leaves them out: about 320 MB less, no native OpenCV on the cold
machine, and `dist/` down to about 1 MB. The full bundle stays the default until the light link has proven itself
on Tails; by hand with a stick still works without QR.

**Bundle updates (phase L6).** Possible over the link as a delta (`dist/` and `tools/`, about a minute or two at
115200 baud in the lean bundle; the full bundle, 267 MB, would take hours). The risk is not the transport: a bundle
built on a compromised hot machine is bad whether it travels by stick or by light, and it runs where the cold phrase
is. What defends is an **independent build**: the same commit built reproducibly elsewhere (CI or a second machine)
gives a manifest (SHA-256 of each file); its hash is read on a third device. Over the link the update lands in a
staging folder, is never run, the cold side shows the manifest hash, and only a typed INSTALL after comparing puts it
in place, keeping the previous one. An exception to rule 3, as a separate command, never part of a goal. The manifest
comes first: it protects the stick route too.

Tests: the link layer over a pair of pseudo-terminals with lost, damaged and repeated lines
injected (as in `serial_test.py selftest`); each goal with stand-in scripts (as `tests-hot/fake-dist`
does for the hot page); then H2 wiring on one machine before any run across the two.

## 8. Decisions for the owner

1. **Hot SUBMIT question:** **decided 2026-12-06: off by default** (the cold word is the consent);
   `optical_hot.py --confirm-submit` asks on the hot machine. **Consent words:** decided the same day: the
   scripts keep their own (SEND, MINT, BURN, PAY, MARK, SIGN), not one SIGN everywhere.
2. **Speed:** the baud for each pair, from `serial_test.py` (suggested: the clean maximum, one step down).
   **Measured 2026-12-10:** 38400 for the Arch/Tails pair (clean to 57600 both ways, H3; section 2).
3. **Quiet timeout:** 2 minutes without any line from the other side (keepalives every 20 s) ends a session.
   A long step does not end it; a cut light path does.
4. **Caps:** confirm the starting caps in section 5 against real file sizes.
5. **The cold and hot pages:** **decided 2026-12-13: frozen.** The pages were for stepping through a goal and moving
   files by QR; the light link does both (`optical_cold.py`, `optical_hot.py`). `dist/cold-page.html`,
   `dist/hot-page.html`, `tools/hot_server.py`, the receiver page and the prover lab stay as they are, on ledger 9,
   with their tests, and get no new features. They are **not ported to ledger 10**: at that hard fork they stop working
   and are removed then. Ledger 10 work on the cold side covers the scripts and their Node proving only (measure time
   and memory in Node on Tails, not in Tor Browser), and the lean `--optical` bundle (L6) leaves the pages out.
   If ledger 10 needs more memory, run the bundle and the prover keys from the USB stick instead of copying them into
   the home folder: Tails keeps the home folder in RAM, so that frees their size (hundreds of MB for the full bundle).
   It does not lower the prover's own peak memory, and never add swap on the stick: proving memory holds secret keys.
   Fallback when the light hardware is not at hand: the command-line QR path (`qr-send`, `tools/qr_scan.py`) or a
   USB stick by hand.

## 9. Phases

| Phase | What | Done when |
|---|---|---|
| L0 | `serial_test.py` and the hardware milestones H1–H3 | **Done**: by wire (2026-12-06) and over light, H1–H3 on 2026-12-10 (working speed 38400; section 2) |
| L1 | `optical_link.py`: link layer and sessions, tested over pseudo-terminals | built: recovers 200 KB with 10 % lost / 5 % damaged / 5 % repeated, and 100 KB at 40 % lost / 10 % damaged; H2 (`optical_link.py pair`) over light done 2026-12-10: 200 KB at 38400 in 98 s, 0 resends |
| L2 | File transfer by command, both directions: `optical_file.py` `get` / `put` on the cold side, `serve` / `take` on the hot side | built: content checked (hex, JSON object, feed kind), output named on the command line only, written whole, never over a file without `--force`; tested over pseudo-terminals. The goals carry their files over the same link (over light since 2026-12-13); `get` / `put` / `serve` / `take` by command are not recorded as run over light |
| L3 | Consent in the cold scripts | **folded into L4** (2026-12-06): every cold script already asks for its word before signing; nothing to add |
| L4 | Goals: `optical_cold.py` and `optical_hot.py` | G0 status, G1 NIGHT transfer, G2 shielded transfer and G3 wrap/redeem built, tested over pseudo-terminals with stand-in scripts; G0 run by wire (2026-12-06) and over light, Arch to Tails at 38400 (2026-12-13). G4 (time and wallet checks) built 2026-12-07, tested over pseudo-terminals with stand-ins; the wallet panel also run offline with the real scripts and a throwaway key (11.7 s on the hot laptop). G5 (address book, recipient from the hot side) built 2026-12-07, tested over pseudo-terminals with stand-ins; the sealing tested in Node, and `derive` checked offline against `cold-export-public` and `cold-shielded-transfer --address` with a throwaway phrase. Done when: one Preprod NIGHT transfer from Tails, started on the cold side, only SEND typed. **Done 2026-12-13** over light (G1, section 2) |
| L5 | Bridge and ADA goals (G6) and their wallet panel rows, after the `bridge` merge | one lock-to-mint round trip and one ADA transfer over light. **Done 2026-12-14** (both, Tails to Arch; section 2). `bridge` merged, `ada` and the bridge goals (lock, mint, burn, payout, mark-paid) built 2026-12-07, tested over pseudo-terminals with stand-ins; `cardano-sign --address`, `--expect-*` and `--expect-lock` with a real `bridge-seal` checked offline with throwaway keys; a recipient phrase's Cardano address (`address-add`) built and checked offline the same day |
| L5b | G7 `settle`: the operator's mint, payout and mark-paid as one round (section 6), after the burn → payout → mark-paid goals have run over light one by one | one settle round over light that pays and marks a burn (and one that mints a lock) Built 2026-12-16 (`bridge-plan`, `--lock`/`--burn`, kinds `settleplan`/`settlestep`); **passed over light 2026-12-17** (T65) |
| L5c | G8 tranche: the hot side's schedule, `tranche-burn` (pipelined, BURN once), `tranche-pay` with pre-signed payouts (validity windows, reserved coins, PAY once), reminders | one tranche over light: at least 2 burns, a pre-signed payout submitted by the hot side alone when its window opens, then marked |
| L7 | **(`--secrets`, `COLD_CARDANO_PASSPHRASE` built and run on Tails 2026-12-15)** G9 secrets: `--secrets <file>` for every goal, `COLD_CARDANO_PASSPHRASE` (UTF-8, as `cardano-address --passphrase from-utf8`), later `cold-keys.enc`; Cardano mainnet as its own opt-in | a goal run with `--secrets ~/cold.env` and nothing exported; `cardano-sign --address` with a passphrase matching `cardano-address` for a throwaway phrase |
| L6 | Bundle: the lean `--optical` bundle; a reproducible build and its manifest; then updates over the link with staging and INSTALL | the manifest hash of a CI build matches a local build of the same commit |
