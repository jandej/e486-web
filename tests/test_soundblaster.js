/**
 * Automated Unit Tests for SoundBlaster 16 DMA Playback, Dual 8237 DMA,
 * SB16 Mixer, OPL2/OPL3 FM Synthesis, and OPL Timer Detection.
 */

import assert from 'node:assert/strict';
import { RetroBus } from '../js/retro_bus.js';
import { SoundBlasterCard } from '../js/cards/soundblaster_card.js';
import { Opl3Chip } from '../js/cards/opl3_synth.js';

console.log('Running SoundBlaster 16 DMA & OPL2/OPL3 FM Tests...');

const bus = new RetroBus(16);
const sb16 = new SoundBlasterCard();
bus.installCard(2, sb16);

// =========================================================================
// 1. Test 8237 DMA Controller (8-bit Channel 1 & 16-bit Channel 5)
// =========================================================================

// Write test pattern to physical address 0x021000 (Page 0x02, Offset 0x1000)
const dmaBufAddr8 = 0x021000;
const sampleCount8 = 16;
for (let i = 0; i < sampleCount8; i++) {
    bus.memWrite8(dmaBufAddr8 + i, (i * 16) & 0xFF);
}

// Program Master 8237 Channel 1 for Single Mode Auto-Init Read (0x59 = single, inc, auto-init, mem->io)
bus.ioWrite(0x0A, 0x05); // Mask Ch 1
bus.ioWrite(0x0C, 0x00); // Clear flip-flop
bus.ioWrite(0x0B, 0x59); // Mode: Ch 1, Read, Auto-init
bus.ioWrite(0x02, 0x00); // Addr LSB (0x1000)
bus.ioWrite(0x02, 0x10); // Addr MSB
bus.ioWrite(0x03, sampleCount8 - 1); // Count LSB (len - 1)
bus.ioWrite(0x03, 0x00); // Count MSB
bus.ioWrite(0x83, 0x02); // Ch 1 Page = 0x02
bus.ioWrite(0x0A, 0x01); // Unmask Ch 1

const dmaRes1 = bus.dmaTransferBlock(1, 8);
assert.equal(dmaRes1.transfersDone, 8, 'DMA Ch 1 should transfer 8 bytes');
assert.equal(dmaRes1.tc, false, 'TC should not fire halfway through block');
assert.equal(dmaRes1.bytes[0], 0x00);
assert.equal(dmaRes1.bytes[7], 0x70);

const dmaRes2 = bus.dmaTransferBlock(1, 8);
assert.equal(dmaRes2.transfersDone, 8, 'DMA Ch 1 should transfer remaining 8 bytes');
assert.equal(dmaRes2.tc, true, 'TC should fire at end of 16-byte block');
assert.equal(dmaRes2.bytes[7], 0xF0);
assert.equal(bus.dma.channels[1].currAddr, 0x1000, 'Auto-init should reload currAddr to 0x1000');
assert.equal(bus.dma.channels[1].currCount, sampleCount8 - 1, 'Auto-init should reload currCount');
assert((bus.ioRead(0x08) & 0x02) !== 0, 'DMA status register should report TC for Ch 1');

// =========================================================================
// 2. Test SB16 DSP Commands & Mixer Registers
// =========================================================================

// DSP Identification (0xE0)
bus.ioWrite(0x22C, 0xE0);
bus.ioWrite(0x22C, 0x55);
assert.equal(bus.ioRead(0x22A), 0xAA, 'DSP 0xE0 should invert byte 0x55 -> 0xAA');

// DSP Test Register (0xE4 / 0xE8)
bus.ioWrite(0x22C, 0xE4);
bus.ioWrite(0x22C, 0x3C);
bus.ioWrite(0x22C, 0xE8);
assert.equal(bus.ioRead(0x22A), 0x3C, 'DSP test register should read back 0x3C');

// DSP Copyright String (0xE3)
bus.ioWrite(0x22C, 0xE3);
let copyright = '';
while (bus.ioRead(0x22E) & 0x80) {
    const ch = bus.ioRead(0x22A);
    if (ch === 0) break;
    copyright += String.fromCharCode(ch);
}
assert(copyright.includes('CREATIVE TECHNOLOGY'), `Expected Creative copyright string, got "${copyright}"`);

// Mixer Setup Registers (0x80 IRQ=5 -> 0x02, 0x81 DMA1+DMA5 -> 0x22)
bus.ioWrite(0x224, 0x80);
assert.equal(bus.ioRead(0x225), 0x02, 'Mixer 0x80 should report IRQ 5 (bit 1)');
bus.ioWrite(0x224, 0x81);
assert.equal(bus.ioRead(0x225), 0x22, 'Mixer 0x81 should report DMA 1 & DMA 5');

// =========================================================================
// 3. Test 8-bit Single-Cycle & Auto-Init DMA Playback + IRQ 5 Firing
// =========================================================================

// Capture decoded PCM chunks sent to audio output
const capturedPcm = [];
sb16.audioCtx = { state: 'running', sampleRate: 44100 };
sb16.sendPcmToAudio = (left, right, sampleRate) => {
    capturedPcm.push({ left, right, sampleRate });
};

// Re-arm DMA Ch 1 single-cycle at 22050 Hz (16 bytes at 0x021000)
bus.ioWrite(0x0A, 0x05);
bus.ioWrite(0x0C, 0x00);
bus.ioWrite(0x0B, 0x49); // Single-cycle, inc, Ch 1
bus.ioWrite(0x02, 0x00);
bus.ioWrite(0x02, 0x10);
bus.ioWrite(0x03, 15);
bus.ioWrite(0x03, 0);
bus.ioWrite(0x83, 0x02);
bus.ioWrite(0x0A, 0x01);

// Program SB16 sample rate = 22050 Hz via 0x41 (MSB=0x56, LSB=0x22)
bus.ioWrite(0x22C, 0x41);
bus.ioWrite(0x22C, 0x56);
bus.ioWrite(0x22C, 0x22);
assert.equal(sb16.dspSampleRate, 22050);

// Start 8-bit Single-Cycle DMA (0x14, lenLo=15, lenHi=0 -> 16 samples)
bus.ioWrite(0x22C, 0x14);
bus.ioWrite(0x22C, 15);
bus.ioWrite(0x22C, 0);
assert.equal(sb16.dmaActive, true, 'SB16 DMA should be active');

// Pump enough CPU cycles for 16 samples at 22050 Hz (~5300 cycles)
sb16.tick(10000);
assert.equal(sb16.dmaActive, false, 'Single-cycle DMA should finish after 16 samples');
assert.equal(sb16.irq8Pending, true, '8-bit IRQ should be pending');
assert((bus.pics[0].irr & (1 << 5)) !== 0, 'Master PIC IRR should have IRQ 5 raised');

bus.ioWrite(0x224, 0x82);
assert.equal(bus.ioRead(0x225) & 0x03, 0x01, 'Mixer 0x82 should show 8-bit IRQ pending');

// Unmask IRQ 5 on Master PIC and verify CPU interrupt vector 0x0D (0x08 + 5) is delivered
bus.pics[0].imr &= ~(1 << 5);
assert.equal(bus.getPendingInterrupt(), 0x0D, 'Master PIC should deliver vector 0x0D for IRQ 5');
assert.equal((bus.pics[0].irr & (1 << 5)), 0, 'Master PIC IRR bit 5 should be cleared after INTA');

// Acknowledge 8-bit IRQ via 0x22E
bus.ioRead(0x22E);
assert.equal(sb16.irq8Pending, false, 'Reading 0x22E should clear 8-bit IRQ');
bus.ioWrite(0x224, 0x82);
assert.equal(bus.ioRead(0x225) & 0x03, 0x00, 'Mixer 0x82 should clear 8-bit IRQ bit after 0x22E ack');
assert(capturedPcm.length > 0, 'Decoded PCM chunks should have been generated');
assert.equal(capturedPcm[0].sampleRate, 22050);
assert(Math.abs(capturedPcm[0].left[0] - (-1.0)) < 0.01, 'Unsigned 0x00 should decode to -1.0');

// =========================================================================
// 4. Test 16-bit Signed Stereo DMA (Command 0xB6 on DMA Channel 5)
// =========================================================================

capturedPcm.length = 0;
// Physical address 0x040000 -> Page 0x04, 16-bit word offset 0x0000
const dmaBufAddr16 = 0x040000;
const view16 = new DataView(bus.ram.buffer, dmaBufAddr16, 32);
// 4 stereo frames = 8 16-bit signed words: L=+16384 (+0.5), R=-16384 (-0.5)
for (let f = 0; f < 4; f++) {
    view16.setInt16(f * 4, 16384, true);
    view16.setInt16(f * 4 + 2, -16384, true);
}

// Program Slave 8237 Channel 5 (reg 1 -> ports 0xC4 addr, 0xC6 count, 0x8B page)
bus.ioWrite(0xD4, 0x05); // Mask Ch 5 (bit 2=1, ch=1)
bus.ioWrite(0xD8, 0x00); // Clear flip-flop
bus.ioWrite(0xD6, 0x59); // Auto-init Read Ch 5
bus.ioWrite(0xC4, 0x00); // Addr LSB
bus.ioWrite(0xC4, 0x00); // Addr MSB
bus.ioWrite(0xC6, 7);    // Count LSB (8 words - 1)
bus.ioWrite(0xC6, 0);    // Count MSB
bus.ioWrite(0x8B, 0x04); // Page 0x04 -> 0x040000
bus.ioWrite(0xD4, 0x01); // Unmask Ch 5

// Start 16-bit Auto-Init Signed Stereo DMA: 0xB6, mode=0x30 (stereo+signed), len=7 (8 words)
bus.ioWrite(0x22C, 0xB6);
bus.ioWrite(0x22C, 0x30);
bus.ioWrite(0x22C, 7);
bus.ioWrite(0x22C, 0);

sb16.tick(10000);
assert.equal(sb16.dmaActive, true, 'Auto-init 16-bit DMA should remain active across block boundary');
assert.equal(sb16.irq16Pending, true, '16-bit IRQ should be pending');
bus.ioWrite(0x224, 0x82);
assert.equal(bus.ioRead(0x225) & 0x03, 0x02, 'Mixer 0x82 should show 16-bit IRQ pending');

// Acknowledge 16-bit IRQ via 0x22F
bus.ioRead(0x22F);
assert.equal(sb16.irq16Pending, false, 'Reading 0x22F should clear 16-bit IRQ');
assert(capturedPcm.length > 0, '16-bit stereo PCM should be decoded');
assert(Math.abs(capturedPcm[0].left[0] - 0.5) < 0.001, '16-bit signed L=+16384 should decode to +0.5');
assert(Math.abs(capturedPcm[0].right[0] - (-0.5)) < 0.001, '16-bit signed R=-16384 should decode to -0.5');

// Exit 16-bit auto-init (0xD9)
bus.ioWrite(0x22C, 0xD9);
assert.equal(sb16.dmaAutoInit, false, '0xD9 should exit 16-bit auto-init');
sb16.tick(10000);
assert.equal(sb16.dmaActive, false, 'DMA should stop after block completes following 0xD9');

// =========================================================================
// 5. Test OPL2/OPL3 Hardware Timer Detection & FM Synthesis
// =========================================================================

// Standard AdLib detection sequence on 0x388 / 0x389
bus.ioWrite(0x388, 0x04);
bus.ioWrite(0x389, 0x60); // Reset timers 1 & 2
bus.ioWrite(0x388, 0x04);
bus.ioWrite(0x389, 0x80); // Reset IRQ
assert.equal(bus.ioRead(0x388) & 0xE0, 0x00, 'OPL status should be 0x00 after timer reset');

bus.ioWrite(0x388, 0x02);
bus.ioWrite(0x389, 0xFF); // Timer 1 = 255 (80us period)
bus.ioWrite(0x388, 0x04);
bus.ioWrite(0x389, 0x21); // Start Timer 1, mask Timer 2

// Wait >1ms synchronously or simulate timer elapsed
sb16.oplTimers.t1StartUs -= 500;
assert.equal(bus.ioRead(0x388) & 0xE0, 0xC0, 'OPL status should report 0xC0 when Timer 1 expires');

// Test Opl3Chip synthesis: 2-op FM, OPL3 stereo panning, 4-op & Rhythm mode
const opl = new Opl3Chip(44100);
opl.writeReg(0x105, 0x01); // Enable OPL3 mode
opl.writeReg(0x020, 0x21); // Modulator: sustain, mult=1
opl.writeReg(0x040, 0x10); // Modulator TL=16
opl.writeReg(0x060, 0xF0); // Modulator AR=15, DR=0
opl.writeReg(0x080, 0x0F); // Modulator SL=0, RR=15
opl.writeReg(0x023, 0x21); // Carrier: sustain, mult=1
opl.writeReg(0x043, 0x00); // Carrier TL=0 (max)
opl.writeReg(0x063, 0xF0); // Carrier AR=15, DR=0
opl.writeReg(0x083, 0x0F); // Carrier SL=0, RR=15
opl.writeReg(0x0C0, 0x16); // Left-only panning (bit 4=1, bit 5=0), FB=3, FM mode
opl.writeReg(0x0A0, 0x98); // ~440 Hz F-Num
opl.writeReg(0x0B0, 0x31); // Key-On, Block 4

const bufL = new Float32Array(256);
const bufR = new Float32Array(256);
opl.renderStereo(bufL, bufR, 256, 1.0);

let peakL = 0;
let peakR = 0;
for (let i = 0; i < 256; i++) {
    peakL = Math.max(peakL, Math.abs(bufL[i]));
    peakR = Math.max(peakR, Math.abs(bufR[i]));
}
assert(peakL > 0.05, `OPL3 left channel should produce audible FM output (peak=${peakL})`);
assert.equal(peakR, 0, 'OPL3 right channel should remain silent when panned Left-only');

// Test Bank 1 channel (Ch 9 -> 0x1A0 / 0x1B0 / 0x1C0) panned Right-only
opl.writeReg(0x120, 0x21);
opl.writeReg(0x140, 0x10);
opl.writeReg(0x160, 0xF0);
opl.writeReg(0x180, 0x0F);
opl.writeReg(0x123, 0x21);
opl.writeReg(0x143, 0x00);
opl.writeReg(0x163, 0xF0);
opl.writeReg(0x183, 0x0F);
opl.writeReg(0x1C0, 0x20); // Right-only
opl.writeReg(0x1A0, 0x98);
opl.writeReg(0x1B0, 0x31);

bufL.fill(0);
bufR.fill(0);
opl.renderStereo(bufL, bufR, 256, 1.0);
let peakR2 = 0;
for (let i = 0; i < 256; i++) peakR2 = Math.max(peakR2, Math.abs(bufR[i]));
assert(peakR2 > 0.05, 'OPL3 Bank 1 channel panned Right-only should produce audio on Right channel');

// Test OPL3 4-op pairing (Ch 0 + Ch 3) & Rhythm mode (Ch 6 BD + Ch 7 SD)
opl.writeReg(0x104, 0x01); // Pair Ch 0 & Ch 3
opl.writeReg(0x028, 0x21); // Ch3 Mod (slotOffset 8)
opl.writeReg(0x068, 0xF0);
opl.writeReg(0x088, 0x0F);
opl.writeReg(0x02B, 0x21); // Ch3 Car (slotOffset 11)
opl.writeReg(0x04B, 0x00);
opl.writeReg(0x06B, 0xF0);
opl.writeReg(0x08B, 0x0F);
opl.writeReg(0x0B0, 0x11); // Key-Off Ch0
opl.writeReg(0x0B0, 0x31); // Key-On Ch0 (triggers all 4 operators)

bufL.fill(0);
bufR.fill(0);
opl.renderStereo(bufL, bufR, 256, 1.0);
let peak4Op = 0;
for (let i = 0; i < 256; i++) peak4Op = Math.max(peak4Op, Math.abs(bufL[i]));
assert(peak4Op > 0.05, `OPL3 4-op mode should render non-zero output (peak=${peak4Op})`);

// Now test Rhythm mode (Ch 6 BD + Ch 7 SD)
opl.writeReg(0x104, 0x00);
opl.writeReg(0x0B0, 0x00); // Silence Ch0
opl.writeReg(0x1B0, 0x00); // Silence Ch9
opl.writeReg(0x030, 0x21); // Ch6 Mod (op12, slotOffset 16)
opl.writeReg(0x070, 0xF0);
opl.writeReg(0x090, 0x0F);
opl.writeReg(0x033, 0x21); // Ch6 Car (op15, slotOffset 19)
opl.writeReg(0x053, 0x00);
opl.writeReg(0x073, 0xF0);
opl.writeReg(0x093, 0x0F);
opl.writeReg(0x0A6, 0x80);
opl.writeReg(0x0B6, 0x08);
opl.writeReg(0x0C6, 0x30); // L+R
opl.writeReg(0x034, 0x21); // Ch7 Car SD (op16, slotOffset 20)
opl.writeReg(0x054, 0x00);
opl.writeReg(0x074, 0xF0);
opl.writeReg(0x094, 0x0F);
opl.writeReg(0x0A7, 0x40);
opl.writeReg(0x0B7, 0x0C);
opl.writeReg(0x0BD, 0x38); // Rhythm mode ON, BD + SD triggered

bufL.fill(0);
bufR.fill(0);
opl.renderStereo(bufL, bufR, 256, 1.0);
let peakRhythm = 0;
for (let i = 0; i < 256; i++) peakRhythm = Math.max(peakRhythm, Math.abs(bufL[i]));
assert(peakRhythm > 0.05, `OPL3 Rhythm mode should render non-zero output (peak=${peakRhythm})`);

// =========================================================================
// 6. Test SaveState / LoadState for Upgraded SB16 + OPL3 Dual-Bank Registers
// =========================================================================

bus.ioWrite(0x38A, 0x05);
bus.ioWrite(0x38B, 0x01); // Enable OPL3 mode in sb16 instance
assert.equal(sb16.opl.opl3Mode, true);

const saved = sb16.saveState();
sb16.onReset();
assert.equal(sb16.opl.opl3Mode, false, 'Reset should clear OPL3 mode');
sb16.loadState(saved);
assert.equal(sb16.opl.opl3Mode, true, 'loadState should restore OPL3 Bank 1 registers');
assert.equal(sb16.dspSampleRate, 22050, 'loadState should restore DSP sample rate');

console.log('✅ All SoundBlaster 16 DMA & OPL2/OPL3 FM tests passed!');
