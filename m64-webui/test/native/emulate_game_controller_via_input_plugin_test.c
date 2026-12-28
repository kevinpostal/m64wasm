#include "plugin/plugin.h"
#include "plugin/emulate_game_controller_via_input_plugin.h"
#include "si/game_controller.h"
#include <assert.h>

CONTROL Controls[4];
input_plugin_functions input;

static void keys(int port, BUTTONS *state)
{
    assert(port == 2 && state->Value == 0);
    state->Value = 0x807f1234;
}

int main(void)
{
    int channel = 2;
    const struct { int plugin; enum pak_type pak; } cases[] = {
        {PLUGIN_NONE, PAK_NONE}, {PLUGIN_MEMPAK, PAK_MEM}, {PLUGIN_RUMBLE_PAK, PAK_RUMBLE},
        {PLUGIN_TRANSFER_PAK, PAK_TRANSFER}, {PLUGIN_RAW, PAK_RUMBLE}, {0, PAK_TRANSFER}
    };
    for (unsigned i = 0; i < sizeof cases / sizeof cases[0]; ++i) {
        enum pak_type pak = PAK_TRANSFER;
        Controls[channel].Plugin = cases[i].plugin;
        Controls[channel].Present = i != 0;
        assert(egcvip_is_connected(&channel, &pak) == (i != 0));
        assert(pak == cases[i].pak);
    }
    assert(egcvip_get_input(&channel) == 0);
    input.getKeys = keys;
    assert(egcvip_get_input(&channel) == 0x807f1234);
    return 0;
}
