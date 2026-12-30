CONFIG_FILE := arduino-cli.yaml
MOD1_FQBN ?= arduino:avr:nano
MOD2_FQBN ?= rp2040:rp2040:seeed_xiao_rp2350
SHARED_LIB_DIR := firmwares/shared
RACK_PLUGIN_DIR := rack-plugins
PORT ?=
FW ?=
# ISP programmer id for the bare-ATmega328P flow (see isp-help). Any id from
# `arduino-cli board details --fqbn arduino:avr:nano --list-programmers` works:
# usbtinyisp, atmel_ice, arduinoasisp (that one also needs PORT=), ...
ISP ?= usbasp

fqbn_for = $(if $(filter mod2%,$1),$(MOD2_FQBN),$(if $(filter mod1% hagiwo30%,$1),$(MOD1_FQBN),$(MOD1_FQBN)))

# Firmwares are grouped into platform subfolders (hagiwo-mod1/, hagiwo-mod2/,
# hagiwo-30/), but a few (rabid-audio-*) still sit directly under firmwares/.
# So discover same-named `<name>/<name>.ino` sketches at either depth. The
# folder basename is still the flat build-target name; fwdir maps it back to the
# real (possibly nested) path for arduino-cli.
FIRMWARE_DIRS := $(sort $(patsubst %/,%,$(dir $(wildcard firmwares/*/*.ino firmwares/*/*/*.ino))))
FIRMWARES := $(filter-out shared,$(notdir $(FIRMWARE_DIRS)))
fwdir = $(filter %/$1,$(FIRMWARE_DIRS))

.PHONY: all everything dist clean clean-all list board-list upload upload-help \
        isp-help rack rack-dist rack-dist-check rack-install rack-clean $(FIRMWARES)

all: dist

# Build everything this repo produces: all firmwares + the VCV Rack plugin.
everything: dist rack

# Build every firmware, skipping (not aborting on) any that fail to compile.
# Each firmware is built via its own strict rule, so `make <firmware>` still
# fails hard; only the batch build tolerates per-firmware failures.
dist:
	@failed=""; built=""; \
	for fw in $(FIRMWARES); do \
		echo "=== Building $$fw ==="; \
		if $(MAKE) --no-print-directory $$fw; then \
			built="$$built $$fw"; \
		else \
			echo ">> $$fw FAILED -- skipping"; \
			failed="$$failed $$fw"; \
		fi; \
	done; \
	echo ""; \
	echo "Built:$$built"; \
	if [ -n "$$failed" ]; then \
		echo "Skipped (failed to compile):$$failed"; \
	fi

list:
	@printf '%s\n' $(FIRMWARES)

board-list:
	arduino-cli board list --config-file $(CONFIG_FILE)

upload-help:
	@echo "Usage:"
	@echo "  make upload FW=<firmware> PORT=<port>"
	@echo "  make upload-<firmware> PORT=<port>"
	@echo ""
	@echo "Examples:"
	@echo "  make upload FW=mod1-euclidean PORT=/dev/ttyACM0"
	@echo "  make upload-mod1-euclidean PORT=/dev/ttyACM0"
	@echo ""
	@echo "This flashes over a serial bootloader. Bare ATmega328P boards"
	@echo "(rabid-audio-*) have none — see 'make isp-help' for those."
	@echo ""
	@echo "Available firmware targets:"
	@printf '  %s\n' $(FIRMWARES)

upload:
	@if [ -z "$(FW)" ]; then \
		echo "Error: FW is required."; \
		echo "Run 'make upload-help' for usage."; \
		exit 1; \
	fi
	@if [ -z "$(PORT)" ]; then \
		echo "Error: PORT is required."; \
		echo "Run 'make board-list' to discover ports."; \
		exit 1; \
	fi
	@if [ -z "$(filter $(FW),$(FIRMWARES))" ]; then \
		echo "Error: unknown firmware '$(FW)'"; \
		echo "Run 'make list' to see valid names."; \
		exit 1; \
	fi
	@$(MAKE) upload-$(FW) PORT="$(PORT)"

$(FIRMWARES):
	@mkdir -p dist/$@
	$(FW_PREBUILD)
	arduino-cli compile \
		--config-file $(CONFIG_FILE) \
		--fqbn $(call fqbn_for,$@) \
		--libraries $(SHARED_LIB_DIR) \
		--output-dir dist/$@ \
		$(FW_EXTRA_FLAGS) \
		$(call fwdir,$@)

# mod2-sample includes "sample.h", its sample bank, and the repo may not hold
# a real one (see the Sample bank builder in web/). A sample.h in the firmware
# folder (gitignored) is always used. With none there, write an empty bank to
# dist/mod2-sample/empty-bank/ and put that folder on the compiler's include
# path, so the firmware still compiles. The generated file never goes into the
# firmware folder, where it could pass for the reader's own bank. The include
# search finds the sketch's own folder before any -I folder, so a sample.h
# there wins even with the flag. The empty bank needs node (any version with
# ES modules); web/tools/write-sample-header.js uses no packages.
MOD2_SAMPLE_BANK_DIR := $(CURDIR)/dist/mod2-sample/empty-bank
mod2-sample: FW_PREBUILD = $(if $(wildcard $(call fwdir,mod2-sample)/sample.h),,\
	node "$(WEB_DIR)/tools/write-sample-header.js" "$(MOD2_SAMPLE_BANK_DIR)/sample.h")
mod2-sample: FW_EXTRA_FLAGS = $(if $(wildcard $(call fwdir,mod2-sample)/sample.h),,\
	--build-property 'compiler.cpp.extra_flags="-I$(MOD2_SAMPLE_BANK_DIR)"')

upload-%: %
	@if [ -z "$(PORT)" ]; then \
		echo "Error: PORT is required for upload-$*."; \
		echo "Example: make upload-$* PORT=/dev/ttyACM0"; \
		exit 1; \
	fi
	arduino-cli upload \
		--config-file $(CONFIG_FILE) \
		--fqbn $(call fqbn_for,$*) \
		-p "$(PORT)" \
		--input-dir dist/$* \
		$(call fwdir,$*)

# ---- Bare-ATmega328P flashing over ISP ----------------------------------
# The upload rules above drive a serial bootloader, which assumes a Nano-style
# board with a USB-serial bridge. The rabid-audio-* ports run on a BARE
# ATmega328P: no bootloader to talk to, and on the CLK board no serial either —
# its 7-segment lines occupy the whole of PORTD, D0/D1 (RX/TX) included. So
# those chips are programmed in-circuit through the ICSP header instead.
#
# Two steps, and the first is easy to forget:
#
#   make fuses-rabid-audio-clk     # ONCE per chip — sets the clock fuses
#   make isp-rabid-audio-clk       # build + flash, repeat as often as you like
#
# Why fuses first: a factory ATmega328P runs its internal 8 MHz RC divided by 8,
# so 1 MHz. This firmware hard-assumes 16 MHz — sc::kClkTimerHz (15625) is
# 16 MHz / 1024 — and at factory fuses every tempo comes out 16x slow, with no
# other symptom to point at the cause. `burn-bootloader` on the Nano FQBN writes
# low_fuses=0xFF (full-swing external crystal, no CKDIV8), which is exactly what
# the CLK's 16 MHz crystal needs. It also writes Optiboot into the boot section;
# that is dead weight here, not a problem.

isp-help:
	@echo "Flashing a bare ATmega328P (rabid-audio-*) through an ISP programmer:"
	@echo "  make fuses-<firmware>          # once per chip: 16 MHz crystal fuses"
	@echo "  make isp-<firmware>            # build, then flash over ISP"
	@echo ""
	@echo "Programmer defaults to ISP=$(ISP); override for other hardware:"
	@echo "  make isp-rabid-audio-clk ISP=usbtinyisp"
	@echo "  make isp-rabid-audio-clk ISP=arduinoasisp PORT=/dev/cu.usbmodemXXXX"
	@echo ""
	@echo "List valid programmer ids:"
	@echo "  arduino-cli board details --fqbn $(MOD1_FQBN) --list-programmers"
	@echo ""
	@echo "If the programmer cannot see the chip, its SCK is likely too fast for a"
	@echo "virgin 1 MHz part (ISP clock must stay under a quarter of the target's)."
	@echo "On a USBasp, close the slow-SCK jumper (JP3) and retry fuses- first."

# Not dependent on the sketch: fuses are a property of the chip, not the build.
fuses-%:
	@case "$*" in mod2-*) \
		echo "Error: $* targets the RP2350, which has no ISP/fuse flow."; \
		exit 1;; esac
	arduino-cli burn-bootloader \
		--config-file $(CONFIG_FILE) \
		--fqbn $(call fqbn_for,$*) \
		-P "$(ISP)" \
		$(if $(PORT),-p "$(PORT)")

isp-%: %
	@case "$*" in mod2-*) \
		echo "Error: $* targets the RP2350, which has no ISP flow."; \
		echo "Flash it over USB instead: make upload-$* PORT=<port>"; \
		exit 1;; esac
	arduino-cli upload \
		--config-file $(CONFIG_FILE) \
		--fqbn $(call fqbn_for,$*) \
		-P "$(ISP)" \
		$(if $(PORT),-p "$(PORT)") \
		--input-dir dist/$* \
		$(call fwdir,$*)

clean:
	rm -rf dist

# ---- VCV Rack plugin (rack-plugins/) ------------------------------------
# Delegates to the Rack plugin Makefile, which reads the root plugin.json.
# Override the SDK location with `make rack RACK_DIR=~/Rack-SDK`.

rack:
	$(MAKE) -C $(RACK_PLUGIN_DIR) $(if $(RACK_DIR),RACK_DIR=$(RACK_DIR))

rack-dist:
	$(MAKE) -C $(RACK_PLUGIN_DIR) dist $(if $(RACK_DIR),RACK_DIR=$(RACK_DIR))

# Check that the built package carries LICENSE.md and LICENSES/ (the Apache
# 2.0 text and the upstream notices). Add MI=1 when the build compiled the
# Mutable Instruments libraries.
rack-dist-check:
	sh scripts/check-rack-dist.sh $(if $(MI),--mi)

rack-install:
	$(MAKE) -C $(RACK_PLUGIN_DIR) install $(if $(RACK_DIR),RACK_DIR=$(RACK_DIR))

rack-clean:
	$(MAKE) -C $(RACK_PLUGIN_DIR) clean $(if $(RACK_DIR),RACK_DIR=$(RACK_DIR))

# ---- Web modules (web/) --------------------------------------------------
# One wasm file per web module: emcc compiles web/modules/<name>.cpp with the
# shared cores on its include path. --no-entry makes a library with no main();
# STANDALONE_WASM makes a wasm file with no JS glue file beside it. The memory
# has a fixed size and cannot grow, because the bench engine keeps views of the
# jack buffers in it (web/src/lib/bench.js). The page and its tests read the
# wasm files and panel SVGs from web/public/, so `make web-wasm` must run
# before `pnpm dev` or `pnpm test`. All of these are build output (gitignored).

WEB_DIR := web
EMCC ?= emcc
WEB_MODULES := $(basename $(notdir $(wildcard $(WEB_DIR)/modules/*.cpp)))
WEB_WASM := $(WEB_MODULES:%=$(WEB_DIR)/public/wasm/%.wasm)
WEB_PANELS := $(WEB_MODULES:%=$(WEB_DIR)/public/panels/%.svg)
EMCC_FLAGS := -O2 -std=c++17 -Wall -Wextra -fno-exceptions -fno-rtti \
	--no-entry -sSTANDALONE_WASM -sINITIAL_MEMORY=1MB -sSTACK_SIZE=64KB \
	-sALLOW_MEMORY_GROWTH=0 -I $(SHARED_LIB_DIR)/SynthCore/src

# The Mutable Instruments web modules (Tiny Braids and Tiny Tides) compile the
# external STMLIB, TIDES and BRAIDS libraries (poetaster/arduinoMI packaging;
# deliberately NOT vendored) into their wasm files, as rack-plugins/Makefile
# does for the Rack plugin. Locally: install them per README.md, "MOD2 Braids /
# Tides". CI: _web.yml fetches them at the commits pinned in
# .github/mi-libs.env and passes MI_LIB_DIR. Without the libraries these two
# glue files stop with a clear #error. Only these two targets get the include
# paths, so no other web module can reach the libraries by accident.
MI_LIB_DIR ?= $(HOME)/Documents/Arduino/libraries
WEB_MI_MODULES := mod2-braids mod2-tides
$(WEB_MI_MODULES:%=$(WEB_DIR)/public/wasm/%.wasm): EMCC_FLAGS += \
	-I $(MI_LIB_DIR)/STMLIB/src -I $(MI_LIB_DIR)/TIDES/src -I $(MI_LIB_DIR)/BRAIDS/src

.PHONY: web web-wasm web-embed web-clean

# Build every web module and the development page (web/dist/).
web: web-wasm
	cd $(WEB_DIR) && pnpm install --frozen-lockfile && pnpm build

# Wasm files and panel SVGs only; enough for `pnpm dev` and `pnpm test`.
web-wasm: $(WEB_WASM) $(WEB_PANELS)

# The embed builds for the blog site, all in web/dist-embed/:
#   maddie-synths.iife.js and maddie-synths.css  -> the site's assets/
#   static/ (bench-processor.js, wasm/, panels/) -> the site's static/synths/web/
#   sample-bank.iife.js and sample-bank.css      -> the site's assets/ (the
#                                                   Sample bank builder; it
#                                                   loads no static files)
# check:embed checks that both stylesheets keep every rule under the widget root.
# The blog's scripts/sync-tools.sh runs this target and copies those files.
web-embed: web-wasm
	cd $(WEB_DIR) && pnpm install --frozen-lockfile && pnpm build:embed && pnpm check:embed

# A wasm file depends on every core header: the glue includes one core, and
# that core may include sc_math.h, so a change to any header rebuilds it.
$(WEB_DIR)/public/wasm/%.wasm: $(WEB_DIR)/modules/%.cpp $(WEB_DIR)/modules/web_module.h \
		$(wildcard $(SHARED_LIB_DIR)/SynthCore/src/*.h)
	@mkdir -p $(dir $@)
	$(EMCC) $(EMCC_FLAGS) $< -o $@

# A web module shows the Rack module's labeled panel; it never has its own.
$(WEB_DIR)/public/panels/%.svg: $(RACK_PLUGIN_DIR)/res/%.svg
	@mkdir -p $(dir $@)
	cp $< $@

web-clean:
	rm -rf $(WEB_DIR)/public/wasm $(WEB_DIR)/public/panels $(WEB_DIR)/dist $(WEB_DIR)/dist-embed

# Remove all build output (firmware + Rack plugin + web modules).
clean-all: clean rack-clean web-clean