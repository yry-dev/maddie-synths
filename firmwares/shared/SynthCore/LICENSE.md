# MIT License

The platform-pure voice and effect cores in `src/`: `dt`-driven,
sample-rate-independent engines that the Arduino sketches and the VCV Rack
modules compile from the same source. They come from six kinds of source:

- Rewrites of HAGIWO's MOD1 and MOD2 firmware, which HAGIWO released under
  CC0 1.0. CC0 places no conditions on derivative works.
- Madelyn Yeary's own MOD2 firmwares (the effects), released
  under CC0 1.0.
- Robert Heel's MIT-licensed MOD1 collection (four cores, see below).
- Sean Luke's GRAINS firmware under the Apache License 2.0 (thirteen cores,
  see "Carve-out: the GRAINS cores" below).
- rabid.audio's `clock` firmware under the MIT License (one core, see
  "Carve-out: `src/ClkCore.h`" below).
- The rules around the Mutable Instruments ports. `TidesCore.h` holds Madelyn
  Yeary's own rules for Tiny Tides and is under the MIT terms below.
  `BraidsCore.h` holds rules from the GPLv3 MOD2 Braids firmware (see
  "Carve-out: `src/BraidsCore.h`" below). Neither holds Mutable Instruments
  code.

The MIT terms below cover every core except those in the three carve-outs,
and travel with them.

Four cores descend from Robert Heel's (rob-scape)
<https://github.com/rob-scape/hgw-mod1-firmwares/> rather than from HAGIWO
directly: `LorenzCore.h`, `DualADEnvCore.h`, `TerrainLfoCore.h` and
`RandomLagCore.h`. That collection is MIT-licensed. MIT to MIT, so the terms
below still govern these four cores, and his copyright notice stays beside
ours for them.

Copyright (c) 2025 Robert Heel (`LorenzCore.h`, `DualADEnvCore.h`,
`TerrainLfoCore.h`, `RandomLagCore.h`)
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

---

## Carve-out: `src/ClkCore.h`

`ClkCore.h` is **not** covered by the above. It is derived from rabid.audio's
`clock` firmware (<https://github.com/rabidaudio/synthesizer>) under the MIT
License, **Copyright 2015-2020 Julian Knight**. That upstream licence carries
its own conditions: its copyright and permission notice must ship with every
copy or substantial portion. The full notice is kept at
`firmwares/rabid-audio-clk/LICENSE.md` — keep it there.

---

## Carve-out: the GRAINS cores

These thirteen cores are **not** covered by the MIT terms above. Each one
derives from Sean Luke's GRAINS project (<https://github.com/eclab/grains>)
under the Apache License 2.0:

| Core | Copyright | Notice kept at |
|---|---|---|
| `ArpCore.h` | 2025 Sean Luke | `firmwares/hagiwo-mod1/mod1-arp/LICENSE.md` |
| `BookerCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod2/mod2-booker/LICENSE.md` |
| `ByteCore.h` | 2024 Sean Luke | `firmwares/hagiwo-mod2/mod2-byte/LICENSE.md` |
| `ChordalCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod2/mod2-chordal/LICENSE.md` |
| `CrackleCore.h` | 2024 Sean Luke | `firmwares/hagiwo-mod2/mod2-crackle/LICENSE.md` |
| `DivMultCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-divmult/LICENSE.md` |
| `DropletsCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod2/mod2-droplets/LICENSE.md` |
| `GeigerCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-geiger/LICENSE.md` |
| `MemoirCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-memoir/LICENSE.md` |
| `MotifCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-motif/LICENSE.md` |
| `QuantCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-quant/LICENSE.md` |
| `SwitchbladeCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-switchblade/LICENSE.md` |
| `TardyCore.h` | 2023 Sean Luke | `firmwares/hagiwo-mod1/mod1-tardy/LICENSE.md` |

Apache 2.0 requires that any copy of this code comes with a copy of the
licence and the upstream notice, and that each changed file carries a notice
that it was changed. The full licence text is at `LICENSES/Apache-2.0.txt` in
the repo root. Each firmware folder named in the table keeps the upstream
notice in its `LICENSE.md`, which also states that the port is a modified
version. Keep the notices there, and ship them and the licence text with any
copy of these cores.

---

## Carve-out: `src/BraidsCore.h`

`BraidsCore.h` is **not** covered by the MIT terms above. Its engine classes
and its envelope come from the MOD2 port of Mutable Instruments Braids,
`firmwares/hagiwo-mod2/mod2-braids/`, under the GNU General Public License
v3.0:

> Copyright (c) 2025 blueprint@poetaster.de
> Copyright (c) 2026 Madelyn Yeary

GPLv3 covers the whole of any program that includes this core when someone
distributes that program: the MOD2 Braids firmware, the VCV Rack plugin, and
the Tiny Braids web module's wasm file. Each must come with the GPLv3 text and
this notice, and with its source or an offer of it. The full licence text is
at `LICENSES/GPL-3.0.txt` in the repo root, and the firmware's notice is at
`firmwares/hagiwo-mod2/mod2-braids/LICENSE.md`. Keep both there, and ship
them with any copy of this core.
