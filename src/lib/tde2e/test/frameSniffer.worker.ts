// For the loopback test: a receive transform that reads encrypted video frames as they arrive and drops them.
// It counts the frames by their type and the unencrypted prefix size in their last 4 bytes, and their average size.
declare const self: DedicatedWorkerGlobalScope;

export {};

const PREFIX_SIZE_LENGTH = 4;

const countByKey: Record<string, number> = {};
let totalBytes = 0;
let frameCount = 0;

self.addEventListener('rtctransform', ({ transformer }) => {
  void transformer.readable.pipeThrough(new TransformStream<RTCEncodedVideoFrame, RTCEncodedVideoFrame>({
    transform(frame) {
      const data = new Uint8Array(frame.data);
      const prefixSize = new DataView(frame.data).getUint32(data.length - PREFIX_SIZE_LENGTH, true);
      const isClearKeyFrame = (data[0] & 1) === 0;
      const key = `${frame.getMetadata().mimeType} ${frame.type} (clear VP8 bit: ${isClearKeyFrame ? 'key' : 'delta'}),`
        + ` prefix ${prefixSize}`;
      countByKey[key] = (countByKey[key] ?? 0) + 1;
      frameCount++;
      totalBytes += data.length;
    },
  })).pipeTo(transformer.writable);
});

self.addEventListener('message', () => {
  self.postMessage({ countByKey, frameCount, averageFrameSize: frameCount ? Math.round(totalBytes / frameCount) : 0 });
});
