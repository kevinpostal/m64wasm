#include <assert.h>
#include <stdint.h>
#include <string.h>

#define M64P_CORE_PROTOTYPES 1
#include "api/callbacks.h"
#include "api/config.h"
#include "api/m64p_config.h"
#include "api/m64p_frontend.h"
#include "dd/dd_disk.h"
#include "dd/dd_rom.h"
#include "main/cheat.h"
#include "main/main.h"
#include "main/rom.h"
#include "main/version.h"

m64p_handle g_CoreConfig;
int g_EmulatorRunning;
m64p_frame_callback g_FrameCallback;
m64p_rom_header ROM_HEADER;
m64p_rom_settings ROM_SETTINGS;
rom_params ROM_PARAMS;

static unsigned char cart[4096] = {0x80, 0x37, 0x12, 0x40};
static unsigned char ipl[4096] = {0x80, 0x27, 0x07, 0x40};
static unsigned char invalid[4096];
/* Reserve the accepted format's address range without copying a disk image. */
static unsigned char disk[MAME_FORMAT_DUMP_SIZE];
static m64p_cheat_code code = {0x80000010, 7};

/* Capture the order as well as the absence of calls on rejected commands. */
static const char *calls[6];
static size_t count;

static void record(const char *name)
{
    assert(count < sizeof(calls) / sizeof(calls[0]));
    calls[count++] = name;
}

static void check_calls(const char *const *expected)
{
    for (size_t i = 0; i < count; ++i)
        assert(expected[i] && strcmp(calls[i], expected[i]) == 0);
    assert(expected[count] == NULL);
    count = 0;
}

#define EXPECT_CALLS(...) check_calls((const char *const[]){__VA_ARGS__, NULL})

static int config_context, state_context;
static int configured, fail_section, fail_defaults;

m64p_error SetDebugCallback(ptr_DebugCallback callback, void *context)
{
    record(__func__);
    assert(callback == NULL && context == &config_context);
    return M64ERR_SUCCESS;
}

m64p_error SetStateCallback(ptr_StateCallback callback, void *context)
{
    record(__func__);
    assert(callback == NULL && context == &state_context);
    return M64ERR_SUCCESS;
}

void DebugMessage(int level, const char *format, ...)
{
    record(__func__);
    assert(level == M64MSG_ERROR && strstr(format, "incompatible"));
}

m64p_error ConfigInit(const char *config, const char *data)
{
    record(__func__);
    assert(strcmp(config, "config") == 0 && strcmp(data, "data") == 0);
    if (configured)
        return M64ERR_ALREADY_INIT;
    configured = 1;
    return M64ERR_SUCCESS;
}

m64p_error ConfigOpenSection(const char *name, m64p_handle *handle)
{
    record(__func__);
    assert(configured && strcmp(name, "Core") == 0 && handle == &g_CoreConfig);
    if (fail_section)
        return M64ERR_NO_MEMORY;
    *handle = &config_context;
    return M64ERR_SUCCESS;
}

int main_set_core_defaults(void)
{
    record(__func__);
    assert(g_CoreConfig == &config_context);
    return !fail_defaults;
}

m64p_error ConfigShutdown(void)
{
    record(__func__);
    assert(configured);
    configured = 0;
    return M64ERR_SUCCESS;
}

m64p_error open_rom(const unsigned char *image, unsigned int size)
{
    record(__func__);
    assert(size == sizeof(cart));
    if (image == invalid)
        return M64ERR_INPUT_INVALID;
    assert(image == cart);
    ROM_HEADER = (m64p_rom_header){.CRC1 = 0x12345678, .Name = "Test                ",
                                   .mask_ROM_version = 3};
    strcpy(ROM_PARAMS.headername, "Test");
    ROM_SETTINGS = (m64p_rom_settings){.goodname = "Test (USA)", .players = 2};
    return M64ERR_SUCCESS;
}

m64p_error close_rom(void)
{
    record(__func__);
    assert(!g_EmulatorRunning);
    return M64ERR_SUCCESS;
}

m64p_error open_ddrom(const unsigned char *image, unsigned int size)
{
    record(__func__);
    assert(size == sizeof(ipl));
    if (image == invalid)
        return M64ERR_INPUT_INVALID;
    assert(image == ipl);
    return M64ERR_SUCCESS;
}

m64p_error open_dd_disk(const unsigned char *image, unsigned int size)
{
    record(__func__);
    if (image == invalid) {
        assert(size == sizeof(invalid));
        return M64ERR_FILES;
    }
    assert(image == disk && size == sizeof(disk));
    return M64ERR_SUCCESS;
}

m64p_error close_dd_disk(void)
{
    record(__func__);
    assert(!g_EmulatorRunning);
    return M64ERR_SUCCESS;
}

void cheat_init(void) { record(__func__); }
void cheat_uninit(void) { record(__func__); }
void cheat_delete_all(void) { record(__func__); }

static int add_result;

int cheat_add_new(const char *name, m64p_cheat_code *codes, int n)
{
    record(__func__);
    assert(strcmp(name, "Lives") == 0 && codes == &code && n == 1);
    return add_result;
}

int cheat_set_enabled(const char *name, int enabled)
{
    record(__func__);
    assert(strcmp(name, "Lives") == 0 && enabled == 0);
    return add_result;
}

static m64p_error run_result;
static int pixels, state;
static m64p_core_param last_param;
static int last_value;

m64p_error main_init(void)
{
    record(__func__);
    assert(!g_EmulatorRunning);
    if (run_result == M64ERR_SUCCESS)
        g_EmulatorRunning = 1;
    return run_result;
}

m64p_error main_core_state_query(m64p_core_param param, int *out)
{
    record(__func__);
    assert(param == M64CORE_EMU_STATE && out == &state && g_EmulatorRunning);
    *out = M64EMU_RUNNING;
    return M64ERR_SUCCESS;
}

m64p_error main_core_state_set(m64p_core_param param, int value)
{
    record(__func__);
    assert(g_EmulatorRunning);
    last_param = param;
    last_value = value;
    return param == M64CORE_EMU_STATE && value == M64EMU_PAUSED
        ? M64ERR_INPUT_INVALID : M64ERR_SUCCESS;
}

m64p_error main_read_screen(void *out, int front)
{
    record(__func__);
    assert(g_EmulatorRunning && out == &pixels);
    pixels = front;
    return M64ERR_SUCCESS;
}

m64p_error main_reset(int hard)
{
    record(__func__);
    assert(g_EmulatorRunning);
    last_value = hard;
    return M64ERR_SUCCESS;
}

static void frame(unsigned int index)
{
    record(__func__);
    assert(index == 17);
}

static m64p_error startup(int version)
{
    return CoreStartup(version, "config", "data", &config_context, NULL, &state_context, NULL);
}

static void test_startup(void)
{
    assert(CoreDoCommand(M64CMD_ROM_OPEN, sizeof(cart), cart) == M64ERR_NOT_INIT);
    assert(CoreShutdown() == M64ERR_NOT_INIT);
    assert(CoreAddCheat("Lives", &code, 1) == M64ERR_NOT_INIT);
    assert(CoreCheatEnabled("Lives", 0) == M64ERR_NOT_INIT);
    assert(CoreCheatClearAll() == M64ERR_NOT_INIT);
    assert(count == 0);

    assert(startup(FRONTEND_API_VERSION + 0x10000) == M64ERR_INCOMPATIBLE);
    EXPECT_CALLS("SetDebugCallback", "SetStateCallback", "DebugMessage");
    /* A configuration service owned by another caller must survive a rejected startup. */
    assert(ConfigInit("config", "data") == M64ERR_SUCCESS);
    EXPECT_CALLS("ConfigInit");
    assert(startup(FRONTEND_API_VERSION) == M64ERR_INTERNAL);
    EXPECT_CALLS("SetDebugCallback", "SetStateCallback", "ConfigInit");
    assert(ConfigShutdown() == M64ERR_SUCCESS);
    EXPECT_CALLS("ConfigShutdown");

    fail_section = 1;
    assert(startup(FRONTEND_API_VERSION) == M64ERR_INTERNAL);
    EXPECT_CALLS("SetDebugCallback", "SetStateCallback", "ConfigInit", "ConfigOpenSection",
                 "ConfigShutdown");
    assert(CoreDoCommand(M64CMD_NOP, 0, NULL) == M64ERR_NOT_INIT);
    assert(!configured && !g_CoreConfig);
    fail_section = 0;

    /* Inject a rejected defaults request at the main module boundary. */
    fail_defaults = 1;
    assert(startup(FRONTEND_API_VERSION) == M64ERR_INTERNAL);
    EXPECT_CALLS("SetDebugCallback", "SetStateCallback", "ConfigInit", "ConfigOpenSection",
                 "main_set_core_defaults", "ConfigShutdown");
    assert(CoreShutdown() == M64ERR_NOT_INIT);
    assert(count == 0 && !configured && !g_CoreConfig);
    fail_defaults = 0;

    assert(startup(FRONTEND_API_VERSION) == M64ERR_SUCCESS);
    EXPECT_CALLS("SetDebugCallback", "SetStateCallback", "ConfigInit", "ConfigOpenSection",
                 "main_set_core_defaults");
    assert(startup(FRONTEND_API_VERSION) == M64ERR_ALREADY_INIT);
    assert(CoreDoCommand(M64CMD_NOP, 0, NULL) == M64ERR_SUCCESS);
    assert(CoreDoCommand(M64CMD_ADVANCE_FRAME, 0, NULL) == M64ERR_INPUT_INVALID);
    const struct m64p_audio_backend silent = {0};
    assert(CoreSetAudioInterfaceBackend(&silent) == M64ERR_SUCCESS);
    assert(count == 0);
}

static void expect_closed(void)
{
    unsigned char sentinel = 0xa5;
    assert(CoreDoCommand(M64CMD_ROM_CLOSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_EXECUTE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_ROM_GET_HEADER, 1, &sentinel) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_ROM_GET_SETTINGS, 1, &sentinel) == M64ERR_INVALID_STATE);
    assert(sentinel == 0xa5 && count == 0 && !g_EmulatorRunning);
}

static void test_metadata(void)
{
    unsigned char header[sizeof(ROM_HEADER) + 1], settings[sizeof(ROM_SETTINGS) + 1];
    m64p_rom_header clean = ROM_HEADER;
    memset(clean.Name, 0, sizeof(clean.Name));
    memcpy(clean.Name, "Test", 4);
    assert(CoreDoCommand(M64CMD_ROM_GET_HEADER, sizeof(header), NULL) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_ROM_GET_SETTINGS, sizeof(settings), NULL) == M64ERR_INPUT_ASSERT);

    memset(header, 0xa5, sizeof(header));
    assert(CoreDoCommand(M64CMD_ROM_GET_HEADER, 31, header) == M64ERR_SUCCESS);
    assert(memcmp(header, &clean, 31) == 0 && header[31] == 0xa5);
    assert(CoreDoCommand(M64CMD_ROM_GET_HEADER, 37, header) == M64ERR_SUCCESS);
    assert(memcmp(header, &clean, 37) == 0 && header[37] == 0xa5);
    assert(CoreDoCommand(M64CMD_ROM_GET_HEADER, sizeof(header), header) == M64ERR_SUCCESS);
    assert(memcmp(header, &clean, sizeof(clean)) == 0 && header[sizeof(clean)] == 0xa5);
    assert(ROM_HEADER.Name[4] == ' ');

    memset(settings, 0xa5, sizeof(settings));
    assert(CoreDoCommand(M64CMD_ROM_GET_SETTINGS, 4, settings) == M64ERR_SUCCESS);
    assert(memcmp(settings, "Test", 4) == 0 && settings[4] == 0xa5);
    assert(CoreDoCommand(M64CMD_ROM_GET_SETTINGS, sizeof(settings), settings) == M64ERR_SUCCESS);
    assert(memcmp(settings, &ROM_SETTINGS, sizeof(ROM_SETTINGS)) == 0);
    assert(settings[sizeof(ROM_SETTINGS)] == 0xa5 && count == 0);
}

static void test_settings_isolation(void)
{
    /* A CRC lookup must respect a short caller buffer and leave the live
       cartridge alone, independently of whether a ROM database is available. */
    m64p_rom_settings lookup;
    unsigned char active[sizeof(ROM_SETTINGS)];
    memcpy(active, &ROM_SETTINGS, sizeof(active));
    memset(&lookup, 0xa5, sizeof(lookup));
    (void)CoreGetRomSettings(&lookup, sizeof(lookup.goodname), 0x12345678, 0x23456789);
    const unsigned char *bytes = (const unsigned char *)&lookup;
    for (size_t i = sizeof(lookup.goodname); i < sizeof(lookup); ++i)
        assert(bytes[i] == 0xa5);
    assert(memcmp(active, &ROM_SETTINGS, sizeof(active)) == 0);
    assert(count == 0);
}

static void test_cheats(void)
{
    assert(CoreAddCheat(NULL, &code, 1) == M64ERR_INPUT_ASSERT);
    assert(CoreAddCheat("Lives", NULL, 1) == M64ERR_INPUT_ASSERT);
    assert(CoreAddCheat("", &code, 1) == M64ERR_INPUT_INVALID);
    assert(CoreAddCheat("Lives", &code, 0) == M64ERR_INPUT_INVALID);
    assert(CoreCheatEnabled(NULL, 0) == M64ERR_INPUT_ASSERT);
    assert(count == 0);
    add_result = 0;
    assert(CoreAddCheat("Lives", &code, 1) == M64ERR_INPUT_INVALID);
    assert(CoreCheatEnabled("Lives", 0) == M64ERR_INPUT_INVALID);
    EXPECT_CALLS("cheat_add_new", "cheat_set_enabled");
    add_result = 1;
    assert(CoreAddCheat("Lives", &code, 1) == M64ERR_SUCCESS);
    assert(CoreCheatEnabled("Lives", 0) == M64ERR_SUCCESS);
    assert(CoreCheatClearAll() == M64ERR_SUCCESS);
    EXPECT_CALLS("cheat_add_new", "cheat_set_enabled", "cheat_delete_all");
}

static void test_running(void)
{
    assert(CoreDoCommand(M64CMD_STOP, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_PAUSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_RESUME, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_READ_SCREEN, 0, &pixels) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_RESET, 0, NULL) == M64ERR_INVALID_STATE);
    assert(count == 0);
    run_result = M64ERR_SUCCESS;
    assert(CoreDoCommand(M64CMD_EXECUTE, 0, NULL) == M64ERR_SUCCESS);
    EXPECT_CALLS("main_init");
    assert(CoreDoCommand(M64CMD_ROM_CLOSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_ROM_OPEN, sizeof(cart), cart) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_DDROM_OPEN, sizeof(ipl), ipl) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_DISK_OPEN, sizeof(disk), disk) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_EXECUTE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(g_EmulatorRunning && count == 0);
    test_metadata();

    assert(CoreDoCommand(M64CMD_SET_FRAME_CALLBACK, 0, (void *)frame) == M64ERR_SUCCESS);
    assert(g_FrameCallback == frame);
    g_FrameCallback(17);
    EXPECT_CALLS("frame");
    assert(CoreDoCommand(M64CMD_SET_FRAME_CALLBACK, 0, NULL) == M64ERR_SUCCESS);
    assert(g_FrameCallback == NULL);
    assert(CoreDoCommand(M64CMD_CORE_STATE_QUERY, M64CORE_EMU_STATE, NULL) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_CORE_STATE_SET, M64CORE_INPUT_GAMESHARK, NULL) == M64ERR_INPUT_ASSERT);
    assert(count == 0);
    assert(CoreDoCommand(M64CMD_CORE_STATE_QUERY, M64CORE_EMU_STATE, &state) == M64ERR_SUCCESS);
    assert(state == M64EMU_RUNNING);
    int enabled = 1;
    assert(CoreDoCommand(M64CMD_CORE_STATE_SET, M64CORE_INPUT_GAMESHARK, &enabled) == M64ERR_SUCCESS);
    assert(last_param == M64CORE_INPUT_GAMESHARK && last_value == enabled);
    EXPECT_CALLS("main_core_state_query", "main_core_state_set");
    assert(CoreDoCommand(M64CMD_PAUSE, 0, NULL) == M64ERR_INPUT_INVALID);
    assert(last_param == M64CORE_EMU_STATE && last_value == M64EMU_PAUSED);
    assert(CoreDoCommand(M64CMD_RESUME, 0, NULL) == M64ERR_SUCCESS);
    assert(last_param == M64CORE_EMU_STATE && last_value == M64EMU_RUNNING);
    EXPECT_CALLS("main_core_state_set", "main_core_state_set");

    pixels = -1;
    assert(CoreDoCommand(M64CMD_READ_SCREEN, 0, NULL) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_READ_SCREEN, -1, &pixels) == M64ERR_INPUT_INVALID);
    assert(CoreDoCommand(M64CMD_READ_SCREEN, 2, &pixels) == M64ERR_INPUT_INVALID);
    assert(CoreDoCommand(M64CMD_RESET, -1, NULL) == M64ERR_INPUT_INVALID);
    assert(CoreDoCommand(M64CMD_RESET, 2, NULL) == M64ERR_INPUT_INVALID);
    assert(pixels == -1 && count == 0);
    for (int i = 0; i <= 1; ++i) {
        assert(CoreDoCommand(M64CMD_READ_SCREEN, i, &pixels) == M64ERR_SUCCESS);
        assert(CoreDoCommand(M64CMD_RESET, i, NULL) == M64ERR_SUCCESS);
        assert(pixels == i && last_value == i);
        EXPECT_CALLS("main_read_screen", "main_reset");
    }
    assert(CoreDoCommand(M64CMD_STOP, 0, NULL) == M64ERR_SUCCESS);
    assert(last_param == M64CORE_EMU_STATE && last_value == M64EMU_STOPPED);
    EXPECT_CALLS("main_core_state_set");
    /* Stop is asynchronous: the host has not signaled exit yet. */
    assert(CoreDoCommand(M64CMD_ROM_CLOSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(count == 0 && g_EmulatorRunning);
    g_EmulatorRunning = 0;
}

static void test_cart(void)
{
    unsigned char original[sizeof(cart)];
    memcpy(original, cart, sizeof(cart));
    expect_closed();
    assert(CoreDoCommand(M64CMD_ROM_OPEN, sizeof(cart), NULL) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_ROM_OPEN, 4095, cart) == M64ERR_INPUT_ASSERT);
    expect_closed();
    assert(CoreDoCommand(M64CMD_ROM_OPEN, sizeof(invalid), invalid) == M64ERR_INPUT_INVALID);
    EXPECT_CALLS("open_rom");
    expect_closed();
    for (int pass = 0; pass < 2; ++pass) {
        assert(CoreDoCommand(M64CMD_ROM_OPEN, sizeof(cart), cart) == M64ERR_SUCCESS);
        EXPECT_CALLS("open_rom", "cheat_init");
        assert(CoreDoCommand(M64CMD_ROM_OPEN, sizeof(invalid), invalid) == M64ERR_INVALID_STATE);
        assert(count == 0 && memcmp(cart, original, sizeof(cart)) == 0);
        test_metadata();
        if (pass == 0) {
            test_settings_isolation();
            test_cheats();
            test_running();
        }
        assert(CoreDoCommand(M64CMD_ROM_CLOSE, 0, NULL) == M64ERR_SUCCESS);
        EXPECT_CALLS("cheat_delete_all", "cheat_uninit", "close_rom");
        expect_closed();
        assert(memcmp(cart, original, sizeof(cart)) == 0);
    }
}

static void test_disk_drive(void)
{
    assert(CoreDoCommand(M64CMD_DDROM_OPEN, sizeof(ipl), NULL) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_DDROM_OPEN, 4095, ipl) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_DISK_OPEN, sizeof(disk), NULL) == M64ERR_INPUT_ASSERT);
    assert(CoreDoCommand(M64CMD_DISK_OPEN, 4095, disk) == M64ERR_INPUT_ASSERT);
    assert(count == 0);
    assert(CoreDoCommand(M64CMD_DDROM_OPEN, sizeof(invalid), invalid) == M64ERR_INPUT_INVALID);
    assert(CoreDoCommand(M64CMD_DISK_OPEN, sizeof(invalid), invalid) == M64ERR_FILES);
    EXPECT_CALLS("open_ddrom", "open_dd_disk");
    expect_closed();
    assert(CoreDoCommand(M64CMD_DISK_CLOSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_DDROM_OPEN, sizeof(ipl), ipl) == M64ERR_SUCCESS);
    assert(CoreDoCommand(M64CMD_DISK_OPEN, sizeof(disk), disk) == M64ERR_SUCCESS);
    EXPECT_CALLS("open_ddrom", "open_dd_disk");
    assert(CoreDoCommand(M64CMD_DDROM_OPEN, sizeof(ipl), ipl) == M64ERR_INVALID_STATE);
    assert(CoreDoCommand(M64CMD_DISK_OPEN, sizeof(disk), disk) == M64ERR_INVALID_STATE);
    unsigned char byte = 0xa5;
    assert(CoreDoCommand(M64CMD_ROM_GET_SETTINGS, 1, &byte) == M64ERR_INVALID_STATE);
    assert(byte == 0xa5);
    assert(CoreDoCommand(M64CMD_ROM_GET_HEADER, 1, &byte) == M64ERR_SUCCESS);
    assert(byte == ROM_HEADER.init_PI_BSB_DOM1_LAT_REG && count == 0);
    run_result = M64ERR_PLUGIN_FAIL;
    assert(CoreDoCommand(M64CMD_EXECUTE, 0, NULL) == M64ERR_PLUGIN_FAIL);
    EXPECT_CALLS("main_init");
    run_result = M64ERR_SUCCESS;
    assert(CoreDoCommand(M64CMD_EXECUTE, 0, NULL) == M64ERR_SUCCESS);
    EXPECT_CALLS("main_init");
    assert(CoreDoCommand(M64CMD_DISK_CLOSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(count == 0 && g_EmulatorRunning);
    assert(CoreDoCommand(M64CMD_STOP, 0, NULL) == M64ERR_SUCCESS);
    assert(last_param == M64CORE_EMU_STATE && last_value == M64EMU_STOPPED);
    EXPECT_CALLS("main_core_state_set");
    g_EmulatorRunning = 0;
    assert(CoreDoCommand(M64CMD_DISK_CLOSE, 0, NULL) == M64ERR_SUCCESS);
    EXPECT_CALLS("close_dd_disk");
    assert(CoreDoCommand(M64CMD_DISK_CLOSE, 0, NULL) == M64ERR_INVALID_STATE);
    assert(count == 0);
}

int main(void)
{
    test_startup();
    test_cart();
    test_disk_drive();
    assert(CoreShutdown() == M64ERR_SUCCESS);
    EXPECT_CALLS("ConfigShutdown");
    assert(CoreDoCommand(M64CMD_NOP, 0, NULL) == M64ERR_NOT_INIT);
    assert(count == 0 && !configured && !g_CoreConfig);
    return 0;
}
