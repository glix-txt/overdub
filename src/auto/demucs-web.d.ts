declare module 'demucs-web' {
  type Stereo = { left: Float32Array; right: Float32Array };
  export class DemucsProcessor {
    constructor(options: {
      ort: unknown;
      modelPath?: string;
      sessionOptions?: Record<string, unknown>;
      onProgress?: (p: { progress: number; currentSegment: number; totalSegments: number }) => void;
      onLog?: (...a: unknown[]) => void;
    });
    loadModel(pathOrBuffer?: string | ArrayBuffer): Promise<unknown>;
    separate(left: Float32Array, right: Float32Array): Promise<{ drums: Stereo; bass: Stereo; other: Stereo; vocals: Stereo }>;
  }
}

// onnxruntime-web's package exports don't point at its types; they are onnxruntime-common's.
declare module 'onnxruntime-web/webgpu' {
  export * from 'onnxruntime-common';
}
