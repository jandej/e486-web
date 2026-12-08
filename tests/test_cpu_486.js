/**
 * Automated Unit Tests for Intel 80486DX CPU & RetroBus
 */

import assert from 'node:assert/strict';
import { RetroBus } from '../js/retro_bus.js';
import { Cpu486 } from '../js/cpu_486.js';
import { BiosRom } from '../js/bios_rom.js';

console.log('Running CPU 486 & System Bus Tests...');

const bus = new RetroBus(16);
const cpu = new Cpu486(bus);
const bios = new BiosRom(bus, cpu);
bios.install();

// 1. Verify supported SIMM capacities allocate the requested physical memory.
for (const sizeMb of [4, 16, 32, 64]) {
    const ramBus = new RetroBus(sizeMb);
    assert.equal(ramBus.ramSizeBytes, sizeMb * 1024 * 1024, `${sizeMb} MB SIMM should allocate ${sizeMb} MB`);
}

// 2. Verify PS/2 mouse packets follow the standard 3-byte stream protocol.
const mouseBus = new RetroBus(4);
mouseBus.ps2WriteMouse(0xF4);
assert.equal(mouseBus.kbdReadData(), 0xFA, 'PS/2 mouse should acknowledge streaming enable');
mouseBus.ps2PutMouse(-2, 3, 0x03);
assert.equal(mouseBus.kbdReadData(), 0x1B, 'PS/2 status should include sync, left/right buttons, and X sign');
assert.equal(mouseBus.kbdReadData(), 0xFE, 'PS/2 X delta should use two’s complement');
assert.equal(mouseBus.kbdReadData(), 0x03, 'PS/2 Y delta should be preserved');
mouseBus.ps2WriteMouse(0xF5);
assert.equal(mouseBus.kbdReadData(), 0xFA, 'PS/2 mouse should acknowledge streaming disable');
mouseBus.ps2PutMouse(1, 1, 0);
assert.equal(mouseBus.kbc.mouse.queue.count, 0, 'Disabled PS/2 mouse should not queue movement packets');

// COM1 delivers bytes, interrupt causes, and pending input across save states.
const serialBus = new RetroBus(4);
const tx = [];
serialBus.serialTransmit = value => tx.push(value);
serialBus.ioWrite(0x3fb, 0x80);
serialBus.ioWrite(0x3f8, 12);
serialBus.ioWrite(0x3f9, 0);
assert.equal(serialBus.ioRead(0x3f8), 12, 'DLAB exposes the baud divisor');
assert.deepEqual(tx, [], 'Writing the divisor must not transmit');
serialBus.ioWrite(0x3fb, 3);
serialBus.ioWrite(0x3fc, 8);
serialBus.ioWrite(0x3f9, 3);
assert.equal(serialBus.ioRead(0x3fa), 2, 'Enabling THRE raises a transmitter interrupt');
assert.equal(serialBus.ioRead(0x3fa), 1, 'Reading IIR acknowledges THRE');
serialBus.ioWrite(0x3f8, 0x41);
assert.deepEqual(tx, [0x41], 'COM1 writes reach the serial bridge');
assert.equal(serialBus.serialReceive([0x42, 0x43]), 2);
assert.equal(serialBus.ioRead(0x3fa), 4, 'Receive interrupt has priority over THRE');
assert.ok(serialBus.pics[0].last_irr & 0x10, 'COM1 asserts IRQ 4 when OUT2 is set');
assert.equal(serialBus.ioRead(0x3f8), 0x42);
const savedSerial = serialBus.saveState();
assert.equal(serialBus.ioRead(0x3f8), 0x43);
serialBus.loadState(savedSerial);
assert.equal(serialBus.ioRead(0x3f8), 0x43, 'Save state retains an independent copy of queued input');
assert.equal(serialBus.ioRead(0x3fa), 2, 'THRE remains pending until acknowledged');
assert.equal(serialBus.ioRead(0x3fa), 1);
serialBus.ioWrite(0x3fc, 0x18);
serialBus.ioWrite(0x3f8, 0x55);
assert.deepEqual(tx, [0x41], 'UART loopback does not send to the external bridge');
assert.equal(serialBus.ioRead(0x3f8), 0x55, 'UART loopback returns transmitted data');
serialBus.serialReceive(new Uint8Array(65537));
assert.ok(serialBus.ioRead(0x3fd) & 2, 'Receive overflow is reported in line status');
serialBus.onHardwareReset();
assert.equal(serialBus.ioRead(0x3fd), 0x60, 'Hardware reset clears pending serial input');
serialBus.ioWrite(0x3f8, 0x56);
assert.deepEqual(tx, [0x41, 0x56], 'Hardware reset preserves the bridge');
serialBus.ioWrite(0x3fc, 8);
serialBus.ioWrite(0x3f9, 1);
serialBus.serialReceive([1, 2]);
assert.equal(serialBus.getPendingInterrupt(), 0x0c, 'First received byte triggers IRQ 4');
assert.equal(serialBus.ioRead(0x3f8), 1);
serialBus.ioWrite(0x20, 0x20);
assert.equal(serialBus.getPendingInterrupt(), 0x0c, 'Next buffered byte retriggers IRQ 4');
assert.equal(serialBus.ioRead(0x3f8), 2);
const serialCpuBus = new RetroBus(4);
const serialCpu = new Cpu486(serialCpuBus);
const guestTx = [];
serialCpuBus.serialTransmit = value => guestTx.push(value);
serialCpuBus.serialReceive([0x52]);
serialCpu.setSegment(serialCpu.CS, 0);
serialCpu.eip = 0x1000;
const serialProgram = [0xba, 0xf8, 0x03, 0xb0, 0x47, 0xee, 0xec, 0xee];
serialProgram.forEach((byte, offset) => serialCpuBus.memWrite8(0x1000 + offset, byte));
for (let i = 0; i < 5; i++) serialCpu.step();
assert.deepEqual(guestTx, [0x47, 0x52], 'Guest IN and OUT instructions exchange serial bytes');

// 3. Verify Reset State & BIOS Vector
assert.equal(cpu.segments[cpu.CS], 0xF000, 'CS should initialize to 0xF000');
assert.equal(cpu.eip, 0xFFF0, 'EIP should initialize to 0xFFF0');
assert.equal(bus.memRead8(0xFFFFE), 0xFC, 'IBM PC/AT 486 system model byte should be 0xFC');

// 2. Verify A20 Gate Masking
bus.a20Enabled = true;
bus.memWrite8(0x000000, 0x11);
bus.memWrite8(0x100000, 0x22);
assert.equal(bus.memRead8(0x100000), 0x22, 'With A20 enabled, 1MB should read distinct memory');

bus.a20Enabled = false;
assert.equal(bus.memRead8(0x100000), 0x11, 'With A20 disabled, 0x100000 should wrap to 0x000000');
bus.a20Enabled = true;

// 3. Test 486 BSWAP instruction (0x66 0x0F 0xC8 = BSWAP EAX)
cpu.setSegment(cpu.CS, 0x0000);
cpu.eip = 0x1000;
cpu.regs[0] = 0x12345678; // EAX
bus.memWrite8(0x1000, 0x0F);
bus.memWrite8(0x1001, 0xC8); // BSWAP EAX
cpu.step();
assert.equal(cpu.regs[0] >>> 0, 0x78563412, 'BSWAP EAX should reverse byte order of 32-bit register');

// 4. Test 486 CPUID instruction (0x0F 0xA2)
cpu.eip = 0x1010;
cpu.regs[0] = 0; // Function 0: Vendor String
bus.memWrite8(0x1010, 0x0F);
bus.memWrite8(0x1011, 0xA2);
cpu.step();
assert.equal(cpu.regs[3], 0x756e6547, 'CPUID EBX should contain "Genu"');
assert.equal(cpu.regs[2], 0x49656e69, 'CPUID EDX should contain "ineI"');
assert.equal(cpu.regs[1], 0x6c65746e, 'CPUID ECX should contain "ntel"');

// 5. Test 486 XADD instruction (0x0F 0xC0 = XADD r/m8, r8)
cpu.eip = 0x1020;
cpu.regs8[0] = 10; // AL = 10
cpu.regs8[4] = 25; // CL = 25
bus.memWrite8(0x1020, 0x0F);
bus.memWrite8(0x1021, 0xC0);
bus.memWrite8(0x1022, 0xC8); // ModRM: reg=CL(1), rm=AL(0)
cpu.step();
assert.equal(cpu.regs8[0], 35, 'XADD AL, CL should store sum (35) in destination AL');
assert.equal(cpu.regs8[4], 10, 'XADD AL, CL should store original AL (10) in source CL');

// 6. Test Port I/O OUT & IN (Port 0x80 POST Diagnostic Port)
cpu.eip = 0x1030;
cpu.regs8[0] = 0x5A; // AL = 0x5A
bus.memWrite8(0x1030, 0xE6); // OUT 0x80, AL
bus.memWrite8(0x1031, 0x80);
cpu.step();
assert.equal(bus.busActivity.postCode, 0x5A, 'OUT 0x80, AL should update motherboard POST code');

// 7. Test Dual 8259 PIC Hardware Interrupt Routing
cpu.IF = true;
bus.raiseIRQ(5); // SoundBlaster IRQ 5 -> Vector 0x08 + 5 = 0x0D
const pendingVec = bus.getPendingInterrupt();
assert.equal(pendingVec, 0x0D, 'IRQ 5 should map to interrupt vector 0x0D');

console.log('✅ All CPU 486 & RetroBus tests passed!');
