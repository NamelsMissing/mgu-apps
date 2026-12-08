#!/bin/sh
# Rebuilds native/video-ffmpeg/ffmpeg: a static x86-64 FFmpeg with only what Video Hub uses
# (decoders for local files and YouTube streams, raw video / PCM out, TLS through OpenSSL).
# Built on Ubuntu 24.04 x86-64 with gcc 13, nasm, libssl-dev 3.0.13 and zlib1g-dev 1.3 (static .a).
# Source: FFmpeg tag n7.1.6 (commit bfc1195a2bc9b3d88cd4d1fddfb23193a6ef08ee), unmodified.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=${TMPDIR:-/tmp}/mgu-video-ffmpeg-build
rm -rf "$work"; mkdir -p "$work"; cd "$work"
git clone -q --depth 1 --branch n7.1.6 https://github.com/FFmpeg/FFmpeg ffmpeg
cd ffmpeg
test "$(git rev-parse HEAD)" = bfc1195a2bc9b3d88cd4d1fddfb23193a6ef08ee
./configure --disable-everything --disable-autodetect --disable-doc --disable-ffplay --disable-ffprobe --disable-debug \
 --enable-static --disable-shared --pkg-config-flags=--static --extra-ldflags=-static --extra-libs='-ldl -lpthread' \
 --enable-version3 --enable-openssl --enable-zlib \
 --enable-protocol=file,pipe,http,https,tls,tcp,crypto,hls,httpproxy \
 --enable-demuxer=mov,matroska,avi,mpegts,hls,aac,mp3,flv,wav,ogg,webm_dash_manifest,m4v,h264,hevc \
 --enable-decoder=h264,hevc,vp8,vp9,mpeg4,mpeg2video,mpeg1video,msmpeg4v3,mjpeg,aac,aac_latm,mp3,mp3float,mp2,opus,vorbis,ac3,eac3,flac,alac,pcm_s16le,pcm_s24le,pcm_f32le \
 --enable-parser=h264,hevc,vp8,vp9,mpeg4video,mpegvideo,aac,aac_latm,mpegaudio,opus,vorbis,ac3,flac \
 --enable-bsf=vp9_superframe_split,h264_mp4toannexb,hevc_mp4toannexb,null \
 --enable-filter=fps,scale,format,aresample,aformat,null,anull,buffer,abuffer,buffersink,abuffersink,setpts,asetpts,trim,atrim,pad \
 --enable-muxer=rawvideo,pcm_s16le,null \
 --enable-encoder=rawvideo,pcm_s16le,wrapped_avframe \
 --enable-swscale --enable-swresample
make -j"$(nproc)" ffmpeg
install -m 0755 ffmpeg "$here/ffmpeg"
sha256sum "$here/ffmpeg"
