// _check_first_edges_logic.cpp — start-up check for Logic Pair (issue #50).
//
// The flip-flop must not toggle on an input that is already high at the first
// step, at a reset, or at a switch into flip-flop mode. The five combinational
// modes must keep their outputs.
//
// scripts/check-vcv.fish compiles it with the host c++ and runs it. It prints
// one line per check and exits non-zero if any check fails.
//
// License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

#include <stdio.h>

#include "LogicPairCore.h"

static int fails = 0;

static void check(bool ok, const char* what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) fails++;
}

int main() {
  // ── LogicPairCore: flip-flop start-up ───────────────────────────────────────
  {
    sc::LogicPairCore lp;
    sc::LogicPairResult r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 0.f && r.outB == 0.f, "logic pair: inputs high at the first step give 0 on both outputs");
    r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 0.f && r.outB == 0.f, "logic pair: inputs held high still give 0");
    lp.step(false, true, 0.f, 1.f, sc::LOGIC_FLIPFLOP);
    r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 1.f && r.outB == 0.f, "logic pair: A low then high toggles A only");
    lp.step(true, false, 1.f, 0.f, sc::LOGIC_FLIPFLOP);
    r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 1.f && r.outB == 1.f, "logic pair: B low then high toggles B");
  }

  // ── A switch into flip-flop with an input held high ─────────────────────────
  {
    sc::LogicPairCore lp;
    lp.step(false, false, 0.f, 0.f, sc::LOGIC_AND_NAND);
    lp.step(true, false, 1.f, 0.f, sc::LOGIC_AND_NAND);
    sc::LogicPairResult r = lp.step(true, false, 1.f, 0.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 0.f, "logic pair: a switch into flip-flop with A held high does not toggle");
    lp.step(false, false, 0.f, 0.f, sc::LOGIC_FLIPFLOP);
    r = lp.step(true, false, 1.f, 0.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 1.f, "logic pair: low then high in flip-flop mode toggles");
  }

  // ── Reset with the input high ───────────────────────────────────────────────
  {
    sc::LogicPairCore lp;
    lp.step(false, false, 0.f, 0.f, sc::LOGIC_FLIPFLOP);
    lp.step(true, true, 1.f, 1.f, sc::LOGIC_FLIPFLOP);
    lp.reset();
    sc::LogicPairResult r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_FLIPFLOP);
    check(r.outA == 0.f && r.outB == 0.f, "logic pair: after reset() with inputs high, no toggle");
  }

  // ── The combinational modes keep their outputs ──────────────────────────────
  {
    sc::LogicPairCore lp;
    sc::LogicPairResult r;
    r = lp.step(true, false, 1.f, 0.f, sc::LOGIC_AND_NAND);
    check(r.outA == 0.f && r.outB == 1.f, "logic pair: AND/NAND with 1,0");
    r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_AND_NAND);
    check(r.outA == 1.f && r.outB == 0.f, "logic pair: AND/NAND with 1,1");
    r = lp.step(true, false, 1.f, 0.f, sc::LOGIC_OR_NOR);
    check(r.outA == 1.f && r.outB == 0.f, "logic pair: OR/NOR with 1,0");
    r = lp.step(false, false, 0.f, 0.f, sc::LOGIC_OR_NOR);
    check(r.outA == 0.f && r.outB == 1.f, "logic pair: OR/NOR with 0,0");
    r = lp.step(true, false, 1.f, 0.f, sc::LOGIC_XOR_XNOR);
    check(r.outA == 1.f && r.outB == 0.f, "logic pair: XOR/XNOR with 1,0");
    r = lp.step(true, true, 1.f, 1.f, sc::LOGIC_XOR_XNOR);
    check(r.outA == 0.f && r.outB == 1.f, "logic pair: XOR/XNOR with 1,1");
    r = lp.step(false, false, 0.7f, 0.2f, sc::LOGIC_COMPARE);
    check(r.outA == 1.f && r.outB == 0.f, "logic pair: COMPARE with A > B");
    r = lp.step(false, false, 0.2f, 0.7f, sc::LOGIC_COMPARE);
    check(r.outA == 0.f && r.outB == 1.f, "logic pair: COMPARE with B > A");
    r = lp.step(false, false, 0.5f, 0.5f, sc::LOGIC_COMPARE);
    check(r.outA == 0.f && r.outB == 0.f, "logic pair: COMPARE with A = B");
    r = lp.step(false, false, 0.2f, 0.7f, sc::LOGIC_MAX_MIN);
    check(r.outA == 0.7f && r.outB == 0.2f, "logic pair: MAX/MIN with 0.2, 0.7");
  }

  return fails == 0 ? 0 : 1;
}
