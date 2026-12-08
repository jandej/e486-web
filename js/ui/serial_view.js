export class SerialView {
    constructor(app) {
        this.bus = app.bus;
        this.output = document.getElementById('serial-output');
        this.input = document.getElementById('serial-input');
        this.url = document.getElementById('serial-url');
        this.status = document.getElementById('serial-status');
        this.connectButton = document.getElementById('serial-connect');
        this.socket = null;
        this.pendingOutput = [];
        this.flushScheduled = false;

        this.bus.serialTransmit = byte => this.transmit(byte);
        this.connectButton.addEventListener('click', () => {
            if (this.socket) this.disconnect();
            else this.connect();
        });
        document.getElementById('serial-clear').addEventListener('click', () => {
            this.output.textContent = '';
        });
        this.input.addEventListener('input', () => {
            const bytes = Array.from(this.input.value, char => {
                const code = char.codePointAt(0);
                return code <= 255 ? code : 0x3f;
            });
            this.input.value = '';
            this.receive(bytes);
        });
        this.input.addEventListener('keydown', event => this.handleKey(event));
    }

    receive(bytes) {
        const accepted = this.bus.serialReceive(bytes);
        if (accepted < bytes.length) {
            this.status.textContent = `COM1 receive buffer full: ${bytes.length - accepted} bytes dropped`;
        }
    }

    handleKey(event) {
        const keys = {
            Enter: [13], Backspace: [8], Tab: [9], Escape: [27],
            ArrowUp: [27, 91, 65], ArrowDown: [27, 91, 66],
            ArrowRight: [27, 91, 67], ArrowLeft: [27, 91, 68]
        };
        let bytes = keys[event.key];
        if (event.ctrlKey && !event.altKey && /^[a-z]$/i.test(event.key) &&
            !['v', 'x', 'a'].includes(event.key.toLowerCase())) {
            bytes = [event.key.toUpperCase().charCodeAt(0) - 64];
        }
        if (bytes) {
            event.preventDefault();
            this.receive(bytes);
        }
    }

    transmit(byte) {
        this.pendingOutput.push(byte);
        if (!this.flushScheduled) {
            this.flushScheduled = true;
            queueMicrotask(() => this.flush());
        }
    }

    flush() {
        this.flushScheduled = false;
        const bytes = Uint8Array.from(this.pendingOutput);
        this.pendingOutput = [];
        if (!bytes.length) return;

        let text = '';
        for (const byte of bytes) text += String.fromCharCode(byte);
        this.output.textContent = (this.output.textContent + text).slice(-131072);
        this.output.scrollTop = this.output.scrollHeight;

        if (this.socket && this.socket.readyState === WebSocket.OPEN) {
            this.socket.send(bytes);
        }
    }

    connect() {
        let socket;
        try {
            const url = new URL(this.url.value);
            if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
                throw new Error('Use a ws:// or wss:// URL');
            }
            socket = new WebSocket(url.href);
        } catch (error) {
            this.status.textContent = `Connection failed: ${error.message}`;
            return;
        }
        this.socket = socket;
        socket.binaryType = 'arraybuffer';
        this.connectButton.textContent = 'Disconnect';
        this.status.textContent = 'Connecting...';
        let failed = false;
        socket.addEventListener('open', () => {
            if (this.socket === socket) this.status.textContent = 'Connected';
        });
        socket.addEventListener('message', event => {
            if (this.socket !== socket) return;
            const bytes = typeof event.data === 'string'
                ? new TextEncoder().encode(event.data)
                : new Uint8Array(event.data);
            this.receive(bytes);
        });
        socket.addEventListener('error', () => {
            if (this.socket === socket) {
                failed = true;
                this.status.textContent = 'WebSocket error';
            }
        });
        socket.addEventListener('close', () => {
            if (this.socket !== socket) return;
            this.socket = null;
            this.connectButton.textContent = 'Connect';
            this.status.textContent = failed ? 'Connection failed' : 'Disconnected';
        });
    }

    disconnect() {
        const socket = this.socket;
        this.socket = null;
        socket.close();
        this.connectButton.textContent = 'Connect';
        this.status.textContent = 'Disconnected';
    }
}
