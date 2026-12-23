// One peak per 100 ms, independent of worklet packet boundaries.
let kernel: { buffer: Int16Array; peak: (n: number) => number } | undefined;
if (typeof WebAssembly !== "undefined") {
  void fetch("./peaks.wasm")
    .then((r) => r.arrayBuffer())
    .then((b) => WebAssembly.instantiate(b))
    .then(({ instance }) => {
      const api = instance.exports as unknown as {
        memory: WebAssembly.Memory;
        input(): number;
        peak(n: number): number;
      };
      kernel = { buffer: new Int16Array(api.memory.buffer, api.input(), 1600), peak: api.peak };
    })
    .catch(() => {
      /* Offline or Wasm disabled: use equivalent JS. */
    });
}

export class Waveform {
  private count = 0;
  private maximum = 0;
  append(samples: Int16Array, out: number[]) {
    for (let i = 0; i < samples.length;) {
      const n = Math.min(1600 - this.count, samples.length - i);
      if (kernel) {
        kernel.buffer.set(samples.subarray(i, i + n));
        this.maximum = Math.max(this.maximum, kernel.peak(n));
      } else {
        for (let j = i; j < i + n; j++) this.maximum = Math.max(this.maximum, Math.abs(samples[j]));
      }
      this.count += n;
      i += n;
      if (this.count === 1600) this.flush(out);
    }
  }
  flush(out: number[]) {
    if (this.count) out.push(Math.min(100, Math.round(Math.sqrt(this.maximum / 32768) * 115)) / 100);
    this.count = this.maximum = 0;
  }
}
