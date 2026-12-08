# Video Hub YouTube (yt-dlp 2026.12.06)

What Video Hub needs to play YouTube links. The MGU Store installs it **with Video Hub** under
`/var/opt/mgu-video-ytdlp/current/`; Video Hub finds `yt-dlp` there after its `PATH` and `data/bin`.
No services, units or system changes.

- **`ytdlp.pyz`**: the official yt-dlp release 2026.12.06 (zipapp, sha256-pinned in `build.sh`),
  reduced to `yt_dlp`, `yt_dlp_ejs` and `__main__.py`, precompiled for Python 3.12. Pure Python.
- **`qjs`**: QuickJS-ng 0.18.0, a static x86-64 JavaScript engine (2.5 MB, MIT, `build_qjs.sh`).
  Since late 2025 YouTube needs a JavaScript runtime to unlock most videos; the car's own Node 8 is too
  old. yt-dlp supports QuickJS directly.
- **`yt-dlp`**: a shell script that runs `ytdlp.pyz` in the Store's Python 3.12 (**mgu-python**,
  `/var/opt/mgu-python/current/bin/python3 -I`) with `--js-runtimes`: **Node.js 22** (`jap-node22`, e.g.
  from RideTube or `JustAnotherPU/mgu-apps`) when it is installed, as it is faster, else the bundled
  `qjs`. QuickJS reads the challenge from a temporary file (`TMPDIR`, else `/tmp`, `/var/tmp`, `/dev/shm`).
  No config files, no cache.
- **Requires** only `mgu-python` 1.0.2, from the MGU Store's own source: no extra source to add.
- The same idea RideTube (JustAnotherPU/ridetube) runs on the car: yt-dlp in mgu-python.
- YouTube changes now and then and yt-dlp follows: a new yt-dlp here is a new version of this tool
  (`build.sh`). Host checks: yt-dlp picks Node or QuickJS as its runtime, and YouTube's solver
  (yt-dlp-ejs) runs the same in QuickJS as in Node. **Not run on a car yet**, nor against YouTube itself.

sha256 of `ytdlp.pyz`: `f2bf4a354f3c2016002183ec4840ca44ab9909033aafb4fce527abd8f7bcee54`
sha256 of `qjs`: `486d25c50a143abc1e82fbf4a7ebc60698d5422d36ec108e1c6661d7e13f3ff8`

Licences: yt-dlp and yt-dlp-ejs: `LICENSE`; QuickJS-ng: `QUICKJS-LICENSE` (MIT, source: tag `v0.18.0`,
commit `d7215b0ad3fc2c562e8317fd9bca058fd4863804`, https://github.com/quickjs-ng/quickjs, unmodified).
