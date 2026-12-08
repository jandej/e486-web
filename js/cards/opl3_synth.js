/**
 * Yamaha YM3812 (OPL2) & YMF262 (OPL3) Pure-JavaScript FM Synthesizer
 * Runs identically in Node.js unit tests, main-thread WebAudio fallback,
 * and inside the SB16 AudioWorkletProcessor.
 *
 * Features:
 * - Dual register banks (0x000..0x1FF): 18 two-operator channels (36 operators)
 * - OPL3 Mode (0x105 bit 0) with 8 waveforms (0..7) & stereo L/R panning (CHA/CHB)
 * - OPL3 4-Operator pairing (0x104 bits 0..5) across all 4 YMF262 algorithms
 * - Hardware ADSR envelope generator (AR, DR, SL, RR, KSR, EGT, KSL, TL)
 * - Operator self-feedback (FB 0..7), global LFO Tremolo (AM) & Vibrato (VIB)
 * - OPL2/OPL3 Rhythm / Percussion Mode (0xBD: BD, SD, TT, CY, HH) with 23-bit LFSR noise
 */

const SLOT_TO_OP = [
    0, 1, 2, 3, 4, 5, -1, -1,
    6, 7, 8, 9, 10, 11, -1, -1,
    12, 13, 14, 15, 16, 17
];

const MULT_TABLE = [
    0.5, 1, 2, 3, 4, 5, 6, 7,
    8, 9, 10, 10, 12, 12, 15, 15
];

// KSL base attenuation table (in dB) indexed by F-Num >> 6 (0..15)
const KSL_ROM = [
    0, 24, 32, 37.5, 40.5, 43.5, 45, 46.5,
    48, 49.5, 51, 52.5, 54, 55.5, 57, 58.5
];

const KSL_SHIFT = [8, 1, 2, 0]; // 0 dB/oct, 3.0 dB/oct, 1.5 dB/oct, 6.0 dB/oct

// 4-operator channel pairing descriptors: [bank0/1 chA, chB, connectionBit]
const FOUR_OP_PAIRS = [
    { chA: 0, chB: 3, bit: 0x01 },
    { chA: 1, chB: 4, bit: 0x02 },
    { chA: 2, chB: 5, bit: 0x04 },
    { chA: 9, chB: 12, bit: 0x08 },
    { chA: 10, chB: 13, bit: 0x10 },
    { chA: 11, chB: 14, bit: 0x20 }
];

const ENV_OFF = 0;
const ENV_ATTACK = 1;
const ENV_DECAY = 2;
const ENV_SUSTAIN = 3;
const ENV_RELEASE = 4;

// Precompute 1024-entry sine lookup for fast waveform evaluation
const SIN_TABLE_SIZE = 1024;
const SIN_TABLE = new Float32Array(SIN_TABLE_SIZE);
for (let i = 0; i < SIN_TABLE_SIZE; i++) {
    SIN_TABLE[i] = Math.sin((i / SIN_TABLE_SIZE) * Math.PI * 2);
}

// Convert OPL rate (0..63) to approximate dB/sec or attack time
function rateToAttackPerSec(effRate) {
    if (effRate <= 0) return 0;
    if (effRate >= 60) return 4000;
    // Standard OPL2 attack doubles speed every +4 rate steps (~11.6s at rate=4 down to ~2.8ms at rate=60)
    return 0.08 * Math.pow(2, effRate / 4);
}

function rateToDbPerSec(effRate) {
    if (effRate <= 0) return 0;
    if (effRate >= 60) return 35000;
    // Decay from 0dB to -96dB: ~40s at rate=4 down to ~39ms at rate=60
    return 1.2 * Math.pow(2, effRate / 4);
}

export class Opl3Chip {
    constructor(sampleRate = 44100) {
        this.sampleRate = sampleRate || 44100;
        this.regs = new Uint8Array(512);
        this.opl3Mode = false;
        this.waveformEnable = false;
        this.fourOpMask = 0;
        this.rhythmReg = 0; // 0xBD
        this.nts = 0;       // 0x08 bit 6

        this.lfsr = 0x7FFFFF;
        this.lfoPhase = 0;

        this.operators = new Array(36).fill(null).map(() => this.createOperator());
        this.channels = new Array(18).fill(null).map((_, idx) => this.createChannel(idx));
    }

    createOperator() {
        return {
            am: false,
            vib: false,
            egt: false,
            ksr: false,
            mult: 1,
            ksl: 0,
            tl: 0,
            ar: 0,
            dr: 0,
            sl: 0,
            rr: 0,
            ws: 0,
            phase: 0,
            envState: ENV_OFF,
            envDb: 96, // 0 = max volume, 96 = silence
            attackGain: 0, // linear 0..1 during attack
            out0: 0,
            out1: 0,
            keyMask: 0 // bit 0 = melody keyOn, bit 1 = rhythm keyOn
        };
    }

    createChannel(idx) {
        const bank = idx >= 9 ? 1 : 0;
        const localCh = idx % 9;
        const opBase = bank * 18 + Math.floor(localCh / 3) * 6 + (localCh % 3);
        return {
            idx,
            opModIdx: opBase,
            opCarIdx: opBase + 3,
            fnum: 0,
            block: 0,
            freqHz: 0,
            keyOn: false,
            fb: 0,
            cnt: 0,
            outLeft: true,
            outRight: true
        };
    }

    setSampleRate(sampleRate) {
        if (sampleRate > 0) this.sampleRate = sampleRate;
    }

    reset() {
        this.regs.fill(0);
        this.opl3Mode = false;
        this.waveformEnable = false;
        this.fourOpMask = 0;
        this.rhythmReg = 0;
        this.nts = 0;
        this.lfsr = 0x7FFFFF;
        this.lfoPhase = 0;
        for (let i = 0; i < 36; i++) {
            this.operators[i] = this.createOperator();
        }
        for (let i = 0; i < 18; i++) {
            this.channels[i] = this.createChannel(i);
        }
    }

    /**
     * Write a register in Bank 0 (0x000..0x0FF) or Bank 1 (0x100..0x1FF).
     */
    writeReg(fullReg, val) {
        fullReg &= 0x1FF;
        val &= 0xFF;
        this.regs[fullReg] = val;

        const bank = (fullReg >> 8) & 1;
        const reg = fullReg & 0xFF;

        if (fullReg === 0x001) {
            this.waveformEnable = !!(val & 0x20);
            return;
        }
        if (fullReg === 0x008) {
            this.nts = (val >> 6) & 1;
            return;
        }
        if (fullReg === 0x104) {
            this.fourOpMask = val & 0x3F;
            return;
        }
        if (fullReg === 0x105) {
            this.opl3Mode = !!(val & 0x01);
            return;
        }
        if (fullReg === 0x0BD) {
            this.updateRhythmMode(val);
            return;
        }

        // Operator registers: 0x20-0x35, 0x40-0x55, 0x60-0x75, 0x80-0x95, 0xE0-0xF5
        if ((reg >= 0x20 && reg <= 0x35) ||
            (reg >= 0x40 && reg <= 0x55) ||
            (reg >= 0x60 && reg <= 0x75) ||
            (reg >= 0x80 && reg <= 0x95) ||
            (reg >= 0xE0 && reg <= 0xF5)) {
            const slotOffset = reg & 0x1F;
            if (slotOffset >= SLOT_TO_OP.length) return;
            const localOp = SLOT_TO_OP[slotOffset];
            if (localOp < 0) return;
            const op = this.operators[bank * 18 + localOp];

            const group = reg & 0xE0;
            if (group === 0x20) {
                op.am = !!(val & 0x80);
                op.vib = !!(val & 0x40);
                op.egt = !!(val & 0x20);
                op.ksr = !!(val & 0x10);
                op.mult = MULT_TABLE[val & 0x0F];
            } else if (group === 0x40) {
                op.ksl = (val >> 6) & 0x03;
                op.tl = val & 0x3F;
            } else if (group === 0x60) {
                op.ar = (val >> 4) & 0x0F;
                op.dr = val & 0x0F;
            } else if (group === 0x80) {
                op.sl = (val >> 4) & 0x0F;
                op.rr = val & 0x0F;
            } else if (group === 0xE0) {
                op.ws = this.opl3Mode ? (val & 0x07) : (this.waveformEnable ? (val & 0x03) : 0);
            }
            return;
        }

        // Channel F-Number low (0xA0..0xA8)
        if (reg >= 0xA0 && reg <= 0xA8) {
            const chIdx = bank * 9 + (reg - 0xA0);
            const ch = this.channels[chIdx];
            ch.fnum = (ch.fnum & 0x300) | val;
            ch.freqHz = (ch.fnum * 49716) / (1 << (20 - ch.block));
            return;
        }

        // Channel Key-On / Block / F-Number high (0xB0..0xB8)
        if (reg >= 0xB0 && reg <= 0xB8) {
            const chIdx = bank * 9 + (reg - 0xB0);
            const ch = this.channels[chIdx];
            ch.fnum = (ch.fnum & 0xFF) | ((val & 0x03) << 8);
            ch.block = (val >> 2) & 0x07;
            ch.freqHz = (ch.fnum * 49716) / (1 << (20 - ch.block));

            const newKeyOn = !!(val & 0x20);
            if (newKeyOn !== ch.keyOn) {
                ch.keyOn = newKeyOn;
                this.triggerChannelKey(chIdx, newKeyOn, 0x01);
            }
            return;
        }

        // Channel Feedback / Connection / Stereo Routing (0xC0..0xC8)
        if (reg >= 0xC0 && reg <= 0xC8) {
            const chIdx = bank * 9 + (reg - 0xC0);
            const ch = this.channels[chIdx];
            ch.fb = (val >> 1) & 0x07;
            ch.cnt = val & 0x01;
            if (this.opl3Mode) {
                // If CHA/CHB are both 0 in OPL3, channel is muted; bit 4 = L, bit 5 = R
                ch.outLeft = !!(val & 0x10);
                ch.outRight = !!(val & 0x20);
            } else {
                ch.outLeft = true;
                ch.outRight = true;
            }
        }
    }

    triggerOperatorKey(op, on, maskBit) {
        const wasOn = op.keyMask !== 0;
        if (on) {
            op.keyMask |= maskBit;
            if (!wasOn) {
                op.phase = 0;
                op.envState = ENV_ATTACK;
                op.attackGain = op.envDb >= 96 ? 0.001 : Math.pow(10, -op.envDb / 20);
            }
        } else {
            op.keyMask &= ~maskBit;
            if (wasOn && op.keyMask === 0 && op.envState !== ENV_OFF) {
                op.envState = ENV_RELEASE;
            }
        }
    }

    triggerChannelKey(chIdx, on, maskBit) {
        // Check if this channel is the primary channel of an active OPL3 4-op pair
        if (this.opl3Mode && this.fourOpMask) {
            for (const pair of FOUR_OP_PAIRS) {
                if ((this.fourOpMask & pair.bit) && pair.chA === chIdx) {
                    const chB = this.channels[pair.chB];
                    const chA = this.channels[pair.chA];
                    this.triggerOperatorKey(this.operators[chA.opModIdx], on, maskBit);
                    this.triggerOperatorKey(this.operators[chA.opCarIdx], on, maskBit);
                    this.triggerOperatorKey(this.operators[chB.opModIdx], on, maskBit);
                    this.triggerOperatorKey(this.operators[chB.opCarIdx], on, maskBit);
                    return;
                }
                if ((this.fourOpMask & pair.bit) && pair.chB === chIdx) {
                    // Secondary 4-op channel ignores direct key triggers
                    return;
                }
            }
        }

        const ch = this.channels[chIdx];
        this.triggerOperatorKey(this.operators[ch.opModIdx], on, maskBit);
        this.triggerOperatorKey(this.operators[ch.opCarIdx], on, maskBit);
    }

    updateRhythmMode(val) {
        const prev = this.rhythmReg;
        this.rhythmReg = val;
        const rhythmOn = !!(val & 0x20);
        const prevOn = !!(prev & 0x20);

        if (!rhythmOn && prevOn) {
            // Release all rhythm operator bits
            for (const opIdx of [12, 15, 13, 16, 14, 17]) {
                this.triggerOperatorKey(this.operators[opIdx], false, 0x02);
            }
            return;
        }
        if (!rhythmOn) return;

        // Bit 4: BD (op12 + op15), Bit 3: SD (op16), Bit 2: TT (op14), Bit 1: CY (op17), Bit 0: HH (op13)
        const bd = !!(val & 0x10);
        if (bd !== !!(prev & 0x10) || !prevOn) {
            this.triggerOperatorKey(this.operators[12], bd, 0x02);
            this.triggerOperatorKey(this.operators[15], bd, 0x02);
        }
        const sd = !!(val & 0x08);
        if (sd !== !!(prev & 0x08) || !prevOn) {
            this.triggerOperatorKey(this.operators[16], sd, 0x02);
        }
        const tt = !!(val & 0x04);
        if (tt !== !!(prev & 0x04) || !prevOn) {
            this.triggerOperatorKey(this.operators[14], tt, 0x02);
        }
        const cy = !!(val & 0x02);
        if (cy !== !!(prev & 0x02) || !prevOn) {
            this.triggerOperatorKey(this.operators[17], cy, 0x02);
        }
        const hh = !!(val & 0x01);
        if (hh !== !!(prev & 0x01) || !prevOn) {
            this.triggerOperatorKey(this.operators[13], hh, 0x02);
        }
    }

    evalWaveform(phaseNorm, ws) {
        const p = phaseNorm - Math.floor(phaseNorm);
        const idx = (p * SIN_TABLE_SIZE) | 0;
        const s = SIN_TABLE[idx & (SIN_TABLE_SIZE - 1)];

        switch (ws) {
            default:
            case 0: // Sine
                return s;
            case 1: // Half-sine
                return p < 0.5 ? s : 0;
            case 2: // Abs-sine
                return s < 0 ? -s : s;
            case 3: // Pulse-sine (quarter-sine)
                return (p < 0.25 || (p >= 0.5 && p < 0.75)) ? (s < 0 ? -s : s) : 0;
            case 4: // Alternating double-freq sine (OPL3)
                return p < 0.5 ? SIN_TABLE[(idx * 2) & (SIN_TABLE_SIZE - 1)] : 0;
            case 5: // Camel double-freq abs-sine (OPL3)
                if (p >= 0.5) return 0;
                {
                    const d = SIN_TABLE[(idx * 2) & (SIN_TABLE_SIZE - 1)];
                    return d < 0 ? -d : d;
                }
            case 6: // Square (OPL3)
                return p < 0.5 ? 1.0 : -1.0;
            case 7: // Derived exponential sawtooth (OPL3)
                return p < 0.5 ? (1.0 - 2.0 * p) : (-2.0 * (p - 0.5));
        }
    }

    computeKslDb(op, ch) {
        if (op.ksl === 0) return 0;
        const f4 = (ch.fnum >> 6) & 0x0F;
        let base = KSL_ROM[f4] - (8 - ch.block) * 6;
        if (base <= 0) return 0;
        return base / KSL_SHIFT[op.ksl];
    }

    computeRateKeyScale(op, ch) {
        const fBit = this.nts ? ((ch.fnum >> 8) & 1) : ((ch.fnum >> 9) & 1);
        const ksn = (ch.block << 1) | fBit;
        return op.ksr ? ksn : (ksn >> 2);
    }

    stepOperatorEnvelope(op, ch, dt) {
        if (op.envState === ENV_OFF) return 0;

        const rks = this.computeRateKeyScale(op, ch);
        const sustainDb = op.sl >= 15 ? 93 : op.sl * 3;

        if (op.envState === ENV_ATTACK) {
            if (op.ar === 0) return 0;
            const effRate = Math.min(63, op.ar * 4 + rks);
            if (effRate >= 60) {
                op.envDb = 0;
                op.envState = ENV_DECAY;
            } else {
                const inc = rateToAttackPerSec(effRate) * dt;
                op.attackGain += inc * (1.05 - op.attackGain);
                if (op.attackGain >= 1.0) {
                    op.attackGain = 1.0;
                    op.envDb = 0;
                    op.envState = ENV_DECAY;
                } else {
                    op.envDb = Math.min(96, -20 * Math.log10(Math.max(0.000016, op.attackGain)));
                }
            }
        } else if (op.envState === ENV_DECAY) {
            const effRate = op.dr === 0 ? 0 : Math.min(63, op.dr * 4 + rks);
            op.envDb += rateToDbPerSec(effRate) * dt;
            if (op.envDb >= sustainDb) {
                op.envDb = sustainDb;
                op.envState = op.egt ? ENV_SUSTAIN : ENV_RELEASE;
            }
        } else if (op.envState === ENV_SUSTAIN) {
            op.envDb = sustainDb;
        } else if (op.envState === ENV_RELEASE) {
            const effRate = op.rr === 0 ? 0 : Math.min(63, op.rr * 4 + rks);
            op.envDb += rateToDbPerSec(effRate) * dt;
            if (op.envDb >= 96) {
                op.envDb = 96;
                op.envState = ENV_OFF;
                return 0;
            }
        }

        const totalDb = op.envDb + op.tl * 0.75 + this.computeKslDb(op, ch);
        if (totalDb >= 96) return 0;
        let amp = Math.pow(10, -totalDb / 20);

        if (op.am) {
            const amDepthDb = (this.rhythmReg & 0x80) ? 4.8 : 1.0;
            const lfoMod = 0.5 * (1 + SIN_TABLE[((this.lfoPhase * 3.7) % 1 * SIN_TABLE_SIZE) | 0]);
            amp *= Math.pow(10, -(amDepthDb * lfoMod) / 20);
        }
        return amp;
    }

    stepOperator(op, ch, phaseModCycles, dt, overridePhase = -1) {
        const amp = this.stepOperatorEnvelope(op, ch, dt);

        let vibFactor = 1.0;
        if (op.vib) {
            const vibCents = (this.rhythmReg & 0x40) ? 0.008 : 0.004;
            vibFactor = 1.0 + vibCents * SIN_TABLE[((this.lfoPhase * 6.1) % 1 * SIN_TABLE_SIZE) | 0];
        }

        op.phase = (op.phase + (ch.freqHz * op.mult * vibFactor) / this.sampleRate) % 1.0;

        if (amp <= 0) {
            op.out1 = op.out0;
            op.out0 = 0;
            return 0;
        }

        const evalPhase = overridePhase >= 0 ? overridePhase : op.phase;
        const val = this.evalWaveform(evalPhase + phaseModCycles, op.ws) * amp;
        op.out1 = op.out0;
        op.out0 = val;
        return val;
    }

    stepNoiseLfsr() {
        const bit = ((this.lfsr ^ (this.lfsr >> 14) ^ (this.lfsr >> 15) ^ (this.lfsr >> 22)) & 1);
        this.lfsr = ((this.lfsr << 1) | bit) & 0x7FFFFF;
        return bit;
    }

    /**
     * Render `numFrames` stereo samples into `outLeft` and `outRight` Float32Arrays,
     * accumulating (adding) scaled by `gain` into the output buffers.
     */
    renderStereo(outLeft, outRight, numFrames, gain = 1.0) {
        const dt = 1.0 / this.sampleRate;
        const rhythmEnabled = !!(this.rhythmReg & 0x20);
        const fourOp = this.opl3Mode ? this.fourOpMask : 0;

        // Determine channels skipped because they are secondary in 4-op mode or handled by rhythm
        let skipMask = 0;
        if (fourOp) {
            for (const pair of FOUR_OP_PAIRS) {
                if (fourOp & pair.bit) skipMask |= (1 << pair.chB);
            }
        }
        if (rhythmEnabled) {
            skipMask |= (1 << 6) | (1 << 7) | (1 << 8);
        }

        // Scale down nicely so polyphonic chords don't clip WebAudio
        const mixScale = gain * 0.22;

        for (let s = 0; s < numFrames; s++) {
            this.lfoPhase = (this.lfoPhase + dt) % 10.0;
            const noiseBit = this.stepNoiseLfsr();

            let accL = 0;
            let accR = 0;

            // 1. Render 4-operator channels (OPL3)
            if (fourOp) {
                for (const pair of FOUR_OP_PAIRS) {
                    if (!(fourOp & pair.bit)) continue;
                    const chA = this.channels[pair.chA];
                    const chB = this.channels[pair.chB];
                    const op1 = this.operators[chA.opModIdx];
                    const op2 = this.operators[chA.opCarIdx];
                    const op3 = this.operators[chB.opModIdx];
                    const op4 = this.operators[chB.opCarIdx];

                    const fbMod = chA.fb > 0 ? ((op1.out0 + op1.out1) * 0.5) * ((1 << chA.fb) / 128) : 0;
                    const o1 = this.stepOperator(op1, chA, fbMod, dt);

                    const alg = chA.cnt | (chB.cnt << 1);
                    let sample = 0;
                    if (alg === 0) {
                        // Op1 -> Op2 -> Op3 -> Op4
                        const o2 = this.stepOperator(op2, chA, o1 * 2.0, dt);
                        const o3 = this.stepOperator(op3, chA, o2 * 2.0, dt);
                        sample = this.stepOperator(op4, chA, o3 * 2.0, dt);
                    } else if (alg === 1) {
                        // Op1 + (Op2 -> Op3 -> Op4)
                        const o2 = this.stepOperator(op2, chA, 0, dt);
                        const o3 = this.stepOperator(op3, chA, o2 * 2.0, dt);
                        const o4 = this.stepOperator(op4, chA, o3 * 2.0, dt);
                        sample = o1 + o4;
                    } else if (alg === 2) {
                        // (Op1 -> Op2) + (Op3 -> Op4)
                        const o2 = this.stepOperator(op2, chA, o1 * 2.0, dt);
                        const o3 = this.stepOperator(op3, chA, 0, dt);
                        const o4 = this.stepOperator(op4, chA, o3 * 2.0, dt);
                        sample = o2 + o4;
                    } else {
                        // Op1 + (Op2 -> Op3) + Op4
                        const o2 = this.stepOperator(op2, chA, 0, dt);
                        const o3 = this.stepOperator(op3, chA, o2 * 2.0, dt);
                        const o4 = this.stepOperator(op4, chA, 0, dt);
                        sample = o1 + o3 + o4;
                    }

                    if (chA.outLeft) accL += sample;
                    if (chA.outRight) accR += sample;
                }
            }

            // 2. Render standard 2-operator channels (and primary 4-op is already skipped if paired? Wait: skipMask only has chB!)
            for (let chIdx = 0; chIdx < 18; chIdx++) {
                if (skipMask & (1 << chIdx)) continue;
                // Also skip chA if it was rendered in 4-op loop
                if (fourOp) {
                    let is4OpPrimary = false;
                    for (const pair of FOUR_OP_PAIRS) {
                        if ((fourOp & pair.bit) && pair.chA === chIdx) {
                            is4OpPrimary = true;
                            break;
                        }
                    }
                    if (is4OpPrimary) continue;
                }

                const ch = this.channels[chIdx];
                const opMod = this.operators[ch.opModIdx];
                const opCar = this.operators[ch.opCarIdx];

                if (opMod.envState === ENV_OFF && opCar.envState === ENV_OFF) continue;

                const fbMod = ch.fb > 0 ? ((opMod.out0 + opMod.out1) * 0.5) * ((1 << ch.fb) / 128) : 0;
                const modVal = this.stepOperator(opMod, ch, fbMod, dt);

                let chOut;
                if (ch.cnt === 1) {
                    // Additive synthesis
                    const carVal = this.stepOperator(opCar, ch, 0, dt);
                    chOut = modVal + carVal;
                } else {
                    // FM synthesis
                    chOut = this.stepOperator(opCar, ch, modVal * 2.0, dt);
                }

                if (ch.outLeft) accL += chOut;
                if (ch.outRight) accR += chOut;
            }

            // 3. Render OPL Rhythm / Percussion (Channels 6, 7, 8)
            if (rhythmEnabled) {
                const ch6 = this.channels[6];
                const ch7 = this.channels[7];
                const ch8 = this.channels[8];

                // Bass Drum (ch6)
                const bdMod = this.operators[12];
                const bdCar = this.operators[15];
                const bdFb = ch6.fb > 0 ? ((bdMod.out0 + bdMod.out1) * 0.5) * ((1 << ch6.fb) / 128) : 0;
                const bdM = this.stepOperator(bdMod, ch6, bdFb, dt);
                const bdOut = ch6.cnt ? (bdM + this.stepOperator(bdCar, ch6, 0, dt)) : this.stepOperator(bdCar, ch6, bdM * 2.0, dt);

                // Advance ch7/ch8 phases for percussion phase bit logic
                const hhOp = this.operators[13];
                const ttOp = this.operators[14];
                const sdOp = this.operators[16];
                const cyOp = this.operators[17];

                const p7 = hhOp.phase;
                const p8 = cyOp.phase;
                const phaseBit = (((p7 * 8) | 0) ^ ((p8 * 4) | 0)) & 1;

                const hhPhase = (phaseBit ? 0.25 : 0.0) + (noiseBit ? 0.5 : 0.0);
                const hhOut = this.stepOperator(hhOp, ch7, 0, dt, hhPhase);

                const sdPhase = (((p7 * 2) | 0) & 1 ? 0.5 : 0.0) + (noiseBit ? 0.25 : 0.0);
                const sdOut = this.stepOperator(sdOp, ch7, 0, dt, sdPhase);

                const ttOut = this.stepOperator(ttOp, ch8, 0, dt);

                const cyPhase = phaseBit ? 0.25 : 0.75;
                const cyOut = this.stepOperator(cyOp, ch8, 0, dt, cyPhase);

                const rhythmOut = (bdOut + hhOut + sdOut + ttOut + cyOut) * 1.1;
                if (ch6.outLeft) accL += rhythmOut;
                if (ch6.outRight) accR += rhythmOut;
            }

            outLeft[s] += accL * mixScale;
            outRight[s] += accR * mixScale;
        }
    }
}
