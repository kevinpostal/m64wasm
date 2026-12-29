#include "pif.h"
#include "api/callbacks.h"

#include <assert.h>
#include <stdlib.h>
#include <string.h>

int export_save_memory_counter;

enum { BLOCK = 32, MEM_ADDRESS = 0x1220 };

static struct game_controller controller;
static struct {
    int type;
    enum pak_type pak;
    uint32_t input;
    unsigned polls, samples;
} host;
static struct {
    uint8_t data[MEMPAK_SIZE], saved[BLOCK];
    unsigned saves;
} storage;
static struct {
    enum rumble_action action;
    unsigned calls;
} motor;

static int is_connected(void *user_data, enum pak_type *pak)
{
    assert(user_data == &host);
    host.polls++;
    *pak = host.pak;
    return host.type;
}

static uint32_t get_input(void *user_data)
{
    assert(user_data == &host);
    host.samples++;
    return host.input;
}

static void save(void *user_data)
{
    assert(user_data == &storage);
    memcpy(storage.saved, storage.data + MEM_ADDRESS, BLOCK);
    storage.saves++;
}

static void rumble(void *user_data, enum rumble_action action)
{
    assert(user_data == &motor);
    motor.action = action;
    motor.calls++;
}

static void status(uint8_t op, uint8_t length, uint8_t reply, uint8_t type,
                   uint8_t reserved, uint8_t accessory)
{
    uint8_t cmd[] = {1, length, op, 0xaa, 0xbb, 0xcc};
    const uint8_t expected[] = {1, reply, op, type, reserved, accessory};
    process_controller_command(&controller, cmd);
    read_controller(&controller, cmd);
    assert(memcmp(cmd, expected, sizeof(cmd)) == 0);
}

static void check_status(void)
{
    host.type = CONT_NONE;
    status(PIF_CMD_STATUS, 3, 0x83, 0xaa, 0xbb, 0xcc);
    host.type = CONT_JOYPAD;
    status(PIF_CMD_STATUS, 0x83, 0x83, 0xaa, 0xbb, 0xcc);
    status(PIF_CMD_RESET, 3, 3, 5, 0, 0);
    host.pak = PAK_MEM;
    status(PIF_CMD_STATUS, 3, 3, 5, 0, 1);
    host.pak = PAK_RUMBLE;
    status(PIF_CMD_STATUS, 3, 3, 5, 0, 1);
    host.pak = PAK_TRANSFER;
    status(PIF_CMD_STATUS, 3, 3, 5, 0, 1);
    host.type = CONT_MOUSE;
    host.pak = PAK_NONE;
    status(PIF_CMD_STATUS, 3, 3, 2, 0, 0);

    unsigned polls = host.polls;
    status(0x7f, 3, 3, 0xaa, 0xbb, 0xcc);
    assert(host.polls == polls && host.samples == 0);
}

static void check_buttons(void)
{
    /* The input response is stored as a native uint32_t starting at cmd[3]. */
    uint32_t words[2];
    uint8_t *cmd = (uint8_t *)&words + 1;
    const uint8_t request[] = {1, 4, PIF_CMD_CONTROLLER_READ, 0xaa, 0xbb, 0xcc, 0xdd};
    const uint8_t response[] = {1, 4, PIF_CMD_CONTROLLER_READ, 0x81, 0x02, 0xfc, 0x40};
    const uint8_t absent[] = {1, 0x84, PIF_CMD_CONTROLLER_READ, 0xaa, 0xbb, 0xcc, 0xdd};

    host.type = CONT_JOYPAD;
    memcpy(cmd, request, sizeof(request));
    process_controller_command(&controller, cmd);
    assert(host.samples == 0 && memcmp(cmd, request, sizeof(request)) == 0);
    memcpy(&host.input, response + 3, sizeof(host.input));
    read_controller(&controller, cmd);
    assert(host.samples == 1 && memcmp(cmd, response, sizeof(response)) == 0);

    host.type = CONT_NONE;
    memcpy(cmd, request, sizeof(request));
    process_controller_command(&controller, cmd);
    read_controller(&controller, cmd);
    assert(host.samples == 1 && memcmp(cmd, absent, sizeof(absent)) == 0);
}

static void pak_command(uint8_t op, uint16_t address, const uint8_t block[BLOCK], uint8_t crc)
{
    const int write = op == PIF_CMD_PAK_WRITE;
    uint8_t cmd[5 + BLOCK + 1] = {write ? 35 : 3, write ? 1 : 33, op,
                                  address >> 8, address & 0xff};
    uint8_t header[5];
    memcpy(header, cmd, sizeof(header));
    if (write)
        memcpy(cmd + 5, block, BLOCK);
    else
        memset(cmd + 5, 0x5a, BLOCK);
    cmd[5 + BLOCK] = 0xff;
    if (host.type == CONT_NONE)
        header[1] |= 0x80;

    process_controller_command(&controller, cmd);
    read_controller(&controller, cmd);
    assert(memcmp(cmd, header, sizeof(header)) == 0);
    assert(memcmp(cmd + 5, block, BLOCK) == 0);
    assert(cmd[5 + BLOCK] == crc);
}

static void check_paks(void)
{
    uint8_t pattern[BLOCK], fill[BLOCK];
    const uint8_t zeros[BLOCK] = {0};
    for (unsigned i = 0; i < BLOCK; ++i)
        pattern[i] = i;

    /* Wire addresses include the five address CRC bits. Data CRCs are fixed
       vectors for the polynomial x^8 + x^7 + x^2 + 1. */
    host.type = CONT_NONE;
    host.pak = PAK_MEM;
    memset(fill, 0x5a, BLOCK);
    pak_command(PIF_CMD_PAK_READ, 0x1230, fill, 0xff);
    pak_command(PIF_CMD_PAK_WRITE, 0x1230, pattern, 0xff);
    host.type = CONT_JOYPAD;
    host.pak = PAK_NONE;
    pak_command(PIF_CMD_PAK_WRITE, 0x1230, pattern, 0x33);
    pak_command(PIF_CMD_PAK_READ, 0x1230, zeros, 0);
    assert(storage.saves == 0 && export_save_memory_counter == 0);
    assert(memcmp(storage.data + MEM_ADDRESS, zeros, BLOCK) == 0);

    host.pak = PAK_MEM;
    pak_command(PIF_CMD_PAK_WRITE, 0x1230, pattern, 0x33);
    assert(storage.saves == 1 && memcmp(storage.saved, pattern, BLOCK) == 0);
    pak_command(PIF_CMD_PAK_READ, 0x1230, pattern, 0x33);

    host.pak = PAK_RUMBLE;
    memset(fill, 0x80, BLOCK);
    pak_command(PIF_CMD_PAK_READ, 0x8001, fill, 0xb8);
    assert(motor.calls == 0);
    memset(fill, 1, BLOCK);
    pak_command(PIF_CMD_PAK_WRITE, 0xc01b, fill, 0xeb);
    assert(motor.calls == 1 && motor.action == RUMBLE_START);
    pak_command(PIF_CMD_PAK_WRITE, 0xc01b, zeros, 0);
    assert(motor.calls == 2 && motor.action == RUMBLE_STOP);

    host.pak = PAK_TRANSFER;
    uint8_t *rom = calloc(1, 0x8000);
    assert(rom != NULL);
    memcpy(rom, pattern, BLOCK);
    assert(init_transferpak(&controller.transferpak, rom, 0x8000) == 0);
    pak_command(PIF_CMD_PAK_READ, 0x8001, zeros, 0);
    memset(fill, 0x84, BLOCK);
    pak_command(PIF_CMD_PAK_WRITE, 0x8001, fill, 0x1e);
    pak_command(PIF_CMD_PAK_READ, 0x8001, fill, 0x1e);
    pak_command(PIF_CMD_PAK_READ, 0xc01b, pattern, 0x33);
    release_transferpak(&controller.transferpak);
}

static void warning(void *context, int level, const char *message)
{
    unsigned *count = context;
    assert(level == M64MSG_WARNING);
    assert(strcmp(message, "Unknown plugged pak 4") == 0);
    ++*count;
}

static void check_unknown_devices(void)
{
    /* A newer host may report device tags the core doesn't recognize. */
    host.type = 3;
    host.pak = (enum pak_type)4;
    status(PIF_CMD_STATUS, 3, 3, 0xaa, 0, 0);
    host.type = CONT_JOYPAD;
    unsigned warnings = 0;
    uint8_t fill[BLOCK];
    memset(fill, 0x5a, BLOCK);
    assert(SetDebugCallback(warning, &warnings) == M64ERR_SUCCESS);
    pak_command(PIF_CMD_PAK_READ, 0x1230, fill, 0xd1);
    assert(warnings == 1);
    pak_command(PIF_CMD_PAK_WRITE, 0x1230, fill, 0xd1);
    assert(warnings == 2);
    assert(SetDebugCallback(NULL, NULL) == M64ERR_SUCCESS);
    assert(storage.saves == 1 && motor.calls == 2 && host.samples == 1);
}

int main(void)
{
    init_game_controller(&controller, &host, is_connected, get_input,
                         &storage, save, storage.data, &motor, rumble);
    check_status();
    check_buttons();
    check_paks();
    check_unknown_devices();
    return 0;
}
