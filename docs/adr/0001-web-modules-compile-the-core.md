---
status: accepted
---

# Web modules compile the core

A web module lets a reader play a module in a browser. We build each web module from the module's core, compiled to wasm behind a small C++ glue file that mirrors the Rack module's `process()`. The browser is a fourth target for the cores, next to AVR, RP2350, and desktop. We chose this because the cores already compile on three targets with no changes, and because it keeps the algorithm in one place, as `rack-plugins/PORTING.md` requires.

## Considered Options

- **Compile the core behind a glue file (chosen).** The cores need no changes. The cost is that control mapping and small rules, such as "the button cycles the wave", exist in both the Rack module and the web module's glue file.
- **Run the firmware on a fake Arduino layer.** This would reproduce hardware behavior most closely. We rejected it because it needs a stand-in for `analogRead`, the PWM registers, the timers, and EEPROM on two boards, and because the firmware's gestures (hold a button and turn a pot) do not work with a mouse or a touch screen.
- **Compile the Rack module against a fake `rack.hpp`.** This would reuse the Rack module's control mapping with no repeated code. We rejected it because it ties the web build to the Rack SDK's API, and a stand-in for that API is a second product to maintain.

## Consequences

- A web module copies the Rack module's control set, not the firmware's. The divergences that each Rack module's header comment lists apply to the web module too.
- Glue is repeated between the Rack module and the web module. When repeated glue is real algorithm, move it into the core. Do not share code between `rack-plugins/` and `web/` in any other way.
- Every web module's glue file exposes the same fixed interface: set a control, set an input jack in volts, process a block, read an output jack in volts, read an LED. The page treats all web modules alike.
