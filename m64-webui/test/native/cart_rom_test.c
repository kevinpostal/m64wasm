#include "pi/pi_controller.h"
#include <assert.h>

int main(void)
{
    struct pi_controller pi = {0};
    uint32_t words[] = {0x80371240, 0x01020304}, value;
    init_cart_rom(&pi.cart_rom, (uint8_t *)words, sizeof words);
    poweron_cart_rom(&pi.cart_rom);
    assert(read_cart_rom(&pi, 0x10000004, &value) == 0 && value == 0x01020304);
    assert(write_cart_rom(&pi, 0x10000004, 0xabcdef01, 0x00ff00ff) == 0);
    assert(read_cart_rom(&pi, 0x10000000, &value) == 0 && value == 0x00cd0001);
    assert(read_cart_rom(&pi, 0x10000000, &value) == 0 && value == 0x80371240);
    assert(write_cart_rom(&pi, 0x10000004, 42, UINT32_MAX) == 0);
    poweron_cart_rom(&pi.cart_rom);
    assert(read_cart_rom(&pi, 0x14000004, &value) == 0 && value == 0x01020304);
    assert(words[1] == 0x01020304);
    return 0;
}
