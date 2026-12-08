# Retro486 Pro — Pure-JavaScript Intel 80486DX2 PC & Motherboard Emulator

A 100% browser-based, dependency-free **Intel 80486DX2-66 PC, Motherboard & Modular ISA/VLB Adapter Card Emulator** written in pure ES6 JavaScript. Runs real unmodified **SeaBIOS**, **VGA BIOS**, **FreeDOS 1.3**, and classic DOS games (Commander Keen 4, Wolfenstein 3D, Duke Nukem II, DOOM) directly in the browser.

**▶ Live demo:** <https://jandej.github.io/e486-web/>

---

## Screenshots

### 🖥️ CRT Monitor & FreeDOS 1.3 Boot
![CRT Monitor & FreeDOS 1.3](docs/screenshots/crt-monitor.png)

### 🔌 Interactive 486 VLB/ISA Motherboard & Expansion Slots
![486 Motherboard & Slots](docs/screenshots/motherboard.png)

### 💾 Storage Bay & Pre-Bundled Disk Library
![Storage Bay & Disk Library](docs/screenshots/storage-bay.png)

### 🛠️ Custom ISA/VLB Adapter Card Studio & Test Bench
![Custom Card Studio](docs/screenshots/card-studio.png)

### ⚙️ Live 80486 CPU Registers & Physical Memory Hex Inspector
![System & Diagnostics](docs/screenshots/system-diagnostics.png)

---

## Features

- **Full Intel 80486DX2 CPU with Integrated FPU (`js/cpu_486.js`, `js/fpu_487.js`)**
  - Real Mode, 16/32-bit Protected Mode, Virtual 8086 (V86) Mode
  - 32-bit Demand Paging (`CR0.PG`, `CR3`) with 512-entry hardware TLB
  - Hardware Task Switching (`TSS`), `CPUID`, `BSWAP`, `CMPXCHG`, `XADD`, `INVLPG`
  - Integrated x87 Floating-Point Unit (`FPU`)
- **AT / i440FX Motherboard & Chipset (`js/retro_bus.js`, `js/bios_rom.js`)**
  - Dual 8259A Programmable Interrupt Controllers (Master/Slave PIC)
  - 8254 Programmable Interval Timer (PIT Channels 0, 1, 2 + PC Speaker + SeaBIOS PM Timer `0x3CC`)
  - MC146818 CMOS Real-Time Clock & NVRAM
  - 8042 PS/2 Keyboard & Mouse Controller + A20 Gate (`0x92` / `0x60`)
  - Interactive 486 Motherboard visualizer with live address/data bus, IRQ lines, and 7-segment POST display
- **Hot-Pluggable ISA / VLB Expansion Cards (`js/cards/`)**
  - **SVGA / Bochs VBE Display Card (`vga_card.js`)**: Text modes (`03h`), CGA (`04h`/`06h`), EGA/VGA Planar 16-color (`0Dh`/`0Eh`/`10h`/`12h`) with hardware Pel Panning & Split-Screen `LINE_COMPARE`, Mode 13h (`320x200x256`), Mode-X, and VBE LFB
  - **EGA 64-Color Planar Card (`ega_card.js`)** & **CGA Card (`cga_card.js`)**
  - **SoundBlaster 16 + AdLib OPL3 Card (`soundblaster_card.js`)**: WebAudio synthesis, DSP DMA playback, configurable IRQ/DMA/Port jumpers
  - **Roland MPU-401 MIDI Interface Card + Built-In SC-55 Synth (`mpu401_card.js`)**: UART-mode MIDI interface (`0x330`/`0x331`, IRQ 9) with built-in 16-channel polyphonic General MIDI WebAudio synthesizer (instruments, Channel 10 drums, pitch bend, expression, sustain) and Web MIDI API hardware routing
  - **CH Products / Gravis ISA Gameport Card (`gameport_card.js`)**: Standard IBM PC Game Control Adapter (Port `0x201`) with NE558 quad timer RC circuit emulation, dual DB-15 joystick ports, and HTML5 Gamepad API controller support
  - **Novell NE2000 Ethernet Card (`ne2000_card.js`)**: 16-bit ISA Ethernet adapter (`0x300`, IRQ 9) with DP8390 controller & 16KB packet buffer
  - **Internal PC Speaker Subsystem (`pcspeaker_card.js`)**: PIT Channel 2 and Port `0x61` square-wave sound synthesizer
  - **Multi-I/O Storage Controller (`multio_card.js`)**: Dual-channel ATA/ATAPI IDE (`C:`, `D:`, `E:` CD-ROM) + `EMULINK` Floppy Controller (`A:`, `B:`)
  - **Port 80h POST Diagnostic Card (`post_card.js`)** & live **In-Browser Custom JS Card SDK**
- **Instant Save States & Snapshot Engine (`js/save_state_manager.js`)**
  - Freeze-frame state captures of the 80486 CPU (registers, segments, CR0-CR3, flags, TLB, x87 FPU), 16MB/64MB physical RAM, motherboard chipset (PIC, PIT, DMA, CMOS, KBC, Serial UART), and all installed modular cards (VGA/VBE VRAM, SoundBlaster, MPU-401, Gameport)
  - Quick-Save (`Shift+F6`) and Quick-Load (`Shift+F9`) for Slots 1–5 with on-screen CRT OSD notification banner
  - Full `.r486state` snapshot file export and import for sharing game saves and machine states
- **Browser Persistence (`js/storage_cache.js`)**
  - Automatically caches ROMs, floppy images, custom uploaded `.img`/`.iso` files, and dirty DOS disk writes in browser `IndexedDB` + `localStorage`
  - Persists hardware setup (RAM size, CPU speed, CRT bezel effects, installed slot cards, and mounted drives) across browser reloads
- **COM1 Serial Bridge**
  - Exchange bytes between DOS software using COM1 (`3F8h`, IRQ 4) and the browser serial panel or a user-supplied WebSocket server.
  - WebSocket binary frames contain raw serial bytes; incoming text frames are UTF-8 encoded. The panel is a plain-text monitor, not an ANSI terminal. Serial transfer is buffered rather than baud-rate timed.

## Quick Start

Start any static HTTP server in the project root:

```bash
npm start
# or: python3 -m http.server 8080
```

Then open **http://localhost:8080/** in your browser.

## Running Automated Unit Tests

```bash
npm test
```

## Directory Structure

```text
├── index.html              # Main Retro486 Pro Hardware Lab UI
├── package.json            # Project manifest, npm start & test scripts
├── LICENSE                 # BSD-3-Clause license and third-party notices
├── css/                    # CRT monitor, motherboard & storage bay styling
├── js/
│   ├── app.js              # Main emulator coordinator & UI bindings
│   ├── audio_engine.js     # Web Audio manager (SoundBlaster DSP, OPL3, PC speaker)
│   ├── bios_rom.js         # SeaBIOS & VGA BIOS loader + fallback ROM
│   ├── cards/              # Modular ISA/VLB expansion cards (VGA, SB16, NE2000, MPU-401...)
│   ├── cpu_486.js          # Intel 80486DX2 CPU core (Real/PM/V86/Paging)
│   ├── crt_renderer.js     # CRT monitor shader & scanline renderer
│   ├── fpu_487.js          # Integrated x87 Floating-Point Unit (FPU)
│   ├── retro_bus.js        # System bus, PIC, PIT, DMA, CMOS, 8042, PCI
│   ├── storage_cache.js    # IndexedDB + localStorage persistence engine
│   ├── ui/                 # Motherboard, Storage Bay & Card Editor views
│   └── vgafont.js          # IBM VGA 8x16 Code Page 437 bitmap font
├── data/                   # SeaBIOS (bios.bin), VGA BIOS (vgabios.bin), FreeDOS 1.3 (dos.img)
├── extra_disks/            # Pre-bundled 1.44MB DOS game & utility floppy images
├── projects/               # Sample projects & add-ons
├── docs/screenshots/       # UI screenshots for documentation
└── tests/                  # Node.js unit test suites
```

## Credits & Acknowledgements

- **[tiny386](https://github.com/hchunhui/tiny386)** by Chunhui He — Retro486's CPU core (`js/cpu_486.js`), system bus & chipset (`js/retro_bus.js`), integrated FPU (`js/fpu_487.js`), VGA font (`js/vgafont.js`), IDE controller (`js/cards/multio_card.js`), and BIOS ROM loader (`js/bios_rom.js`) are pure JavaScript ports and adaptations of tiny386.
- **Fabrice Bellard** — Original author of the VGA emulation (`vga.c`), IDE emulation (`ide.c`), and PIC/PIT interrupt/timer controllers from QEMU / TinyEMU, ported via tiny386.
- **[SeaBIOS](https://www.seabios.org/)** — Open-source 16-bit x86 BIOS implementation used for system initialization.
- **[FreeDOS](https://www.freedos.org/)** — Open-source DOS-compatible operating system.

## License

This project is licensed under the [BSD-3-Clause License](LICENSE). Portions derived from tiny386 are Copyright (c) 2024-2025 Chunhui He (BSD-3-Clause). Portions derived from QEMU / TinyEMU are Copyright (c) 2003-2017 Fabrice Bellard (MIT). See the [LICENSE](LICENSE) file for complete details.

