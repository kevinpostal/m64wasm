#include "rumblepak.h"
#include <assert.h>

struct recorder { unsigned count; enum rumble_action action; };

static void record(void *user, enum rumble_action action)
{
    struct recorder *state = user;
    state->count++;
    state->action = action;
}

int main(void)
{
    struct recorder state = {0};
    struct rumblepak pak;
    init_rumblepak(&pak, &state, record);
    const uint16_t addresses[] = {0x7fe0, 0x8000, 0x8fe0, 0x9000};
    const uint8_t expected[] = {0, 0x80, 0x80, 0};
    uint8_t bytes[32];
    for (size_t i = 0; i < sizeof expected; ++i) {
        rumblepak_read_command(&pak, addresses[i], bytes, sizeof bytes);
        for (size_t j = 0; j < sizeof bytes; ++j)
            assert(bytes[j] == expected[i]);
    }
    bytes[0] = 1;
    rumblepak_write_command(&pak, 0xbfe0, bytes, sizeof bytes);
    assert(state.count == 0);
    rumblepak_write_command(&pak, 0xc000, bytes, sizeof bytes);
    assert(state.count == 1 && state.action == RUMBLE_START);
    bytes[0] = 0;
    rumblepak_write_command(&pak, 0xc000, bytes, sizeof bytes);
    assert(state.count == 2 && state.action == RUMBLE_STOP);
    return 0;
}
