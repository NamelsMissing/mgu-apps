# GameStation Game Storage 0.1.0

The car gives every OAP app a fixed disk quota on `/var/opt`: GameStation gets about 120 MB (`repquota`: 122792 KB for its uid). A Nintendo DS game of 512 MB, a PlayStation or Neo Geo CD image does not fit. The write stopped at the quota with `EDQUOT`, which Node 8 reports as `UNKNOWN`, so the phone showed `unknown` and then `connection lost`.

This tool keeps the large games outside that quota:

- `mgu-gamestation-storage.service` runs `server.js` as `nobody`, which has no disk quota, with the app group 12202 (`tm_oap_app`). This is the same arrangement as the audio service.
- The games are in `/var/opt/mgu-gamestation-games/roms/<console>/`. Folders have mode 2750 and files 0640, both owned by `nobody:12202`. GameStation and its cores read them directly. Only the service writes and deletes there.
- Before the start, `ExecStartPre=+` (systemd 237 on the MGU) creates and owns the folder as root.
- GameStation talks to `/run/mgu-gamestation-storage/store.sock` (0660, app group). Each connection carries one request as JSON lines:
  - `put` with console, file name and size, followed by exactly that many bytes. The service answers with the staged temporary file. GameStation checks the image and then sends `commit` or `discard`.
  - `delete` removes a game.
  - `info` returns the free space.
- The service only accepts console names of 2–12 letters or digits and plain file names (no folders, no hidden files, a 2–4 character extension), files up to 1 GiB. It always leaves 2 GiB free on `/var/opt`, which the car shares with everything else.
- An upload that ends before `commit` is removed. Temporary files from a cut upload are removed when the service starts.

GameStation 0.19.0 requires this tool. It sends disc games (DS, PlayStation, N64, PC Engine CD, Neo Geo, Neo Geo CD, Mega-CD) to it when the phone gives the size, which Safari and Chrome always do. Smaller cartridge games stay in the app's own folder. Without the service GameStation keeps working with the app folder and says on the phone page that large games need this tool.

Uninstalling the tool leaves `/var/opt/mgu-gamestation-games` and the games in it. To free the space, delete the games on the phone page first, or remove the folder as root.

`tests/gamestation_storage.test.js` covers the service, GameStation's client and library, and a phone upload through the controller server. It checks streaming, the staged check, refused names and sizes, the free-space reserve, cut uploads, replace, delete and operation without the service.
