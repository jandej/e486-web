/**
 * Creative SoundBlaster 16 Modular Card
 * Features:
 * - DSP v4.05 emulation: 8-bit/16-bit single-cycle & auto-init DMA playback,
 *   mono/stereo, signed/unsigned, SB16 0xB0-0xCF commands, time constant & direct rate,
 *   direct 8-bit DAC, pause/continue/exit auto-init, test/ID/copyright commands
 * - Dual-channel 8237 DMA integration (8-bit DMA1/0/3 and 16-bit DMA5/6/7) + IRQ 5/7/10
 * - SoundBlaster 16 Mixer (0x224/0x225) with Master/Voice/FM gain & IRQ/DMA setup registers
 * - Full Yamaha YM3812 (OPL2) & YMF262 (OPL3) 18-channel / 4-op FM synthesis
 *   via dedicated AudioWorkletProcessor (with automatic main-thread fallback)
 * - Accurate OPL Timer 1 (80us) & Timer 2 (320us) hardware detection
 */

import { AdapterCard } from './adapter_card.js';
import { Opl3Chip } from './opl3_synth.js';

const SB16_COPYRIGHT = 'COPYRIGHT (C) CREATIVE TECHNOLOGY LTD, 1992.\0';
const NOMINAL_CPU_HZ = 7200000; // Matches ~120,000 cycles/frame @ 60 FPS

export class SoundBlasterCard extends AdapterCard {
    constructor(config = {}) {
        super(Object.assign({
            id: 'soundblaster_card',
            name: 'Creative SoundBlaster 16',
            shortName: 'SB16 OPL3',
            slotType: 'ISA-16',
            category: 'Audio',
            description: '16-bit SoundBlaster 16 audio card (DSP 4.05, 8/16-bit DMA, Mixer) with Yamaha YMF262 OPL3 stereo FM synthesis.',
            pcbColor: '#1a3c5a',
            accentColor: '#d4af37',
            jumpers: {
                baseAddress: 0x220, // 0x220, 0x240, 0x260, 0x280
                irq: 5,             // IRQ 2(9), 5, 7, 10
                dma8: 1,            // DMA 0, 1, 3
                dma16: 5            // DMA 5, 6, 7
            }
        }, config));

        // DSP State
        this.dspReset = 0;
        this.dspReadBuffer = [];
        this.dspCmd = 0;
        this.dspParams = [];
        this.dspParamsNeeded = 0;
        this.dspSampleRate = 22050;
        this.dspBlockSize = 2048;
        this.dspSpeakerOn = true;
        this.dspTestReg = 0;
        this.dspDmaId = 0xAA;

        // IRQ Pending Flags
        this.irq8Pending = false;
        this.irq16Pending = false;

        // Active DMA Transfer State
        this.dmaActive = false;
        this.dmaPaused = false;
        this.dmaIs16Bit = false;
        this.dmaAutoInit = false;
        this.dmaStereo = false;
        this.dmaSigned = false;
        this.dmaIsInput = false;
        this.dmaBlockSamples = 0;
        this.dmaBlockRemaining = 0;
        this.dmaSampleAccum = 0;

        // Mixer Registers
        this.mixerIndex = 0;
        this.mixerRegs = new Uint8Array(256);
        this.resetMixer();

        // OPL2 / OPL3 Dual-Bank State (0x388..0x38B & base+0x00..0x03, base+0x08..0x09)
        this.oplIndex0 = 0;
        this.oplIndex1 = 0;
        this.opl = new Opl3Chip(44100);
        this.oplTimers = {
            t1Preset: 0,
            t2Preset: 0,
            t1Mask: false,
            t2Mask: false,
            t1Running: false,
            t2Running: false,
            t1Expired: false,
            t2Expired: false,
            t1StartUs: 0,
            t2StartUs: 0
        };

        // Direct 8-bit DAC staging buffer
        this.directPcmBuffer = [];

        // Web Audio state
        this.audioCtx = null;
        this.masterGain = null;
        this.workletNode = null;
        this.workletReady = false;
        this.workletFailed = false;
        this.fallbackNode = null;
        this.fallbackPcmQueue = [];
        this.fallbackReadPos = 0;
        this.fallbackSrcRate = 22050;
    }

    onReset() {
        super.onReset();
        this.dspReset = 0;
        this.dspReadBuffer = [];
        this.dspCmd = 0;
        this.dspParams = [];
        this.dspParamsNeeded = 0;
        this.dspSampleRate = 22050;
        this.dspBlockSize = 2048;
        this.dspSpeakerOn = true;
        this.dspTestReg = 0;
        this.dspDmaId = 0xAA;

        this.irq8Pending = false;
        this.irq16Pending = false;
        if (this.bus) this.bus.lowerIRQ(this.jumpers.irq);

        this.stopDma();
        this.resetMixer();

        this.oplIndex0 = 0;
        this.oplIndex1 = 0;
        this.opl.reset();
        this.resetOplTimers();
        this.directPcmBuffer = [];

        if (this.workletNode) {
            this.workletNode.port.postMessage({ type: 'oplReset' });
            this.workletNode.port.postMessage({ type: 'clearPcm' });
            this.syncMixerToAudio();
        }
    }

    resetMixer() {
        this.mixerRegs.fill(0);
        this.mixerRegs[0x04] = 0xEE; // Voice volume L/R max
        this.mixerRegs[0x22] = 0xEE; // Master volume L/R max
        this.mixerRegs[0x26] = 0xEE; // FM volume L/R max
        this.mixerRegs[0x30] = 0xF8; // SB16 Master L
        this.mixerRegs[0x31] = 0xF8; // SB16 Master R
        this.mixerRegs[0x32] = 0xF8; // SB16 Voice L
        this.mixerRegs[0x33] = 0xF8; // SB16 Voice R
        this.mixerRegs[0x34] = 0xF8; // SB16 MIDI/FM L
        this.mixerRegs[0x35] = 0xF8; // SB16 MIDI/FM R
        this.syncMixerRegsFromJumpers();
    }

    syncMixerRegsFromJumpers() {
        const irqMap = { 2: 0x01, 9: 0x01, 5: 0x02, 7: 0x04, 10: 0x08 };
        this.mixerRegs[0x80] = irqMap[this.jumpers.irq] || 0x02;
        this.mixerRegs[0x81] = (1 << (this.jumpers.dma8 & 7)) | (1 << (this.jumpers.dma16 & 7));
    }

    resetOplTimers() {
        this.oplTimers = {
            t1Preset: 0,
            t2Preset: 0,
            t1Mask: false,
            t2Mask: false,
            t1Running: false,
            t2Running: false,
            t1Expired: false,
            t2Expired: false,
            t1StartUs: 0,
            t2StartUs: 0
        };
    }

    getIOPortHandlers() {
        const base = this.jumpers.baseAddress;
        return [
            // SB16 Native OPL3 Ports (base + 0x00..0x03)
            { port: base + 0x00, read: () => this.readOplStatus(), write: (_, val) => { this.oplIndex0 = val & 0xff; } },
            { port: base + 0x01, read: () => 0x00, write: (_, val) => this.writeOplData(0, val) },
            { port: base + 0x02, read: () => this.readOplStatus(), write: (_, val) => { this.oplIndex1 = val & 0xff; } },
            { port: base + 0x03, read: () => 0x00, write: (_, val) => this.writeOplData(1, val) },

            // SoundBlaster Mixer (0x224 / 0x225)
            { port: base + 0x04, read: () => this.mixerIndex, write: (_, val) => { this.mixerIndex = val & 0xff; } },
            { port: base + 0x05, read: () => this.readMixer(this.mixerIndex), write: (_, val) => this.writeMixer(this.mixerIndex, val & 0xff) },

            // DSP Reset (0x226)
            {
                port: base + 0x06,
                read: () => 0xff,
                write: (_, val) => {
                    val &= 0xff;
                    if (val === 1) {
                        this.dspReset = 1;
                    } else if (this.dspReset === 1 && val === 0) {
                        this.dspReset = 0;
                        this.dspCmd = 0;
                        this.dspParams = [];
                        this.dspParamsNeeded = 0;
                        this.stopDma();
                        this.irq8Pending = false;
                        this.irq16Pending = false;
                        if (this.bus) this.bus.lowerIRQ(this.jumpers.irq);
                        this.dspReadBuffer = [0xAA]; // DSP Ready signature
                        this.pulseActivity();
                    }
                }
            },

            // Mirrored OPL2 FM ports at SB base (0x228 / 0x229)
            { port: base + 0x08, read: () => this.readOplStatus(), write: (_, val) => { this.oplIndex0 = val & 0xff; } },
            { port: base + 0x09, read: () => 0x00, write: (_, val) => this.writeOplData(0, val) },

            // DSP Read Data (0x22A)
            {
                port: base + 0x0A,
                read: () => {
                    this.pulseActivity();
                    return this.dspReadBuffer.length > 0 ? this.dspReadBuffer.shift() : 0xff;
                },
                write: () => {}
            },

            // DSP Write Command / Buffer Status (0x22C)
            {
                port: base + 0x0C,
                read: () => 0x00, // Ready for write (bit 7 = 0)
                write: (_, val) => this.writeDspPort(val & 0xff)
            },

            // DSP Read Buffer Status / 8-bit IRQ Ack (0x22E)
            {
                port: base + 0x0E,
                read: () => {
                    this.ackIrq(false);
                    return this.dspReadBuffer.length > 0 ? 0x80 : 0x00;
                },
                write: () => {}
            },

            // DSP 16-bit IRQ Ack (0x22F)
            {
                port: base + 0x0F,
                read: () => {
                    this.ackIrq(true);
                    return 0xff;
                },
                write: () => {}
            },

            // AdLib / OPL3 Primary & Secondary Ports (0x388..0x38B)
            { port: 0x388, read: () => this.readOplStatus(), write: (_, val) => { this.oplIndex0 = val & 0xff; } },
            { port: 0x389, read: () => 0x00, write: (_, val) => this.writeOplData(0, val) },
            { port: 0x38A, read: () => this.readOplStatus(), write: (_, val) => { this.oplIndex1 = val & 0xff; } },
            { port: 0x38B, read: () => 0x00, write: (_, val) => this.writeOplData(1, val) }
        ];
    }

    getIRQLines() {
        return [this.jumpers.irq];
    }

    getDMALines() {
        return [this.jumpers.dma8, this.jumpers.dma16];
    }

    /* ======================================================================
     * MIXER REGISTERS (0x224 / 0x225)
     * ====================================================================== */

    readMixer(reg) {
        if (reg === 0x82) {
            return (this.irq8Pending ? 0x01 : 0) | (this.irq16Pending ? 0x02 : 0);
        }
        return this.mixerRegs[reg];
    }

    writeMixer(reg, val) {
        this.pulseActivity();
        if (reg === 0x00) {
            this.resetMixer();
            this.syncMixerToAudio();
            return;
        }
        this.mixerRegs[reg] = val;

        if (reg === 0x80) {
            const bitToIrq = { 0x01: 9, 0x02: 5, 0x04: 7, 0x08: 10 };
            for (const bit of Object.keys(bitToIrq)) {
                if (val & Number(bit)) {
                    this.jumpers.irq = bitToIrq[bit];
                    this.applyJumpers();
                    break;
                }
            }
        } else if (reg === 0x81) {
            for (const ch8 of [0, 1, 3]) {
                if (val & (1 << ch8)) { this.jumpers.dma8 = ch8; break; }
            }
            for (const ch16 of [5, 6, 7]) {
                if (val & (1 << ch16)) { this.jumpers.dma16 = ch16; break; }
            }
            this.applyJumpers();
        }

        // Sync SBPro <-> SB16 volume mirrors
        if (reg === 0x22) {
            this.mixerRegs[0x30] = ((val >> 4) & 0x0F) << 4;
            this.mixerRegs[0x31] = (val & 0x0F) << 4;
        } else if (reg === 0x04) {
            this.mixerRegs[0x32] = ((val >> 4) & 0x0F) << 4;
            this.mixerRegs[0x33] = (val & 0x0F) << 4;
        } else if (reg === 0x26) {
            this.mixerRegs[0x34] = ((val >> 4) & 0x0F) << 4;
            this.mixerRegs[0x35] = (val & 0x0F) << 4;
        }

        this.syncMixerToAudio();
    }

    getMixerGains() {
        const masterL = (this.mixerRegs[0x30] >> 3) / 31;
        const masterR = (this.mixerRegs[0x31] >> 3) / 31;
        const voiceL = (this.mixerRegs[0x32] >> 3) / 31;
        const voiceR = (this.mixerRegs[0x33] >> 3) / 31;
        const fmL = (this.mixerRegs[0x34] >> 3) / 31;
        const fmR = (this.mixerRegs[0x35] >> 3) / 31;

        return {
            masterGain: (masterL + masterR) * 0.5,
            voiceGain: this.dspSpeakerOn ? (voiceL + voiceR) * 0.5 : 0,
            fmGain: (fmL + fmR) * 0.5
        };
    }

    syncMixerToAudio() {
        if (this.workletNode) {
            this.workletNode.port.postMessage(Object.assign({ type: 'mixer' }, this.getMixerGains()));
        }
    }

    /* ======================================================================
     * DSP COMMAND ENGINE & IRQ MANAGEMENT
     * ====================================================================== */

    raiseDspIrq(is16Bit) {
        if (is16Bit) this.irq16Pending = true;
        else this.irq8Pending = true;
        if (this.bus) this.bus.raiseIRQ(this.jumpers.irq);
    }

    ackIrq(is16Bit) {
        if (is16Bit) this.irq16Pending = false;
        else this.irq8Pending = false;

        if (!this.irq8Pending && !this.irq16Pending && this.bus) {
            this.bus.lowerIRQ(this.jumpers.irq);
        }
    }

    writeDspPort(val) {
        this.pulseActivity();

        if (this.dspParamsNeeded > 0) {
            this.dspParams.push(val);
            if (this.dspParams.length >= this.dspParamsNeeded) {
                const cmd = this.dspCmd;
                const params = this.dspParams;
                this.dspCmd = 0;
                this.dspParams = [];
                this.dspParamsNeeded = 0;
                this.executeDspCommand(cmd, params);
            }
            return;
        }

        // Determine parameter count for DSP command
        this.dspCmd = val;
        this.dspParams = [];

        if (val >= 0xB0 && val <= 0xCF) {
            this.dspParamsNeeded = 3; // mode, len_lo, len_hi
            return;
        }

        switch (val) {
            case 0x10: // Direct 8-bit sample
            case 0x40: // Set time constant
            case 0xE0: // DSP Identification
            case 0xE2: // DMA Identification
            case 0xE4: // Write Test Register
                this.dspParamsNeeded = 1;
                break;

            case 0x14: // 8-bit Single-Cycle DMA
            case 0x16: // 2-bit ADPCM
            case 0x17: // 2-bit ADPCM + ref
            case 0x41: // Set Output Sample Rate
            case 0x42: // Set Input Sample Rate
            case 0x48: // Set DMA Block Size
            case 0x74: // 4-bit ADPCM
            case 0x75: // 4-bit ADPCM + ref
            case 0x76: // 2.6-bit ADPCM
            case 0x77: // 2.6-bit ADPCM + ref
                this.dspParamsNeeded = 2;
                break;

            default:
                this.dspParamsNeeded = 0;
                this.executeDspCommand(val, []);
                break;
        }
    }

    executeDspCommand(cmd, params) {
        // SB16 16-bit (0xB0..0xBF) & 8-bit (0xC0..0xCF) DMA Commands
        if (cmd >= 0xB0 && cmd <= 0xCF) {
            const is16Bit = (cmd & 0xF0) === 0xB0;
            const autoInit = !!(cmd & 0x04);
            const isInput = !!(cmd & 0x08);
            const mode = params[0];
            const stereo = !!(mode & 0x20);
            const signed = !!(mode & 0x10);
            const count = ((params[2] << 8) | params[1]) + 1;

            this.startDmaTransfer({
                is16Bit,
                autoInit,
                isInput,
                stereo,
                signed,
                blockSamples: count
            });
            return;
        }

        switch (cmd) {
            case 0x10: // Direct 8-bit sample output
                this.playDirectSample(params[0]);
                break;

            case 0x14: { // 8-bit Single-Cycle DMA PCM
                const len = ((params[1] << 8) | params[0]) + 1;
                const stereo = !!(this.mixerRegs[0x0E] & 0x02);
                this.startDmaTransfer({
                    is16Bit: false,
                    autoInit: false,
                    isInput: false,
                    stereo,
                    signed: false,
                    blockSamples: len
                });
                break;
            }

            case 0x1C: // 8-bit Auto-Init DMA PCM
            case 0x90: // High-Speed 8-bit Auto-Init DMA PCM
                this.startDmaTransfer({
                    is16Bit: false,
                    autoInit: true,
                    isInput: false,
                    stereo: !!(this.mixerRegs[0x0E] & 0x02),
                    signed: false,
                    blockSamples: this.dspBlockSize || 2048
                });
                break;

            case 0x91: // High-Speed 8-bit Single-Cycle DMA PCM
                this.startDmaTransfer({
                    is16Bit: false,
                    autoInit: false,
                    isInput: false,
                    stereo: !!(this.mixerRegs[0x0E] & 0x02),
                    signed: false,
                    blockSamples: this.dspBlockSize || 2048
                });
                break;

            case 0x16: case 0x17: case 0x74: case 0x75: case 0x76: case 0x77:
            case 0x1F: case 0x7D: case 0x7F: {
                // ADPCM DMA fallback: consume block cleanly and fire completion IRQ
                const len = params.length >= 2 ? (((params[1] << 8) | params[0]) + 1) : (this.dspBlockSize || 512);
                this.startDmaTransfer({
                    is16Bit: false,
                    autoInit: cmd === 0x1F || cmd === 0x7D || cmd === 0x7F,
                    isInput: false,
                    stereo: false,
                    signed: false,
                    blockSamples: len
                });
                break;
            }

            case 0x40: { // Set Time Constant
                const tc = params[0];
                const rate = Math.round(1000000 / Math.max(1, 256 - tc));
                this.dspSampleRate = Math.max(4000, Math.min(48000, rate));
                break;
            }

            case 0x41: // Set Output Sample Rate (MSB, LSB)
            case 0x42: { // Set Input Sample Rate (MSB, LSB)
                const rate = (params[0] << 8) | params[1];
                this.dspSampleRate = Math.max(4000, Math.min(48000, rate));
                break;
            }

            case 0x48: // Set DMA Block Size (LSB, MSB)
                this.dspBlockSize = ((params[1] << 8) | params[0]) + 1;
                break;

            case 0xD0: // Halt 8-bit DMA
            case 0xD5: // Halt 16-bit DMA
                this.dmaPaused = true;
                break;

            case 0xD4: // Continue 8-bit DMA
            case 0xD6: // Continue 16-bit DMA
                this.dmaPaused = false;
                break;

            case 0xD9: // Exit 16-bit Auto-Init DMA
            case 0xDA: // Exit 8-bit Auto-Init DMA
                this.dmaAutoInit = false;
                break;

            case 0xD1: // Speaker On
                this.dspSpeakerOn = true;
                this.syncMixerToAudio();
                break;

            case 0xD3: // Speaker Off
                this.dspSpeakerOn = false;
                this.syncMixerToAudio();
                break;

            case 0xD8: // Speaker Status
                this.dspReadBuffer.push(this.dspSpeakerOn ? 0xff : 0x00);
                break;

            case 0xE0: // DSP Identification
                this.dspReadBuffer.push((~params[0]) & 0xff);
                break;

            case 0xE1: // Get DSP Version (SB16 = v4.05)
                this.dspReadBuffer.push(0x04, 0x05);
                break;

            case 0xE2: { // DMA Identification
                const val = params[0];
                let res = this.dspDmaId;
                for (let i = 0; i < 8; i++) {
                    if ((val >> i) & 1) res = (res + (0x96 ^ (i * 0x11))) & 0xff;
                }
                this.dspDmaId = res;
                break;
            }

            case 0xE3: // Copyright string
                for (let i = 0; i < SB16_COPYRIGHT.length; i++) {
                    this.dspReadBuffer.push(SB16_COPYRIGHT.charCodeAt(i));
                }
                break;

            case 0xE4: // Write Test Register
                this.dspTestReg = params[0];
                break;

            case 0xE8: // Read Test Register
                this.dspReadBuffer.push(this.dspTestReg);
                break;

            case 0xF0: // Sine Generator
                this.dspReadBuffer.push(0xAA);
                break;

            case 0xF2: // Force 8-bit IRQ
                this.raiseDspIrq(false);
                break;

            case 0xF3: // Force 16-bit IRQ
                this.raiseDspIrq(true);
                break;
        }
    }

    startDmaTransfer(opts) {
        this.dmaActive = true;
        this.dmaPaused = false;
        this.dmaIs16Bit = !!opts.is16Bit;
        this.dmaAutoInit = !!opts.autoInit;
        this.dmaIsInput = !!opts.isInput;
        this.dmaStereo = !!opts.stereo;
        this.dmaSigned = !!opts.signed;
        this.dmaBlockSamples = Math.max(1, opts.blockSamples | 0);
        this.dmaBlockRemaining = this.dmaBlockSamples;
        this.dmaSampleAccum = 0;
    }

    stopDma() {
        this.dmaActive = false;
        this.dmaPaused = false;
        this.dmaAutoInit = false;
        this.dmaBlockRemaining = 0;
        this.dmaSampleAccum = 0;
    }

    /**
     * Advance SB16 DMA transfers & OPL timers during CPU execution ticks.
     */
    tick(cycles) {
        if (!this.bus || !this.dmaActive || this.dmaPaused || cycles <= 0) return;

        // Calculate number of DMA transfers due for this cycle slice
        // In SB16, `dmaBlockRemaining` counts individual channel samples (for stereo, 2 transfers per frame).
        const transfersPerSecond = this.dspSampleRate * (this.dmaStereo && this.dmaIs16Bit ? 2 : (this.dmaStereo ? 2 : 1));
        this.dmaSampleAccum += (cycles / NOMINAL_CPU_HZ) * transfersPerSecond;
        const due = Math.floor(this.dmaSampleAccum);
        if (due <= 0) return;
        this.dmaSampleAccum -= due;

        const dmaCh = this.dmaIs16Bit ? this.jumpers.dma16 : this.jumpers.dma8;
        let remainingToPump = due;

        while (remainingToPump > 0 && this.dmaActive) {
            const chunk = Math.min(remainingToPump, this.dmaBlockRemaining, 2048);
            const result = this.bus.dmaTransferBlock(dmaCh, chunk);

            if (result.transfersDone === 0) {
                // DMA channel masked by CPU or not yet armed; avoid spinning infinitely
                break;
            }

            this.pulseActivity();
            if (!this.dmaIsInput && result.bytes.byteLength > 0) {
                this.pushDmaPcmBytes(result.bytes, result.transfersDone);
            }

            this.dmaBlockRemaining -= result.transfersDone;
            remainingToPump -= result.transfersDone;

            if (this.dmaBlockRemaining <= 0) {
                this.raiseDspIrq(this.dmaIs16Bit);
                if (this.dmaAutoInit) {
                    this.dmaBlockRemaining = this.dmaBlockSamples;
                } else {
                    this.dmaActive = false;
                }
            }
        }
    }

    pushDmaPcmBytes(bytes, transferCount) {
        const isStereo = this.dmaStereo;
        const frames = isStereo ? Math.floor(transferCount / 2) : transferCount;
        if (frames <= 0) return;

        const left = new Float32Array(frames);
        const right = new Float32Array(frames);

        if (this.dmaIs16Bit) {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            for (let i = 0; i < frames; i++) {
                if (isStereo) {
                    const rawL = this.dmaSigned ? view.getInt16(i * 4, true) : (view.getUint16(i * 4, true) - 32768);
                    const rawR = this.dmaSigned ? view.getInt16(i * 4 + 2, true) : (view.getUint16(i * 4 + 2, true) - 32768);
                    left[i] = rawL / 32768;
                    right[i] = rawR / 32768;
                } else {
                    const raw = this.dmaSigned ? view.getInt16(i * 2, true) : (view.getUint16(i * 2, true) - 32768);
                    const s = raw / 32768;
                    left[i] = s;
                    right[i] = s;
                }
            }
        } else {
            for (let i = 0; i < frames; i++) {
                if (isStereo) {
                    const bL = bytes[i * 2];
                    const bR = bytes[i * 2 + 1];
                    const sL = this.dmaSigned ? ((bL << 24) >> 24) / 128 : (bL - 128) / 128;
                    const sR = this.dmaSigned ? ((bR << 24) >> 24) / 128 : (bR - 128) / 128;
                    left[i] = sL;
                    right[i] = sR;
                } else {
                    const b = bytes[i];
                    const s = this.dmaSigned ? ((b << 24) >> 24) / 128 : (b - 128) / 128;
                    left[i] = s;
                    right[i] = s;
                }
            }
        }

        // In SBPro 8-bit stereo over single time-constant, frame rate is half of byte rate if programmed via 0x40
        const frameRate = this.dspSampleRate;
        this.sendPcmToAudio(left, right, frameRate);
    }

    playDirectSample(sampleByte) {
        const s = (sampleByte - 128) / 128;
        this.directPcmBuffer.push(s);
        if (this.directPcmBuffer.length >= 128) {
            const arr = new Float32Array(this.directPcmBuffer);
            const right = new Float32Array(arr);
            this.directPcmBuffer = [];
            this.sendPcmToAudio(arr, right, 22050);
        }
    }

    sendPcmToAudio(left, right, sampleRate) {
        if (!this.audioCtx || this.audioCtx.state === 'suspended') return;

        if (this.workletReady && this.workletNode) {
            this.workletNode.port.postMessage(
                { type: 'pcmChunk', left, right, sampleRate },
                [left.buffer, right.buffer]
            );
        } else if (this.fallbackNode) {
            this.fallbackSrcRate = sampleRate;
            this.fallbackPcmQueue.push({ left, right, pos: 0 });
            if (this.fallbackPcmQueue.length > 64) {
                this.fallbackPcmQueue.shift();
            }
        }
    }

    /* ======================================================================
     * OPL2 / OPL3 FM SYNTHESIS & TIMERS (0x388..0x38B)
     * ====================================================================== */

    getNowUs() {
        return typeof performance !== 'undefined' ? performance.now() * 1000 : Date.now() * 1000;
    }

    updateOplTimerFlags() {
        const t = this.oplTimers;
        const now = this.getNowUs();
        if (t.t1Running && !t.t1Expired) {
            const periodUs = (256 - t.t1Preset) * 80;
            if ((now - t.t1StartUs) >= periodUs) {
                t.t1Expired = true;
            }
        }
        if (t.t2Running && !t.t2Expired) {
            const periodUs = (256 - t.t2Preset) * 320;
            if ((now - t.t2StartUs) >= periodUs) {
                t.t2Expired = true;
            }
        }
    }

    readOplStatus() {
        this.updateOplTimerFlags();
        const t = this.oplTimers;
        let status = 0;
        if (t.t1Expired && !t.t1Mask) status |= 0xC0; // IRQ + Timer 1 flag
        if (t.t2Expired && !t.t2Mask) status |= 0xA0; // IRQ + Timer 2 flag
        return status;
    }

    writeOplData(bank, val) {
        this.pulseActivity();
        val &= 0xff;
        const reg = bank === 0 ? this.oplIndex0 : this.oplIndex1;
        const fullReg = (bank << 8) | reg;

        // Handle OPL Timer 1/2 Control in Bank 0
        if (fullReg === 0x002) {
            this.oplTimers.t1Preset = val;
        } else if (fullReg === 0x003) {
            this.oplTimers.t2Preset = val;
        } else if (fullReg === 0x004) {
            if (val & 0x80) {
                this.oplTimers.t1Expired = false;
                this.oplTimers.t2Expired = false;
            } else {
                const now = this.getNowUs();
                this.oplTimers.t1Mask = !!(val & 0x40);
                this.oplTimers.t2Mask = !!(val & 0x20);
                if (val & 0x40) this.oplTimers.t1Expired = false;
                if (val & 0x20) this.oplTimers.t2Expired = false;

                const start1 = !!(val & 0x01);
                const start2 = !!(val & 0x02);
                if (start1 && !this.oplTimers.t1Running) {
                    this.oplTimers.t1StartUs = now;
                }
                if (start2 && !this.oplTimers.t2Running) {
                    this.oplTimers.t2StartUs = now;
                }
                this.oplTimers.t1Running = start1;
                this.oplTimers.t2Running = start2;
            }
        }

        // Always update local Opl3Chip (synchronous state for tests, save states, fallback)
        this.opl.writeReg(fullReg, val);

        // Forward to AudioWorklet thread
        if (this.workletReady && this.workletNode) {
            this.workletNode.port.postMessage({ type: 'oplWrite', reg: fullReg, val });
        }
    }

    /* ======================================================================
     * WEB AUDIO INITIALIZATION (AUDIOWORKLET + FALLBACK)
     * ====================================================================== */

    initAudio(audioCtx, masterGainNode) {
        this.audioCtx = audioCtx;
        this.masterGain = masterGainNode;
        this.opl.setSampleRate(audioCtx.sampleRate || 44100);

        if (audioCtx.audioWorklet && !this.workletReady && !this.workletFailed) {
            const workletUrl = new URL('./sb16_worklet.js', import.meta.url).href;
            audioCtx.audioWorklet.addModule(workletUrl)
                .then(() => {
                    if (!this.audioCtx) return;
                    const node = new AudioWorkletNode(this.audioCtx, 'sb16-audio-processor', {
                        numberOfInputs: 0,
                        numberOfOutputs: 1,
                        outputChannelCount: [2]
                    });
                    node.connect(this.masterGain);
                    this.workletNode = node;
                    this.workletReady = true;

                    // Sync current OPL3 & Mixer state into worklet
                    node.port.postMessage({ type: 'oplSyncRegs', regs: this.opl.regs });
                    this.syncMixerToAudio();
                })
                .catch(() => {
                    this.workletFailed = true;
                    this.setupFallbackProcessor();
                });
        } else if (!audioCtx.audioWorklet) {
            this.setupFallbackProcessor();
        }
    }

    setupFallbackProcessor() {
        if (!this.audioCtx || this.fallbackNode || typeof this.audioCtx.createScriptProcessor !== 'function') return;

        const proc = this.audioCtx.createScriptProcessor(1024, 0, 2);
        proc.onaudioprocess = (ev) => {
            const outL = ev.outputBuffer.getChannelData(0);
            const outR = ev.outputBuffer.getChannelData(1);
            outL.fill(0);
            outR.fill(0);

            const gains = this.getMixerGains();
            const fmGain = gains.fmGain * gains.masterGain;
            if (fmGain > 0.001) {
                this.opl.renderStereo(outL, outR, outL.length, fmGain);
            }

            const voiceGain = gains.voiceGain * gains.masterGain;
            if (voiceGain > 0.001 && this.fallbackPcmQueue.length > 0) {
                const step = this.fallbackSrcRate / (this.audioCtx.sampleRate || 44100);
                for (let i = 0; i < outL.length; i++) {
                    if (this.fallbackPcmQueue.length === 0) break;
                    const head = this.fallbackPcmQueue[0];
                    const idx = Math.floor(head.pos);
                    if (idx < head.left.length) {
                        outL[i] += head.left[idx] * voiceGain;
                        outR[i] += head.right[idx] * voiceGain;
                        head.pos += step;
                    }
                    if (Math.floor(head.pos) >= head.left.length) {
                        this.fallbackPcmQueue.shift();
                    }
                }
            }
        };
        proc.connect(this.masterGain);
        this.fallbackNode = proc;
    }

    onRemove() {
        if (this.workletNode) {
            try { this.workletNode.disconnect(); } catch (_) {}
            this.workletNode = null;
            this.workletReady = false;
        }
        if (this.fallbackNode) {
            try { this.fallbackNode.disconnect(); } catch (_) {}
            this.fallbackNode = null;
        }
        super.onRemove();
    }

    getPcbVisualData() {
        return {
            pcbColor: this.pcbColor,
            chips: [
                { name: 'CT1741 DSP 4.05', x: 25, y: 15, w: 45, h: 30 },
                { name: 'YAMAHA YMF262 OPL3', x: 75, y: 15, w: 40, h: 25 },
                { name: 'YAC512 DAC', x: 120, y: 15, w: 20, h: 20 },
                { name: 'CT1745 MIXER', x: 150, y: 15, w: 30, h: 25 }
            ],
            leds: [
                { name: 'DSP ACT', active: this.activityLed, color: '#ffaa00' },
                { name: 'DMA', active: this.dmaActive && !this.dmaPaused, color: '#00ff66' }
            ],
            bracketConnectors: ['Line Out', 'Mic In', 'DA-15 MIDI/Gameport']
        };
    }

    saveState() {
        return {
            id: this.id,
            jumpers: Object.assign({}, this.jumpers),
            dspReset: this.dspReset,
            dspSampleRate: this.dspSampleRate,
            dspBlockSize: this.dspBlockSize,
            dspSpeakerOn: this.dspSpeakerOn,
            dspTestReg: this.dspTestReg,
            irq8Pending: this.irq8Pending,
            irq16Pending: this.irq16Pending,
            dmaActive: this.dmaActive,
            dmaPaused: this.dmaPaused,
            dmaIs16Bit: this.dmaIs16Bit,
            dmaAutoInit: this.dmaAutoInit,
            dmaStereo: this.dmaStereo,
            dmaSigned: this.dmaSigned,
            dmaIsInput: this.dmaIsInput,
            dmaBlockSamples: this.dmaBlockSamples,
            dmaBlockRemaining: this.dmaBlockRemaining,
            mixerIndex: this.mixerIndex,
            mixerRegs: Array.from(this.mixerRegs),
            oplIndex0: this.oplIndex0,
            oplIndex1: this.oplIndex1,
            oplRegs: Array.from(this.opl.regs)
        };
    }

    loadState(state) {
        if (!state) return;
        this.dspReset = state.dspReset || 0;
        this.dspSampleRate = state.dspSampleRate || 22050;
        this.dspBlockSize = state.dspBlockSize || 2048;
        this.dspSpeakerOn = state.dspSpeakerOn !== undefined ? !!state.dspSpeakerOn : true;
        this.dspTestReg = state.dspTestReg || 0;
        this.irq8Pending = !!state.irq8Pending;
        this.irq16Pending = !!state.irq16Pending;
        this.dmaActive = !!state.dmaActive;
        this.dmaPaused = !!state.dmaPaused;
        this.dmaIs16Bit = !!state.dmaIs16Bit;
        this.dmaAutoInit = !!state.dmaAutoInit;
        this.dmaStereo = !!state.dmaStereo;
        this.dmaSigned = !!state.dmaSigned;
        this.dmaIsInput = !!state.dmaIsInput;
        this.dmaBlockSamples = state.dmaBlockSamples || 0;
        this.dmaBlockRemaining = state.dmaBlockRemaining || 0;

        this.mixerIndex = state.mixerIndex || 0;
        if (state.mixerRegs) this.mixerRegs.set(state.mixerRegs);

        this.oplIndex0 = state.oplIndex0 !== undefined ? state.oplIndex0 : (state.oplIndex || 0);
        this.oplIndex1 = state.oplIndex1 || 0;
        this.opl.reset();
        if (state.oplRegs) {
            for (let r = 0; r < state.oplRegs.length; r++) {
                if (state.oplRegs[r] !== 0) {
                    this.opl.writeReg(r, state.oplRegs[r]);
                }
            }
        }

        if (state.jumpers) {
            Object.assign(this.jumpers, state.jumpers);
            this.applyJumpers();
        }

        if (this.workletReady && this.workletNode) {
            this.workletNode.port.postMessage({ type: 'oplSyncRegs', regs: this.opl.regs });
            this.syncMixerToAudio();
        }
    }
}
