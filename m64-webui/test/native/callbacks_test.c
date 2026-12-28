#include "api/callbacks.h"
#include <assert.h>
#include <string.h>

static unsigned messages, updates;

static void debug(void *context, int level, const char *message)
{
    assert(context == &messages);
    assert(level == M64MSG_WARNING);
    assert(strcmp(message, "slot 3: not ready") == 0);
    ++messages;
}

static void state(void *context, m64p_core_param parameter, int value)
{
    assert(context == &updates);
    assert(parameter == M64CORE_EMU_STATE);
    assert(value == M64EMU_PAUSED);
    ++updates;
}

int main(void)
{
    assert(SetDebugCallback(debug, &messages) == M64ERR_SUCCESS);
    assert(SetStateCallback(state, &updates) == M64ERR_SUCCESS);
    DebugMessage(M64MSG_WARNING, "slot %d: %s", 3, "not ready");
    assert(messages == 1 && updates == 0);

    assert(SetDebugCallback(NULL, NULL) == M64ERR_SUCCESS);
    DebugMessage(M64MSG_ERROR, "unexpected callback");
    StateChanged(M64CORE_EMU_STATE, M64EMU_PAUSED);
    assert(messages == 1 && updates == 1);

    assert(SetStateCallback(NULL, NULL) == M64ERR_SUCCESS);
    StateChanged(M64CORE_EMU_STATE, M64EMU_RUNNING);
    assert(updates == 1);
    return 0;
}
