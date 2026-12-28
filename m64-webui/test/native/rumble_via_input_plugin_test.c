#include "plugin/plugin.h"
#include "plugin/rumble_via_input_plugin.h"
#include "si/rumblepak.h"
#include <assert.h>
#include <string.h>

input_plugin_functions input;
static unsigned calls;

static void command(int port, unsigned char *packet)
{
    const unsigned char header[] = {0x23, 0x01, 0x03, 0xc0, 0x1b};
    assert(port == 3 && memcmp(packet, header, sizeof header) == 0);
    for (unsigned i = 5; i < 37; ++i)
        assert(packet[i] == (calls == 0 ? 1 : 0));
    assert(packet[37] == 0);
    ++calls;
}

int main(void)
{
    int channel = 3;
    input.controllerCommand = command;
    rvip_rumble(&channel, RUMBLE_START);
    rvip_rumble(&channel, RUMBLE_STOP);
    assert(calls == 2);
    input.controllerCommand = NULL;
    rvip_rumble(&channel, RUMBLE_START);
    assert(calls == 2);
    return 0;
}
