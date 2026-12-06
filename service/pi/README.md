# The Pi's wake script, for photos

The photos runner's machine suspends itself when idle, and nothing outside the LAN can reach it. The Raspberry Pi that
already wakes the podpipes runner does this too: it runs a second instance of the same script, unchanged, against the
photos Worker. The script (`/opt/podpipes-wake/podpipes-wake.py`, from `../../../podpipes/service/pi/`) holds one
WebSocket open to `<PODPIPES_URL>/wake` (outbound HTTPS only). The Worker pushes `{"wake": true, "reason": "..."}` when
the runner is wanted, and each one sends a Wake-on-LAN magic packet; while the want stays it resends at most once a
minute. The Pi pings every 15 seconds and reconnects if nothing arrives for 45. The Worker says its current answer when
a socket opens, so a reconnect loses nothing, and nothing polls.

The Worker answers yes when the runner is not online (no ping within 45 seconds, no held wait, no report) and there is
work it could claim now. See `../../cloud/README.md`, "Waking the runner's machine". The photos site's status screen
shows under Runner whether the Pi is connected and whether a wake is wanted.

## Settings

The variables keep their `PODPIPES_` names because the script is the same. `/etc/photos-wake.env`, owned by root with
mode 600 (systemd reads it before dropping to the service user):

    PODPIPES_URL=https://photos.frew.co
    PODPIPES_WAKE_TOKEN=the value of the photos Worker's WAKE_TOKEN secret
    PODPIPES_WAKE_MAC=aa:bb:cc:dd:ee:ff
    # optional
    PODPIPES_WAKE_BROADCAST=255.255.255.255

`PODPIPES_WAKE_MAC` is the MAC address of the machine the photos runner runs on (the same machine as podpipes' runner,
or another one).

Set the secret on the Worker, in `cloud/`, and paste the same value into the env file:

    openssl rand -base64 32
    npx wrangler secret put WAKE_TOKEN

It is not the runner's token and it opens nothing but `/wake`. Check it from anywhere:

    curl -H "Authorization: Bearer $TOKEN" https://photos.frew.co/wake

which answers `{"wake":false,"reason":"..."}` or `{"wake":true,...}`.

## Install

On a Pi that already runs podpipes-wake, the script and the `podpipes-wake` user are there:

    sudo install -m 644 photos-wake.service /etc/systemd/system/
    sudo install -m 600 /dev/null /etc/photos-wake.env && sudo $EDITOR /etc/photos-wake.env
    sudo systemctl daemon-reload && sudo systemctl enable --now photos-wake
    journalctl -u photos-wake -f

A Pi without it first needs podpipes' install (`../../../podpipes/service/pi/README.md`): the user and the script.

## Update

Updating the script is podpipes' business (`sudo install -m 755 podpipes-wake.py /opt/podpipes-wake/`); then restart both
units: `sudo systemctl restart podpipes-wake photos-wake`.
