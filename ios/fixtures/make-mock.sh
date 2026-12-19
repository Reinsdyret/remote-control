#!/bin/sh
# Regenerates ios/fixtures/mock.h264: the looped video for `bridge.py --mock`.
# Phone-like portrait 590x1278, 4 s at 30 fps, H.264 High, no B-frames, keyframe every 30 frames,
# Annex-B with SPS/PPS in front of every keyframe and an AUD per access unit (video.py splits on it).
set -eu
cd "$(dirname "$0")"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i "color=c=0x16202e:s=590x1278:r=30:d=4" \
  -f lavfi -i "testsrc2=s=590x120:r=30:d=4" \
  -f lavfi -i "color=c=white:s=90x90:r=30:d=4" \
  -filter_complex "[0][1]overlay=0:0[a];[a][2]overlay=x='(W-w)*(0.5+0.5*sin(2*PI*t/4))':y='600+500*t/4':eval=frame,\
drawbox=x=40:y=200:w=110:h=110:c=0x3b82f6:t=fill,drawbox=x=240:y=200:w=110:h=110:c=0x22c55e:t=fill,\
drawbox=x=440:y=200:w=110:h=110:c=0xf59e0b:t=fill,drawbox=x=40:y=380:w=110:h=110:c=0xef4444:t=fill,\
drawbox=x=240:y=380:w=110:h=110:c=0xa855f7:t=fill,drawbox=x=440:y=380:w=110:h=110:c=0x14b8a6:t=fill,\
drawbox=x=195:y=1240:w=200:h=10:c=0xdddddd:t=fill,format=yuv420p" \
  -c:v libx264 -profile:v high -preset medium -bf 0 -g 30 -keyint_min 30 -sc_threshold 0 -threads 1 \
  -b:v 1200k -maxrate 1500k -bufsize 1500k -x264-params aud=1:repeat-headers=1 \
  -f h264 mock.h264
ls -l mock.h264
