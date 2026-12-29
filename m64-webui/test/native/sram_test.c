#include "pi/pi_controller.h"
#include "ri/ri_controller.h"
#include <assert.h>
#include <string.h>

int export_save_memory_counter;
static unsigned saves;
static uint8_t storage[SRAM_SIZE + 2];
static const uint32_t pattern[] = {0x01234567, 0x89abcdef};

static void persist(void *opaque)
{
    assert(opaque == storage + 1);
    assert(!memcmp(storage + 1 + SRAM_SIZE - 8, pattern, 8));
    ++saves;
}

int main(void)
{
    uint32_t memory[] = {42, pattern[0], pattern[1], 0, 0, 43};
    struct ri_controller ri = {0};
    struct pi_controller pi = {0};
    ri.rdram.dram = memory;
    ri.rdram.dram_size = sizeof memory;
    pi.ri = &ri;
    memset(storage, 0xab, sizeof storage);
    init_sram(&pi.sram, storage + 1, persist, storage + 1);
    format_sram(pi.sram.data);
    for (unsigned i = 1; i <= SRAM_SIZE; ++i) assert(!storage[i]);
    pi.regs[PI_DRAM_ADDR_REG] = 4;
    pi.regs[PI_CART_ADDR_REG] = 0x08007ff8;
    pi.regs[PI_RD_LEN_REG] = 7;
    dma_write_sram(&pi);
    assert(saves == 1 && export_save_memory_counter == 30);
    assert(storage[0] == 0xab && storage[SRAM_SIZE + 1] == 0xab);
    assert(storage[SRAM_SIZE - 8] == 0);

    pi.regs[PI_DRAM_ADDR_REG] = 12;
    pi.regs[PI_CART_ADDR_REG] = 0x08017ff8;
    pi.regs[PI_WR_LEN_REG] = 7;
    dma_read_sram(&pi);
    assert(memory[3] == pattern[0] && memory[4] == pattern[1]);
    assert(memory[0] == 42 && memory[5] == 43 && saves == 1);
    return 0;
}
