# MIT License

Copyright (c) 2026 Madelyn Yeary

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## The plugin package is GPLv3

The MIT grant above is the licence of Madelyn Yeary's own Rack-side source
files, one by one. The built plugin is a different thing: one binary that
holds every module. One module, Tiny Braids, is under the GNU General Public
License v3.0 (see "Carve-out: Tiny Braids" below), and GPLv3 covers the whole
of a program that holds GPLv3 code. So the plugin package (`.vcvplugin`) is
distributed under **GPL-3.0-only**, which is what `plugin.json` states. The
MIT, Apache 2.0 and CC0 parts are compatible with that; each keeps its own
licence as source, and its notice still ships with the package.

## Upstream firmware

The MIT grant above covers the Rack side of every module except Tiny Braids:
the panel layout, the parameter and jack mapping, the widgets, and the Rack
plumbing in `src/`.
Each module's engine comes from the code listed below, and that code's
licence applies to the engine:

- **CC0 1.0 Universal.** Many modules in the plugin port a firmware released
  under the CC0 1.0 Public Domain Dedication, most of those HAGIWO's. CC0 places
  no conditions on derivative works: no attribution requirement, no notice
  that has to travel with a copy.
- **Madelyn Yeary's own effects, CC0 1.0.** The MOD2 effect modules (Bitcrusher,
  Chorus, Comb, Delay, Distortion, Dynamics, Filter, Flanger, Freeze, Frequency
  Shifter, FX, Glitch Delay, Granular, Karplus, Phaser, Pitch Shifter,
  Resonator, Reverb, Reverse Delay, Ring Mod, Spectral Freeze, Stutter, Tape
  Echo, Tremolo, Wavefolder) port original maddie synths firmwares, released
  under CC0 1.0. Their sources are in `src/`, but they are excluded from the
  Rack build (`WIP_SOURCES` in the Makefile), so the plugin package does not
  contain them.
- **MIT, Robert Heel.** Four MOD1 modules — `src/mod1-butterfly.cpp`,
  `src/mod1-dual-ad-env.cpp`, `src/mod1-random-lag.cpp` and
  `src/mod1-terrain-lfo.cpp` — port firmwares forked from Robert Heel's
  (rob-scape) MIT-licensed collection
  <https://github.com/rob-scape/hgw-mod1-firmwares/>. They carry:

  > MIT License, Copyright (c) 2025 Robert Heel

  The full notice for each is kept at
  `firmwares/hagiwo-mod1/<module>/LICENSE.md`. MIT requires it to ship with
  every copy or substantial portion of the software.
- **Apache 2.0, GRAINS.** Thirteen modules port Sean Luke's GRAINS firmware;
  see the carve-out below.
- **Mutable Instruments.** `src/mod2-braids.cpp` and `src/mod2-tides.cpp` call
  the Mutable Instruments Braids and Tides DSP, MIT License, Copyright (c)
  Émilie Gillet, compiled from an external package that is not vendored here
  (see the root `README.md`). The MOD2 firmware wrappers for these two are
  GPLv3. `src/mod2-tides.cpp` shares with its wrapper only `TidesCore.h`,
  which holds Madelyn Yeary's own rules under MIT. `src/mod2-braids.cpp`
  shares `BraidsCore.h`, which holds rules from the GPLv3 wrapper; see the
  Tiny Braids carve-out below.
- **MIT, rabid.audio.** The CLK module; see the carve-out below.

## Carve-out: GRAINS modules

These modules port Sean Luke's GRAINS project (<https://github.com/eclab/grains>)
under the Apache License 2.0. The engine in each is **not** covered by the MIT
grant above; only the Rack-side work in each file is.

| Module | Copyright | Notice kept at |
|---|---|---|
| `src/mod1-arp.cpp` | 2025 Sean Luke | `firmwares/hagiwo-mod1/mod1-arp/LICENSE.md` |
| `src/mod2-booker.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod2/mod2-booker/LICENSE.md` |
| `src/mod2-byte.cpp` | 2024 Sean Luke | `firmwares/hagiwo-mod2/mod2-byte/LICENSE.md` |
| `src/mod2-chordal.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod2/mod2-chordal/LICENSE.md` |
| `src/mod2-crackle.cpp` | 2024 Sean Luke | `firmwares/hagiwo-mod2/mod2-crackle/LICENSE.md` |
| `src/mod1-divmult.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-divmult/LICENSE.md` |
| `src/mod2-droplets.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod2/mod2-droplets/LICENSE.md` |
| `src/mod1-geiger.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-geiger/LICENSE.md` |
| `src/mod1-memoir.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-memoir/LICENSE.md` |
| `src/mod1-motif.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-motif/LICENSE.md` |
| `src/mod1-quant.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-quant/LICENSE.md` |
| `src/mod1-switchblade.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-switchblade/LICENSE.md` |
| `src/mod1-tardy.cpp` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-tardy/LICENSE.md` |

Apache 2.0 requires that any copy of this code comes with a copy of the
licence and the upstream notice, and that each changed file carries a notice
that it was changed. The full licence text is at `LICENSES/Apache-2.0.txt` in
the repo root. Each firmware folder named in the table keeps the upstream
notice in its `LICENSE.md`, which also states that the port is a modified
version, and each module's header says the same. Keep the notices there, and
ship them and the licence text with any distribution of this plugin.

## Carve-out: Tiny Braids

`src/mod2-braids.cpp` and the `BraidsCore.h` rules it includes are **not**
covered by the MIT grant above. The engine classes and the envelope in
`BraidsCore.h` come from the MOD2 port of Mutable Instruments Braids,
`firmwares/hagiwo-mod2/mod2-braids/`, and both files are under the GNU General
Public License v3.0:

> Copyright (c) 2025 blueprint@poetaster.de
> Copyright (c) 2026 Madelyn Yeary

GPLv3 requires that any copy of this code comes with the licence text and
this notice, and that the complete source of the program is available on the
same terms. The full licence text is at `LICENSES/GPL-3.0.txt` in the repo
root, the firmware's notice is at
`firmwares/hagiwo-mod2/mod2-braids/LICENSE.md`, and the source is this
repository (`sourceUrl` in `plugin.json`). Keep the notices there, and ship
them and the licence text with any distribution of this plugin.

## Carve-out: rabid.audio CLK

`src/rabid-audio-clk.cpp` and the `ClkCore.h` engine it drives are **not**
covered by the MIT grant above alone. They derive from rabid.audio's `clock`
module (<https://github.com/rabidaudio/synthesizer>) and additionally carry:

> MIT License, Copyright 2015-2020 Julian Knight

MIT permits modification and redistribution, including commercially, only so
long as that copyright and permission notice ships with every copy or
substantial portion of the software. The full notice is kept at
`firmwares/rabid-audio-clk/LICENSE.md`. Keep it there, and ship it with any
distribution of this plugin.

## Notices in the plugin package

`make rack-dist` puts a `LICENSES/` folder into the package beside this file.
It holds `Apache-2.0.txt` and `GPL-3.0.txt`, copies of the repo's
`LICENSES/Apache-2.0.txt` and `LICENSES/GPL-3.0.txt`, and
`UPSTREAM-NOTICES.md`. `scripts/_rack_notices.py` writes that file for each
build. It joins the notice of the shared cores, the `LICENSE.md` of each MIT
or Apache 2.0 firmware named above whose module is in the build, the
`LICENSE.md` of the GPLv3 Braids firmware when Tiny Braids is in the build,
and, when the build compiles them, the notices of the fetched Mutable
Instruments libraries.

## Not covered

- `.Rack-SDK/` is a vendored copy of the third-party VCV Rack SDK. It is
  distributed under its own license by VCV and nothing in this file applies to
  it.
- `src/mod2-breakbeats.cpp` and `src/mod2-sample.cpp` include a generated
  `sample.h` of PCM data that is separately licensed (Patreon-gated), is
  gitignored, and is not distributed with this repository. The MIT grant above
  covers those two source files only, never the sample data.
