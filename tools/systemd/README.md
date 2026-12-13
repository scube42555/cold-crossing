# Daily sponsor sync (hot machine only)

The sponsor's sync reads every zswap and DUST event since its last save: after a week away that is a long wait at the
last step of a goal. This timer runs `sponsor-sync` once a day, so a session only has a day's events to catch up.

- `../sponsor-sync-daily.sh`: reads `SPONSOR_MNEMONIC` and `BLOCKFROST_PROJECT_ID` from the repository's `.env` at run
  time (those two lines only; the file is never sourced and nothing is printed), picks Node 22 from nvm, and runs
  `node dist/sponsor-sync.js` on Preprod. It **does nothing** while a sponsor script, `optical_hot.py` or the hot page
  server is running: two writers of the sponsor's saved state would clobber it.
- `optical_hot.py` in turn never starts its own background sync while another one runs in its folder, and
  `sponsor-submit` waits for it to finish.
- `cold-crossing-sponsor-sync.service` / `.timer`: systemd **user** units, daily at 04:00 (missed runs happen soon after
  the laptop is back, with up to 15 minutes' random delay). Low CPU and disk priority.

The secrets stay where they already are (`.env`, mode 600, ignored by git); the journal gets sponsor-sync's usual
output, which holds no secret (the Blockfrost token is redacted, the phrase is never printed). Hot machine only: the
cold machine never runs this.

## Install

```
chmod 600 .env
mkdir -p ~/.config/systemd/user
cp tools/systemd/cold-crossing-sponsor-sync.{service,timer} ~/.config/systemd/user/
# if the repository is not at ~/cardano/midnight/dev/cold-crossing, edit ExecStart in the .service first
systemctl --user daemon-reload
systemctl --user enable --now cold-crossing-sponsor-sync.timer
```

Try it once now, and read what it did:

```
systemctl --user start cold-crossing-sponsor-sync.service
journalctl --user -u cold-crossing-sponsor-sync.service -n 30 --no-pager
systemctl --user list-timers cold-crossing-sponsor-sync.timer
```

User units run only while you are logged in. To have it run while logged out as well:
`loginctl enable-linger "$USER"`.

## Remove

```
systemctl --user disable --now cold-crossing-sponsor-sync.timer
rm ~/.config/systemd/user/cold-crossing-sponsor-sync.{service,timer}
systemctl --user daemon-reload
```

## Not covered

- Running `npm run hot:sponsor-submit` **by hand** while the timer's sync is running: check first with
  `systemctl --user status cold-crossing-sponsor-sync.service` (or `pgrep -af sponsor-sync`).
- Other networks: set `Environment=MIDNIGHT_NETWORK=preview` in a copy of the service, with that network's sponsor.
