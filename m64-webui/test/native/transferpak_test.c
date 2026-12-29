#include "transferpak.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>

static void write_byte(struct transferpak *pak, uint16_t address, uint8_t value)
{
    uint8_t bytes[32];
    memset(bytes, value, sizeof bytes);
    transferpak_write_command(pak, address, bytes, sizeof bytes);
}

static void expect_reply(struct transferpak *pak, uint16_t address, uint8_t first, uint8_t rest)
{
    uint8_t bytes[32];
    memset(bytes, 0x55, sizeof bytes);
    transferpak_read_command(pak, address, bytes, sizeof bytes);
    assert(bytes[0] == first);
    for (size_t i = 1; i < sizeof bytes; ++i)
        assert(bytes[i] == rest);
}

static void empty_slot(void)
{
    struct transferpak pak;
    assert(init_transferpak(&pak, NULL, 0) == 0);
    write_byte(&pak, 0x8000, 0x84);
    expect_reply(&pak, 0xb000, 0x40, 0x40);
    expect_reply(&pak, 0xb000, 0x40, 0x40);
    release_transferpak(&pak);
}

static void check_controls(struct transferpak *pak)
{
    expect_reply(pak, 0x8000, 0, 0);
    write_byte(pak, 0x8000, 0x01);
    expect_reply(pak, 0x8000, 0, 0);

    /* While disabled, neither reads nor writes should consume the initial status. */
    write_byte(pak, 0xa000, 1);
    write_byte(pak, 0xb000, 1);
    expect_reply(pak, 0xb000, 0x55, 0x55);
    expect_reply(pak, 0xc000, 0x55, 0x55);
    write_byte(pak, 0x8000, 0x84);
    expect_reply(pak, 0x8fe0, 0x84, 0x84);
    expect_reply(pak, 0xb000, 0xc4, 0x80);
    expect_reply(pak, 0xbfe0, 0x80, 0x80);
    expect_reply(pak, 0xc000, 0x12, 0x12);

    write_byte(pak, 0xb000, 1);
    expect_reply(pak, 0xb000, 0x8d, 0x89);
    expect_reply(pak, 0xb000, 0x89, 0x89);
    write_byte(pak, 0xb000, 0);
    expect_reply(pak, 0xb000, 0x84, 0x80);
    expect_reply(pak, 0xb000, 0x80, 0x80);

    /* Reserved bits must not be copied into the mode byte. */
    write_byte(pak, 0xb000, 0x20);
    uint8_t mode[32] = {0};
    transferpak_read_command(pak, 0xb000, mode, sizeof mode);
    assert((mode[0] & ~0x04) == 0x80);
    for (size_t i = 1; i < sizeof mode; ++i)
        assert(mode[i] == 0x80);

    write_byte(pak, 0x9000, 0xfe);
    expect_reply(pak, 0x9000, 0x55, 0x55);
    expect_reply(pak, 0x8000, 0x84, 0x84);
    write_byte(pak, 0xb000, 1);
    expect_reply(pak, 0xb000, 0x8d, 0x89);
}

static void check_cart_window(struct transferpak *pak)
{
    /* The same 16 KiB window selects either half of the read-only ROM. */
    write_byte(pak, 0xc000, 0xff);
    expect_reply(pak, 0xc000, 0x12, 0x12);
    write_byte(pak, 0xa000, 1);
    expect_reply(pak, 0xc000, 0x34, 0x34);
    write_byte(pak, 0xdfe0, 0xff);
    expect_reply(pak, 0xdfe0, 0x56, 0x56);
    write_byte(pak, 0xa000, 0x05);
    expect_reply(pak, 0xc000, 0x34, 0x34);
    write_byte(pak, 0xa000, 3);
    expect_reply(pak, 0xc000, 0x55, 0x55);

    /* Verify both ends of RAM against the cartridge bus, not just a round trip. */
    uint8_t block[32], reply[32] = {0};
    for (size_t i = 0; i < sizeof block; ++i)
        block[i] = 0x80 + i;
    assert(write_gb_cart(&pak->gb_cart, 0xa000, reply) == 0);
    assert(write_gb_cart(&pak->gb_cart, 0xbfe0, reply) == 0);
    write_byte(pak, 0xa000, 2);
    transferpak_write_command(pak, 0xe000, block, sizeof block);
    write_byte(pak, 0xffe0, 0x76);
    assert(read_gb_cart(&pak->gb_cart, 0xa000, reply) == 0);
    assert(memcmp(reply, block, sizeof block) == 0);
    assert(read_gb_cart(&pak->gb_cart, 0xbfe0, reply) == 0);
    for (size_t i = 0; i < sizeof reply; ++i)
        assert(reply[i] == 0x76);
    transferpak_read_command(pak, 0xe000, reply, sizeof reply);
    assert(memcmp(reply, block, sizeof block) == 0);
    expect_reply(pak, 0xffe0, 0x76, 0x76);

    write_byte(pak, 0x8000, 0xfe);
    expect_reply(pak, 0x8000, 0, 0);
    expect_reply(pak, 0xffe0, 0x55, 0x55);
}

int main(void)
{
    empty_slot();
    struct transferpak pak;
    uint8_t *rom = calloc(1, 0x8000);
    assert(rom != NULL);
    rom[0x147] = 0x08; /* ROM + RAM, no memory bank controller */
    rom[0x149] = 0x02; /* 8 KiB RAM */
    memset(rom, 0x12, 32);
    memset(rom + 0x4000, 0x34, 32);
    memset(rom + 0x5fe0, 0x56, 32);
    assert(init_transferpak(&pak, rom, 0x8000) == 0);
    check_controls(&pak);
    check_cart_window(&pak);
    release_transferpak(&pak);
    assert(pak.gb_cart.rom == NULL && pak.gb_cart.ram == NULL);
    return 0;
}
