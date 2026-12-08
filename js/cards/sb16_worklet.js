/**
 * SoundBlaster 16 & OPL3 AudioWorklet Processor
 * Runs on the WebAudio rendering thread to synthesize 18-channel OPL2/OPL3 FM music
 * alongside linearly-resampled 8-bit/16-bit mono/stereo SB16 DMA & direct PCM audio.
 */

import { Opl3Chip } from './opl3_synth.js';

const PCM_RING_SIZE = 32768; // stereo frames

class Sb16AudioProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.opl = new Opl3Chip(sampleRate);

        // Stereo PCM Ring Buffer
        this.pcmL = new Float32Array(PCM_RING_SIZE);
        this.pcmR = new Float32Array(PCM_RING_SIZE);
        this.readIdx = 0;
        this.writeIdx = 0;
        this.availableFrames = 0;
        this.fracPos = 0;
        this.srcSampleRate = 22050;
        this.lastL = 0;
        this.lastR = 0;

        // Mixer Gains
        this.masterGain = 1.0;
        this.voiceGain = 1.0;
        this.fmGain = 1.0;

        this.port.onmessage = (ev) => {
            const msg = ev.data;
            if (!msg) return;

            switch (msg.type) {
                case 'oplWrite':
                    this.opl.writeReg(msg.reg, msg.val);
                    break;
                case 'oplReset':
                    this.opl.reset();
                    break;
                case 'oplSyncRegs':
                    this.opl.reset();
                    if (msg.regs) {
                        for (let r = 0; r < msg.regs.length; r++) {
                            if (msg.regs[r] !== 0) {
                                this.opl.writeReg(r, msg.regs[r]);
                            }
                        }
                    }
                    break;
                case 'pcmChunk':
                    this.enqueuePcm(msg.left, msg.right, msg.sampleRate);
                    break;
                case 'mixer':
                    if (typeof msg.masterGain === 'number') this.masterGain = msg.masterGain;
                    if (typeof msg.voiceGain === 'number') this.voiceGain = msg.voiceGain;
                    if (typeof msg.fmGain === 'number') this.fmGain = msg.fmGain;
                    break;
                case 'clearPcm':
                    this.readIdx = 0;
                    this.writeIdx = 0;
                    this.availableFrames = 0;
                    this.fracPos = 0;
                    this.lastL = 0;
                    this.lastR = 0;
                    break;
            }
        };
    }

    enqueuePcm(left, right, srcRate) {
        if (!left || left.length === 0) return;
        if (srcRate > 0) this.srcSampleRate = srcRate;

        const len = left.length;
        // Prevent buffer overrun by dropping oldest unread samples if nearly full
        if (this.availableFrames + len >= PCM_RING_SIZE - 1) {
            const drop = (this.availableFrames + len) - (PCM_RING_SIZE - 2);
            this.readIdx = (this.readIdx + drop) % PCM_RING_SIZE;
            this.availableFrames = Math.max(0, this.availableFrames - drop);
        }

        for (let i = 0; i < len; i++) {
            this.pcmL[this.writeIdx] = left[i];
            this.pcmR[this.writeIdx] = right ? right[i] : left[i];
            this.writeIdx = (this.writeIdx + 1) % PCM_RING_SIZE;
        }
        this.availableFrames += len;
    }

    process(inputs, outputs) {
        const output = outputs[0];
        if (!output || output.length === 0) return true;

        const outL = output[0];
        const outR = output[1] || output[0];
        const numFrames = outL.length;

        outL.fill(0);
        if (outR !== outL) outR.fill(0);

        // 1. Render OPL2/OPL3 FM Synthesis
        const effectiveFmGain = this.fmGain * this.masterGain;
        if (effectiveFmGain > 0.001) {
            this.opl.renderStereo(outL, outR, numFrames, effectiveFmGain);
        }

        // 2. Mix linearly-resampled SB16 PCM DMA/Direct stream
        const effectiveVoiceGain = this.voiceGain * this.masterGain;
        if (this.availableFrames > 0 && effectiveVoiceGain > 0.001) {
            const step = this.srcSampleRate / sampleRate;
            for (let i = 0; i < numFrames; i++) {
                if (this.availableFrames <= 0) break;

                const idx0 = this.readIdx;
                const idx1 = this.availableFrames > 1 ? (idx0 + 1) % PCM_RING_SIZE : idx0;
                const sL = this.pcmL[idx0] + (this.pcmL[idx1] - this.pcmL[idx0]) * this.fracPos;
                const sR = this.pcmR[idx0] + (this.pcmR[idx1] - this.pcmR[idx0]) * this.fracPos;
                this.lastL = sL;
                this.lastR = sR;

                outL[i] += sL * effectiveVoiceGain;
                if (outR !== outL) outR[i] += sR * effectiveVoiceGain;

                this.fracPos += step;
                while (this.fracPos >= 1.0 && this.availableFrames > 0) {
                    this.fracPos -= 1.0;
                    this.readIdx = (this.readIdx + 1) % PCM_RING_SIZE;
                    this.availableFrames--;
                }
            }
        }

        // 3. Soft clamp to [-1, 1]
        for (let i = 0; i < numFrames; i++) {
            if (outL[i] > 1.0) outL[i] = 1.0;
            else if (outL[i] < -1.0) outL[i] = -1.0;
            if (outR !== outL) {
                if (outR[i] > 1.0) outR[i] = 1.0;
                else if (outR[i] < -1.0) outR[i] = -1.0;
            }
        }

        return true;
    }
}

registerProcessor('sb16-audio-processor', Sb16AudioProcessor);
