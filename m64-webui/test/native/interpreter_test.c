#include "main/device.h"
#include "main/rom.h"
#include "memory/memory.h"
#include "r4300/cached_interp.h"
#include "r4300/r4300.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>

/* Bind the real decoder, cache, CP0 and exception handler to a one-page
 * instruction bus and a single memory-mapped data word. No boot ROM. */
struct device g_dev;
m64p_rom_header ROM_HEADER;
uint32_t address, cpu_word;
uint8_t cpu_byte;
uint16_t cpu_hword;
uint64_t cpu_dword, *rdword;
void (*readmem[65536])(void), (*readmemb[65536])(void);
void (*readmemh[65536])(void), (*readmemd[65536])(void);
void (*writemem[65536])(void), (*writememb[65536])(void);
void (*writememh[65536])(void), (*writememd[65536])(void);
int interrupt_unsafe_state;

static const uint32_t boot = 0xa4000040;
static uint32_t code[2048], stored;
static unsigned reads, writes, interrupts, steps, vi;

uint32_t *fast_mem_access(uint32_t pc)
{
    assert((pc & 0xfffff003u) == 0xa4000000);
    return &code[(pc & 0xfff) / 4];
}

static void store(void)
{
    assert(address == 0x80000104 && !writes);
    stored = cpu_word;
    ++writes;
}

static void load(void)
{
    assert(address == 0x80000104 && writes == 1 && !reads);
    *rdword = stored;
    ++reads;
}

void init_interrupt(void) { next_interrupt = UINT32_MAX; }
void gen_interrupt(void)
{
    assert(!g_dev.r4300.delay_slot);
    assert(r4300_cp0_regs()[CP0_COUNT_REG] == next_interrupt);
    ++interrupts;
    next_interrupt = UINT32_MAX;
}

/* No timer or interrupt mask instruction is present in the program. */
void check_interrupt(void) { abort(); }
void raise_maskable_interrupt(uint32_t cause) { abort(); }
void remove_event(int type) { abort(); }
void add_interrupt_event_count(int type, unsigned count) { abort(); }
void translate_event_queue(unsigned base) { abort(); }

int retro_stop_stepping(void)
{
    if (!steps) return 1;
    --steps;
    return 0;
}
int getVI_Count(void) { return vi; }
void resetVI_Count(void) { vi = 0; }

static void execute(unsigned instructions)
{
    /* Pure polls before a dispatch, cached polls afterwards. A delay slot
     * executes inside its branch and does not consume a second dispatch. */
    vi = 1;
    steps = instructions - (r4300emu == CORE_INTERPRETER);
    r4300_execute();
    assert(steps == 0 && !stop && !g_dev.r4300.delay_slot);
    if (r4300emu == CORE_INTERPRETER) assert(vi == 0);
}

int main(int argc, char **argv)
{
    assert(argc == 2);
    if (strcmp(argv[1], "pure-interpreter") == 0)
        r4300emu = CORE_PURE_INTERPRETER;
    else {
        assert(strcmp(argv[1], "cached-interpreter") == 0);
        r4300emu = CORE_INTERPRETER;
    }
    const uint32_t program[] = {
        0x24007fff,  /* addiu zero, zero, 32767 */
        0x2401ffff,  /* addiu r1, zero, -1 */
        0x24430001,  /* addiu r3, r2, 1: signed word wraps to INT32_MIN */
        0x0062202a,  /* slt r4, r3, r2 */
        0x10630002,  /* beq r3, r3, +2 */
        0x2405002a,  /* delay: r5 = 42 */
        0x24050063,  /* skipped */
        0x54210001,  /* bnel r1, r1, +1: annul next instruction */
        0x24050000,  /* annulled */
        0xacc30004,  /* sw r3, 4(r6) */
        0x8cc70004,  /* lw r7, 4(r6) */
        0x0000000c   /* syscall */
    };
    memcpy(fast_mem_access(boot), program, sizeof program);
    readmem[0x8000] = load;
    writemem[0x8000] = store;
    poweron_cp0();
    count_per_op = 2;
    r4300_init();
    assert(PC->addr == boot);
    reg[2] = INT32_MAX;
    reg[6] = 0x80000100;
    execute(4);
    assert(reg[0] == 0 && reg[1] == -1 && reg[2] == INT32_MAX);
    assert(reg[3] == INT32_MIN && reg[4] == 1 && PC->addr == boot + 16);
    uint32_t *cp0 = r4300_cp0_regs();
    next_interrupt = 0x500c;
    execute(1);
    assert(PC->addr == boot + 28 && reg[5] == 42);
    assert(cp0[CP0_COUNT_REG] == 0x500c && interrupts == 1);
    execute(1);
    assert(PC->addr == boot + 36 && reg[5] == 42);
    assert(cp0[CP0_COUNT_REG] == 0x5010 && interrupts == 1);
    execute(2);
    assert(writes == 1 && reads == 1 && stored == 0x80000000);
    assert(reg[7] == INT32_MIN && PC->addr == boot + 44);
    execute(1);
    assert(PC->addr == 0x80000180 && cp0[CP0_EPC_REG] == boot + 44);
    assert(cp0[CP0_CAUSE_REG] == (8 << 2) && (cp0[CP0_STATUS_REG] & 2));
    if (r4300emu == CORE_INTERPRETER) free_blocks();
    return 0;
}
