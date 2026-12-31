# Maddie Synths

Open-source Eurorack modules that exist both as hardware and as VCV Rack modules. This glossary fixes the words for a module and its parts.

## Language

### A module and its layers

**Module**:
One Eurorack instrument design, known by one kebab-case name across whichever layers it has. A module is a design, not a physical object.
_Avoid_: using "module" alone for only the firmware or only the Rack module

**Firmware**:
The program that runs on a module's hardware.
_Avoid_: Sketch

**Rack module**:
The form of a module that runs in VCV Rack.
_Avoid_: Plugin (the plugin is the whole collection), VCV port

**Web module**:
The form of a module that runs in a browser.
_Avoid_: Simulator, web port

**Core**:
The single platform-pure implementation of a module's algorithm, used by the firmware, the Rack module, and the web module.

**Voice**:
A core that produces audible sound.

**Engine**:
A core that produces control signals or timing, such as a clock or an LFO.

**Effect**:
A core that changes an audio signal it receives.

**Sequencer library**:
The shared sequencer code for the #30 platform. It is not a core, because no Rack module uses it.
_Avoid_: Sequencer engine

### Front plates

**Faceplate**:
The physical front plate of a hardware module.
_Avoid_: Plate, front panel

**Blank**:
A faceplate with no graphics, no text, and no control holes. It only fills rack space, and it is not a module.

**Unlabeled faceplate**:
A faceplate that has its control holes but no graphics or text.

**House style**:
The layout and branding rules that Maddie Synths faceplates share. A port's faceplate may keep its upstream layout instead.

**Panel**:
The front of a Rack module: a rendered picture of what the module's faceplate would look like.

**Labeled panel**:
A panel that shows the controls with that module's own names.

**Hardware panel**:
A panel that shows the platform's generic faceplate.
_Avoid_: Panel mode, generic panel

### In the browser

**Bench**:
The fixed set of sources and monitors that surrounds a web module on the page. A bench holds one web module and has no cables.
_Avoid_: Rack, patch

**Source**:
One part of the bench that feeds an input jack of the web module: a clock, a manual trigger, an LFO, a fixed voltage, or a note sequence.

**Monitor tone**:
A tone that the bench plays from one CV or gate output of the web module, so the reader can hear a module that makes no sound of its own.

### Samples

**Sample bank**:
The ordered set of recorded sounds that one sample-playing module carries. Its size and order are fixed by the module.
_Avoid_: Sample set, kit

**Slot**:
One numbered place in a sample bank. A slot holds one sound or is empty.

**Sample group**:
Six adjacent slots of the mod2-sample bank, chosen together by one control.
_Avoid_: Bank (a bank is all the slots)

**Sample header**:
The generated file that gives a sample bank to a firmware when the firmware is built.

**Sample bank builder**:
The browser tool with which a reader fills a sample bank and gets it in a form that a unit can take.
_Avoid_: Sampler (the sampler is the module), converter

### Hardware and build

**Board**:
The electronics of a module: the PCB with its parts. The firmware runs on it.

**Unit**:
One built copy of a module: a board with its faceplate fitted and its firmware flashed.

**Platform**:
A board that several modules share: MOD1, MOD2, or #30.

**Standalone module**:
A module with its own hardware. It has no platform.

**Target**:
An environment that a core compiles for: AVR, RP2350, desktop, or browser. VCV Rack and the browser are targets, not platforms.

### Origin

**Upstream**:
The outside designer or project that a port's algorithm comes from, such as HAGIWO, rabid.audio, or Mutable Instruments.

**Port**:
A module whose algorithm comes from an upstream design by someone else.

**Original**:
A module with no upstream design.

### Build status

**Excluded**:
Left out of the Rack build. An excluded module is either WIP or license-gated. The word applies to the Rack build only, not to firmware.

**WIP**:
An excluded original that awaits review.

**License-gated**:
An excluded module that needs content the repo may not contain.
