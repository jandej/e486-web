const FAT12_EOC = 0xFF8;
const FAT16_EOC = 0xFFF8;

function readAscii(data, offset, length) {
    return String.fromCharCode(...data.subarray(offset, offset + length));
}

function writeAscii(data, offset, text) {
    for (let i = 0; i < text.length; i++) data[offset + i] = text.charCodeAt(i);
}

export class FatVolume {
    static open(data) {
        if (!(data instanceof Uint8Array)) throw new Error('The mounted image is unavailable.');
        const bootOffset = FatVolume.findBootOffset(data);
        return new FatVolume(data, bootOffset);
    }

    static findBootOffset(data) {
        if (FatVolume.isBootSector(data, 0)) return 0;
        if (data.length < 512 || data[510] !== 0x55 || data[511] !== 0xAA) {
            throw new Error('The image has no FAT boot sector or MBR partition table.');
        }

        for (let entry = 0; entry < 4; entry++) {
            const offset = 0x1BE + entry * 16;
            const type = data[offset + 4];
            const lba = new DataView(data.buffer, data.byteOffset + offset + 8, 4).getUint32(0, true);
            const bootOffset = lba * 512;
            if (type !== 0 && FatVolume.isBootSector(data, bootOffset)) return bootOffset;
        }

        throw new Error('No FAT12 or FAT16 partition was found in the image.');
    }

    static isBootSector(data, offset) {
        if (offset < 0 || offset + 512 > data.length) return false;
        const bytesPerSector = data[offset + 11] | (data[offset + 12] << 8);
        const sectorsPerCluster = data[offset + 13];
        const fats = data[offset + 16];
        return bytesPerSector >= 512 && (bytesPerSector & (bytesPerSector - 1)) === 0 &&
            sectorsPerCluster > 0 && (sectorsPerCluster & (sectorsPerCluster - 1)) === 0 &&
            fats > 0 && (data[offset + 510] === 0x55 && data[offset + 511] === 0xAA);
    }

    constructor(data, bootOffset) {
        this.data = data;
        this.bootOffset = bootOffset;
        this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const b = bootOffset;
        this.bytesPerSector = this.view.getUint16(b + 11, true);
        this.sectorsPerCluster = data[b + 13];
        this.reservedSectors = this.view.getUint16(b + 14, true);
        this.fatCount = data[b + 16];
        this.rootEntries = this.view.getUint16(b + 17, true);
        this.sectorsPerFat = this.view.getUint16(b + 22, true);
        this.totalSectors = this.view.getUint16(b + 19, true) || this.view.getUint32(b + 32, true);

        if (!this.sectorsPerFat || !this.totalSectors || !this.rootEntries) {
            throw new Error('Only FAT12 and FAT16 images with a fixed root directory are supported.');
        }

        this.rootDirectorySectors = Math.ceil(this.rootEntries * 32 / this.bytesPerSector);
        this.firstDataSector = this.reservedSectors + this.fatCount * this.sectorsPerFat + this.rootDirectorySectors;
        this.clusterCount = Math.floor((this.totalSectors - this.firstDataSector) / this.sectorsPerCluster);
        this.type = this.clusterCount < 4085 ? 'FAT12' : this.clusterCount < 65525 ? 'FAT16' : null;
        if (!this.type) throw new Error('FAT32 images are not supported.');

        this.clusterSize = this.bytesPerSector * this.sectorsPerCluster;
        this.fatOffsets = Array.from({ length: this.fatCount }, (_, i) =>
            b + (this.reservedSectors + i * this.sectorsPerFat) * this.bytesPerSector
        );
        this.rootOffset = b + (this.reservedSectors + this.fatCount * this.sectorsPerFat) * this.bytesPerSector;
        this.dataOffset = b + this.firstDataSector * this.bytesPerSector;
        this.maxCluster = this.clusterCount + 1;

        if (this.dataOffset > data.length || b + this.totalSectors * this.bytesPerSector > data.length) {
            throw new Error('The FAT volume extends beyond the mounted image.');
        }
    }

    listFiles() {
        const files = [];
        for (let index = 0; index < this.rootEntries; index++) {
            const offset = this.rootOffset + index * 32;
            const first = this.data[offset];
            const attributes = this.data[offset + 11];
            if (first === 0x00) break;
            if (first === 0xE5 || attributes === 0x0F || (attributes & 0x08)) continue;

            const name = this.readShortName(offset);
            if (!name) continue;
            files.push({
                name,
                attributes,
                isDirectory: (attributes & 0x10) !== 0,
                firstCluster: this.view.getUint16(offset + 26, true),
                size: this.view.getUint32(offset + 28, true)
            });
        }
        return files;
    }

    readFile(entry) {
        if (entry.isDirectory) throw new Error('Directory export is not supported.');
        if (entry.size === 0) return new Uint8Array();
        if (entry.firstCluster < 2) throw new Error(`File ${entry.name} has no data cluster.`);

        const output = new Uint8Array(entry.size);
        const seen = new Set();
        let cluster = entry.firstCluster;
        let position = 0;

        while (position < output.length) {
            if (cluster < 2 || cluster > this.maxCluster || seen.has(cluster)) {
                throw new Error(`File ${entry.name} has an invalid FAT chain.`);
            }
            seen.add(cluster);
            const clusterOffset = this.clusterOffset(cluster);
            const count = Math.min(this.clusterSize, output.length - position);
            output.set(this.data.subarray(clusterOffset, clusterOffset + count), position);
            position += count;

            const next = this.readFatEntry(cluster);
            if (this.isEndOfChain(next)) break;
            cluster = next;
        }

        if (position !== output.length) throw new Error(`File ${entry.name} ended before its recorded size.`);
        return output;
    }

    writeFile(filename, contents) {
        const name = this.formatShortName(filename);
        if (!(contents instanceof Uint8Array)) contents = new Uint8Array(contents);
        if (this.listFiles().some(file => file.name === name)) {
            throw new Error(`${name} already exists. Remove or rename it before importing.`);
        }

        const directoryOffset = this.findFreeDirectoryEntry();
        const clusterCount = Math.ceil(contents.length / this.clusterSize);
        const clusters = this.findFreeClusters(clusterCount);
        if (clusters.length !== clusterCount) throw new Error(`Not enough free space for ${name}.`);

        for (let i = 0; i < clusters.length; i++) {
            const next = i + 1 < clusters.length ? clusters[i + 1] : this.endOfChainValue();
            this.writeFatEntry(clusters[i], next);
            const offset = this.clusterOffset(clusters[i]);
            this.data.fill(0, offset, offset + this.clusterSize);
            this.data.set(contents.subarray(i * this.clusterSize, (i + 1) * this.clusterSize), offset);
        }

        this.data.fill(0, directoryOffset, directoryOffset + 32);
        const [base, extension = ''] = name.split('.');
        writeAscii(this.data, directoryOffset, base.padEnd(8, ' '));
        writeAscii(this.data, directoryOffset + 8, extension.padEnd(3, ' '));
        this.data[directoryOffset + 11] = 0x20;
        const now = new Date();
        const dosTime = (now.getSeconds() >> 1) | (now.getMinutes() << 5) | (now.getHours() << 11);
        const dosDate = now.getDate() | ((now.getMonth() + 1) << 5) | ((Math.max(1980, now.getFullYear()) - 1980) << 9);
        this.view.setUint16(directoryOffset + 22, dosTime, true);
        this.view.setUint16(directoryOffset + 24, dosDate, true);
        this.view.setUint16(directoryOffset + 26, clusters[0] || 0, true);
        this.view.setUint32(directoryOffset + 28, contents.length, true);
        return name;
    }

    readShortName(offset) {
        const base = readAscii(this.data, offset, 8).trim();
        const extension = readAscii(this.data, offset + 8, 3).trim();
        return base ? extension ? `${base}.${extension}` : base : '';
    }

    formatShortName(filename) {
        const leafName = filename.split(/[\\/]/).pop().toUpperCase();
        const parts = leafName.split('.');
        const extension = parts.length > 1 ? parts.pop() : '';
        const base = parts.join('.');
        if (!/^[A-Z0-9$%'-_@~`!(){}^#&]{1,8}$/.test(base) ||
            (extension && !/^[A-Z0-9$%'-_@~`!(){}^#&]{1,3}$/.test(extension))) {
            throw new Error(`${filename} is not a valid 8.3 DOS filename.`);
        }
        return extension ? `${base}.${extension}` : base;
    }

    findFreeDirectoryEntry() {
        for (let index = 0; index < this.rootEntries; index++) {
            const offset = this.rootOffset + index * 32;
            if (this.data[offset] === 0x00 || this.data[offset] === 0xE5) return offset;
        }
        throw new Error('The root directory is full.');
    }

    findFreeClusters(count) {
        const clusters = [];
        for (let cluster = 2; cluster <= this.maxCluster && clusters.length < count; cluster++) {
            if (this.readFatEntry(cluster) === 0) clusters.push(cluster);
        }
        return clusters;
    }

    clusterOffset(cluster) {
        return this.dataOffset + (cluster - 2) * this.clusterSize;
    }

    readFatEntry(cluster) {
        const fatOffset = this.fatOffsets[0];
        if (this.type === 'FAT16') return this.view.getUint16(fatOffset + cluster * 2, true);

        const offset = fatOffset + Math.floor(cluster * 3 / 2);
        const value = this.data[offset] | (this.data[offset + 1] << 8);
        return cluster & 1 ? value >> 4 : value & 0x0FFF;
    }

    writeFatEntry(cluster, value) {
        for (const fatOffset of this.fatOffsets) {
            if (this.type === 'FAT16') {
                this.view.setUint16(fatOffset + cluster * 2, value, true);
                continue;
            }

            const offset = fatOffset + Math.floor(cluster * 3 / 2);
            const current = this.data[offset] | (this.data[offset + 1] << 8);
            const updated = cluster & 1
                ? (current & 0x000F) | ((value & 0x0FFF) << 4)
                : (current & 0xF000) | (value & 0x0FFF);
            this.data[offset] = updated & 0xFF;
            this.data[offset + 1] = updated >> 8;
        }
    }

    endOfChainValue() {
        return this.type === 'FAT12' ? 0xFFF : 0xFFFF;
    }

    isEndOfChain(value) {
        return value >= (this.type === 'FAT12' ? FAT12_EOC : FAT16_EOC);
    }
}
