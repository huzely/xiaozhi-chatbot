'use strict';

class XiaozhiPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSize = 960;
    this.ratio = sampleRate / this.targetRate;
    this.sourceBuffer = [];
    this.readPosition = 0;
    this.outputBuffer = [];
    this.levelCounter = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    let peak = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const sample = Number.isFinite(channel[i]) ? channel[i] : 0;
      this.sourceBuffer.push(sample);
      peak = Math.max(peak, Math.abs(sample));
    }

    this.levelCounter += channel.length;
    if (this.levelCounter >= sampleRate / 12) {
      this.port.postMessage({ type: 'level', value: Math.min(1, peak * 4) });
      this.levelCounter = 0;
    }

    while (this.readPosition + 1 < this.sourceBuffer.length) {
      const index = Math.floor(this.readPosition);
      const fraction = this.readPosition - index;
      const left = this.sourceBuffer[index] || 0;
      const right = this.sourceBuffer[index + 1] || left;
      this.outputBuffer.push(left + (right - left) * fraction);
      this.readPosition += this.ratio;

      if (this.outputBuffer.length >= this.frameSize) {
        const int16 = new Int16Array(this.frameSize);
        for (let i = 0; i < this.frameSize; i += 1) {
          const value = Math.max(-1, Math.min(1, this.outputBuffer[i] || 0));
          int16[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
        }
        this.outputBuffer.splice(0, this.frameSize);
        this.port.postMessage({ type: 'pcm', buffer: int16.buffer }, [int16.buffer]);
      }
    }

    const consumed = Math.floor(this.readPosition);
    if (consumed > 0) {
      this.sourceBuffer.splice(0, consumed);
      this.readPosition -= consumed;
    }
    if (this.sourceBuffer.length > sampleRate * 2) {
      this.sourceBuffer = this.sourceBuffer.slice(-Math.ceil(this.ratio * 2));
      this.readPosition = 0;
    }
    return true;
  }
}

registerProcessor('xiaozhi-pcm-processor', XiaozhiPcmProcessor);
