/**
 * Automated Unit Tests for Multi-I/O Storage Controller (Floppy, IDE HDD, CD-ROM)
 */

import assert from 'node:assert/strict';
import { RetroBus } from '../js/retro_bus.js';
import { MultiIOCard } from '../js/cards/multio_card.js';
import { FatVolume } from '../js/fat_volume.js';

console.log('Running Storage & Disk Controller Tests...');

const bus = new RetroBus(16);
const mio = new MultiIOCard();
bus.installCard(3, mio);

function createFat12Image() {
    const data = new Uint8Array(1474560);
    const view = new DataView(data.buffer);
    data[0] = 0xEB;
    view.setUint16(11, 512, true);
    data[13] = 1;
    view.setUint16(14, 1, true);
    data[16] = 2;
    view.setUint16(17, 224, true);
    view.setUint16(19, 2880, true);
    view.setUint16(22, 9, true);
    data[510] = 0x55;
    data[511] = 0xAA;
    data[512] = data[512 + 9 * 512] = 0xF0;
    data[513] = data[513 + 9 * 512 + 1] = 0xFF;
    data[514] = data[514 + 9 * 512 + 2] = 0xFF;
    return data;
}

function createPartitionedFat16Image() {
    const data = new Uint8Array(4 * 1024 * 1024);
    const view = new DataView(data.buffer);
    const boot = 512;
    data[0x1BE + 4] = 0x06;
    view.setUint32(0x1BE + 8, 1, true);
    view.setUint32(0x1BE + 12, data.length / 512 - 1, true);
    data[510] = 0x55;
    data[511] = 0xAA;
    data[boot] = 0xEB;
    view.setUint16(boot + 11, 512, true);
    data[boot + 13] = 1;
    view.setUint16(boot + 14, 1, true);
    data[boot + 16] = 2;
    view.setUint16(boot + 17, 512, true);
    view.setUint16(boot + 19, data.length / 512 - 1, true);
    view.setUint16(boot + 22, 32, true);
    data[boot + 510] = 0x55;
    data[boot + 511] = 0xAA;
    const fat1 = boot + 512;
    const fat2 = fat1 + 32 * 512;
    data[fat1] = data[fat2] = 0xF8;
    data[fat1 + 1] = data[fat2 + 1] = 0xFF;
    data[fat1 + 2] = data[fat2 + 2] = 0xFF;
    data[fat1 + 3] = data[fat2 + 3] = 0xFF;
    return data;
}

// 1. Test FAT12 and MBR-partitioned FAT16 root-file import and extraction.
const fat12 = FatVolume.open(createFat12Image());
assert.equal(fat12.type, 'FAT12', '1.44 MB floppy image should be detected as FAT12');
fat12.writeFile('HELLO.TXT', new TextEncoder().encode('Hello from Retro486'));
assert.deepEqual(new TextDecoder().decode(fat12.readFile(fat12.listFiles()[0])), 'Hello from Retro486', 'FAT12 file should round-trip');

const fat16 = FatVolume.open(createPartitionedFat16Image());
assert.equal(fat16.type, 'FAT16', 'partitioned IDE image should be detected as FAT16');
const fat16Data = Uint8Array.from({ length: 700 }, (_, i) => i & 0xFF);
fat16.writeFile('DATA.BIN', fat16Data);
assert.deepEqual(fat16.readFile(fat16.listFiles()[0]), fat16Data, 'FAT16 multi-cluster file should round-trip');

// 2. Test Floppy Drive A: Mount & Eject
const floppyBuf = new ArrayBuffer(1474560);
const floppyView = new Uint8Array(floppyBuf);
floppyView[0] = 0xEB;
floppyView[510] = 0x55;
floppyView[511] = 0xAA;

mio.mountFloppy(0, floppyBuf, 'TEST_BOOT.IMG');
assert.equal(mio.drives.fddA.mounted, true, 'Drive A: should report mounted');
assert.equal(mio.drives.fddA.name, 'TEST_BOOT.IMG', 'Drive A: filename should match');

mio.ejectFloppy(0);
assert.equal(mio.drives.fddA.mounted, false, 'Drive A: should report unmounted after eject');

// 2. Test IDE Hard Disk C: Mount, Sector Write (0x30) & Sector Read (0x20)
const hddBuf = new ArrayBuffer(10 * 1024 * 1024); // 10 MB HDD
mio.mountHardDisk(0, hddBuf, 'TEST_HDD_10M.IMG');
assert.equal(mio.drives.hddC.mounted, true, 'Drive C: should be mounted');

// Select Drive 0, Head 0, Cylinder 0, Sector 1
bus.ioWrite(0x1F6, 0xA0); // Master drive, Head 0
bus.ioWrite(0x1F4, 0x00); // Cylinder Low = 0
bus.ioWrite(0x1F5, 0x00); // Cylinder High = 0
bus.ioWrite(0x1F3, 0x01); // Sector 1
bus.ioWrite(0x1F2, 0x01); // 1 sector
bus.ioWrite(0x1F7, 0x30); // Command 0x30: Write Sector

for (let i = 0; i < 512; i++) {
    bus.ioWrite(0x1F0, (i * 3) & 0xFF);
}
assert.equal(mio.drives.hddC.dirty, true, 'Drive C: should be marked dirty after sector write');

// Now Read back Sector 1 via Command 0x20
bus.ioWrite(0x1F3, 0x01);
bus.ioWrite(0x1F7, 0x20); // Command 0x20: Read Sector

for (let i = 0; i < 512; i++) {
    const b = bus.ioRead(0x1F0);
    assert.equal(b, (i * 3) & 0xFF, `Read byte ${i} from sector 1 should match written value`);
}

// 3. Test CD-ROM Drive E: Mount & Motorized Tray Eject
const isoBuf = new ArrayBuffer(65536);
mio.mountCdrom(isoBuf, 'GAMES_CD.ISO');
assert.equal(mio.drives.cdE.mounted, true, 'CD-ROM E: should be mounted');
assert.equal(mio.drives.cdE.trayOpen, false, 'CD-ROM tray should be closed');

mio.ejectCdrom();
assert.equal(mio.drives.cdE.trayOpen, true, 'CD-ROM tray should open on eject');
assert.equal(mio.drives.cdE.mounted, false, 'CD-ROM should unmount when tray opens');

console.log('✅ All Storage & Disk Controller tests passed!');
