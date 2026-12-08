/**
 * Retro486 Pro Save State & Snapshot Manager
 * Provides instant freeze-frame saving and loading of the full Intel 80486 PC state:
 * - CPU registers, segment descriptors, CR0/CR2/CR3, flags, cycle counters, and x87 FPU
 * - 16MB/64MB physical RAM and A20 gate status
 * - Chipset state: Dual 8259 PICs, 8254 PIT, 8237 DMA, MC146818 CMOS, 8042 KBC, Serial UART
 * - Expansion Cards: VGA/VBE VRAM & registers, SoundBlaster DSP/OPL, MPU-401, Gameport, Multi-I/O
 * - Gzip-compressed binary snapshots (.r486state v2 + legacy v1 JSON import support)
 * - Quick-Save (Shift+F6) and Quick-Load (Shift+F9) slots 1-5 with CRT thumbnail previews.
 */

const R486_MAGIC = [0x52, 0x34, 0x38, 0x36]; // "R486"
const R486_BINARY_VERSION = 2;
const R486_HEADER_SIZE = 12;

export class SaveStateManager {
    constructor(app) {
        this.app = app;
        this.currentSlot = 1;
        this.slots = [null, null, null, null, null]; // Slots 1 to 5
        this.loadStoredSlotsFromCache();
    }

    /**
     * Format byte count for human-readable status badges.
     */
    static formatBytes(bytes) {
        if (!bytes || bytes <= 0) return '0 B';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    /**
     * Generate 160x120 (4:3 CRT aspect) preview thumbnail from the CRT canvas.
     */
    captureThumbnail() {
        if (typeof document === 'undefined') return null;
        const screenCanvas = document.getElementById('screen');
        if (!screenCanvas) return null;

        try {
            const thumbCanvas = document.createElement('canvas');
            thumbCanvas.width = 160;
            thumbCanvas.height = 120;
            const ctx = thumbCanvas.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(screenCanvas, 0, 0, 160, 120);
            return thumbCanvas.toDataURL('image/jpeg', 0.72);
        } catch (_) {
            return null;
        }
    }

    /**
     * Create snapshot object representing complete emulator state.
     */
    createSnapshot(title = '') {
        const bus = this.app.bus;
        const cpu = this.app.cpu;

        // Serialize all installed modular cards
        const cardStates = [];
        for (let s = 1; s <= 6; s++) {
            const card = bus.getCard(s);
            if (card) {
                cardStates.push({
                    slotNumber: s,
                    cardTypeId: card.cardTypeId || card.id,
                    state: typeof card.saveState === 'function' ? card.saveState() : null
                });
            }
        }

        const now = new Date();
        const dateStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

        return {
            format: 'retro486_snapshot_v1',
            timestamp: now.getTime(),
            dateStr: dateStr,
            title: title || `Save State (${dateStr})`,
            thumbnail: this.captureThumbnail(),
            cpu: cpu.saveState(),
            bus: bus.saveState(),
            cards: cardStates
        };
    }

    /**
     * Restore snapshot into running emulator.
     */
    restoreSnapshot(snapshot) {
        if (!snapshot || !snapshot.cpu || !snapshot.bus) {
            throw new Error('Invalid snapshot data: missing cpu or bus state.');
        }

        const bus = this.app.bus;
        const cpu = this.app.cpu;
        const snapshotRam = snapshot.bus.ram;
        const snapshotRamBytes = snapshotRam instanceof Uint8Array
            ? snapshotRam.byteLength
            : Array.isArray(snapshotRam) ? snapshotRam.length : 0;

        if (snapshotRamBytes && snapshotRamBytes !== bus.ramSizeBytes) {
            throw new Error(`Snapshot requires ${snapshotRamBytes / (1024 * 1024)} MB RAM, but the system has ${bus.ramSizeBytes / (1024 * 1024)} MB.`);
        }

        // 1. Restore Bus & Physical RAM first
        bus.loadState(snapshot.bus);

        // 2. Restore CPU registers & execution state
        cpu.loadState(snapshot.cpu);

        // 3. Restore cards
        if (snapshot.cards && Array.isArray(snapshot.cards)) {
            snapshot.cards.forEach((entry) => {
                const card = bus.getCard(entry.slotNumber);
                if (card && typeof card.loadState === 'function' && entry.state) {
                    card.loadState(entry.state);
                }
            });
        }

        // Re-sync video badge and CRT display
        this.app.updateActiveVideoCard();
        if (this.app.crtRenderer && this.app.activeVideoCard) {
            this.app.crtRenderer.render(this.app.activeVideoCard);
        }
    }

    /* ======================================================================
     * BINARY ENVELOPE + GZIP COMPRESSION (v2) & LEGACY JSON (v1)
     * ====================================================================== */

    async pipeThroughStream(bytes, streamInstance) {
        const input = new ReadableStream({
            start(controller) {
                controller.enqueue(bytes);
                controller.close();
            }
        });
        const reader = input.pipeThrough(streamInstance).getReader();
        const chunks = [];
        let total = 0;

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                chunks.push(value);
                total += value.byteLength;
            }
        }

        const out = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
            out.set(c, offset);
            offset += c.byteLength;
        }
        return out;
    }

    /**
     * Pack a snapshot into a compact binary envelope:
     * [12-byte header: "R486", v2, jsonLen] + [UTF-8 JSON metadata] + [raw binary buffers]
     */
    packSnapshotBinary(snapshot) {
        const binaryChunks = [];

        const extractTypedArrays = (val) => {
            if (val === null || val === undefined || typeof val !== 'object') {
                return val;
            }
            if (ArrayBuffer.isView(val) && !(val instanceof DataView)) {
                const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
                const idx = binaryChunks.length;
                binaryChunks.push(u8);
                return {
                    __r486Bin: idx,
                    type: val.constructor.name,
                    byteLength: u8.byteLength
                };
            }
            if (Array.isArray(val)) {
                return val.map(extractTypedArrays);
            }
            const out = {};
            for (const key of Object.keys(val)) {
                out[key] = extractTypedArrays(val[key]);
            }
            return out;
        };

        const stripped = extractTypedArrays(snapshot);
        stripped.format = 'retro486_snapshot_v2';

        const jsonBytes = new TextEncoder().encode(JSON.stringify(stripped));
        let payloadBytes = 0;
        for (const chunk of binaryChunks) {
            payloadBytes += chunk.byteLength;
        }

        const packed = new Uint8Array(R486_HEADER_SIZE + jsonBytes.byteLength + payloadBytes);
        packed[0] = R486_MAGIC[0];
        packed[1] = R486_MAGIC[1];
        packed[2] = R486_MAGIC[2];
        packed[3] = R486_MAGIC[3];
        packed[4] = R486_BINARY_VERSION;

        const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
        view.setUint32(8, jsonBytes.byteLength, true);

        let offset = R486_HEADER_SIZE;
        packed.set(jsonBytes, offset);
        offset += jsonBytes.byteLength;

        for (const chunk of binaryChunks) {
            packed.set(chunk, offset);
            offset += chunk.byteLength;
        }

        return packed;
    }

    /**
     * Unpack a v2 binary snapshot envelope back into an object with Uint8Arrays.
     */
    unpackSnapshotBinary(bytes) {
        if (bytes.byteLength < R486_HEADER_SIZE) {
            throw new Error('Corrupt R486 snapshot: header too short.');
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const version = bytes[4];
        if (version !== R486_BINARY_VERSION) {
            throw new Error(`Unsupported R486 snapshot version: ${version}`);
        }

        const jsonLen = view.getUint32(8, true);
        if (R486_HEADER_SIZE + jsonLen > bytes.byteLength) {
            throw new Error('Corrupt R486 snapshot: invalid metadata length.');
        }

        const jsonSlice = bytes.subarray(R486_HEADER_SIZE, R486_HEADER_SIZE + jsonLen);
        const meta = JSON.parse(new TextDecoder().decode(jsonSlice));

        // Compute byte offsets for each extracted binary chunk
        const chunkOffsets = [];
        let cursor = R486_HEADER_SIZE + jsonLen;

        const collectChunks = (val) => {
            if (!val || typeof val !== 'object') return;
            if (typeof val.__r486Bin === 'number') {
                chunkOffsets[val.__r486Bin] = val.byteLength;
                return;
            }
            if (Array.isArray(val)) {
                val.forEach(collectChunks);
                return;
            }
            for (const key of Object.keys(val)) {
                collectChunks(val[key]);
            }
        };
        collectChunks(meta);

        const buffers = new Array(chunkOffsets.length);
        for (let i = 0; i < chunkOffsets.length; i++) {
            const len = chunkOffsets[i] || 0;
            if (cursor + len > bytes.byteLength) {
                throw new Error('Corrupt R486 snapshot: truncated binary payload.');
            }
            buffers[i] = bytes.slice(cursor, cursor + len);
            cursor += len;
        }

        const typedArrayCtors = {
            Uint8Array,
            Int8Array,
            Uint8ClampedArray,
            Uint16Array,
            Int16Array,
            Uint32Array,
            Int32Array,
            Float32Array,
            Float64Array
        };

        const restoreTypedArrays = (val) => {
            if (val === null || val === undefined || typeof val !== 'object') {
                return val;
            }
            if (typeof val.__r486Bin === 'number') {
                const raw = buffers[val.__r486Bin] || new Uint8Array(0);
                const Ctor = typedArrayCtors[val.type] || Uint8Array;
                if (Ctor === Uint8Array) return raw;
                return new Ctor(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / Ctor.BYTES_PER_ELEMENT));
            }
            if (Array.isArray(val)) {
                return val.map(restoreTypedArrays);
            }
            const out = {};
            for (const key of Object.keys(val)) {
                out[key] = restoreTypedArrays(val[key]);
            }
            return out;
        };

        return restoreTypedArrays(meta);
    }

    /**
     * Compress a snapshot into gzipped R486 v2 binary bytes (falls back to raw v2 if CompressionStream unavailable).
     */
    async compressSnapshot(snapshot) {
        const rawBytes = this.packSnapshotBinary(snapshot);
        const rawSize = rawBytes.byteLength;

        if (typeof CompressionStream !== 'undefined') {
            const gz = await this.pipeThroughStream(rawBytes, new CompressionStream('gzip'));
            return {
                data: gz,
                rawSize,
                compressedSize: gz.byteLength,
                algorithm: 'gzip'
            };
        }

        return {
            data: rawBytes,
            rawSize,
            compressedSize: rawSize,
            algorithm: 'raw'
        };
    }

    /**
     * Decompress either a gzipped/raw R486 v2 binary or a legacy v1 JSON snapshot.
     */
    async decompressSnapshot(input) {
        let bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

        // Detect gzip header (0x1F 0x8B)
        if (bytes.byteLength >= 2 && bytes[0] === 0x1F && bytes[1] === 0x8B) {
            if (typeof DecompressionStream === 'undefined') {
                throw new Error('DecompressionStream is not supported in this environment.');
            }
            bytes = await this.pipeThroughStream(bytes, new DecompressionStream('gzip'));
        }

        // Check R486 binary magic
        if (
            bytes.byteLength >= R486_HEADER_SIZE &&
            bytes[0] === R486_MAGIC[0] &&
            bytes[1] === R486_MAGIC[1] &&
            bytes[2] === R486_MAGIC[2] &&
            bytes[3] === R486_MAGIC[3]
        ) {
            return this.unpackSnapshotBinary(bytes);
        }

        // Legacy v1 JSON snapshot fallback
        const jsonStr = new TextDecoder().decode(bytes);
        const parsed = JSON.parse(jsonStr);
        return this.hydrateFromStorage(parsed);
    }

    /* ======================================================================
     * QUICK SLOTS (1..5) WITH COMPRESSED STORAGE & THUMBNAIL METADATA
     * ====================================================================== */

    buildSlotEntry(snapshot, compressedResult) {
        return {
            title: snapshot.title,
            dateStr: snapshot.dateStr,
            timestamp: snapshot.timestamp,
            thumbnail: snapshot.thumbnail || null,
            rawSize: compressedResult.rawSize,
            compressedSize: compressedResult.compressedSize,
            algorithm: compressedResult.algorithm,
            compressedData: compressedResult.data
        };
    }

    /**
     * Save to quick slot 1..5 using gzip compression and IndexedDB persistence.
     */
    async saveQuickSlot(slotIndex = this.currentSlot, title = '') {
        if (slotIndex < 1 || slotIndex > 5) slotIndex = 1;
        this.currentSlot = slotIndex;

        const snapshot = this.createSnapshot(title || `Quick State (Slot ${slotIndex})`);
        const compressed = await this.compressSnapshot(snapshot);
        const slotEntry = this.buildSlotEntry(snapshot, compressed);
        this.slots[slotIndex - 1] = slotEntry;

        if (this.app.storageCache && this.app.storageCache.putSaveStateSlot) {
            try {
                await this.app.storageCache.putSaveStateSlot(slotIndex, {
                    title: slotEntry.title,
                    dateStr: slotEntry.dateStr,
                    timestamp: slotEntry.timestamp,
                    thumbnail: slotEntry.thumbnail,
                    rawSize: slotEntry.rawSize,
                    compressedSize: slotEntry.compressedSize,
                    algorithm: slotEntry.algorithm,
                    data: slotEntry.compressedData
                });
            } catch (_) {}
        }

        const pct = slotEntry.rawSize > 0
            ? Math.max(0, Math.round((1 - slotEntry.compressedSize / slotEntry.rawSize) * 100))
            : 0;
        const sizeLabel = SaveStateManager.formatBytes(slotEntry.compressedSize);
        this.showOsdMessage(`💾 Slot ${slotIndex} Saved (${sizeLabel}, ${pct}% smaller)`);
        this.notifyStateChanged();
        return slotEntry;
    }

    /**
     * Load from quick slot 1..5 (decompresses from slot cache or IndexedDB on demand).
     */
    async loadQuickSlot(slotIndex = this.currentSlot) {
        if (slotIndex < 1 || slotIndex > 5) slotIndex = 1;
        this.currentSlot = slotIndex;

        let slotEntry = this.slots[slotIndex - 1];

        // If not in memory, try loading compressed record from IndexedDB
        if (!slotEntry && this.app.storageCache && this.app.storageCache.getSaveStateSlot) {
            try {
                const cached = await this.app.storageCache.getSaveStateSlot(slotIndex);
                if (cached) {
                    slotEntry = {
                        title: cached.title,
                        dateStr: cached.dateStr,
                        timestamp: cached.timestamp,
                        thumbnail: cached.thumbnail,
                        rawSize: cached.rawSize,
                        compressedSize: cached.compressedSize,
                        algorithm: cached.algorithm,
                        compressedData: cached.data
                    };
                    this.slots[slotIndex - 1] = slotEntry;
                }
            } catch (_) {}
        }

        if (!slotEntry) {
            this.showOsdMessage(`⚠️ Slot ${slotIndex} is empty!`, '#ff4444');
            return false;
        }

        try {
            const snapshot = slotEntry.compressedData
                ? await this.decompressSnapshot(slotEntry.compressedData)
                : slotEntry;
            this.restoreSnapshot(snapshot);
            this.showOsdMessage(`⚡ Quick State Restored (Slot ${slotIndex})`, '#00ff66');
            this.notifyStateChanged();
            return true;
        } catch (err) {
            console.error('Failed to restore state:', err);
            this.showOsdMessage(`❌ Error restoring Slot ${slotIndex}`, '#ff4444');
            return false;
        }
    }

    /**
     * Delete a quick slot from memory and IndexedDB.
     */
    async deleteQuickSlot(slotIndex) {
        if (slotIndex < 1 || slotIndex > 5) return false;
        this.slots[slotIndex - 1] = null;

        if (this.app.storageCache && this.app.storageCache.deleteSaveStateSlot) {
            try {
                await this.app.storageCache.deleteSaveStateSlot(slotIndex);
            } catch (_) {}
        }

        this.showOsdMessage(`🗑️ Cleared Slot ${slotIndex}`, '#ffaa00');
        this.notifyStateChanged();
        return true;
    }

    /**
     * Export snapshot to downloadable gzipped .r486state file.
     */
    async exportSnapshotToFile(slotIndex = this.currentSlot) {
        let slotEntry = this.slots[slotIndex - 1];
        let exportBytes;
        let compressedSize;
        let rawSize;

        if (slotEntry && slotEntry.compressedData) {
            exportBytes = slotEntry.compressedData;
            compressedSize = slotEntry.compressedSize;
            rawSize = slotEntry.rawSize;
        } else {
            const snapshot = slotEntry || this.createSnapshot(`Exported State ${slotIndex}`);
            const compressed = await this.compressSnapshot(snapshot);
            exportBytes = compressed.data;
            compressedSize = compressed.compressedSize;
            rawSize = compressed.rawSize;
        }

        const blob = new Blob([exportBytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = url;
        a.download = `retro486_state_slot${slotIndex}_${Date.now()}.r486state`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        const pct = rawSize > 0 ? Math.max(0, Math.round((1 - compressedSize / rawSize) * 100)) : 0;
        this.showOsdMessage(`📥 Exported Slot ${slotIndex} (${SaveStateManager.formatBytes(compressedSize)}, ${pct}% smaller)`);
    }

    /**
     * Import snapshot from uploaded .r486state file (supports gzipped v2 binary & legacy v1 JSON).
     */
    async importSnapshotFromFile(file) {
        try {
            const buf = await file.arrayBuffer();
            const snapshot = await this.decompressSnapshot(buf);
            const compressed = await this.compressSnapshot(snapshot);
            const slotEntry = this.buildSlotEntry(snapshot, compressed);

            this.slots[this.currentSlot - 1] = slotEntry;
            this.restoreSnapshot(snapshot);

            if (this.app.storageCache && this.app.storageCache.putSaveStateSlot) {
                try {
                    await this.app.storageCache.putSaveStateSlot(this.currentSlot, {
                        title: slotEntry.title,
                        dateStr: slotEntry.dateStr,
                        timestamp: slotEntry.timestamp,
                        thumbnail: slotEntry.thumbnail,
                        rawSize: slotEntry.rawSize,
                        compressedSize: slotEntry.compressedSize,
                        algorithm: slotEntry.algorithm,
                        data: slotEntry.compressedData
                    });
                } catch (_) {}
            }

            this.showOsdMessage(`📂 State Imported & Loaded (Slot ${this.currentSlot})`);
            this.notifyStateChanged();
            return snapshot;
        } catch (err) {
            console.error('Failed to import state file:', err);
            this.showOsdMessage('❌ Invalid state file!', '#ff4444');
            throw err;
        }
    }

    /**
     * Legacy v1 helper: Prepare snapshot for JSON serialization (convert Uint8Arrays to Base64).
     */
    cloneForStorage(snapshot) {
        const copy = Object.assign({}, snapshot);

        // Convert bus RAM
        if (snapshot.bus && snapshot.bus.ram) {
            const ramBytes = snapshot.bus.ram instanceof Uint8Array ? snapshot.bus.ram : new Uint8Array(snapshot.bus.ram);
            let binary = '';
            const chunk = 0x8000;
            for (let i = 0; i < ramBytes.length; i += chunk) {
                binary += String.fromCharCode.apply(null, ramBytes.subarray(i, i + chunk));
            }
            copy.bus = Object.assign({}, snapshot.bus, { ramB64: btoa(binary), ram: null });
        }

        // Convert VGA RAM
        if (snapshot.cards) {
            copy.cards = snapshot.cards.map((c) => {
                if (c.state && c.state.vga_ram) {
                    const vram = c.state.vga_ram instanceof Uint8Array ? c.state.vga_ram : new Uint8Array(c.state.vga_ram);
                    let binary = '';
                    const chunk = 0x8000;
                    for (let i = 0; i < vram.length; i += chunk) {
                        binary += String.fromCharCode.apply(null, vram.subarray(i, i + chunk));
                    }
                    return Object.assign({}, c, {
                        state: Object.assign({}, c.state, { vga_ram_b64: btoa(binary), vga_ram: null })
                    });
                }
                return c;
            });
        }

        return copy;
    }

    /**
     * Legacy v1 helper: Rehydrate snapshot from Base64 storage representation.
     */
    hydrateFromStorage(stored) {
        const copy = Object.assign({}, stored);

        // Reconstruct bus RAM from Base64
        if (copy.bus && copy.bus.ramB64) {
            const binary = atob(copy.bus.ramB64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            copy.bus = Object.assign({}, copy.bus, { ram: bytes });
            delete copy.bus.ramB64;
        }

        // Reconstruct VGA RAM
        if (copy.cards) {
            copy.cards = copy.cards.map((c) => {
                if (c.state && c.state.vga_ram_b64) {
                    const binary = atob(c.state.vga_ram_b64);
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                    const nextState = Object.assign({}, c.state, { vga_ram: bytes });
                    delete nextState.vga_ram_b64;
                    return Object.assign({}, c, { state: nextState });
                }
                return c;
            });
        }

        return copy;
    }

    async loadStoredSlotsFromCache() {
        if (!this.app.storageCache || !this.app.storageCache.listSaveStateSlots) return;
        try {
            const cachedSlots = await this.app.storageCache.listSaveStateSlots();
            for (let s = 0; s < 5; s++) {
                const cached = cachedSlots[s];
                if (cached) {
                    this.slots[s] = {
                        title: cached.title,
                        dateStr: cached.dateStr,
                        timestamp: cached.timestamp,
                        thumbnail: cached.thumbnail,
                        rawSize: cached.rawSize,
                        compressedSize: cached.compressedSize,
                        algorithm: cached.algorithm,
                        compressedData: cached.data
                    };
                }
            }
        } catch (_) {}
        this.notifyStateChanged();
    }

    /**
     * Display translucent retro OSD banner on CRT monitor.
     */
    showOsdMessage(msg, color = '#33ccff') {
        if (typeof document === 'undefined') return;

        let osd = document.getElementById('crt-osd-banner');
        if (!osd) {
            const inner = document.querySelector('.crt-frame-inner');
            if (inner) {
                osd = document.createElement('div');
                osd.id = 'crt-osd-banner';
                osd.style.cssText = `
                    position: absolute;
                    top: 14px;
                    left: 50%;
                    transform: translateX(-50%);
                    background: rgba(10, 16, 26, 0.88);
                    border: 1px solid ${color};
                    border-radius: 6px;
                    padding: 6px 14px;
                    font-family: 'Courier New', monospace;
                    font-size: 13px;
                    font-weight: bold;
                    color: ${color};
                    pointer-events: none;
                    z-index: 100;
                    box-shadow: 0 4px 14px rgba(0,0,0,0.6), 0 0 8px ${color};
                    transition: opacity 0.4s ease;
                `;
                inner.style.position = 'relative';
                inner.appendChild(osd);
            }
        }

        if (osd) {
            osd.style.borderColor = color;
            osd.style.color = color;
            osd.style.boxShadow = `0 4px 14px rgba(0,0,0,0.6), 0 0 8px ${color}`;
            osd.textContent = msg;
            osd.style.opacity = '1';

            if (this.osdTimer) clearTimeout(this.osdTimer);
            this.osdTimer = setTimeout(() => {
                if (osd) osd.style.opacity = '0';
            }, 2200);
        }
    }

    notifyStateChanged() {
        if (typeof window !== 'undefined' && window.dispatchEvent) {
            window.dispatchEvent(new CustomEvent('retro486-savestates-updated', {
                detail: { slots: this.slots, currentSlot: this.currentSlot }
            }));
        }
    }
}
