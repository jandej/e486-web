/**
 * Monitor View Controller
 * Manages the period-correct CRT display, bezel controls, degauss button,
 * brightness/contrast dials, keyboard scancode mapping, and mouse pointer lock.
 */

import { SaveStateManager } from '../save_state_manager.js';

export class MonitorView {
    constructor(app) {
        this.app = app;
        this.container = document.getElementById('tab-monitor');
        this.canvas = document.getElementById('screen');
        this.crtRenderer = app.crtRenderer;
        this.mediaRecorder = null;
        this.recordingChunks = [];
        this.recordingStartedAt = 0;
        this.recordingTimer = null;
        this.recordingVideoTracks = [];

        this.initControls();
        this.initKeyMapping();
        this.initMouseInput();
    }

    initControls() {
        // Degauss button
        const btnDegauss = document.getElementById('btn-degauss');
        if (btnDegauss) {
            btnDegauss.addEventListener('click', () => {
                this.crtRenderer.triggerDegauss();
                this.app.audioEngine.playDegaussSound();
            });
        }

        // CRT Power switch
        const btnPower = document.getElementById('btn-crt-power');
        if (btnPower) {
            btnPower.addEventListener('click', () => {
                const nowOn = !this.crtRenderer.powerOn;
                this.crtRenderer.setPower(nowOn);
                this.app.audioEngine.playSwitchClick();
                btnPower.classList.toggle('active', nowOn);
                const powerLed = document.getElementById('crt-power-led');
                if (powerLed) powerLed.classList.toggle('active', nowOn);
            });
        }

        // Phosphor / Display mode selector
        const selFilter = document.getElementById('crt-mode-select');
        if (selFilter) {
            selFilter.addEventListener('change', (e) => {
                this.crtRenderer.setMode(e.target.value);
                if (this.app.saveSetupToLocalStorage) this.app.saveSetupToLocalStorage();
            });
        }

        // Brightness & Contrast sliders
        const sliderBright = document.getElementById('crt-brightness');
        if (sliderBright) {
            sliderBright.addEventListener('input', (e) => {
                this.crtRenderer.brightness = parseFloat(e.target.value);
                if (this.app.saveSetupToLocalStorage) this.app.saveSetupToLocalStorage();
            });
        }
        const sliderContrast = document.getElementById('crt-contrast');
        if (sliderContrast) {
            sliderContrast.addEventListener('input', (e) => {
                this.crtRenderer.contrast = parseFloat(e.target.value);
                if (this.app.saveSetupToLocalStorage) this.app.saveSetupToLocalStorage();
            });
        }

        // Click monitor to resume audio context and capture PS/2 mouse input.
        this.canvas.addEventListener('click', () => {
            this.app.audioEngine.ensureContext();
            if (this.canvas.requestPointerLock && document.pointerLockElement !== this.canvas) {
                this.canvas.requestPointerLock();
            }
        });

        // Fullscreen
        const btnFullscreen = document.getElementById('btn-fullscreen');
        if (btnFullscreen) {
            btnFullscreen.addEventListener('click', () => {
                if (this.canvas.requestFullscreen) this.canvas.requestFullscreen();
            });
        }

        const btnScreenshot = document.getElementById('btn-crt-screenshot');
        if (btnScreenshot) {
            btnScreenshot.addEventListener('click', () => this.saveScreenshot());
        }

        const btnRecord = document.getElementById('btn-crt-record');
        if (btnRecord) {
            btnRecord.addEventListener('click', () => {
                if (this.mediaRecorder?.state === 'recording') {
                    this.stopRecording();
                } else {
                    this.startRecording();
                }
            });
        }

        // Instant Save States Controls
        const slotSelect = document.getElementById('select-savestate-slot');
        if (slotSelect) {
            slotSelect.addEventListener('change', (e) => {
                this.app.saveStateManager.currentSlot = parseInt(e.target.value, 10) || 1;
                this.renderSaveStateTray(this.app.saveStateManager.slots, this.app.saveStateManager.currentSlot);
            });
        }

        const btnQuickSave = document.getElementById('btn-quicksave');
        if (btnQuickSave) {
            btnQuickSave.addEventListener('click', () => {
                const slot = parseInt(slotSelect ? slotSelect.value : 1, 10);
                this.app.saveStateManager.saveQuickSlot(slot);
            });
        }

        const btnQuickLoad = document.getElementById('btn-quickload');
        if (btnQuickLoad) {
            btnQuickLoad.addEventListener('click', () => {
                const slot = parseInt(slotSelect ? slotSelect.value : 1, 10);
                this.app.saveStateManager.loadQuickSlot(slot);
            });
        }

        const btnExport = document.getElementById('btn-export-state');
        if (btnExport) {
            btnExport.addEventListener('click', () => {
                const slot = parseInt(slotSelect ? slotSelect.value : 1, 10);
                this.app.saveStateManager.exportSnapshotToFile(slot);
            });
        }

        const btnImport = document.getElementById('btn-import-state');
        const fileInput = document.getElementById('input-import-state');
        if (btnImport && fileInput) {
            btnImport.addEventListener('click', () => fileInput.click());
            fileInput.addEventListener('change', (e) => {
                if (e.target.files && e.target.files.length > 0) {
                    this.app.saveStateManager.importSnapshotFromFile(e.target.files[0]);
                    fileInput.value = '';
                }
            });
        }

        const updateSaveStateUi = (slots, currentSlot) => {
            if (slotSelect) {
                slotSelect.value = String(currentSlot || 1);
                for (let i = 0; i < 5; i++) {
                    const opt = slotSelect.options[i];
                    if (opt) {
                        const s = slots[i];
                        if (s) {
                            const sz = s.compressedSize ? ` · ${SaveStateManager.formatBytes(s.compressedSize)}` : '';
                            opt.textContent = `Slot ${i + 1} (${s.dateStr}${sz})`;
                        } else {
                            opt.textContent = `Slot ${i + 1} (Empty)`;
                        }
                    }
                }
            }
            this.renderSaveStateTray(slots, currentSlot);
        };

        window.addEventListener('retro486-savestates-updated', (ev) => {
            updateSaveStateUi(ev.detail.slots, ev.detail.currentSlot);
        });

        // Initial tray render
        updateSaveStateUi(this.app.saveStateManager.slots, this.app.saveStateManager.currentSlot);
    }

    initMouseInput() {
        if (!this.canvas || !('pointerLockElement' in document)) return;

        this.mouseButtons = 0;
        const buttonMasks = [0x01, 0x04, 0x02];
        const isCaptured = () => document.pointerLockElement === this.canvas;
        const updateCaptureStatus = () => {
            const status = document.getElementById('mouse-capture-status');
            if (status) {
                status.textContent = isCaptured()
                    ? '🖱 Mouse captured · Esc to release'
                    : '🖱 Click CRT to capture mouse';
            }
        };
        const sendPacket = (dx = 0, dy = 0) => {
            if (isCaptured()) this.app.bus.ps2PutMouse(dx, dy, this.mouseButtons);
        };

        document.addEventListener('pointerlockchange', () => {
            if (!isCaptured() && this.mouseButtons) {
                this.mouseButtons = 0;
                this.app.bus.ps2PutMouse(0, 0, 0);
            }
            updateCaptureStatus();
            if (isCaptured()) sendPacket();
        });

        this.canvas.addEventListener('mousemove', (e) => {
            if (!isCaptured()) return;
            sendPacket(e.movementX, -e.movementY);
        });

        this.canvas.addEventListener('mousedown', (e) => {
            const mask = buttonMasks[e.button];
            if (mask === undefined) return;
            this.mouseButtons |= mask;
            if (isCaptured()) {
                e.preventDefault();
                sendPacket();
            }
        });

        document.addEventListener('mouseup', (e) => {
            const mask = buttonMasks[e.button];
            if (mask === undefined) return;
            this.mouseButtons &= ~mask;
            if (isCaptured()) sendPacket();
        });

        this.canvas.addEventListener('contextmenu', (e) => {
            if (isCaptured()) e.preventDefault();
        });

        updateCaptureStatus();
    }

    setCaptureStatus(message, isError = false) {
        const status = document.getElementById('crt-capture-status');
        if (!status) return;
        status.textContent = message;
        status.style.color = isError ? 'var(--accent-red)' : 'var(--text-muted)';
    }

    captureFilename(extension) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        return `retro486-${timestamp}.${extension}`;
    }

    downloadCapture(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    saveScreenshot() {
        if (!this.canvas?.toBlob) {
            this.setCaptureStatus('PNG capture is not supported by this browser.', true);
            return;
        }
        this.canvas.toBlob((blob) => {
            if (!blob) {
                this.setCaptureStatus('Could not create the PNG screenshot.', true);
                return;
            }
            this.downloadCapture(blob, this.captureFilename('png'));
            this.setCaptureStatus('PNG screenshot saved.');
        }, 'image/png');
    }

    startRecording() {
        if (!this.canvas?.captureStream || typeof MediaRecorder === 'undefined') {
            this.setCaptureStatus('WebM recording is not supported by this browser.', true);
            return;
        }

        this.app.audioEngine.ensureContext();
        const videoStream = this.canvas.captureStream(30);
        this.recordingVideoTracks = videoStream.getVideoTracks();
        const tracks = [...this.recordingVideoTracks];
        const audioStream = this.app.audioEngine.getCaptureStream();
        if (audioStream) tracks.push(...audioStream.getAudioTracks());

        const preferredTypes = [
            'video/webm;codecs=vp9,opus',
            'video/webm;codecs=vp8,opus',
            'video/webm'
        ];
        const mimeType = preferredTypes.find(type => MediaRecorder.isTypeSupported(type));

        try {
            this.recordingChunks = [];
            this.mediaRecorder = new MediaRecorder(new MediaStream(tracks), mimeType ? { mimeType } : undefined);
            this.mediaRecorder.addEventListener('dataavailable', (event) => {
                if (event.data.size > 0) this.recordingChunks.push(event.data);
            });
            this.mediaRecorder.addEventListener('stop', () => this.saveRecording());
            this.mediaRecorder.addEventListener('error', () => {
                this.setCaptureStatus('Recording failed.', true);
                this.resetRecordingUi();
            });
            this.recordingStartedAt = performance.now();
            this.mediaRecorder.start(1000);
            this.updateRecordingStatus();
            this.recordingTimer = window.setInterval(() => this.updateRecordingStatus(), 1000);
            const button = document.getElementById('btn-crt-record');
            if (button) {
                button.textContent = '⏹';
                button.title = 'Stop and save WebM recording';
                button.setAttribute('aria-label', 'Stop and save WebM recording');
            }
        } catch (err) {
            this.setCaptureStatus(`Could not start recording: ${err.message}`, true);
            this.resetRecordingUi();
        }
    }

    stopRecording() {
        if (this.mediaRecorder?.state === 'recording') this.mediaRecorder.stop();
    }

    updateRecordingStatus() {
        const seconds = Math.floor((performance.now() - this.recordingStartedAt) / 1000);
        this.setCaptureStatus(`Recording WebM${this.app.audioEngine.getCaptureStream() ? ' + audio' : ''} · ${seconds}s`);
    }

    saveRecording() {
        const type = this.mediaRecorder?.mimeType || 'video/webm';
        const blob = new Blob(this.recordingChunks, { type });
        if (blob.size > 0) {
            this.downloadCapture(blob, this.captureFilename('webm'));
            this.setCaptureStatus(`WebM recording saved (${Math.ceil(blob.size / 1024)} KB).`);
        } else {
            this.setCaptureStatus('Recording produced no data.', true);
        }
        this.resetRecordingUi();
    }

    resetRecordingUi() {
        if (this.recordingTimer) {
            window.clearInterval(this.recordingTimer);
            this.recordingTimer = null;
        }
        this.mediaRecorder = null;
        this.recordingChunks = [];
        this.recordingVideoTracks.forEach(track => track.stop());
        this.recordingVideoTracks = [];
        const button = document.getElementById('btn-crt-record');
        if (button) {
            button.textContent = '⏺';
            button.title = 'Start WebM recording';
            button.setAttribute('aria-label', 'Start WebM recording');
        }
    }

    renderSaveStateTray(slots, currentSlot = 1) {
        const tray = document.getElementById('savestate-slots-tray');
        if (!tray) return;

        tray.innerHTML = '';
        let totalCompressed = 0;
        let occupiedCount = 0;

        for (let i = 0; i < 5; i++) {
            const slotNum = i + 1;
            const entry = slots ? slots[i] : null;
            if (entry) {
                occupiedCount++;
                totalCompressed += entry.compressedSize || 0;
            }

            const card = document.createElement('div');
            card.className = `savestate-slot-card ${currentSlot === slotNum ? 'selected' : ''}`;

            const thumbBox = document.createElement('div');
            thumbBox.className = 'savestate-thumb-box';

            const badge = document.createElement('span');
            badge.className = 'savestate-slot-badge';
            badge.textContent = `S${slotNum}`;
            thumbBox.appendChild(badge);

            if (entry && entry.thumbnail) {
                const img = document.createElement('img');
                img.src = entry.thumbnail;
                img.alt = `Slot ${slotNum} CRT Preview`;
                thumbBox.appendChild(img);
            } else {
                const emptyLabel = document.createElement('span');
                emptyLabel.className = 'savestate-thumb-empty';
                emptyLabel.textContent = entry ? 'SAVED STATE' : 'EMPTY SLOT';
                thumbBox.appendChild(emptyLabel);
            }
            card.appendChild(thumbBox);

            const meta = document.createElement('div');
            meta.className = 'savestate-slot-meta';
            if (entry) {
                const timeSpan = document.createElement('span');
                timeSpan.textContent = entry.dateStr || 'Saved';
                const sizeSpan = document.createElement('span');
                sizeSpan.className = 'savestate-size-pill';
                const pct = entry.rawSize > 0
                    ? Math.max(0, Math.round((1 - (entry.compressedSize || 0) / entry.rawSize) * 100))
                    : 0;
                const szText = SaveStateManager.formatBytes(entry.compressedSize || 0);
                sizeSpan.textContent = pct > 0 ? `${szText} (${pct}%↓)` : szText;
                sizeSpan.title = entry.rawSize
                    ? `Compressed from ${SaveStateManager.formatBytes(entry.rawSize)} (${entry.algorithm || 'gzip'})`
                    : szText;
                meta.appendChild(timeSpan);
                meta.appendChild(sizeSpan);
            } else {
                const emptyMeta = document.createElement('span');
                emptyMeta.textContent = 'No snapshot';
                meta.appendChild(emptyMeta);
            }
            card.appendChild(meta);

            const actions = document.createElement('div');
            actions.className = 'savestate-slot-actions';

            const btnSave = document.createElement('button');
            btnSave.className = 'btn-small btn-accent';
            btnSave.textContent = '💾 Save';
            btnSave.title = `Save to Slot ${slotNum}`;
            btnSave.addEventListener('click', (e) => {
                e.stopPropagation();
                this.app.saveStateManager.saveQuickSlot(slotNum);
            });

            const btnLoad = document.createElement('button');
            btnLoad.className = 'btn-small';
            btnLoad.textContent = '⚡ Load';
            btnLoad.disabled = !entry;
            btnLoad.title = entry ? `Load Slot ${slotNum}` : `Slot ${slotNum} is empty`;
            btnLoad.addEventListener('click', (e) => {
                e.stopPropagation();
                this.app.saveStateManager.loadQuickSlot(slotNum);
            });

            actions.appendChild(btnSave);
            actions.appendChild(btnLoad);

            if (entry) {
                const btnDel = document.createElement('button');
                btnDel.className = 'btn-small btn-danger btn-slot-del';
                btnDel.textContent = '✕';
                btnDel.title = `Clear Slot ${slotNum}`;
                btnDel.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.app.saveStateManager.deleteQuickSlot(slotNum);
                });
                actions.appendChild(btnDel);
            }

            card.appendChild(actions);

            card.addEventListener('click', () => {
                this.app.saveStateManager.currentSlot = slotNum;
                const slotSelect = document.getElementById('select-savestate-slot');
                if (slotSelect) slotSelect.value = String(slotNum);
                this.renderSaveStateTray(this.app.saveStateManager.slots, slotNum);
            });

            if (entry) {
                card.addEventListener('dblclick', () => {
                    this.app.saveStateManager.loadQuickSlot(slotNum);
                });
            }

            tray.appendChild(card);
        }

        const statusEl = document.getElementById('savestate-status-text');
        if (statusEl) {
            if (occupiedCount > 0) {
                statusEl.textContent = `${occupiedCount}/5 slots used · ${SaveStateManager.formatBytes(totalCompressed)} gzipped | Shift+F6 Save · Shift+F9 Load`;
            } else {
                statusEl.textContent = 'Hotkeys: Shift+F6 Save | Shift+F9 Load (Gzip)';
            }
        }
    }

    initKeyMapping() {
        // Complete IBM PC/AT PS/2 Scancode Set 1 lookup table (including 0xE0 extended keys)
        this.keyMap = {
            'Escape': 0x01, 'Digit1': 0x02, 'Digit2': 0x03, 'Digit3': 0x04,
            'Digit4': 0x05, 'Digit5': 0x06, 'Digit6': 0x07, 'Digit7': 0x08,
            'Digit8': 0x09, 'Digit9': 0x0A, 'Digit0': 0x0B, 'Minus': 0x0C,
            'Equal': 0x0D, 'Backspace': 0x0E, 'Tab': 0x0F, 'KeyQ': 0x10,
            'KeyW': 0x11, 'KeyE': 0x12, 'KeyR': 0x13, 'KeyT': 0x14,
            'KeyY': 0x15, 'KeyU': 0x16, 'KeyI': 0x17, 'KeyO': 0x18,
            'KeyP': 0x19, 'BracketLeft': 0x1A, 'BracketRight': 0x1B, 'Enter': 0x1C,
            'ControlLeft': 0x1D, 'KeyA': 0x1E, 'KeyS': 0x1F, 'KeyD': 0x20,
            'KeyF': 0x21, 'KeyG': 0x22, 'KeyH': 0x23, 'KeyJ': 0x24,
            'KeyK': 0x25, 'KeyL': 0x26, 'Semicolon': 0x27, 'Quote': 0x28,
            'Backquote': 0x29, 'ShiftLeft': 0x2A, 'Backslash': 0x2B, 'KeyZ': 0x2C,
            'KeyX': 0x2D, 'KeyC': 0x2E, 'KeyV': 0x2F, 'KeyB': 0x30,
            'KeyN': 0x31, 'KeyM': 0x32, 'Comma': 0x33, 'Period': 0x34,
            'Slash': 0x35, 'ShiftRight': 0x36, 'NumpadMultiply': 0x37, 'AltLeft': 0x38,
            'Space': 0x39, 'CapsLock': 0x3A, 'F1': 0x3B, 'F2': 0x3C,
            'F3': 0x3D, 'F4': 0x3E, 'F5': 0x3F, 'F6': 0x40,
            'F7': 0x41, 'F8': 0x42, 'F9': 0x43, 'F10': 0x44,
            'NumLock': 0x45, 'ScrollLock': 0x46,
            'Numpad7': 0x47, 'Numpad8': 0x48, 'Numpad9': 0x49, 'NumpadSubtract': 0x4A,
            'Numpad4': 0x4B, 'Numpad5': 0x4C, 'Numpad6': 0x4D, 'NumpadAdd': 0x4E,
            'Numpad1': 0x4F, 'Numpad2': 0x50, 'Numpad3': 0x51, 'Numpad0': 0x52,
            'NumpadDecimal': 0x53, 'F11': 0x57, 'F12': 0x58,
            // Extended 0xE0 scancodes
            'NumpadEnter': 0xE01C, 'ControlRight': 0xE01D, 'NumpadDivide': 0xE035,
            'AltRight': 0xE038, 'Home': 0xE047, 'ArrowUp': 0xE048,
            'PageUp': 0xE049, 'ArrowLeft': 0xE04B, 'ArrowRight': 0xE04D,
            'End': 0xE04F, 'ArrowDown': 0xE050, 'PageDown': 0xE051,
            'Insert': 0xE052, 'Delete': 0xE053
        };

        window.addEventListener('keydown', (e) => {
            const monitorTab = document.getElementById('tab-monitor');
            if (monitorTab && !monitorTab.classList.contains('active')) return;
            if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;

            // Instant Save State Hotkeys: Shift+F6 (Save), Shift+F9 (Load)
            if ((e.code === 'F6' && (e.shiftKey || e.ctrlKey))) {
                e.preventDefault();
                const slotSelect = document.getElementById('select-savestate-slot');
                const slot = parseInt(slotSelect ? slotSelect.value : 1, 10);
                this.app.saveStateManager.saveQuickSlot(slot);
                return;
            }
            if ((e.code === 'F9' && (e.shiftKey || e.ctrlKey))) {
                e.preventDefault();
                const slotSelect = document.getElementById('select-savestate-slot');
                const slot = parseInt(slotSelect ? slotSelect.value : 1, 10);
                this.app.saveStateManager.loadQuickSlot(slot);
                return;
            }

            const sc = this.keyMap[e.code];
            if (sc !== undefined) {
                this.app.bus.ps2PutKeycode(true, sc);
                e.preventDefault();
            }
        });

        window.addEventListener('keyup', (e) => {
            const monitorTab = document.getElementById('tab-monitor');
            if (monitorTab && !monitorTab.classList.contains('active')) return;
            if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;

            const sc = this.keyMap[e.code];
            if (sc !== undefined) {
                this.app.bus.ps2PutKeycode(false, sc);
                e.preventDefault();
            }
        });
    }

    sendQuickKey(code) {
        const sc = this.keyMap ? this.keyMap[code] : undefined;
        if (sc !== undefined) {
            this.app.bus.ps2PutKeycode(true, sc);
            setTimeout(() => this.app.bus.ps2PutKeycode(false, sc), 50);
        }
    }
}
