#include "ri/ri_controller.h"
#include <assert.h>
#include <string.h>

int main(void)
{
    struct ri_controller ri;
    uint32_t memory[6], value;
    memset(&ri, 0xff, sizeof ri);
    memset(memory, 0xff, sizeof memory);
    init_rdram(&ri.rdram, memory + 1, 16);
    poweron_rdram(&ri.rdram);
    assert(memory[0] == UINT32_MAX && memory[5] == UINT32_MAX);
    for (int i = 1; i <= 4; ++i) assert(memory[i] == 0);
    for (int i = 0; i < RDRAM_REGS_COUNT; ++i) assert(ri.rdram.regs[i] == 0);

    assert(write_rdram_regs(&ri, 0x03f0000c, 0xaabbccdd, 0xff00ffff) == 0);
    assert(write_rdram_regs(&ri, 0x03f0000c, 0x99112233, 0x00ff0000) == 0);
    assert(read_rdram_regs(&ri, 0x03f0000c, &value) == 0 && value == 0xaa11ccdd);
    assert(ri.rdram.regs[RDRAM_MODE_REG] == value);
    assert(write_rdram_dram(&ri, 0x8000000c, 0x11223344, UINT32_MAX) == 0);
    assert(write_rdram_dram(&ri, 0xa000000c, 0x55667788, 0x0000ffff) == 0);
    assert(read_rdram_dram(&ri, 12, &value) == 0 && value == 0x11227788);
    assert(memory[4] == value && memory[3] == 0 && memory[5] == UINT32_MAX);
    return 0;
}
