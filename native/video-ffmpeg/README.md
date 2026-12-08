# Video Hub Decoder (FFmpeg 7.1.6)

The decoder Video Hub needs and the head unit does not have. The MGU Store installs it
with Video Hub under `/var/opt/mgu-video-ffmpeg/current/ffmpeg`; Video Hub looks there
after its `PATH` and its own `data/bin`. No services, units or system changes: removing
the tool removes the file.

- **Static x86-64 binary**, no shared libraries needed (built for Linux 3.2 and newer).
- **Only what Video Hub uses:** MP4/MOV, MKV/WebM, AVI, MPEG-TS, FLV, HLS containers;
  H.264, HEVC, VP8, VP9, MPEG-4 / MPEG-2, MJPEG video; AAC, MP3, Opus, Vorbis, AC-3 /
  E-AC-3, FLAC, ALAC, PCM audio; scale / fps filters; raw video and S16LE output;
  HTTPS through OpenSSL (for YouTube streams via Video Hub's loopback proxy).
  No encoders except raw video / PCM, no devices, no ffprobe / ffplay.
- **Not included:** AV1 (software AV1 would need libdav1d) and HDR tone mapping.
- **Software decoding** on the CPU. Video Hub asks for 640 x 360 at 15 fps, so this stays
  light; the head unit's GPU decoder is not used here.

Host checks before release (2026-12-08): H.264/AAC MP4, VP9/Opus WebM and HEVC MKV
decoded with Video Hub's exact arguments in an empty environment (`env -i`); HTTPS
input against a local TLS server. **Not yet run on a car.**

## Licence and source

FFmpeg is LGPL-3.0-or-later in this configuration (`--enable-version3`, because of
OpenSSL 3 / Apache-2.0); see `COPYING.LGPLv3` (which refers to `COPYING.GPLv3`).
Statically linked: OpenSSL 3.0.13 (Apache-2.0, `OPENSSL-copyright.txt`) and zlib 1.3
(zlib licence, `ZLIB-copyright.txt`), from Ubuntu 24.04's `libssl-dev 3.0.13-0ubuntu3.16`
and `zlib1g-dev 1:1.3.dfsg-3.1ubuntu2.3`; glibc 2.39 static.

Corresponding source: FFmpeg tag `n7.1.6`, commit
`bfc1195a2bc9b3d88cd4d1fddfb23193a6ef08ee`, unmodified, at
https://github.com/FFmpeg/FFmpeg/tree/n7.1.6. `build.sh` here is the exact configure
line and rebuilds the binary.

sha256 of `ffmpeg`: `5e4a684e59a0b3a1fbca6a45b4ef71c0079b9bfdd9b150ad82d76727a6cc731f`
