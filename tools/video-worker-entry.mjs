import {
  Input, BufferSource, WEBM, MP4, VideoSampleSink, Output, BufferTarget,
  WebMOutputFormat, Mp4OutputFormat, CanvasSource, canEncodeVideo
} from 'mediabunny';

async function encode({ bytes, format, advanced, edit, maxBytes }) {
  const input = new Input({ source: new BufferSource(bytes), formats: [WEBM, MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !await track.canDecode()) throw Error('无法解码录屏，请尝试原格式直接保存');
    const width = await track.getDisplayWidth();
    const height = await track.getDisplayHeight();
    if (width < 100 || height < 100 || width > 1920 || height > 1080) throw Error('录屏尺寸无效');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    if (format === 'mp4') {
      canvas.width -= width % 2;
      canvas.height -= height % 2;
      if (!await canEncodeVideo('avc', { width: canvas.width, height: canvas.height })) {
        // The host can still transcode WebM with a locally installed FFmpeg.
        format = 'webm';
      }
    }
    const ctx = canvas.getContext('2d', { alpha: false });
    const target = new BufferTarget();
    const output = new Output({
      target, format: format === 'mp4' ? new Mp4OutputFormat() : new WebMOutputFormat()
    });
    const source = new CanvasSource(canvas, {
      codec: format === 'mp4' ? 'avc' : 'vp8',
      bitrate: advanced ? 9_000_000 : 4_500_000,
      latencyMode: 'quality', contentHint: 'detail'
    });
    output.addVideoTrack(source);
    await output.start();
    let written = 0;
    target.on('write', ({ end }) => { written = Math.max(written, end); });
    const sink = new VideoSampleSink(track);
    const first = await track.getFirstTimestamp();
    const start = first + edit.start;
    const end = first + edit.end;
    let previous = -1;
    let progressAt = -Infinity;
    // Respect variable frame timestamps (including pauses) and encoder
    // backpressure. No playback clock or requestAnimationFrame is involved.
    for await (const frame of sink.samples(start, end)) {
      try {
        const timestamp = previous < 0 ? 0 : frame.timestamp - start;
        if (timestamp <= previous || frame.timestamp >= end) continue;
        window.paintRecordingFrame(ctx, canvas.width, canvas.height, edit.colors, edit.radius,
          (x, y, w, h) => frame.draw(ctx, x, y, w, h));
        const duration = Math.min(end, frame.timestamp + (frame.duration || 1 / 30)) - start - timestamp;
        await source.add(timestamp, Math.max(0.000001, duration));
        previous = timestamp;
        if (written > maxBytes) throw Error('视频超过 100MB，请缩短片段');
        if (performance.now() - progressAt > 200) {
          progressAt = performance.now();
          await window.videoJob.update({ progress: Math.floor(timestamp / (end - start) * 100) });
        }
      } finally { frame.close(); }
    }
    if (previous < 0) throw Error('所选片段没有可导出的画面');
    await output.finalize();
    if (target.buffer.byteLength > maxBytes) throw Error('视频超过 100MB，请缩短片段');
    return { bytes: target.buffer, format };
  } finally { input.dispose(); }
}

window.videoJob.take().then(encode).then(
  result => window.videoJob.update(result),
  error => window.videoJob.update({ error: error.message || '视频合成失败' })
);
