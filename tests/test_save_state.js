/**
 * Automated Unit Tests for Full System Save States (CPU, Bus, RAM, Cards)
 */

import assert from 'node:assert/strict';
import { RetroBus } from '../js/retro_bus.js';
import { Cpu486 } from '../js/cpu_486.js';
import { VgaCard } from '../js/cards/vga_card.js';
import { GameportCard } from '../js/cards/gameport_card.js';
import { Mpu401Card } from '../js/cards/mpu401_card.js';
import { SaveStateManager } from '../js/save_state_manager.js';

console.log('Running Save State & Snapshot Tests...');

// 1. Setup Mock Emulator App
const bus = new RetroBus(16);
const cpu = new Cpu486(bus);

const vga = new VgaCard();
bus.installCard(1, vga);

const gameport = new GameportCard();
bus.installCard(4, gameport);

const mpu = new Mpu401Card();
bus.installCard(5, mpu);

const mockApp = {
    bus,
    cpu,
    updateActiveVideoCard: () => {},
    crtRenderer: null,
    storageCache: null
};

const stateManager = new SaveStateManager(mockApp);

// 2. Modify State: CPU registers, RAM, VRAM, I/O registers
cpu.regs[0] = 0xDEADBEEF; // EAX
cpu.regs[3] = 0xCAFEBABE; // EBX
cpu.ip = 0x1234;
cpu.flags = 0x246;
cpu.setSegment(cpu.DS, 0x1000);

// Write to RAM
bus.memWrite8(0x1000, 0x42);
bus.memWrite8(0x50000, 0x99);

// Write to VGA VRAM
vga.vga_ram[0] = 0xAA;
vga.vga_ram[100] = 0x55;

// Modify Gameport & MPU-401 states
gameport.setButton(0, true);
gameport.setAxis(0, 0.75);
mpu.channels[0].program = 42; // Cello
mpu.uartMode = true;

// 3. Create Snapshot
const snapshot = stateManager.createSnapshot('Test State 1');

// Verify Snapshot Content
assert.equal(snapshot.cpu.regs[0], 0xDEADBEEF, 'Snapshot should capture EAX');
assert.equal(snapshot.cpu.regs[3], 0xCAFEBABE, 'Snapshot should capture EBX');
assert.equal(snapshot.cpu.ip, 0x1234, 'Snapshot should capture IP');
assert.equal(snapshot.bus.ram[0x1000], 0x42, 'Snapshot should capture RAM byte');

// 4. Mutate emulator state (simulate continued play / different game state)
cpu.regs[0] = 0x00000000;
cpu.regs[3] = 0x11111111;
cpu.ip = 0x9999;
bus.memWrite8(0x1000, 0x00);
vga.vga_ram[0] = 0x00;
gameport.setButton(0, false);
mpu.channels[0].program = 0;
mpu.uartMode = false;

assert.equal(cpu.regs[0], 0, 'State was mutated to 0');
assert.equal(bus.memRead8(0x1000), 0, 'RAM was mutated to 0');

// 5. Restore Snapshot
stateManager.restoreSnapshot(snapshot);

assert.equal(cpu.regs[0] >>> 0, 0xDEADBEEF, 'Restored EAX should match original DEADBEEF');
assert.equal(cpu.regs[3] >>> 0, 0xCAFEBABE, 'Restored EBX should match original CAFEBABE');
assert.equal(cpu.ip, 0x1234, 'Restored IP should match original 0x1234');
assert.equal(bus.memRead8(0x1000), 0x42, 'Restored RAM at 0x1000 should be 0x42');
assert.equal(bus.memRead8(0x50000), 0x99, 'Restored RAM at 0x50000 should be 0x99');
assert.equal(vga.vga_ram[0], 0xAA, 'Restored VGA VRAM should match');
assert.equal(gameport.buttons[0], true, 'Restored Gameport button 0 should be true');
assert.equal(mpu.channels[0].program, 42, 'Restored MPU-401 channel 0 program should be 42');
assert.equal(mpu.uartMode, true, 'Restored MPU-401 UART mode should be true');

// 6. Test Serialization & Deserialization (Storage Hydration)
const storageClone = stateManager.cloneForStorage(snapshot);
assert(typeof storageClone.bus.ramB64 === 'string', 'Cloned bus RAM should be Base64 string');
assert.equal(storageClone.bus.ram, null, 'Cloned bus RAM buffer should be null');

const hydrated = stateManager.hydrateFromStorage(storageClone);
assert(hydrated.bus.ram instanceof Uint8Array, 'Hydrated RAM should be Uint8Array');
assert.equal(hydrated.bus.ram[0x1000], 0x42, 'Hydrated RAM byte should match 0x42');

// 7. Test Gzip Compression & Binary v2 Snapshot Envelope + Thumbnail Round-Trip
snapshot.thumbnail = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
const compressed = await stateManager.compressSnapshot(snapshot);
assert.equal(compressed.algorithm, 'gzip', 'Compression should use gzip when CompressionStream is available');
assert.equal(compressed.data[0], 0x1F, 'Gzip output must start with 0x1F');
assert.equal(compressed.data[1], 0x8B, 'Gzip output must have second magic byte 0x8B');
assert(compressed.compressedSize < 512 * 1024, `16MB snapshot should compress well under 512KB (got ${compressed.compressedSize} bytes)`);
assert(compressed.rawSize > 16 * 1024 * 1024, 'Raw snapshot size should exceed 16MB');

const decompressedV2 = await stateManager.decompressSnapshot(compressed.data);
assert.equal(decompressedV2.format, 'retro486_snapshot_v2', 'Decompressed format should be v2');
assert.equal(decompressedV2.thumbnail, snapshot.thumbnail, 'Thumbnail should round-trip intact');
assert(decompressedV2.bus.ram instanceof Uint8Array, 'Decompressed bus RAM should be Uint8Array');
assert.equal(decompressedV2.bus.ram[0x1000], 0x42, 'Decompressed RAM byte at 0x1000 should match');
assert.equal(decompressedV2.bus.ram[0x50000], 0x99, 'Decompressed RAM byte at 0x50000 should match');
assert(decompressedV2.cards[0].state.vga_ram instanceof Uint8Array, 'Decompressed VGA VRAM should be Uint8Array');
assert.equal(decompressedV2.cards[0].state.vga_ram[0], 0xAA, 'Decompressed VGA VRAM byte should match');

// Mutate emulator state again and restore from decompressed v2 snapshot
cpu.regs[0] = 0;
bus.memWrite8(0x1000, 0);
vga.vga_ram[0] = 0;
stateManager.restoreSnapshot(decompressedV2);
assert.equal(cpu.regs[0] >>> 0, 0xDEADBEEF, 'Restored EAX from v2 gzip snapshot should match');
assert.equal(bus.memRead8(0x1000), 0x42, 'Restored RAM from v2 gzip snapshot should match');
assert.equal(vga.vga_ram[0], 0xAA, 'Restored VGA VRAM from v2 gzip snapshot should match');

// 8. Test Legacy v1 JSON Import Compatibility via decompressSnapshot
const legacyJsonBytes = new TextEncoder().encode(JSON.stringify(storageClone));
const decompressedV1 = await stateManager.decompressSnapshot(legacyJsonBytes);
assert(decompressedV1.bus.ram instanceof Uint8Array, 'Legacy v1 JSON should still hydrate bus RAM');
assert.equal(decompressedV1.bus.ram[0x1000], 0x42, 'Legacy v1 JSON RAM byte should match');

// 9. Test Quick-Slot Persistence (Save, Cache Reload, Load, Delete) with Mock StorageCache
const mockSlotStore = new Map();
const mockStorageCache = {
    async putSaveStateSlot(slotIndex, rec) {
        mockSlotStore.set(slotIndex, rec);
        return true;
    },
    async getSaveStateSlot(slotIndex) {
        return mockSlotStore.get(slotIndex) || null;
    },
    async listSaveStateSlots() {
        return [1, 2, 3, 4, 5].map(s => mockSlotStore.get(s) || null);
    },
    async deleteSaveStateSlot(slotIndex) {
        return mockSlotStore.delete(slotIndex);
    }
};

mockApp.storageCache = mockStorageCache;
const persistedManager = new SaveStateManager(mockApp);
const savedSlot = await persistedManager.saveQuickSlot(2, 'Boss Room');
assert.equal(savedSlot.algorithm, 'gzip', 'Saved slot should store gzip algorithm');
assert(mockSlotStore.has(2), 'Slot 2 should be persisted in StorageCache');

// Mutate CPU & RAM, then simulate fresh manager reloading from StorageCache
cpu.regs[0] = 0x12345678;
bus.memWrite8(0x1000, 0x11);
const reloadedManager = new SaveStateManager(mockApp);
await reloadedManager.loadStoredSlotsFromCache();
assert(reloadedManager.slots[1] !== null, 'Reloaded manager should load Slot 2 metadata');
assert.equal(reloadedManager.slots[1].compressedSize, savedSlot.compressedSize, 'Reloaded slot should preserve compressed size');

const loadOk = await reloadedManager.loadQuickSlot(2);
assert.equal(loadOk, true, 'loadQuickSlot(2) should succeed');
assert.equal(cpu.regs[0] >>> 0, 0xDEADBEEF, 'CPU EAX should be restored from persisted compressed slot');
assert.equal(bus.memRead8(0x1000), 0x42, 'RAM should be restored from persisted compressed slot');

await reloadedManager.deleteQuickSlot(2);
assert.equal(reloadedManager.slots[1], null, 'Deleted slot should be null in memory');
assert.equal(mockSlotStore.has(2), false, 'Deleted slot should be removed from StorageCache');

console.log('✅ All Save State & Snapshot tests passed!');
