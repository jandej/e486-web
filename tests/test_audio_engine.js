/**
 * Automated tests for AudioEngine capture-stream support.
 */

import assert from 'node:assert/strict';
import { AudioEngine } from '../js/audio_engine.js';

console.log('Running Audio Engine Tests...');

class FakeNode {
    constructor() {
        this.connections = [];
    }

    connect(node) {
        this.connections.push(node);
    }
}

class FakeAudioContext {
    constructor() {
        this.state = 'running';
        this.currentTime = 0;
        this.destination = new FakeNode();
    }

    createGain() {
        const gain = new FakeNode();
        gain.gain = { setValueAtTime() {} };
        return gain;
    }

    createMediaStreamDestination() {
        const destination = new FakeNode();
        destination.stream = { id: 'capture-stream' };
        return destination;
    }
}

const originalWindow = globalThis.window;
globalThis.window = { AudioContext: FakeAudioContext };

try {
    const engine = new AudioEngine();
    const firstStream = engine.getCaptureStream();
    const secondStream = engine.getCaptureStream();

    assert.equal(firstStream.id, 'capture-stream', 'Capture stream should come from the audio destination');
    assert.equal(secondStream, firstStream, 'Audio capture destination should be reused');
    assert(engine.masterGain.connections.includes(engine.ctx.destination), 'Master gain should feed browser audio output');
    assert(engine.masterGain.connections.includes(engine.captureDestination), 'Master gain should feed recording output');
} finally {
    globalThis.window = originalWindow;
}

console.log('✅ All Audio Engine tests passed!');
