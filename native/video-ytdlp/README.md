# Video Hub YouTube (yt-dlp 2026.12.06)

What Video Hub needs to play YouTube links. The MGU Store installs it under
`/var/opt/mgu-video-ytdlp/current/`; Video Hub finds `yt-dlp` there after its `PATH` and
`data/bin`. No services, units or system changes.

- **`ytdlp.pyz`**: the official yt-dlp release 2026.12.06 (zipapp, sha256-pinned in `build.sh`),
  reduced to `yt_dlp`, `yt_dlp_ejs` and `__main__.py`, precompiled for Python 3.12. Pure Python.
- **`yt-dlp`**: a small shell script that runs it in the Store's Python 3.12 (**mgu-python**,
  `/var/opt/mgu-python/current/bin/python3 -I`) with `--js-runtimes node:<Node 22>`: since late 2025
  YouTube needs a JavaScript runtime to unlock most videos, and the car's own Node 8 is too old, so
  this uses **jap-node22** (`/var/opt/jap-node22/current/bin/node`). No config files, no cache.
- **Requires** `mgu-python` 1.0.2 (the Store's own source) and `jap-node22` 22.23.4. jap-node22 comes
  from the source **`JustAnotherPU/mgu-apps`** (Releases): add it once in the MGU Store.
- **Optional for Video Hub:** local videos do not need it, so Video Hub installs without it.
  Install *Video Hub YouTube (yt-dlp)* from this source to play YouTube links.
- The same setup RideTube (JustAnotherPU/ridetube) runs on the car: yt-dlp in mgu-python, Node 22 for
  the challenges.
- YouTube changes now and then and yt-dlp follows: a new yt-dlp here is a new version of this tool
  (`build.sh`). Not run on a car yet in this form.

sha256 of `ytdlp.pyz`: `f2bf4a354f3c2016002183ec4840ca44ab9909033aafb4fce527abd8f7bcee54`
