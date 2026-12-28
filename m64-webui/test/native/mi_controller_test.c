#include "r4300/r4300_core.h"
#include <assert.h>
#include <string.h>

static struct r4300_core cpu;
static uint32_t cp0[32];
uint32_t next_interrupt;
static unsigned checks, updates, scheduled, immediate;

uint32_t *r4300_cp0_regs(void) { return cp0; }
void check_interrupt(void) { ++checks; }
void cp0_update_count(void) { ++updates; ++cp0[CP0_COUNT_REG]; }
void gen_interrupt(void) { ++scheduled; }
void raise_maskable_interrupt(uint32_t cause)
{
    assert(cause == 0x400);
    ++immediate;
}

static uint32_t load(uint32_t address)
{
    uint32_t value;
    assert(read_mi_regs(&cpu, address, &value) == 0);
    return value;
}

int main(void)
{
    const uint32_t mode = 0x04300000, version = mode + 4, pending = mode + 8, mask = mode + 12;
    memset(&cpu.mi, 0xff, sizeof cpu.mi);
    poweron_mi(&cpu.mi);
    assert(load(mode) == 0 && load(version) == 0x02020102 && load(pending) == 0 && load(mask) == 0);
    assert(write_mi_regs(&cpu, version, 0, UINT32_MAX) == 0);
    assert(load(version) == 0x02020102);

    raise_rcp_interrupt(&cpu, MI_INTR_SP);
    assert(load(pending) == MI_INTR_SP && !immediate && !checks);
    next_interrupt = 2;
    assert(write_mi_regs(&cpu, mask, 0xaaa, 0xff) == 0);
    assert(load(mask) == 0x0f && checks == 1 && updates == 1 && !scheduled);
    raise_rcp_interrupt(&cpu, MI_INTR_AI);
    assert(load(pending) == (MI_INTR_AI | MI_INTR_SP) && immediate == 1);
    assert(write_mi_regs(&cpu, mask, 0xaaa, UINT32_MAX) == 0);
    assert(load(mask) == 0x3f && checks == 2 && updates == 2 && scheduled == 1);
    signal_rcp_interrupt(&cpu, MI_INTR_DP);
    assert(load(pending) == 0x25 && checks == 3 && immediate == 1);

    assert(write_mi_regs(&cpu, mode, 0x2d5a, ~0x800u) == 0);
    assert(load(mode) == 0x3da && load(pending) == 0x25 && checks == 3);
    assert(write_mi_regs(&cpu, mode, 0x1a81, UINT32_MAX) == 0);
    assert(load(mode) == 1 && load(pending) == 5 && checks == 4);
    assert(write_mi_regs(&cpu, mask, 0x555, UINT32_MAX) == 0);
    assert(load(mask) == 0 && load(pending) == 5 && checks == 5 && scheduled == 2);
    clear_rcp_interrupt(&cpu, MI_INTR_SP);
    assert(load(pending) == MI_INTR_AI && checks == 6);
    return 0;
}
