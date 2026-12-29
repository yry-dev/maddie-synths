#pragma once

/*
	The fixed interface of every web module, and the small Rack stand-ins that
	the glue files share.

	A web module is one module's core compiled to wasm behind one glue file,
	web/modules/<name>.cpp (see docs/adr/0001-web-modules-compile-the-core.md).
	Each glue file defines every function declared below. The page and the
	bench engine (web/src/lib/bench.js) call only these functions, so they treat
	all web modules alike. The JSON file beside each glue file gives the meaning
	of each index.

	Units:
	- A control is a knob, a button or a latch, normalised 0..1, the same value
	  as the Rack module's param. A button is pressed above 0.5. A latch (a
	  toggle param, such as Rack's VCVLatch) is on above 0.5. In the JSON, a
	  latch may have "choices": the names of its off and on states, in the
	  order of the Rack switch's labels. Only the page uses them. A control
	  may also have a "page" (a setting index and a value): the page draws it
	  only while that setting holds that value, and the wasm keeps its value
	  either way (web/src/lib/pages.js).
	- A setting is an integer choice that the Rack module keeps in its
	  right-click menu. The glue can change a setting itself (a button or a
	  trigger can step it), so the page reads settings back with wm_get_setting.
	- An input or output buffer holds one block of samples in volts, the same
	  volts as the Rack module's jacks. In the JSON, an input may have
	  "defaultSource": the kind of bench source it starts with, such as
	  "clock". Only the page uses it; the wasm sees only volts.
	- A light is a brightness, 0..1.

	Rack stand-ins: the namespace wm at the end of this file copies the Rack
	SDK helpers that a Rack module's process() uses for I/O timing and
	scaling: wm::clamp, wm::SchmittTrigger, wm::BooleanTrigger,
	wm::PulseGenerator and wm::SmoothLight. Each one behaves as its Rack 2.6.4
	original. They are not part of any core.

	The buffers are static arrays of WM_BLOCK floats in the wasm memory. The
	caller writes inputs through the pointer from wm_input, calls wm_process(n)
	with n <= WM_BLOCK, and reads outputs through the pointer from wm_output.
	No heap: a glue file must not call malloc or new, so the wasm needs no
	allocator and imports nothing from the page.

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary. See rack-plugins/LICENSE.md.
*/

#include <math.h>
#include <stdint.h>

// One Web Audio render quantum. The bench engine never asks for more.
#define WM_BLOCK 128

// `used` keeps the linker from dropping a function that nothing in the wasm
// calls; `export_name` puts it in the wasm export table under its C name. This
// replaces emscripten.h's EMSCRIPTEN_KEEPALIVE, so the glue does not depend on
// an Emscripten header and a plain clang wasm build would also work.
#define WM_EXPORT(name) extern "C" __attribute__((used, export_name(#name)))

WM_EXPORT(wm_init) void wm_init(float sampleRate);
WM_EXPORT(wm_reset) void wm_reset();
WM_EXPORT(wm_set_control) void wm_set_control(int i, float v01);
WM_EXPORT(wm_set_setting) void wm_set_setting(int i, int v);
WM_EXPORT(wm_get_setting) int wm_get_setting(int i);
WM_EXPORT(wm_input) float* wm_input(int i);
WM_EXPORT(wm_output) float* wm_output(int i);
WM_EXPORT(wm_process) void wm_process(int n);
WM_EXPORT(wm_light) float wm_light(int i);

namespace wm {

// Same behavior as Rack 2.6.4's clamp(x, a, b) for floats
// (rack-plugins/.Rack-SDK/include/math.hpp): fmax(fmin(x, b), a). Unlike
// sc::clampf, it turns a NaN into the top of the range, so a NaN on a CV jack
// gives the same value as in the Rack module and does not reach a core.
inline float clamp(float x, float lo, float hi) {
	return fmaxf(fminf(x, hi), lo);
}

// Same behavior as Rack 2.6.4's dsp::SchmittTrigger::process(in, low, high)
// (rack-plugins/.Rack-SDK/include/dsp/digital.hpp). The state goes high when
// the input reaches `high` and low when it falls to `low`, and the call returns
// true only on a low-to-high change. The trigger starts UNINITIALIZED: the
// first input only sets the state, so an input that is already high when the
// web module starts does not fire. Rack keeps this in its SDK, not in a core,
// so each web module needs its own copy; it is I/O handling, not part of any
// module's algorithm.
struct SchmittTrigger {
	enum State : uint8_t { LOW, HIGH, UNINITIALIZED };
	State s = UNINITIALIZED;

	void reset() { s = UNINITIALIZED; }

	bool process(float in, float low, float hi) {
		if (s == LOW && in >= hi) {
			s = HIGH;
			return true;
		}
		if (s == HIGH && in <= low) s = LOW;
		else if (s == UNINITIALIZED && in >= hi) s = HIGH;
		else if (s == UNINITIALIZED && in <= low) s = LOW;
		return false;
	}

	// True while the state is high. Like Rack's, an uninitialized trigger is
	// not high.
	bool isHigh() const { return s == HIGH; }
};

// Same behavior as Rack 2.6.4's dsp::BooleanTrigger: true once on each
// false-to-true change. Like the Schmitt trigger, it starts UNINITIALIZED, so
// a button that is already down on the first call does not fire. Rack modules
// use it for panel buttons.
struct BooleanTrigger {
	enum State : uint8_t { LOW, HIGH, UNINITIALIZED };
	State s = UNINITIALIZED;

	void reset() { s = UNINITIALIZED; }

	bool process(bool in) {
		const bool rose = (s == LOW) && in;
		s = in ? HIGH : LOW;
		return rose;
	}
};

// Same behavior as Rack 2.6.4's dsp::PulseGenerator: trigger(duration) starts
// a pulse, or makes the present one longer, and process(deltaTime) returns
// true while time remains, then counts the time down. Rack modules use it for
// a fixed-length gate or trigger on an output jack. Like the triggers above,
// Rack keeps it in its SDK, so it is output timing, not part of any module's
// algorithm.
struct PulseGenerator {
	float remaining = 0.f;

	void reset() { remaining = 0.f; }

	bool process(float deltaTime) {
		if (remaining > 0.f) {
			remaining -= deltaTime;
			return true;
		}
		return false;
	}

	void trigger(float duration) {
		if (duration > remaining) remaining = duration;
	}
};

// Same behavior as Rack 2.6.4's engine::Light::setBrightnessSmooth(brightness,
// deltaTime, lambda), with Rack's default lambda of 30 (rack-plugins/.Rack-SDK/
// include/engine/Light.hpp). A rise shows at once; a fall fades toward the new
// value with a time constant of 1/lambda s. Rack modules use it for an LED
// that follows an envelope. It is LED display, not part of any module's
// algorithm.
struct SmoothLight {
	float value = 0.f;

	void reset() { value = 0.f; }

	void setBrightnessSmooth(float brightness, float deltaTime, float lambda = 30.f) {
		if (brightness < value) value += (brightness - value) * lambda * deltaTime;
		else value = brightness;
	}
};

}  // namespace wm
