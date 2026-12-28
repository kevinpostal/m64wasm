#include "ri/ri_controller.h"
#include <assert.h>
#include <string.h>

int main(void)
{
    struct ri_controller ri;
    uint32_t memory[] = {1, 2, 3, 4}, word;
    memset(&ri, 0xff, sizeof ri);
    init_ri(&ri, memory, sizeof memory);
    poweron_ri(&ri);
    const uint32_t expected[RI_REGS_COUNT] = {0x0e, 0x40, 0, 0x14, 0x63634};
    for (unsigned i = 0; i < RI_REGS_COUNT; ++i) {
        assert(read_ri_regs(&ri, 0x04700000 + i * 4, &word) == 0);
        assert(word == expected[i]);
    }
    assert(memory[0] == 0 && memory[3] == 0);
    assert(write_ri_regs(&ri, 0x04700010, 0xaabbccdd, 0xff00ff00) == 0);
    assert(ri.regs[RI_REFRESH_REG] == 0xaa06cc34);
    poweron_ri(&ri);
    assert(ri.regs[RI_REFRESH_REG] == 0x63634);
    return 0;
}
